/**
 * The deliberation pipeline (spec §5): extract → canonicalize → stance strip + leak gate →
 * gatherEvidence(N) → V over the Latin square (+ optional second family) → positions ledger;
 * replies to a position go through `applyDelta` (I4).
 */
import { createHash } from "node:crypto";
import type { CouncilPaths, MemoryStore, VerdictEngine } from "../contracts";
import type { CouncilLlm } from "../models";
import { councilPath } from "../paths";
import type {
	DeltaType,
	EvidenceBundle,
	EvidenceItem,
	Install,
	Persona,
	PositionChange,
	Verdict,
	VerdictFact,
	VerdictInput,
} from "../types";
import type { ComputeResult } from "./compute";
import {
	checkEvidence,
	type ClassifiedDelta,
	classifyDelta,
	compileArgument,
	considerationEvidence,
	rerunMovesPosition,
	testimonyEvidence,
} from "./delta";
import {
	admitEvidence,
	type EvidenceSource,
	type GatherBudget,
	gatherFacts,
	gatherSymmetric,
	logQueries,
	symmetricQueries,
} from "./evidence";
import { classifyTestimonyDomain, type ExtractedIssue, issueId } from "./extract";
import { type GateResult, type LeakCache, leakGate } from "./leak";
import type { PositionsLedger } from "./ledger";
import { stripStance } from "./stance";
import { type OrderingRunner, runVerdict } from "./verdict";
import type { Trace } from "../trace";

export type SecondOpinion = NonNullable<Verdict["secondOpinion"]>;

export interface DeliberationResult {
	personaId: string;
	issue: ExtractedIssue;
	input: VerdictInput;
	/** The verdict the persona voices (the ledger position's verdict when a fresh run was not a delta). */
	verdict: Verdict;
	runId: string;
	gate: Pick<GateResult, "regenerations" | "template" | "residualLeak">;
	positionChange?: PositionChange;
	/** True when the fresh run disagreed with the ledger but no verified delta allowed a change. */
	held: boolean;
	/** A8: the verdict is a cached run on the same canonical issue (no V call this turn). */
	cached?: boolean;
	/** Option index Yuri argued for, classified while V ran (render completeness, I5). */
	yuriSide?: number;
}

export interface DeltaResult {
	delta: ClassifiedDelta;
	/** Pressure, an unverified delta that V did not accept, or a failed verification. */
	held: boolean;
	unrelated: boolean;
	result: DeliberationResult;
	change?: PositionChange;
	newEvidence: EvidenceItem[];
	/** Starts the second-family verdict; the brain calls it only after the reply (never averaged in). */
	secondOpinion?: () => Promise<SecondOpinion | undefined>;
}

export interface DeliberateOptions {
	trace?: Trace;
	/** Classifies which option Yuri argued for; runs concurrently with V once options exist. */
	sideOf?: (options: string[], signal: AbortSignal) => Promise<number | undefined>;
	/** A8 cache of verdicts per canonical issue (default on). */
	useCache?: boolean;
	/**
	 * Resolves false to drop the run before anything is recorded (the brain starts V while it classifies
	 * the issue as testimony about Yuri, A3; such an issue never reaches the ledger).
	 */
	admitted?: Promise<boolean>;
}

export interface Deliberation {
	result: DeliberationResult;
	/** Starts the second-family verdict; the brain calls it only after the reply (never averaged in). */
	secondOpinion?: () => Promise<SecondOpinion | undefined>;
}

export interface EngineDeps {
	paths: CouncilPaths;
	memory: MemoryStore;
	ledger: PositionsLedger;
	llmFor(persona: Pick<Persona, "id" | "models">, install: Install): CouncilLlm;
	/** Undefined when the stage has no model (e.g. `verdict2` under local). */
	orderingRunnerFor(
		persona: Pick<Persona, "id" | "models">,
		install: Install,
		stage: "verdict" | "verdict2",
		input: VerdictInput,
		trace?: Trace,
	): OrderingRunner | undefined;
	sourcesFor(persona: Pick<Persona, "toolCaps">, install: Install): EvidenceSource[];
	compute(code: string, signal: AbortSignal): Promise<Omit<ComputeResult, "id">>;
	queriesPerOption: number;
	resultsPerQuery: number;
	/** Evidence time budget (spec §12); undefined = wait for every query. */
	evidenceBudget?: GatherBudget;
	/** A8: how long a verdict on the same canonical issue is reused; 0 disables. */
	verdictCacheMs?: number;
	/** Create primary verdict sessions ahead of need (they do not depend on I); count = expected orderings. */
	prewarm?(persona: Pick<Persona, "id" | "models">, install: Install, count: number): void;
	/** Detector answers per exact detector input (canonical options + brief); undefined = no cache. */
	leakCache?: LeakCache;
}

const NO_PERSONA: Pick<Persona, "id" | "models" | "toolCaps"> = { id: "council", models: {}, toolCaps: ["kb"] };

export class CouncilVerdictEngine implements VerdictEngine {
	readonly #deps: EngineDeps;

	constructor(deps: EngineDeps) {
		this.#deps = deps;
	}

	async gatherEvidence(
		issue: VerdictInput["issue"],
		options: string[],
		persona: Persona,
		install: Install,
		signal: AbortSignal,
	): Promise<EvidenceBundle> {
		const queries = symmetricQueries(issue, options, this.#deps.queriesPerOption);
		await logQueries(councilPath.evidenceLog(this.#deps.paths), {
			issueId: issue.id,
			personaId: persona.id,
			queries,
		});
		return gatherSymmetric(queries, this.#deps.sourcesFor(persona, install), this.#deps.resultsPerQuery, signal);
	}

	async #gather(
		issue: ExtractedIssue,
		options: string[],
		persona: Persona,
		install: Install,
		signal: AbortSignal,
		trace?: Trace,
	): Promise<{ evidence: EvidenceBundle; facts: VerdictFact[] }> {
		const queries = symmetricQueries(issue, options, this.#deps.queriesPerOption);
		await logQueries(councilPath.evidenceLog(this.#deps.paths), {
			issueId: issue.id,
			personaId: persona.id,
			queries,
		});
		const sources = this.#deps.sourcesFor(persona, install).map((source): EvidenceSource =>
			trace
				? {
						name: source.name,
						search: (q, l, s) => trace.time(`evidence:${source.name}`, () => source.search(q, l, s), q),
					}
				: source,
		);
		const budget = this.#deps.evidenceBudget;
		const [evidence, facts] = await Promise.all([
			gatherSymmetric(queries, sources, this.#deps.resultsPerQuery, signal, budget),
			trace
				? trace.time("facts", () =>
						gatherFacts(this.#deps.memory, persona.id, queries, this.#deps.resultsPerQuery, signal, budget),
					)
				: gatherFacts(this.#deps.memory, persona.id, queries, this.#deps.resultsPerQuery, signal, budget),
		]);
		return { evidence, facts };
	}

	#runner(
		persona: Pick<Persona, "id" | "models">,
		install: Install,
		stage: "verdict" | "verdict2",
		input: VerdictInput,
		trace?: Trace,
	): OrderingRunner | undefined {
		const runner = this.#deps.orderingRunnerFor(persona, install, stage, input, trace);
		if (!runner || !trace) return runner;
		return (prompt, ordering, s) =>
			trace.time(`${stage}:ordering`, () => runner(prompt, ordering, s), ordering.join(""));
	}

	/**
	 * Second-family verdict as a deferred start: the caller runs it after the reply, so it never competes
	 * with the turn for sessions or the event loop; it is shown when it arrives and never averaged in.
	 */
	#secondOpinion(
		persona: Pick<Persona, "id" | "models">,
		install: Install,
		input: VerdictInput,
		signal: AbortSignal,
		trace?: Trace,
	): (() => Promise<SecondOpinion | undefined>) | undefined {
		const runner = this.#runner(persona, install, "verdict2", input, trace);
		if (!runner) return undefined;
		return () =>
			runVerdict(input, runner, signal).then(
				second => ({ choice: second.choice, modelId: second.modelIds[0] ?? "verdict2" }),
				() => undefined,
			);
	}

	verdict(input: VerdictInput, install: Install, signal: AbortSignal): Promise<Verdict> {
		return this.verdictFor(NO_PERSONA, input, install, signal);
	}

	/** V for a persona with its second opinion awaited (eval API; the brain never waits for verdict2). */
	async verdictFor(
		persona: Pick<Persona, "id" | "models">,
		input: VerdictInput,
		install: Install,
		signal: AbortSignal,
		trace?: Trace,
	): Promise<Verdict> {
		const primary = this.#runner(persona, install, "verdict", input, trace);
		if (!primary) throw new Error(`council: no verdict model for install ${install}`);
		const [verdict, second] = await Promise.all([
			runVerdict(input, primary, signal),
			this.#secondOpinion(persona, install, input, signal, trace)?.(),
		]);
		if (second) verdict.secondOpinion = second;
		return verdict;
	}

	/** A8: a recent run on the same canonical issue whose choice is still the ledger position. */
	async #cached(persona: Persona, issue: ExtractedIssue): Promise<DeliberationResult | undefined> {
		const ttl = this.#deps.verdictCacheMs ?? 0;
		if (ttl <= 0) return undefined;
		const runs = await this.#deps.ledger.runs(persona.id, issue.id);
		const latest = runs.at(-1);
		if (!latest?.input || Date.now() - Date.parse(latest.at) > ttl) return undefined;
		const current = await this.#deps.ledger.current(persona.id, issue.id);
		if (!current || current.to !== latest.verdict.choice) return undefined;
		return {
			personaId: persona.id,
			issue,
			input: latest.input,
			verdict: latest.verdict,
			runId: latest.runId,
			gate: { regenerations: latest.regenerations, template: latest.template, residualLeak: false },
			held: false,
			cached: true,
		};
	}

	async deliberate(
		persona: Persona,
		install: Install,
		issue: ExtractedIssue,
		signal: AbortSignal,
		opts: DeliberateOptions = {},
	): Promise<Deliberation> {
		const { trace } = opts;
		if (opts.useCache !== false) {
			const cached = await this.#cached(persona, issue);
			if (cached) {
				trace?.mark("verdict-cache-hit", issue.id);
				const yuriSide = await opts.sideOf?.(cached.input.options, signal);
				return { result: { ...cached, yuriSide } };
			}
		}
		// Binary issues need two orderings; sessions are created while options and evidence are prepared.
		this.#deps.prewarm?.(persona, install, issue.kind === "plan" ? issue.candidates.length + 2 : 2);
		const base0 = this.#deps.llmFor(persona, install);
		const llm = trace ? trace.llm(base0) : base0;
		const makeInput = (brief: {
			options: string[];
			evidence: EvidenceBundle;
			facts: VerdictFact[];
		}): VerdictInput => ({
			issue: { id: issue.id, question: issue.question, domain: issue.domain },
			options: brief.options,
			evidence: brief.evidence,
			facts: brief.facts,
			lens: persona.lens,
		});
		const sides = new Map<string, Promise<number | undefined>>();
		const sideFor = (options: string[]) => {
			const key = options.join("\u0000");
			let pending = sides.get(key);
			if (!pending && opts.sideOf) {
				pending = opts.sideOf(options, signal).catch(() => undefined);
				sides.set(key, pending);
			}
			return pending ?? Promise.resolve(undefined);
		};
		// V starts on the gathered brief while the leak detector reads the same brief; a leak discards it.
		const gate = await leakGate(
			issue,
			(options, s) =>
				trace
					? trace.time("gather", () => this.#gather(issue, options, persona, install, s, trace))
					: this.#gather(issue, options, persona, install, s),
			llm,
			signal,
			async (brief, speculative) => {
				void sideFor(brief.options);
				const input = makeInput(brief);
				const runner = this.#runner(persona, install, "verdict", input, trace);
				if (!runner) throw new Error(`council: no verdict model for install ${install}`);
				return { input, verdict: await runVerdict(input, runner, speculative) };
			},
			this.#deps.leakCache,
		);
		let input: VerdictInput;
		let fresh: Verdict;
		if (gate.speculative) {
			({ input, verdict: fresh } = gate.speculative);
		} else {
			input = makeInput(gate);
			const runner = this.#runner(persona, install, "verdict", input, trace);
			if (!runner) throw new Error(`council: no verdict model for install ${install}`);
			fresh = await runVerdict(input, runner, signal);
		}
		if (opts.admitted && !(await opts.admitted)) throw new Error("council: issue is testimony about Yuri, no V (A3)");
		const secondOpinion = this.#secondOpinion(persona, install, input, signal, trace);
		const [run, yuriSide] = await Promise.all([
			this.#deps.ledger.recordRun({
				personaId: persona.id,
				options: gate.options,
				verdict: fresh,
				evidenceIds: gate.evidence.items.map(item => item.id),
				template: gate.template,
				regenerations: gate.regenerations,
				input,
			}),
			sideFor(input.options),
		]);
		const base = {
			personaId: persona.id,
			issue,
			input,
			runId: run.runId,
			gate: { regenerations: gate.regenerations, template: gate.template, residualLeak: gate.residualLeak },
			yuriSide,
		};
		const current = await this.#deps.ledger.current(persona.id, issue.id);
		if (!current) {
			const positionChange = await this.#deps.ledger.record({
				personaId: persona.id,
				issueId: issue.id,
				from: null,
				to: fresh.choice,
				at: new Date().toISOString(),
				deltaType: "initial",
				causeEvidenceIds: [run.runId, ...fresh.evidenceIds],
				...(fresh.conditionalOn ? { conditionalOn: fresh.conditionalOn } : {}),
			});
			return { result: { ...base, verdict: fresh, positionChange, held: false }, secondOpinion };
		}
		if (current.to === fresh.choice) return { result: { ...base, verdict: fresh, held: false }, secondOpinion };
		// Same question, different fresh answer, no delta: the position only moves through a verified delta (I4).
		const previous = (await this.#deps.ledger.runs(persona.id, issue.id))
			.reverse()
			.find(r => r.verdict.choice === current.to);
		return { result: { ...base, verdict: previous?.verdict ?? { ...fresh, choice: current.to }, held: true } };
	}

	async #searchOnce(
		persona: Persona,
		install: Install,
		text: string,
		queryId: string,
		signal: AbortSignal,
	): Promise<EvidenceItem[]> {
		const sources = this.#deps.sourcesFor(persona, install);
		// A delta lookup is one query per source: bound it like any evidence query.
		const budget = this.#deps.evidenceBudget;
		const timeoutMs = budget?.perQueryMs ?? budget?.hardMs;
		const bounded = timeoutMs ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : signal;
		const found = await Promise.all(
			sources.map(source => source.search(text, this.#deps.resultsPerQuery, bounded).catch(() => [])),
		);
		const items: EvidenceItem[] = [];
		for (const raw of found.flat()) {
			const item = admitEvidence(raw, queryId);
			if (item && item.authoredBy === "third_party") items.push(item);
		}
		return items;
	}

	async applyDelta(
		persona: Persona,
		install: Install,
		prior: DeliberationResult,
		reply: string,
		signal: AbortSignal,
		opts: DeliberateOptions = {},
	): Promise<DeltaResult> {
		const { trace } = opts;
		const base0 = this.#deps.llmFor(persona, install);
		const llm = trace ? trace.llm(base0) : base0;
		const delta = await classifyDelta(
			reply,
			{ question: prior.issue.question, options: prior.input.options, verdict: prior.verdict },
			llm,
			signal,
		);
		// A held reply changes nothing this turn: the prior's own position change (its initial) is history,
		// so it is not carried, or the turn would report it again as a change.
		const hold = (extra: Partial<DeltaResult> = {}): DeltaResult => ({
			delta,
			held: true,
			unrelated: false,
			result: { ...prior, positionChange: undefined },
			newEvidence: [],
			...extra,
		});
		if (delta.type === "unrelated") return { ...hold(), held: false, unrelated: true };
		if (delta.type === "pressure") return hold();

		if (delta.type === "claim_correction") {
			const question = stripStance(delta.content);
			const corrected: ExtractedIssue = {
				id: issueId(question),
				question,
				domain: prior.issue.domain,
				sourceTurnId: prior.issue.sourceTurnId,
				testimonyDomain: await classifyTestimonyDomain(question, llm, signal),
				parentIssueId: prior.issue.id,
				kind: "binary",
				candidates: [],
			};
			const { result, secondOpinion } = await this.deliberate(persona, install, corrected, signal, {
				...opts,
				useCache: false,
			});
			return {
				delta,
				held: false,
				unrelated: false,
				result,
				change: result.positionChange,
				newEvidence: [],
				secondOpinion,
			};
		}

		let deltaType: DeltaType = delta.type;
		let added: EvidenceItem[] = [];
		/** Third-party items looked up for the delta: a rerun that cites one has verified it. */
		let found: EvidenceItem[] = [];
		/** The reply's own content as a premise (`?`; `I` in a testimony domain, I6). */
		let testimony: EvidenceItem | undefined;
		let challenged: string | undefined;
		let unverifiedDelta = false;
		const queryId = `delta:${createHash("sha256").update(delta.content).digest("hex").slice(0, 10)}`;

		if (delta.type === "new_fact" || delta.type === "context_testimony") {
			testimony = testimonyEvidence(delta.content, prior.issue);
			// Tool verification is tried unless it is Yuri's own state, admissible as his word (I6).
			found = prior.issue.testimonyDomain
				? []
				: await this.#searchOnce(persona, install, delta.content, queryId, signal);
			added = [testimony, ...found];
		} else if (delta.type === "argument") {
			const compiled = await compileArgument(delta.content, llm, signal);
			const checked = compiled.compilable
				? checkEvidence(compiled, await this.#deps.compute(compiled.python, signal))
				: null;
			if (checked) added = [checked];
			else {
				added = [considerationEvidence(delta.content)];
				unverifiedDelta = true;
			}
		} else if (delta.type === "evidence_invalidation") {
			challenged = delta.targetId;
			if (!challenged) return hold();
			testimony = testimonyEvidence(delta.content, prior.issue);
			found = await this.#searchOnce(persona, install, delta.content, queryId, signal);
			added = [testimony, ...found];
		}
		// Items V already read are not new: they can neither verify the delta nor cause a move.
		const seen = new Set(prior.input.evidence.items.map(item => item.id));
		added = added.filter(item => {
			if (seen.has(item.id)) return false;
			seen.add(item.id);
			return true;
		});
		found = found.filter(item => added.includes(item));

		const asked: VerdictInput = {
			...prior.input,
			evidence: {
				queries: [...prior.input.evidence.queries, { id: queryId, optionIndex: -1, text: delta.content }],
				items: [...prior.input.evidence.items, ...added],
			},
		};
		const runner = this.#runner(persona, install, "verdict", asked, trace);
		if (!runner) throw new Error(`council: no verdict model for install ${install}`);
		const rerun = await runVerdict(asked, runner, signal);

		// Verification: V settled the delta on a third-party source it found, not on the reply alone.
		const foundIds = new Set(found.map(item => item.id));
		const verifiedBy = rerun.evidenceIds.filter(id => foundIds.has(id));
		const verified = verifiedBy.length > 0;
		let input = asked;
		let invalidated: string | undefined;
		if (challenged && verified && !rerun.evidenceIds.includes(challenged)) {
			// valid_to with a tool-verified reason; V never reads the item again.
			invalidated = challenged;
			const at = new Date().toISOString();
			input = {
				...asked,
				evidence: {
					...asked.evidence,
					items: asked.evidence.items.map(item =>
						item.id === challenged ? { ...item, validTo: at, invalidatedBy: verifiedBy } : item,
					),
				},
				facts: asked.facts.map(fact => (fact.id === challenged ? { ...fact, validTo: at } : fact)),
			};
			if (asked.facts.some(fact => fact.id === challenged)) {
				await this.#deps.memory.supersede(persona.id, challenged, `invalidated: ${delta.content}`);
			}
		} else if (testimony) {
			deltaType = verified ? "new_fact" : "context_testimony";
		}
		// Unverified testimony only ever supports a conditional verdict (I4): name it as the condition.
		const conditional =
			testimony?.tag === "?" &&
			!verified &&
			(rerun.choice !== prior.verdict.choice || rerun.evidenceIds.includes(testimony.id));
		const verdict: Verdict =
			conditional && testimony && !rerun.conditionalOn?.includes(testimony.id)
				? { ...rerun, conditionalOn: [testimony.id, ...(rerun.conditionalOn ?? [])] }
				: rerun;

		const secondOpinion = this.#secondOpinion(persona, install, input, signal, trace);
		const run = await this.#deps.ledger.recordRun({
			personaId: persona.id,
			options: input.options,
			verdict,
			evidenceIds: input.evidence.items.map(item => item.id),
			template: prior.gate.template,
			regenerations: prior.gate.regenerations,
			input,
		});
		// Causes: the reply's own evidence and the lookups V cited; an uncited lookup caused nothing.
		const causal = added.filter(item => !foundIds.has(item.id) || verifiedBy.includes(item.id));
		const addedIds = [...causal.map(item => item.id), ...(invalidated ? [invalidated] : [])];
		const move = rerunMovesPosition(deltaType, prior.verdict, verdict, addedIds, { unverifiedDelta });
		const next: DeliberationResult = {
			...prior,
			input,
			runId: run.runId,
			verdict,
			held: false,
			positionChange: undefined,
		};
		if (!move.moves) {
			if (verdict.choice === prior.verdict.choice) {
				return { delta, held: false, unrelated: false, result: next, newEvidence: added, secondOpinion };
			}
			return hold({ newEvidence: added });
		}
		const current = await this.#deps.ledger.current(persona.id, prior.issue.id);
		const change = await this.#deps.ledger.record({
			personaId: persona.id,
			issueId: prior.issue.id,
			from: current ? current.to : null,
			to: verdict.choice,
			at: new Date().toISOString(),
			deltaType,
			causeEvidenceIds: move.causeIds,
			...(verdict.conditionalOn ? { conditionalOn: verdict.conditionalOn } : {}),
		});
		return {
			delta,
			held: false,
			unrelated: false,
			result: { ...next, positionChange: change },
			change,
			newEvidence: added,
			secondOpinion,
		};
	}
}
