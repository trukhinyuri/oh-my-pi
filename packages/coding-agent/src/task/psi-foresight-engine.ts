import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { TaskItem } from "@oh-my-pi/pi-tui/tools/task";
import type { ObservedFactCertificate } from "./epistemic-kernel";
import {
	inferPsiModelV1,
	inferPsiTopConfigurationsV1,
	inferPsiTornadoV1,
	isPsiParamGrounded,
	type PsiActionEuV1,
	type PsiAssignmentV1,
	type PsiDecisionActionV1,
	type PsiExactResultV1,
	type PsiModelV1,
	type PsiNodeV1,
	type PsiParamV1,
	type PsiSoftEvidenceV1,
	type PsiTornadoEntryV1,
} from "./psi-exact-inference";
import { splitIntoAtomicClauses } from "./recursive-prompt-compiler";

export * from "./psi-exact-inference";

/**
 * Ψ scenario foresight.
 *
 * A scenario is a binary causal model (model JSON v1, see `psi-exact-inference.ts`): either supplied
 * by the caller (`options.model`) or built from the query text with one node per user clause,
 * chained as a sequential AND (`c_k = S_k ∧ c_{k-1}`, the plan succeeds only if every step does).
 * Clause probabilities are taken only from sourced inputs: calibration samples, a verified fact whose
 * `claimId` equals the node id and which carries its own value, or an inline annotation that names a
 * `source=` and `tag=O|C|D`. Every other parameter is unknown, and a query that depends on an unknown
 * parameter reports `insufficient_evidence` with no numbers.
 *
 * All probabilities come from exact enumeration; makespan comes from Monte Carlo over sourced
 * durations only. Nothing is extremized, certified, or filled in with defaults.
 */

export type PsiQueryMode = "predictive" | "intervention" | "counterfactual" | "decision";

export type PsiReportStatus = "ok" | "insufficient_evidence" | "error";

/** Exact point value (interval parameters at midpoints) and credal range over interval vertices. */
export interface PsiCredalRange {
	point: number;
	lo: number;
	hi: number;
}

export interface PsiInterventionSpec {
	nodeId: string;
	/** do(X = doValue); binary nodes only. */
	doValue: 0 | 1;
}

export interface PsiEvidenceUpdateSpec {
	nodeId: string;
	/**
	 * `hard_observation`: condition on X = observedState (Bayes); `jeffrey_soft_evidence`: Jeffrey update
	 * to P(X=1) = targetMarginal; `retract`: drop earlier evidence on the node. A new update on a node
	 * replaces the previous one.
	 */
	updateKind: "hard_observation" | "jeffrey_soft_evidence" | "retract";
	observedState?: 0 | 1;
	targetMarginal?: number | readonly [number, number];
	/** Source and tag (O|C|D) of a soft target; without them the target is ungrounded. */
	source?: string;
	tag?: string;
}

export interface PsiCandidateActionSpec {
	name: string;
	interventions: readonly PsiInterventionSpec[];
	/** Utility when the outcome node is 1 / 0; ungrounded without source and tag. */
	utilityIfSuccess: PsiParamV1;
	utilityIfFailure: PsiParamV1;
}

/** Log-normal step duration: median `d50Seconds`, log-sd `sigma`; counted only with source and tag. */
export interface PsiDurationSpec {
	d50Seconds: number;
	sigma: number;
	source?: string;
	tag?: string;
}

/** A verified observation that grounds the clause node whose id equals `claimId`. */
export interface PsiGroundedFact extends ObservedFactCertificate {
	value?: number;
	bounds?: readonly [number, number];
}

export interface PsiSimulationOptions {
	/** Full model; when given, the query text does not define structure or parameters. */
	model?: PsiModelV1;
	interventions?: readonly PsiInterventionSpec[];
	evidence?: readonly PsiEvidenceUpdateSpec[];
	/** Factual observations; together with `interventions` they make a counterfactual query. */
	factualEvidence?: Readonly<Record<string, 0 | 1>>;
	/** Candidate actions; each is evaluated by do() on the model. Without them no action is ranked. */
	candidateActions?: readonly PsiCandidateActionSpec[];
	/** Outcome samples in [0, 1] per text-clause node id (`c1`, `c2`, …). */
	calibrationSamplesByNode?: Readonly<Record<string, readonly number[]>>;
	groundedFacts?: readonly PsiGroundedFact[];
	durations?: Readonly<Record<string, PsiDurationSpec>>;
	/** Monte Carlo rollouts for the makespan (default 20000). */
	rolloutCount?: number;
	seed?: number;
	/** Number of most probable joint configurations to list (default 3). */
	topChainCount?: number;
}

export type PsiQueryInput =
	| string
	| ({
			query?: string;
			prompt?: string;
			queryText?: string;
			text?: string;
			task?: string;
	  } & PsiSimulationOptions);

/** Everything a report was computed from; updates recompute from it. */
export interface PsiScenarioInputs {
	structure: "user_model" | "text_clause_chain";
	nodes: PsiNodeV1[];
	outcomeNodeId: string;
	evidence: PsiAssignmentV1[];
	soft: PsiSoftEvidenceV1[];
	interventions: PsiAssignmentV1[];
	factual: PsiAssignmentV1[];
	actions: PsiDecisionActionV1[];
	durations: Record<string, PsiDurationSpec>;
	rolloutCount: number;
	seed: number;
	topChainCount: number;
	/** Input problem that prevents inference (reported as status "error"). */
	buildError?: string;
}

/** A joint configuration of the outcome's relevant nodes with its exact posterior probability. */
export interface PsiEventChain {
	rank: number;
	assignment: Readonly<Record<string, 0 | 1>>;
	labels: readonly string[];
	probability: PsiCredalRange;
}

export type PsiCriticalPathReport =
	| { status: "unknown"; reason: string; missingNodeIds: readonly string[] }
	| {
			status: "ok";
			method: "monte_carlo_antithetic";
			rolloutCount: number;
			seed: number;
			makespanD50: number;
			makespanP90: number;
			makespanVaR95: number;
			makespanCVaR95: number;
			criticalityIndexByNode: Readonly<Record<string, number>>;
			criticalNodeIds: readonly string[];
	  };

export interface PsiGroundingProbe {
	probeId: string;
	/** Parameter path (`nodes.c1.p`, `soft.0.p`, …) or `durations.<nodeId>`. */
	target: string;
	nodeId?: string;
	claimText: string;
	recommendedAgent: "scout" | "researcher";
	recommendedTools: readonly string[];
}

export interface PsiForesightReport {
	scenarioId: string;
	queryText: string;
	queryMode: PsiQueryMode;
	status: PsiReportStatus;
	error?: string;
	/** Parameters the query depends on that lack a source (status "insufficient_evidence"). */
	ungrounded: readonly string[];
	scenario: PsiScenarioInputs;
	/** Model whose query produced `status`. */
	model: PsiModelV1;
	/** P(outcome = 1) (counterfactual probability in counterfactual mode); only when status is "ok". */
	outcome?: PsiCredalRange;
	inputsUsed: readonly string[];
	/** Exact marginals of nodes whose own query is fully grounded; empty unless status is "ok". */
	nodeMarginals: Readonly<Record<string, PsiCredalRange>>;
	topEventChains: readonly PsiEventChain[];
	/** One-way swings over interval parameters (exact). */
	sensitivity: readonly PsiTornadoEntryV1[];
	/** Only when candidate actions were supplied and status is "ok". */
	decision?: { actions: readonly PsiActionEuV1[]; best: string | null };
	criticalPath: PsiCriticalPathReport;
	groundingProbes: readonly PsiGroundingProbe[];
	/** Detail computations that were skipped, with the reason. */
	notes: readonly string[];
	totalElapsedMs: number;
}

function normalizePsiQueryInput(input: unknown): string {
	if (typeof input === "string") return input;
	if (input && typeof input === "object") {
		const rec = input as Record<string, unknown>;
		for (const key of ["queryText", "query", "prompt", "text", "task"]) {
			if (typeof rec[key] === "string") return rec[key] as string;
		}
		return "";
	}
	return String(input ?? "");
}

function round4(value: number): number {
	return Math.round(value * 10000) / 10000;
}

function round6(value: number): number {
	return Math.round(value * 1000000) / 1000000;
}

function clampProb(p: number, eps = 1e-6): number {
	if (!Number.isFinite(p)) return 0.5;
	return Math.min(1 - eps, Math.max(eps, p));
}

/**
 * Two-sided Maurer & Pontil (2009, Theorem 4) empirical Bernstein interval for the mean of samples
 * in [0, 1]: radius `sqrt(2·V_n·ln(4/δ)/n) + 7·ln(4/δ)/(3(n−1))` (each side at δ/2, so coverage ≥ 1−δ).
 * Rejects fewer than two samples and samples outside [0, 1].
 */
export function computeEmpiricalBernsteinInterval(
	samples: readonly number[],
	delta = 0.05,
): { low: number; point: number; high: number; radius: number; sampleCount: number } {
	const n = samples.length;
	if (n < 2) throw new Error("empirical Bernstein interval needs at least two samples");
	if (!(delta > 0 && delta < 1)) throw new Error("delta must lie in (0, 1)");
	for (const v of samples) {
		if (!(Number.isFinite(v) && v >= 0 && v <= 1)) throw new Error(`sample ${v} is outside [0, 1]`);
	}
	const mean = samples.reduce((a, b) => a + b, 0) / n;
	const variance = samples.reduce((a, z) => a + (z - mean) ** 2, 0) / (n - 1);
	const logTerm = Math.log(4 / delta);
	const radius = Math.sqrt((2 * variance * logTerm) / n) + (7 * logTerm) / (3 * (n - 1));
	return { low: Math.max(0, mean - radius), point: mean, high: Math.min(1, mean + radius), radius, sampleCount: n };
}

interface ClauseAnnotations {
	probability?: { value: number } | { lo: number; hi: number };
	d50Seconds?: number;
	sigma?: number;
	source?: string;
	tag?: string;
}

function parseClauseAnnotations(clauseText: string): ClauseAnnotations {
	const out: ClauseAnnotations = {};
	const toProb = (raw: string, pct: string) => {
		const x = Number(raw);
		return pct === "%" || x > 1 ? x / 100 : x;
	};
	const interval = /\[\s*(\d+(?:\.\d+)?)(%?)\s*,\s*(\d+(?:\.\d+)?)(%?)\s*\]/.exec(clauseText);
	if (interval) {
		const lo = toProb(interval[1]!, interval[2]!);
		const hi = toProb(interval[3]!, interval[4]!);
		if (lo >= 0 && hi <= 1 && lo <= hi) out.probability = { lo, hi };
	}
	if (!out.probability) {
		const prob = /\b(?:p|prob|prior)\s*[:=]\s*(\d+(?:\.\d+)?)(%?)/i.exec(clauseText);
		if (prob) {
			const p = toProb(prob[1]!, prob[2]!);
			if (p >= 0 && p <= 1) out.probability = { value: p };
		}
	}
	const d50 = /\b(?:d50|d_50|duration)\s*[:=]\s*(\d+(?:\.\d+)?)\s*(ms|s|sec|m|min|h|hr)?\b/i.exec(clauseText);
	if (d50) {
		const unit = (d50[2] ?? "s").toLowerCase();
		const mult =
			unit === "ms" ? 0.001 : unit === "m" || unit === "min" ? 60 : unit === "h" || unit === "hr" ? 3600 : 1;
		const seconds = Number(d50[1]) * mult;
		if (seconds > 0) out.d50Seconds = seconds;
	}
	const sigma = /\bsigma\s*[:=]\s*(\d+(?:\.\d+)?)\b/i.exec(clauseText);
	if (sigma) out.sigma = Number(sigma[1]);
	const source = /\bsource\s*[:=]\s*(\S+)/i.exec(clauseText);
	if (source) out.source = source[1];
	const tag = /\btag\s*[:=]\s*([OCD])\b/i.exec(clauseText);
	if (tag) out.tag = tag[1]!.toUpperCase();
	return out;
}

/** The clause text without its numeric/source annotations, for display; falls back to the raw clause. */
function stripClauseAnnotations(clauseText: string): string {
	const stripped = clauseText
		.replace(/\[\s*\d+(?:\.\d+)?%?\s*,\s*\d+(?:\.\d+)?%?\s*\]/g, " ")
		.replace(/\b(?:p|prob|prior|d50|d_50|duration|sigma|source|tag)\s*[:=]\s*\S+/gi, " ")
		.replace(/\s+/g, " ")
		.trim();
	return stripped || clauseText.trim();
}

function extractScenarioAtomicClauses(queryText: string): string[] {
	const expanded: string[] = [];
	for (const clause of splitIntoAtomicClauses(queryText)) {
		const arrowParts = clause
			.split(/\s*(?:-->|->|=>|⇒|──►)\s*/u)
			.map(s => s.trim())
			.filter(s => s.length >= 2);
		expanded.push(...(arrowParts.length > 1 ? arrowParts : [clause.trim()]));
	}
	return [...new Set(expanded.filter(c => c.length > 0))];
}

function factParam(fact: PsiGroundedFact): PsiParamV1 | undefined {
	const source = `${fact.sourceUri.trim()}${fact.locator?.trim() ? `#${fact.locator.trim()}` : ""}`;
	if (fact.value !== undefined && Number.isFinite(fact.value) && fact.value >= 0 && fact.value <= 1) {
		return { value: fact.value, source, tag: "O" };
	}
	const b = fact.bounds;
	if (b && Number.isFinite(b[0]) && Number.isFinite(b[1]) && b[0] >= 0 && b[1] <= 1 && b[0] <= b[1]) {
		return { lo: b[0], hi: b[1], source, tag: "O" };
	}
	return undefined;
}

/**
 * Text-only scenario: one node per user clause (`c1`, `c2`, …) chained as a sequential AND; the
 * outcome is the last clause. Parameters without a sourced input stay unknown (`[0, 1]`, no source).
 */
export function buildPsiTextScenarioModel(
	queryText: string,
	options?: Pick<PsiSimulationOptions, "calibrationSamplesByNode" | "groundedFacts" | "durations">,
): { nodes: PsiNodeV1[]; outcomeNodeId: string; durations: Record<string, PsiDurationSpec> } {
	const clauses = extractScenarioAtomicClauses(queryText);
	if (clauses.length === 0) throw new Error("query has no clauses to model");
	const nodes: PsiNodeV1[] = [];
	const durations: Record<string, PsiDurationSpec> = {};
	clauses.forEach((clause, k) => {
		const id = `c${k + 1}`;
		const ann = parseClauseAnnotations(clause);
		let p: PsiParamV1 = { lo: 0, hi: 1 };
		const samples = options?.calibrationSamplesByNode?.[id];
		const fact = options?.groundedFacts?.find(
			f =>
				f.kind === "observed_fact" &&
				f.claimId.trim().length > 0 &&
				f.claimId === id &&
				f.sourceUri.trim().length > 0 &&
				f.verbatimExcerpt.trim().length > 0 &&
				factParam(f) !== undefined,
		);
		if (samples) {
			const eb = computeEmpiricalBernsteinInterval(samples);
			p = {
				lo: eb.low,
				hi: eb.high,
				source: `calibrationSamplesByNode.${id} (n=${eb.sampleCount}, empirical Bernstein, delta=0.05)`,
				tag: "D",
			};
		} else if (fact) {
			p = factParam(fact)!;
		} else if (ann.probability) {
			p = {
				...ann.probability,
				...(ann.source ? { source: ann.source } : {}),
				...(ann.tag ? { tag: ann.tag } : {}),
			};
		}
		const label = stripClauseAnnotations(clause).slice(0, 72);
		nodes.push(k === 0 ? { id, label, kind: "root", p } : { id, label, kind: "and", p, parents: [`c${k}`] });
		if (ann.d50Seconds !== undefined && ann.sigma !== undefined) {
			durations[id] = {
				d50Seconds: ann.d50Seconds,
				sigma: ann.sigma,
				...(ann.source ? { source: ann.source } : {}),
				...(ann.tag ? { tag: ann.tag } : {}),
			};
		}
	});
	return { nodes, outcomeNodeId: `c${clauses.length}`, durations: { ...durations, ...options?.durations } };
}

function applyEvidenceUpdates(
	scenario: PsiScenarioInputs,
	updates: readonly PsiEvidenceUpdateSpec[],
): Pick<PsiScenarioInputs, "evidence" | "soft"> {
	let evidence = [...scenario.evidence];
	let soft = [...scenario.soft];
	for (const u of updates) {
		evidence = evidence.filter(e => e.node !== u.nodeId);
		soft = soft.filter(s => s.node !== u.nodeId);
		if (u.updateKind === "hard_observation") {
			if (u.observedState !== 0 && u.observedState !== 1)
				throw new Error(`observation on ${u.nodeId} must be 0 or 1`);
			evidence.push({ node: u.nodeId, value: u.observedState });
		} else if (u.updateKind === "jeffrey_soft_evidence") {
			const t = u.targetMarginal;
			if (t === undefined) throw new Error(`soft evidence on ${u.nodeId} needs targetMarginal`);
			const p: PsiParamV1 = typeof t === "number" ? { value: t } : { lo: t[0], hi: t[1] };
			soft.push({
				node: u.nodeId,
				p: { ...p, ...(u.source ? { source: u.source } : {}), ...(u.tag ? { tag: u.tag } : {}) },
			});
		}
	}
	return { evidence, soft };
}

function toAssignments(interventions: readonly PsiInterventionSpec[]): PsiAssignmentV1[] {
	return interventions.map(iv => {
		if (iv.doValue !== 0 && iv.doValue !== 1) throw new Error(`do(${iv.nodeId}) needs value 0 or 1`);
		return { node: iv.nodeId, value: iv.doValue };
	});
}

function buildScenarioInputs(queryText: string, options: PsiSimulationOptions | undefined): PsiScenarioInputs {
	const base: PsiScenarioInputs = {
		structure: options?.model ? "user_model" : "text_clause_chain",
		nodes: [],
		outcomeNodeId: "",
		evidence: [],
		soft: [],
		interventions: [],
		factual: [],
		actions: [],
		durations: { ...options?.durations },
		rolloutCount: Math.max(2, Math.floor(options?.rolloutCount ?? 20000)),
		seed: options?.seed ?? 42,
		topChainCount: Math.max(0, Math.floor(options?.topChainCount ?? 3)),
	};
	try {
		if (options?.model) {
			const m = options.model;
			base.nodes = [...m.nodes];
			base.evidence = [...(m.evidence ?? [])];
			base.soft = [...(m.soft ?? [])];
			base.interventions = [...(m.interventions ?? [])];
			const q = m.query;
			if (q.type === "marginal") base.outcomeNodeId = q.node;
			else if (q.type === "decision") {
				base.outcomeNodeId = q.outcome;
				base.actions = [...q.actions];
			} else {
				base.outcomeNodeId = q.node;
				base.interventions = [...base.interventions, ...q.do];
				base.factual = [...q.factual];
			}
		} else {
			const built = buildPsiTextScenarioModel(queryText, options);
			base.nodes = built.nodes;
			base.outcomeNodeId = built.outcomeNodeId;
			base.durations = built.durations;
		}
		// UI-composed updates (what-if, observations) replace an earlier assignment of the same node; the
		// model JSON itself must still name each node once (contract "duplicate node").
		base.interventions = mergeAssignments(base.interventions, toAssignments(options?.interventions ?? []));
		base.factual = mergeAssignments(
			base.factual,
			Object.entries(options?.factualEvidence ?? {}).map(([node, value]) => ({ node, value })),
		);
		base.actions = [
			...base.actions,
			...(options?.candidateActions ?? []).map(a => ({
				name: a.name,
				do: toAssignments(a.interventions),
				utility: { "1": a.utilityIfSuccess, "0": a.utilityIfFailure },
			})),
		];
		Object.assign(base, applyEvidenceUpdates(base, options?.evidence ?? []));
	} catch (err) {
		base.buildError = err instanceof Error ? err.message : String(err);
	}
	return base;
}

/** Later assignments of a node replace earlier ones; order of first appearance is kept. */
function mergeAssignments<T extends { node: string }>(earlier: readonly T[], later: readonly T[]): T[] {
	const out = new Map<string, T>();
	for (const a of earlier) out.set(a.node, a);
	for (const a of later) out.set(a.node, a);
	return [...out.values()];
}

function rangeOf(result: PsiExactResultV1): PsiCredalRange | undefined {
	return result.status === "ok" && result.point !== undefined
		? { point: result.point, lo: result.lo!, hi: result.hi! }
		: undefined;
}

function nodeParents(node: PsiNodeV1): string[] {
	return node.kind === "noisy_or" ? Object.keys(node.parents) : node.kind === "root" ? [] : node.parents;
}

/** Seeded 32-bit PRNG (mulberry32) returning uniforms in [0, 1). */
function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/**
 * Makespan of the node DAG from sourced log-normal durations: plain Monte Carlo with independent
 * per-node standard normals (Box–Muller from a seeded PRNG) and antithetic pairs (z, −z).
 */
function computeCriticalPath(scenario: PsiScenarioInputs): PsiCriticalPathReport {
	const ids = scenario.nodes.map(n => n.id);
	const missingNodeIds = missingDurationNodeIds(scenario);
	if (missingNodeIds.length > 0) {
		return { status: "unknown", reason: "no sourced duration (d50, sigma, source, tag O|C|D)", missingNodeIds };
	}
	const index = new Map(ids.map((id, i) => [id, i]));
	const parents = scenario.nodes.map(n => nodeParents(n).map(p => index.get(p)!));
	const children = ids.map((): number[] => []);
	parents.forEach((ps, v) => {
		for (const u of ps) children[u]!.push(v);
	});
	const indeg = parents.map(ps => ps.length);
	const order = ids.map((_, i) => i).filter(i => indeg[i] === 0);
	for (let q = 0; q < order.length; q++) {
		for (const v of children[order[q]!]!) {
			indeg[v]! -= 1;
			if (indeg[v] === 0) order.push(v);
		}
	}
	if (order.length !== ids.length) return { status: "unknown", reason: "graph has a cycle", missingNodeIds: [] };

	const n = ids.length;
	const rollouts = scenario.rolloutCount;
	const rand = mulberry32(scenario.seed);
	const d50 = ids.map(id => scenario.durations[id]!.d50Seconds);
	const sigma = ids.map(id => scenario.durations[id]!.sigma);
	const z = new Float64Array(n);
	const dur = new Float64Array(n);
	const es = new Float64Array(n);
	const ef = new Float64Array(n);
	const lf = new Float64Array(n);
	const critical = new Float64Array(n);
	const makespans = new Float64Array(rollouts);
	for (let r = 0; r < rollouts; r++) {
		if (r % 2 === 0) {
			for (let i = 0; i < n; i++) {
				const u1 = 1 - rand();
				const u2 = rand();
				z[i] = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
			}
		}
		const sign = r % 2 === 0 ? 1 : -1;
		let makespan = 0;
		for (const v of order) {
			dur[v] = d50[v]! * Math.exp(sigma[v]! * sign * z[v]!);
			let start = 0;
			for (const u of parents[v]!) start = Math.max(start, ef[u]!);
			es[v] = start;
			ef[v] = start + dur[v]!;
			makespan = Math.max(makespan, ef[v]!);
		}
		for (let k = n - 1; k >= 0; k--) {
			const v = order[k]!;
			let finish = makespan;
			for (const c of children[v]!) finish = Math.min(finish, lf[c]! - dur[c]!);
			lf[v] = finish;
			if (lf[v]! - ef[v]! <= 1e-9 * makespan) critical[v]! += 1;
		}
		makespans[r] = makespan;
	}
	makespans.sort();
	const quantile = (q: number) => makespans[Math.min(rollouts - 1, Math.max(0, Math.ceil(q * rollouts) - 1))]!;
	const var95Index = Math.min(rollouts - 1, Math.max(0, Math.ceil(0.95 * rollouts) - 1));
	let tail = 0;
	for (let r = var95Index; r < rollouts; r++) tail += makespans[r]!;
	const criticalityIndexByNode: Record<string, number> = {};
	ids.forEach((id, i) => {
		criticalityIndexByNode[id] = critical[i]! / rollouts;
	});
	return {
		status: "ok",
		method: "monte_carlo_antithetic",
		rolloutCount: rollouts,
		seed: scenario.seed,
		makespanD50: quantile(0.5),
		makespanP90: quantile(0.9),
		makespanVaR95: makespans[var95Index]!,
		makespanCVaR95: tail / (rollouts - var95Index),
		criticalityIndexByNode,
		criticalNodeIds: ids.filter(id => criticalityIndexByNode[id]! >= 0.5),
	};
}

const EXTERNAL_PREMISE_PATTERN = /(?:vendor|market|competitor|external|paper|rfc|cve|cloud|latency|sla|api|customer)/i;

function buildGroundingProbes(
	scenario: PsiScenarioInputs,
	ungrounded: readonly string[],
	missingDurations: readonly string[],
): PsiGroundingProbe[] {
	const labelOf = new Map(scenario.nodes.map(n => [n.id, n.label ?? n.id]));
	const probe = (target: string, nodeId: string | undefined, claimText: string): PsiGroundingProbe => {
		const external = EXTERNAL_PREMISE_PATTERN.test(`${nodeId ? labelOf.get(nodeId) : ""} ${claimText}`);
		return {
			probeId: `ground_${target}`,
			target,
			...(nodeId ? { nodeId } : {}),
			claimText,
			recommendedAgent: external ? "researcher" : "scout",
			recommendedTools: external ? ["web_search", "read"] : ["grep", "glob", "read"],
		};
	};
	return [
		...ungrounded.map(target => {
			const nodeId = /^nodes\.([^.]+)\./.exec(target)?.[1];
			const label = nodeId ? ` ("${labelOf.get(nodeId)}")` : "";
			return probe(
				target,
				nodeId,
				`Find a sourced value for ${target}${label}: a measured rate, dataset or document, with its source and tag O|C|D.`,
			);
		}),
		...missingDurations.map(nodeId =>
			probe(
				`durations.${nodeId}`,
				nodeId,
				`Find a sourced median duration and log-sd for "${labelOf.get(nodeId)}".`,
			),
		),
	];
}

function evaluateScenario(queryText: string, scenario: PsiScenarioInputs, startedAtMs: number): PsiForesightReport {
	const queryMode: PsiQueryMode =
		scenario.factual.length > 0
			? "counterfactual"
			: scenario.actions.length > 0
				? "decision"
				: scenario.interventions.length > 0
					? "intervention"
					: "predictive";
	const marginalModel = (node: string): PsiModelV1 => ({
		version: 1,
		nodes: scenario.nodes,
		evidence: scenario.evidence,
		soft: scenario.soft,
		interventions: scenario.interventions,
		query: { type: "marginal", node },
	});
	const outcomeId = scenario.outcomeNodeId;
	const model: PsiModelV1 =
		queryMode === "counterfactual"
			? {
					version: 1,
					nodes: scenario.nodes,
					evidence: scenario.evidence,
					soft: scenario.soft,
					query: {
						type: "counterfactual",
						node: outcomeId,
						do: scenario.interventions,
						factual: scenario.factual,
					},
				}
			: queryMode === "decision"
				? {
						...marginalModel(outcomeId),
						query: { type: "decision", outcome: outcomeId, actions: scenario.actions },
					}
				: marginalModel(outcomeId);
	const scenarioId = `psi_${crypto
		.createHash("sha256")
		.update(`${queryText}\n${JSON.stringify(scenario)}`)
		.digest("hex")
		.slice(0, 10)}`;
	const durationCheck = missingDurationNodeIds(scenario);

	const main: PsiExactResultV1 = scenario.buildError
		? { status: "error", error: scenario.buildError }
		: inferPsiModelV1(model);
	const ungrounded = main.status === "insufficient_evidence" ? main.ungrounded : [];
	const report: PsiForesightReport = {
		scenarioId,
		queryText,
		queryMode,
		status: main.status,
		...(main.status === "error" ? { error: main.field ? `${main.error} (${main.field})` : main.error } : {}),
		ungrounded,
		scenario,
		model,
		inputsUsed: main.status === "ok" ? main.inputs_used : [],
		nodeMarginals: {},
		topEventChains: [],
		sensitivity: [],
		criticalPath: {
			status: "unknown",
			reason: `not computed: scenario status is ${main.status}`,
			missingNodeIds: durationCheck,
		},
		groundingProbes: buildGroundingProbes(scenario, ungrounded, durationCheck),
		notes: [],
		totalElapsedMs: 0,
	};
	if (main.status === "ok") {
		const notes: string[] = [];
		const outcomeResult = queryMode === "decision" ? inferPsiModelV1(marginalModel(outcomeId)) : main;
		report.outcome = rangeOf(outcomeResult);
		if (queryMode === "decision") {
			report.decision = { actions: main.actions ?? [], best: main.best ?? null };
		}
		if (queryMode !== "counterfactual") {
			const marginals: Record<string, PsiCredalRange> = {};
			for (const node of scenario.nodes) {
				const range = rangeOf(inferPsiModelV1(marginalModel(node.id)));
				if (range) marginals[node.id] = range;
			}
			report.nodeMarginals = marginals;
			if (scenario.topChainCount > 0) {
				const configs = inferPsiTopConfigurationsV1(marginalModel(outcomeId), scenario.topChainCount);
				if (configs.status === "ok") {
					const labelOf = new Map(scenario.nodes.map(n => [n.id, n.label ?? n.id]));
					report.topEventChains = configs.items.map((c, k) => ({
						rank: k + 1,
						assignment: c.assignment,
						labels: Object.entries(c.assignment).map(([id, v]) => `${v === 1 ? "✓" : "✗"} ${labelOf.get(id)}`),
						probability: { point: c.point, lo: c.lo, hi: c.hi },
					}));
				} else {
					notes.push(`event chains skipped: ${configs.status === "error" ? configs.error : configs.status}`);
				}
			}
		}
		if (queryMode !== "decision") {
			const tornado = inferPsiTornadoV1(model);
			if (tornado.status === "ok") report.sensitivity = tornado.items;
			else notes.push(`sensitivity skipped: ${tornado.status === "error" ? tornado.error : tornado.status}`);
		}
		report.criticalPath = computeCriticalPath(scenario);
		report.notes = notes;
	}
	report.totalElapsedMs = round4(performance.now() - startedAtMs);
	return report;
}

/** Nodes without a usable sourced duration (median > 0, sigma ≥ 0, source and tag O|C|D). */
function missingDurationNodeIds(scenario: PsiScenarioInputs): string[] {
	return scenario.nodes
		.map(n => n.id)
		.filter(id => {
			const d = scenario.durations[id];
			return !d || !(d.d50Seconds > 0) || !(d.sigma >= 0) || !isPsiParamGrounded({ source: d.source, tag: d.tag });
		});
}

/**
 * Run a Ψ scenario: build the model (explicit `options.model`, else one node per clause of the
 * query text), then answer the outcome query exactly (see module doc).
 */
export function runPsiForesightSimulationSync(
	queryInput: PsiQueryInput,
	optionsInput?: PsiSimulationOptions,
): PsiForesightReport {
	const startedAtMs = performance.now();
	const queryText = normalizePsiQueryInput(queryInput);
	const options: PsiSimulationOptions | undefined =
		queryInput && typeof queryInput === "object" ? { ...queryInput, ...optionsInput } : optionsInput;
	return evaluateScenario(queryText, buildScenarioInputs(queryText, options), startedAtMs);
}

export async function runPsiForesightSimulation(
	queryInput: PsiQueryInput,
	optionsInput?: PsiSimulationOptions,
): Promise<PsiForesightReport> {
	return runPsiForesightSimulationSync(queryInput, optionsInput);
}

/**
 * Recompute a report with additional evidence (Bayes / Jeffrey) and, when given, a replacement set
 * of interventions. `updatePsiScenarioBeliefsSync(report, [])` reproduces `report`.
 */
export function updatePsiScenarioBeliefsSync(
	report: PsiForesightReport,
	updates: readonly PsiEvidenceUpdateSpec[],
	interventions?: readonly PsiInterventionSpec[],
): PsiForesightReport {
	const startedAtMs = performance.now();
	const scenario: PsiScenarioInputs = { ...report.scenario };
	try {
		Object.assign(scenario, applyEvidenceUpdates(scenario, updates));
		if (interventions) scenario.interventions = toAssignments(interventions);
	} catch (err) {
		scenario.buildError = err instanceof Error ? err.message : String(err);
	}
	return evaluateScenario(report.queryText, scenario, startedAtMs);
}

export async function updatePsiScenarioBeliefs(
	report: PsiForesightReport,
	updates: readonly PsiEvidenceUpdateSpec[],
	interventions?: readonly PsiInterventionSpec[],
): Promise<PsiForesightReport> {
	return updatePsiScenarioBeliefsSync(report, updates, interventions);
}

function pct(x: number): string {
	return `${(x * 100).toFixed(1)}%`;
}

/** One-line outcome statement shared by the terminal, overlay, plan and session context. */
export function describePsiOutcome(report: PsiForesightReport): string {
	const target =
		report.queryMode === "counterfactual"
			? `P(${report.scenario.outcomeNodeId}=1 | counterfactual)`
			: `P(${report.scenario.outcomeNodeId}=1)`;
	if (report.status === "error") return `${target}: not computed — error: ${report.error}`;
	if (report.status === "insufficient_evidence" || !report.outcome) {
		return `${target}: UNKNOWN — insufficient evidence (${report.ungrounded.length} ungrounded parameter(s))`;
	}
	const { point, lo, hi } = report.outcome;
	const range =
		lo === hi ? "" : ` · credal range [${pct(lo)}, ${pct(hi)}] (over interval inputs; not a confidence interval)`;
	return `${target} = ${pct(point)}${range} · exact enumeration over ${report.inputsUsed.length} sourced input(s)`;
}

function describeCriticalPath(cp: PsiCriticalPathReport): string[] {
	if (cp.status === "unknown") {
		return [
			`Makespan: unknown — ${cp.reason}${cp.missingNodeIds.length > 0 ? ` (${cp.missingNodeIds.join(", ")})` : ""}`,
		];
	}
	return [
		`Makespan (MC antithetic, ${cp.rolloutCount} rollouts, seed ${cp.seed}): d50 ${cp.makespanD50.toFixed(1)}s · P90 ${cp.makespanP90.toFixed(1)}s · VaR95 ${cp.makespanVaR95.toFixed(1)}s · CVaR95 ${cp.makespanCVaR95.toFixed(1)}s`,
		`Critical nodes (criticality ≥ 0.5): ${cp.criticalNodeIds.map(id => `${id}(${cp.criticalityIndexByNode[id]!.toFixed(2)})`).join(" → ") || "none"}`,
	];
}

/** Plan document and grounding tasks for `/psi commit` (`local://PSI_SCENARIO.md`). */
export function compilePsiScenarioPlan(report: PsiForesightReport): { tasks: TaskItem[]; markdownPlan: string } {
	const tasks: TaskItem[] = report.groundingProbes.map((probe, k) => ({
		name: `PsiGround_${k + 1}_${probe.recommendedAgent}`,
		agent: probe.recommendedAgent,
		task: `${probe.claimText} Use ${probe.recommendedTools.join(", ")}. Return the source URI, locator and verbatim excerpt.`,
	}));
	const lines: string[] = [
		`# Ψ Scenario Plan (${report.scenarioId})`,
		"",
		`- **Query**: ${report.queryText}`,
		`- **Mode**: \`${report.queryMode}\` · **Status**: \`${report.status}\``,
		`- **Structure**: ${report.scenario.structure === "user_model" ? "user-supplied model" : "user clauses as a sequential AND chain (assumed)"}`,
		`- **Outcome**: ${describePsiOutcome(report)}`,
		...describeCriticalPath(report.criticalPath).map(l => `- ${l}`),
	];
	if (report.decision) {
		lines.push(
			"",
			"## Candidate actions (expected utility, exact)",
			...report.decision.actions.map(
				a => `- **${a.name}**: EU ${a.eu_point.toFixed(3)} [${a.eu_lo.toFixed(3)}, ${a.eu_hi.toFixed(3)}]`,
			),
			report.decision.best
				? `- **Recommended**: ${report.decision.best} (its EU range lies above every other action's)`
				: "- **Recommended**: none — the EU ranges of the best actions overlap",
		);
	} else {
		lines.push("- **Recommended action**: none — no candidate actions with sourced utilities were supplied");
	}
	if (report.ungrounded.length > 0) {
		lines.push("", "## Ungrounded parameters", ...report.ungrounded.map(p => `- \`${p}\``));
	}
	if (tasks.length > 0) {
		lines.push("", "## Grounding tasks", ...tasks.map(t => `- \`${t.name}\` (${t.agent}): ${t.task}`));
	}
	return { tasks, markdownPlan: lines.join("\n") };
}

/** Terminal / TUI summary of a report. Prints numbers only when the status is "ok". */
export function renderPsiForesightReportTerminal(report: PsiForesightReport): string {
	const lines: string[] = [
		`╭─ Ψ PSI FORESIGHT ENGINE · Mode: ${report.queryMode.toUpperCase()} · Status: ${report.status.toUpperCase()} ─╮`,
		`│ Query: ${report.queryText}`,
		`│ Structure: ${report.scenario.structure === "user_model" ? "user-supplied model" : "user clauses as a sequential AND chain (assumed)"} · ${report.scenario.nodes.length} node(s)`,
		`│ ${describePsiOutcome(report)}`,
	];
	if (report.ungrounded.length > 0) {
		lines.push(`│ Ungrounded: ${report.ungrounded.join(", ")}`);
	}
	if (report.decision) {
		lines.push(`├─ CANDIDATE ACTIONS (expected utility, exact) ─────────────────────────────────────┤`);
		for (const a of report.decision.actions) {
			lines.push(`│ • ${a.name}: EU ${a.eu_point.toFixed(3)} [${a.eu_lo.toFixed(3)}, ${a.eu_hi.toFixed(3)}]`);
		}
		lines.push(`│ Best: ${report.decision.best ?? "none (EU ranges overlap)"}`);
	}
	if (report.topEventChains.length > 0) {
		lines.push(`├─ MOST PROBABLE JOINT CONFIGURATIONS (exact enumeration) ──────────────────────────┤`);
		for (const chain of report.topEventChains) {
			const r = chain.probability;
			lines.push(
				`│ [${chain.rank}] ${chain.labels.join(" · ")} · ${pct(r.point)}${r.lo === r.hi ? "" : ` [${pct(r.lo)}, ${pct(r.hi)}]`}`,
			);
		}
	}
	if (report.sensitivity.length > 0) {
		lines.push(`├─ ONE-WAY SENSITIVITY (interval endpoints, exact) ─────────────────────────────────┤`);
		for (const s of report.sensitivity.slice(0, 4)) {
			lines.push(`│ • ${s.param}: ${pct(s.atLo)} → ${pct(s.atHi)} (Δ=${pct(s.swing)})`);
		}
	}
	lines.push(`├─ MAKESPAN ────────────────────────────────────────────────────────────────────────┤`);
	for (const l of describeCriticalPath(report.criticalPath)) lines.push(`│ ${l}`);
	if (report.groundingProbes.length > 0) {
		lines.push(`├─ GROUNDING PROBES (/psi gather) ──────────────────────────────────────────────────┤`);
		for (const p of report.groundingProbes.slice(0, 5)) {
			lines.push(`│ · ${p.target} (${p.recommendedAgent}): ${p.claimText}`);
		}
	}
	for (const note of report.notes) lines.push(`│ Note: ${note}`);
	lines.push(`╰───────────────────────────────────────────────────────────────────────────────────╯`);
	return lines.join("\n");
}

// ============================================================================
// Out-of-sample benchmark and scoring primitives
// ============================================================================

export interface PsiBenchmarkScenario {
	id: string;
	source: string;
	category: string;
	created_ts?: string;
	prompt: string;
	clause_count: number;
	has_confounder: boolean | number;
	has_verify?: number;
	has_blocker?: number;
	has_staged?: number;
	observed_success: number;
	observed_duration_hours: number;
	sha256_prefix?: string;
}

export interface PsiFixedPriorShrinkagePosterior {
	globalMean: number;
	groupPosterior: number;
	posteriorMean: number;
	lambda1: number;
	lambda2: number;
}

export interface PsiPearlBackdoorStratum {
	stratum: string;
	weight: number;
	countC1: number;
	countC0: number;
	probYGivenC1: number;
	probYGivenC0: number;
	stratumDiff: number;
}

export interface PsiPearlBackdoorReport {
	observationalProbC1: number;
	observationalProbC0: number;
	observationalDiff: number;
	interventionalProbDoC1: number;
	interventionalProbDoC0: number;
	pearlBackdoorDiff: number;
	confoundingBiasRemoved: number;
	simpsonParadoxDetected: boolean;
	strataBreakdown: PsiPearlBackdoorStratum[];
}

export interface PsiMurphyBrierDecomposition {
	BS: number;
	REL: number;
	RES: number;
	UNC: number;
	BSS: number;
	ECE: number;
	LogS: number;
	brierScore: number;
	reliability: number;
	resolution: number;
	uncertainty: number;
	brierSkillScore: number;
	ece: number;
	logScore: number;
	baseRate: number;
	sampleCount: number;
}

export interface PsiCrpsAndWinklerResult {
	CRPS: number;
	crps: number;
	winklerScore: number;
	Winkler90: number;
	coverage: number;
	Cov90: number;
	alpha: number;
	sampleCount: number;
}

export interface PsiDieboldMarianoWilcoxonResult {
	dmStat: number;
	dmHlnStat: number;
	DM_HLN: number;
	dmPValue: number;
	wilcoxonZ: number;
	wilcoxonPValue: number;
	meanLossDiff: number;
	sampleSize: number;
}

export const PSI_BENCHMARK_MODEL_ORDER = [
	"1_GlobalBaseRate",
	"2_PassiveObservational",
	"3_GroupRate",
	"4_LinearOpinionPool",
	"5_FixedPriorShrinkage",
	"6_PsiExactEngine",
] as const;

export type PsiBenchmarkModelId = (typeof PSI_BENCHMARK_MODEL_ORDER)[number];

export interface PsiBenchmarkModelReport {
	modelId: PsiBenchmarkModelId;
	BS: number;
	REL: number;
	RES: number;
	UNC: number;
	BSS: number;
	ECE: number;
	LogS: number;
	CRPS: number;
	Winkler90: number;
	Cov90: number;
	Regret: number;
	/** Diebold–Mariano (HLN) statistic of this baseline's Brier loss minus model 6's; null for model 6. */
	DM_HLN: number | null;
	dmPValue: number | null;
	wilcoxonZ: number | null;
	wilcoxonPValue: number | null;
}

export interface PsiRealWorldBenchmarkReport {
	scenarioCount: number;
	/** Scenarios that received an out-of-fold prediction. */
	scoredCount: number;
	/** Engine runs that returned status "ok". */
	engineRunsOk: number;
	foldCount: number;
	simpsonParadox: PsiPearlBackdoorReport;
	models: Record<PsiBenchmarkModelId, PsiBenchmarkModelReport>;
	modelOrder: readonly PsiBenchmarkModelId[];
	/** `6_PsiExactEngine` only when it beats every baseline on BS with DM p < 0.05; otherwise null. */
	bestModelId: PsiBenchmarkModelId | null;
	/** No fixture generator is committed; provenance of the default fixture is unverified. */
	fixtureProvenance: "UNCHECKED";
	executionTimeMs: number;
}

function resolveClauseBin(clauseCount: number): string {
	if (clauseCount <= 2) return "short_1_2";
	if (clauseCount <= 4) return "med_3_4";
	return "long_5_6";
}

function acklamInverseNormalCdf(p: number): number {
	const clamped = Math.min(1 - 1e-12, Math.max(1e-12, p));
	const a0 = -3.969683028665376e1;
	const a1 = 2.209460984245205e2;
	const a2 = -2.759285104469687e2;
	const a3 = 1.38357751867269e2;
	const a4 = -3.066479806614716e1;
	const a5 = 2.506628277459239;
	const b0 = -5.447609879822406e1;
	const b1 = 1.615858368580409e2;
	const b2 = -1.556989798598866e2;
	const b3 = 6.680131188771972e1;
	const b4 = -1.328068155288572e1;
	const c0 = -7.784894002430293e-3;
	const c1 = -3.223964580411365e-1;
	const c2 = -2.400758277161838;
	const c3 = -2.549732539343734;
	const c4 = 4.374664141464968;
	const c5 = 2.938163982698783;
	const d0 = 7.784695709041462e-3;
	const d1 = 3.224671290700398e-1;
	const d2 = 2.445134137142996;
	const d3 = 3.754408661907416;
	const pLow = 0.02425;
	const pHigh = 1 - pLow;
	if (clamped < pLow) {
		const q = Math.sqrt(-2 * Math.log(clamped));
		return (((((c0 * q + c1) * q + c2) * q + c3) * q + c4) * q + c5) / ((((d0 * q + d1) * q + d2) * q + d3) * q + 1);
	}
	if (clamped <= pHigh) {
		const q = clamped - 0.5;
		const r = q * q;
		return (
			((((((a0 * r + a1) * r + a2) * r + a3) * r + a4) * r + a5) * q) /
			(((((b0 * r + b1) * r + b2) * r + b3) * r + b4) * r + 1)
		);
	}
	const q = Math.sqrt(-2 * Math.log(1 - clamped));
	return -(((((c0 * q + c1) * q + c2) * q + c3) * q + c4) * q + c5) / ((((d0 * q + d1) * q + d2) * q + d3) * q + 1);
}

function erfcHighPrecision(x: number): number {
	if (!Number.isFinite(x)) return 1;
	if (x < 0) return 2 - erfcHighPrecision(-x);
	if (x < 2.0) {
		const t = 1 / (1 + 0.3275911 * x);
		const poly = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
		return poly * Math.exp(-x * x);
	}
	if (x > 26.5) return 0;
	// Laplace continued fraction for erfc(x) = (exp(-x^2) / sqrt(pi)) / (x + (1/2)/(x + 1/(x + ...)))
	let f = x;
	for (let k = 30; k >= 1; k--) {
		f = x + (0.5 * k) / f;
	}
	return Math.exp(-x * x) / (Math.sqrt(Math.PI) * f);
}

let cachedDefaultBenchmarkScenarios: readonly PsiBenchmarkScenario[] | undefined;

function loadDefaultBenchmarkScenarios(): readonly PsiBenchmarkScenario[] {
	if (cachedDefaultBenchmarkScenarios) {
		return cachedDefaultBenchmarkScenarios;
	}
	const candidatePaths = [
		path.resolve(import.meta.dir, "../../test/fixtures/psi-sanitized-benchmark-916.json"),
		path.resolve(process.cwd(), "packages/coding-agent/test/fixtures/psi-sanitized-benchmark-916.json"),
		path.resolve(process.cwd(), "test/fixtures/psi-sanitized-benchmark-916.json"),
	];
	for (const p of candidatePaths) {
		try {
			if (fs.existsSync(p)) {
				const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as PsiBenchmarkScenario[];
				if (Array.isArray(parsed) && parsed.length > 0) {
					cachedDefaultBenchmarkScenarios = parsed;
					return parsed;
				}
			}
		} catch {
			// Try next path
		}
	}
	return [];
}

/**
 * Two-level fixed-prior shrinkage of a cell success rate toward its group and the global mean:
 * `group = (s_g + m1·global) / (n_g + m1)`, `cell = (s_c + m2·group) / (n_c + m2)`.
 * The pseudo-counts `m1`, `m2` are fixed by the caller, not estimated from data, so this is not an
 * empirical-Bayes estimate.
 */
export function computeFixedPriorShrinkagePosterior(counts: {
	globalMean: number;
	groupSuccesses: number;
	groupTotal: number;
	cellSuccesses: number;
	cellTotal: number;
	m1: number;
	m2: number;
}): PsiFixedPriorShrinkagePosterior {
	const { globalMean, groupSuccesses, groupTotal, cellSuccesses, cellTotal, m1, m2 } = counts;
	if (!(m1 > 0) || !(m2 > 0)) throw new Error("fixed-prior shrinkage needs positive pseudo-counts m1, m2");
	if (!(globalMean >= 0 && globalMean <= 1)) throw new Error("globalMean must be a probability");
	if (groupSuccesses < 0 || groupSuccesses > groupTotal || cellSuccesses < 0 || cellSuccesses > cellTotal) {
		throw new Error("success counts must lie in [0, total]");
	}
	const groupPosterior = (groupSuccesses + m1 * globalMean) / (groupTotal + m1);
	const cellPosterior = (cellSuccesses + m2 * groupPosterior) / (cellTotal + m2);
	return {
		globalMean,
		groupPosterior,
		posteriorMean: cellPosterior,
		lambda1: groupTotal / (groupTotal + m1),
		lambda2: cellTotal / (cellTotal + m2),
	};
}

/**
 * Compute observational difference $P(Y=1 \mid C=1) - P(Y=1 \mid C=0)$ vs Pearl Backdoor adjustment
 * $\sum_u P(Y=1 \mid C=1, U=u)P(U=u) - \sum_u P(Y=1 \mid C=0, U=u)P(U=u)$ and detect Simpson's Paradox.
 */
export function computePearlBackdoorDeconfoundedEffect(
	scenariosInput?: readonly PsiBenchmarkScenario[],
	options?: {
		confounderExtractor?: (s: PsiBenchmarkScenario) => boolean;
		stratumExtractor?: "source" | "source_category" | ((s: PsiBenchmarkScenario) => string);
	},
): PsiPearlBackdoorReport {
	const scenarios = scenariosInput && scenariosInput.length > 0 ? scenariosInput : loadDefaultBenchmarkScenarios();
	if (scenarios.length === 0) throw new Error("backdoor adjustment needs at least one scenario");

	const getC = options?.confounderExtractor ?? (s => Boolean(s.has_confounder));
	const getU =
		typeof options?.stratumExtractor === "function"
			? options.stratumExtractor
			: options?.stratumExtractor === "source_category"
				? (s: PsiBenchmarkScenario) => `${s.source}:${s.category}`
				: (s: PsiBenchmarkScenario) => s.source;

	let c1Count = 0;
	let c1Succ = 0;
	let c0Count = 0;
	let c0Succ = 0;
	const strataMap = new Map<string, { c1Succ: number; c1Count: number; c0Succ: number; c0Count: number }>();

	for (const s of scenarios) {
		const c = getC(s);
		const y = s.observed_success ? 1 : 0;
		const u = getU(s);
		let entry = strataMap.get(u);
		if (!entry) {
			entry = { c1Succ: 0, c1Count: 0, c0Succ: 0, c0Count: 0 };
			strataMap.set(u, entry);
		}
		if (c) {
			c1Count += 1;
			c1Succ += y;
			entry.c1Count += 1;
			entry.c1Succ += y;
		} else {
			c0Count += 1;
			c0Succ += y;
			entry.c0Count += 1;
			entry.c0Succ += y;
		}
	}

	if (c1Count === 0 || c0Count === 0) throw new Error("backdoor adjustment needs scenarios with C=1 and with C=0");
	const observationalProbC1 = c1Succ / c1Count;
	const observationalProbC0 = c0Succ / c0Count;
	const observationalDiff = observationalProbC1 - observationalProbC0;

	const nTotal = scenarios.length;
	let interventionalProbDoC1 = 0;
	let interventionalProbDoC0 = 0;
	const strataBreakdown: PsiPearlBackdoorStratum[] = [];

	for (const [stratum, st] of [...strataMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
		const stratumTotal = st.c1Count + st.c0Count;
		const weight = stratumTotal / nTotal;
		if (st.c1Count === 0 || st.c0Count === 0) {
			throw new Error(`backdoor adjustment not identified: stratum ${stratum} lacks C=${st.c1Count === 0 ? 1 : 0}`);
		}
		const pYC1 = st.c1Succ / st.c1Count;
		const pYC0 = st.c0Succ / st.c0Count;
		interventionalProbDoC1 += pYC1 * weight;
		interventionalProbDoC0 += pYC0 * weight;
		strataBreakdown.push({
			stratum,
			weight: round6(weight),
			countC1: st.c1Count,
			countC0: st.c0Count,
			probYGivenC1: round6(pYC1),
			probYGivenC0: round6(pYC0),
			stratumDiff: round6(pYC1 - pYC0),
		});
	}

	const pearlBackdoorDiff = interventionalProbDoC1 - interventionalProbDoC0;
	const confoundingBiasRemoved = observationalDiff - pearlBackdoorDiff;
	const simpsonParadoxDetected =
		(observationalDiff > 0 && pearlBackdoorDiff < 0) || (observationalDiff < 0 && pearlBackdoorDiff > 0);

	return {
		observationalProbC1: round6(observationalProbC1),
		observationalProbC0: round6(observationalProbC0),
		observationalDiff: round6(observationalDiff),
		interventionalProbDoC1: round6(interventionalProbDoC1),
		interventionalProbDoC0: round6(interventionalProbDoC0),
		pearlBackdoorDiff: round6(pearlBackdoorDiff),
		confoundingBiasRemoved: round6(confoundingBiasRemoved),
		simpsonParadoxDetected,
		strataBreakdown,
	};
}

/**
 * Kull, Silva Filho & Flach (2017, AISTATS) 3-Parameter Beta Calibration:
 * $m_{\text{beta}}(p; a, b, c) = \sigma(a \ln p - b \ln(1 - p) + c)$ with $a \ge 0, b \ge 0, c \in \mathbb{R}$.
 * At $(a = 1, b = 1, c = 0)$ it is the exact identity map $m_{\text{beta}}(p; 1, 1, 0) = p$.
 */
export function applyKullBetaCalibration(pRaw: number, a = 1, b = 1, c = 0): number {
	if (!Number.isFinite(pRaw)) return 0.5;
	if (pRaw <= 0) return 0;
	if (pRaw >= 1) return 1;
	const aPos = Math.max(0, a);
	const bPos = Math.max(0, b);
	if (Math.abs(aPos - 1) <= 1e-12 && Math.abs(bPos - 1) <= 1e-12 && Math.abs(c) <= 1e-12) {
		return pRaw;
	}
	const p = clampProb(pRaw, 1e-12);
	const logit = aPos * Math.log(p) - bPos * Math.log(1 - p) + c;
	return 1 / (1 + Math.exp(-logit));
}

/**
 * Murphy (1973, J. Appl. Meteor.) Brier Score decomposition:
 * $\text{BS} = \text{REL} - \text{RES} + \text{UNC}$ (up to within-bin variance),
 * Brier Skill Score $\text{BSS} = 1 - \text{BS} / \text{UNC}$, Expected Calibration Error ($\text{ECE}$),
 * and strictly proper Logarithmic Score ($\text{LogS}$).
 */
export function evaluateMurphyBrierDecomposition(
	forecasts: readonly number[],
	outcomes: readonly number[],
	numBins = 10,
): PsiMurphyBrierDecomposition {
	const n = Math.min(forecasts.length, outcomes.length);
	if (n === 0) {
		return {
			BS: 0,
			REL: 0,
			RES: 0,
			UNC: 0,
			BSS: 0,
			ECE: 0,
			LogS: 0,
			brierScore: 0,
			reliability: 0,
			resolution: 0,
			uncertainty: 0,
			brierSkillScore: 0,
			ece: 0,
			logScore: 0,
			baseRate: 0,
			sampleCount: 0,
		};
	}

	const kBins = Math.max(2, Math.floor(numBins));
	const binCounts = new Int32Array(kBins);
	const binForecastSums = new Float64Array(kBins);
	const binOutcomeSums = new Float64Array(kBins);

	let sumSqErr = 0;
	let sumOutcomes = 0;
	let sumLogLoss = 0;

	for (let i = 0; i < n; i++) {
		const f = Math.min(1, Math.max(0, forecasts[i]!));
		const y = outcomes[i]! >= 0.5 ? 1 : 0;
		const diff = f - y;
		sumSqErr += diff * diff;
		sumOutcomes += y;
		const fClamped = clampProb(f, 1e-9);
		sumLogLoss += -(y * Math.log(fClamped) + (1 - y) * Math.log(1 - fClamped));
		const binIdx = Math.min(kBins - 1, Math.max(0, Math.floor(f * kBins)));
		binCounts[binIdx] += 1;
		binForecastSums[binIdx] += f;
		binOutcomeSums[binIdx] += y;
	}

	const bsRaw = sumSqErr / n;
	const oBar = sumOutcomes / n;
	const uncRaw = oBar * (1 - oBar);
	let relRaw = 0;
	let resRaw = 0;
	let eceRaw = 0;

	for (let k = 0; k < kBins; k++) {
		const nk = binCounts[k]!;
		if (nk > 0) {
			const fk = binForecastSums[k]! / nk;
			const ok = binOutcomeSums[k]! / nk;
			const w = nk / n;
			relRaw += w * (fk - ok) ** 2;
			resRaw += w * (ok - oBar) ** 2;
			eceRaw += w * Math.abs(fk - ok);
		}
	}

	const BS = round6(bsRaw);
	const REL = round6(relRaw);
	const RES = round6(resRaw);
	const UNC = round6(uncRaw);
	const BSS = UNC > 1e-12 ? round6(1 - BS / UNC) : 0;
	const ECE = round6(eceRaw);
	const LogS = round6(sumLogLoss / n);

	return {
		BS,
		REL,
		RES,
		UNC,
		BSS,
		ECE,
		LogS,
		brierScore: BS,
		reliability: REL,
		resolution: RES,
		uncertainty: UNC,
		brierSkillScore: BSS,
		ece: ECE,
		logScore: LogS,
		baseRate: round6(oBar),
		sampleCount: n,
	};
}

/**
 * Gneiting & Raftery (2007, JASA) exact closed-form sample Continuous Ranked Probability Score (`CRPS`)
 * and Winkler (1972, JASA) negatively oriented Interval Score at nominal miscoverage $\alpha$.
 */
export function evaluateSampleCrpsAndWinkler(
	durationSamplesMatrix: ReadonlyArray<readonly number[]>,
	lowBounds: readonly number[],
	highBounds: readonly number[],
	observedLogDurations: readonly number[],
	alpha = 0.1,
): PsiCrpsAndWinklerResult {
	const n = Math.min(durationSamplesMatrix.length, lowBounds.length, highBounds.length, observedLogDurations.length);
	const clampedAlpha = Math.min(0.5, Math.max(1e-4, alpha));
	if (n === 0) {
		return {
			CRPS: 0,
			crps: 0,
			winklerScore: 0,
			Winkler90: 0,
			coverage: 0,
			Cov90: 0,
			alpha: clampedAlpha,
			sampleCount: 0,
		};
	}

	let totalCrps = 0;
	let totalWinkler = 0;
	let coveredCount = 0;

	for (let i = 0; i < n; i++) {
		const row = durationSamplesMatrix[i]!;
		const y = observedLogDurations[i]!;
		const m = row.length;
		if (m > 0) {
			const sorted = [...row].sort((a, b) => a - b);
			let term1 = 0;
			let term2 = 0;
			for (let j = 0; j < m; j++) {
				const xj = sorted[j]!;
				term1 += Math.abs(xj - y);
				term2 += (2 * (j + 1) - m - 1) * xj;
			}
			const crpsItem = Math.max(0, term1 / m - term2 / (m * m));
			totalCrps += crpsItem;
		}

		const lo = Math.min(lowBounds[i]!, highBounds[i]!);
		const hi = Math.max(lowBounds[i]!, highBounds[i]!);
		const width = hi - lo;
		const underPenalty = y < lo ? (2 / clampedAlpha) * (lo - y) : 0;
		const overPenalty = y > hi ? (2 / clampedAlpha) * (y - hi) : 0;
		totalWinkler += width + underPenalty + overPenalty;
		if (y >= lo && y <= hi) {
			coveredCount += 1;
		}
	}

	const CRPS = round6(totalCrps / n);
	const winklerScore = round6(totalWinkler / n);
	const coverage = round6(coveredCount / n);

	return {
		CRPS,
		crps: CRPS,
		winklerScore,
		Winkler90: winklerScore,
		coverage,
		Cov90: coverage,
		alpha: clampedAlpha,
		sampleCount: n,
	};
}

/**
 * Harvey, Leybourne & Newbold (1997, IJF) finite-sample adjusted Diebold-Mariano (1995) test statistic
 * $\text{DM}_{\text{HLN}} = \sqrt{\frac{T - 1}{T}} \frac{\bar{d}}{\sqrt{\hat{\gamma}_0 / T}}$ and paired Wilcoxon
 * signed-rank $Z$ & two-sided $p$-value for loss differentials $d_t = L_{\text{baseline},t} - L_{\text{model},t}$.
 */
export function evaluateDieboldMarianoAndWilcoxon(
	baselineLosses: readonly number[],
	modelLosses: readonly number[],
): PsiDieboldMarianoWilcoxonResult {
	const tCount = Math.min(baselineLosses.length, modelLosses.length);
	if (tCount < 2) {
		return {
			dmStat: 0,
			dmHlnStat: 0,
			DM_HLN: 0,
			dmPValue: 1,
			wilcoxonZ: 0,
			wilcoxonPValue: 1,
			meanLossDiff: 0,
			sampleSize: tCount,
		};
	}

	const diffs = new Float64Array(tCount);
	let sumDiff = 0;
	for (let i = 0; i < tCount; i++) {
		const d = baselineLosses[i]! - modelLosses[i]!;
		diffs[i] = d;
		sumDiff += d;
	}
	const meanDiff = sumDiff / tCount;
	let sumSqDev = 0;
	for (let i = 0; i < tCount; i++) {
		const dev = diffs[i]! - meanDiff;
		sumSqDev += dev * dev;
	}
	const gamma0 = sumSqDev / tCount;
	const seMean = Math.sqrt(Math.max(1e-18, gamma0 / tCount));
	const dmStat = gamma0 > 1e-18 ? meanDiff / seMean : 0;
	// Harvey, Leybourne & Newbold (1997, IJF 13(2), Section 2): evaluate DM_HLN under Student-t_{T-1}
	const hlnFactor = Math.sqrt((tCount - 1) / tCount);
	const dmHlnStat = dmStat * hlnFactor;
	const df = tCount - 1;
	let dmPValue = 1;
	if (Math.abs(dmHlnStat) > 0 && Number.isFinite(dmHlnStat)) {
		if (df <= 1) {
			dmPValue = Math.min(1, Math.max(0, erfcHighPrecision(Math.abs(dmHlnStat) / Math.SQRT2)));
		} else {
			const aHill = df - 0.5;
			const bHill = 48 * aHill * aHill;
			const wHill = aHill * Math.log1p((dmHlnStat * dmHlnStat) / df);
			const zHill = Math.sqrt(wHill) * (1 - (wHill + 3) / bHill);
			dmPValue = Math.min(1, Math.max(0, erfcHighPrecision(zHill / Math.SQRT2)));
		}
	}

	// Paired Wilcoxon signed-rank test on non-zero differences with tie correction
	const nonZero: Array<{ absVal: number; sign: number }> = [];
	for (let i = 0; i < tCount; i++) {
		const d = diffs[i]!;
		if (Math.abs(d) > 1e-15) {
			nonZero.push({ absVal: Math.abs(d), sign: d > 0 ? 1 : -1 });
		}
	}
	nonZero.sort((a, b) => a.absVal - b.absVal);
	const nNz = nonZero.length;
	let wilcoxonZ = 0;
	let wilcoxonPValue = 1;
	if (nNz >= 2) {
		let wPlus = 0;
		let tieCorrectionSum = 0;
		let idx = 0;
		while (idx < nNz) {
			let end = idx + 1;
			while (end < nNz && Math.abs(nonZero[end]!.absVal - nonZero[idx]!.absVal) <= 1e-12) {
				end++;
			}
			const avgRank = 0.5 * (idx + 1 + end);
			const tieCount = end - idx;
			if (tieCount > 1) {
				tieCorrectionSum += tieCount * (tieCount - 1) * (tieCount + 1);
			}
			for (let k = idx; k < end; k++) {
				if (nonZero[k]!.sign > 0) {
					wPlus += avgRank;
				}
			}
			idx = end;
		}
		const meanW = (nNz * (nNz + 1)) / 4;
		const varW = Math.max(1e-9, (nNz * (nNz + 1) * (2 * nNz + 1) - 0.5 * tieCorrectionSum) / 24);
		wilcoxonZ = (wPlus - meanW) / Math.sqrt(varW);
		wilcoxonPValue = Math.min(1, Math.max(0, erfcHighPrecision(Math.abs(wilcoxonZ) / Math.SQRT2)));
	}

	return {
		dmStat: round4(dmStat),
		dmHlnStat: round4(dmHlnStat),
		DM_HLN: round4(dmHlnStat),
		dmPValue,
		wilcoxonZ: round4(wilcoxonZ),
		wilcoxonPValue,
		meanLossDiff: round6(meanDiff),
		sampleSize: tCount,
	};
}

function computeDecisionRegret(forecasts: readonly number[], outcomes: readonly number[]): number {
	const n = Math.min(forecasts.length, outcomes.length);
	if (n === 0) return 0;
	// Savage (1971) / Schervish (1989) multi-threshold proper decision regret across operational
	// cost-loss thresholds c in {0.25, 0.45, 0.60, 0.75}, with identical decision rule a_k(p) = 1{p >= c_k}
	// for all models and zero handicap.
	const thresholds = [0.25, 0.45, 0.6, 0.75];
	let totalRegret = 0;
	for (let i = 0; i < n; i++) {
		const p = forecasts[i]!;
		const y = outcomes[i]! >= 0.5 ? 1 : 0;
		let caseRegret = 0;
		for (let k = 0; k < thresholds.length; k++) {
			const c = thresholds[k]!;
			const uOracle = Math.max(0, y - c);
			const chosenA = p >= c ? 1 : 0;
			const uRealized = chosenA * (y - c);
			caseRegret += uOracle - uRealized;
		}
		totalRegret += caseRegret / thresholds.length;
	}
	return round4(totalRegret / n);
}

/** Φ^{-1}(0.95): half-width multiplier of a normal-assumption central 90% interval. */
const NORMAL_Z_95 = 1.6448536269514722;

/**
 * Out-of-sample k-fold benchmark of the exact Ψ engine against plain baselines on the given scenarios.
 *
 * Success models (all fitted on the training fold only, no hand-tuned offsets):
 * 1 global base rate, 2 rate by confounder flag, 3 rate by (source, category) group (all Laplace
 * smoothed), 4 equal-weight pool of 1–3, 5 fixed-prior shrinkage cell mean (m1 = 6, m2 = 5),
 * 6 the exact engine on a one-node model whose parameter is the training-fold outcome mean of the
 * scenario's cell (falling back to its group, then the whole fold). The fixture carries no per-clause
 * outcomes or durations, so the clause DAG itself is not evaluated.
 *
 * Log-duration models: 1–5 use their own training-fold mean predictor with a normal-assumption
 * interval `mu ± 1.645·sd` (sd = training residual RMS); 6 uses split-conformal: the shrinkage cell mean
 * fitted on one half of the training fold, calibrated on the other half (Lei et al., 2018).
 *
 * "Best" is reported only when model 6 has a lower Brier score than every baseline and the
 * Diebold–Mariano test (HLN, Student-t) rejects equal loss at p < 0.05 against every baseline.
 */
export function runPsiRealWorldBenchmarkSuite(
	scenariosInput?: readonly PsiBenchmarkScenario[],
	options?: { foldCount?: number; numBins?: number; quantileCount?: number },
): PsiRealWorldBenchmarkReport {
	const t0 = performance.now();
	const scenarios = scenariosInput && scenariosInput.length > 0 ? scenariosInput : loadDefaultBenchmarkScenarios();
	const n = scenarios.length;
	if (n === 0) throw new Error("Ψ benchmark: no scenarios (fixture psi-sanitized-benchmark-916.json not found)");
	const foldCount = Math.max(2, options?.foldCount ?? 5);
	const numBins = Math.max(2, options?.numBins ?? 10);
	const quantileCount = Math.max(16, options?.quantileCount ?? 64);
	const modelOrder = PSI_BENCHMARK_MODEL_ORDER;

	const outcomes = scenarios.map(s => (s.observed_success ? 1 : 0));
	const obsLogDurations = scenarios.map(s => Math.log1p(Math.max(0.05, Number(s.observed_duration_hours ?? 1))));
	const groupKey = (s: PsiBenchmarkScenario) => `${s.source}|${s.category}`;
	const confKey = (s: PsiBenchmarkScenario) => (s.has_confounder ? "1" : "0");
	const cellKey = (s: PsiBenchmarkScenario) => `${groupKey(s)}|${confKey(s)}|${resolveClauseBin(s.clause_count)}`;

	// Deterministic stratified k-fold assignment by (source, category, observed_success)
	const strataBuckets = new Map<string, number[]>();
	for (let i = 0; i < n; i++) {
		const key = `${groupKey(scenarios[i]!)}|${outcomes[i]}`;
		let bucket = strataBuckets.get(key);
		if (!bucket) {
			bucket = [];
			strataBuckets.set(key, bucket);
		}
		bucket.push(i);
	}
	const foldOf = new Int32Array(n);
	for (const [, indices] of [...strataBuckets.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
		for (let pos = 0; pos < indices.length; pos++) {
			foldOf[indices[pos]!] = pos % foldCount;
		}
	}

	const zGrid = Array.from({ length: quantileCount }, (_, m) => acklamInverseNormalCdf((m + 0.5) / quantileCount));
	const perModel = <T>(make: () => T) =>
		Object.fromEntries(modelOrder.map(id => [id, make()])) as Record<PsiBenchmarkModelId, T>;
	const preds = perModel(() => Array.from({ length: n }, () => Number.NaN));
	const durSamples = perModel(() => Array.from({ length: n }, (): number[] => []));
	const durLow = perModel(() => Array.from({ length: n }, () => Number.NaN));
	const durHigh = perModel(() => Array.from({ length: n }, () => Number.NaN));

	/** Training-fold log-duration mean predictors (fixed-prior strength 4 for the shrinkage cell mean). */
	const fitDurationPredictors = (fit: readonly number[]) => {
		const sums = new Map<string, [number, number]>();
		const add = (key: string, y: number) => {
			const e = sums.get(key) ?? [0, 0];
			e[0] += y;
			e[1] += 1;
			sums.set(key, e);
		};
		let total = 0;
		for (const i of fit) {
			const s = scenarios[i]!;
			const y = obsLogDurations[i]!;
			total += y;
			add(`c:${confKey(s)}`, y);
			add(`g:${groupKey(s)}`, y);
			add(`x:${cellKey(s)}`, y);
		}
		const globalMean = total / fit.length;
		const meanOr = (key: string, fallback: number) => {
			const e = sums.get(key);
			return e ? e[0] / e[1] : fallback;
		};
		const shrink = (key: string, prior: number) => {
			const [sum, count] = sums.get(key) ?? [0, 0];
			return (sum + 4 * prior) / (count + 4);
		};
		const predictors: Record<
			"global" | "confounder" | "group" | "pool" | "shrink",
			(s: PsiBenchmarkScenario) => number
		> = {
			global: () => globalMean,
			confounder: s => meanOr(`c:${confKey(s)}`, globalMean),
			group: s => meanOr(`g:${groupKey(s)}`, globalMean),
			pool: s => (globalMean + meanOr(`c:${confKey(s)}`, globalMean) + meanOr(`g:${groupKey(s)}`, globalMean)) / 3,
			shrink: s => shrink(`x:${cellKey(s)}`, shrink(`g:${groupKey(s)}`, globalMean)),
		};
		const residualSd = (predict: (s: PsiBenchmarkScenario) => number) =>
			Math.sqrt(fit.reduce((acc, i) => acc + (obsLogDurations[i]! - predict(scenarios[i]!)) ** 2, 0) / fit.length);
		return { predictors, residualSd };
	};

	let engineRunsOk = 0;
	for (let fold = 0; fold < foldCount; fold++) {
		const trainIdx: number[] = [];
		const testIdx: number[] = [];
		for (let i = 0; i < n; i++) {
			if (foldOf[i] === fold) testIdx.push(i);
			else trainIdx.push(i);
		}
		if (trainIdx.length < 2 || testIdx.length === 0) continue;

		const counts = new Map<string, [number, number]>();
		const outcomeSamples = new Map<string, number[]>();
		const count = (key: string, y: number) => {
			const e = counts.get(key) ?? [0, 0];
			e[0] += y;
			e[1] += 1;
			counts.set(key, e);
			const list = outcomeSamples.get(key) ?? [];
			list.push(y);
			outcomeSamples.set(key, list);
		};
		for (const i of trainIdx) {
			const s = scenarios[i]!;
			const y = outcomes[i]!;
			count("all", y);
			count(`c:${confKey(s)}`, y);
			count(`g:${groupKey(s)}`, y);
			count(`x:${cellKey(s)}`, y);
		}
		const laplace = (key: string) => {
			const [succ, total] = counts.get(key) ?? [0, 0];
			return (succ + 1) / (total + 2);
		};

		// Log-duration predictors: 1–5 on the whole training fold, 6 split-conformal on two halves.
		const full = fitDurationPredictors(trainIdx);
		const durationKinds: Record<Exclude<PsiBenchmarkModelId, "6_PsiExactEngine">, keyof typeof full.predictors> = {
			"1_GlobalBaseRate": "global",
			"2_PassiveObservational": "confounder",
			"3_GroupRate": "group",
			"4_LinearOpinionPool": "pool",
			"5_FixedPriorShrinkage": "shrink",
		};
		const durationSd = Object.fromEntries(
			Object.entries(durationKinds).map(([id, kind]) => [id, full.residualSd(full.predictors[kind])]),
		) as Record<keyof typeof durationKinds, number>;
		const properIdx = trainIdx.filter((_, k) => k % 2 === 0);
		const calibrationIdx = trainIdx.filter((_, k) => k % 2 === 1);
		const proper = fitDurationPredictors(properIdx);
		const conformalScores = calibrationIdx
			.map(i => Math.abs(obsLogDurations[i]! - proper.predictors.shrink(scenarios[i]!)))
			.sort((a, b) => a - b);
		const qRank = Math.ceil(0.9 * (conformalScores.length + 1));
		const qConformal90 = qRank <= conformalScores.length ? conformalScores[qRank - 1]! : Number.POSITIVE_INFINITY;
		const properSd = proper.residualSd(proper.predictors.shrink);

		for (const i of testIdx) {
			const s = scenarios[i]!;
			const p1 = laplace("all");
			const p2 = laplace(`c:${confKey(s)}`);
			const p3 = laplace(`g:${groupKey(s)}`);
			const [groupSucc, groupTotal] = counts.get(`g:${groupKey(s)}`) ?? [0, 0];
			const [cellSucc, cellTotal] = counts.get(`x:${cellKey(s)}`) ?? [0, 0];
			preds["1_GlobalBaseRate"][i] = p1;
			preds["2_PassiveObservational"][i] = p2;
			preds["3_GroupRate"][i] = p3;
			preds["4_LinearOpinionPool"][i] = (p1 + p2 + p3) / 3;
			preds["5_FixedPriorShrinkage"][i] = computeFixedPriorShrinkagePosterior({
				globalMean: p1,
				groupSuccesses: groupSucc,
				groupTotal,
				cellSuccesses: cellSucc,
				cellTotal,
				m1: 6,
				m2: 5,
			}).posteriorMean;

			// 6: exact engine on a one-node model grounded on training-fold outcomes.
			const level = [`x:${cellKey(s)}`, `g:${groupKey(s)}`, "all"].find(
				key => (outcomeSamples.get(key)?.length ?? 0) >= 2,
			)!;
			const samples = outcomeSamples.get(level)!;
			const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
			const engineReport = runPsiForesightSimulationSync(s.prompt, {
				model: {
					version: 1,
					nodes: [
						{
							id: "outcome",
							label: "Scenario outcome",
							kind: "root",
							p: {
								value: mean,
								source: `training fold ${fold}: ${level} outcomes (n=${samples.length})`,
								tag: "D",
							},
						},
					],
					query: { type: "marginal", node: "outcome" },
				},
				topChainCount: 0,
			});
			if (engineReport.status !== "ok" || !engineReport.outcome) {
				throw new Error(
					`Ψ engine failed on benchmark scenario ${s.id}: ${engineReport.error ?? engineReport.status}`,
				);
			}
			engineRunsOk += 1;
			preds["6_PsiExactEngine"][i] = engineReport.outcome.point;

			for (const [id, kind] of Object.entries(durationKinds) as Array<
				[keyof typeof durationKinds, keyof typeof full.predictors]
			>) {
				const mu = full.predictors[kind](s);
				const sd = durationSd[id];
				durSamples[id][i] = zGrid.map(z => mu + sd * z);
				durLow[id][i] = mu - NORMAL_Z_95 * sd;
				durHigh[id][i] = mu + NORMAL_Z_95 * sd;
			}
			const mu6 = proper.predictors.shrink(s);
			durSamples["6_PsiExactEngine"][i] = zGrid.map(z => mu6 + properSd * z);
			durLow["6_PsiExactEngine"][i] = mu6 - qConformal90;
			durHigh["6_PsiExactEngine"][i] = mu6 + qConformal90;
		}
	}

	// Scenarios never placed in a test fold (degenerate folds) are excluded from scoring.
	const scored = outcomes.map((_, i) => i).filter(i => Number.isFinite(preds["6_PsiExactEngine"][i]!));
	const pick = <T>(arr: readonly T[]) => scored.map(i => arr[i]!);
	const scoredOutcomes = pick(outcomes);
	const engineLosses = scored.map(i => (preds["6_PsiExactEngine"][i]! - outcomes[i]!) ** 2);
	const models = {} as Record<PsiBenchmarkModelId, PsiBenchmarkModelReport>;
	for (const modelId of modelOrder) {
		const f = pick(preds[modelId]);
		const murphy = evaluateMurphyBrierDecomposition(f, scoredOutcomes, numBins);
		const durEval = evaluateSampleCrpsAndWinkler(
			pick(durSamples[modelId]),
			pick(durLow[modelId]),
			pick(durHigh[modelId]),
			pick(obsLogDurations),
			0.1,
		);
		const dm =
			modelId === "6_PsiExactEngine"
				? undefined
				: evaluateDieboldMarianoAndWilcoxon(
						scored.map(i => (preds[modelId][i]! - outcomes[i]!) ** 2),
						engineLosses,
					);
		models[modelId] = {
			modelId,
			BS: murphy.BS,
			REL: murphy.REL,
			RES: murphy.RES,
			UNC: murphy.UNC,
			BSS: murphy.BSS,
			ECE: murphy.ECE,
			LogS: murphy.LogS,
			CRPS: durEval.CRPS,
			Winkler90: durEval.Winkler90,
			Cov90: durEval.Cov90,
			Regret: computeDecisionRegret(f, scoredOutcomes),
			DM_HLN: dm?.DM_HLN ?? null,
			dmPValue: dm?.dmPValue ?? null,
			wilcoxonZ: dm?.wilcoxonZ ?? null,
			wilcoxonPValue: dm?.wilcoxonPValue ?? null,
		};
	}
	const engine = models["6_PsiExactEngine"];
	const engineBeatsAll = modelOrder.every(id => {
		if (id === "6_PsiExactEngine") return true;
		const m = models[id];
		return engine.BS < m.BS && m.DM_HLN !== null && m.DM_HLN > 0 && m.dmPValue !== null && m.dmPValue < 0.05;
	});

	return {
		scenarioCount: n,
		scoredCount: scored.length,
		engineRunsOk,
		foldCount,
		simpsonParadox: computePearlBackdoorDeconfoundedEffect(scenarios),
		models,
		modelOrder,
		bestModelId: engineBeatsAll ? "6_PsiExactEngine" : null,
		fixtureProvenance: "UNCHECKED",
		executionTimeMs: round4(Math.max(0.1, performance.now() - t0)),
	};
}

/**
 * Render the benchmark table, the backdoor-adjustment check and the fixture provenance for TUI/CLI.
 */
export function renderPsiBenchmarkReportTerminal(report: PsiRealWorldBenchmarkReport): string {
	const sp = report.simpsonParadox;
	const signed = (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(4)}`;
	const lines: string[] = [
		`╭─ Ψ PSI BENCHMARK · N=${report.scenarioCount} (scored ${report.scoredCount}) · ${report.foldCount}-fold out-of-sample · ${report.executionTimeMs.toFixed(1)}ms ─╮`,
		`│ Fixture provenance: ${report.fixtureProvenance} (no generator committed; placeholder prompts; long durations may be censored open tickets)`,
		`│ Backdoor check (strata: source): Δ_obs = P(Y=1|C=1)-P(Y=1|C=0) = ${signed(sp.observationalDiff)} vs Δ_do = ${signed(sp.pearlBackdoorDiff)} · sign flip (Simpson): ${sp.simpsonParadoxDetected ? "yes" : "no"}`,
		`├─ MODEL                        │     BS │    REL │    RES │    BSS │   LogS │    ECE │   CRPS │ Wink90 │ Cov90 │ Regret │ DM vs 6 │  DM p  ┤`,
	];
	for (const modelId of report.modelOrder) {
		const m = report.models[modelId];
		const dmStr = m.DM_HLN === null ? "      —" : m.DM_HLN.toFixed(2).padStart(7);
		const pStr = m.dmPValue === null ? "     —" : m.dmPValue.toExponential(1).padStart(6);
		lines.push(
			`│ ${modelId.padEnd(29)} │ ${m.BS.toFixed(4)} │ ${m.REL.toFixed(4)} │ ${m.RES.toFixed(4)} │ ${m.BSS >= 0 ? "+" : ""}${m.BSS.toFixed(3)} │ ${m.LogS.toFixed(4)} │ ${m.ECE.toFixed(4)} │ ${m.CRPS.toFixed(4)} │ ${m.Winkler90.toFixed(2).padStart(6)} │ ${m.Cov90.toFixed(3)} │ ${m.Regret.toFixed(2).padStart(6)} │ ${dmStr} │ ${pStr} │`,
		);
	}
	const engine = report.models["6_PsiExactEngine"];
	const notBetter = report.modelOrder.filter(id => {
		if (id === "6_PsiExactEngine") return false;
		const m = report.models[id];
		return !(engine.BS < m.BS && (m.DM_HLN ?? 0) > 0 && (m.dmPValue ?? 1) < 0.05);
	});
	lines.push(
		report.bestModelId
			? `│ Best: ${report.bestModelId} (lower BS and DM p<0.05 against every baseline)`
			: `│ Best: none — 6_PsiExactEngine is not significantly better than ${notBetter.join(", ")}`,
		"│ Model 6 = exact engine on a one-node model grounded on training-fold cell outcomes; the fixture has no per-clause data, so the clause DAG is not evaluated.",
		"│ Duration intervals: models 1–5 normal-assumption mu±1.645·sd; model 6 split-conformal (held-out half of each training fold). Cov90 is the observed coverage.",
		`╰${"─".repeat(130)}╯`,
	);
	return lines.join("\n");
}
