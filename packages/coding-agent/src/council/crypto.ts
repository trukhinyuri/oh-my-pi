/**
 * Per-persona encryption for third-party-derived data (I8) with crypto-shred on revoke (A13).
 *
 * - Data keys: 32 random bytes per persona, wrapped with AES-256-GCM under a KEK and stored in
 *   `~/.omp/council/keys/<persona>.key`. On btrfs `keys/` is created as a nested subvolume, so the
 *   `/home` snapper snapshots never contain a key file: deleting it makes every snapshot copy of the
 *   ciphertext unreadable.
 * - KEK: 32 bytes in the GNOME keyring via `secret-tool` (attribute `service=omp-council`, `key=kek`).
 * - Payloads: `OCC1 ‖ iv(12) ‖ tag(16) ‖ ciphertext`, AAD = `omp-council:<persona>`.
 * - The memory signing key (I7) is wrapped the same way in `keys/signing.key`.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { CouncilPaths, PersonaCrypto } from "./contracts";
import { assertPersonaId, councilPath } from "./paths";

const MAGIC = Buffer.from("OCC1");
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** Source of the key-encryption key. */
export interface KekProvider {
	/**
	 * Returns the 32-byte KEK. With `create: false` keys wrapped under the existing KEK are on disk, so a KEK the
	 * provider cannot read (locked or not yet unlocked keyring, daemon not up) is an error, never a reason to mint
	 * a new one: a new KEK would overwrite the old one and make every wrapped key unreadable.
	 */
	getKek(options: { create: boolean }): Promise<Buffer>;
}

async function run(cmd: string[], stdin?: string): Promise<{ code: number; stdout: string; stderr: string }> {
	const proc = Bun.spawn(cmd, {
		stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { code, stdout, stderr };
}

/** KEK in the GNOME keyring (libsecret). */
export class SecretToolKekProvider implements KekProvider {
	#cached: Buffer | undefined;
	readonly #secretTool: string;

	constructor(secretTool = "secret-tool") {
		this.#secretTool = secretTool;
	}

	async getKek(options: { create: boolean }): Promise<Buffer> {
		if (this.#cached) return this.#cached;
		const lookup = await run([this.#secretTool, "lookup", "service", "omp-council", "key", "kek"]);
		if (lookup.code === 0 && lookup.stdout.trim().length > 0) {
			const kek = Buffer.from(lookup.stdout.trim(), "base64");
			if (kek.length !== 32) throw new Error("council KEK in the keyring is not 32 bytes");
			this.#cached = kek;
			return kek;
		}
		if (!options.create) {
			const detail = lookup.stderr.trim();
			throw new Error(
				`council KEK is not readable from the keyring (secret-tool lookup exit ${lookup.code}${detail ? `: ${detail}` : ""}); ` +
					"council keys are wrapped under it, so no new KEK is created. Unlock the keyring and retry.",
			);
		}
		const kek = randomBytes(32);
		const store = await run(
			[this.#secretTool, "store", "--label=omp council key-encryption key", "service", "omp-council", "key", "kek"],
			kek.toString("base64"),
		);
		if (store.code !== 0) {
			throw new Error(`secret-tool store failed (${store.code}): ${store.stderr.trim()}`);
		}
		this.#cached = kek;
		return kek;
	}
}

function seal(key: Buffer, plaintext: Uint8Array, aad: string): Buffer {
	const iv = randomBytes(IV_BYTES);
	const cipher = createCipheriv("aes-256-gcm", key, iv);
	cipher.setAAD(Buffer.from(aad));
	const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
	return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), ct]);
}

function open(key: Buffer, sealed: Uint8Array, aad: string): Buffer {
	const buf = Buffer.from(sealed);
	if (buf.length < MAGIC.length + IV_BYTES + TAG_BYTES || !buf.subarray(0, MAGIC.length).equals(MAGIC)) {
		throw new Error("council ciphertext: bad header");
	}
	const iv = buf.subarray(MAGIC.length, MAGIC.length + IV_BYTES);
	const tag = buf.subarray(MAGIC.length + IV_BYTES, MAGIC.length + IV_BYTES + TAG_BYTES);
	const ct = buf.subarray(MAGIC.length + IV_BYTES + TAG_BYTES);
	const decipher = createDecipheriv("aes-256-gcm", key, iv);
	decipher.setAAD(Buffer.from(aad));
	decipher.setAuthTag(tag);
	return Buffer.concat([decipher.update(ct), decipher.final()]);
}

/**
 * A wrapped key that does not authenticate under the KEK the keyring returns. AES-GCM cannot tell a replaced KEK from
 * a damaged file, so the message names both and the one safe action: restore the KEK, never delete the keys
 * (2026-11-06: a daemon started before the keyring unlocked minted a new KEK over the old one and crash-looped).
 */
export class CouncilKeyAuthError extends Error {
	constructor(
		readonly keyPath: string,
		cause: unknown,
	) {
		super(
			`${keyPath} does not authenticate under the council KEK from the keyring (${cause instanceof Error ? cause.message : String(cause)}): ` +
				"the KEK was replaced or the file is damaged. Do not delete keys; restore the previous KEK (secret-tool, service=omp-council key=kek) and restart.",
		);
		this.name = "CouncilKeyAuthError";
	}
}

function openWrapped(kek: Buffer, wrapped: Uint8Array, name: string, keyPath: string): Buffer {
	try {
		return open(kek, wrapped, `omp-council-key:${name}`);
	} catch (error) {
		throw new CouncilKeyAuthError(keyPath, error);
	}
}

/**
 * Read-only health of the key store: every wrapped key must open under the keyring's KEK. Never creates a KEK or a
 * key; an empty store is healthy (keys are made at the first daemon start).
 */
export async function verifyCouncilKeys(keysDir: string, kek: KekProvider): Promise<{ ok: boolean; detail: string }> {
	let names: string[];
	try {
		names = (await fs.readdir(keysDir)).filter(entry => entry.endsWith(".key")).sort();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, detail: `${keysDir}: no keys yet` };
		throw error;
	}
	if (names.length === 0) return { ok: true, detail: `${keysDir}: no keys yet` };
	let key: Buffer;
	try {
		key = await kek.getKek({ create: false });
	} catch (error) {
		return { ok: false, detail: error instanceof Error ? error.message : String(error) };
	}
	for (const file of names) {
		const keyPath = path.join(keysDir, file);
		try {
			openWrapped(key, await fs.readFile(keyPath), file.slice(0, -".key".length), keyPath);
		} catch (error) {
			return { ok: false, detail: error instanceof Error ? error.message : String(error) };
		}
	}
	return { ok: true, detail: `${names.length} wrapped key(s) open under the keyring KEK` };
}

async function exists(p: string): Promise<boolean> {
	try {
		await fs.lstat(p);
		return true;
	} catch {
		return false;
	}
}

/** Create `keysDir` as a btrfs subvolume when its parent is on btrfs (A13); a plain 0700 dir otherwise. */
export async function ensureKeysDir(keysDir: string): Promise<{ subvolume: boolean }> {
	if (await exists(keysDir)) {
		const probe = await run(["stat", "-f", "-c", "%T", keysDir]);
		const isBtrfs = probe.code === 0 && probe.stdout.trim() === "btrfs";
		if (!isBtrfs) return { subvolume: false };
		// The root directory of every btrfs subvolume has inode 256 (BTRFS_FIRST_FREE_OBJECTID); `btrfs subvolume show`
		// needs CAP_SYS_ADMIN and fails for the user even on a real subvolume.
		const { ino } = await fs.stat(keysDir);
		if (ino !== 256) {
			throw new Error(
				`${keysDir} exists on btrfs but is not a subvolume: snapshot copies of keys would survive revoke. Move it away and rerun.`,
			);
		}
		return { subvolume: true };
	}
	const parent = path.dirname(keysDir);
	await fs.mkdir(parent, { recursive: true, mode: 0o700 });
	const fsType = await run(["stat", "-f", "-c", "%T", parent]);
	if (fsType.code === 0 && fsType.stdout.trim() === "btrfs") {
		const created = await run(["btrfs", "subvolume", "create", keysDir]);
		if (created.code !== 0) {
			throw new Error(`btrfs subvolume create ${keysDir} failed: ${created.stderr.trim()}`);
		}
		await fs.chmod(keysDir, 0o700);
		return { subvolume: true };
	}
	await fs.mkdir(keysDir, { recursive: true, mode: 0o700 });
	return { subvolume: false };
}

/** Wrapped data key of a persona; its absence means the persona's private data was crypto-shredded. */
export function personaKeyPath(keysDir: string, personaId: string): string {
	assertPersonaId(personaId);
	return path.join(keysDir, `persona-${personaId}.key`);
}

export interface ShredResult {
	keyPath: string;
	/** sha256 of the wrapped key file that was deleted (for the receipt); null when no key existed. */
	wrappedKeySha256: string | null;
}

export class CouncilKeyStore implements PersonaCrypto {
	readonly #paths: CouncilPaths;
	readonly #kek: KekProvider;
	#keysReady: Promise<unknown> | undefined;
	readonly #dataKeys = new Map<string, Buffer>();

	constructor(paths: CouncilPaths, kek: KekProvider) {
		this.#paths = paths;
		this.#kek = kek;
	}

	#ensureKeys(): Promise<unknown> {
		this.#keysReady ??= ensureKeysDir(this.#paths.keysDir);
		return this.#keysReady;
	}

	#keyPath(name: string): string {
		return path.join(this.#paths.keysDir, `${name}.key`);
	}

	async #hasWrappedKeys(): Promise<boolean> {
		const entries = await fs.readdir(this.#paths.keysDir);
		return entries.some(entry => entry.endsWith(".key"));
	}

	async #loadOrCreate(name: string, create: boolean): Promise<Buffer | null> {
		const cached = this.#dataKeys.get(name);
		if (cached) return cached;
		await this.#ensureKeys();
		const keyPath = this.#keyPath(name);
		let wrapped: Buffer | null = null;
		try {
			wrapped = await fs.readFile(keyPath);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		}
		if (wrapped) {
			const kek = await this.#kek.getKek({ create: false });
			const key = openWrapped(kek, wrapped, name, keyPath);
			this.#dataKeys.set(name, key);
			return key;
		}
		if (!create) return null;
		// A KEK may be minted only while no key is wrapped under the current one.
		const kek = await this.#kek.getKek({ create: !(await this.#hasWrappedKeys()) });
		const key = randomBytes(32);
		const tmp = `${keyPath}.${process.pid}.tmp`;
		await fs.writeFile(tmp, seal(kek, key, `omp-council-key:${name}`), { mode: 0o600 });
		await fs.rename(tmp, keyPath);
		this.#dataKeys.set(name, key);
		return key;
	}

	privateDir(personaId: string): string {
		return councilPath.privateDir(this.#paths, personaId);
	}

	async encrypt(personaId: string, plaintext: Uint8Array): Promise<Uint8Array> {
		assertPersonaId(personaId);
		const key = await this.#loadOrCreate(`persona-${personaId}`, true);
		if (!key) throw new Error(`no data key for ${personaId}`);
		return seal(key, plaintext, `omp-council:${personaId}`);
	}

	async decrypt(personaId: string, ciphertext: Uint8Array): Promise<Uint8Array> {
		assertPersonaId(personaId);
		const key = await this.#loadOrCreate(`persona-${personaId}`, false);
		if (!key) throw new Error(`data key for ${personaId} is gone (revoked); the data is unrecoverable`);
		return open(key, ciphertext, `omp-council:${personaId}`);
	}

	/** Delete the persona's data key: all of its ciphertext, including snapshot copies, becomes unreadable. */
	async shred(personaId: string): Promise<ShredResult> {
		assertPersonaId(personaId);
		const keyPath = this.#keyPath(`persona-${personaId}`);
		this.#dataKeys.delete(`persona-${personaId}`);
		let wrappedKeySha256: string | null = null;
		try {
			const wrapped = await fs.readFile(keyPath);
			wrappedKeySha256 = createHash("sha256").update(wrapped).digest("hex");
			await fs.rm(keyPath);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		}
		return { keyPath, wrappedKeySha256 };
	}

	/** HMAC key for memory signatures (I7); created once, never leaves the keys dir. */
	async signingKey(): Promise<Buffer> {
		const key = await this.#loadOrCreate("signing", true);
		if (!key) throw new Error("council signing key unavailable");
		return key;
	}
}
