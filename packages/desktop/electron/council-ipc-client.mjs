// Council daemon IPC client: newline-delimited JSON-RPC 2.0 over the daemon's unix socket.
// Connection target is derived only from the install name and the environment of the desktop process
// (XDG_RUNTIME_DIR / OMP_COUNCIL_ROOT), never from renderer input or URLs (CVE-2026-25253 lesson).

import { EventEmitter } from "node:events";
import * as fsp from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

export const COUNCIL_PROTOCOL_VERSION = 1;
export const COUNCIL_EVENT_TOPICS = Object.freeze([
	"chat",
	"activity",
	"call",
	"controls",
	"perception_indicator",
	"notifications",
	"routines",
	"status",
	"gateway",
]);
export const COUNCIL_IPC_ERRORS = Object.freeze({
	unauthorized: -32001,
	tierDenied: -32003,
	presenceRequired: -32004,
	protocolMismatch: -32005,
});
const RECONNECT_BACKOFF_MS = [200, 400, 800, 1600, 3000, 5000];
const SLOW_RETRY_MS = 15_000;
const DEFAULT_TIMEOUT_MS = 20_000;

export function councilRoot(env = process.env) {
	return env.OMP_COUNCIL_ROOT || path.join(os.homedir(), ".omp", "council");
}

export function councilSocketPath(install, env = process.env) {
	if (install !== "main" && install !== "local") throw new Error(`invalid install: ${String(install)}`);
	const runtimeDir = env.XDG_RUNTIME_DIR || path.join("/run/user", String(process.getuid?.() ?? 1000));
	return path.join(runtimeDir, `omp-council-${install}.sock`);
}

export class CouncilIpcError extends Error {
	constructor(code, message, data) {
		super(message);
		this.name = "CouncilIpcError";
		this.code = code;
		this.data = data;
	}
}

/**
 * Events: "state" (ConnectionState), "event" (CouncilEvent), "online" (hello result), "desync" (a frame from the
 * daemon could not be parsed: events may have been lost, the subscription should be rebuilt).
 * ConnectionState.status: connecting | online | offline | unauthorized | protocol_mismatch.
 */
export class CouncilIpcClient extends EventEmitter {
	#install;
	#env;
	#presenceKey;
	#clientName;
	#socket = null;
	#buffer = "";
	#nextId = 1;
	#pending = new Map();
	#attempt = 0;
	#timer = null;
	#stopped = true;
	/** @type {{ status: string, install: string, since: number, detail?: string }} */
	#state;
	#hello = null;

	constructor({ install = "main", env = process.env, presenceKey, clientName = "omp-desktop" }) {
		super();
		this.#install = install;
		this.#env = env;
		this.#presenceKey = presenceKey;
		this.#clientName = clientName;
		this.#state = { status: "connecting", install, since: Date.now() };
	}

	get state() {
		return this.#state;
	}

	get install() {
		return this.#install;
	}

	get hello() {
		return this.#hello;
	}

	start() {
		if (!this.#stopped) return;
		this.#stopped = false;
		this.#connect();
	}

	stop() {
		this.#stopped = true;
		clearTimeout(this.#timer);
		this.#timer = null;
		this.#teardown(new CouncilIpcError("offline", "client stopped"));
	}

	/** Switches the daemon this client talks to (enum-validated). */
	setInstall(install) {
		councilSocketPath(install, this.#env);
		if (install === this.#install) return;
		this.#install = install;
		this.#teardown(new CouncilIpcError("offline", "install switched"));
		this.#attempt = 0;
		this.#setState("connecting");
		if (!this.#stopped) this.#connect();
	}

	/** Forces an immediate reconnect attempt (user pressed "retry"). */
	retryNow() {
		if (this.#stopped || this.#state.status === "online") return;
		clearTimeout(this.#timer);
		this.#attempt = 0;
		this.#connect();
	}

	/**
	 * Drops the current connection and reconnects at once: a fresh hello, presence registration and subscription.
	 * Used when the renderer finds daemon state that no live event delivered (a lost or dead subscription).
	 */
	reconnect() {
		if (this.#stopped) return;
		clearTimeout(this.#timer);
		this.#timer = null;
		this.#attempt = 0;
		this.#teardown(new CouncilIpcError("offline", "resubscribing"));
		this.#setState("connecting", "resync");
		this.#connect();
	}

	/**
	 * @param {string} method
	 * @param {unknown} [params]
	 * @param {{ presence?: { id: string, at: number, mac: string }, timeoutMs?: number }} [opts]
	 * @returns {Promise<any>}
	 */
	request(method, params = {}, { presence, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
		if (this.#state.status !== "online" || !this.#socket) {
			return Promise.reject(new CouncilIpcError("offline", `council daemon ${this.#state.status}`));
		}
		return this.#send(method, params, presence, timeoutMs);
	}

	#send(method, params, presence, timeoutMs) {
		const id = this.#nextId++;
		const message = { jsonrpc: "2.0", id, method, params };
		if (presence) message.presence = presence;
		const { promise, resolve, reject } = Promise.withResolvers();
		const timer = setTimeout(() => {
			this.#pending.delete(id);
			reject(new CouncilIpcError("timeout", `${method} timed out after ${timeoutMs} ms`));
		}, timeoutMs);
		this.#pending.set(id, { resolve, reject, timer, method });
		this.#socket.write(`${JSON.stringify(message)}\n`);
		return promise;
	}

	#setState(status, detail) {
		this.#state = { status, install: this.#install, since: Date.now(), ...(detail ? { detail } : {}) };
		this.emit("state", this.#state);
	}

	async #connect() {
		if (this.#stopped) return;
		clearTimeout(this.#timer);
		this.#timer = null;
		let token;
		try {
			token = (await fsp.readFile(path.join(councilRoot(this.#env), "ipc.token"), "utf8")).trim();
		} catch {
			this.#setState("unauthorized", "token_missing");
			this.#schedule(SLOW_RETRY_MS);
			return;
		}
		if (this.#stopped) return;
		const socketPath = councilSocketPath(this.#install, this.#env);
		const socket = net.createConnection(socketPath);
		this.#socket = socket;
		this.#buffer = "";
		socket.setEncoding("utf8");
		socket.on("data", chunk => this.#onData(chunk));
		socket.on("error", () => {});
		socket.on("close", () => {
			if (this.#socket !== socket) return;
			this.#teardown(new CouncilIpcError("offline", "council daemon disconnected"));
			if (this.#state.status === "online" || this.#state.status === "connecting")
				this.#setState("offline", "disconnected");
			this.#scheduleBackoff();
		});
		socket.on("connect", async () => {
			try {
				const hello = await this.#send(
					"council.hello",
					{ client: this.#clientName, protocol: COUNCIL_PROTOCOL_VERSION, token },
					undefined,
					5_000,
				);
				if (hello?.protocol !== COUNCIL_PROTOCOL_VERSION) {
					this.#setState("protocol_mismatch", `daemon protocol ${hello?.protocol}`);
					this.#closeAndRetry(SLOW_RETRY_MS);
					return;
				}
				if (this.#presenceKey) {
					await this.#send("council.presence.register", { key: this.#presenceKey }, undefined, 5_000);
				}
				await this.#send("council.events.subscribe", { topics: [...COUNCIL_EVENT_TOPICS] }, undefined, 5_000);
				this.#hello = hello;
				this.#attempt = 0;
				this.#setState("online");
				this.emit("online", hello);
			} catch (err) {
				const code = err instanceof CouncilIpcError ? err.code : undefined;
				if (code === COUNCIL_IPC_ERRORS.unauthorized) {
					this.#setState("unauthorized", "token_rejected");
					this.#closeAndRetry(SLOW_RETRY_MS);
				} else if (code === COUNCIL_IPC_ERRORS.protocolMismatch) {
					this.#setState("protocol_mismatch", err.message);
					this.#closeAndRetry(SLOW_RETRY_MS);
				} else {
					this.#setState("offline", err instanceof Error ? err.message : String(err));
					this.#closeAndRetry();
				}
			}
		});
	}

	#closeAndRetry(delayMs) {
		const socket = this.#socket;
		this.#socket = null;
		this.#teardown(new CouncilIpcError("offline", "handshake failed"));
		socket?.destroy();
		if (delayMs) this.#schedule(delayMs);
		else this.#scheduleBackoff();
	}

	#scheduleBackoff() {
		const delay = RECONNECT_BACKOFF_MS[Math.min(this.#attempt, RECONNECT_BACKOFF_MS.length - 1)];
		this.#attempt += 1;
		this.#schedule(delay);
	}

	#schedule(delayMs) {
		if (this.#stopped) return;
		clearTimeout(this.#timer);
		this.#timer = setTimeout(() => this.#connect(), delayMs);
	}

	#teardown(error) {
		for (const [id, entry] of this.#pending) {
			clearTimeout(entry.timer);
			entry.reject(error);
			this.#pending.delete(id);
		}
		const socket = this.#socket;
		this.#socket = null;
		if (socket && !socket.destroyed) socket.destroy();
	}

	#onData(chunk) {
		this.#buffer += chunk;
		let newline = this.#buffer.indexOf("\n");
		while (newline !== -1) {
			const line = this.#buffer.slice(0, newline).trim();
			this.#buffer = this.#buffer.slice(newline + 1);
			if (line) this.#onLine(line);
			newline = this.#buffer.indexOf("\n");
		}
	}

	#onLine(line) {
		let message;
		try {
			message = JSON.parse(line);
		} catch {
			this.emit("desync", line.length);
			return;
		}
		if (message?.method === "council.event" && message.params?.event) {
			this.emit("event", message.params.event);
			return;
		}
		const entry = this.#pending.get(message?.id);
		if (!entry) return;
		this.#pending.delete(message.id);
		clearTimeout(entry.timer);
		if (message.error) {
			entry.reject(new CouncilIpcError(message.error.code, message.error.message ?? "error", message.error.data));
		} else {
			entry.resolve(message.result);
		}
	}
}
