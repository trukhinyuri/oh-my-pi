/**
 * Persona memory (I6, I7, A1, A6, A9).
 *
 * - Yuri-facing items go to `90 Council/<persona>/<partition>/<yyyy-mm>/<id>.md` through the daemon's
 *   Basic Memory child, then the folder is committed to git.
 * - Third-party-derived items (they carry a `consentId`) never reach the vault or BM: they are
 *   AES-256-GCM sealed under the persona key in `~/.omp/council/private/<persona>/memory/` (I8).
 * - Append-only: forget/revoke are the only deletions; supersession sets `validTo` (bitemporal).
 * - Every read re-verifies the HMAC signature. Notes that fail it are `external_unsigned`, or
 *   `yuri_edited` when git shows Yuri changed them in Obsidian (A9). Neither can become a VerdictFact.
 * - Ranking decays with age (R = e^{−t/S}); decay never hides an item.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { CouncilPaths, MemoryStore, PersonaCrypto } from "../contracts";
import { assertPersonaId } from "../paths";
import type { MemoryItem } from "../types";
import type { BmClient } from "./bm-client";
import type { MemoryGit } from "./git";
import { memoryNotePath, parseMemoryNote, renderMemoryNote } from "./note";
import { signItem, verifyItemSignature } from "./signing";
import { type ArchiveDeps, exportCouncilArchive, type ImportResult, importCouncilArchive } from "./archive";

const DAY_MS = 86_400_000;
const DECAY_DAYS: Record<MemoryItem["partition"], number> = { knowledge: 365, relationship: 90 };

export interface CouncilMemoryStoreDeps {
	paths: CouncilPaths;
	bm: BmClient;
	git: MemoryGit;
	crypto: PersonaCrypto;
	signingKey: Uint8Array;
	now?: () => Date;
}

export interface ScoredMemoryItem extends MemoryItem {
	score: number;
	supersededReason?: string;
}

function newItemId(now: Date): string {
	return `mem_${now.getTime().toString(36)}${randomBytes(5).toString("hex")}`;
}

function tokens(text: string): Set<string> {
	return new Set(
		text
			.toLowerCase()
			.split(/[^\p{L}\p{N}]+/u)
			.filter(token => token.length > 2),
	);
}

function lexicalScore(query: string, text: string): number {
	const q = tokens(query);
	if (q.size === 0) return 0;
	const t = tokens(text);
	let hits = 0;
	for (const token of q) if (t.has(token)) hits++;
	return hits / q.size;
}

function validAt(item: MemoryItem, asOf: string): boolean {
	return item.validFrom <= asOf && (!item.validTo || asOf < item.validTo);
}

export class CouncilMemoryStore implements MemoryStore {
	readonly #deps: CouncilMemoryStoreDeps;

	constructor(deps: CouncilMemoryStoreDeps) {
		this.#deps = deps;
	}

	#now(): Date {
		return this.#deps.now?.() ?? new Date();
	}

	#privateMemoryDir(personaId: string): string {
		return path.join(this.#deps.crypto.privateDir(personaId), "memory");
	}

	verify(item: MemoryItem): boolean {
		return verifyItemSignature(this.#deps.signingKey, item);
	}

	/** Signature for an item another council module persists itself (ingested facts, I7). */
	sign(item: Omit<MemoryItem, "signature">): string {
		return signItem(this.#deps.signingKey, item);
	}

	/** Encrypted archive of `~/.omp/council` + `90 Council/` (no keys; shredded personas excluded). */
	exportArchive(targetPath: string, passphrase: string): Promise<{ path: string; bytes: number; sha256: string }> {
		return exportCouncilArchive(this.#archiveDeps(), targetPath, passphrase);
	}

	/** Authenticated restore with backups; nothing is re-signed (see ImportResult.warnings). */
	importArchive(sourcePath: string, passphrase: string): Promise<ImportResult> {
		return importCouncilArchive(this.#archiveDeps(), sourcePath, passphrase);
	}

	#archiveDeps(): ArchiveDeps {
		return { paths: this.#deps.paths, signingKey: this.#deps.signingKey, git: this.#deps.git, now: this.#deps.now };
	}

	async write(input: Omit<MemoryItem, "id" | "signature" | "recordedAt">): Promise<MemoryItem> {
		assertPersonaId(input.personaId);
		if (!input.text.trim()) throw new Error("memory item text is empty");
		if (input.kind === "external_unsigned") throw new Error("external_unsigned is assigned on read, never written");
		const now = this.#now();
		const unsigned = { ...input, id: newItemId(now), recordedAt: now.toISOString(), text: input.text.trim() };
		const item: MemoryItem = { ...unsigned, signature: signItem(this.#deps.signingKey, unsigned) };
		if (item.consentId) {
			await this.#writePrivate(item);
			return item;
		}
		const rel = memoryNotePath(item);
		await this.#deps.bm.write(rel, renderMemoryNote(item), { overwrite: false });
		await this.#deps.git.commit([rel], `memory(${item.personaId}): ${item.partition} ${item.kind} ${item.id}`);
		return item;
	}

	async #writePrivate(item: MemoryItem & { supersededReason?: string }): Promise<void> {
		const dir = this.#privateMemoryDir(item.personaId);
		await fs.mkdir(dir, { recursive: true, mode: 0o700 });
		const sealed = await this.#deps.crypto.encrypt(item.personaId, new TextEncoder().encode(JSON.stringify(item)));
		const file = path.join(dir, `${item.id}.bin`);
		const tmp = `${file}.${process.pid}.tmp`;
		await fs.writeFile(tmp, sealed, { mode: 0o600 });
		await fs.rename(tmp, file);
	}

	async #readPrivate(personaId: string): Promise<Array<MemoryItem & { supersededReason?: string }>> {
		const dir = this.#privateMemoryDir(personaId);
		let names: string[] = [];
		try {
			names = await fs.readdir(dir);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		}
		const items: Array<MemoryItem & { supersededReason?: string }> = [];
		for (const name of names) {
			if (!name.endsWith(".bin")) continue;
			const plain = await this.#deps.crypto.decrypt(personaId, await fs.readFile(path.join(dir, name)));
			items.push(JSON.parse(new TextDecoder().decode(plain)));
		}
		items.push(...(await this.#readSealedJsonl<MemoryItem>(personaId, path.join("knowledge", "facts.jsonl.enc"))));
		return items;
	}

	/** One sealed JSONL file under the persona's private dir (ingest output); missing ⇒ empty. */
	async #readSealedJsonl<T>(personaId: string, rel: string): Promise<T[]> {
		let sealed: Buffer;
		try {
			sealed = await fs.readFile(path.join(this.#deps.crypto.privateDir(personaId), rel));
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw err;
		}
		const text = new TextDecoder().decode(await this.#deps.crypto.decrypt(personaId, sealed));
		const out: T[] = [];
		for (const line of text.split("\n")) if (line.trim()) out.push(JSON.parse(line) as T);
		return out;
	}

	/** Style exemplars from ingest (`style/exemplars.jsonl.enc`): render uses them for voice only. */
	async styleExemplars(personaId: string, query: string, limit: number): Promise<string[]> {
		const rows = await this.#readSealedJsonl<unknown>(personaId, path.join("style", "exemplars.jsonl.enc"));
		const texts = rows
			.map(row => (row && typeof row === "object" && "text" in row && typeof row.text === "string" ? row.text : ""))
			.filter(Boolean);
		return texts
			.map(text => ({ text, score: lexicalScore(query, text) }))
			.sort((a, b) => b.score - a.score)
			.slice(0, limit)
			.map(entry => entry.text);
	}

	/** Re-check provenance of a note read from disk (I7, A9). */
	async #classify(
		item: MemoryItem & { supersededReason?: string },
		rel: string | undefined,
	): Promise<MemoryItem & { supersededReason?: string }> {
		if (this.verify(item)) return item;
		const edited = rel !== undefined && (await this.#deps.git.editedOutsideCouncil(rel));
		return edited
			? { ...item, kind: "yuri_edited", authoredBy: "yuri" }
			: { ...item, kind: "external_unsigned", authoredBy: "unknown" };
	}

	async #readNote(rel: string): Promise<(MemoryItem & { supersededReason?: string }) | undefined> {
		let content: string;
		try {
			content = await fs.readFile(path.join(this.#deps.paths.memoryRoot, rel), "utf8");
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw err;
		}
		const parsed = parseMemoryNote(content);
		return parsed ? this.#classify(parsed, rel) : undefined;
	}

	#rank(item: MemoryItem, base: number, now: Date): number {
		const recorded = Date.parse(item.recordedAt);
		const ageDays = Number.isFinite(recorded) ? Math.max(0, (now.getTime() - recorded) / DAY_MS) : 0;
		return base * Math.exp(-ageDays / DECAY_DAYS[item.partition]);
	}

	async query(
		personaId: string,
		query: string,
		opts: { partition?: MemoryItem["partition"]; limit?: number; asOf?: string; signal?: AbortSignal } = {},
	): Promise<ScoredMemoryItem[]> {
		assertPersonaId(personaId);
		const limit = opts.limit ?? 10;
		const now = this.#now();
		const asOf = opts.asOf ?? now.toISOString();
		const scope = opts.partition ? `${personaId}/${opts.partition}` : personaId;
		const out: ScoredMemoryItem[] = [];
		const hits = await this.#deps.bm.search(query, { path: scope, limit: limit * 3, signal: opts.signal });
		opts.signal?.throwIfAborted();
		for (const hit of hits) {
			const item = await this.#readNote(hit.filePath);
			if (!item || item.personaId !== personaId) continue;
			if (opts.partition && item.partition !== opts.partition) continue;
			if (!validAt(item, asOf)) continue;
			out.push({ ...item, score: this.#rank(item, hit.score || 1, now) });
		}
		for (const raw of await this.#readPrivate(personaId)) {
			const item = await this.#classify(raw, undefined);
			if (opts.partition && item.partition !== opts.partition) continue;
			if (!validAt(item, asOf)) continue;
			const score = lexicalScore(query, item.text);
			if (score > 0) out.push({ ...item, score: this.#rank(item, score, now) });
		}
		return out.sort((a, b) => b.score - a.score).slice(0, limit);
	}

	/**
	 * The newest items of a partition, newest first, read from the note files without a search (no Basic
	 * Memory call): the context of a message with nothing in it to search for, such as a greeting. Item
	 * ids start with their creation time in base 36, so names sort by age; every item is re-verified (I7).
	 */
	async recent(
		personaId: string,
		partition: MemoryItem["partition"],
		limit: number,
		opts: { asOf?: string } = {},
	): Promise<MemoryItem[]> {
		assertPersonaId(personaId);
		const asOf = opts.asOf ?? this.#now().toISOString();
		const dir = path.join(this.#deps.paths.memoryRoot, personaId, partition);
		const names = async (at: string): Promise<string[]> => {
			try {
				return (await fs.readdir(at)).sort().reverse();
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
				throw err;
			}
		};
		const out: MemoryItem[] = [];
		for (const month of await names(dir)) {
			for (const name of await names(path.join(dir, month))) {
				if (out.length >= limit) break;
				if (!name.endsWith(".md")) continue;
				const item = await this.#readNote(path.join(personaId, partition, month, name));
				if (!item || item.personaId !== personaId || item.partition !== partition || !validAt(item, asOf)) continue;
				out.push(item);
			}
			if (out.length >= limit) break;
		}
		for (const raw of await this.#readPrivate(personaId)) {
			if (raw.partition !== partition || !validAt(raw, asOf)) continue;
			out.push(await this.#classify(raw, undefined));
		}
		return out.sort((a, b) => b.recordedAt.localeCompare(a.recordedAt)).slice(0, limit);
	}

	async #locate(personaId: string, itemId: string): Promise<string | undefined> {
		if (!/^mem_[0-9a-z]+$/.test(itemId)) throw new Error(`invalid memory item id "${itemId}"`);
		const glob = new Bun.Glob(`${personaId}/*/*/${itemId}.md`);
		for await (const rel of glob.scan({ cwd: this.#deps.paths.memoryRoot, onlyFiles: true })) return rel;
		return undefined;
	}

	async forget(personaId: string, itemId: string): Promise<void> {
		assertPersonaId(personaId);
		const rel = await this.#locate(personaId, itemId);
		if (rel) {
			await this.#deps.bm.remove(rel);
			await fs.rm(path.join(this.#deps.paths.memoryRoot, rel), { force: true });
			await this.#deps.git.commit([rel], `forget(${personaId}): ${itemId}`);
			return;
		}
		const privateFile = path.join(this.#privateMemoryDir(personaId), `${itemId}.bin`);
		try {
			await fs.rm(privateFile);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`memory item ${itemId} not found`);
			throw err;
		}
	}

	async get(personaId: string, itemId: string): Promise<(MemoryItem & { supersededReason?: string }) | undefined> {
		const rel = await this.#locate(personaId, itemId);
		if (rel) return this.#readNote(rel);
		const raw = (await this.#readPrivate(personaId)).find(item => item.id === itemId);
		return raw ? this.#classify(raw, undefined) : undefined;
	}

	async supersede(personaId: string, itemId: string, reason: string): Promise<void> {
		assertPersonaId(personaId);
		const item = await this.get(personaId, itemId);
		if (!item) throw new Error(`memory item ${itemId} not found`);
		if (item.kind === "external_unsigned" || item.kind === "yuri_edited") {
			throw new Error(`memory item ${itemId} is not council-signed; re-verify it before superseding`);
		}
		if (item.validTo) return;
		const { signature: _old, supersededReason: _prev, ...rest } = item;
		const unsigned = { ...rest, validTo: this.#now().toISOString() };
		const next = { ...unsigned, signature: signItem(this.#deps.signingKey, unsigned), supersededReason: reason };
		if (next.consentId) {
			await this.#writePrivate(next);
			return;
		}
		const rel = memoryNotePath(next);
		await this.#deps.bm.write(rel, renderMemoryNote(next), { overwrite: true });
		await this.#deps.git.commit([rel], `supersede(${personaId}): ${itemId}: ${reason}`);
	}

	/** A9: after a tool re-check, Yuri can re-sign an edited knowledge note (memory editor). */
	async resign(
		personaId: string,
		itemId: string,
		recheck: { kind: "tool_result"; source: string },
	): Promise<MemoryItem> {
		const item = await this.get(personaId, itemId);
		if (!item) throw new Error(`memory item ${itemId} not found`);
		const { signature: _old, supersededReason: _reason, ...rest } = item;
		const unsigned = {
			...rest,
			kind: recheck.kind,
			source: recheck.source,
			authoredBy: "third_party" as const,
			recordedAt: this.#now().toISOString(),
		};
		const next: MemoryItem = { ...unsigned, signature: signItem(this.#deps.signingKey, unsigned) };
		if (next.consentId) {
			await this.#writePrivate(next);
			return next;
		}
		const oldRel = await this.#locate(personaId, itemId);
		const rel = memoryNotePath(next);
		if (oldRel && oldRel !== rel) {
			await this.#deps.bm.remove(oldRel);
			await fs.rm(path.join(this.#deps.paths.memoryRoot, oldRel), { force: true });
		}
		await this.#deps.bm.write(rel, renderMemoryNote(next), { overwrite: true });
		await this.#deps.git.commit(oldRel && oldRel !== rel ? [oldRel, rel] : [rel], `resign(${personaId}): ${itemId}`);
		return next;
	}
}
