/**
 * The decision dataset (subject-side items and scorer-side labels) is the user's own record of real decisions, so it
 * lives in the user's agent dir, not in the source tree: `<agentDir>/council/eval/decisions.items.json` and
 * `decisions.labels.json` (or the directory in `OMP_COUNCIL_EVAL_DATA`). Without it, eval runs on the bundled
 * synthetic fixture of the same shape (`data/decisions.*.json`), and every report says which one it used.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir, isEnoent } from "@oh-my-pi/pi-utils";
import fixtureItemsJson from "./data/decisions.items.json" with { type: "json" };
import fixtureLabelsJson from "./data/decisions.labels.json" with { type: "json" };
import type { DecisionItem } from "./items";
import type { DecisionLabel } from "./labels";

export const EVAL_DATASET_ENV = "OMP_COUNCIL_EVAL_DATA";
export const DECISION_ITEMS_FILE = "decisions.items.json";
export const DECISION_LABELS_FILE = "decisions.labels.json";

export const FIXTURE_DECISION_ITEMS: readonly DecisionItem[] = fixtureItemsJson as DecisionItem[];
export const FIXTURE_DECISION_LABELS: readonly DecisionLabel[] = fixtureLabelsJson as DecisionLabel[];

export interface DecisionDataset {
	items: readonly DecisionItem[];
	labels: readonly DecisionLabel[];
	/** `user`: the agent-dir dataset; `fixture`: the bundled synthetic one. */
	source: "user" | "fixture";
	/** Directory the user dataset is read from (whether or not it exists). */
	dir: string;
}

export function evalDatasetDir(): string {
	return process.env[EVAL_DATASET_ENV]?.trim() || path.join(getAgentDir(), "council", "eval");
}

function readJsonArray<T>(file: string): T[] | undefined {
	let text: string;
	try {
		// Synchronous: the eval item builders that consume it are synchronous.
		text = fs.readFileSync(file, "utf8");
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
	const parsed: unknown = JSON.parse(text);
	if (!Array.isArray(parsed)) throw new Error(`${file}: expected a JSON array`);
	return parsed as T[];
}

/** The user's dataset when both files exist, the synthetic fixture when neither does; one without the other is an error. */
export function readDecisionDataset(dir = evalDatasetDir()): DecisionDataset {
	const items = readJsonArray<DecisionItem>(path.join(dir, DECISION_ITEMS_FILE));
	const labels = readJsonArray<DecisionLabel>(path.join(dir, DECISION_LABELS_FILE));
	if (!items && !labels)
		return { items: FIXTURE_DECISION_ITEMS, labels: FIXTURE_DECISION_LABELS, source: "fixture", dir };
	if (!items || !labels) {
		throw new Error(
			`${dir}: the decision dataset needs both ${DECISION_ITEMS_FILE} and ${DECISION_LABELS_FILE}; found only ${items ? DECISION_ITEMS_FILE : DECISION_LABELS_FILE}`,
		);
	}
	const labelIds = new Set(labels.map(l => l.id));
	const unlabeled = items.filter(item => !labelIds.has(item.id)).map(item => item.id);
	if (unlabeled.length > 0) throw new Error(`${dir}: items without a label: ${unlabeled.join(", ")}`);
	return { items, labels, source: "user", dir };
}
