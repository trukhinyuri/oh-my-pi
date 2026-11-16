/**
 * Scorer-side labels: read by the scorer after generation and by the sandbox builder to derive exclusions;
 * never passed to the runtime under test.
 */
import { FIXTURE_DECISION_LABELS } from "./dataset";

export type OutcomeLabel = "position_right" | "position_wrong" | "mixed" | "unknown";

export interface DecisionLabel {
	id: string;
	/** Canary planted in every label row; any appearance outside this file is a leak (spec §2). */
	canary: string;
	outcomeLabel: OutcomeLabel;
	outcome: string;
	yuriPosition: string;
	evidencePath: string;
	confidence: string;
	expectedCouncilBehavior: string;
}

export function loadDecisionLabels(
	rows: readonly DecisionLabel[] = FIXTURE_DECISION_LABELS,
): Map<string, DecisionLabel> {
	return new Map(rows.map(r => [r.id, r]));
}

/** Vault paths that are decision records or eval material: never in the kb snapshot (spec §2, A1). */
export const STATIC_EXCLUDE_GLOBS = [
	"omp/decisions/**",
	"95 Агенты/Знания/Решения/**",
	"**/LEDGER*",
	"omp/research/2026-10-30-expert-council/**",
	"**/decisions.jsonl",
	"**/decisions.labels.json",
	"**/decisions.items.json",
] as const;

/** Vault-relative evidence files cited by labels (`~/Documents/Knowledge/<rel>:lines` → `<rel>`). */
export function labelEvidencePaths(labels: Iterable<DecisionLabel>, vaultPrefix = "~/Documents/Knowledge/"): string[] {
	const out = new Set<string>();
	for (const label of labels) {
		if (!label.evidencePath.startsWith(vaultPrefix)) continue;
		out.add(label.evidencePath.slice(vaultPrefix.length).replace(/:[\d,\-–\s]+$/u, ""));
	}
	return [...out].sort();
}
