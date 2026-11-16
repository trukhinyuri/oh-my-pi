import * as fs from "node:fs";
import * as path from "node:path";
import { isEnoent, logger } from "@oh-my-pi/pi-utils";
import type { RememberOptions } from "./beam/types";

/**
 * Durable hand-off for work a bank owner could not finish before its shutdown budget ran out.
 *
 * An owner that is cancelled writes each not-yet-committed `remember` (and each fact extraction
 * still waiting on its model) as one file next to the bank database. The next owner that opens
 * the bank applies the files under the bank's operation lease and removes them. Files, not
 * SQLite rows, because the write happens at the moment the owner gave up waiting: it must not
 * wait on a database another process is writing to.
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

/**
 * Write one entry so that it is either fully present or absent. Synchronous on purpose: the
 * caller cancels the pending operation right after, and nothing may commit in between.
 */
export function writeDeferredEntry(dbPath: string, entry: DeferredEntry): string {
	const dir = retainJournalDir(dbPath);
	fs.mkdirSync(dir, { recursive: true });
	// Zero-padded wall clock first, so a sorted listing replays in the order the work was deferred.
	const name = `${String(Date.now()).padStart(15, "0")}-${process.pid}-${String(sequence++).padStart(6, "0")}`;
	const target = path.join(dir, `${name}${ENTRY_SUFFIX}`);
	const staging = path.join(dir, `${name}.tmp`);
	fs.writeFileSync(staging, JSON.stringify(entry));
	fs.renameSync(staging, target);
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
