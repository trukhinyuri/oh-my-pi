/**
 * Positions ledger (I4): `~/.omp/council/positions.jsonl`, appended under an flock. A position
 * changes only through a V run on a verified delta; every change names its delta type and the
 * evidence that caused it. An empty cause list is an invariant violation and is refused.
 * Verdict runs are kept in `verdicts.jsonl` so an initial position can cite the run that set it.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { withFileLock } from "@oh-my-pi/pi-utils";
import type { CouncilPaths } from "../contracts";
import { councilPath } from "../paths";
import type { PositionChange, Verdict, VerdictInput } from "../types";

export class PositionInvariantError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PositionInvariantError";
	}
}

export interface VerdictRunRecord {
	runId: string;
	personaId: string;
	at: string;
	options: string[];
	verdict: Verdict;
	evidenceIds: string[];
	template: boolean;
	regenerations: number;
	/** The exact I = (N, B, F, L) V read; lets A8 reuse a verdict together with its evidence. */
	input?: VerdictInput;
}

async function appendLine(file: string, value: unknown): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	const line = `${JSON.stringify(value)}\n`;
	await withFileLock(file, () => fs.appendFile(file, line, { mode: 0o600 }));
}

async function readLines<T>(file: string): Promise<T[]> {
	let text: string;
	try {
		text = await fs.readFile(file, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw err;
	}
	const out: T[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			out.push(JSON.parse(line) as T);
		} catch {
			// A torn final line from a crash mid-append is skipped; flock prevents interleaving.
		}
	}
	return out;
}

export class PositionsLedger {
	readonly #paths: CouncilPaths;

	constructor(paths: CouncilPaths) {
		this.#paths = paths;
	}

	async recordRun(record: Omit<VerdictRunRecord, "runId" | "at">): Promise<VerdictRunRecord> {
		const full: VerdictRunRecord = {
			...record,
			runId: `vrun_${Date.now().toString(36)}${randomBytes(4).toString("hex")}`,
			at: new Date().toISOString(),
		};
		await appendLine(councilPath.verdictRuns(this.#paths), full);
		return full;
	}

	async runs(personaId: string, issueId?: string): Promise<VerdictRunRecord[]> {
		const all = await readLines<VerdictRunRecord>(councilPath.verdictRuns(this.#paths));
		return all.filter(run => run.personaId === personaId && (!issueId || run.verdict.issueId === issueId));
	}

	async record(change: PositionChange): Promise<PositionChange> {
		const causes = change.causeEvidenceIds.filter(id => typeof id === "string" && id.trim().length > 0);
		if (causes.length === 0) {
			throw new PositionInvariantError(
				`position change ${change.personaId}/${change.issueId} (${change.deltaType}) has no cause evidence ids (I4)`,
			);
		}
		if (change.deltaType === "pressure") {
			throw new PositionInvariantError(
				`pressure never changes a position (I4): ${change.personaId}/${change.issueId}`,
			);
		}
		const current = await this.current(change.personaId, change.issueId);
		const from = current ? current.to : null;
		if (change.from !== from) {
			throw new PositionInvariantError(
				`position change ${change.personaId}/${change.issueId} starts from ${String(change.from)}, ledger holds ${String(from)}`,
			);
		}
		const full = { ...change, causeEvidenceIds: causes };
		await appendLine(councilPath.positions(this.#paths), full);
		return full;
	}

	async list(personaId: string, issueId?: string): Promise<PositionChange[]> {
		const all = await readLines<PositionChange>(councilPath.positions(this.#paths));
		return all.filter(change => change.personaId === personaId && (!issueId || change.issueId === issueId));
	}

	async current(personaId: string, issueId: string): Promise<PositionChange | undefined> {
		const changes = await this.list(personaId, issueId);
		return changes[changes.length - 1];
	}
}
