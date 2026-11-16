/**
 * IPC authentication pieces for invariant I11 / A12:
 * - the bearer token (`~/.omp/council/ipc.token`, 0600) grants `read` + `act`;
 * - `presence` additionally needs a single-use PresenceProof MAC'd with a key the
 *   desktop main process registered on its own connection;
 * - `relax_privacy` / `consent` additionally need polkit authorization of the
 *   peer process (`pkcheck --action-id com.omp.council.relax`, non-interactive
 *   re-check of the kept authorization obtained by the client).
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { canonicalJson, type PresenceProof } from "../ipc-protocol";

export const POLKIT_RELAX_ACTION = "com.omp.council.relax";
export const PRESENCE_MAX_SKEW_MS = 30_000;

/** Read the token, creating a fresh 256-bit one (0600) on first start. */
export function ensureToken(file: string): string {
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	try {
		const existing = fs.readFileSync(file, "utf8").trim();
		const mode = fs.statSync(file).mode & 0o777;
		if (mode !== 0o600) fs.chmodSync(file, 0o600);
		if (/^[0-9a-f]{64}$/.test(existing)) return existing;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	const token = crypto.randomBytes(32).toString("hex");
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, `${token}\n`, { mode: 0o600 });
	fs.renameSync(tmp, file);
	return token;
}

export function tokensEqual(expected: string, given: unknown): boolean {
	if (typeof given !== "string") return false;
	const a = Buffer.from(expected, "utf8");
	const b = Buffer.from(given, "utf8");
	return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function presenceMessage(proof: Pick<PresenceProof, "id" | "at">, method: string, params: unknown): string {
	const digest = crypto
		.createHash("sha256")
		.update(canonicalJson(params ?? {}))
		.digest("hex");
	return `${proof.id}.${proof.at}.${method}.${digest}`;
}

/** Client-side helper (desktop main, tests): mint a proof for one request. */
export function mintPresenceProof(key: Buffer, method: string, params: unknown, at = Date.now()): PresenceProof {
	const id = crypto.randomBytes(16).toString("base64url");
	const mac = crypto
		.createHmac("sha256", key)
		.update(presenceMessage({ id, at }, method, params))
		.digest("base64");
	return { id, at, mac };
}

export type PresenceFailure = "not_registered" | "malformed" | "skew" | "replay" | "bad_mac";

/**
 * Holds the one live presence-key registration and the replay window.
 * Proofs are only accepted on the connection that registered the key.
 */
export class PresenceVerifier {
	#owner: string | null = null;
	#key: Buffer | null = null;
	#seen = new Map<string, number>();
	readonly #now: () => number;

	constructor(now: () => number = Date.now) {
		this.#now = now;
	}

	get registeredConnection(): string | null {
		return this.#owner;
	}

	register(connectionId: string, keyBase64: unknown): boolean {
		if (typeof keyBase64 !== "string") return false;
		const key = Buffer.from(keyBase64, "base64");
		if (key.length !== 32) return false;
		if (this.#owner !== null && this.#owner !== connectionId) return false;
		this.#owner = connectionId;
		this.#key = key;
		return true;
	}

	/** Drop the registration when its connection closes. */
	release(connectionId: string): void {
		if (this.#owner !== connectionId) return;
		this.#owner = null;
		this.#key = null;
	}

	verify(connectionId: string, proof: unknown, method: string, params: unknown): PresenceFailure | null {
		if (!this.#key || this.#owner !== connectionId) return "not_registered";
		if (!proof || typeof proof !== "object") return "malformed";
		const { id, at, mac } = proof as Partial<PresenceProof>;
		if (typeof id !== "string" || id.length < 16 || typeof mac !== "string" || typeof at !== "number") {
			return "malformed";
		}
		const now = this.#now();
		if (!Number.isFinite(at) || Math.abs(now - at) > PRESENCE_MAX_SKEW_MS) return "skew";
		this.#gc(now);
		if (this.#seen.has(id)) return "replay";
		const expected = crypto
			.createHmac("sha256", this.#key)
			.update(presenceMessage({ id, at }, method, params))
			.digest();
		const given = Buffer.from(mac, "base64");
		if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return "bad_mac";
		this.#seen.set(id, at + 2 * PRESENCE_MAX_SKEW_MS);
		return null;
	}

	#gc(now: number): void {
		for (const [id, expires] of this.#seen) if (expires < now) this.#seen.delete(id);
	}
}

export type PolkitChecker = (peer: { pid: number; uid: number }) => Promise<boolean>;

/** Process start time (clock ticks since boot, field 22 of /proc/<pid>/stat) pins the subject against pid reuse. */
function processStartTime(pid: number): string | null {
	try {
		const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
		const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		return fields[19] ?? null;
	} catch {
		return null;
	}
}

/** Non-interactive re-check of the peer's kept polkit authorization. */
export const pkcheckPeer: PolkitChecker = async ({ pid, uid }) => {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	const start = processStartTime(pid);
	if (!start) return false;
	const proc = Bun.spawn(["pkcheck", "--action-id", POLKIT_RELAX_ACTION, "--process", `${pid},${start},${uid}`], {
		stdin: "ignore",
		stdout: "ignore",
		stderr: "ignore",
	});
	return (await proc.exited) === 0;
};
