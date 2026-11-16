/**
 * Council IPC server: newline-delimited JSON-RPC 2.0 over a 0600 unix socket
 * (ipc-protocol.ts). Enforces invariant I11 per request:
 *   read/act        — token presented in `council.hello` (peer uid must be ours);
 *   presence        — plus a fresh single-use PresenceProof from the registering connection;
 *   relax_privacy / consent — plus a polkit re-check of the peer process (A12).
 * Tier escalation (controls relax, retention growth) is computed from the
 * request params before dispatch, so a handler never runs under a weaker tier.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import { logger } from "@oh-my-pi/pi-utils";
import {
	COUNCIL_IPC_ERRORS,
	COUNCIL_IPC_PROTOCOL_VERSION,
	COUNCIL_IPC_TIERS,
	type CouncilEvent,
	type CouncilEventTopic,
	type CouncilIpcMethods,
	type IpcTier,
} from "../ipc-protocol";
import type { Install } from "../types";
import { type PolkitChecker, type PresenceVerifier, tokensEqual } from "./auth";
import { getPeerCredentials, type PeerCredentials } from "./peercred";

export type CouncilMethod = keyof CouncilIpcMethods;
export type MethodParams<M extends CouncilMethod> = CouncilIpcMethods[M]["params"];
export type MethodResult<M extends CouncilMethod> = CouncilIpcMethods[M]["result"];

export interface IpcCallContext {
	connectionId: string;
	peer: PeerCredentials | null;
	client: string;
	/** A valid PresenceProof accompanied this request (A12: only then are consequential chat commands accepted). */
	presenceVerified: boolean;
}

export type MethodHandler<M extends CouncilMethod> = (
	params: MethodParams<M>,
	ctx: IpcCallContext,
) => MethodResult<M> | Promise<MethodResult<M>>;

export type MethodHandlers = { [M in CouncilMethod]?: MethodHandler<M> };

/** Method-specific escalation (e.g. controlsSetTier); returns the static tier otherwise. */
export type TierResolver = (method: CouncilMethod, params: unknown) => IpcTier;

export class IpcError extends Error {
	constructor(
		readonly code: number,
		message: string,
		readonly data?: unknown,
	) {
		super(message);
	}
}

export interface CouncilIpcServerOptions {
	socketPath: string;
	token: string;
	install: Install;
	version: string;
	isLive: () => boolean;
	handlers: MethodHandlers;
	presence: PresenceVerifier;
	polkit: PolkitChecker;
	resolveTier?: TierResolver;
	/** Test seam; production reads SO_PEERCRED from the accepted socket. */
	peerOf?: (fd: number) => PeerCredentials | null;
	expectedUid?: number;
	maxLineBytes?: number;
	/**
	 * Output a connection may hold unsent while its reader is behind. Bun sockets do not buffer: a short write drops
	 * the rest, so the server queues it until `drain`; past this bound the connection is closed (the client
	 * reconnects and resyncs) instead of losing frames.
	 */
	maxQueuedBytes?: number;
}

interface Connection {
	id: string;
	peer: PeerCredentials | null;
	client: string;
	authed: boolean;
	buffer: string;
	subscriptions: Map<string, Set<CouncilEventTopic>>;
	write(line: string): void;
	/** Writes queued output after the socket drained. */
	flush(): void;
	close(): void;
}

interface JsonRpcRequest {
	jsonrpc: "2.0";
	id?: string | number | null;
	method: string;
	params?: unknown;
	presence?: unknown;
}

type BunSocket = {
	fd?: number;
	write(data: string | Uint8Array): number;
	end(): void;
	/** Unset until `open` registered the connection (and left unset when that failed). */
	data: { conn?: Connection } | undefined;
};

export class CouncilIpcServer {
	readonly #opts: Required<Omit<CouncilIpcServerOptions, "resolveTier" | "peerOf">> &
		Pick<CouncilIpcServerOptions, "resolveTier" | "peerOf">;
	#listener: { stop(closeActive?: boolean): void } | null = null;
	#connections = new Map<string, Connection>();
	#inflight = new Set<Promise<void>>();
	#accepting = true;

	constructor(opts: CouncilIpcServerOptions) {
		this.#opts = {
			expectedUid: process.getuid?.() ?? -1,
			maxLineBytes: 8 * 1024 * 1024,
			maxQueuedBytes: 64 * 1024 * 1024,
			...opts,
		};
	}

	get connectionCount(): number {
		return this.#connections.size;
	}

	async listen(): Promise<void> {
		await removeStaleSocket(this.#opts.socketPath);
		const server = this;
		this.#listener = Bun.listen<{ conn?: Connection }>({
			unix: this.#opts.socketPath,
			socket: {
				open(socket) {
					server.#open(socket as unknown as BunSocket);
				},
				data(socket, chunk) {
					const conn = (socket as unknown as BunSocket).data?.conn;
					if (conn) server.#onData(conn, chunk.toString("utf8"));
				},
				close(socket) {
					const conn = (socket as unknown as BunSocket).data?.conn;
					if (conn) server.#onClose(conn);
				},
				drain(socket) {
					(socket as unknown as BunSocket).data?.conn?.flush();
				},
				// Bun calls this for socket errors and for exceptions thrown by the handlers above, and keeps the socket
				// open afterwards. Dropping only the bookkeeping would leave a connection that still answers requests but
				// never receives another event, so the socket is closed: the client reconnects and resubscribes.
				error(socket, error) {
					logger.warn("council ipc: socket error, closing the connection", { error: String(error) });
					journal(`socket error, closing the connection: ${errorText(error)}`);
					const conn = (socket as unknown as BunSocket).data?.conn;
					if (conn) server.#onClose(conn);
					socket.end();
				},
			},
		});
		fs.chmodSync(this.#opts.socketPath, 0o600);
	}

	/** Stop accepting new requests, wait for in-flight ones, close everything. */
	async close(): Promise<void> {
		this.#accepting = false;
		await Promise.allSettled(this.#inflight);
		// Snapshot: closing a connection removes it from the map.
		for (const conn of Array.from(this.#connections.values())) conn.close();
		this.#listener?.stop(true);
		this.#listener = null;
		fs.rmSync(this.#opts.socketPath, { force: true });
	}

	/** Push an event to every subscription whose topics include it. */
	publish(event: CouncilEvent): void {
		for (const conn of this.#connections.values()) {
			if (!conn.authed) continue;
			for (const [subscriptionId, topics] of conn.subscriptions) {
				if (!topics.has(event.topic)) continue;
				conn.write(
					`${JSON.stringify({ jsonrpc: "2.0", method: "council.event", params: { subscriptionId, event } })}\n`,
				);
			}
		}
	}

	#open(socket: BunSocket): void {
		const peer = (this.#opts.peerOf ?? getPeerCredentials)(socket.fd ?? -1);
		const pending: Uint8Array[] = [];
		let pendingBytes = 0;
		let closed = false;
		const flush = () => {
			while (pending.length > 0 && !closed) {
				const head = pending[0];
				const written = socket.write(head);
				if (written < 0) {
					closed = true;
					return;
				}
				pendingBytes -= written;
				if (written < head.byteLength) {
					pending[0] = head.subarray(written);
					return;
				}
				pending.shift();
			}
		};
		const conn: Connection = {
			id: crypto.randomUUID(),
			peer,
			client: "",
			authed: false,
			buffer: "",
			subscriptions: new Map(),
			write: line => {
				if (closed) return;
				const bytes = Buffer.from(line, "utf8");
				pending.push(bytes);
				pendingBytes += bytes.byteLength;
				if (pendingBytes > this.#opts.maxQueuedBytes) {
					logger.warn("council ipc: client is not reading, closing the connection", { pendingBytes });
					journal(`client is not reading (${pendingBytes} bytes queued), closing the connection`);
					closed = true;
					pending.length = 0;
					socket.end();
					return;
				}
				if (pending.length === 1) flush();
			},
			flush,
			close: () => {
				closed = true;
				socket.end();
			},
		};
		socket.data = { conn };
		this.#connections.set(conn.id, conn);
	}

	#onClose(conn: Connection): void {
		this.#connections.delete(conn.id);
		this.#opts.presence.release(conn.id);
	}

	#onData(conn: Connection, chunk: string): void {
		conn.buffer += chunk;
		if (conn.buffer.length > this.#opts.maxLineBytes && !conn.buffer.includes("\n")) {
			conn.write(`${JSON.stringify(errorFrame(null, -32600, "request line too long"))}\n`);
			conn.close();
			return;
		}
		let nl = conn.buffer.indexOf("\n");
		while (nl >= 0) {
			const line = conn.buffer.slice(0, nl).trim();
			conn.buffer = conn.buffer.slice(nl + 1);
			if (line) this.#track(this.#handleLine(conn, line));
			nl = conn.buffer.indexOf("\n");
		}
	}

	#track(task: Promise<void>): void {
		this.#inflight.add(task);
		void task.finally(() => this.#inflight.delete(task));
	}

	async #handleLine(conn: Connection, line: string): Promise<void> {
		let req: JsonRpcRequest;
		try {
			req = JSON.parse(line) as JsonRpcRequest;
		} catch {
			conn.write(`${JSON.stringify(errorFrame(null, -32700, "parse error"))}\n`);
			return;
		}
		const id = req && (typeof req.id === "string" || typeof req.id === "number") ? req.id : null;
		const reply = (frame: unknown) => {
			if (id !== null) conn.write(`${JSON.stringify(frame)}\n`);
		};
		try {
			if (!req || req.jsonrpc !== "2.0" || typeof req.method !== "string") {
				throw new IpcError(-32600, "invalid request");
			}
			if (!this.#accepting) throw new IpcError(-32000, "daemon restarting", { retry: true });
			const result = await this.#dispatch(conn, req);
			reply({ jsonrpc: "2.0", id, result });
		} catch (error) {
			if (error instanceof IpcError) reply(errorFrame(id, error.code, error.message, error.data));
			else {
				logger.error("council ipc: handler failed", { method: req?.method, error: String(error) });
				journal(`handler failed: ${req?.method ?? "?"}: ${errorText(error)}`);
				reply(errorFrame(id, -32603, error instanceof Error ? error.message : String(error)));
			}
		}
	}

	async #dispatch(conn: Connection, req: JsonRpcRequest): Promise<unknown> {
		const method = req.method as CouncilMethod;
		const params = (req.params ?? {}) as Record<string, unknown>;
		if (method === "council.hello") return this.#hello(conn, params);
		if (!conn.authed) throw new IpcError(COUNCIL_IPC_ERRORS.unauthorized, "council.hello with a valid token first");
		if (!(method in COUNCIL_IPC_TIERS)) throw new IpcError(-32601, `unknown method ${req.method}`);

		const tier = this.#opts.resolveTier?.(method, params) ?? COUNCIL_IPC_TIERS[method];
		const presenceVerified = await this.#authorize(conn, tier, method, params, req.presence);
		const ctx: IpcCallContext = { connectionId: conn.id, peer: conn.peer, client: conn.client, presenceVerified };

		if (method === "council.presence.register") {
			if (!this.#opts.presence.register(conn.id, params.key)) {
				throw new IpcError(
					COUNCIL_IPC_ERRORS.tierDenied,
					"presence key rejected (32-byte base64, one live registration)",
				);
			}
			return { ok: true };
		}
		if (method === "council.events.subscribe") {
			const topics = Array.isArray(params.topics) ? (params.topics as CouncilEventTopic[]) : [];
			const subscriptionId = crypto.randomUUID();
			conn.subscriptions.set(subscriptionId, new Set(topics));
			return { subscriptionId };
		}
		const handler = this.#opts.handlers[method] as MethodHandler<CouncilMethod> | undefined;
		if (!handler) throw new IpcError(-32601, `method ${method} is not available on this daemon`);
		return handler(params as never, ctx);
	}

	#hello(conn: Connection, params: Record<string, unknown>): MethodResult<"council.hello"> {
		if (params.protocol !== COUNCIL_IPC_PROTOCOL_VERSION) {
			throw new IpcError(COUNCIL_IPC_ERRORS.protocolMismatch, "protocol mismatch", {
				server: COUNCIL_IPC_PROTOCOL_VERSION,
			});
		}
		if (!tokensEqual(this.#opts.token, params.token))
			throw new IpcError(COUNCIL_IPC_ERRORS.unauthorized, "bad token");
		if (conn.peer && this.#opts.expectedUid >= 0 && conn.peer.uid !== this.#opts.expectedUid) {
			throw new IpcError(COUNCIL_IPC_ERRORS.unauthorized, "peer uid mismatch");
		}
		conn.authed = true;
		conn.client = typeof params.client === "string" ? params.client.slice(0, 64) : "unknown";
		return {
			protocol: COUNCIL_IPC_PROTOCOL_VERSION,
			install: this.#opts.install,
			version: this.#opts.version,
			live: this.#opts.isLive(),
		};
	}

	/** Returns whether a valid presence proof accompanied the request. */
	async #authorize(
		conn: Connection,
		tier: IpcTier,
		method: CouncilMethod,
		params: unknown,
		proof: unknown,
	): Promise<boolean> {
		const needsPresence = tier === "presence" || tier === "relax_privacy" || tier === "consent";
		if (proof === undefined && !needsPresence) return false;
		const failure = this.#opts.presence.verify(conn.id, proof, method, params);
		if (failure) {
			throw new IpcError(COUNCIL_IPC_ERRORS.presenceRequired, `presence required (${failure})`, {
				reason: failure,
				tier,
			});
		}
		if (tier === "relax_privacy" || tier === "consent") {
			const ok = conn.peer ? await this.#opts.polkit({ pid: conn.peer.pid, uid: conn.peer.uid }) : false;
			if (!ok)
				throw new IpcError(COUNCIL_IPC_ERRORS.tierDenied, "polkit authorization denied", {
					reason: "polkit_denied",
				});
		}
		return true;
	}
}

function errorFrame(id: string | number | null, code: number, message: string, data?: unknown) {
	return { jsonrpc: "2.0", id, error: data === undefined ? { code, message } : { code, message, data } };
}

/**
 * One stderr line per IPC failure: the daemon runs under systemd, so stderr reaches the journal
 * (`journalctl --user -u omp-council@main`), where the file logger does not.
 */
function journal(line: string): void {
	process.stderr.write(`council ipc: ${line}\n`);
}

function errorText(error: unknown): string {
	return error instanceof Error ? (error.stack ?? error.message).replaceAll("\n", " | ") : String(error);
}

/** Remove a socket file left by a dead daemon; refuse when a live daemon still answers on it. */
async function removeStaleSocket(socketPath: string): Promise<void> {
	if (!fs.existsSync(socketPath)) return;
	const { promise, resolve } = Promise.withResolvers<boolean>();
	Bun.connect({
		unix: socketPath,
		socket: {
			open(s) {
				s.end();
				resolve(true);
			},
			data() {},
			connectError() {
				resolve(false);
			},
		},
	}).catch(() => resolve(false));
	if (await promise) throw new Error(`another council daemon is serving ${socketPath}`);
	fs.rmSync(socketPath, { force: true });
}
