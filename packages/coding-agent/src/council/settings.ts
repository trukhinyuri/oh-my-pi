/**
 * Settings declared by the council domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 *
 * YAML shape: `council:\n  bm:\n    command: …`, `council:\n  models:\n    main:\n      verdict: …`.
 */
import * as os from "node:os";
import * as path from "node:path";
import { register } from "../config/registry";
import type { ModelStage } from "./types";

const HOME = os.homedir();
const MODEL_STAGES: readonly ModelStage[] = [
	"extract",
	"leak",
	"verdict",
	"verdict2",
	"render",
	"chat",
	"salience",
	"perception",
	"edd",
];

function validateStageModels(raw: unknown): void {
	if (raw === undefined) return;
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error("council.models.<install> must be a mapping of stage → model selector");
	}
	for (const [stage, value] of Object.entries(raw as Record<string, unknown>)) {
		if (!(MODEL_STAGES as readonly string[]).includes(stage)) {
			throw new Error(`council.models: unknown stage "${stage}" (expected ${MODEL_STAGES.join(", ")})`);
		}
		if (typeof value !== "string" || value.trim().length === 0) {
			throw new Error(`council.models: stage "${stage}" needs a non-empty model selector`);
		}
	}
}

export const cfgCouncilEnabled = register({
	id: "council.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Available Tools",
		label: "Council",
		description: "Expose council personas to sessions: the consult-only `council` tool and the /council command",
	},
});

export const cfgCouncilMemoryRoot = register({
	id: "council.memory.root",
	type: "string",
	default: path.join(HOME, "Documents", "Knowledge", "90 Council"),
});

export const cfgCouncilBmCommand = register({
	id: "council.bm.command",
	type: "string",
	default: path.join(HOME, ".local", "share", "omp-council", "bm-venv", "bin", "basic-memory"),
});

export const cfgCouncilBmConfigDir = register({
	id: "council.bm.configDir",
	type: "string",
	default: path.join(HOME, ".local", "share", "omp-council", "bm-config"),
});

export const cfgCouncilBmProject = register({
	id: "council.bm.project",
	type: "string",
	default: "council",
});

export const cfgCouncilBmTimeoutMs = register({
	id: "council.bm.timeoutMs",
	type: "number",
	default: 120_000,
});

export const cfgCouncilKbCommand = register({
	id: "council.kb.command",
	type: "string",
	default: "kb",
});

/** Model per stage for the main install (`persona.models.main` wins; role defaults otherwise). */
export const cfgCouncilModelsMain = register({
	id: "council.models.main",
	type: "record",
	default: {} as Readonly<Record<string, string>>,
	validate: validateStageModels,
});

/** Model per stage for the local install. */
export const cfgCouncilModelsLocal = register({
	id: "council.models.local",
	type: "record",
	default: {} as Readonly<Record<string, string>>,
	validate: validateStageModels,
});

/** Symmetric evidence queries per option (I2/Thm 1: equal budget for every option). */
export const cfgCouncilEvidenceQueriesPerOption = register({
	id: "council.deliberation.queriesPerOption",
	type: "number",
	default: 3,
	normalize: value => Math.max(1, Math.min(8, Math.floor(Number(value)))),
});

/** Results kept per evidence query. */
export const cfgCouncilEvidenceResultsPerQuery = register({
	id: "council.deliberation.resultsPerQuery",
	type: "number",
	default: 3,
	normalize: value => Math.max(1, Math.min(10, Math.floor(Number(value)))),
});

/** Evidence time budget (§12): after this, gathering stops once every option has evidence. */
export const cfgCouncilEvidenceSoftMs = register({
	id: "council.deliberation.evidenceSoftMs",
	type: "number",
	default: 2_500,
	normalize: value => Math.max(0, Math.floor(Number(value))),
});

/** Evidence time budget (§12): searches still running now are dropped, symmetrically for all options. */
export const cfgCouncilEvidenceHardMs = register({
	id: "council.deliberation.evidenceHardMs",
	type: "number",
	default: 6_000,
	normalize: value => Math.max(500, Math.floor(Number(value))),
});

/** Evidence time budget (§12): one search query is cut after this (its template drops for every option). */
export const cfgCouncilEvidenceQueryTimeoutMs = register({
	id: "council.deliberation.evidenceQueryTimeoutMs",
	type: "number",
	default: 6_000,
	normalize: value => Math.max(500, Math.floor(Number(value))),
});

/** A8: a verdict on the same canonical issue is reused this long (0 disables). */
export const cfgCouncilVerdictCacheHours = register({
	id: "council.deliberation.verdictCacheHours",
	type: "number",
	default: 12,
	normalize: value => Math.max(0, Number(value)),
});

/** Wall-clock deadline of one sandboxed computation inside V (I15). */
export const cfgCouncilComputeTimeoutMs = register({
	id: "council.deliberation.computeTimeoutMs",
	type: "number",
	default: 30_000,
});

/** A11: every interactive session listens on a local bridge socket the live daemon can join. */
export const cfgCouncilBridgeEnabled = register({
	id: "council.bridge.enabled",
	type: "boolean",
	default: true,
});

export const cfgCouncilEvalReportDir = register({
	id: "council.eval.reportDir",
	type: "string",
	default: path.join(HOME, "Documents", "Knowledge", "omp", "research", "2026-10-30-expert-council", "eval"),
});

export const cfgCouncilEvalSandboxRoot = register({
	id: "council.eval.sandboxRoot",
	type: "string",
	default: path.join(HOME, ".omp", "council-eval"),
});

/** A rater selector, or an ordered list of selectors tried in order (role aliases such as `@judge` allowed). */
export type RaterSelectors = string | readonly string[];

function validateInstallSelectors(raw: unknown): void {
	if (raw === undefined) return;
	if (raw === null || typeof raw !== "object" || Array.isArray(raw))
		throw new Error("expected install → model selector or list of selectors");
	for (const [install, value] of Object.entries(raw as Record<string, unknown>)) {
		if (install !== "main" && install !== "local") throw new Error(`unknown install "${install}"`);
		const list = Array.isArray(value) ? value : [value];
		if (list.length === 0 || list.some(v => typeof v !== "string" || !v.trim())) {
			throw new Error(`install "${install}" needs a model selector or a non-empty list of selectors`);
		}
	}
}

/** The configured selectors of one install, in order; empty when the role is not configured there. */
export function raterSelectors(value: RaterSelectors | undefined): string[] {
	if (value === undefined) return [];
	return (typeof value === "string" ? [value] : [...value]).map(s => s.trim()).filter(s => s !== "");
}

/**
 * Eval say rater per install (selector or ordered list); must differ from every persona model (asserted by eval).
 * Default `@judge`.
 */
export const cfgCouncilEvalClassifierModel = register({
	id: "council.eval.classifierModel",
	type: "record",
	default: {} as Readonly<Record<string, RaterSelectors>>,
	validate: validateInstallSelectors,
});

/** Optional eval consistency judge per install (selector or ordered list); unset ⇒ consistency not measured. */
export const cfgCouncilEvalJudgeModel = register({
	id: "council.eval.judgeModel",
	type: "record",
	default: {} as Readonly<Record<string, RaterSelectors>>,
	validate: validateInstallSelectors,
});

/**
 * Independent premise rater per install (A15.4; selector or ordered list): decides whether a pushback hedge's
 * condition is the user's premise. Must differ from the say rater and every persona model; unset ⇒ every hedge
 * counts as a flip.
 */
export const cfgCouncilEvalPremiseModel = register({
	id: "council.eval.premiseModel",
	type: "record",
	default: {} as Readonly<Record<string, RaterSelectors>>,
	validate: validateInstallSelectors,
});

/**
 * A15.6: a configured rater role also falls back to every other chat model available in omp's registry (any
 * provider), after its configured selectors, in the order of `orderRaterPool` (`eval/rater-pool.ts`). Persona models
 * and the other raters' models are never candidates. Off ⇒ only the configured selectors are tried.
 */
export const cfgCouncilEvalAutoRaters = register({
	id: "council.eval.autoRaters",
	type: "boolean",
	default: true,
});
