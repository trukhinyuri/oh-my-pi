import type { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { isEnoent, logger } from "@oh-my-pi/pi-utils";
import type { RememberOptions } from "./beam/types";

/**
 * Durable hand-off for work a bank owner could not finish: its shutdown budget ran out, or
 * another process kept the bank's operation lease for the whole wait.
 *
 * The owner writes each not-yet-committed `remember` (and each fact extraction still waiting on
 * its model) as one file next to the bank database. An owner that opens the bank applies the
 * files under the bank's operation lease and removes them. Files, not SQLite rows, because the
 * write happens at the moment the owner gave up waiting: it must not wait on a database another
 * process is writing to.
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

/**
 * Write one entry so that it is either fully present or absent, also after a crash or power
 * loss: the bytes are flushed before the rename publishes them, and the rename itself is flushed
 * (a few milliseconds per entry). Synchronous on purpose: the caller cancels the pending
 * operation right after, and nothing may commit in between.
 */
export function writeDeferredEntry(dbPath: string, entry: DeferredEntry): string {
	const dir = retainJournalDir(dbPath);
	fs.mkdirSync(dir, { recursive: true });
	// Zero-padded wall clock first, so a sorted listing replays in the order the work was deferred.
	const name = `${String(Date.now()).padStart(15, "0")}-${process.pid}-${String(sequence++).padStart(6, "0")}`;
	const target = path.join(dir, `${name}${ENTRY_SUFFIX}`);
	const staging = path.join(dir, `${name}.tmp`);
	const fd = fs.openSync(staging, "w");
	try {
		fs.writeSync(fd, JSON.stringify(entry));
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
	fs.renameSync(staging, target);
	try {
		syncPath(dir);
	} catch {
		// Not every platform can flush a directory; the entry itself is already complete.
	}
	return target;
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

function isDeferredEntry(value: unknown): value is DeferredEntry {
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
 * Read one entry. Returns null when another owner already applied and removed it. An unreadable
 * entry is moved aside (`.corrupt`) and reported instead of being retried on every open.
 */
export function readDeferredEntry(file: string): DeferredEntry | null {
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch (error) {
		if (isEnoent(error)) return null;
		throw error;
	}
	try {
		const parsed: unknown = JSON.parse(text);
		if (isDeferredEntry(parsed)) return parsed;
	} catch {
		// Reported below together with a well-formed file of the wrong shape.
	}
	logger.warn("mnemopi: deferred retain entry is unreadable; moved aside", { file });
	try {
		fs.renameSync(file, `${file}.corrupt`);
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	return null;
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

/** Name under which the bank records that the entry in `file` was applied. */
export function deferredEntryName(file: string): string {
	return path.basename(file, ENTRY_SUFFIX);
}

/** Created on the first replay, so a bank that never had deferred work carries no extra table. */
function ensureAppliedTable(db: Database): void {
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
