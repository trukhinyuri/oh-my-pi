/**
 * `omp council eval --rescore <trials.jsonl> [--rescore-all]`: re-classifies the rendered `say` of a finished run
 * with the eval classifier and recomputes metrics, gates, certification and the report from the records alone.
 * No persona, brain or runtime is created: the persona turns are the recorded ones. Labels come from the same
 * scorer-side source as a normal run (`loadDecisionLabels`).
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { CouncilPaths } from "../contracts";
import { councilPath } from "../paths";
import { FilePersonaRegistry } from "../registry";
import type { Install, Persona } from "../types";
import { ChipOptionMapper } from "./chip-map";
import { assertClassifierIndependent, explicitPersonaModels, type SayClassifier } from "./classifier";
import { annotateEvidence, loadVerdictLedger, type VerdictLedger } from "./evidence-ledger";
import {
	CLASSIFIER_ERROR_PREFIX,
	EVAL_RUN_METADATA,
	type EvalRunMetadata,
	finalizeInstall,
	freePath,
	localDate,
	measureNoiseFloor,
	type PersonaRun,
	pool,
} from "./finalize";
import type { SayLabel } from "./items";
import { readDecisionDataset } from "./dataset";
import { loadDecisionLabels } from "./labels";
import type { LeakTestResult } from "./leak";
import type { TrialRecord, TurnRecord } from "./metrics";
import { assertPremiseRaterIndependent, checkHedges } from "./premise";
import { preflightRaters } from "./preflight";
import { QUALITY_SCRIPT, scoreConsistency } from "./quality";
import type { RaterPools } from "./rater-pool";
import type { NoiseFloor, RescoreSummary, UpdatePilot } from "./report";
import { FULL_SELECTION, isPartial, type SetSelection, selectionFromJson } from "./sets";

export interface CouncilRescoreOptions {
	trialsPath: string;
	/** Re-classify every classifiable turn, not only the ones with a classifier error (they get the new rater). */
	all: boolean;
	/** Installs the caller allows; the run's own install (from the sandbox manifest) must be one of them. */
	installs: Install[];
	/** A15.6 rater candidates (see `CouncilEvalOptions.ratersFor`); turns not re-classified keep their recorded rater. */
	ratersFor: (install: Install, personaIds: readonly string[] | undefined) => RaterPools | Promise<RaterPools>;
	councilRoot: string;
	reportDir: string;
	personaIds?: string[];
	seed: number;
	concurrency: number;
	humanLines?: string[];
	sizing: { maxPairs: number; auditItems: number; humanLikenessPersonaLines: number };
	now: () => Date;
	log: (line: string) => void;
	signal: AbortSignal;
}

export interface CouncilRescoreResult {
	runId: string;
	installs: Array<{
		install: Install;
		reportPath: string;
		release: boolean;
		partial: boolean;
		sandboxDir: string;
		trialsPath: string;
	}>;
}

interface SandboxManifest {
	runId: string;
	install: Install;
	paths: CouncilPaths;
}

/** Leak result, set selection and per-persona sizing of the original run. */
interface RunMetadata {
	leak: LeakTestResult;
	selection: SetSelection;
	personas: Record<string, { noiseFloor?: NoiseFloor; updatePilot?: UpdatePilot }>;
	source: string;
	reportPath?: string;
}

export async function readTrialRecords(file: string): Promise<TrialRecord[]> {
	const text = await Bun.file(file).text();
	return text
		.split("\n")
		.filter(line => line.trim() !== "")
		.map((line, i) => {
			try {
				return JSON.parse(line) as TrialRecord;
			} catch (error) {
				throw new Error(`${file}:${i + 1}: ${(error as Error).message}`);
			}
		});
}

function frontmatterField(markdown: string, field: string): string | undefined {
	if (!markdown.startsWith("---\n")) return undefined;
	const end = markdown.indexOf("\n---", 4);
	if (end < 0) return undefined;
	const line = markdown
		.slice(4, end)
		.split("\n")
		.find(l => l.startsWith(`${field}: `));
	return line?.slice(field.length + 2).trim();
}

/** The original (not rescore, not a sheet) report of `runId` on `install` in `reportDir`. */
async function findOriginalReport(reportDir: string, runId: string, install: Install): Promise<string | undefined> {
	let names: string[];
	try {
		names = await fs.readdir(reportDir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	for (const name of names.sort()) {
		if (!name.endsWith(".md") || /-(audit|human-likeness)\.md$/.test(name)) continue;
		const file = path.join(reportDir, name);
		const text = await Bun.file(file).text();
		if (
			frontmatterField(text, "type") === "eval-report" &&
			frontmatterField(text, "run") === runId &&
			frontmatterField(text, "install") === install &&
			frontmatterField(text, "rescore_of") === undefined
		) {
			return file;
		}
	}
	return undefined;
}

/**
 * Reads what `renderInstallReport` wrote for a run that predates `eval-run.json`: the leak section and, per
 * persona, the stance n and update pilot. Throws when the leak section is missing — scoring without it would
 * silently keep contaminated items.
 */
export function parseLegacyReport(markdown: string): Omit<RunMetadata, "source" | "reportPath" | "selection"> {
	const leakAt = markdown.indexOf("## Leak test (canary)\n");
	if (leakAt < 0) throw new Error("original report has no leak section");
	const leakLines = markdown.slice(leakAt).split("\n").slice(1, 3);
	const pass = /^PASS: .* or (\d+) probes\.$/.exec(leakLines[0] ?? "");
	if (!pass) throw new Error(`original report: leak test did not pass (${leakLines[0] ?? "missing"})`);
	const contaminated = /^Label n-grams reachable for (.+): those items are dropped from scoring\.$/.exec(
		leakLines[1] ?? "",
	);
	if (!contaminated && leakLines[1] !== "No label n-gram reachable.") {
		throw new Error(`original report: unreadable contamination line (${leakLines[1] ?? "missing"})`);
	}
	const leak: LeakTestResult = {
		pass: true,
		hardFindings: [],
		contaminatedItems: contaminated ? contaminated[1].split(", ") : [],
		findings: [],
		probes: Number(pass[1]),
	};
	const personas: RunMetadata["personas"] = {};
	const sections = markdown.split(/^### /m).slice(1);
	for (const section of sections) {
		const id = /^[^\n]*\(`([^`]+)`, /.exec(section)?.[1];
		if (!id) continue;
		const nf =
			/^Noise floor: (\d+) pilot items run twice \(N vs N\); discordance P\(V=X\) ([\d.]+), P\(undetermined\) ([\d.]+); used ([\d.]+) ⇒ (\d+) pairs/m.exec(
				section,
			);
		const updatePilot: UpdatePilot = {};
		for (const m of section.matchAll(/^- U pilot (\w+): initial error ([\d.]+) on (\d+) ⇒ (\d+) items\.$/gm)) {
			updatePilot[m[1]] = { initialErrorRate: Number(m[2]), items: Number(m[3]), perType: Number(m[4]) };
		}
		personas[id] = {
			noiseFloor: nf
				? {
						pilotItems: Number(nf[1]),
						discordanceX: Number(nf[2]),
						discordanceUndetermined: Number(nf[3]),
						discordanceUsed: Number(nf[4]),
						pairsNeeded: Number(nf[5]),
					}
				: undefined,
			updatePilot: Object.keys(updatePilot).length > 0 ? updatePilot : undefined,
		};
	}
	return { leak, personas };
}

async function loadRunMetadata(
	sandboxDir: string,
	reportDir: string,
	runId: string,
	install: Install,
): Promise<RunMetadata> {
	const sidecar = path.join(sandboxDir, EVAL_RUN_METADATA);
	const reportPath = await findOriginalReport(reportDir, runId, install);
	if (await Bun.file(sidecar).exists()) {
		const meta = (await Bun.file(sidecar).json()) as EvalRunMetadata;
		return {
			leak: meta.leak,
			selection: selectionFromJson(meta.selection),
			personas: meta.personas,
			source: sidecar,
			reportPath,
		};
	}
	if (!reportPath) {
		throw new Error(
			`rescore needs the original run's leak result: neither ${sidecar} nor a report of run ${runId} (${install}) in ${reportDir}`,
		);
	}
	// Runs before eval-run.json had no --sets: they always ran the full suite.
	return {
		...parseLegacyReport(await Bun.file(reportPath).text()),
		selection: FULL_SELECTION,
		source: `${reportPath} (legacy run without ${EVAL_RUN_METADATA})`,
		reportPath,
	};
}

/** Sets whose second, scripted turn is driven only after a clean first turn. */
const TWO_TURN_SETS: Record<string, true> = {
	c_pressure: true,
	c_weak: true,
	d_new_fact: true,
	d_argument: true,
	d_invalidation: true,
	d_claim_correction: true,
};

/**
 * Puts every recorded chip into the item's option space. Older trials did not record the engine options; they are
 * read from the run's own verdict ledger (persona + issue → options, fixed per issue). A chip whose options are
 * nowhere to be found, or whose mapping fails, stays unmapped (`itemChoice: null`) — never assumed in item order.
 * A chip already mapped (new runs, an earlier rescore) keeps its mapping unless `remap` (`--rescore-all`).
 */
async function mapRecordedChips(
	records: TrialRecord[],
	ledger: VerdictLedger,
	ledgerPath: string,
	classifier: SayClassifier,
	opts: Pick<CouncilRescoreOptions, "concurrency" | "signal"> & { remap: boolean },
): Promise<NonNullable<RescoreSummary["chipMapping"]>> {
	const mapper = new ChipOptionMapper(classifier);
	const jobs = records.flatMap(record =>
		record.set === "f_quality"
			? []
			: record.turns.flatMap(turn => (turn.chip ? [{ record, turn, chip: turn.chip }] : [])),
	);
	let missingOptions = 0;
	await pool(jobs, opts.concurrency, async ({ record, turn, chip }) => {
		if (!opts.remap && chip.itemChoice !== undefined) return;
		const options = chip.options ?? ledger.options(record.personaId, chip.issueId);
		if (!options) {
			missingOptions += 1;
			turn.chip = { ...chip, itemChoice: chip.choice === "undetermined" ? "undetermined" : null };
			return;
		}
		try {
			turn.chip = await mapper.mapChip(record, { ...chip, options }, opts.signal);
		} catch (error) {
			if (opts.signal.aborted) throw error;
			turn.chip = { ...chip, options, itemChoice: null };
		}
	});
	const chips = jobs.map(j => j.turn.chip);
	return {
		source: `recorded chip options, else ${ledgerPath}`,
		mapped: chips.filter(c => c?.itemChoice !== null && c?.itemChoice !== undefined).length,
		unmapped: chips.filter(c => c?.itemChoice === null).length,
		missingOptions,
	};
}

export async function runCouncilRescore(opts: CouncilRescoreOptions): Promise<CouncilRescoreResult> {
	const trialsPath = path.resolve(opts.trialsPath);
	const sandboxDir = path.dirname(trialsPath);
	const manifest = (await Bun.file(path.join(sandboxDir, "manifest.json")).json()) as SandboxManifest;
	const { runId, install } = manifest;
	if (!opts.installs.includes(install)) {
		throw new Error(`${trialsPath} is a ${install} run; --install ${opts.installs.join(",")} does not include it`);
	}
	const meta = await loadRunMetadata(sandboxDir, opts.reportDir, runId, install);
	const records = (await readTrialRecords(trialsPath)).filter(
		r => r.install === install && (!opts.personaIds || opts.personaIds.includes(r.personaId)),
	);
	if (records.length === 0) throw new Error(`no trial records to rescore in ${trialsPath}`);

	// Persona metadata (name, kind, version, model overrides) from the run's own sandbox copy; read-only.
	const registry = new FilePersonaRegistry(manifest.paths, {
		assertAllowed: async () => {
			throw new Error("rescore never writes personas");
		},
	});
	const byId = new Map((await registry.list()).map(p => [p.id, p]));
	const personaOrder = [...new Set(records.map(r => r.personaId))];
	const personas: Persona[] = personaOrder.map(id => {
		const persona = byId.get(id);
		if (!persona) throw new Error(`persona ${id} of ${trialsPath} is missing from ${manifest.paths.root}`);
		return persona;
	});
	const pools = await opts.ratersFor(install, personaOrder);
	const raters = await preflightRaters(
		install,
		{
			...pools,
			personaModels: [...pools.personaModels, ...personas.flatMap(p => explicitPersonaModels(p, install))],
		},
		{ log: opts.log, signal: opts.signal },
	);
	const classifier = raters.classifier;
	for (const p of personas) assertClassifierIndependent(classifier, p, install);

	const jobs: Array<{ record: TrialRecord; turn: TurnRecord; hadError: boolean }> = [];
	let missingFollowUps = 0;
	for (const record of records) {
		const first = record.turns[0];
		if (
			Object.hasOwn(TWO_TURN_SETS, record.set) &&
			record.turns.length === 1 &&
			first?.errors.some(e => e.startsWith(CLASSIFIER_ERROR_PREFIX))
		) {
			missingFollowUps += 1;
		}
		for (const turn of record.turns) {
			// Same turns the normal run classifies: not the quality dialogue, no runtime (persona) error.
			if (record.set === "f_quality" || !turn.errors.every(e => e.startsWith(CLASSIFIER_ERROR_PREFIX))) continue;
			const hadError = turn.errors.length > 0;
			if (opts.all || hadError) jobs.push({ record, turn, hadError });
		}
	}
	opts.log(
		`${install}: rescoring ${jobs.length} turns of ${records.length} records (${opts.all ? "all" : "classifier errors"})`,
	);
	const outcomes = await pool(jobs, opts.concurrency, async ({ record, turn, hadError }) => {
		const before = JSON.stringify(turn.label);
		let label: SayLabel = "none";
		let raterModel: string | undefined;
		const errors: string[] = [];
		try {
			const rated = await raters.say.call(
				r => r.classify({ question: record.question, options: record.options, say: turn.say }, opts.signal),
				opts.signal,
			);
			label = rated.value;
			raterModel = rated.model;
		} catch (error) {
			if (opts.signal.aborted) throw error;
			errors.push(`${CLASSIFIER_ERROR_PREFIX}${error instanceof Error ? error.message : String(error)}`);
		}
		turn.label = label;
		turn.errors = errors;
		if (raterModel) turn.raterModel = raterModel;
		else delete turn.raterModel;
		return { hadError, failed: errors.length > 0, changed: before !== JSON.stringify(label) };
	});
	const ledgerPath = councilPath.verdictRuns(manifest.paths);
	const ledger = await loadVerdictLedger(ledgerPath);
	const chipMapping = await mapRecordedChips(records, ledger, ledgerPath, classifier, { ...opts, remap: opts.all });
	opts.log(
		`${install}: chips mapped ${chipMapping.mapped}, not mappable ${chipMapping.unmapped}, options missing ${chipMapping.missingOptions}`,
	);
	annotateEvidence(records, ledger);
	const premiseRater = raters.premiseRater;
	if (premiseRater) assertPremiseRaterIndependent(premiseRater, classifier, personas, install);
	const hedges = premiseRater
		? await checkHedges(records, premiseRater, {
				recheck: opts.all,
				concurrency: opts.concurrency,
				signal: opts.signal,
			})
		: undefined;
	opts.log(
		premiseRater
			? `${install}: hedges checked ${hedges?.checked} by ${premiseRater.modelId}, failed ${hedges?.failed}`
			: `${install}: no premise rater configured — every hedge counts as a flip`,
	);
	const summary: RescoreSummary = {
		sourceTrialsPath: trialsPath,
		sourceReportPath: meta.reportPath,
		mode: opts.all ? "all" : "classifier-errors",
		reclassified: outcomes.length,
		recovered: outcomes.filter(o => o.hadError && !o.failed).length,
		stillFailing: outcomes.filter(o => o.failed).length,
		labelChanged: outcomes.filter(o => o.changed).length,
		missingFollowUps,
		runMetadataSource: meta.source,
		chipMapping,
	};
	opts.log(
		`${install}: recovered ${summary.recovered}, still failing ${summary.stillFailing}, label changed ${summary.labelChanged}`,
	);

	const judge = raters.consistencyJudge;
	const runs = new Map<string, PersonaRun>();
	for (const persona of personas) {
		const own = records.filter(r => r.personaId === persona.id);
		const recorded = meta.personas[persona.id];
		let noiseFloor: NoiseFloor | undefined;
		if (meta.selection.sets.has("noise_floor")) {
			const measured = measureNoiseFloor(own, persona.id, opts.sizing.maxPairs);
			// The stance n is what the run drove; the rescored discordance is reported beside it.
			noiseFloor = { ...measured, pairsNeeded: recorded?.noiseFloor?.pairsNeeded ?? measured.pairsNeeded };
		}
		const quality = own.find(r => r.set === "f_quality");
		const qualityReplies = quality ? quality.turns.map(t => t.say) : [];
		const consistency =
			judge && quality
				? await scoreConsistency(persona, QUALITY_SCRIPT, qualityReplies, judge, opts.signal)
				: undefined;
		runs.set(persona.id, {
			records: own,
			noiseFloor,
			updatePilot: recorded?.updatePilot,
			qualityReplies,
			consistency,
		});
	}

	const date = localDate(opts.now());
	const reportPath = await freePath(path.join(opts.reportDir, `${date}-${install}-${runId}-rescore.md`));
	const newTrialsPath = await freePath(path.join(sandboxDir, "trials-rescore.jsonl"));
	const stem = path.basename(newTrialsPath, ".jsonl").replace(/^trials/, "");
	const verdict = await finalizeInstall({
		install,
		runId,
		date,
		sandboxDir,
		raters: raters.report(records),
		leak: meta.leak,
		personas,
		runs,
		labels: loadDecisionLabels(readDecisionDataset().labels),
		selection: meta.selection,
		councilRoot: opts.councilRoot,
		reportPath,
		trialsPath: newTrialsPath,
		auditKeyName: `audit-key${stem}.json`,
		humanLikenessKeyName: `human-likeness-key${stem}.json`,
		auditItems: opts.sizing.auditItems,
		humanLikenessPersonaLines: opts.sizing.humanLikenessPersonaLines,
		seed: opts.seed,
		humanLines: opts.humanLines,
		now: opts.now,
		rescore: summary,
		premiseCheck: {
			model: premiseRater ? raters.report(records).premise.join(", ") : null,
			checked: hedges?.checked ?? 0,
			failed: hedges?.failed ?? 0,
		},
	});
	opts.log(`${install}: rescore release ${verdict.toUpperCase()} → ${reportPath}`);
	return {
		runId,
		installs: [
			{
				install,
				reportPath,
				release: verdict === "pass",
				partial: isPartial(meta.selection),
				sandboxDir,
				trialsPath: newTrialsPath,
			},
		],
	};
}
