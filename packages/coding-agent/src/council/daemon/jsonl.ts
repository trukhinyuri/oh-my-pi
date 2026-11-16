/**
 * Append-only JSONL shared by both install daemons (A5): every append holds the
 * OS-backed exclusive lock for the file, so lines from two processes never
 * interleave and a reader never observes a half-written record.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { withFileLock, withFileLockSync } from "@oh-my-pi/pi-utils";

export async function appendJsonl(file: string, record: unknown): Promise<void> {
	const line = `${JSON.stringify(record)}\n`;
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	await withFileLock(file, async () => {
		const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT, 0o600);
		try {
			fs.writeSync(fd, line);
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
	});
}

/** Rewrite a JSONL file atomically under the same lock appenders use. */
export async function rewriteJsonl<T>(file: string, transform: (records: T[]) => T[]): Promise<T[]> {
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	return withFileLock(file, async () => {
		const next = transform(readJsonlUnlocked<T>(file));
		const tmp = `${file}.${process.pid}.tmp`;
		fs.writeFileSync(tmp, next.map(r => `${JSON.stringify(r)}\n`).join(""), { mode: 0o600 });
		fs.renameSync(tmp, file);
		return next;
	});
}

export function readJsonl<T>(file: string): T[] {
	if (!fs.existsSync(file)) return [];
	return withFileLockSync(file, () => readJsonlUnlocked<T>(file));
}

function readJsonlUnlocked<T>(file: string): T[] {
	let raw: string;
	try {
		raw = fs.readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const out: T[] = [];
	for (const line of raw.split("\n")) {
		if (!line.trim()) continue;
		try {
			out.push(JSON.parse(line) as T);
		} catch {
			// A torn trailing line from a crash mid-write is skipped; complete lines stay readable.
		}
	}
	return out;
}

/** Atomic JSON document write (tmp + rename) for small state files. */
export function writeJsonAtomic(file: string, value: unknown): void {
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
	fs.writeFileSync(tmp, `${JSON.stringify(value, null, "\t")}\n`, { mode: 0o600 });
	fs.renameSync(tmp, file);
}

export function readJson<T>(file: string, fallback: T): T {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8")) as T;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
		throw error;
	}
}
