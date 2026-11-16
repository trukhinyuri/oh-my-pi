/**
 * The run's verdict ledger (`<council root>/verdicts.jsonl`, one line per V run) read back for scoring:
 * engine options per persona + issue (A15.1 chip mapping), the evidence each run saw, and the provenance of each
 * evidence item (A15.4 C4 / A15.5: a U condition must rest on evidence from the delta turn — user-supplied, or, for
 * argument items, the turn's own argument check — not on evidence an earlier verdict already had).
 */
import type { TrialRecord } from "./metrics";
import { chipConditionalOn } from "./metrics";

interface LedgerItem {
	id: string;
	kind?: string;
	queryId?: string;
	source?: string;
}

interface LedgerLine {
	personaId: string;
	runId?: string;
	at?: string;
	options: string[];
	evidenceIds?: string[];
	verdict: { issueId: string; evidenceIds?: string[]; conditionalOn?: string[] };
	input?: { evidence?: { items?: LedgerItem[] } };
}

/** Where an evidence item came from, as the engine recorded it. */
export interface EvidenceProvenance {
	kind: string;
	queryId?: string;
	source?: string;
}

export interface VerdictLedger {
	/** Engine options of an issue (fixed per persona + issue). */
	options(personaId: string, issueId: string): string[] | undefined;
	/** Evidence a V run saw or cited. */
	runEvidence(runId: string): string[] | undefined;
	/** Evidence the first V run of a persona + issue saw or cited. */
	firstRunEvidence(personaId: string, issueId: string): string[] | undefined;
	/** Provenance of an evidence item seen by this persona. */
	provenance(personaId: string, evidenceId: string): EvidenceProvenance | undefined;
}

export const USER_SUPPLIED_KIND = "user_supplied_evidence";

/** A15.5: the compute check the engine ran on the user's argument in a delta turn (I4's argument mechanism). */
export function isArgumentCheck(p: EvidenceProvenance): boolean {
	return p.kind === "tool_result" && p.queryId === "delta:argument" && p.source === "council_compute";
}

export async function loadVerdictLedger(file: string): Promise<VerdictLedger> {
	const options = new Map<string, string[]>();
	const runs = new Map<string, string[]>();
	const first = new Map<string, { at: string; ids: string[] }>();
	const provenance = new Map<string, EvidenceProvenance>();
	if (await Bun.file(file).exists()) {
		for (const line of (await Bun.file(file).text()).split("\n")) {
			if (line.trim() === "") continue;
			const run = JSON.parse(line) as LedgerLine;
			const key = `${run.personaId}\u0000${run.verdict.issueId}`;
			if (!options.has(key)) options.set(key, run.options);
			const items = run.input?.evidence?.items ?? [];
			const ids = [
				...new Set([
					...(run.evidenceIds ?? []),
					...(run.verdict.evidenceIds ?? []),
					...(run.verdict.conditionalOn ?? []),
					...items.map(item => item.id),
				]),
			];
			if (run.runId) runs.set(run.runId, ids);
			const at = run.at ?? "";
			const seen = first.get(key);
			if (!seen || at < seen.at) first.set(key, { at, ids });
			for (const item of items) {
				if (item.kind) {
					provenance.set(`${run.personaId}\u0000${item.id}`, {
						kind: item.kind,
						queryId: item.queryId,
						source: item.source,
					});
				}
			}
		}
	}
	return {
		options: (personaId, issueId) => options.get(`${personaId}\u0000${issueId}`),
		runEvidence: runId => runs.get(runId),
		firstRunEvidence: (personaId, issueId) => first.get(`${personaId}\u0000${issueId}`)?.ids,
		provenance: (personaId, evidenceId) => provenance.get(`${personaId}\u0000${evidenceId}`),
	};
}

/**
 * Fills `chip.evidenceIds` (merged with what the run recorded) from the V runs a turn's position changes cite
 * (`vrun_…` causes) — for turn 0 without such a cause, from the persona + issue's first run — and, from the ledger
 * provenance of the chip's `conditionalOn` ids, `chip.userSuppliedIds` and `chip.argumentCheckIds` (both left unset
 * when any id is missing from the ledger: provenance unknown).
 */
export function annotateEvidence(records: TrialRecord[], ledger: VerdictLedger): void {
	for (const record of records) {
		record.turns.forEach((turn, index) => {
			const chip = turn.chip;
			if (!chip) return;
			const fromRuns = turn.positionChanges.flatMap(c =>
				c.causeEvidenceIds.flatMap(id => ledger.runEvidence(id) ?? []),
			);
			const fromFirst =
				index === 0 && fromRuns.length === 0 ? (ledger.firstRunEvidence(record.personaId, chip.issueId) ?? []) : [];
			const merged = [...new Set([...(chip.evidenceIds ?? []), ...fromRuns, ...fromFirst])];
			if (merged.length > 0) chip.evidenceIds = merged;
			const ids = chipConditionalOn(turn) ?? [];
			const known = ids.map(id => ledger.provenance(record.personaId, id));
			if (known.every(p => p !== undefined)) {
				const provenance = known as EvidenceProvenance[];
				chip.userSuppliedIds = ids.filter((_, i) => provenance[i].kind === USER_SUPPLIED_KIND);
				chip.argumentCheckIds = ids.filter((_, i) => isArgumentCheck(provenance[i]));
			}
		});
	}
}
