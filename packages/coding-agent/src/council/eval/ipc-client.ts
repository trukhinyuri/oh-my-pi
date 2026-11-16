/**
 * Minimal council IPC client for the bench (ipc-protocol.ts wire: newline-delimited JSON-RPC 2.0 over the unix
 * socket, `council.hello` with the token first, events as `council.event` notifications).
 */
import type { Socket } from "bun";
import { COUNCIL_IPC_PROTOCOL_VERSION, type CouncilEvent, type CouncilIpcMethods } from "../ipc-protocol";

interface Pending {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
}

export class CouncilIpcError extends Error {
	constructor(
		readonly code: number,
		message: string,
	) {
		super(message);
		this.name = "CouncilIpcError";
	}
}

export class CouncilIpcClient {
	#socket: Socket<undefined> | null = null;
	#buffer = "";
	#nextId = 1;
	readonly #pending = new Map<number, Pending>();
	readonly #listeners = new Set<(event: CouncilEvent, receivedAtMs: number) => void>();
	#closed: Error | null = null;

	static async connect(socketPath: string, token: string, client = "council-bench"): Promise<CouncilIpcClient> {
		const c = new CouncilIpcClient();
		c.#socket = await Bun.connect({
			unix: socketPath,
			socket: {
				data: (_s, chunk) => c.#onData(chunk),
				close: () => c.#fail(new Error("council IPC socket closed")),
				error: (_s, error) => c.#fail(error),
			},
		});
		await c.call("council.hello", { client, protocol: COUNCIL_IPC_PROTOCOL_VERSION, token });
		return c;
	}

	#fail(error: Error): void {
		this.#closed = error;
		for (const p of this.#pending.values()) p.reject(error);
		this.#pending.clear();
	}

	#onData(chunk: Buffer): void {
		const receivedAtMs = performance.timeOrigin + performance.now();
		this.#buffer += chunk.toString("utf8");
		for (let nl = this.#buffer.indexOf("\n"); nl >= 0; nl = this.#buffer.indexOf("\n")) {
			const line = this.#buffer.slice(0, nl).trim();
			this.#buffer = this.#buffer.slice(nl + 1);
			if (line === "") continue;
			const msg = JSON.parse(line) as {
				id?: number;
				result?: unknown;
				error?: { code: number; message: string };
				method?: string;
				params?: { event: CouncilEvent };
			};
			if (msg.method === "council.event" && msg.params) {
				for (const l of this.#listeners) l(msg.params.event, receivedAtMs);
				continue;
			}
			if (typeof msg.id !== "number") continue;
			const pending = this.#pending.get(msg.id);
			if (!pending) continue;
			this.#pending.delete(msg.id);
			if (msg.error) pending.reject(new CouncilIpcError(msg.error.code, msg.error.message));
			else pending.resolve(msg.result);
		}
	}

	call<M extends keyof CouncilIpcMethods>(
		method: M,
		params: CouncilIpcMethods[M]["params"],
	): Promise<CouncilIpcMethods[M]["result"]> {
		if (this.#closed) return Promise.reject(this.#closed);
		if (!this.#socket) return Promise.reject(new Error("not connected"));
		const id = this.#nextId++;
		const { promise, resolve, reject } = Promise.withResolvers<unknown>();
		this.#pending.set(id, { resolve, reject });
		this.#socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
		return promise as Promise<CouncilIpcMethods[M]["result"]>;
	}

	onEvent(listener: (event: CouncilEvent, receivedAtMs: number) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Resolves with the first event matching `predicate`, or rejects after `timeoutMs`. */
	waitFor(
		predicate: (event: CouncilEvent) => boolean,
		timeoutMs: number,
		signal?: AbortSignal,
	): Promise<{ event: CouncilEvent; receivedAtMs: number }> {
		const { promise, resolve, reject } = Promise.withResolvers<{ event: CouncilEvent; receivedAtMs: number }>();
		const timer = setTimeout(() => {
			off();
			signal?.removeEventListener("abort", onAbort);
			reject(new Error(`timed out after ${timeoutMs} ms waiting for a council event`));
		}, timeoutMs);
		const onAbort = () => {
			clearTimeout(timer);
			off();
			reject(signal?.reason ?? new Error("aborted"));
		};
		const off = this.onEvent((event, receivedAtMs) => {
			if (!predicate(event)) return;
			clearTimeout(timer);
			off();
			signal?.removeEventListener("abort", onAbort);
			resolve({ event, receivedAtMs });
		});
		signal?.addEventListener("abort", onAbort, { once: true });
		return promise;
	}

	close(): void {
		this.#socket?.end();
		this.#socket = null;
	}
}
