/**
 * Encrypted per-persona files under `crypto.privateDir(personaId)` (I8, A13). Plaintext never touches disk:
 * every file is a single AES envelope produced by the core `PersonaCrypto`.
 *
 * Layout (consumed by core render/RAG):
 * - `corpus/<corpusId>.jsonl.enc`        redacted source chunks  {id, source, lines, sha256, text}
 * - `corpus/<corpusId>.manifest.json.enc` provenance of one ingest
 * - `knowledge/facts.jsonl.enc`          cited knowledge facts (IngestedFact)
 * - `style/exemplars.jsonl.enc`          verbatim style exemplars (StyleExemplar)
 * - `adapters/<id>.tar.enc`              trained LoRA adapters
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { PersonaCrypto } from "../contracts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export async function writeEncrypted(
	crypto: PersonaCrypto,
	personaId: string,
	rel: string,
	data: Uint8Array,
): Promise<string> {
	const file = path.join(crypto.privateDir(personaId), rel);
	await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	const tmp = `${file}.${process.pid}.tmp`;
	await Bun.write(tmp, await crypto.encrypt(personaId, data));
	await fs.chmod(tmp, 0o600);
	await fs.rename(tmp, file);
	return file;
}

export async function readEncrypted(crypto: PersonaCrypto, personaId: string, rel: string): Promise<Uint8Array | null> {
	const file = path.join(crypto.privateDir(personaId), rel);
	let ciphertext: Uint8Array;
	try {
		ciphertext = new Uint8Array(await Bun.file(file).arrayBuffer());
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	return crypto.decrypt(personaId, ciphertext);
}

export async function readEncryptedJsonl<T>(crypto: PersonaCrypto, personaId: string, rel: string): Promise<T[]> {
	const bytes = await readEncrypted(crypto, personaId, rel);
	if (!bytes) return [];
	return decoder
		.decode(bytes)
		.split("\n")
		.filter(line => line.trim() !== "")
		.map(line => JSON.parse(line) as T);
}

export async function writeEncryptedJsonl<T>(
	crypto: PersonaCrypto,
	personaId: string,
	rel: string,
	rows: T[],
): Promise<string> {
	return writeEncrypted(crypto, personaId, rel, encoder.encode(rows.map(r => `${JSON.stringify(r)}\n`).join("")));
}

/** Append-only update: decrypt, append, re-encrypt (single writer per persona is the caller's lock). */
export async function appendEncryptedJsonl<T>(
	crypto: PersonaCrypto,
	personaId: string,
	rel: string,
	rows: T[],
): Promise<string> {
	const existing = await readEncryptedJsonl<T>(crypto, personaId, rel);
	return writeEncryptedJsonl(crypto, personaId, rel, [...existing, ...rows]);
}
