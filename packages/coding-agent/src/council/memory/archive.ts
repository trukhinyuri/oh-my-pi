/**
 * Encrypted backup archive of the council (spec §12 "encrypted backup/export/import").
 *
 * Contents: everything under `~/.omp/council` (personas, chats, outbox, feed, positions, watch rules,
 * routines, missions, consent records, brain state, persona private data) and the `90 Council/`
 * notes — minus keys/, ipc.token, locks, sockets, temp files, import backups, git internals, and the
 * private data of personas whose key is gone (crypto-shred stays effective).
 *
 * Format: `OCAR` ‖ version(1) ‖ log2N ‖ r ‖ p ‖ salt(16) ‖ nonce(12) ‖ AES-256-GCM(gzip(JSON)) ‖ tag(16);
 * the key is scrypt(passphrase, salt) and the header is the AAD. Import authenticates the whole
 * archive before it writes anything, backs up every file it replaces, and re-signs nothing: notes
 * signed with another machine's key no longer verify and are read as `external_unsigned`.
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, scrypt } from "node:crypto";
import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { CouncilPaths } from "../contracts";
import { personaKeyPath } from "../crypto";
import type { MemoryGit } from "./git";
import { parseMemoryNote } from "./note";
import { verifyItemSignature } from "./signing";

const MAGIC = Buffer.from("OCAR");
const FORMAT_VERSION = 1;
const LOG2_N = 17;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const HEADER_BYTES = MAGIC.length + 4 + 16 + 12;
const TAG_BYTES = 16;
export const MIN_PASSPHRASE_CHARS = 12;
const IMPORT_BACKUPS = "import-backups";

interface ArchiveEntry {
	root: "council" | "memory";
	path: string;
	mode: number;
	data: string;
}

interface ArchivePayload {
	format: "omp-council-archive";
	version: number;
	createdAt: string;
	signingKeyFingerprint: string;
	entries: ArchiveEntry[];
}

export interface ArchiveDeps {
	paths: CouncilPaths;
	signingKey: Uint8Array;
	git: MemoryGit;
	now?: () => Date;
}

export interface ImportResult {
	personas: number;
	items: number;
	/** Plain-language consequences the user must see (foreign signing key, shredded data, …). */
	warnings: string[];
	backupDir?: string;
}

export function assertStrongPassphrase(passphrase: string): void {
	if ([...passphrase].length < MIN_PASSPHRASE_CHARS) {
		throw new Error(`archive passphrase must have at least ${MIN_PASSPHRASE_CHARS} characters`);
	}
	if (new Set(passphrase).size < 4) throw new Error("archive passphrase is too repetitive");
}

function deriveKey(passphrase: string, salt: Buffer, log2N: number, r: number, p: number): Promise<Buffer> {
	const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
	const N = 2 ** log2N;
	scrypt(passphrase.normalize("NFC"), salt, 32, { N, r, p, maxmem: 256 * N * r }, (err, key) =>
		err ? reject(err) : resolve(key),
	);
	return promise;
}

function signingFingerprint(key: Uint8Array): string {
	return createHmac("sha256", key).update("omp-council-signing-key-fingerprint").digest("hex").slice(0, 16);
}

function isExcludedCouncilPath(rel: string, paths: CouncilPaths): boolean {
	const top = rel.split("/")[0];
	if (top === IMPORT_BACKUPS || top === "keys" || top === "verdict-cwd") return true;
	if (path.join(paths.root, rel).startsWith(`${paths.keysDir}${path.sep}`)) return true;
	const base = path.basename(rel);
	return base === "ipc.token" || base.endsWith(".lock") || base.endsWith(".tmp") || base.endsWith(".sock");
}

async function walk(root: string, skip: (rel: string, entry: Dirent) => boolean): Promise<string[]> {
	const out: string[] = [];
	const visit = async (rel: string): Promise<void> => {
		let entries: Dirent[];
		try {
			entries = await fs.readdir(path.join(root, rel), { withFileTypes: true });
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
			throw err;
		}
		for (const entry of entries) {
			const child = rel ? `${rel}/${entry.name}` : entry.name;
			if (skip(child, entry)) continue;
			if (entry.isDirectory()) await visit(child);
			else if (entry.isFile()) out.push(child);
		}
	};
	await visit("");
	return out.sort();
}

async function exists(file: string): Promise<boolean> {
	try {
		await fs.lstat(file);
		return true;
	} catch {
		return false;
	}
}

export async function exportCouncilArchive(
	deps: ArchiveDeps,
	targetPath: string,
	passphrase: string,
): Promise<{ path: string; bytes: number; sha256: string }> {
	assertStrongPassphrase(passphrase);
	const { paths } = deps;
	const shredded = new Set<string>();
	const councilFiles = await walk(paths.root, (rel, entry) => {
		if (isExcludedCouncilPath(rel, paths)) return true;
		return !entry.isDirectory() && !entry.isFile();
	});
	const entries: ArchiveEntry[] = [];
	for (const rel of councilFiles) {
		const parts = rel.split("/");
		if (parts[0] === "private" && parts[1]) {
			if (shredded.has(parts[1])) continue;
			if (!(await exists(personaKeyPath(paths.keysDir, parts[1])))) {
				shredded.add(parts[1]);
				continue;
			}
		}
		const full = path.join(paths.root, rel);
		const stat = await fs.stat(full);
		entries.push({
			root: "council",
			path: rel,
			mode: stat.mode & 0o777,
			data: (await fs.readFile(full)).toString("base64"),
		});
	}
	const memoryFiles = await walk(
		paths.memoryRoot,
		(rel, entry) => rel === ".git" || rel.startsWith(".git/") || (!entry.isDirectory() && !entry.isFile()),
	);
	for (const rel of memoryFiles) {
		const full = path.join(paths.memoryRoot, rel);
		const stat = await fs.stat(full);
		entries.push({
			root: "memory",
			path: rel,
			mode: stat.mode & 0o777,
			data: (await fs.readFile(full)).toString("base64"),
		});
	}
	const payload: ArchivePayload = {
		format: "omp-council-archive",
		version: FORMAT_VERSION,
		createdAt: (deps.now?.() ?? new Date()).toISOString(),
		signingKeyFingerprint: signingFingerprint(deps.signingKey),
		entries,
	};
	const plain = Bun.gzipSync(new TextEncoder().encode(JSON.stringify(payload)));
	const salt = randomBytes(16);
	const nonce = randomBytes(12);
	const header = Buffer.concat([MAGIC, Buffer.from([FORMAT_VERSION, LOG2_N, SCRYPT_R, SCRYPT_P]), salt, nonce]);
	const key = await deriveKey(passphrase, salt, LOG2_N, SCRYPT_R, SCRYPT_P);
	const cipher = createCipheriv("aes-256-gcm", key, nonce);
	cipher.setAAD(header);
	const sealed = Buffer.concat([header, cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
	await fs.mkdir(path.dirname(targetPath), { recursive: true });
	const tmp = `${targetPath}.${process.pid}.tmp`;
	await fs.writeFile(tmp, sealed, { mode: 0o600 });
	await fs.rename(tmp, targetPath);
	return { path: targetPath, bytes: sealed.length, sha256: createHash("sha256").update(sealed).digest("hex") };
}

/** Decrypt and authenticate; throws before anything is written when the passphrase or bytes are wrong. */
export async function openCouncilArchive(sourcePath: string, passphrase: string): Promise<ArchivePayload> {
	const sealed = await fs.readFile(sourcePath);
	if (sealed.length < HEADER_BYTES + TAG_BYTES || !sealed.subarray(0, MAGIC.length).equals(MAGIC)) {
		throw new Error("not an omp council archive");
	}
	const [version, log2N, r, p] = sealed.subarray(MAGIC.length, MAGIC.length + 4);
	if (version !== FORMAT_VERSION) throw new Error(`unsupported council archive version ${version}`);
	if (log2N < 14 || log2N > 20 || r < 1 || r > 16 || p < 1 || p > 4)
		throw new Error("council archive has invalid KDF parameters");
	const header = sealed.subarray(0, HEADER_BYTES);
	const salt = sealed.subarray(MAGIC.length + 4, MAGIC.length + 20);
	const nonce = sealed.subarray(MAGIC.length + 20, HEADER_BYTES);
	const body = sealed.subarray(HEADER_BYTES, sealed.length - TAG_BYTES);
	const tag = sealed.subarray(sealed.length - TAG_BYTES);
	const key = await deriveKey(passphrase, Buffer.from(salt), log2N, r, p);
	const decipher = createDecipheriv("aes-256-gcm", key, nonce);
	decipher.setAAD(header);
	decipher.setAuthTag(tag);
	let plain: Buffer;
	try {
		plain = Buffer.concat([decipher.update(body), decipher.final()]);
	} catch {
		throw new Error("council archive did not authenticate: wrong passphrase or the file was modified");
	}
	const payload = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(plain)))) as ArchivePayload;
	if (payload.format !== "omp-council-archive" || !Array.isArray(payload.entries))
		throw new Error("council archive payload is malformed");
	for (const entry of payload.entries) {
		const normalized = path.posix.normalize(entry.path);
		if (
			(entry.root !== "council" && entry.root !== "memory") ||
			normalized !== entry.path ||
			normalized.startsWith("../") ||
			normalized === ".." ||
			path.posix.isAbsolute(normalized) ||
			typeof entry.data !== "string"
		) {
			throw new Error(`council archive entry escapes its root: ${entry.root}/${entry.path}`);
		}
	}
	return payload;
}

export async function importCouncilArchive(
	deps: ArchiveDeps,
	sourcePath: string,
	passphrase: string,
): Promise<ImportResult> {
	const payload = await openCouncilArchive(sourcePath, passphrase);
	const { paths } = deps;
	const stamp = (deps.now?.() ?? new Date()).toISOString().replace(/[:.]/g, "-");
	const backupDir = path.join(paths.root, IMPORT_BACKUPS, stamp);
	let backedUp = 0;
	const memoryPaths: string[] = [];
	let personas = 0;
	let items = 0;
	let foreignKnowledge = 0;
	const privatePersonas = new Set<string>();
	for (const entry of payload.entries) {
		if (entry.root === "council" && isExcludedCouncilPath(entry.path, paths)) continue;
		const root = entry.root === "council" ? paths.root : paths.memoryRoot;
		const target = path.join(root, entry.path);
		const data = Buffer.from(entry.data, "base64");
		if (entry.root === "council" && /^personas\/[^/]+\/persona\.yml$/.test(entry.path)) personas++;
		if (entry.root === "council" && entry.path.startsWith("private/")) privatePersonas.add(entry.path.split("/")[1]);
		if (entry.root === "memory") {
			const note = entry.path.endsWith(".md") ? parseMemoryNote(data.toString("utf8")) : undefined;
			if (note) {
				items++;
				if (note.partition === "knowledge" && !verifyItemSignature(deps.signingKey, note)) foreignKnowledge++;
			}
		}
		if (await exists(target)) {
			const current = await fs.readFile(target);
			if (current.equals(data)) continue;
			const backup = path.join(backupDir, entry.root, entry.path);
			await fs.mkdir(path.dirname(backup), { recursive: true, mode: 0o700 });
			await fs.copyFile(target, backup);
			backedUp++;
		}
		await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
		const tmp = `${target}.${process.pid}.import.tmp`;
		await fs.writeFile(tmp, data, { mode: entry.mode || 0o600 });
		await fs.rename(tmp, target);
		if (entry.root === "memory") memoryPaths.push(entry.path);
	}
	if (memoryPaths.length > 0)
		await deps.git.commit(memoryPaths, `import council archive ${path.basename(sourcePath)}`);
	const warnings: string[] = [];
	if (payload.signingKeyFingerprint !== signingFingerprint(deps.signingKey)) {
		warnings.push(
			"the archive was signed on another machine: its notes do not verify here and are read as external_unsigned",
		);
	}
	if (foreignKnowledge > 0) {
		warnings.push(
			`${foreignKnowledge} knowledge item(s) do not verify with this machine's signing key and cannot feed verdicts`,
		);
	}
	const keyless: string[] = [];
	for (const id of privatePersonas) if (!(await exists(personaKeyPath(paths.keysDir, id)))) keyless.push(id);
	if (keyless.length > 0) {
		warnings.push(
			`private data of ${keyless.join(", ")} came without keys (keys never leave this machine) and stays unreadable`,
		);
	}
	return { personas, items, warnings, backupDir: backedUp > 0 ? backupDir : undefined };
}
