/**
 * Atomic run claims (A5). A claim is a file published with a no-replace
 * rename (`link(2)` of a fully written temp file: it fails with EEXIST when
 * the name exists, unlike `rename(2)` which would overwrite). Exactly one
 * process wins a key; the claim stays as the slot's run record, so a slot
 * that already ran is never run again. A claim whose holder died before its
 * deadline expired is reclaimed by renaming it aside, which only one
 * reclaimer can win.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export interface ClaimRecord {
	key: string;
	pid: number;
	install: string;
	claimedAt: string;
	/** ms epoch after which a claim whose holder is gone may be reclaimed. */
	deadline: number;
	state: "running" | "done" | "failed";
	finishedAt?: string;
	summary?: string;
}

export interface Claim {
	readonly key: string;
	readonly file: string;
	finish(state: "done" | "failed", summary?: string): void;
}

export function claimFileName(key: string): string {
	const slug = key.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80);
	const digest = crypto.createHash("sha256").update(key).digest("hex").slice(0, 16);
	return `${slug}.${digest}.claim`;
}

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function readClaim(file: string): ClaimRecord | null {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8")) as ClaimRecord;
	} catch {
		return null;
	}
}

export interface ClaimOptions {
	install: string;
	/** How long the run may hold the claim; after that a dead holder's claim is reclaimable. */
	ttlMs: number;
	now?: () => number;
	isAlive?: (pid: number) => boolean;
}

/** Try to claim `key`; null when another process holds or already ran it. */
export function tryClaim(dir: string, key: string, opts: ClaimOptions): Claim | null {
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const now = opts.now ?? Date.now;
	const alive = opts.isAlive ?? pidAlive;
	const file = path.join(dir, claimFileName(key));
	for (let attempt = 0; attempt < 2; attempt++) {
		const record: ClaimRecord = {
			key,
			pid: process.pid,
			install: opts.install,
			claimedAt: new Date(now()).toISOString(),
			deadline: now() + opts.ttlMs,
			state: "running",
		};
		const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
		fs.writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
		try {
			fs.linkSync(tmp, file);
			return makeClaim(key, file, record);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		} finally {
			fs.rmSync(tmp, { force: true });
		}
		const existing = readClaim(file);
		const stale = existing?.state === "running" && !alive(existing.pid) && now() > existing.deadline;
		if (!stale) return null;
		try {
			fs.renameSync(file, `${file}.stale-${now()}-${process.pid}`);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw error;
		}
	}
	return null;
}

function makeClaim(key: string, file: string, record: ClaimRecord): Claim {
	return {
		key,
		file,
		finish(state, summary) {
			const done: ClaimRecord = { ...record, state, finishedAt: new Date().toISOString(), summary };
			const tmp = `${file}.${process.pid}.done.tmp`;
			fs.writeFileSync(tmp, JSON.stringify(done), { mode: 0o600 });
			fs.renameSync(tmp, file);
		},
	};
}

export function readClaimRecord(dir: string, key: string): ClaimRecord | null {
	return readClaim(path.join(dir, claimFileName(key)));
}

/** Delete finished claim records older than `maxAgeMs` (slot records are only needed until the slot is past). */
export function pruneClaims(dir: string, maxAgeMs: number, now = Date.now()): number {
	let removed = 0;
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return 0;
	}
	for (const name of names) {
		const file = path.join(dir, name);
		const rec = name.endsWith(".claim") ? readClaim(file) : null;
		const finishedAt = rec?.finishedAt ? Date.parse(rec.finishedAt) : Number.NaN;
		const staleAside = name.includes(".claim.stale-");
		if ((rec && rec.state !== "running" && now - finishedAt > maxAgeMs) || staleAside) {
			fs.rmSync(file, { force: true });
			removed++;
		}
	}
	return removed;
}
