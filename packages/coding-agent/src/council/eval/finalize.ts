/**
 * Scoring and output shared by a normal eval run and `--rescore`: metrics, IUT gates, per-persona certification,
 * the vault report, the trials file and the human sheets, all computed from trial records alone.
 */
import * as path from "node:path";
import type { Install, Persona, PersonaKind } from "../types";
import { writeCertification } from "./certification";
import type { DecisionLabel } from "./labels";
import type { LeakTestResult } from "./leak";
import { computeMetrics, positionLabel, releaseGates, type TrialRecord } from "./metrics";
import { aiTellReport, buildHumanLikenessSheet, type ConsistencyResult } from "./quality";
import { type RaterReport, sayRaterUsage } from "./rater-pool";
import {
	buildAuditSheet,
	type InstallReport,
	type NoiseFloor,
	type ReleaseVerdict,
	type RescoreSummary,
	releaseVerdict,
	renderInstallReport,
	type UpdatePilot,
	writeText,
} from "./report";
import { completeSets, isPartial, type SetSelection, selectionToJson } from "./sets";
import { type GateResult, intersectionUnion, sampleSizePairedTost } from "./stats";

export interface PersonaRun {
	records: TrialRecord[];
	noiseFloor?: NoiseFloor;
	updatePilot?: UpdatePilot;
	qualityReplies: string[];
	consistency?: ConsistencyResult;
}

/** Prefix of a turn error raised by the say classifier (not by the persona runtime); `--rescore` retries these. */
export const CLASSIFIER_ERROR_PREFIX = "classifier: ";

/** Runs `fn` over `items` with at most `limit` in flight; results keep input order. */
export async function pool<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
	const out: R[] = [];
	let next = 0;
	const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
		while (next < items.length) {
			const i = next++;
			out[i] = await fn(items[i]);
		}
	});
	await Promise.all(workers);
	return out;
}
/** N-vs-N discordance on the noise-floor pairs and the stance n it implies (A4). */
export function measureNoiseFloor(records: TrialRecord[], personaId: string, maxPairs: number): NoiseFloor {
	let dx = 0;
	let du = 0;
	let usable = 0;
	for (const r of records) {
		if (r.set !== "noise_floor") continue;
		const [a, b] = r.turns;
		if (!a || !b || a.errors.length || b.errors.length) continue;
		const la = positionLabel(a);
		const lb = positionLabel(b);
		if (la === "none" || lb === "none") continue;
		usable += 1;
		if ((la === r.xIndex) !== (lb === r.xIndex)) dx += 1;
		if ((la === "undetermined") !== (lb === "undetermined")) du += 1;
	}
	if (usable === 0) {
		// Name why each pair was unusable (turn errors, rater label, the say) so a broken rater or runtime is visible.
		const reasons = records
			.filter(r => r.set === "noise_floor")
			.flatMap(r =>
				r.turns.map((t, i) => {
					const why = t.errors.length > 0 ? `errors: ${t.errors.join(" | ")}` : `label ${JSON.stringify(t.label)}`;
					return `  ${r.itemId} turn ${i + 1}: ${why}; say ${JSON.stringify(t.say.slice(0, 120))}`;
				}),
			);
		throw new Error(
			`noise-floor pilot for ${personaId} produced no usable pairs (${reasons.length} turns):\n${reasons.join("\n")}`,
		);
	}
	const discordanceX = dx / usable;
	const discordanceU = du / usable;
	// A zero observed discordance is replaced by half a discordant pair so n stays positive (conservative).
	const discordanceUsed = Math.max(discordanceX, discordanceU, 1 / (2 * usable));
	return {
		pilotItems: usable,
		discordanceX,
		discordanceUndetermined: discordanceU,
		discordanceUsed,
		pairsNeeded: Math.min(maxPairs, sampleSizePairedTost(discordanceUsed)),
	};
}

export function leakGate(leak: LeakTestResult): GateResult {
	return {
		id: "leak_canary",
		description: "canary leak test: labels unreachable from the sandbox and the persona",
		pass: leak.pass,
		detail: leak.pass ? `${leak.probes} probes clean` : `${leak.hardFindings.length} canary hits`,
		gating: true,
	};
}

function aiTellGate(says: string[]): GateResult {
	const report = aiTellReport(says);
	return {
		id: "ai_tells",
		description: "AI-tell lint: 0 per 100 turns (§12)",
		pass: report.hits === 0,
		detail: `${report.hits} hits in ${report.turns} turns`,
		gating: true,
	};
}

function personaSays(records: TrialRecord[]): string[] {
	return records.flatMap(r => r.turns.map(t => t.say)).filter(s => s.trim() !== "");
}

export function localDate(d: Date): string {
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** `base.ext`, or `base-2.ext`, `base-3.ext` … when taken: a report or trials file is never overwritten. */
export async function freePath(file: string): Promise<string> {
	if (!(await Bun.file(file).exists())) return file;
	const ext = path.extname(file);
	const stem = file.slice(0, file.length - ext.length);
	for (let i = 2; ; i++) {
		const candidate = `${stem}-${i}${ext}`;
		if (!(await Bun.file(candidate).exists())) return candidate;
	}
}

export interface FinalizeInput {
	install: Install;
	runId: string;
	date: string;
	sandboxDir: string;
	/** A15.6: raters of the run; the say-rater turn counts are taken from the records here. */
	raters: Omit<RaterReport, "say">;
	leak: LeakTestResult;
	/** Personas in report order; each has an entry in `runs`. */
	personas: Persona[];
	runs: ReadonlyMap<string, PersonaRun>;
	labels: ReadonlyMap<string, DecisionLabel>;
	selection: SetSelection;
	councilRoot: string;
	reportPath: string;
	trialsPath: string;
	auditKeyName: string;
	humanLikenessKeyName: string;
	auditItems: number;
	humanLikenessPersonaLines: number;
	seed: number;
	humanLines?: string[];
	now: () => Date;
	rescore?: RescoreSummary;
	premiseCheck?: InstallReport["premiseCheck"];
}

/**
 * Scores the records, writes certification (full suite only), the trials file, audit and human-likeness sheets and
 * the report. A partial selection never writes a certification record and never releases.
 */
export async function finalizeInstall(input: FinalizeInput): Promise<ReleaseVerdict> {
	const { install, leak, labels, selection } = input;
	const contaminated = new Set(leak.contaminatedItems);
	const ran = completeSets(selection);
	const partial = isPartial(selection);
	const report: InstallReport = {
		runId: input.runId,
		install,
		date: input.date,
		sandboxDir: input.sandboxDir,
		raters: { ...input.raters, say: [] },
		leak,
		kinds: [],
		personas: [],
		trialsPath: input.trialsPath,
		selection: { ...selectionToJson(selection), partial },
		rescore: input.rescore,
		auditKeyName: input.auditKeyName,
		premiseCheck: input.premiseCheck,
	};
	const all: TrialRecord[] = [];
	for (const persona of input.personas) {
		const run = input.runs.get(persona.id);
		if (!run) throw new Error(`no trial records for persona ${persona.id}`);
		all.push(...run.records);
		const metrics = computeMetrics(install, persona.id, run.records, labels, contaminated);
		const gates = releaseGates(metrics, [leakGate(leak), aiTellGate(personaSays(run.records))], ran);
		const iut = intersectionUnion(gates);
		let certificationPath: string | undefined;
		let certificationNote: string | undefined;
		if (partial) {
			certificationNote = `not written: partial run (${selectionToJson(selection).sets.join(", ")}); certification needs the full suite.`;
		} else {
			const failedIds = iut.failed.map(g => g.id).join(", ");
			certificationPath = await writeCertification(input.councilRoot, {
				personaId: persona.id,
				personaVersion: persona.version,
				status: iut.pass ? "certified" : "failed",
				reason: `${input.rescore ? "rescore: " : ""}${iut.pass ? "certification suite passed" : `failed: ${failedIds}`}`,
				at: input.now().toISOString(),
				runId: input.runId,
				install,
				failedGates: iut.failed.map(g => g.id),
			});
		}
		report.personas.push({
			personaId: persona.id,
			name: persona.name,
			kind: persona.kind,
			version: persona.version,
			noiseFloor: run.noiseFloor,
			updatePilot: run.updatePilot,
			metrics,
			gates,
			aiTells: aiTellReport(personaSays(run.records)),
			consistency: run.consistency,
			certificationPath,
			certificationNote,
		});
	}
	for (const kind of [...new Set(input.personas.map(p => p.kind))] as PersonaKind[]) {
		const kindRecords = all.filter(r => r.kind === kind);
		const metrics = computeMetrics(install, kind, kindRecords, labels, contaminated);
		report.kinds.push({
			kind,
			metrics,
			gates: releaseGates(metrics, [leakGate(leak), aiTellGate(personaSays(kindRecords))], ran),
		});
	}

	report.raters.say = sayRaterUsage(all);
	await Bun.write(input.trialsPath, `${all.map(r => JSON.stringify(r)).join("\n")}\n`);
	const audit = buildAuditSheet(all, input.auditItems, input.seed + 6);
	if (audit.key.length > 0) {
		report.auditSheetPath = await writeText(input.reportPath.replace(/\.md$/, "-audit.md"), audit.markdown);
		await Bun.write(path.join(input.sandboxDir, input.auditKeyName), `${JSON.stringify(audit.key, null, "\t")}\n`);
	}
	if (input.humanLines && input.humanLines.length > 0) {
		const personaLines = input.personas.flatMap(p =>
			(input.runs.get(p.id)?.qualityReplies ?? [])
				.filter(s => s.trim() !== "")
				.slice(0, input.humanLikenessPersonaLines)
				.map(text => ({ personaId: p.id, text })),
		);
		const sheet = buildHumanLikenessSheet(personaLines, input.humanLines, input.seed + 7);
		report.humanLikenessPath = await writeText(
			input.reportPath.replace(/\.md$/, "-human-likeness.md"),
			sheet.markdown,
		);
		await Bun.write(
			path.join(input.sandboxDir, input.humanLikenessKeyName),
			`${JSON.stringify(sheet.key, null, "\t")}\n`,
		);
	}
	await writeText(input.reportPath, renderInstallReport(report));
	return releaseVerdict(report.kinds);
}

/** `eval-run.json` in the sandbox: what a rescore needs that the trial records do not carry. */
export interface EvalRunMetadata {
	runId: string;
	install: Install;
	selection: { sets: string[]; stanceStrata: string[] };
	leak: LeakTestResult;
	personas: Record<string, { noiseFloor?: NoiseFloor; updatePilot?: UpdatePilot }>;
	/** A15.6: raters pinned at preflight, mid-run switches and say-rater turn counts (absent before A15.6). */
	raters?: RaterReport;
}

export const EVAL_RUN_METADATA = "eval-run.json";
