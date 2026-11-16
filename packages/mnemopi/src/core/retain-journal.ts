import type { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { isEnoent, logger } from "@oh-my-pi/pi-utils";
import type { RememberOptions } from "./beam/types";

/**
 * Durable hand-off for work a bank owner could not finish: its shutdown budget ran out, or
 * another process kept the bank's operation lease for the whole wait.
 *
 * The owner writes its not-yet-committed `remember` calls (and the fact extractions still
 * waiting on their model) as one file next to the bank database. An owner that opens the bank
 * applies the files under the bank's operation lease and removes them. Files, not SQLite rows,
 * because the write happens at the moment the owner gave up waiting: it must not wait on a
 * database another process is writing to.
 *
 * Applying an entry and removing its file are two steps, so the bank records each applied entry
 * (see {@link markEntryApplied}) in the transaction that writes its row. An owner that stopped
 * between the two steps leaves a file whose record says it is done: it is removed, never applied
 * a second time — even after the row itself was trimmed or forgotten.
 */

/** Options of a deferred `remember`, resolved so replay does not depend on the next owner's defaults. */
export type DeferredRememberOptions = RememberOptions & {
	memoryId: string;
	timestamp: string;
	valid_until?: string | null;
	authorId?: string | null;
	authorType?: string | null;
	channelId?: string | null;
};

/** A `remember` whose row was never written. */
export interface DeferredRetain {
	readonly kind: "retain";
	readonly sessionId: string;
	readonly content: string;
	readonly options: DeferredRememberOptions;
}

/** A stored memory whose fact extraction was cut off. */
export interface DeferredExtraction {
	readonly kind: "extract";
	readonly sessionId: string;
	readonly memoryId: string;
	readonly content: string;
}

export type DeferredEntry = DeferredRetain | DeferredExtraction;

const ENTRY_SUFFIX = ".json";
const STAGING_SUFFIX = ".tmp";
/** An entry that failed once for a reason that may pass: the next open gives it one more try. */
const RETRY_SUFFIX = ".retry";
/**
 * Entries that could not be read (`.corrupt`) or applied (`.failed`), kept for inspection and
 * never retried, and retry notes whose journal file is long gone.
 */
const ASIDE_SUFFIXES = [".corrupt", ".failed", RETRY_SUFFIX];
/** A staging file this old belongs to an owner that stopped between writing it and publishing it. */
const STALE_STAGING_MS = 10 * 60_000;
/** How long a set-aside entry is kept before it is removed. */
const ASIDE_RETENTION_MS = 30 * 24 * 3_600_000;
let sequence = 0;

/** Directory holding the deferred work of the bank stored at `dbPath`. */
export function retainJournalDir(dbPath: string): string {
	return `${dbPath}.retain-journal`;
}

/** Flush `target`'s data, or a directory's entries, to the device. */
function syncPath(target: string): void {
	const fd = fs.openSync(target, "r");
	try {
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
}

/** Publish `text` at `target` so that it is either fully present or absent, also after a power loss. */
function writeDurably(target: string, text: string): void {
	const staging = `${target}${STAGING_SUFFIX}`;
	const fd = fs.openSync(staging, "w");
	try {
		fs.writeSync(fd, text);
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
	fs.renameSync(staging, target);
	try {
		syncPath(path.dirname(target));
	} catch {
		// Not every platform can flush a directory; the file itself is already complete.
	}
}

/**
 * Write everything one owner defers in one go as a single file: one write and one flush however
 * many operations are pending, so a shutdown with a long queue costs the same few milliseconds as
 * one with a single entry. Synchronous on purpose: the caller cancels the pending operations
 * right after, and nothing may commit in between.
 */
export function writeDeferredEntries(dbPath: string, entries: readonly DeferredEntry[]): string {
	const dir = retainJournalDir(dbPath);
	fs.mkdirSync(dir, { recursive: true });
	// Zero-padded wall clock first, so a sorted listing replays in the order the work was deferred.
	const name = `${String(Date.now()).padStart(15, "0")}-${process.pid}-${String(sequence++).padStart(6, "0")}`;
	const target = path.join(dir, `${name}${ENTRY_SUFFIX}`);
	writeDurably(target, JSON.stringify(entries));
	return target;
}

/** Whether the bank at `dbPath` has a journal directory at all: one stat, for the open path. */
export function hasRetainJournal(dbPath: string): boolean {
	return fs.existsSync(retainJournalDir(dbPath));
}

/** Entry files of the bank at `dbPath`, oldest first; empty when nothing was deferred. */
export async function listDeferredEntries(dbPath: string): Promise<string[]> {
	const dir = retainJournalDir(dbPath);
	try {
		const names = await fs.promises.readdir(dir);
		return names
			.filter(name => name.endsWith(ENTRY_SUFFIX))
			.sort()
			.map(name => path.join(dir, name));
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}
}

/** Whether `value` is a well-formed entry. */
export function isDeferredEntry(value: unknown): value is DeferredEntry {
	if (typeof value !== "object" || value === null) return false;
	const entry = value as Record<string, unknown>;
	if (typeof entry.sessionId !== "string" || typeof entry.content !== "string") return false;
	if (entry.kind === "extract") return typeof entry.memoryId === "string";
	if (entry.kind !== "retain") return false;
	const options = entry.options as Record<string, unknown> | null | undefined;
	return (
		typeof options === "object" &&
		options !== null &&
		typeof options.memoryId === "string" &&
		typeof options.timestamp === "string"
	);
}

/**
 * Read the entries of one file, unvalidated: the caller checks each with {@link isDeferredEntry}
 * so one bad entry does not take its neighbours with it. Returns null when another owner already
 * applied and removed the file. A file that is not a list of entries at all is moved aside
 * (`.corrupt`) and reported instead of being retried on every open.
 */
export function readDeferredEntries(file: string): unknown[] | null {
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch (error) {
		if (isEnoent(error)) return null;
		throw error;
	}
	try {
		const parsed: unknown = JSON.parse(text);
		if (Array.isArray(parsed)) return parsed;
		// Files written before entries were batched hold a single entry.
		if (isDeferredEntry(parsed)) return [parsed];
	} catch {
		// Reported below together with a well-formed file of the wrong shape.
	}
	logger.warn("mnemopi: deferred retain file is unreadable; moved aside", { file });
	try {
		fs.renameSync(file, `${file}.corrupt`);
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	return null;
}

/**
 * Keep an entry that cannot be applied, with the reason, next to the journal file it came from.
 * It is not retried: an entry that fails the same way at every open must not hold up the ones
 * after it. Returns the path it was written to.
 */
export function setAsideDeferredEntry(file: string, index: number, entry: unknown, error: string): string {
	const target = `${file.slice(0, -ENTRY_SUFFIX.length)}#${index}.failed`;
	writeDurably(target, JSON.stringify({ failedAt: new Date().toISOString(), error, entry }));
	return target;
}

/** Whether the journal file is still there; under the bank's lease only another owner finishing it removes it. */
export function deferredFileExists(file: string): boolean {
	return fs.existsSync(file);
}

function retryNotePath(file: string, index: number): string {
	return `${file.slice(0, -ENTRY_SUFFIX.length)}#${index}${RETRY_SUFFIX}`;
}

/** Entries of `file` that already failed once and were left for one more try. */
export function retriedEntries(file: string): Set<number> {
	const prefix = `${path.basename(file, ENTRY_SUFFIX)}#`;
	const retried = new Set<number>();
	let names: string[];
	try {
		names = fs.readdirSync(path.dirname(file));
	} catch (error) {
		if (isEnoent(error)) return retried;
		throw error;
	}
	for (const name of names) {
		if (!name.startsWith(prefix) || !name.endsWith(RETRY_SUFFIX)) continue;
		const index = Number(name.slice(prefix.length, -RETRY_SUFFIX.length));
		if (Number.isInteger(index)) retried.add(index);
	}
	return retried;
}

/** Note that entry `index` of `file` failed with `error` and gets one more try at the next open. */
export function noteRetry(file: string, index: number, error: string): void {
	writeDurably(retryNotePath(file, index), JSON.stringify({ failedAt: new Date().toISOString(), error }));
}

/** Drop the retry note of an entry that is settled: applied, or set aside for good. */
export function clearRetry(file: string, index: number): void {
	try {
		fs.unlinkSync(retryNotePath(file, index));
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
}

/** What {@link sweepRetainJournal} did. */
export interface RetainJournalSweep {
	/** Complete staging files of an owner that stopped before publishing them, now published. */
	recovered: number;
	/** Torn staging files removed. */
	discarded: number;
	/** Set-aside entries past their retention, removed. */
	expired: number;
}

/**
 * Clear what an interrupted owner or a bad entry left behind, without losing anything that can
 * still be applied: a stale staging file that holds complete entries is published (its owner
 * stopped between the flush and the rename), a torn one is removed, and set-aside entries are
 * removed once they are older than the retention period.
 */
export async function sweepRetainJournal(dbPath: string, now: number = Date.now()): Promise<RetainJournalSweep> {
	const dir = retainJournalDir(dbPath);
	const sweep: RetainJournalSweep = { recovered: 0, discarded: 0, expired: 0 };
	let names: string[];
	try {
		names = await fs.promises.readdir(dir);
	} catch (error) {
		if (isEnoent(error)) return sweep;
		throw error;
	}
	for (const name of names) {
		const staging = name.endsWith(STAGING_SUFFIX);
		if (!staging && !ASIDE_SUFFIXES.some(suffix => name.endsWith(suffix))) continue;
		const file = path.join(dir, name);
		try {
			const { mtimeMs } = await fs.promises.stat(file);
			if (now - mtimeMs < (staging ? STALE_STAGING_MS : ASIDE_RETENTION_MS)) continue;
			const published = file.slice(0, -STAGING_SUFFIX.length);
			if (staging && published.endsWith(ENTRY_SUFFIX) && (await holdsEntries(file))) {
				await fs.promises.rename(file, published);
				sweep.recovered++;
				continue;
			}
			await fs.promises.unlink(file);
			if (staging) sweep.discarded++;
			else sweep.expired++;
		} catch (error) {
			// Another owner swept it first.
			if (!isEnoent(error)) throw error;
		}
	}
	if (sweep.recovered + sweep.discarded + sweep.expired > 0) {
		logger.warn("mnemopi: cleared leftovers in the retain journal", { dir, ...sweep });
	}
	return sweep;
}

/** Whether `file` holds a complete list of well-formed entries. */
async function holdsEntries(file: string): Promise<boolean> {
	try {
		const parsed: unknown = JSON.parse(await fs.promises.readFile(file, "utf8"));
		return Array.isArray(parsed) && parsed.length > 0 && parsed.every(isDeferredEntry);
	} catch {
		return false;
	}
}

/**
 * Whether `error` says the storage is busy or unavailable right now (a locked or full database,
 * a full or read-only disk) rather than that this entry can never be applied. Such an entry is
 * left in place and retried.
 */
export function isTransientStorageError(error: unknown): boolean {
	const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
	return (
		typeof code === "string" &&
		/^(SQLITE_(BUSY|LOCKED|FULL|IOERR|READONLY|CANTOPEN|NOMEM|PROTOCOL|CORRUPT|NOTADB)|ENOSPC|EDQUOT|EIO|EACCES|EPERM|EROFS|EMFILE|ENFILE|EBUSY|EAGAIN)/.test(
			code,
		)
	);
}

/**
 * Whether `error` says this entry can never be written, whatever the state of the bank: the
 * database rejects the row itself. Anything that is neither this nor transient is unknown, and
 * an unknown failure gets one more try before the entry is set aside.
 */
export function isPermanentStorageError(error: unknown): boolean {
	const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
	return typeof code === "string" && /^SQLITE_(CONSTRAINT|TOOBIG|MISMATCH)/.test(code);
}

/** Drop an applied entry, and the directory once it holds nothing. */
export function removeDeferredEntry(file: string): void {
	try {
		fs.unlinkSync(file);
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	try {
		fs.rmdirSync(path.dirname(file));
	} catch {
		// Not empty (another entry, or one moved aside) or already gone.
	}
}

/** Name under which the bank records that entry `index` of `file` was applied. */
export function deferredEntryName(file: string, index: number): string {
	const base = path.basename(file, ENTRY_SUFFIX);
	return index === 0 ? base : `${base}#${index}`;
}

const appliedTableReady = new WeakSet<Database>();

/** Created on the first replay, so a bank that never had deferred work carries no extra table. */
function ensureAppliedTable(db: Database): void {
	if (appliedTableReady.has(db)) return;
	appliedTableReady.add(db);
	db.run(`
		CREATE TABLE IF NOT EXISTS deferred_operations_applied (
			entry TEXT PRIMARY KEY,
			applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
		)
	`);
}

/** Whether the bank already applied the entry called `name`. */
export function isEntryApplied(db: Database, name: string): boolean {
	ensureAppliedTable(db);
	using statement = db.prepare("SELECT 1 FROM deferred_operations_applied WHERE entry = ?");
	return statement.get(name) !== null;
}

/** Record that the entry called `name` is applied; call it in the transaction that applies it. */
export function markEntryApplied(db: Database, name: string): void {
	ensureAppliedTable(db);
	db.run("INSERT OR IGNORE INTO deferred_operations_applied (entry) VALUES (?)", [name]);
}

/** Drop the record of an entry whose file is gone: nothing can apply it again. */
export function forgetAppliedEntry(db: Database, name: string): void {
	db.run("DELETE FROM deferred_operations_applied WHERE entry = ?", [name]);
}
