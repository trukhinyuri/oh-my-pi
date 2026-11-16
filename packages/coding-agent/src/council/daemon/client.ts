/**
 * Minimal council IPC client used by the CLI commands (`omp council
 * status|controls|join|stop|open`): one connection, `council.hello` with the
 * token, newline-delimited JSON-RPC calls, optional PresenceProof.
 */
import * as fs from "node:fs";
import { COUNCIL_IPC_PROTOCOL_VERSION, type CouncilIpcMethods, type PresenceProof } from "../ipc-protocol";

type Method = keyof CouncilIpcMethods;

interface Pending {
	resolve: (v: unknown) => void;
	reject: (e: Error) => void;
}

export class CouncilRpcError extends Error {
	constructor(
		readonly code: number,
		message: string,
		readonly data?: unknown,
	) {
		super(message);
	}
}

export class CouncilClient {
	#socket: { write(s: string): number; end(): void } | null = null;
	#pending = new Map<number, Pending>();
	#seq = 0;
	#buffer = "";
	#onEvent: ((params: unknown) => void) | null = null;

	static async connect(socketPath: string, tokenFile: string, client = "omp-cli"): Promise<CouncilClient> {
		const c = new CouncilClient();
		await c.#open(socketPath);
		const token = fs.readFileSync(tokenFile, "utf8").trim();
		await c.call("council.hello", { client, protocol: COUNCIL_IPC_PROTOCOL_VERSION, token });
		return c;
	}

	async #open(socketPath: string): Promise<void> {
		const self = this;
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		await Bun.connect({
			unix: socketPath,
			socket: {
				open(s) {
					self.#socket = s;
					resolve();
				},
				data(_s, chunk) {
					self.#onData(chunk.toString("utf8"));
				},
				close() {
					self.#socket = null;
					for (const p of self.#pending.values()) p.reject(new Error("council daemon closed the connection"));
					self.#pending.clear();
				},
				connectError(_s, error) {
					reject(error);
				},
			},
		}).catch(reject);
		return promise;
	}

	#onData(chunk: string): void {
		this.#buffer += chunk;
		let nl = this.#buffer.indexOf("\n");
		while (nl >= 0) {
			const line = this.#buffer.slice(0, nl);
			this.#buffer = this.#buffer.slice(nl + 1);
			nl = this.#buffer.indexOf("\n");
			if (!line.trim()) continue;
			const msg = JSON.parse(line) as {
				id?: number;
				result?: unknown;
				error?: { code: number; message: string; data?: unknown };
				method?: string;
				params?: unknown;
			};
			if (msg.method === "council.event") {
				this.#onEvent?.(msg.params);
				continue;
			}
			const p = typeof msg.id === "number" ? this.#pending.get(msg.id) : undefined;
			if (!p) continue;
			this.#pending.delete(msg.id as number);
			if (msg.error) p.reject(new CouncilRpcError(msg.error.code, msg.error.message, msg.error.data));
			else p.resolve(msg.result);
		}
	}

	call<M extends Method>(
		method: M,
		params: CouncilIpcMethods[M]["params"],
		presence?: PresenceProof,
	): Promise<CouncilIpcMethods[M]["result"]> {
		if (!this.#socket) return Promise.reject(new Error("not connected"));
		const id = ++this.#seq;
		const { promise, resolve, reject } = Promise.withResolvers<unknown>();
		this.#pending.set(id, { resolve, reject });
		this.#socket.write(
			`${JSON.stringify({ jsonrpc: "2.0", id, method, params, ...(presence ? { presence } : {}) })}\n`,
		);
		return promise as Promise<CouncilIpcMethods[M]["result"]>;
	}

	onEvent(cb: (params: unknown) => void): void {
		this.#onEvent = cb;
	}

	close(): void {
		this.#socket?.end();
		this.#socket = null;
	}
}
