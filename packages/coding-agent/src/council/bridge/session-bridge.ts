/**
 * Session bridge (A11): every interactive omp / omp-local TUI session listens on
 * `$XDG_RUNTIME_DIR/omp-session-<sessionId>.sock` (0600, local only) so the
 * council daemon can read the transcript and post follow-up messages after
 * Yuri joined a persona to that session from the council window (presence
 * tier). Wire: newline-delimited JSON-RPC 2.0; the first call must be
 * `bridge.hello` with the token from `<sock>.token` (0600). The bridge never
 * executes tools or commands: a posted message is an ordinary user-visible
 * follow-up attributed to the persona, and slash commands are refused.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";

export const SESSION_BRIDGE_PROTOCOL = 1;

export interface BridgeTranscriptEntry {
	at: string;
	role: "user" | "assistant" | "tool";
	text: string;
}

/** What the bridge needs from a live session (adapter in bridge/attach.ts). */
export interface SessionBridgeHost {
	sessionId: string;
	cwd: string;
	title(): string;
	harness: "omp" | "omp-local";
	transcript(limit: number): BridgeTranscriptEntry[];
	post(text: string, from: string): Promise<void>;
	onDispose(cb: () => void): void;
}

export interface BridgeRegistration {
	sessionId: string;
	pid: number;
	cwd: string;
	harness: "omp" | "omp-local";
	socket: string;
	startedAt: string;
}

export function bridgeDir(runtimeDir: string): string {
	return path.join(runtimeDir, "omp-session-bridges");
}

export function bridgeSocketPath(runtimeDir: string, sessionId: string): string {
	return path.join(runtimeDir, `omp-session-${sessionId.replace(/[^A-Za-z0-9_-]/g, "")}.sock`);
}

/** Bridges of live sessions; stale registrations (dead pid) are skipped. */
export function listBridges(runtimeDir: string): BridgeRegistration[] {
	const dir = bridgeDir(runtimeDir);
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return [];
	}
	const out: BridgeRegistration[] = [];
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		try {
			const reg = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as BridgeRegistration;
			process.kill(reg.pid, 0);
			if (fs.existsSync(reg.socket)) out.push(reg);
		} catch {
			// dead or unreadable registration
		}
	}
	return out;
}

interface Conn {
	authed: boolean;
	buffer: string;
}

export class SessionBridgeServer {
	readonly #host: SessionBridgeHost;
	readonly #runtimeDir: string;
	readonly #socket: string;
	readonly #tokenFile: string;
	readonly #registration: string;
	#token = "";
	#listener: { stop(closeActive?: boolean): void } | null = null;

	constructor(host: SessionBridgeHost, runtimeDir: string) {
		this.#host = host;
		this.#runtimeDir = runtimeDir;
		this.#socket = bridgeSocketPath(runtimeDir, host.sessionId);
		this.#tokenFile = `${this.#socket}.token`;
		this.#registration = path.join(bridgeDir(runtimeDir), `${host.sessionId.replace(/[^A-Za-z0-9_-]/g, "")}.json`);
	}

	get socketPath(): string {
		return this.#socket;
	}

	start(): void {
		fs.mkdirSync(bridgeDir(this.#runtimeDir), { recursive: true, mode: 0o700 });
		fs.rmSync(this.#socket, { force: true });
		this.#token = crypto.randomBytes(32).toString("hex");
		fs.writeFileSync(this.#tokenFile, `${this.#token}\n`, { mode: 0o600 });
		const self = this;
		this.#listener = Bun.listen<Conn>({
			unix: this.#socket,
			socket: {
				open(s) {
					s.data = { authed: false, buffer: "" };
				},
				data(s, chunk) {
					s.data.buffer += chunk.toString("utf8");
					if (s.data.buffer.length > 1_048_576) {
						s.end();
						return;
					}
					let nl = s.data.buffer.indexOf("\n");
					while (nl >= 0) {
						const line = s.data.buffer.slice(0, nl);
						s.data.buffer = s.data.buffer.slice(nl + 1);
						if (line.trim())
							void self.#handle(s.data, line).then(reply => reply && s.write(`${JSON.stringify(reply)}\n`));
						nl = s.data.buffer.indexOf("\n");
					}
				},
			},
		});
		fs.chmodSync(this.#socket, 0o600);
		const reg: BridgeRegistration = {
			sessionId: this.#host.sessionId,
			pid: process.pid,
			cwd: this.#host.cwd,
			harness: this.#host.harness,
			socket: this.#socket,
			startedAt: new Date().toISOString(),
		};
		fs.writeFileSync(this.#registration, JSON.stringify(reg), { mode: 0o600 });
		this.#host.onDispose(() => this.stop());
	}

	stop(): void {
		this.#listener?.stop(true);
		this.#listener = null;
		for (const f of [this.#socket, this.#tokenFile, this.#registration]) fs.rmSync(f, { force: true });
	}

	async #handle(conn: Conn, line: string): Promise<unknown> {
		let req: { id?: string | number; method?: string; params?: Record<string, unknown> };
		try {
			req = JSON.parse(line);
		} catch {
			return { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } };
		}
		const id = req.id ?? null;
		const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
		const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
		const p = req.params ?? {};
		try {
			if (req.method === "bridge.hello") {
				const given = Buffer.from(String(p.token ?? ""));
				const want = Buffer.from(this.#token);
				if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return fail(-32001, "bad token");
				conn.authed = true;
				return ok({
					protocol: SESSION_BRIDGE_PROTOCOL,
					sessionId: this.#host.sessionId,
					title: this.#host.title(),
					harness: this.#host.harness,
				});
			}
			if (!conn.authed) return fail(-32001, "bridge.hello first");
			if (req.method === "bridge.transcript") {
				const limit = Math.max(1, Math.min(500, Number(p.limit ?? 50)));
				return ok(this.#host.transcript(limit));
			}
			if (req.method === "bridge.post") {
				const text = String(p.text ?? "").trim();
				const from = String(p.from ?? "council").slice(0, 64);
				if (!text) return fail(-32602, "empty message");
				// A persona message is never a command for this session.
				if (text.startsWith("/") || text.startsWith("!"))
					return fail(-32602, "slash/shell commands are not accepted over the bridge");
				await this.#host.post(text, from);
				return ok({ ok: true });
			}
			return fail(-32601, `unknown method ${req.method}`);
		} catch (error) {
			logger.debug("session bridge: request failed", { error: String(error) });
			return fail(-32603, error instanceof Error ? error.message : String(error));
		}
	}
}

/** Daemon-side client for one bridge. */
export class SessionBridgeClient {
	readonly #socket: string;
	#seq = 0;

	constructor(socket: string) {
		this.#socket = socket;
	}

	async #call<T>(calls: Array<{ method: string; params: Record<string, unknown> }>): Promise<T> {
		const token = fs.readFileSync(`${this.#socket}.token`, "utf8").trim();
		const frames = [{ method: "bridge.hello", params: { token } }, ...calls].map(c => ({
			jsonrpc: "2.0",
			id: ++this.#seq,
			...c,
		}));
		const lastId = frames[frames.length - 1].id;
		const { promise, resolve, reject } = Promise.withResolvers<T>();
		let buffer = "";
		const timer = setTimeout(() => reject(new Error("session bridge timeout")), 10_000);
		await Bun.connect({
			unix: this.#socket,
			socket: {
				open(s) {
					for (const f of frames) s.write(`${JSON.stringify(f)}\n`);
				},
				data(s, chunk) {
					buffer += chunk.toString("utf8");
					let nl = buffer.indexOf("\n");
					while (nl >= 0) {
						const msg = JSON.parse(buffer.slice(0, nl)) as {
							id: number;
							result?: unknown;
							error?: { message: string };
						};
						buffer = buffer.slice(nl + 1);
						if (msg.error) {
							clearTimeout(timer);
							s.end();
							reject(new Error(msg.error.message));
							return;
						}
						if (msg.id === lastId) {
							clearTimeout(timer);
							s.end();
							resolve(msg.result as T);
							return;
						}
						nl = buffer.indexOf("\n");
					}
				},
				connectError(_s, error) {
					clearTimeout(timer);
					reject(error);
				},
			},
		});
		return promise;
	}

	transcript(limit: number): Promise<BridgeTranscriptEntry[]> {
		return this.#call([{ method: "bridge.transcript", params: { limit } }]);
	}

	post(text: string, from: string): Promise<{ ok: boolean }> {
		return this.#call([{ method: "bridge.post", params: { text, from } }]);
	}
}
