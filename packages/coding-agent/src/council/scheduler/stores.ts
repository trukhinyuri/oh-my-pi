/**
 * Durable scheduler state under `~/.omp/council/`: routines (with the last 20
 * run records), missions, check-in snoozes, the authenticated inbox with
 * retry/dead-letter, and per-run usage accounting.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { MissionInfo, RoutineInfo } from "../ipc-protocol";
import type { Install } from "../types";
import { appendJsonl, readJson, readJsonl, writeJsonAtomic } from "../daemon/jsonl";

function safeId(id: string): string {
	if (!/^[A-Za-z0-9._-]{1,128}$/.test(id)) throw new Error(`invalid id ${JSON.stringify(id)}`);
	return id;
}

function readDir<T>(dir: string): T[] {
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return [];
	}
	const out: T[] = [];
	for (const name of names.sort()) {
		if (!name.endsWith(".json")) continue;
		const v = readJson<T | null>(path.join(dir, name), null);
		if (v) out.push(v);
	}
	return out;
}

export class RoutineStore {
	constructor(readonly dir: string) {}

	list(personaId?: string): RoutineInfo[] {
		return readDir<RoutineInfo>(this.dir).filter(r => !personaId || r.personaId === personaId);
	}

	get(id: string): RoutineInfo {
		const r = readJson<RoutineInfo | null>(path.join(this.dir, `${safeId(id)}.json`), null);
		if (!r) throw new Error(`unknown routine ${id}`);
		return r;
	}

	upsert(routine: RoutineInfo): RoutineInfo {
		const id = routine.id || crypto.randomUUID();
		let previous: RoutineInfo | null = null;
		try {
			previous = this.get(id);
		} catch {
			previous = null;
		}
		const next: RoutineInfo = { ...routine, id, lastRuns: previous?.lastRuns ?? routine.lastRuns ?? [] };
		writeJsonAtomic(path.join(this.dir, `${safeId(id)}.json`), next);
		return next;
	}

	recordRun(id: string, run: RoutineInfo["lastRuns"][number]): RoutineInfo {
		const r = this.get(id);
		const next = { ...r, lastRuns: [run, ...r.lastRuns].slice(0, 20) };
		writeJsonAtomic(path.join(this.dir, `${safeId(id)}.json`), next);
		return next;
	}
}

export interface MissionRecord extends MissionInfo {
	install: Install;
	createdAt: string;
	stalls: number;
	maxRuns: number;
	notBefore?: string;
	goalId?: string;
	goalTokensUsed?: number;
	feedback?: string;
	/** Persona the mission was handed to (persona→persona handoff), if any. */
	handedOffFrom?: string;
}

export class MissionStore {
	constructor(readonly dir: string) {}

	list(personaId?: string): MissionRecord[] {
		return readDir<MissionRecord>(this.dir).filter(m => !personaId || m.personaId === personaId);
	}

	get(id: string): MissionRecord {
		const m = readJson<MissionRecord | null>(path.join(this.dir, `${safeId(id)}.json`), null);
		if (!m) throw new Error(`unknown mission ${id}`);
		return m;
	}

	save(m: MissionRecord): MissionRecord {
		writeJsonAtomic(path.join(this.dir, `${safeId(m.id)}.json`), m);
		return m;
	}

	sessionDir(sessionsRoot: string, m: Pick<MissionRecord, "id" | "personaId">): string {
		return path.join(sessionsRoot, m.personaId, "mission", safeId(m.id));
	}
}

export interface InboxMessage {
	id: string;
	to: string;
	/** Authenticated sender: the IPC caller identity or a persona id — never a field the sender typed. */
	from: { kind: "yuri" | "persona" | "ipc" | "routine"; id: string };
	text: string;
	createdAt: string;
	attempts: number;
	nextAttemptAt: string;
	lastError?: string;
	/** Mission handed over together with the message. */
	missionId?: string;
}

export class InboxStore {
	constructor(
		readonly dir: string,
		readonly deadLetterDir: string,
		readonly maxAttempts = 5,
		/** Clock shared with the scheduler that asks `due()`; stamps and due checks must use one time source. */
		readonly clock: () => number = Date.now,
	) {}

	enqueue(msg: Omit<InboxMessage, "id" | "createdAt" | "attempts" | "nextAttemptAt">): InboxMessage {
		const stamp = new Date(this.clock()).toISOString();
		const full: InboxMessage = {
			...msg,
			id: crypto.randomUUID(),
			createdAt: stamp,
			attempts: 0,
			nextAttemptAt: stamp,
		};
		writeJsonAtomic(path.join(this.dir, `${full.id}.json`), full);
		return full;
	}

	due(now = this.clock()): InboxMessage[] {
		return readDir<InboxMessage>(this.dir)
			.filter(m => Date.parse(m.nextAttemptAt) <= now)
			.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
	}

	pendingCount(): number {
		return readDir<InboxMessage>(this.dir).length;
	}

	delivered(id: string): void {
		fs.rmSync(path.join(this.dir, `${safeId(id)}.json`), { force: true });
	}

	/** Exponential backoff 1, 2, 4, 8 min…; after `maxAttempts` the message moves to dead-letter. */
	failed(msg: InboxMessage, error: string, now = this.clock()): "retry" | "dead_letter" {
		const attempts = msg.attempts + 1;
		const file = path.join(this.dir, `${safeId(msg.id)}.json`);
		if (attempts >= this.maxAttempts) {
			writeJsonAtomic(path.join(this.deadLetterDir, `${msg.id}.json`), { ...msg, attempts, lastError: error });
			fs.rmSync(file, { force: true });
			return "dead_letter";
		}
		const next = new Date(now + 60_000 * 2 ** (attempts - 1)).toISOString();
		writeJsonAtomic(file, { ...msg, attempts, lastError: error, nextAttemptAt: next });
		return "retry";
	}

	deadLetters(): InboxMessage[] {
		return readDir<InboxMessage>(this.deadLetterDir);
	}
}

export interface UsageRecord {
	at: string;
	runId: string;
	personaId: string;
	install: Install;
	kind: string;
	tokens: number;
	costUsd: number;
	ok: boolean;
	/** Why a failed run failed (clipped child error); absent on success. */
	error?: string;
}

export class UsageLedger {
	constructor(readonly file: string) {}

	record(rec: UsageRecord): Promise<void> {
		return appendJsonl(this.file, rec);
	}

	since(sinceIso?: string): UsageRecord[] {
		const all = readJsonl<UsageRecord>(this.file);
		return sinceIso ? all.filter(r => r.at >= sinceIso) : all;
	}

	/** Runs and tokens of a persona since local midnight (per-persona daily budgets). */
	today(personaId: string, now = new Date()): { runs: number; tokens: number } {
		const midnight = new Date(now);
		midnight.setHours(0, 0, 0, 0);
		const iso = midnight.toISOString();
		let runs = 0;
		let tokens = 0;
		for (const r of this.since(iso)) {
			if (r.personaId !== personaId) continue;
			runs++;
			tokens += r.tokens;
		}
		return { runs, tokens };
	}

	summary(
		sinceIso?: string,
	): Array<{ personaId: string; install: Install; runs: number; tokens: number; costUsd: number }> {
		const map = new Map<
			string,
			{ personaId: string; install: Install; runs: number; tokens: number; costUsd: number }
		>();
		for (const r of this.since(sinceIso)) {
			const key = `${r.personaId}\u0000${r.install}`;
			const cur = map.get(key) ?? { personaId: r.personaId, install: r.install, runs: 0, tokens: 0, costUsd: 0 };
			cur.runs++;
			cur.tokens += r.tokens;
			cur.costUsd += r.costUsd;
			map.set(key, cur);
		}
		return [...map.values()];
	}
}
