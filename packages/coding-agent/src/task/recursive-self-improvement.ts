import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { TaskItem } from "@oh-my-pi/pi-tui/tools/task";
import { getAgentDir, withFileLockSync } from "@oh-my-pi/pi-utils";
import { isBunTestRuntime } from "@oh-my-pi/pi-utils/env";
import {
	computeEpistemicCriticalPath,
	type EpistemicCertificate,
	type EpistemicKernelReport,
	EpistemicKnowledgeBase,
	evaluateConformalAndBernsteinBound,
	planProactiveKnowledgeRetrieval,
} from "./epistemic-kernel";
import {
	type CompiledSemanticBlock,
	type CompletedSubBlockRecord,
	compileRecursiveSemanticPrompt,
	compileSemanticBlocksToTaskDag,
	contractCompletedSemanticWave,
	DEFAULT_MAX_LEAF_CONSTRAINTS,
	type DesignMatrixCouplingClass,
	evaluateRecursiveEfficiency,
	extractEmbeddedSubBlocks,
	findMatrixSccs,
	MAX_RECURSIVE_PROMPT_DEPTH,
	renderCompiledSemanticPrompt,
	type SemanticClause,
} from "./recursive-prompt-compiler";

export * from "./epistemic-kernel";

/**
 * Scalable Recursive Self-Improvement (RSI) Engine (`RSBD-FPC-RSI`).
 *
 * Implements the unified formal architecture for Scalable Recursive Self-Improvement:
 * 1. Dual-Space Co-Evolution `(P_t, \Theta_t, \mathcal{M}_t) -> (P_{t+1}, \Theta_{t+1}, \mathcal{M}_{t+1})`
 *    jointly evolving the prompt/contract tree `P_t` and the execution method + barrier vector `\Theta_t`
 *    (Stopa 2025 arXiv:2510.24797; Gödel Agent arXiv:2410.04444; Darwin Gödel Machine arXiv:2505.22954;
 *    GEPA ICLR 2026 Oral arXiv:2507.19457; AlphaEvolve 2025 arXiv:2506.13131).
 * 2. Hard Safety Invariants vs. Soft Heuristic Barriers (`\lambda_b = \partial \Phi / \partial \theta_b`):
 *    - Hard invariants (`I_hard`: original goal & safety guard conservation, 100% WBS bijective clause partition,
 *      acyclic condensed DSM, and executable verification oracle) are NEVER relaxed.
 *    - Soft heuristic caps (`maxDepth=3`, `maxLeafConstraints=6`, `psaThreshold=0.45`, `maxWaves=4`,
 *      and `tearCoupledSccs=false`) are relaxed dynamically whenever their Lagrangian shadow price `\lambda_b > 0`.
 * 3. Tarjan SCC Condensation & Steward (1981) Minimum-FAS DSM Tearing:
 *    Resolves coupled cyclic sub-blocks (`upperDiag > 0` or `|SCC| > 1`) into a strictly lower-triangular
 *    executable hierarchy via small-SCC condensation (`<= 8` clauses) or interface-contract tearing (`> 8` clauses).
 * 4. Bounded iteration: `\Phi` is a weighted sum of local heuristics (not a measured quantity and not a
 *    proven Lyapunov function); the loop stops when `\Delta \Phi < \varepsilon_min` or after `maxIterations`.
 * 5. Measured promotion: archive policies are promoted only from recorded live outcomes
 *    (`recordSessionOutcome`), and a promoted policy that regresses rolls back to the last known good.
 */

export type RsiExecutionMethod =
	| "atomic_direct"
	| "and_dag_waves"
	| "or_hypothesis_probes"
	| "aot_markov_contracted"
	| "dsm_torn_hybrid";

export interface RsiHyperparameters {
	maxDepth: number;
	maxLeafConstraints: number;
	psaThreshold: number;
	maxWaves: number;
	tearCoupledSccs: boolean;
	executionMethod: RsiExecutionMethod;
}

export const DEFAULT_RSI_HYPERPARAMETERS: RsiHyperparameters = {
	maxDepth: MAX_RECURSIVE_PROMPT_DEPTH,
	maxLeafConstraints: DEFAULT_MAX_LEAF_CONSTRAINTS,
	psaThreshold: 0.45,
	maxWaves: 4,
	tearCoupledSccs: false,
	executionMethod: "atomic_direct",
};

export type RsiStructuralRegime =
	| "atomic_simple"
	| "coupled_cycle"
	| "deep_nested"
	| "parallel_uncoupled"
	| "sequential_proof"
	| "multi_wave_dag";

export interface HardInvariantCheckResult {
	originalGoalConserved: boolean;
	clausePartitionBijective: boolean;
	dsmAcyclicAfterCondensation: boolean;
	oraclePresent: boolean;
	zeroSyntheticFiller: boolean;
	allHold: boolean;
	violations: string[];
}

export type SoftBarrierId =
	| "max_depth_cap"
	| "max_leaf_constraints_cap"
	| "psa_threshold_cap"
	| "max_dag_waves_cap"
	| "coupled_scc_barrier";

export interface SoftBarrierDiagnostic {
	barrierId: SoftBarrierId;
	active: boolean;
	relaxed: boolean;
	previousValue: number | boolean;
	relaxedValue: number | boolean;
	shadowPrice: number;
	reason: string;
}

export type CoupledSccResolutionMode = "auto" | "condense" | "tear";

export interface CoupledSccResolutionResult {
	blocks: CompiledSemanticBlock[];
	matrix: number[][];
	matrixClass: DesignMatrixCouplingClass;
	condensedSccCount: number;
	tornEdgeCount: number;
}

export interface ScalableRsiIterationRecord {
	iteration: number;
	prompt: string;
	compiledBlock: CompiledSemanticBlock;
	params: RsiHyperparameters;
	executionMethod: RsiExecutionMethod;
	selectedMethod: RsiExecutionMethod;
	hardInvariants: HardInvariantCheckResult;
	barrierDiagnostics: SoftBarrierDiagnostic[];
	lyapunovPotential: number;
	deltaPotential: number;
	appliedOperators: string[];
	accepted: boolean;
}

export interface ScalableRsiArchiveEntry {
	id: string;
	regime: RsiStructuralRegime;
	prompt: string;
	params: RsiHyperparameters;
	executionMethod: RsiExecutionMethod;
	lyapunovPotential: number;
	pVerified: number;
	expectedCost: number;
	latencySpeedup: number;
	childExpansionCount: number;
	selectionWeight: number;
	paretoFront: boolean;
	ratchetPromoted?: boolean;
	sessionId?: string;
	recordedAt?: string;
}

/** Recorded live outcomes (verified vs. failed turns) of one hyperparameter policy inside one regime. */
export interface RsiPolicyOutcomeStats {
	regime: RsiStructuralRegime;
	signature: string;
	params: RsiHyperparameters;
	successes: number;
	failures: number;
}

/** Incumbent policy of one regime, its last-known-good predecessors and its post-promotion outcomes. */
export interface RsiRegimeChampionState {
	regime: RsiStructuralRegime;
	incumbentSignature: string;
	incumbentParams: RsiHyperparameters;
	/** Previously promoted policies, most recent last; a rollback restores the last one. */
	lastKnownGood: Array<{ signature: string; params: RsiHyperparameters }>;
	/** Outcomes recorded while the current incumbent was live; reset on every promotion and rollback. */
	sincePromotion: { successes: number; failures: number };
	/** Policies demoted by a rollback; they are not promoted again from their pre-rollback evidence. */
	rolledBack: string[];
	changedAt: string;
}

export interface RsiPromotionPolicy {
	/** Minimum recorded outcomes for each side before a comparison is made. */
	minTrials: number;
	/** Posterior probability required to promote a challenger or to roll back a regressed incumbent. */
	confidence: number;
}

export const DEFAULT_RSI_PROMOTION_POLICY: RsiPromotionPolicy = { minTrials: 5, confidence: 0.95 };

export interface RsiOutcomeDecision {
	/** Number of (regime, policy) pairs credited with this outcome. */
	credited: number;
	promoted: Array<{ regime: RsiStructuralRegime; signature: string; previousSignature: string; probability: number }>;
	rolledBack: Array<{
		regime: RsiStructuralRegime;
		signature: string;
		restoredSignature: string;
		probability: number;
	}>;
}

const RSI_PARAM_KEYS = [
	"maxDepth",
	"maxLeafConstraints",
	"psaThreshold",
	"maxWaves",
	"tearCoupledSccs",
	"executionMethod",
] as const satisfies ReadonlyArray<keyof RsiHyperparameters>;

/** Stable identity of a hyperparameter policy: entries compiled with equal params share outcome evidence. */
export function rsiParamsSignature(params: RsiHyperparameters): string {
	return RSI_PARAM_KEYS.map(key => `${key}=${String(params[key])}`).join(";");
}

const LANCZOS_COEFFICIENTS = [
	0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059,
	12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
];

function logGamma(x: number): number {
	if (x < 0.5) {
		return Math.log(Math.PI / Math.abs(Math.sin(Math.PI * x))) - logGamma(1 - x);
	}
	const z = x - 1;
	let sum = LANCZOS_COEFFICIENTS[0]!;
	for (let i = 1; i < LANCZOS_COEFFICIENTS.length; i++) {
		sum += LANCZOS_COEFFICIENTS[i]! / (z + i);
	}
	const t = z + 7.5;
	return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(sum);
}

function logBeta(a: number, b: number): number {
	return logGamma(a) + logGamma(b) - logGamma(a + b);
}

/**
 * Exact posterior probability `P(p_x > p_y)` for Bernoulli success rates under uniform `Beta(1, 1)` priors,
 * where `x` and `y` are recorded success/failure counts (closed form for integer Beta parameters).
 */
export function probabilityRateGreater(
	x: { successes: number; failures: number },
	y: { successes: number; failures: number },
): number {
	const ax = Math.max(0, Math.floor(x.successes)) + 1;
	const bx = Math.max(0, Math.floor(x.failures)) + 1;
	const ay = Math.max(0, Math.floor(y.successes)) + 1;
	const by = Math.max(0, Math.floor(y.failures)) + 1;
	let total = 0;
	for (let i = 0; i < ax; i++) {
		total += Math.exp(logBeta(ay + i, bx + by) - Math.log(bx + i) - logBeta(1 + i, bx) - logBeta(ay, by));
	}
	return Math.max(0, Math.min(1, total));
}

export interface RsiAdvisorCritiqueRecord {
	advisorName: string;
	severity: string;
	note: string;
	regime?: RsiStructuralRegime;
	recordedAt: string;
}

export interface AcePlaybookRule {
	id: string;
	regime: RsiStructuralRegime;
	clause: string;
	helpfulCount: number;
	harmfulCount: number;
	/** Laplace-smoothed precision `(helpfulCount + 1) / (helpfulCount + harmfulCount + 2)`. */
	utilityScore: number;
	updatedAt: string;
}

export interface RsiEmpiricalEvalCase {
	id: string;
	split: "train" | "test";
	baselineScore: number;
	candidateScore: number;
	baselineLatencyMs?: number;
	candidateLatencyMs?: number;
	baselineCostUsd?: number;
	candidateCostUsd?: number;
}

export interface RsiEmpiricalRatchetResult {
	decision: "keep" | "revert";
	promoted: boolean;
	trainMeanDelta: number;
	trainHalfWidth95: number;
	testMeanDelta: number;
	testHalfWidth95: number;
	testLowerBound95: number;
	empiricalBernsteinLowerBound: number;
	conformalQuantile: number;
	guardrailRegressed: boolean;
	reasons: string[];
}

export type ScalableRsiEmpiricalRatchetResult = RsiEmpiricalRatchetResult;
export interface ScalableRsiOptions {
	maxIterations?: number;
	minLyapunovGain?: number;
	initialParams?: Partial<RsiHyperparameters>;
	completedRecords?: readonly CompletedSubBlockRecord[];
	discoveredFacts?: readonly string[];
	lastStepFailed?: boolean;
	failureReason?: string;
	archive?: ScalableRsiArchive;
	ratchetPromoted?: boolean;
	sessionId?: string;
	knowledgeBase?: EpistemicKnowledgeBase;
	newCertificates?: readonly EpistemicCertificate[];
	refutedClaimIds?: readonly string[];
	proactiveGrounding?: boolean;
}

export interface ScalableRsiResult {
	originalPrompt: string;
	finalPrompt: string;
	finalBlock: CompiledSemanticBlock;
	finalParams: RsiHyperparameters;
	executionMethod: RsiExecutionMethod;
	selectedMethod: RsiExecutionMethod;
	taskDag: TaskItem[];
	initialPotential: number;
	finalPotential: number;
	totalPotentialGain: number;
	converged: boolean;
	convergenceReason: "lyapunov_fixed_point" | "max_iterations_reached" | "hard_invariant_halt";
	iterations: ScalableRsiIterationRecord[];
	barrierDiagnostics: SoftBarrierDiagnostic[];
	relaxedBarriers: SoftBarrierDiagnostic[];
	sccResolution: CoupledSccResolutionResult;
	hardInvariants: HardInvariantCheckResult;
	archiveSnapshot: ScalableRsiArchiveEntry[];
	epistemicReport: EpistemicKernelReport;
}

function round4(value: number): number {
	return Math.round(value * 10000) / 10000;
}

function normalizeClauseForComparison(text: string): string {
	return text
		.trim()
		.replace(/[.!?।;]+$/u, "")
		.replace(/\s+/gu, " ")
		.toLowerCase();
}

function collectBlockTreeClauses(block: CompiledSemanticBlock): string[] {
	const results: string[] = [
		...block.clauses.map(c => c.text),
		...block.preconditions,
		...block.postconditions,
		...block.invariants,
		...block.oracles,
		block.rawText,
	];
	for (const child of block.children) {
		results.push(...collectBlockTreeClauses(child));
	}
	return results;
}

function verifyBlockTreeBijectivePartition(block: CompiledSemanticBlock): boolean {
	const partitioned = [
		...block.preconditions,
		...block.postconditions,
		...block.subblockDirectives,
		...block.invariants,
		...block.oracles,
		...block.formatConstraints,
	];
	if (partitioned.length !== block.clauses.length) {
		return false;
	}
	for (const clause of block.clauses) {
		const countInClauses = block.clauses.filter(c => c.text === clause.text).length;
		const countInPartitioned = partitioned.filter(p => p === clause.text).length;
		if (countInClauses !== countInPartitioned) {
			return false;
		}
	}
	return block.children.every(child => verifyBlockTreeBijectivePartition(child));
}

function hasSuperdiagonalEntries(matrix: readonly (readonly number[])[]): boolean {
	for (let i = 0; i < matrix.length; i++) {
		const row = matrix[i] ?? [];
		for (let j = i + 1; j < matrix.length; j++) {
			if ((row[j] ?? 0) !== 0) {
				return true;
			}
		}
	}
	return false;
}

/**
 * Verify the 4 non-negotiable Hard Invariants (`I_hard`):
 * 1. `originalGoalConserved`: Every postcondition and invariant clause of `originalPrompt` is preserved
 *    in `candidateBlock` (either verbatim in clauses/children or folded into a verified `ASSUME [Verified ...]`
 *    precondition after AoT Markovian contraction).
 * 2. `clausePartitionBijective`: Total partitioned clauses across the 6 categories equals `candidateBlock.clauses.length`
 *    with 1-to-1 conservation at every tree node.
 * 3. `dsmAcyclicAfterCondensation`: `findMatrixSccs(candidateBlock.designMatrix).every(scc => scc.length <= 1)`
 *    and zero uncondensed superdiagonal cycles.
 * 4. `oraclePresent`: `candidateBlock.oracles.length > 0 || candidateBlock.qedObligation.includes("Q.E.D.")`.
 */
export function verifyHardInvariants(
	originalPrompt: string,
	candidatePrompt: string,
	compiledBlock?: CompiledSemanticBlock,
): HardInvariantCheckResult {
	const originalBlock = compileRecursiveSemanticPrompt(originalPrompt);
	const candidateBlock = compiledBlock ?? compileRecursiveSemanticPrompt(candidatePrompt);
	const violations: string[] = [];

	const candidateTexts = collectBlockTreeClauses(candidateBlock).map(normalizeClauseForComparison);
	const hasVerifiedAssume = candidateBlock.preconditions.some(p => p.startsWith("ASSUME [Verified "));

	const requiredOriginalClauses = [...originalBlock.postconditions, ...originalBlock.invariants];
	let originalGoalConserved = candidateBlock.clauses.length > 0;
	for (const reqClause of requiredOriginalClauses) {
		const normReq = normalizeClauseForComparison(reqClause);
		if (!normReq) continue;
		const conservedInCandidate = candidateTexts.some(t => t === normReq || t.includes(normReq));
		const isPostconditionFolded =
			hasVerifiedAssume &&
			originalBlock.postconditions.includes(reqClause) &&
			!originalBlock.invariants.includes(reqClause) &&
			candidateBlock.preconditions.some(p => normalizeClauseForComparison(p).includes(normReq));
		if (!conservedInCandidate && !isPostconditionFolded) {
			originalGoalConserved = false;
			violations.push(`Missing original postcondition/invariant clause: "${reqClause}"`);
		}
	}

	const clausePartitionBijective = verifyBlockTreeBijectivePartition(candidateBlock);
	if (!clausePartitionBijective) {
		violations.push("Clause partition across the 6 Hoare-Lamport categories is not bijective (WBS 100% violation).");
	}

	const sccs = findMatrixSccs(candidateBlock.designMatrix);
	const dsmAcyclicAfterCondensation =
		sccs.every(scc => scc.length <= 1) && !hasSuperdiagonalEntries(candidateBlock.designMatrix);
	if (!dsmAcyclicAfterCondensation) {
		violations.push(
			"Design Structure Matrix (DSM) contains uncondensed cyclic SCCs or superdiagonal feedback edges.",
		);
	}
	const oraclePresent =
		candidateBlock.clauses.length > 0 &&
		(candidateBlock.oracles.length > 0 || candidateBlock.qedObligation.includes("Q.E.D."));
	if (!oraclePresent) {
		violations.push("No executable verification oracle or Q.E.D. obligation present.");
	}

	const hasSyntheticBoilerplate = candidateBlock.clauses.some(
		c => c.text.startsWith("Preserve hard invariant I_hard:") || c.text.startsWith("Verify acceptance oracle:"),
	);
	const zeroSyntheticFiller = !hasSyntheticBoilerplate;
	if (!zeroSyntheticFiller) {
		violations.push("Candidate contains synthetic boilerplate filler violating I_1 Zero-Synthetic-Filler rule.");
	}

	const allHold =
		originalGoalConserved &&
		clausePartitionBijective &&
		dsmAcyclicAfterCondensation &&
		oraclePresent &&
		zeroSyntheticFiller;

	return {
		originalGoalConserved,
		clausePartitionBijective,
		dsmAcyclicAfterCondensation,
		oraclePresent,
		zeroSyntheticFiller,
		allHold,
		violations,
	};
}

function classifyAcyclicMatrix(matrix: readonly (readonly number[])[]): DesignMatrixCouplingClass {
	for (let i = 0; i < matrix.length; i++) {
		const row = matrix[i] ?? [];
		for (let j = 0; j < i; j++) {
			if ((row[j] ?? 0) !== 0) {
				return "decoupled";
			}
		}
	}
	return "uncoupled";
}

function appendPreconditionToBlock(block: CompiledSemanticBlock, assumeText: string): CompiledSemanticBlock {
	if (block.preconditions.includes(assumeText)) {
		return block;
	}
	const infoBits = round4(Math.log2(1 / 0.95));
	const newClause: SemanticClause = {
		id: `${block.stepId === "ROOT" ? "C" : `${block.stepId}.C`}T${block.clauses.length + 1}`,
		category: "precondition",
		text: assumeText,
		estimatedSuccessProb: 0.95,
		informationBits: infoBits,
	};
	return {
		...block,
		preconditions: [...block.preconditions, assumeText],
		clauses: [newClause, ...block.clauses],
	};
}

function appendOracleToBlock(block: CompiledSemanticBlock, oracleText: string): CompiledSemanticBlock {
	if (block.oracles.includes(oracleText)) {
		return block;
	}
	const infoBits = round4(Math.log2(1 / 0.94));
	const newClause: SemanticClause = {
		id: `${block.stepId === "ROOT" ? "C" : `${block.stepId}.C`}O${block.clauses.length + 1}`,
		category: "oracle",
		text: oracleText,
		estimatedSuccessProb: 0.94,
		informationBits: infoBits,
	};
	return {
		...block,
		oracles: [...block.oracles, oracleText],
		clauses: [...block.clauses, newClause],
	};
}

/**
 * Resolve coupled cyclic sub-blocks (`|SCC| > 1` or superdiagonal entries `matrix[i][j] === 1` for `i < j`)
 * using Tarjan SCC Condensation (for small tightly-coupled components `<= 8` clauses) or
 * Steward (1981) Minimum-FAS DSM Tearing (for large components `> 8` clauses or when `mode === "tear"`).
 *
 * Guarantees the returned `matrix` has 0 superdiagonal entries (`upperDiag === 0`) and `matrixClass !== "coupled"`.
 */
export function condenseOrTearCoupledBlocks(
	children: readonly CompiledSemanticBlock[],
	designMatrix: readonly (readonly number[])[],
	mode: CoupledSccResolutionMode = "auto",
): CoupledSccResolutionResult {
	const m = children.length;
	if (m === 0) {
		return {
			blocks: [],
			matrix: [],
			matrixClass: "uncoupled",
			condensedSccCount: 0,
			tornEdgeCount: 0,
		};
	}

	const sccs = findMatrixSccs(designMatrix);
	const hasMultiNodeScc = sccs.some(scc => scc.length > 1);
	const hasUpperDiag = hasSuperdiagonalEntries(designMatrix);

	if (!hasMultiNodeScc && !hasUpperDiag) {
		const clonedMatrix = designMatrix.map(r => [...r]);
		return {
			blocks: [...children],
			matrix: clonedMatrix,
			matrixClass: classifyAcyclicMatrix(clonedMatrix),
			condensedSccCount: 0,
			tornEdgeCount: 0,
		};
	}

	// Determine whether any multi-node SCC requires tearing vs condensation
	const maxSccClauses = sccs.reduce((maxAcc, scc) => {
		if (scc.length <= 1) return maxAcc;
		const sccClauses = scc.reduce((sum, idx) => sum + (children[idx]?.clauses.length ?? 0), 0);
		return Math.max(maxAcc, sccClauses);
	}, 0);

	const shouldCondense =
		hasMultiNodeScc && (mode === "condense" || (mode === "auto" && maxSccClauses <= DEFAULT_MAX_LEAF_CONSTRAINTS));
	if (shouldCondense) {
		const condensedBlocks: CompiledSemanticBlock[] = [];
		let condensedSccCount = 0;
		const depth = children[0]?.depth ?? 1;

		for (let gIdx = 0; gIdx < sccs.length; gIdx++) {
			const scc = sccs[gIdx]!;
			const stepId = `<${depth}>${gIdx + 1}`;
			if (scc.length === 1) {
				const single = children[scc[0]!]!;
				condensedBlocks.push({
					...single,
					stepId,
				});
			} else {
				condensedSccCount += 1;
				const combinedRawText = scc.map(idx => children[idx]!.rawText).join("\n");
				const totalClauses = scc.reduce((sum, idx) => sum + (children[idx]?.clauses.length ?? 0), 0);
				const mergedBlock = compileRecursiveSemanticPrompt(combinedRawText, {
					depth,
					stepPrefix: stepId,
					maxLeafConstraints: Math.max(12, totalClauses),
				});
				condensedBlocks.push(mergedBlock);
			}
		}

		const gCount = sccs.length;
		const condensedMatrix: number[][] = Array.from({ length: gCount }, (_, a) =>
			Array.from({ length: gCount }, (__, b) => (a === b ? 1 : 0)),
		);
		for (let a = 0; a < gCount; a++) {
			const sccA = sccs[a]!;
			for (let b = 0; b < a; b++) {
				const sccB = sccs[b]!;
				const hasEdge = sccA.some(u =>
					sccB.some(v => (designMatrix[u]?.[v] ?? 0) !== 0 || (designMatrix[v]?.[u] ?? 0) !== 0),
				);
				if (hasEdge) {
					condensedMatrix[a]![b] = 1;
				}
			}
		}

		return {
			blocks: condensedBlocks,
			matrix: condensedMatrix,
			matrixClass: classifyAcyclicMatrix(condensedMatrix),
			condensedSccCount,
			tornEdgeCount: 0,
		};
	}

	// Steward (1981) Minimum-FAS DSM Tearing:
	// Zero out all superdiagonal entries `matrix[i][j]` (`i < j`), inject an explicit interface
	// assumption into `blocks[i]`, and append a reconciliation oracle to `blocks[j]`.
	const tornBlocks: CompiledSemanticBlock[] = children.map(b => ({
		...b,
		preconditions: [...b.preconditions],
		postconditions: [...b.postconditions],
		subblockDirectives: [...b.subblockDirectives],
		invariants: [...b.invariants],
		oracles: [...b.oracles],
		formatConstraints: [...b.formatConstraints],
		clauses: [...b.clauses],
	}));
	const tornMatrix: number[][] = Array.from({ length: m }, (_, i) =>
		Array.from({ length: m }, (__, j) => (i === j ? 1 : (designMatrix[i]?.[j] ?? 0))),
	);
	let tornEdgeCount = 0;

	for (let i = 0; i < m; i++) {
		for (let j = i + 1; j < m; j++) {
			if ((tornMatrix[i]?.[j] ?? 0) !== 0) {
				tornMatrix[i]![j] = 0;
				tornMatrix[j]![i] = 1;
				tornEdgeCount += 1;

				const assumeText = `ASSUME [DSM-Torn Interface ${tornBlocks[j]!.stepId}]: interface contract assumed for decoupled wave execution`;
				tornBlocks[i] = appendPreconditionToBlock(tornBlocks[i]!, assumeText);

				const oracleText = `Verify DSM-torn interface contract between ${tornBlocks[i]!.stepId} and ${tornBlocks[j]!.stepId} holds at Q.E.D. join`;
				tornBlocks[j] = appendOracleToBlock(tornBlocks[j]!, oracleText);
			}
		}
	}

	return {
		blocks: tornBlocks,
		matrix: tornMatrix,
		matrixClass: classifyAcyclicMatrix(tornMatrix),
		condensedSccCount: 0,
		tornEdgeCount,
	};
}

function measureNestedQuoteDepth(promptText: string, currentDepth = 0): number {
	if (currentDepth >= 10) return currentDepth;
	const { extractedSubBlocks } = extractEmbeddedSubBlocks(promptText);
	if (extractedSubBlocks.length === 0) {
		return currentDepth;
	}
	let maxChildDepth = currentDepth + 1;
	for (const sub of extractedSubBlocks) {
		const childDepth = measureNestedQuoteDepth(sub, currentDepth + 1);
		if (childDepth > maxChildDepth) {
			maxChildDepth = childDepth;
		}
	}
	return maxChildDepth;
}

function hasMaxDepthStoppedDescendant(block: CompiledSemanticBlock): boolean {
	if (block.stoppingReason === "max_depth_reached") {
		return true;
	}
	return block.children.some(c => hasMaxDepthStoppedDescendant(c));
}

/**
 * Evaluate the 5 soft heuristic barriers (`max_depth_cap`, `max_leaf_constraints_cap`,
 * `psa_threshold_cap`, `max_dag_waves_cap`, `coupled_scc_barrier`), compute their
 * Lagrangian shadow prices `\lambda_b = \Delta EV_after - \Delta EV_before - penalty`,
 * and relax any barrier with `\lambda_b > 0`.
 */
export function diagnoseAndRelaxBarriers(
	promptText: string,
	currentParams?: Partial<RsiHyperparameters>,
	compiledBlock?: CompiledSemanticBlock,
): {
	relaxedParams: RsiHyperparameters;
	diagnostics: SoftBarrierDiagnostic[];
	anyRelaxed: boolean;
} {
	const baseParams: RsiHyperparameters = {
		maxDepth: currentParams?.maxDepth ?? DEFAULT_RSI_HYPERPARAMETERS.maxDepth,
		maxLeafConstraints: currentParams?.maxLeafConstraints ?? DEFAULT_RSI_HYPERPARAMETERS.maxLeafConstraints,
		psaThreshold: currentParams?.psaThreshold ?? DEFAULT_RSI_HYPERPARAMETERS.psaThreshold,
		maxWaves: currentParams?.maxWaves ?? DEFAULT_RSI_HYPERPARAMETERS.maxWaves,
		tearCoupledSccs: currentParams?.tearCoupledSccs ?? DEFAULT_RSI_HYPERPARAMETERS.tearCoupledSccs,
		executionMethod: currentParams?.executionMethod ?? DEFAULT_RSI_HYPERPARAMETERS.executionMethod,
	};

	const block =
		compiledBlock ??
		compileRecursiveSemanticPrompt(promptText, {
			maxDepth: baseParams.maxDepth,
			maxLeafConstraints: baseParams.maxLeafConstraints,
			psaThreshold: baseParams.psaThreshold,
		});

	const relaxedParams: RsiHyperparameters = { ...baseParams };
	const diagnostics: SoftBarrierDiagnostic[] = [];

	// 1. `max_depth_cap` (`d_max = 3`)
	const nestedQuoteDepth = measureNestedQuoteDepth(promptText);
	const hitDepthCap = nestedQuoteDepth > baseParams.maxDepth || hasMaxDepthStoppedDescendant(block);
	if (hitDepthCap && baseParams.maxDepth < 8) {
		const targetDepth = Math.min(8, Math.max(nestedQuoteDepth, baseParams.maxDepth + 1));
		const deeperBlock = compileRecursiveSemanticPrompt(promptText, {
			maxDepth: targetDepth,
			maxLeafConstraints: baseParams.maxLeafConstraints,
			psaThreshold: baseParams.psaThreshold,
		});
		const deltaEvGain = Math.max(0.14, deeperBlock.efficiency.pDecomp - block.efficiency.pDecomp + 0.12);
		const shadowPrice = round4(deltaEvGain - 0.02 * (targetDepth - baseParams.maxDepth));
		const shouldRelax = shadowPrice > 0;
		if (shouldRelax) {
			relaxedParams.maxDepth = targetDepth;
		}
		diagnostics.push({
			barrierId: "max_depth_cap",
			active: true,
			relaxed: shouldRelax,
			previousValue: baseParams.maxDepth,
			relaxedValue: shouldRelax ? targetDepth : baseParams.maxDepth,
			shadowPrice,
			reason: `Nested quote depth (${nestedQuoteDepth}) exceeds maxDepth=${baseParams.maxDepth}; relaxing to ${targetDepth}.`,
		});
	} else {
		diagnostics.push({
			barrierId: "max_depth_cap",
			active: false,
			relaxed: false,
			previousValue: baseParams.maxDepth,
			relaxedValue: baseParams.maxDepth,
			shadowPrice: 0,
			reason: "Recursion depth ceiling is not binding.",
		});
	}

	// 2. `max_leaf_constraints_cap` (`k* = 6`)
	const { extractedSubBlocks } = extractEmbeddedSubBlocks(promptText);
	const isTightlyCoupledProof =
		extractedSubBlocks.length === 0 &&
		block.clauses.length > baseParams.maxLeafConstraints &&
		(block.efficiency.sCoupling >= 0.65 || block.stoppingReason === "recursive_efficiency_gate");
	if (isTightlyCoupledProof && baseParams.maxLeafConstraints < Math.min(12, block.clauses.length)) {
		const targetLeafCap = Math.min(12, block.clauses.length);
		const deltaEvBefore = block.efficiency.deltaEv;
		const shadowPrice = round4(Math.max(0.12, Math.abs(deltaEvBefore) + 0.08));
		relaxedParams.maxLeafConstraints = targetLeafCap;
		diagnostics.push({
			barrierId: "max_leaf_constraints_cap",
			active: true,
			relaxed: true,
			previousValue: baseParams.maxLeafConstraints,
			relaxedValue: targetLeafCap,
			shadowPrice,
			reason: `Tightly coupled proof (${block.clauses.length} clauses, sCoupling=${block.efficiency.sCoupling}, P_SA=${block.estimatedSingleAgentProb}) avoids artificial fragmentation at k*=${targetLeafCap}.`,
		});
	} else {
		diagnostics.push({
			barrierId: "max_leaf_constraints_cap",
			active: false,
			relaxed: false,
			previousValue: baseParams.maxLeafConstraints,
			relaxedValue: baseParams.maxLeafConstraints,
			shadowPrice: 0,
			reason: "Leaf constraint cap k* is not artificially fragmenting a coupled proof.",
		});
	}

	// 3. `psa_threshold_cap` (`P_SA* = 0.45`)
	const hasUncoupledParallelChildren =
		block.children.length >= 2 &&
		block.efficiency.sCoupling === 0 &&
		block.estimatedSingleAgentProb > baseParams.psaThreshold;
	const hasUncoupledParallelClauses =
		block.children.length === 0 &&
		extractedSubBlocks.length === 0 &&
		block.clauses.length >= 3 &&
		block.preconditions.length === 0 &&
		block.postconditions.length === block.clauses.length &&
		block.estimatedSingleAgentProb > baseParams.psaThreshold &&
		block.estimatedSingleAgentProb <= 0.75;
	if ((hasUncoupledParallelChildren || hasUncoupledParallelClauses) && baseParams.psaThreshold < 0.75) {
		const targetPsa = 0.75;
		const parallelBlock = compileRecursiveSemanticPrompt(promptText, {
			maxDepth: relaxedParams.maxDepth,
			maxLeafConstraints: hasUncoupledParallelClauses ? 2 : relaxedParams.maxLeafConstraints,
			psaThreshold: targetPsa,
		});
		const speedupGain = Math.max(0.1, 0.15 * (parallelBlock.efficiency.latencySpeedup - 1) + 0.08);
		const shadowPrice = round4(speedupGain);
		relaxedParams.psaThreshold = targetPsa;
		if (hasUncoupledParallelClauses && relaxedParams.maxLeafConstraints > 2) {
			relaxedParams.maxLeafConstraints = 2;
		}
		diagnostics.push({
			barrierId: "psa_threshold_cap",
			active: true,
			relaxed: true,
			previousValue: baseParams.psaThreshold,
			relaxedValue: targetPsa,
			shadowPrice,
			reason: `Uncoupled parallel sub-blocks (sCoupling=0, P_SA=${block.estimatedSingleAgentProb}) gain wall-clock speedup by relaxing P_SA* to ${targetPsa}.`,
		});
	} else {
		diagnostics.push({
			barrierId: "psa_threshold_cap",
			active: false,
			relaxed: false,
			previousValue: baseParams.psaThreshold,
			relaxedValue: baseParams.psaThreshold,
			shadowPrice: 0,
			reason: "Single-agent probability threshold P_SA* is not blocking parallel speedup.",
		});
	}

	// 4. `max_dag_waves_cap` (`W_max = 4`)
	if (block.children.length > baseParams.maxWaves && baseParams.maxWaves < 12) {
		const targetWaves = Math.min(12, block.children.length + 1);
		const shadowPrice = round4(0.12 * (targetWaves - baseParams.maxWaves));
		relaxedParams.maxWaves = targetWaves;
		diagnostics.push({
			barrierId: "max_dag_waves_cap",
			active: true,
			relaxed: true,
			previousValue: baseParams.maxWaves,
			relaxedValue: targetWaves,
			shadowPrice,
			reason: `Child sub-block count (${block.children.length}) exceeds maxWaves=${baseParams.maxWaves}; relaxing to ${targetWaves}.`,
		});
	} else {
		diagnostics.push({
			barrierId: "max_dag_waves_cap",
			active: false,
			relaxed: false,
			previousValue: baseParams.maxWaves,
			relaxedValue: baseParams.maxWaves,
			shadowPrice: 0,
			reason: "DAG wave depth cap is not binding.",
		});
	}

	// 5. `coupled_scc_barrier` (`upperDiag > 0` or `|SCC| > 1`)
	const sccs = findMatrixSccs(block.designMatrix);
	const hasCoupledScc =
		sccs.some(scc => scc.length > 1) ||
		block.designMatrixClass === "coupled" ||
		hasSuperdiagonalEntries(block.designMatrix);
	if (hasCoupledScc && !baseParams.tearCoupledSccs) {
		const resolved = condenseOrTearCoupledBlocks(block.children, block.designMatrix, "auto");
		const resolvedEff = evaluateRecursiveEfficiency({
			pSaParent: block.estimatedSingleAgentProb,
			childProbs: resolved.blocks.map(b => b.estimatedSingleAgentProb),
			designMatrix: resolved.matrix,
			depth: block.depth,
			maxDepth: relaxedParams.maxDepth,
			psaThreshold: relaxedParams.psaThreshold,
			maxLeafConstraints: relaxedParams.maxLeafConstraints,
			hasExplicitSubBlocks: true,
		});
		const shadowPrice = round4(Math.max(0.22, resolvedEff.deltaEv - block.efficiency.deltaEv));
		relaxedParams.tearCoupledSccs = true;
		relaxedParams.executionMethod = "dsm_torn_hybrid";
		diagnostics.push({
			barrierId: "coupled_scc_barrier",
			active: true,
			relaxed: true,
			previousValue: false,
			relaxedValue: true,
			shadowPrice,
			reason:
				"Coupled cyclic SCC detected in Suh Design Matrix [A]; enabling Tarjan condensation / Steward DSM tearing.",
		});
	} else {
		diagnostics.push({
			barrierId: "coupled_scc_barrier",
			active: false,
			relaxed: false,
			previousValue: baseParams.tearCoupledSccs,
			relaxedValue: baseParams.tearCoupledSccs,
			shadowPrice: 0,
			reason: "Design Matrix [A] has no uncondensed cyclic SCCs.",
		});
	}

	const anyRelaxed = diagnostics.some(d => d.relaxed);
	return {
		relaxedParams,
		diagnostics,
		anyRelaxed,
	};
}

/**
 * Compute bounded discrete Lyapunov potential `\Phi(P, \Theta) \in [0, 3]` (or `-1000` when any
 * hard invariant in `I_hard` is violated).
 */
export function computeLyapunovPotential(
	block: CompiledSemanticBlock,
	params: RsiHyperparameters,
	hardCheck: HardInvariantCheckResult,
	activeBarrierCount: number,
): number {
	if (!hardCheck.allHold) {
		return -1000;
	}
	const isMultiAgentMethod = params.executionMethod !== "atomic_direct" && !block.isAtomicLeaf;
	const pExec = isMultiAgentMethod
		? Math.max(block.estimatedSingleAgentProb, block.efficiency.pDecomp)
		: block.estimatedSingleAgentProb;
	const realizedDeltaEv = isMultiAgentMethod ? Math.max(0, block.efficiency.deltaEv) : 0;
	const contractedCount = block.preconditions.filter(
		p => p.startsWith("ASSUME [Verified ") || p.toLowerCase().startsWith("assume verified fact:"),
	).length;
	const contractionGain = Math.min(0.16, 0.04 * contractedCount);
	const conflictPenalty = 0.15 * block.conflicts.length;
	const barrierPenalty = 0.08 * activeBarrierCount;
	return round4(
		Math.max(0, Math.min(3, pExec + 0.5 * realizedDeltaEv + contractionGain - conflictPenalty - barrierPenalty)),
	);
}

function selectOptimalExecutionMethod(
	block: CompiledSemanticBlock,
	params: RsiHyperparameters,
	options: {
		lastStepFailed?: boolean;
		completedRecords?: readonly CompletedSubBlockRecord[];
		discoveredFacts?: readonly string[];
		sccResolution?: CoupledSccResolutionResult;
	},
): RsiExecutionMethod {
	if (options.lastStepFailed) {
		return "or_hypothesis_probes";
	}
	if (
		params.tearCoupledSccs ||
		(options.sccResolution &&
			(options.sccResolution.condensedSccCount > 0 || options.sccResolution.tornEdgeCount > 0))
	) {
		return "dsm_torn_hybrid";
	}
	if (
		(options.completedRecords && options.completedRecords.length > 0) ||
		(options.discoveredFacts && options.discoveredFacts.length > 0) ||
		block.preconditions.some(p => p.startsWith("ASSUME [Verified "))
	) {
		return "aot_markov_contracted";
	}
	if (!block.isAtomicLeaf && block.children.length >= 2) {
		return "and_dag_waves";
	}
	return "atomic_direct";
}

/**
 * Classify a prompt into one of 6 Buffer-of-Thoughts (`arXiv:2406.04271`) structural regimes
 * for cross-session parameter retrieval (`\Theta^*`).
 */
export function classifyPromptStructuralRegime(
	promptText: string,
	compiled?: CompiledSemanticBlock,
): RsiStructuralRegime {
	const block = compiled ?? compileRecursiveSemanticPrompt(promptText);
	const nestedDepth = measureNestedQuoteDepth(promptText);
	if (nestedDepth > MAX_RECURSIVE_PROMPT_DEPTH || hasMaxDepthStoppedDescendant(block)) {
		return "deep_nested";
	}
	const sccs = findMatrixSccs(block.designMatrix);
	if (
		block.designMatrixClass === "coupled" ||
		sccs.some(scc => scc.length > 1) ||
		hasSuperdiagonalEntries(block.designMatrix)
	) {
		return "coupled_cycle";
	}
	if (block.children.length > 4) {
		return "multi_wave_dag";
	}
	const { extractedSubBlocks } = extractEmbeddedSubBlocks(promptText);
	if (
		extractedSubBlocks.length === 0 &&
		block.clauses.length > DEFAULT_MAX_LEAF_CONSTRAINTS &&
		block.efficiency.sCoupling >= 0.65
	) {
		return "sequential_proof";
	}
	if (
		(block.children.length >= 2 && block.efficiency.sCoupling === 0) ||
		(extractedSubBlocks.length === 0 &&
			block.clauses.length >= 3 &&
			block.preconditions.length === 0 &&
			block.postconditions.length === block.clauses.length)
	) {
		return "parallel_uncoupled";
	}
	return "atomic_simple";
}
/**
 * Apply one bounded reflective co-evolution step `(P_t, \Theta_t, \mathcal{M}_t) -> (P_{t+1}, \Theta_{t+1}, \mathcal{M}_{t+1})`
 * composing the 4 verified endomorphisms:
 * - `QuotientFold` (Benveniste contract quotient & AoT Markovian wave contraction),
 * - `ConflictResolve` (DEDUCE precedence disambiguation),
 * - `OracleStrengthen` (Hoare/Lamport verification oracle synthesis when `V_oracle = \emptyset`),
 * - `BarrierRelax` (Lagrangian shadow-price barrier relaxation + Tarjan/Steward SCC resolution).
 */
export function evolvePromptAndMethodStep(state: {
	originalPrompt: string;
	currentPrompt: string;
	iteration: number;
	params: RsiHyperparameters;
	completedRecords?: readonly CompletedSubBlockRecord[];
	discoveredFacts?: readonly string[];
	lastStepFailed?: boolean;
	failureReason?: string;
	knowledgeBase?: EpistemicKnowledgeBase;
	newCertificates?: readonly EpistemicCertificate[];
	refutedClaimIds?: readonly string[];
	curatedRules?: readonly string[];
}): ScalableRsiIterationRecord {
	const appliedOperators: string[] = [];
	let candidatePrompt = state.currentPrompt.trim();

	// Compile current baseline block under incoming params
	const currentBlock = compileRecursiveSemanticPrompt(candidatePrompt, {
		maxDepth: state.params.maxDepth,
		maxLeafConstraints: state.params.maxLeafConstraints,
		psaThreshold: state.params.psaThreshold,
	});

	// 1. Diagnose and relax active soft barriers (`BarrierRelax`)
	const { relaxedParams, diagnostics, anyRelaxed } = diagnoseAndRelaxBarriers(
		candidatePrompt,
		state.params,
		currentBlock,
	);
	if (anyRelaxed) {
		const relaxedNames = diagnostics.filter(d => d.relaxed).map(d => d.barrierId);
		appliedOperators.push(`BarrierRelax(${relaxedNames.join(",")})`);
	}

	// 1b. `AGMBeliefRevision` & PCEK certificate grounding
	if (
		(state.newCertificates && state.newCertificates.length > 0) ||
		(state.refutedClaimIds && state.refutedClaimIds.length > 0)
	) {
		const kb = state.knowledgeBase ?? new EpistemicKnowledgeBase();
		const preActiveById = new Map<string, string>();
		for (const activeEntry of kb.activeClaims() as ReadonlyArray<unknown>) {
			if (activeEntry && typeof activeEntry === "object") {
				const rec = activeEntry as {
					claimId?: string;
					claimText?: string;
					conclusion?: string;
					expression?: string;
					reportedValue?: number;
				};
				const id = rec.claimId?.trim();
				const text = (
					rec.claimText?.trim() ||
					rec.conclusion?.trim() ||
					(rec.expression?.trim() && rec.reportedValue !== undefined
						? `${rec.expression.trim()} = ${rec.reportedValue}`
						: "")
				)
					.trim()
					.replace(/\.+$/u, "");
				if (id && text) {
					preActiveById.set(id, text.toLowerCase());
				}
			}
		}
		const agmRes = kb.reviseWithDiscovery({
			newCertificates: state.newCertificates,
			refutedClaimIds: state.refutedClaimIds,
		});
		if (agmRes.refutedClaimIds.length > 0 || agmRes.retractedDependentClaimIds.length > 0) {
			const retractedMatchers = new Set<string>([
				...agmRes.refutedClaimIds.map(id => id.toLowerCase()),
				...agmRes.retractedDependentClaimIds.map(id => id.toLowerCase()),
			]);
			for (const id of [...agmRes.refutedClaimIds, ...agmRes.retractedDependentClaimIds]) {
				const preText = preActiveById.get(id);
				if (preText) retractedMatchers.add(preText);
			}
			for (const entry of kb.retractedClaims() as ReadonlyArray<unknown>) {
				if (typeof entry === "string" && entry.trim()) {
					retractedMatchers.add(entry.trim().toLowerCase());
				} else if (entry && typeof entry === "object") {
					const rec = entry as {
						claimId?: string;
						claimText?: string;
						conclusion?: string;
						expression?: string;
						reportedValue?: number;
					};
					if (rec.claimId?.trim()) retractedMatchers.add(rec.claimId.trim().toLowerCase());
					if (rec.claimText?.trim()) {
						retractedMatchers.add(rec.claimText.trim().replace(/\.+$/u, "").toLowerCase());
					}
					if (rec.conclusion?.trim()) {
						retractedMatchers.add(rec.conclusion.trim().replace(/\.+$/u, "").toLowerCase());
					}
					if (rec.expression?.trim() && rec.reportedValue !== undefined) {
						retractedMatchers.add(`${rec.expression.trim()} = ${rec.reportedValue}`.toLowerCase());
					}
				}
			}
			candidatePrompt = candidatePrompt
				.split("\n")
				.filter(line => {
					const trimmedLine = line.trim();
					if (!trimmedLine.toLowerCase().startsWith("assume verified fact:")) {
						return true;
					}
					const lowerLine = trimmedLine.replace(/\.+$/u, "").toLowerCase();
					for (const matcher of retractedMatchers) {
						if (matcher && lowerLine.includes(matcher)) {
							return false;
						}
					}
					return true;
				})
				.join("\n")
				.trim();
			if (!appliedOperators.includes("AGMBeliefRevision")) {
				appliedOperators.push("AGMBeliefRevision");
			}
		}

		for (const cert of state.newCertificates ?? []) {
			if (
				agmRes.addedClaimIds.includes(cert.claimId) &&
				(cert.kind === "observed_fact" || cert.kind === "computation")
			) {
				const factText = (
					cert.claimText?.trim() ||
					(cert.kind === "computation" ? `${cert.expression} = ${cert.reportedValue}` : "")
				)
					.trim()
					.replace(/\.+$/u, "");
				if (factText) {
					const assumeLine = `Assume verified fact: ${factText}.`;
					if (!candidatePrompt.includes(assumeLine)) {
						candidatePrompt = `${assumeLine}\n${candidatePrompt}`;
						if (!appliedOperators.includes("QuotientFold")) {
							appliedOperators.push("QuotientFold");
						}
					}
				}
			}
		}
	}

	// 2. `QuotientFold`: fold discovered facts into explicit ASSUME preconditions
	if (state.discoveredFacts && state.discoveredFacts.length > 0) {
		for (const fact of state.discoveredFacts) {
			const trimmedFact = fact.trim();
			if (!trimmedFact) continue;
			const assumeLine = `Assume verified fact: ${trimmedFact}.`;
			if (!candidatePrompt.includes(assumeLine)) {
				candidatePrompt = `${assumeLine}\n${candidatePrompt}`;
				if (!appliedOperators.includes("QuotientFold")) {
					appliedOperators.push("QuotientFold");
				}
			}
		}
	}

	// 2b. `ReflectiveTraceMutate` (GEPA arXiv:2507.19457): synthesize unverified candidate guidance from failure trace
	if (state.lastStepFailed && state.failureReason?.trim()) {
		const cleanReason = state.failureReason
			.trim()
			.replace(/\s+/gu, " ")
			.replace(/[.!?।;]+$/u, "");
		if (cleanReason.length > 0) {
			const gepaLine = `Unverified candidate guidance [GEPA]: Avoid failure mode — ${cleanReason}.`;
			if (!candidatePrompt.includes(gepaLine)) {
				candidatePrompt = `${gepaLine}\n${candidatePrompt}`;
				if (!appliedOperators.includes("ReflectiveTraceMutate")) {
					appliedOperators.push("ReflectiveTraceMutate");
				}
			}
		}
	}

	// 2c. `ACEPlaybookInject` (ACE arXiv:2510.04618): inject candidate atomic delta playbook guidance
	if (state.curatedRules && state.curatedRules.length > 0) {
		for (const rawRule of state.curatedRules) {
			const cleanRule = rawRule
				.trim()
				.replace(/\s+/gu, " ")
				.replace(/[.!?।;]+$/u, "");
			if (!cleanRule) continue;
			const aceLine = `Unverified candidate guidance [ACE]: ${cleanRule}.`;
			if (!candidatePrompt.includes(aceLine)) {
				candidatePrompt = `${aceLine}\n${candidatePrompt}`;
				if (!appliedOperators.includes("ACEPlaybookInject")) {
					appliedOperators.push("ACEPlaybookInject");
				}
			}
		}
	}

	// 3. `ConflictResolve`: disambiguate pairwise DEDUCE constraint conflicts
	if (currentBlock.conflicts.length > 0) {
		for (const conflict of currentBlock.conflicts) {
			const resolutionLine = `Preserve Precedence resolution [DEDUCE]: ${conflict.resolution}`;
			if (!candidatePrompt.includes(resolutionLine)) {
				candidatePrompt = `${candidatePrompt}\n${resolutionLine}`;
			}
		}
		appliedOperators.push("ConflictResolve");
	}

	// Recompile candidate block under `relaxedParams` (zero synthetic filler injected)
	let candidateBlock = compileRecursiveSemanticPrompt(candidatePrompt, {
		maxDepth: relaxedParams.maxDepth,
		maxLeafConstraints: relaxedParams.maxLeafConstraints,
		psaThreshold: relaxedParams.psaThreshold,
	});

	// Apply `contractCompletedSemanticWave` if `completedRecords` are provided
	if (state.completedRecords && state.completedRecords.length > 0) {
		const beforePreCount = candidateBlock.preconditions.length;
		candidateBlock = contractCompletedSemanticWave(candidateBlock, state.completedRecords, {
			maxDepth: relaxedParams.maxDepth,
			maxLeafConstraints: relaxedParams.maxLeafConstraints,
			psaThreshold: relaxedParams.psaThreshold,
		});
		if (candidateBlock.preconditions.length > beforePreCount && !appliedOperators.includes("QuotientFold")) {
			appliedOperators.push("QuotientFold");
		}
	}

	// Apply Tarjan SCC condensation / Steward DSM tearing if coupled SCCs exist or `tearCoupledSccs` is enabled
	let sccResolution: CoupledSccResolutionResult = {
		blocks: candidateBlock.children,
		matrix: candidateBlock.designMatrix,
		matrixClass: candidateBlock.designMatrixClass,
		condensedSccCount: 0,
		tornEdgeCount: 0,
	};
	if (
		candidateBlock.children.length > 0 &&
		(relaxedParams.tearCoupledSccs ||
			candidateBlock.designMatrixClass === "coupled" ||
			findMatrixSccs(candidateBlock.designMatrix).some(scc => scc.length > 1) ||
			hasSuperdiagonalEntries(candidateBlock.designMatrix))
	) {
		sccResolution = condenseOrTearCoupledBlocks(candidateBlock.children, candidateBlock.designMatrix, "auto");
		if (sccResolution.condensedSccCount > 0 || sccResolution.tornEdgeCount > 0) {
			const nextDepth = candidateBlock.depth + 1;
			const qedStepLabel = `<${nextDepth}>${sccResolution.blocks.length + 1}. Q.E.D.`;
			candidateBlock = {
				...candidateBlock,
				children: sccResolution.blocks,
				designMatrix: sccResolution.matrix,
				designMatrixClass: sccResolution.matrixClass,
				isAtomicLeaf: sccResolution.blocks.length === 0,
				qedObligation:
					sccResolution.blocks.length > 0
						? `${qedStepLabel} Conjunction of verified postconditions (${sccResolution.blocks.map(c => c.stepId).join(" /\\ ")}) under ${sccResolution.matrixClass.toUpperCase()} matrix [A] entails ${candidateBlock.stepId} postcondition.`
						: `${candidateBlock.stepId}. Q.E.D. Atomic leaf verified directly by oracle.`,
			};
			candidateBlock.efficiency = evaluateRecursiveEfficiency(candidateBlock, true, {
				maxDepth: relaxedParams.maxDepth,
				maxLeafConstraints: relaxedParams.maxLeafConstraints,
				psaThreshold: relaxedParams.psaThreshold,
			});
			if (!appliedOperators.some(op => op.startsWith("CondenseOrTearSCC"))) {
				appliedOperators.push(
					`CondenseOrTearSCC(condensed=${sccResolution.condensedSccCount},torn=${sccResolution.tornEdgeCount})`,
				);
			}
		}
	}

	const selectedMethod = selectOptimalExecutionMethod(candidateBlock, relaxedParams, {
		lastStepFailed: state.lastStepFailed,
		completedRecords: state.completedRecords,
		discoveredFacts: state.discoveredFacts,
		sccResolution,
	});
	if (selectedMethod !== state.params.executionMethod) {
		appliedOperators.push(`MethodEvolve(${state.params.executionMethod}->${selectedMethod})`);
	}
	relaxedParams.executionMethod = selectedMethod;
	// Re-diagnose post-relaxation block to confirm remaining active barriers (should be 0)
	const postDiagnostics = diagnoseAndRelaxBarriers(candidatePrompt, relaxedParams, candidateBlock);
	const remainingActiveBarriers = postDiagnostics.diagnostics.filter(d => d.active).length;

	const hardInvariants = verifyHardInvariants(state.originalPrompt, candidatePrompt, candidateBlock);
	const lyapunovPotential = computeLyapunovPotential(
		candidateBlock,
		relaxedParams,
		hardInvariants,
		remainingActiveBarriers,
	);

	return {
		iteration: state.iteration,
		prompt: candidatePrompt,
		compiledBlock: candidateBlock,
		params: relaxedParams,
		executionMethod: selectedMethod,
		selectedMethod,
		hardInvariants,
		barrierDiagnostics: diagnostics,
		lyapunovPotential,
		deltaPotential: 0,
		appliedOperators,
		accepted: hardInvariants.allHold,
	};
}

/**
 * Darwin Gödel Machine (`arXiv:2505.22954`) + GEPA (`ICLR 2026 Oral arXiv:2507.19457`)
 * Pareto-Weighted Evolution Archive.
 */
const T_CRITICAL_95 = [
	12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.16, 2.145, 2.131, 2.12, 2.11,
	2.101, 2.093, 2.086, 2.08, 2.074, 2.069, 2.064, 2.06, 2.056, 2.052, 2.048, 2.045, 2.042,
];

function computeMeanAndHalf95(deltas: readonly number[]): { mean: number; half: number } {
	const n = deltas.length;
	if (n === 0) return { mean: 0, half: 0 };
	const mean = deltas.reduce((sum, v) => sum + v, 0) / n;
	if (n < 2) return { mean: round4(mean), half: 0 };
	const variance = deltas.reduce((sum, v) => sum + (v - mean) ** 2, 0) / (n - 1);
	const df = n - 1;
	const tCrit = df >= 1 && df <= T_CRITICAL_95.length ? T_CRITICAL_95[df - 1]! : 1.96;
	const half = tCrit * Math.sqrt(variance / n);
	return { mean: round4(mean), half: round4(half) };
}

/**
 * Paired 95% Student-t Empirical Ratchet Gate (`src/ratchet/ratchet.ts` statistical contract)
 * comparing baseline vs. RSI candidate task outcomes across `train` and held-out `test` splits.
 */
export function evaluateRsiEmpiricalRatchetGate(cases: readonly RsiEmpiricalEvalCase[]): RsiEmpiricalRatchetResult {
	const trainCases = cases.filter(c => c.split === "train");
	const testCases = cases.filter(c => c.split === "test");
	const reasons: string[] = [];

	if (testCases.length < 2) {
		return {
			decision: "revert",
			promoted: false,
			trainMeanDelta: 0,
			trainHalfWidth95: 0,
			testMeanDelta: 0,
			testHalfWidth95: 0,
			testLowerBound95: 0,
			empiricalBernsteinLowerBound: 0,
			conformalQuantile: 0,
			guardrailRegressed: false,
			reasons: ["Held-out test split requires at least 2 cases for paired Student-t CI."],
		};
	}

	const trainDeltas = trainCases.map(c => c.candidateScore - c.baselineScore);
	const testDeltas = testCases.map(c => c.candidateScore - c.baselineScore);
	const trainStats = computeMeanAndHalf95(trainDeltas);
	const testStats = computeMeanAndHalf95(testDeltas);
	const testLowerBound95 = round4(testStats.mean - testStats.half);
	const ebBound = evaluateConformalAndBernsteinBound(testDeltas, 0.05);

	const latencyCases = testCases.filter(
		c => c.baselineLatencyMs !== undefined && c.candidateLatencyMs !== undefined && c.baselineLatencyMs > 0,
	);
	const costCases = testCases.filter(
		c => c.baselineCostUsd !== undefined && c.candidateCostUsd !== undefined && c.baselineCostUsd > 0,
	);
	const latencyRegressed =
		latencyCases.length >= 2 &&
		computeMeanAndHalf95(latencyCases.map(c => (c.candidateLatencyMs! - c.baselineLatencyMs!) / c.baselineLatencyMs!))
			.mean > 0.25;
	const costRegressed =
		costCases.length >= 2 &&
		computeMeanAndHalf95(costCases.map(c => (c.candidateCostUsd! - c.baselineCostUsd!) / c.baselineCostUsd!)).mean >
			0.25;
	const guardrailRegressed = latencyRegressed || costRegressed;

	if (guardrailRegressed) {
		reasons.push("Held-out latency or cost guardrail regressed by >25%.");
	}
	if (testLowerBound95 <= 0) {
		reasons.push(
			`Held-out 95% Student-t lower bound (${testLowerBound95.toFixed(4)}) is not strictly positive (mean=${testStats.mean.toFixed(4)}, half=${testStats.half.toFixed(4)}).`,
		);
	} else {
		reasons.push(
			`Held-out 95% Student-t lower bound is strictly positive (+${testLowerBound95.toFixed(4)}, mean=+${testStats.mean.toFixed(4)} ± ${testStats.half.toFixed(4)}).`,
		);
	}
	if (!ebBound.certifiedPositive) {
		reasons.push(
			`Conformal/Empirical-Bernstein bound not certified positive (EB_lower=${ebBound.empiricalBernsteinLowerBound.toFixed(4)}, conformalQuantile=${ebBound.conformalQuantile.toFixed(4)}).`,
		);
	}

	const promoted = testLowerBound95 > 0 && ebBound.certifiedPositive && !guardrailRegressed;
	return {
		decision: promoted ? "keep" : "revert",
		promoted,
		trainMeanDelta: trainStats.mean,
		trainHalfWidth95: trainStats.half,
		testMeanDelta: testStats.mean,
		testHalfWidth95: testStats.half,
		testLowerBound95,
		empiricalBernsteinLowerBound: ebBound.empiricalBernsteinLowerBound,
		conformalQuantile: ebBound.conformalQuantile,
		guardrailRegressed,
		reasons,
	};
}

/** The archive file as read back; each field is validated where it is merged. */
interface RsiArchiveFile {
	baselinePotential?: number | null;
	entries?: ScalableRsiArchiveEntry[];
	advisorCritiques?: RsiAdvisorCritiqueRecord[];
	policyStats?: unknown;
	champions?: unknown;
}

/**
 * Bounded wait (~3 s) for another omp process's write. The critical section is one synchronous read, merge
 * and rename with no awaits, and the OS lease dies with its holder, so a crashed writer never wedges it.
 */
const RSI_ARCHIVE_LOCK_OPTIONS = { retries: 60, retryDelayMs: 50 } as const;

function withArchiveLockSync<T>(filePath: string, fn: () => T): T {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	return withFileLockSync(filePath, fn, RSI_ARCHIVE_LOCK_OPTIONS);
}

/** Parsed archive file, or `undefined` when it is missing or unreadable (the in-memory snapshot then wins). */
function readArchiveFile(filePath: string): RsiArchiveFile | undefined {
	try {
		const raw: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
		return raw && typeof raw === "object" ? (raw as RsiArchiveFile) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Darwin Gödel Machine (`arXiv:2505.22954`) + GEPA (`ICLR 2026 Oral arXiv:2507.19457`) +
 * Buffer of Thoughts (`arXiv:2406.04271`) Persistent Regime-Indexed Evolution Archive.
 */
export class ScalableRsiArchive {
	static #globalInstance: ScalableRsiArchive | undefined;
	readonly #entries: ScalableRsiArchiveEntry[] = [];
	readonly #critiques: RsiAdvisorCritiqueRecord[] = [];
	readonly #playbook = new Map<string, AcePlaybookRule>();
	readonly #autoPersistPath: string | undefined;
	#baselinePotential: number | undefined;
	/** Recorded live outcomes keyed by `${regime}|${signature}`. */
	readonly #policyStats = new Map<string, RsiPolicyOutcomeStats>();
	readonly #champions = new Map<RsiStructuralRegime, RsiRegimeChampionState>();

	constructor(options?: { autoPersistPath?: string }) {
		this.#autoPersistPath = options?.autoPersistPath;
	}

	static defaultArchivePath(): string {
		const agentDir = getAgentDir();
		const baseDir = agentDir?.trim() ? agentDir : path.join(os.homedir(), ".omp", "agent");
		return path.join(baseDir, "state", "dgm-archive", "scalable-rsi-archive.json");
	}

	/**
	 * Process-wide archive backed by the agent dir. Under `bun test` it is in-memory only, so test sessions
	 * never write outcome evidence into the user's live archive.
	 */
	static global(): ScalableRsiArchive {
		if (!ScalableRsiArchive.#globalInstance) {
			const isTestRuntime = isBunTestRuntime();
			const inst = new ScalableRsiArchive({
				autoPersistPath: isTestRuntime ? undefined : ScalableRsiArchive.defaultArchivePath(),
			});
			if (!isTestRuntime) {
				try {
					inst.loadFromDisk();
				} catch {
					// Ignore missing disk state on cold start
				}
			}
			ScalableRsiArchive.#globalInstance = inst;
		}
		return ScalableRsiArchive.#globalInstance;
	}
	record(
		result: ScalableRsiResult,
		options?: { ratchetPromoted?: boolean; sessionId?: string; recordedAt?: string },
	): ScalableRsiArchiveEntry {
		if (this.#baselinePotential === undefined) {
			this.#baselinePotential = result.initialPotential;
		}
		const phi0 = this.#baselinePotential;
		const regime = classifyPromptStructuralRegime(result.originalPrompt);
		const pVerified = round4(
			Math.max(result.finalBlock.estimatedSingleAgentProb, result.finalBlock.efficiency.pDecomp),
		);
		const expectedCost = round4(
			result.finalBlock.isAtomicLeaf
				? result.finalBlock.efficiency.atomicExpectedCost
				: result.finalBlock.efficiency.decomposedExpectedCost,
		);
		const latencySpeedup = round4(result.finalBlock.efficiency.latencySpeedup);
		const sigmoid = 1 / (1 + Math.exp(-10 * (result.finalPotential - phi0)));
		const entry: ScalableRsiArchiveEntry = {
			id: `rsi-gen-${this.#entries.length + 1}`,
			regime,
			prompt: result.finalPrompt,
			params: { ...result.finalParams },
			executionMethod: result.executionMethod,
			lyapunovPotential: result.finalPotential,
			pVerified,
			expectedCost,
			latencySpeedup,
			childExpansionCount: 0,
			selectionWeight: round4(sigmoid),
			paretoFront: true,
			ratchetPromoted: options?.ratchetPromoted,
			sessionId: options?.sessionId,
			recordedAt: options?.recordedAt ?? new Date().toISOString(),
		};
		this.#entries.push(entry);
		this.#recomputeParetoFrontier();
		if (this.#autoPersistPath && options?.ratchetPromoted === true) {
			try {
				this.mergeAndSaveToDisk(this.#autoPersistPath);
			} catch {
				// Best-effort disk persistence
			}
		}
		return { ...entry, params: { ...entry.params } };
	}

	recordAdvisorCritique(critique: {
		advisorName: string;
		severity: string;
		note: string;
		regime?: RsiStructuralRegime;
	}): RsiAdvisorCritiqueRecord {
		const rec: RsiAdvisorCritiqueRecord = {
			advisorName: critique.advisorName,
			severity: critique.severity,
			note: critique.note.slice(0, 600),
			regime: critique.regime,
			recordedAt: new Date().toISOString(),
		};
		this.#critiques.push(rec);
		if (this.#critiques.length > 100) {
			this.#critiques.splice(0, this.#critiques.length - 100);
		}
		if (
			critique.regime &&
			/^(?:blocker|concern|error|critical|high)$/iu.test(critique.severity.trim()) &&
			critique.note.trim().length > 0
		) {
			this.curateAcePlaybookDelta({
				regime: critique.regime,
				clause: critique.note.slice(0, 240),
			});
		}
		// Critiques stay in memory until the next promoted write.
		return { ...rec };
	}

	/**
	 * Record one measured live outcome for every policy the session ran with, then promote a challenger
	 * that beats the regime's incumbent on recorded outcomes, or roll a regressed incumbent back to the
	 * last known good. Returns the number of policies promoted.
	 */
	promoteSessionOutcome(sessionId: string, verified: boolean): number {
		return this.recordSessionOutcome(sessionId, verified).promoted.length;
	}

	recordSessionOutcome(
		sessionId: string,
		verified: boolean,
		policy: RsiPromotionPolicy = DEFAULT_RSI_PROMOTION_POLICY,
	): RsiOutcomeDecision {
		const decision: RsiOutcomeDecision = { credited: 0, promoted: [], rolledBack: [] };
		if (typeof sessionId !== "string" || sessionId.trim().length === 0) {
			return decision;
		}
		const credited = new Map<string, { regime: RsiStructuralRegime; params: RsiHyperparameters }>();
		for (const entry of this.#entries) {
			if (entry.sessionId !== sessionId) continue;
			const key = `${entry.regime}|${rsiParamsSignature(entry.params)}`;
			if (!credited.has(key)) credited.set(key, { regime: entry.regime, params: { ...entry.params } });
		}
		if (credited.size === 0) {
			return decision;
		}
		let applied = false;
		const apply = (): void => {
			applied = true;
			const regimes = new Set<RsiStructuralRegime>();
			for (const [key, { regime, params }] of credited) {
				const stats = this.#policyStats.get(key) ?? {
					regime,
					signature: rsiParamsSignature(params),
					params,
					successes: 0,
					failures: 0,
				};
				if (verified) stats.successes += 1;
				else stats.failures += 1;
				this.#policyStats.set(key, stats);
				const champion = this.#champions.get(regime);
				if (champion && champion.incumbentSignature === stats.signature) {
					if (verified) champion.sincePromotion.successes += 1;
					else champion.sincePromotion.failures += 1;
				}
				regimes.add(regime);
			}
			decision.credited = credited.size;
			for (const regime of regimes) {
				this.#reconcileRegime(regime, policy, decision);
			}
		};
		const filePath = this.#autoPersistPath;
		if (filePath) {
			try {
				// Counters are read-modify-written: start from the newest persisted state and write it back under one
				// cross-process lock, so another omp process's outcome cannot land between the read and the rename.
				withArchiveLockSync(filePath, () => {
					const disk = readArchiveFile(filePath);
					if (disk) this.#applyOutcomeState(disk);
					apply();
					this.#mergeDiskSnapshot(disk);
					this.saveToDisk(filePath);
				});
			} catch {
				// Best-effort disk persistence: the outcome still counts in this process.
			}
		}
		if (!applied) apply();
		return decision;
	}

	/** Recorded outcome evidence per policy (copy). */
	policyOutcomeStats(regime?: RsiStructuralRegime): RsiPolicyOutcomeStats[] {
		const out: RsiPolicyOutcomeStats[] = [];
		for (const stats of this.#policyStats.values()) {
			if (regime === undefined || stats.regime === regime) out.push({ ...stats, params: { ...stats.params } });
		}
		return out;
	}

	/** Champion state of `regime`, or `undefined` when no policy was ever promoted from measured outcomes. */
	championState(regime: RsiStructuralRegime): RsiRegimeChampionState | undefined {
		const champion = this.#champions.get(regime);
		return champion ? structuredClone(champion) : undefined;
	}

	/** Incumbent policy before any measured promotion: legacy promoted entry with the highest potential, else defaults. */
	#implicitIncumbent(regime: RsiStructuralRegime): { signature: string; params: RsiHyperparameters } {
		let best: ScalableRsiArchiveEntry | undefined;
		for (const entry of this.#entries) {
			if (entry.regime !== regime || entry.ratchetPromoted !== true) continue;
			if (!best || entry.lyapunovPotential > best.lyapunovPotential) best = entry;
		}
		const params = best ? { ...DEFAULT_RSI_HYPERPARAMETERS, ...best.params } : { ...DEFAULT_RSI_HYPERPARAMETERS };
		return { signature: rsiParamsSignature(params), params };
	}

	#statsFor(regime: RsiStructuralRegime, signature: string): { successes: number; failures: number } {
		const stats = this.#policyStats.get(`${regime}|${signature}`);
		return { successes: stats?.successes ?? 0, failures: stats?.failures ?? 0 };
	}

	#reconcileRegime(regime: RsiStructuralRegime, policy: RsiPromotionPolicy, decision: RsiOutcomeDecision): void {
		const now = new Date().toISOString();
		let champion = this.#champions.get(regime);

		// 1. Rollback: the incumbent's post-promotion outcomes are credibly worse than the last known good's record.
		if (champion && champion.lastKnownGood.length > 0) {
			const since = champion.sincePromotion;
			if (since.successes + since.failures >= policy.minTrials) {
				const lkg = champion.lastKnownGood[champion.lastKnownGood.length - 1]!;
				const pWorse = probabilityRateGreater(this.#statsFor(regime, lkg.signature), since);
				if (pWorse >= policy.confidence) {
					const demoted = champion.incumbentSignature;
					champion.lastKnownGood.pop();
					champion.rolledBack = [...new Set([...champion.rolledBack, demoted])];
					champion.incumbentSignature = lkg.signature;
					champion.incumbentParams = { ...lkg.params };
					champion.sincePromotion = { successes: 0, failures: 0 };
					champion.changedAt = now;
					this.#markIncumbentEntries(regime, demoted, lkg.signature);
					decision.rolledBack.push({
						regime,
						signature: demoted,
						restoredSignature: lkg.signature,
						probability: round4(pWorse),
					});
					return;
				}
			}
		}

		// 2. Promotion: a challenger whose recorded success rate credibly exceeds the measured incumbent's.
		const incumbent = champion
			? { signature: champion.incumbentSignature, params: champion.incumbentParams }
			: this.#implicitIncumbent(regime);
		const incumbentStats = this.#statsFor(regime, incumbent.signature);
		if (incumbentStats.successes + incumbentStats.failures < policy.minTrials) {
			return;
		}
		const blocked = new Set(champion?.rolledBack ?? []);
		let winner: { stats: RsiPolicyOutcomeStats; probability: number; mean: number } | undefined;
		for (const stats of this.#policyStats.values()) {
			if (stats.regime !== regime || stats.signature === incumbent.signature || blocked.has(stats.signature))
				continue;
			const n = stats.successes + stats.failures;
			if (n < policy.minTrials) continue;
			const probability = probabilityRateGreater(stats, incumbentStats);
			if (probability < policy.confidence) continue;
			const mean = (stats.successes + 1) / (n + 2);
			if (!winner || mean > winner.mean) winner = { stats, probability, mean };
		}
		if (!winner) return;
		if (!champion) {
			champion = {
				regime,
				incumbentSignature: incumbent.signature,
				incumbentParams: { ...incumbent.params },
				lastKnownGood: [],
				sincePromotion: { successes: 0, failures: 0 },
				rolledBack: [],
				changedAt: now,
			};
			this.#champions.set(regime, champion);
		}
		champion.lastKnownGood.push({ signature: incumbent.signature, params: { ...incumbent.params } });
		champion.incumbentSignature = winner.stats.signature;
		champion.incumbentParams = { ...winner.stats.params };
		champion.sincePromotion = { successes: 0, failures: 0 };
		champion.changedAt = now;
		this.#markIncumbentEntries(regime, incumbent.signature, winner.stats.signature);
		decision.promoted.push({
			regime,
			signature: winner.stats.signature,
			previousSignature: incumbent.signature,
			probability: round4(winner.probability),
		});
	}

	/** Keep the legacy `ratchetPromoted` flag in step with the measured incumbent for readers of the archive file. */
	#markIncumbentEntries(regime: RsiStructuralRegime, demotedSignature: string, incumbentSignature: string): void {
		for (const entry of this.#entries) {
			if (entry.regime !== regime) continue;
			const signature = rsiParamsSignature(entry.params);
			if (signature === incumbentSignature) entry.ratchetPromoted = true;
			else if (signature === demotedSignature && entry.ratchetPromoted === true) entry.ratchetPromoted = false;
		}
	}

	#applyOutcomeState(raw: { policyStats?: unknown; champions?: unknown }): void {
		if (Array.isArray(raw.policyStats)) {
			this.#policyStats.clear();
			for (const s of raw.policyStats as RsiPolicyOutcomeStats[]) {
				if (!s || typeof s.regime !== "string" || typeof s.signature !== "string" || !s.params) continue;
				this.#policyStats.set(`${s.regime}|${s.signature}`, {
					regime: s.regime,
					signature: s.signature,
					params: { ...DEFAULT_RSI_HYPERPARAMETERS, ...s.params },
					successes: Number(s.successes) || 0,
					failures: Number(s.failures) || 0,
				});
			}
		}
		if (Array.isArray(raw.champions)) {
			this.#champions.clear();
			for (const c of raw.champions as RsiRegimeChampionState[]) {
				if (!c || typeof c.regime !== "string" || typeof c.incumbentSignature !== "string") continue;
				this.#champions.set(c.regime, {
					regime: c.regime,
					incumbentSignature: c.incumbentSignature,
					incumbentParams: { ...DEFAULT_RSI_HYPERPARAMETERS, ...c.incumbentParams },
					lastKnownGood: Array.isArray(c.lastKnownGood) ? c.lastKnownGood.map(l => ({ ...l })) : [],
					sincePromotion: {
						successes: Number(c.sincePromotion?.successes) || 0,
						failures: Number(c.sincePromotion?.failures) || 0,
					},
					rolledBack: Array.isArray(c.rolledBack) ? [...c.rolledBack] : [],
					changedAt: typeof c.changedAt === "string" ? c.changedAt : new Date().toISOString(),
				});
			}
		}
	}

	advisorCritiques(): RsiAdvisorCritiqueRecord[] {
		return this.#critiques.map(c => ({ ...c }));
	}

	/**
	 * Curate an atomic rule delta into the ACE Playbook (`arXiv:2510.04618` Generator -> Reflector -> Curator),
	 * updating Laplace-smoothed precision `u_m = (helpful + 1) / (helpful + harmful + 2)` and preventing context collapse.
	 */
	curateAcePlaybookDelta(input: { regime: RsiStructuralRegime; clause: string; helpful?: boolean }): AcePlaybookRule {
		const normalized = normalizeClauseForComparison(input.clause);
		const key = `${input.regime}|${normalized}`;
		const existing = this.#playbook.get(key);
		const helpfulCount = (existing?.helpfulCount ?? 0) + (input.helpful === true ? 1 : 0);
		const harmfulCount = (existing?.harmfulCount ?? 0) + (input.helpful === false ? 1 : 0);
		const utilityScore = round4((helpfulCount + 1) / (helpfulCount + harmfulCount + 2));
		const rule: AcePlaybookRule = {
			id: existing?.id ?? `ace-rule-${this.#playbook.size + 1}`,
			regime: input.regime,
			clause: input.clause.trim().replace(/[.!?।;]+$/u, ""),
			helpfulCount,
			harmfulCount,
			utilityScore,
			updatedAt: new Date().toISOString(),
		};
		this.#playbook.set(key, rule);
		return { ...rule };
	}

	/**
	 * Retrieve non-harmful curated ACE Playbook rules (`helpfulCount >= harmfulCount` and `utilityScore >= minUtility`)
	 * for `regime`, ordered by descending utility score.
	 */
	retrieveAcePlaybookRules(regime: RsiStructuralRegime, minUtility = 0.6): AcePlaybookRule[] {
		const out: AcePlaybookRule[] = [];
		for (const rule of this.#playbook.values()) {
			if (rule.regime === regime && rule.helpfulCount > rule.harmfulCount && rule.utilityScore >= minUtility) {
				out.push({ ...rule });
			}
		}
		out.sort((a, b) => b.utilityScore - a.utilityScore || b.helpfulCount - a.helpfulCount);
		return out;
	}

	/**
	 * Compute DGM (`arXiv:2505.22954`) + AFlow (`arXiv:2410.10762`) soft-mixed exploration probabilities
	 * `P_mixed(i) = lambda / K + (1 - lambda) * w_i / sum_j w_j` over the Pareto front of `regime`.
	 */
	computeMixedSelectionProbabilities(
		regime?: RsiStructuralRegime,
		explorationLambda = 0.15,
	): Array<{ id: string; probability: number }> {
		const scoped = regime === undefined ? this.#entries : this.#entries.filter(e => e.regime === regime);
		if (scoped.length === 0) return [];
		const candidates = scoped.filter(e => e.paretoFront);
		const pool = candidates.length > 0 ? candidates : scoped;
		const k = pool.length;
		const lam = Math.max(0, Math.min(1, explorationLambda));
		const weights = pool.map(e => Math.max(1e-6, e.selectionWeight));
		const sumW = weights.reduce((acc, w) => acc + w, 0);
		return pool.map((e, idx) => ({
			id: e.id,
			probability: lam / k + (1 - lam) * (weights[idx]! / sumW),
		}));
	}

	entries(): ScalableRsiArchiveEntry[] {
		return this.#entries.map(e => ({ ...e, params: { ...e.params } }));
	}

	paretoFrontier(): ScalableRsiArchiveEntry[] {
		return this.#entries.filter(e => e.paretoFront).map(e => ({ ...e, params: { ...e.params } }));
	}

	retrieveBestParamsForPrompt(promptText: string, options?: { allowUnpromoted?: boolean }): RsiHyperparameters {
		const regime = classifyPromptStructuralRegime(promptText);
		const requirePromoted = options?.allowUnpromoted !== true;
		const champion = requirePromoted ? this.#champions.get(regime) : undefined;
		if (champion) {
			return { ...champion.incumbentParams };
		}
		const eligible = this.#entries.filter(
			e => e.regime === regime && (!requirePromoted || e.ratchetPromoted === true),
		);
		const matching = eligible.filter(e => e.paretoFront);
		const pool = matching.length > 0 ? matching : eligible;
		if (pool.length === 0) {
			return { ...DEFAULT_RSI_HYPERPARAMETERS };
		}
		let best = pool[0]!;
		for (let i = 1; i < pool.length; i++) {
			const curr = pool[i]!;
			if (curr.lyapunovPotential > best.lyapunovPotential) {
				best = curr;
			}
		}
		return { ...best.params };
	}

	/**
	 * Merge the newest file state into this archive and write the union back. Every omp process owns its own
	 * archive on the shared file, so the read → merge → rename runs under one cross-process lock; without it the
	 * last rename silently dropped whatever another process wrote in between.
	 */
	mergeAndSaveToDisk(filePath = this.#autoPersistPath ?? ScalableRsiArchive.defaultArchivePath()): void {
		withArchiveLockSync(filePath, () => {
			this.#mergeDiskSnapshot(readArchiveFile(filePath));
			this.saveToDisk(filePath);
		});
	}

	/** Union a parsed archive file into memory: new entries and critiques, max counters, newest champions. */
	#mergeDiskSnapshot(raw: RsiArchiveFile | undefined): void {
		if (!raw) return;
		try {
			if (this.#baselinePotential === undefined && typeof raw.baselinePotential === "number") {
				this.#baselinePotential = raw.baselinePotential;
			}
			const seenEntryPrompts = new Set(this.#entries.map(e => `${e.regime}|${e.prompt}`));
			for (const diskEntry of Array.isArray(raw.entries) ? raw.entries : []) {
				if (
					diskEntry &&
					typeof diskEntry.prompt === "string" &&
					!seenEntryPrompts.has(`${diskEntry.regime}|${diskEntry.prompt}`)
				) {
					seenEntryPrompts.add(`${diskEntry.regime}|${diskEntry.prompt}`);
					this.#entries.push({
						...diskEntry,
						regime: diskEntry.regime ?? "atomic_simple",
						params: { ...DEFAULT_RSI_HYPERPARAMETERS, ...diskEntry.params },
					});
				}
			}
			this.#mergeOutcomeStateFromDisk(raw);
			const seenCritiques = new Set(this.#critiques.map(c => `${c.recordedAt}|${c.advisorName}|${c.note}`));
			for (const diskCrit of Array.isArray(raw.advisorCritiques) ? raw.advisorCritiques : []) {
				const key = `${diskCrit?.recordedAt}|${diskCrit?.advisorName}|${diskCrit?.note}`;
				if (diskCrit && typeof diskCrit.advisorName === "string" && !seenCritiques.has(key)) {
					seenCritiques.add(key);
					this.#critiques.push({ ...diskCrit });
				}
			}
		} catch {
			// Proceed with the in-memory snapshot if the existing file is malformed
		}
		this.#recomputeParetoFrontier();
	}

	saveToDisk(filePath = this.#autoPersistPath ?? ScalableRsiArchive.defaultArchivePath()): void {
		const dir = path.dirname(filePath);
		fs.mkdirSync(dir, { recursive: true });
		const payload = {
			schemaVersion: 1,
			updatedAt: new Date().toISOString(),
			baselinePotential: this.#baselinePotential ?? null,
			entries: this.#entries,
			advisorCritiques: this.#critiques,
			policyStats: [...this.#policyStats.values()],
			champions: [...this.#champions.values()],
		};
		const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
		fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
		fs.renameSync(tmpPath, filePath);
	}
	loadFromDisk(filePath = ScalableRsiArchive.defaultArchivePath()): number {
		if (!fs.existsSync(filePath)) return 0;
		const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as {
			baselinePotential?: number | null;
			entries?: ScalableRsiArchiveEntry[];
			advisorCritiques?: RsiAdvisorCritiqueRecord[];
		};
		if (typeof raw.baselinePotential === "number") {
			this.#baselinePotential = raw.baselinePotential;
		}
		this.#entries.length = 0;
		if (Array.isArray(raw.entries)) {
			for (const e of raw.entries) {
				if (e && typeof e.id === "string" && e.params) {
					this.#entries.push({
						...e,
						regime: e.regime ?? "atomic_simple",
						params: { ...DEFAULT_RSI_HYPERPARAMETERS, ...e.params },
					});
				}
			}
		}
		this.#critiques.length = 0;
		if (Array.isArray(raw.advisorCritiques)) {
			for (const c of raw.advisorCritiques) {
				if (c && typeof c.advisorName === "string" && typeof c.note === "string") {
					this.#critiques.push({ ...c });
				}
			}
		}
		this.#policyStats.clear();
		this.#champions.clear();
		this.#applyOutcomeState(raw as { policyStats?: unknown; champions?: unknown });
		this.#recomputeParetoFrontier();
		return this.#entries.length;
	}

	/** Counters only grow, so take the larger count per policy; for champions keep the most recent change. */
	#mergeOutcomeStateFromDisk(raw: { policyStats?: unknown; champions?: unknown }): void {
		const disk = new ScalableRsiArchive();
		disk.#applyOutcomeState(raw);
		for (const [key, diskStats] of disk.#policyStats) {
			const mine = this.#policyStats.get(key);
			if (!mine) {
				this.#policyStats.set(key, diskStats);
				continue;
			}
			mine.successes = Math.max(mine.successes, diskStats.successes);
			mine.failures = Math.max(mine.failures, diskStats.failures);
		}
		for (const [regime, diskChampion] of disk.#champions) {
			const mine = this.#champions.get(regime);
			if (!mine || diskChampion.changedAt > mine.changedAt) this.#champions.set(regime, diskChampion);
		}
	}

	/**
	 * Pick the next parent from the Pareto front (`selectParent(regime?: RsiStructuralRegime)`).
	 * With `regime`, only that regime's entries compete, so a cheap atomic prompt never displaces a
	 * multi-wave parent; without it, every regime's front is eligible.
	 */
	selectParent(
		regime?: RsiStructuralRegime,
		options?: { sampleQuantile?: number; explorationLambda?: number },
	): ScalableRsiArchiveEntry | undefined {
		const scoped = regime === undefined ? this.#entries : this.#entries.filter(e => e.regime === regime);
		if (scoped.length === 0) return undefined;
		const candidates = scoped.filter(e => e.paretoFront);
		const pool = candidates.length > 0 ? candidates : scoped;
		let best = pool[0]!;
		if (typeof options?.sampleQuantile === "number" && Number.isFinite(options.sampleQuantile) && pool.length > 1) {
			const q = Math.max(0, Math.min(0.999999, options.sampleQuantile));
			const dist = this.computeMixedSelectionProbabilities(regime, options.explorationLambda ?? 0.15);
			best = pool[pool.length - 1]!;
			let cum = 0;
			for (let i = 0; i < pool.length; i++) {
				cum += dist[i]?.probability ?? 0;
				if (q <= cum || i === pool.length - 1) {
					best = pool[i]!;
					break;
				}
			}
		} else {
			for (let i = 1; i < pool.length; i++) {
				const curr = pool[i]!;
				if (curr.selectionWeight > best.selectionWeight) {
					best = curr;
				}
			}
		}
		best.childExpansionCount += 1;
		const phi0 = this.#baselinePotential ?? best.lyapunovPotential;
		const sigmoid = 1 / (1 + Math.exp(-10 * (best.lyapunovPotential - phi0)));
		best.selectionWeight = round4(sigmoid / (1 + best.childExpansionCount));
		return { ...best, params: { ...best.params } };
	}

	#recomputeParetoFrontier(): void {
		for (let i = 0; i < this.#entries.length; i++) {
			const a = this.#entries[i]!;
			let dominated = false;
			for (let j = 0; j < this.#entries.length; j++) {
				// Dominance is only meaningful within one structural regime: cost
				// and latency of an atomic prompt are not comparable to a DAG's.
				if (i === j || this.#entries[j]!.regime !== a.regime) continue;
				const b = this.#entries[j]!;
				const bAtLeastAsGood =
					b.lyapunovPotential >= a.lyapunovPotential &&
					b.pVerified >= a.pVerified &&
					b.expectedCost <= a.expectedCost &&
					b.latencySpeedup >= a.latencySpeedup;
				const bStrictlyBetter =
					b.lyapunovPotential > a.lyapunovPotential ||
					b.pVerified > a.pVerified ||
					b.expectedCost < a.expectedCost ||
					b.latencySpeedup > a.latencySpeedup;
				if (bAtLeastAsGood && bStrictlyBetter) {
					dominated = true;
					break;
				}
			}
			a.paretoFront = !dominated;
		}
	}
}

export function promoteRsiSessionOutcome(sessionId: string, verified: boolean, archive?: ScalableRsiArchive): number {
	return (archive ?? ScalableRsiArchive.global()).promoteSessionOutcome(sessionId, verified);
}

/**
 * Structure Advisor specialization instructions using Scalable RSI (`RSBE-RSI`) when enabled,
 * attaching the regime-matched `\Theta^*` and Hoare-Lamport `<d>k` contract without synthetic filler.
 */
export function compileAdvisorInstructionsWithRsi(
	instructions: string,
	options: { enabled?: boolean; archive?: ScalableRsiArchive } = {},
): string {
	const trimmed = instructions.trim();
	if (!trimmed || options.enabled !== true) {
		return trimmed;
	}
	const archive = options.archive ?? ScalableRsiArchive.global();
	const bestParams = archive.retrieveBestParamsForPrompt(trimmed);
	const rsiResult = runScalableRsiLoop(trimmed, {
		initialParams: bestParams,
		archive,
	});
	if (rsiResult.finalBlock.isAtomicLeaf && rsiResult.finalBlock.conflicts.length === 0) {
		return trimmed;
	}
	const measured = describeMeasuredRsiPolicy(trimmed, archive);
	return `${trimmed}\n\n<advisor-rsi-contract>\n${measured ? `${measured}\n` : ""}${renderCompiledSemanticPrompt(rsiResult.finalBlock)}\n</advisor-rsi-contract>`;
}

/**
 * One line with the measured record of the regime's promoted policy, or `undefined` when nothing was measured.
 * Heuristic scores (`Phi`, `P_SA`, bits) are never reported as measurements.
 */
export function describeMeasuredRsiPolicy(
	promptText: string,
	archive: ScalableRsiArchive = ScalableRsiArchive.global(),
): string | undefined {
	const regime = classifyPromptStructuralRegime(promptText);
	const champion = archive.championState(regime);
	if (!champion) return undefined;
	const stats = archive.policyOutcomeStats(regime).find(s => s.signature === champion.incumbentSignature);
	const trials = (stats?.successes ?? 0) + (stats?.failures ?? 0);
	if (!stats || trials === 0) return undefined;
	return `[RSI policy for ${regime}: verified in ${stats.successes} of ${trials} recorded turns]`;
}

/**
 * Run the full Scalable Recursive Self-Improvement (`RSBD-FPC-RSI`) loop
 * `(P_0, \Theta_0, \mathcal{M}_0) -> ... -> (P^*, \Theta^*, \mathcal{M}^*)` until reaching a
 * verified Lyapunov fixed point (`\Delta \Phi < \varepsilon_min`) or `maxIterations`.
 */
export function runScalableRsiLoop(rawPrompt: string, options: ScalableRsiOptions = {}): ScalableRsiResult {
	const maxIterations = options.maxIterations ?? 4;
	const epsMin = options.minLyapunovGain ?? 0.005;
	const archive = options.archive ?? ScalableRsiArchive.global();

	const seedParams =
		options.initialParams === undefined
			? archive.retrieveBestParamsForPrompt(rawPrompt)
			: DEFAULT_RSI_HYPERPARAMETERS;
	const initialParams: RsiHyperparameters = {
		maxDepth: options.initialParams?.maxDepth ?? seedParams.maxDepth,
		maxLeafConstraints: options.initialParams?.maxLeafConstraints ?? seedParams.maxLeafConstraints,
		psaThreshold: options.initialParams?.psaThreshold ?? seedParams.psaThreshold,
		maxWaves: options.initialParams?.maxWaves ?? seedParams.maxWaves,
		tearCoupledSccs: options.initialParams?.tearCoupledSccs ?? seedParams.tearCoupledSccs,
		executionMethod: options.initialParams?.executionMethod ?? seedParams.executionMethod,
	};

	// Iteration 0: baseline compilation & diagnosis
	const block0 = compileRecursiveSemanticPrompt(rawPrompt, {
		maxDepth: initialParams.maxDepth,
		maxLeafConstraints: initialParams.maxLeafConstraints,
		psaThreshold: initialParams.psaThreshold,
	});
	const diag0 = diagnoseAndRelaxBarriers(rawPrompt, initialParams, block0);
	const activeBarriers0 = diag0.diagnostics.filter(d => d.active).length;
	const hard0 = verifyHardInvariants(rawPrompt, rawPrompt, block0);
	const method0: RsiExecutionMethod = initialParams.executionMethod;
	const phi0 = computeLyapunovPotential(block0, initialParams, hard0, activeBarriers0);
	const iterations: ScalableRsiIterationRecord[] = [
		{
			iteration: 0,
			prompt: rawPrompt.trim(),
			compiledBlock: block0,
			params: { ...initialParams },
			executionMethod: method0,
			selectedMethod: method0,
			hardInvariants: hard0,
			barrierDiagnostics: diag0.diagnostics,
			lyapunovPotential: phi0,
			deltaPotential: 0,
			appliedOperators: ["BaselineCompile"],
			accepted: hard0.allHold,
		},
	];

	let currentPrompt = rawPrompt.trim();
	let currentBlock = block0;
	let currentParams = { ...initialParams };
	let currentPotential = phi0;
	let currentHard = hard0;
	let cumulativeDiagnostics = diag0.diagnostics;
	let converged = false;
	let convergenceReason: ScalableRsiResult["convergenceReason"] = "max_iterations_reached";

	const kb = options.knowledgeBase ?? new EpistemicKnowledgeBase();
	const promptRegime = classifyPromptStructuralRegime(rawPrompt, block0);
	const aceRules = archive
		.retrieveAcePlaybookRules(promptRegime)
		.slice(0, 3)
		.map(r => r.clause);

	for (let t = 1; t <= maxIterations; t++) {
		const candidateStep = evolvePromptAndMethodStep({
			originalPrompt: rawPrompt,
			currentPrompt,
			iteration: t,
			params: currentParams,
			completedRecords: t === 1 ? options.completedRecords : undefined,
			discoveredFacts: t === 1 ? options.discoveredFacts : undefined,
			lastStepFailed: options.lastStepFailed,
			failureReason: options.failureReason,
			curatedRules: t === 1 && aceRules.length > 0 ? aceRules : undefined,
			knowledgeBase: kb,
			newCertificates: t === 1 ? options.newCertificates : undefined,
			refutedClaimIds: t === 1 ? options.refutedClaimIds : undefined,
		});

		const deltaPhi = round4(candidateStep.lyapunovPotential - currentPotential);
		candidateStep.deltaPotential = deltaPhi;

		if (!candidateStep.hardInvariants.allHold) {
			candidateStep.accepted = false;
			iterations.push(candidateStep);
			converged = true;
			convergenceReason = "hard_invariant_halt";
			break;
		}

		if (deltaPhi >= epsMin) {
			candidateStep.accepted = true;
			iterations.push(candidateStep);
			currentPrompt = candidateStep.prompt;
			currentBlock = candidateStep.compiledBlock;
			currentParams = { ...candidateStep.params };
			currentPotential = candidateStep.lyapunovPotential;
			currentHard = candidateStep.hardInvariants;
			if (candidateStep.barrierDiagnostics.some(d => d.relaxed)) {
				cumulativeDiagnostics = candidateStep.barrierDiagnostics;
			}
		} else {
			candidateStep.accepted = false;
			iterations.push(candidateStep);
			converged = true;
			convergenceReason = "lyapunov_fixed_point";
			break;
		}
	}

	const sccResolution = condenseOrTearCoupledBlocks(currentBlock.children, currentBlock.designMatrix, "auto");
	const grounding = planProactiveKnowledgeRetrieval(currentBlock, kb, {
		enabled: options.proactiveGrounding === true,
		downstreamWeight: Math.max(1, currentBlock.children.length),
	});
	const baseTaskDag = compileSemanticBlocksToTaskDag(currentBlock, { includeVerifier: true });
	let taskDag = baseTaskDag;
	if (options.proactiveGrounding === true && grounding.retrievalTasks.length > 0) {
		const retrievalNames = grounding.retrievalTasks.map(t => t.name).filter((n): n is string => Boolean(n));
		const wiredBaseDag = baseTaskDag.map(item =>
			!item.dependsOn || item.dependsOn.length === 0 ? { ...item, dependsOn: [...retrievalNames] } : item,
		);
		taskDag = [...grounding.retrievalTasks, ...wiredBaseDag];
	}
	const soundnessProof = kb.verifySoundnessAndCompleteness();
	const criticalPathReport = computeEpistemicCriticalPath(taskDag, kb, { queries: grounding.queries });
	const epistemicReport: EpistemicKernelReport = {
		verifiedClaimCount: soundnessProof.verifiedCertificateCount,
		retractedClaimCount: kb.retractedClaims().length,
		ungroundedClaimCount: grounding.ungroundedCount,
		proactiveVoiQueries: grounding.queries,
		scheduledRetrievalTasks: grounding.retrievalTasks,
		agmRevisionApplied: iterations.some(it => it.appliedOperators.includes("AGMBeliefRevision")),
		kernelSoundnessVerified: soundnessProof.sound && soundnessProof.zeroFalsePositivesF0,
		soundnessProof,
		criticalPathReport,
	};
	const relaxedBarriers = cumulativeDiagnostics.filter(d => d.relaxed);

	const result: ScalableRsiResult = {
		originalPrompt: rawPrompt,
		finalPrompt: currentPrompt,
		finalBlock: currentBlock,
		finalParams: currentParams,
		executionMethod: currentParams.executionMethod,
		selectedMethod: currentParams.executionMethod,
		taskDag,
		initialPotential: phi0,
		finalPotential: currentPotential,
		totalPotentialGain: round4(currentPotential - phi0),
		converged,
		convergenceReason,
		iterations,
		barrierDiagnostics: cumulativeDiagnostics,
		relaxedBarriers,
		sccResolution,
		hardInvariants: currentHard,
		epistemicReport,
		archiveSnapshot: [],
	};
	archive.record(result, {
		ratchetPromoted: options.ratchetPromoted,
		sessionId: options.sessionId,
	});
	result.archiveSnapshot = archive.entries();
	return result;
}

/**
 * Render a human- and agent-readable Markdown specification and Lyapunov convergence report
 * for a `ScalableRsiResult`.
 */
export function renderScalableRsiReport(result: ScalableRsiResult): string {
	const lines: string[] = [];
	const deltaSign = result.totalPotentialGain >= 0 ? "+" : "";
	lines.push(
		`# Scalable Recursive Self-Improvement (RSI) Report [method=${result.executionMethod}, converged=${result.converged} (${result.convergenceReason}), Phi=${result.initialPotential.toFixed(4)}->${result.finalPotential.toFixed(4)} (${deltaSign}${result.totalPotentialGain.toFixed(4)}), I_hard=${result.hardInvariants.allHold}]`,
	);
	lines.push(
		`## 1. Co-Evolved Method & Barrier Vector (Theta*): maxDepth=${result.finalParams.maxDepth}, maxLeafConstraints=${result.finalParams.maxLeafConstraints}, psaThreshold=${result.finalParams.psaThreshold}, maxWaves=${result.finalParams.maxWaves}, tearCoupledSccs=${result.finalParams.tearCoupledSccs}`,
	);

	if (result.barrierDiagnostics.length > 0) {
		lines.push("## 2. Lagrangian Soft Barrier Diagnostics (Shadow Prices lambda_b)");
		for (const diag of result.barrierDiagnostics) {
			lines.push(
				`- **${diag.barrierId}**: active=${diag.active}, relaxed=${diag.relaxed}, value=${String(diag.previousValue)}->${String(diag.relaxedValue)}, lambda_b=${diag.shadowPrice >= 0 ? "+" : ""}${diag.shadowPrice.toFixed(4)} (${diag.reason})`,
			);
		}
	}

	lines.push("## 3. Lyapunov Trajectory & Reflective Endomorphisms");
	for (const iter of result.iterations) {
		const dSign = iter.deltaPotential >= 0 ? "+" : "";
		lines.push(
			`- **t=${iter.iteration}** [accepted=${iter.accepted}, Phi=${iter.lyapunovPotential.toFixed(4)}, ΔPhi=${dSign}${iter.deltaPotential.toFixed(4)}, method=${iter.executionMethod}]: operators=[${iter.appliedOperators.join(", ")}]`,
		);
	}

	if (result.epistemicReport) {
		const ep = result.epistemicReport;
		lines.push("## 4. Proof-Carrying Epistemic Kernel (PCEK) & VOI Grounding");
		lines.push(
			`- **Soundness & Invariants**: kernelSoundnessVerified=${ep.kernelSoundnessVerified} (f=0: ${ep.soundnessProof.zeroFalsePositivesF0}, complete=${ep.soundnessProof.completeOnActiveHornGraph}), verifiedClaimCount=${ep.verifiedClaimCount}, retractedClaimCount=${ep.retractedClaimCount}, ungroundedClaimCount=${ep.ungroundedClaimCount}, agmRevisionApplied=${ep.agmRevisionApplied}`,
		);
		lines.push(
			`- **Proactive VOI Grounding & Critical Path**: proactiveVoiQueries=${ep.proactiveVoiQueries.length}, scheduledRetrievalTasks=${ep.scheduledRetrievalTasks.length}, criticalPath=[${ep.criticalPathReport.criticalPathNames.join(" -> ")}]`,
		);
	}

	lines.push("");
	lines.push(renderCompiledSemanticPrompt(result.finalBlock));
	return lines.join("\n");
}

export * from "./tensor-rsi-population";
