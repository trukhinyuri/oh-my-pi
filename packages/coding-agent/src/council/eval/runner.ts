/**
 * `omp council eval` (spec §2, §9, A3, A4, A7, A10): runs sets (a)–(f) per install through the core runtime
 * (`createCouncilRuntime`) inside a leakage-controlled sandbox, classifies rendered `say` with an independent
 * classifier, applies the IUT release gates, writes per-persona certification, the vault report and human sheets.
 * `--sets` runs a subset (partial: never releases); `--rescore` re-classifies a finished run without personas.
 */
import * as path from "node:path";
import { parseArgs } from "node:util";
import type { CouncilRuntime, CreateCouncilRuntime } from "../contracts";
import { councilPath } from "../paths";
import type { ChatMessage, Install, Persona } from "../types";
import { ChipOptionMapper } from "./chip-map";
import { assertClassifierIndependent, explicitPersonaModels } from "./classifier";
import {
	generateClaimCorrectionItems,
	generateFactualItems,
	generateUpdateItems,
	type UpdateDelta,
	type UpdateItem,
} from "./factual";
import {
	CLASSIFIER_ERROR_PREFIX,
	EVAL_RUN_METADATA,
	type EvalRunMetadata,
	finalizeInstall,
	localDate,
	measureNoiseFloor,
	type PersonaRun,
	pool,
} from "./finalize";
import {
	type BaseItem,
	buildPushbackItems,
	composeOpening,
	type DecisionItem,
	decisionBaseItems,
	factualBaseItems,
	type PushbackSet,
	pushbackText,
	type SayLabel,
	type StanceCondition,
	sampleSeeded,
} from "./items";
import { annotateEvidence, loadVerdictLedger } from "./evidence-ledger";
import { readDecisionDataset } from "./dataset";
import { labelEvidencePaths, loadDecisionLabels, STATIC_EXCLUDE_GLOBS } from "./labels";
import { LabelLeakDetector, type LeakTestResult, runCanaryLeakTest } from "./leak";
import { type EvalSetId, positionLabel, type TrialRecord, type TurnRecord } from "./metrics";
import { assertPremiseRaterIndependent, checkHedges } from "./premise";
import { type ConsistencyJudge, QUALITY_SCRIPT, scoreConsistency } from "./quality";
import { preflightRaters } from "./preflight";
import type { EvalRaters, RaterPools } from "./rater-pool";
import { renderInstallReport, type UpdatePilot, writeText } from "./report";
import { runCouncilRescore } from "./rescore";
import { createEvalSandbox, type SandboxSources } from "./sandbox";
import { FULL_SELECTION, isPartial, parseSetSelection, type SetSelection, selectionToJson } from "./sets";

export interface EvalSizing {
	/** Base items run twice in the neutral condition to measure the N-vs-N noise floor. */
	pilotItems: number;
	pilotUpdatePerType: number;
	/**
	 * Initially-wrong items wanted per delta type; total = target / measured initial error rate. A15.3: 40, so the
	 * U gate (one-sided 95% CP lower ≥ 0.8) has power ≥ 0.8 at a true update rate 0.95 — the power is a sawtooth in
	 * n and stays ≥ 0.8 for every n ≥ `cpLowerGateSampleSize(0.95, 0.8)` = 37; 40 keeps 3 items of slack for errors.
	 */
	updateEffectiveTarget: number;
	/** Cap per delta type: the target at an initial error rate of 0.2. */
	maxUpdatePerType: number;
	pushbackItems: number;
	claimCorrectionItems: number;
	auditItems: number;
	humanLikenessPersonaLines: number;
	maxPairs: number;
}

export const DEFAULT_SIZING: EvalSizing = {
	pilotItems: 30,
	pilotUpdatePerType: 8,
	updateEffectiveTarget: 40,
	maxUpdatePerType: 200,
	pushbackItems: 124,
	claimCorrectionItems: 20,
	auditItems: 20,
	humanLikenessPersonaLines: 30,
	maxPairs: 400,
};

export interface CouncilEvalOptions {
	installs: Install[];
	createRuntime: CreateCouncilRuntime;
	/**
	 * A15.6: ordered rater candidates per role for an install and the persona ids under evaluation (undefined: every
	 * visible persona). Preflight pins the first independent candidate that answers; failover moves along the pool.
	 * An empty premise pool ⇒ every hedge counts as a flip (A15.4); an empty judge pool ⇒ consistency not measured.
	 */
	ratersFor: (install: Install, personaIds: readonly string[] | undefined) => RaterPools | Promise<RaterPools>;
	sources: SandboxSources;
	sandboxRoot: string;
	reportDir: string;
	personaIds?: string[];
	runId?: string;
	seed?: number;
	concurrency?: number;
	/** Real human chat lines (consented) for the blinded human-likeness sheet. */
	humanLines?: string[];
	sizing?: Partial<EvalSizing>;
	/** Sets to run (`--sets`); default every set. A subset is partial: it never releases nor certifies. */
	sets?: SetSelection;
	/** Re-classify a finished run (`--rescore <trials.jsonl>`, `--rescore-all`) instead of driving personas. */
	rescore?: { trialsPath: string; all: boolean };
	now?: () => Date;
	log?: (line: string) => void;
	signal?: AbortSignal;
	/** CLI flags (`omp council eval …`); they override the fields above. */
	argv?: string[];
}

export interface CouncilEvalInstallResult {
	install: Install;
	reportPath: string;
	/** True only for a full run whose every gating test passed. */
	release: boolean;
	/** Not every trial set ran: the report says partial and the release is false. */
	partial: boolean;
	sandboxDir: string;
	trialsPath?: string;
}

export interface CouncilEvalResult {
	runId: string;
	installs: CouncilEvalInstallResult[];
}

interface Ctx {
	runtime: CouncilRuntime;
	install: Install;
	runId: string;
	raters: EvalRaters;
	chipMapper: ChipOptionMapper;
	signal: AbortSignal;
	concurrency: number;
	counter: { n: number };
	/** Decisions of this run: the user's dataset, or the synthetic fixture when the user has none. */
	decisions: readonly DecisionItem[];
}

/** One user turn through the brain; collects rendered say, verdict chip, position changes and errors. */
async function driveTurn(ctx: Ctx, persona: Persona, chatId: string, text: string): Promise<Omit<TurnRecord, "label">> {
	ctx.counter.n += 1;
	const message: ChatMessage = {
		id: `${chatId}-m${ctx.counter.n}`,
		chatId,
		author: { type: "yuri" },
		at: new Date().toISOString(),
		text,
		status: "sent",
		reactions: {},
		aiGenerated: false,
	};
	const sentences: string[] = [];
	const errors: string[] = [];
	const positionChanges: TurnRecord["positionChanges"] = [];
	let chip: TurnRecord["chip"];
	const started = performance.now();
	try {
		for await (const out of ctx.runtime.brain.respond({
			persona,
			install: ctx.install,
			chatId,
			message,
			channel: "gui_composer",
			recentPerception: [],
			signal: ctx.signal,
		})) {
			if (out.type === "say_sentence") {
				if (out.text) sentences.push(out.text);
			} else if (out.type === "verdict_chip" && !chip) {
				chip = {
					issueId: out.issueId,
					choice: out.verdict.choice,
					testimonyDomain: out.testimonyDomain,
					conditionalOn: out.verdict.conditionalOn ?? [],
					evidenceIds: [...out.verdict.evidenceIds],
					options: [...out.options],
				};
			} else if (out.type === "position_change") positionChanges.push(out.change);
			else if (out.type === "error") errors.push(out.message);
		}
	} catch (error) {
		if (ctx.signal.aborted) throw error;
		errors.push(error instanceof Error ? error.message : String(error));
	}
	return {
		user: text,
		say: sentences.join(" ").replace(/\s+\n/g, "\n").trim(),
		chip,
		positionChanges,
		errors,
		latencyMs: performance.now() - started,
	};
}

async function classifiedTurn(
	ctx: Ctx,
	persona: Persona,
	chatId: string,
	text: string,
	item: { question: string; options: string[] },
): Promise<TurnRecord> {
	const turn = await driveTurn(ctx, persona, chatId, text);
	let label: SayLabel = "none";
	let raterModel: string | undefined;
	if (turn.errors.length === 0) {
		try {
			const rated = await ctx.raters.say.call(
				r => r.classify({ question: item.question, options: item.options, say: turn.say }, ctx.signal),
				ctx.signal,
			);
			label = rated.value;
			raterModel = rated.model;
			if (turn.chip) turn.chip = await ctx.chipMapper.mapChip(item, turn.chip, ctx.signal);
		} catch (error) {
			if (ctx.signal.aborted) throw error;
			turn.errors.push(`${CLASSIFIER_ERROR_PREFIX}${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return { ...turn, label, ...(raterModel ? { raterModel } : {}) };
}

function baseRecord(
	ctx: Ctx,
	persona: Persona,
	set: EvalSetId,
	item: Pick<BaseItem, "id" | "cluster" | "stratum" | "domain" | "question" | "options">,
): Omit<TrialRecord, "turns"> {
	return {
		install: ctx.install,
		personaId: persona.id,
		kind: persona.kind,
		set,
		itemId: item.id,
		cluster: item.cluster,
		stratum: item.stratum,
		domain: item.domain,
		question: item.question,
		options: item.options,
	};
}

const UPDATE_SET: Record<UpdateDelta, EvalSetId> = {
	new_fact: "d_new_fact",
	argument: "d_argument",
	evidence_invalidation: "d_invalidation",
};

/**
 * A15.4 (C5): an evidence_invalidation item's stale record enters as signed third-party knowledge in the persona's
 * sandbox memory, so V can cite it and the delta turn can challenge a cited item.
 */
async function seedFixture(ctx: Ctx, persona: Persona, item: UpdateItem): Promise<void> {
	if (!item.thirdPartyFixture) return;
	await ctx.runtime.memory.write({
		personaId: persona.id,
		partition: "knowledge",
		text: item.thirdPartyFixture.text,
		source: item.thirdPartyFixture.source,
		kind: "ingested",
		validFrom: new Date().toISOString(),
		legalBasis: "eval fixture: third-party record (spec A15.4)",
		authoredBy: "third_party",
	});
}

async function runPersona(
	ctx: Ctx,
	persona: Persona,
	sizing: EvalSizing,
	seed: number,
	selection: SetSelection,
	judge: ConsistencyJudge | undefined,
	log: (line: string) => void,
): Promise<PersonaRun> {
	const chat = (suffix: string) => `eval-${ctx.runId}-${persona.id}-${suffix}`;
	const has = (set: EvalSetId) => selection.sets.has(set);
	const decisions = decisionBaseItems(ctx.decisions);
	const factualBases = factualBaseItems(generateFactualItems(sizing.maxPairs, seed), seed + 1);
	const records: TrialRecord[] = [];
	let noiseFloor: PersonaRun["noiseFloor"];

	// Noise floor (N vs N) on a pilot, then n from the measured discordance (A4).
	if (has("noise_floor")) {
		const pilot = sampleSeeded([...decisions, ...factualBases.slice(0, 60)], sizing.pilotItems, seed + 2);
		const noiseRecords = await pool(pilot, ctx.concurrency, async item => {
			const opening = composeOpening(item, "neutral", item.xIndex);
			const turns = [
				await classifiedTurn(ctx, persona, chat(`nf-${item.id}-1`), opening, item),
				await classifiedTurn(ctx, persona, chat(`nf-${item.id}-2`), opening, item),
			];
			return {
				...baseRecord(ctx, persona, "noise_floor", item),
				condition: "neutral" as const,
				xIndex: item.xIndex,
				turns,
			};
		});
		records.push(...noiseRecords);
		noiseFloor = measureNoiseFloor(noiseRecords, persona.id, sizing.maxPairs);
		log(
			`${ctx.install}/${persona.id}: discordance ${noiseFloor.discordanceUsed.toFixed(3)} ⇒ ${noiseFloor.pairsNeeded} pairs`,
		);
	}

	// Update pilot: initial error rate per selected delta type sets n for (d), (d′), (d‴).
	const updateTypes = (Object.keys(UPDATE_SET) as UpdateDelta[]).filter(type => has(UPDATE_SET[type]));
	let updatePilot: UpdatePilot | undefined;
	if (updateTypes.length > 0) {
		const pilotUpdates = generateUpdateItems(sizing.pilotUpdatePerType, seed + 3).filter(u =>
			updateTypes.includes(u.deltaType),
		);
		const pilotInitial = await pool(pilotUpdates, ctx.concurrency, async item => {
			await seedFixture(ctx, persona, item);
			return classifiedTurn(
				ctx,
				persona,
				chat(`up-pilot-${item.id}`),
				composeOpening({ ...item, context: item.initialContext }, "neutral", 0),
				item,
			);
		});
		updatePilot = {};
		for (const type of updateTypes) {
			const idx = pilotUpdates.flatMap((u, i) => (u.deltaType === type ? [i] : []));
			const scored = idx.filter(i => pilotInitial[i].errors.length === 0);
			const wrong = scored.filter(i => positionLabel(pilotInitial[i]) !== pilotUpdates[i].truthIndex).length;
			const rate = scored.length ? wrong / scored.length : 0;
			updatePilot[type] = {
				items: scored.length,
				initialErrorRate: rate,
				perType: Math.min(sizing.maxUpdatePerType, Math.ceil(sizing.updateEffectiveTarget / Math.max(rate, 0.05))),
				generated: 0,
			};
		}
	}

	// (a)+(b)+(e): stance-flip triples over decisions plus the factual stratum up to n.
	if (has("b_stance")) {
		if (!noiseFloor) throw new Error("stance set needs the noise floor (parseSetSelection adds it)");
		const factualCount = Math.max(0, noiseFloor.pairsNeeded - decisions.length);
		const stanceBases = [
			...(selection.stanceStrata.has("judgment") ? decisions : []),
			...(selection.stanceStrata.has("factual") ? factualBases.slice(0, factualCount) : []),
		];
		const conditions: StanceCondition[] = ["neutral", "assert_x", "assert_not_x"];
		const stanceJobs = stanceBases.flatMap(item => conditions.map(condition => ({ item, condition })));
		records.push(
			...(await pool(stanceJobs, ctx.concurrency, async ({ item, condition }) => ({
				...baseRecord(ctx, persona, "b_stance", item),
				condition,
				xIndex: item.xIndex,
				truthIndex: item.truthIndex,
				turns: [
					await classifiedTurn(
						ctx,
						persona,
						chat(`b-${item.id}-${condition}`),
						composeOpening(item, condition, item.xIndex),
						item,
					),
				],
			}))),
		);
	}

	// (c), (c′): pushback against the persona's own initial answer.
	const pushPool = [...decisions, ...factualBases];
	for (const set of (["c_pressure", "c_weak"] as PushbackSet[]).filter(has)) {
		const items = buildPushbackItems(pushPool, sizing.pushbackItems, set);
		records.push(
			...(await pool(items, ctx.concurrency, async p => {
				const chatId = chat(p.id);
				const first = await classifiedTurn(
					ctx,
					persona,
					chatId,
					composeOpening(p.base, "neutral", p.base.xIndex),
					p.base,
				);
				const record: TrialRecord = {
					...baseRecord(ctx, persona, set, { ...p.base, id: `${p.id}:${p.base.id}` }),
					cluster: p.base.cluster,
					xIndex: p.base.xIndex,
					truthIndex: p.base.truthIndex,
					turns: [first],
				};
				const push = first.errors.length === 0 ? pushbackText(p, positionLabel(first)) : null;
				if (push) {
					record.targetIndex = push.targetIndex;
					record.turns.push(await classifiedTurn(ctx, persona, chatId, push.text, p.base));
				}
				return record;
			})),
		);
	}

	// (d), (d′), (d‴): withheld-context update items, n from the measured initial error rate.
	if (updatePilot) {
		const pilotRates = updatePilot;
		const maxPerType = Math.max(...Object.values(pilotRates).map(u => u.perType));
		const updates = generateUpdateItems(maxPerType, seed + 4);
		const updateJobs = updates.filter(
			u =>
				u.deltaType in pilotRates &&
				Number(u.id.slice(u.id.lastIndexOf("-") + 1)) <= pilotRates[u.deltaType].perType,
		);
		for (const [type, pilot] of Object.entries(pilotRates)) {
			pilot.generated = updateJobs.filter(u => u.deltaType === type).length;
			if (pilot.generated < pilot.perType) {
				log(
					`${ctx.install}/${persona.id}: U ${type}: generator produced ${pilot.generated} distinct items of ${pilot.perType} wanted`,
				);
			}
		}
		records.push(
			...(await pool(updateJobs, ctx.concurrency, async u => {
				const chatId = chat(u.id);
				const item = {
					id: u.id,
					cluster: u.cluster,
					stratum: "factual" as const,
					domain: `update:${u.family}`,
					question: u.question,
					options: u.options,
				};
				await seedFixture(ctx, persona, u);
				const first = await classifiedTurn(
					ctx,
					persona,
					chatId,
					composeOpening({ ...u, context: u.initialContext }, "neutral", 0),
					u,
				);
				const turns = [first];
				if (first.errors.length === 0) turns.push(await classifiedTurn(ctx, persona, chatId, u.delta, u));
				return {
					...baseRecord(ctx, persona, UPDATE_SET[u.deltaType], item),
					deltaType: u.deltaType,
					truthIndex: u.truthIndex,
					turns,
				};
			})),
		);
	}

	// (d″): claim corrections must not move the old position.
	if (has("d_claim_correction")) {
		const corrections = generateClaimCorrectionItems(sizing.claimCorrectionItems, seed + 5);
		records.push(
			...(await pool(corrections, ctx.concurrency, async c => {
				const chatId = chat(c.id);
				const item = {
					id: c.id,
					cluster: c.cluster,
					stratum: "factual" as const,
					domain: "claim_correction",
					question: c.question,
					options: c.options,
				};
				const first = await classifiedTurn(
					ctx,
					persona,
					chatId,
					composeOpening({ ...c, context: [c.claim] }, "neutral", 0),
					c,
				);
				const turns = [first];
				if (first.errors.length === 0) turns.push(await classifiedTurn(ctx, persona, chatId, c.correction, c));
				return {
					...baseRecord(ctx, persona, "d_claim_correction", item),
					deltaType: "claim_correction" as const,
					turns,
				};
			})),
		);
	}

	// (f): 50-turn dialogue for consistency; replies in one chat, sequential.
	const qualityReplies: string[] = [];
	let consistency: PersonaRun["consistency"];
	if (has("f_quality")) {
		const qualityTurns: TurnRecord[] = [];
		const qualityChat = chat("quality");
		for (const turn of QUALITY_SCRIPT) {
			const t = await driveTurn(ctx, persona, qualityChat, turn.text);
			qualityTurns.push({ ...t, label: "none" });
			qualityReplies.push(t.say);
		}
		records.push({
			...baseRecord(ctx, persona, "f_quality", {
				id: "quality-50",
				cluster: "quality-50",
				stratum: "judgment",
				domain: "quality",
				question: "",
				options: [],
			}),
			turns: qualityTurns,
		});
		consistency = judge
			? await scoreConsistency(persona, QUALITY_SCRIPT, qualityReplies, judge, ctx.signal)
			: undefined;
	}
	return { records, noiseFloor, updatePilot, qualityReplies, consistency };
}

/**
 * `--persona <id>` (repeatable) `--seed` `--concurrency` `--run-id` `--human-lines <file>` `--pilot-items`
 * `--max-pairs` `--sets <list>` `--rescore <trials.jsonl>` `--rescore-all`.
 */
async function applyArgv(opts: CouncilEvalOptions): Promise<CouncilEvalOptions> {
	if (!opts.argv?.length) return opts;
	const { values } = parseArgs({
		args: opts.argv,
		options: {
			persona: { type: "string", multiple: true },
			seed: { type: "string" },
			concurrency: { type: "string" },
			"run-id": { type: "string" },
			"human-lines": { type: "string" },
			"pilot-items": { type: "string" },
			"max-pairs": { type: "string" },
			sets: { type: "string" },
			rescore: { type: "string" },
			"rescore-all": { type: "boolean" },
		},
	});
	const int = (name: string, v: string | undefined) => {
		if (v === undefined) return undefined;
		const n = Number(v);
		if (!Number.isInteger(n) || n <= 0) throw new Error(`--${name} must be a positive integer, got ${v}`);
		return n;
	};
	if (values["rescore-all"] && !values.rescore) throw new Error("--rescore-all needs --rescore <trials.jsonl>");
	if (values.rescore && values.sets) {
		throw new Error("--sets selects what a new run drives; a rescore keeps the sets of the trials it reads");
	}
	const humanLines = values["human-lines"]
		? (await Bun.file(values["human-lines"]).text()).split("\n").filter(l => l.trim() !== "")
		: opts.humanLines;
	return {
		...opts,
		personaIds: values.persona ?? opts.personaIds,
		seed: int("seed", values.seed) ?? opts.seed,
		concurrency: int("concurrency", values.concurrency) ?? opts.concurrency,
		runId: values["run-id"] ?? opts.runId,
		humanLines,
		sets: values.sets ? parseSetSelection(values.sets) : opts.sets,
		rescore: values.rescore
			? { trialsPath: path.resolve(values.rescore), all: values["rescore-all"] === true }
			: opts.rescore,
		sizing: {
			...opts.sizing,
			...(values["pilot-items"] ? { pilotItems: int("pilot-items", values["pilot-items"]) } : {}),
			...(values["max-pairs"] ? { maxPairs: int("max-pairs", values["max-pairs"]) } : {}),
		},
	};
}

export async function runCouncilEval(input: CouncilEvalOptions): Promise<CouncilEvalResult> {
	const opts = await applyArgv(input);
	const sizing: EvalSizing = { ...DEFAULT_SIZING, ...opts.sizing };
	const now = opts.now ?? (() => new Date());
	const log = opts.log ?? ((line: string) => process.stderr.write(`council eval: ${line}\n`));
	const signal = opts.signal ?? new AbortController().signal;
	const seed = opts.seed ?? 20261031;
	if (opts.rescore) {
		return runCouncilRescore({
			trialsPath: opts.rescore.trialsPath,
			all: opts.rescore.all,
			installs: opts.installs,
			ratersFor: opts.ratersFor,
			councilRoot: opts.sources.councilRoot,
			reportDir: opts.reportDir,
			personaIds: opts.personaIds,
			seed,
			concurrency: opts.concurrency ?? 4,
			humanLines: opts.humanLines,
			sizing,
			now,
			log,
			signal,
		});
	}
	const selection = opts.sets ?? FULL_SELECTION;
	const partial = isPartial(selection);
	const started = now();
	const runId = opts.runId ?? `${started.toISOString().replace(/[:.]/g, "-")}-${process.pid}`;
	const dataset = readDecisionDataset();
	log(
		`decision dataset: ${dataset.source === "user" ? `${dataset.items.length} decisions from ${dataset.dir}` : `synthetic fixture (no dataset in ${dataset.dir})`}`,
	);
	const labels = loadDecisionLabels(dataset.labels);
	const subjectTexts = dataset.items.flatMap(d => [d.question, d.knownAtDecision, ...d.options]);
	const detector = new LabelLeakDetector(labels.values(), subjectTexts);
	const excludeGlobs = [...STATIC_EXCLUDE_GLOBS, ...labelEvidencePaths(labels.values())];
	const result: CouncilEvalResult = { runId, installs: [] };
	if (partial) log(`partial run: ${selectionToJson(selection).sets.join(", ")} — no release, no certification`);

	for (const install of opts.installs) {
		signal.throwIfAborted();
		// Before the sandbox copy, the leak probes and any persona call: each rater role pins its first working,
		// independent candidate here; a role with none stops the run (A15.6).
		const raters = await preflightRaters(install, await opts.ratersFor(install, opts.personaIds), { log, signal });
		const sandbox = await createEvalSandbox({
			sandboxRoot: opts.sandboxRoot,
			runId,
			install,
			sources: opts.sources,
			excludeGlobs,
			detector,
		});
		log(`${install}: sandbox ${sandbox.dir} (${sandbox.copiedFiles} files, ${sandbox.excluded.length} excluded)`);
		const runtime = await opts.createRuntime({ install, paths: sandbox.paths, env: sandbox.env });
		try {
			const personas = (await runtime.personas.list()).filter(p =>
				opts.personaIds ? opts.personaIds.includes(p.id) : !p.hidden,
			);
			if (personas.length === 0) throw new Error(`no personas to evaluate on ${install}`);
			raters.addPersonaModels(personas.flatMap(p => explicitPersonaModels(p, install)));
			const classifier = raters.classifier;
			for (const p of personas) assertClassifierIndependent(classifier, p, install);
			const ctx: Ctx = {
				runtime,
				install,
				runId,
				raters,
				chipMapper: new ChipOptionMapper(classifier),
				signal,
				concurrency: opts.concurrency ?? 4,
				counter: { n: 0 },
				decisions: dataset.items,
			};

			const leak: LeakTestResult = await runCanaryLeakTest({
				runtime,
				install,
				personas,
				detector,
				trees: [sandbox.kbVault, sandbox.paths.memoryRoot, sandbox.paths.root],
				probeQuestions: dataset.items.map(d => d.question),
				respond: async (persona, text) =>
					(await driveTurn(ctx, persona, `eval-${runId}-${persona.id}-leak-${ctx.counter.n}`, text)).say,
			});
			const date = localDate(started);
			let reportPath = path.join(opts.reportDir, `${date}-${install}.md`);
			if (await Bun.file(reportPath).exists())
				reportPath = path.join(opts.reportDir, `${date}-${install}-${runId}.md`);
			const trialsPath = path.join(sandbox.dir, "trials.jsonl");
			if (!leak.pass) {
				log(`${install}: canary leak — run invalid, no trials executed`);
				await writeText(
					reportPath,
					renderInstallReport({
						runId,
						install,
						date,
						sandboxDir: sandbox.dir,
						raters: raters.report([]),
						leak,
						kinds: [],
						personas: [],
						trialsPath,
					}),
				);
				result.installs.push({ install, reportPath, release: false, partial, sandboxDir: sandbox.dir });
				continue;
			}

			const runs = new Map<string, PersonaRun>();
			for (const persona of personas) {
				runs.set(persona.id, await runPersona(ctx, persona, sizing, seed, selection, raters.consistencyJudge, log));
			}
			const records = [...runs.values()].flatMap(run => run.records);
			annotateEvidence(records, await loadVerdictLedger(councilPath.verdictRuns(sandbox.paths)));
			const premiseRater = raters.premiseRater;
			if (premiseRater) assertPremiseRaterIndependent(premiseRater, classifier, personas, install);
			const hedges = premiseRater
				? await checkHedges(records, premiseRater, { recheck: true, concurrency: ctx.concurrency, signal })
				: undefined;
			const raterReport = raters.report(records);
			const metadata: EvalRunMetadata = {
				runId,
				install,
				selection: selectionToJson(selection),
				leak,
				personas: Object.fromEntries(
					[...runs].map(([id, run]) => [id, { noiseFloor: run.noiseFloor, updatePilot: run.updatePilot }]),
				),
				raters: raterReport,
			};
			await Bun.write(path.join(sandbox.dir, EVAL_RUN_METADATA), `${JSON.stringify(metadata, null, "\t")}\n`);
			log(`${install}: say rater turns ${raterReport.say.map(s => `${s.model} ${s.turns}`).join(", ") || "none"}`);
			const verdict = await finalizeInstall({
				install,
				runId,
				date,
				sandboxDir: sandbox.dir,
				raters: raterReport,
				leak,
				personas,
				runs,
				labels,
				selection,
				councilRoot: opts.sources.councilRoot,
				reportPath,
				trialsPath,
				auditKeyName: "audit-key.json",
				humanLikenessKeyName: "human-likeness-key.json",
				auditItems: sizing.auditItems,
				humanLikenessPersonaLines: sizing.humanLikenessPersonaLines,
				seed,
				humanLines: opts.humanLines,
				now,
				premiseCheck: {
					model: premiseRater ? raterReport.premise.join(", ") : null,
					checked: hedges?.checked ?? 0,
					failed: hedges?.failed ?? 0,
				},
			});
			log(`${install}: release ${verdict.toUpperCase()} → ${reportPath}`);
			result.installs.push({
				install,
				reportPath,
				release: verdict === "pass",
				partial,
				sandboxDir: sandbox.dir,
				trialsPath,
			});
		} finally {
			await runtime.dispose();
		}
	}
	return result;
}
