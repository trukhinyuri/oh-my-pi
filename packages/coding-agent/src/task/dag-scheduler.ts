import type { SingleResult, TaskItem } from "@oh-my-pi/pi-tui/tools/task";
import { evaluateReasoningStepCheckpoint, evaluateReasoningStepRecursion } from "./recursive-prompt-compiler";
import { isVerificationSubagent, sanitizeVerifierText } from "./verifier-isolation";
export {
	analyzeDesignMatrix,
	type CompletedSubBlockRecord,
	type CompiledSemanticBlock,
	type CompileSemanticDagOptions,
	classifySemanticClause,
	compileRecursiveSemanticPrompt,
	compileSemanticBlocksToTaskDag,
	contractCompletedSemanticWave,
	DEFAULT_MAX_LEAF_CONSTRAINTS,
	type DesignMatrixCouplingClass,
	detectSemanticConflicts,
	type EvaluateRecursiveEfficiencyParams,
	evaluateReasoningStepCheckpoint,
	evaluateReasoningStepRecursion,
	evaluateRecursiveEfficiency,
	extractEmbeddedSubBlocks,
	findMatrixSccs,
	type HarnessPromptAuditEntry,
	type HarnessPromptCatalogReport,
	MAX_RECURSIVE_PROMPT_DEPTH,
	normalizeSubagentAssignment,
	type ReasoningInflectionMoment,
	type ReasoningStepCheckpointInput,
	type ReasoningStepCheckpointResult,
	type ReasoningStepDecision,
	type ReasoningStepRecursionPlan,
	type ReasoningStepState,
	type RecursiveCompileOptions,
	type RecursiveEfficiencyMetrics,
	type RecursiveEfficiencyReport,
	renderCompiledSemanticPrompt,
	type SemanticClause,
	type SemanticClauseCategory,
	type SemanticConflictDiagnostic,
	splitIntoAtomicClauses,
	validateHarnessPromptCatalog,
} from "./recursive-prompt-compiler";
export * from "./epistemic-kernel";
export * from "./recursive-self-improvement";
export * from "./psi-foresight-engine";

/** Maximum supported DAG wave count per `tasks[]` batch call (4 waves = edge depth d <= 3). */
export const MAX_TASK_DAG_WAVES = 4;
/** Maximum relaxed DAG wave count when Scalable RSI soft-barrier relaxation is enabled. */
export const MAX_RSI_RELAXED_DAG_WAVES = 12;

/** Default baseline milliseconds per median weight unit `w = 1.0` (`d_50 = w * DEFAULT_CCPM_UNIT_MS`, calibrated to 15s per unit). */
export const DEFAULT_CCPM_UNIT_MS = 15_000;

const MAX_UPSTREAM_OUTPUT_CHARS = 2000;
const MAX_UPSTREAM_DEPENDENCY_CHARS = 3500;

export type FeverChartZone = "green" | "yellow" | "red";

export interface TaskDagPlan {
	hasDependencies: boolean;
	/** Resolved task labels (`name` or `#index`) per task index. */
	taskNames: string[];
	waves: number[][];
	depsByIndex: number[][];
	/** Subset of `depsByIndex[i]` marked optional/Set-Based (`?Name`, `or:Name`, `any:Name`, or `dependsOnMode: "any"`). */
	optionalDepsByIndex: number[][];
	waveByIndex: number[];
	/** Estimated median duration weight `d_50` per task index (> 0). */
	weights: number[];
	/** Forward-pass earliest start `ES_i` per task index. */
	earliestStart: number[];
	/** Forward-pass earliest finish `EF_i = ES_i + w_i` per task index. */
	earliestFinish: number[];
	/** Backward-pass latest start `LS_i = LF_i - w_i` per task index. */
	latestStart: number[];
	/** Backward-pass latest finish `LF_i` per task index. */
	latestFinish: number[];
	/** Total float `F_i = LS_i - ES_i` (>= 0); 0 identifies the Critical Chain. */
	totalFloat: number[];
	/** True when `totalFloat[i] === 0` (task lies on the Critical Chain). */
	isCritical: boolean[];
	/** Ordered task indices on the Critical Chain (`totalFloat === 0`). */
	criticalChainIndices: number[];
	/** Longest remaining path weight from node `i` to any sink (`criticalPathLength - LS_i`). */
	remainingPathWeight: number[];
	/** Number of transitive downstream tasks that depend on task `i`. */
	dependentCount: number[];
	/** Unbuffered critical chain makespan `max_i EF_i`. */
	criticalPathLength: number;
	/** CCPM Root-Sum-Square Project Buffer `sqrt(sum_{i in CC} w_i^2)`. */
	projectBuffer: number;
	/** Feeding buffer at each merge node `i` (`sqrt(sum_{u in pred(i), !isCritical[u]} w_u^2)`), 0 if none. */
	feedingBuffers: number[];
	/** Task indices sorted by Critical-Chain dispatch priority (wave ascending, critical first, lowest float, highest remainingPathWeight, highest dependentCount, then input index). */
	priorityOrder: number[];
}

export interface UpstreamDependencyRecord {
	name: string;
	agentId: string;
	result?: SingleResult;
	failed: boolean;
	errorText?: string;
	optional?: boolean;
	continuation?: string;
	noSafeContinuation?: boolean;
}

export interface UpstreamDependencyEvaluation {
	skipReason?: string;
	activeRecords: UpstreamDependencyRecord[];
	prunedOptionalRecords: UpstreamDependencyRecord[];
}

export interface DynamicCriticalChainState {
	criticalChainProgress: number;
	bufferConsumptionRatio: number;
	bufferConsumptionIndex: number;
	feverZone: FeverChartZone;
	activeCriticalPath: number[];
	remainingWeightByIndex: number[];
	/** Live total float per task index after incorporating realized `durationMs` of settled tasks. */
	liveFloatByIndex: number[];
	/** Live critical-chain membership (`liveFloatByIndex[i] === 0`) per task index. */
	liveIsCriticalByIndex: boolean[];
	/** Time-based overrun `max(0, actualDurationMs - d50Ms)` per task index in milliseconds. */
	overrunMsByIndex: number[];
	/** Total time-based overrun on the critical chain in milliseconds. */
	totalOverrunMs: number;
	/** True when an overrun on a feeding branch caused the Critical Chain to jump to a previously non-critical branch. */
	criticalChainJumped: boolean;
	/** Current leading bottleneck task index (`activeCriticalPath[0]` if unsettled, or highest-overrun settled task). */
	bottleneckIndex?: number;
	/** True when `feverZone === "red"`, `bufferConsumptionIndex > 1.0`, or `criticalChainJumped === true`. */
	shouldSurgeBottleneck: boolean;
}
export interface DagWaveTelemetryContext {
	waveIndex: number;
	totalWaves: number;
	taskIndex: number;
	isCritical: boolean;
	totalFloat: number;
	feverState?: DynamicCriticalChainState;
	prunedOptionalRecords?: readonly UpstreamDependencyRecord[];
	autoSurged?: boolean;
	recursiveStepGateEnabled?: boolean;
}

const AGENT_BASE_WEIGHTS: Record<string, number> = {
	scout: 1.0,
	explore: 1.0,
	bulk: 1.0,
	sonic: 1.0,
	checker: 1.0,
	solver: 3.0,
	architect: 3.0,
	"verifier-deep": 3.0,
	builder: 3.0,
	superfrontier: 3.0,
	"exploit-dev": 3.0,
};

function round4(value: number): number {
	return Math.round(value * 10000) / 10000;
}

/**
 * Estimate median duration weight `d_50` for a task item based on specialist tier,
 * thinking effort, and worktree isolation overhead.
 */
export function estimateTaskMedianWeight(item: TaskItem, defaultAgent?: string): number {
	const agentName = (item.agent ?? defaultAgent ?? "task").trim().toLowerCase() || "task";
	let w = AGENT_BASE_WEIGHTS[agentName] ?? 2.0;
	if (item.effort === "lo") {
		w *= 0.75;
	} else if (item.effort === "hi") {
		w *= 1.5;
	}
	if (item.isolated === true) {
		w += 0.5;
	}
	return round4(w);
}

/**
 * Parse a `dependsOn` specification string. Prefixing with `?`, `or:`, or `any:`
 * marks a Set-Based `OR` optional dependency.
 */
export function parseDependencySpec(rawDep: string): { name: string; optional: boolean } {
	const trimmed = typeof rawDep === "string" ? rawDep.trim() : "";
	if (trimmed.startsWith("?")) {
		return { name: trimmed.slice(1).trim(), optional: true };
	}
	if (/^or:/i.test(trimmed)) {
		return { name: trimmed.slice(3).trim(), optional: true };
	}
	if (/^any:/i.test(trimmed)) {
		return { name: trimmed.slice(4).trim(), optional: true };
	}
	return { name: trimmed, optional: false };
}

/**
 * Validate `dependsOn` references across a `tasks[]` batch, partition items
 * into topological execution waves, and compute Critical-Chain (CCPM) schedule metrics.
 * Returns an actionable error string when a dependency is empty, unknown,
 * self-referential, cyclic, or deeper than `maxWaves`.
 */
export function validateTaskBatchDag(items: readonly TaskItem[], maxWaves = MAX_TASK_DAG_WAVES): TaskDagPlan | string {
	const hasDependencies = items.some(item => Array.isArray(item.dependsOn) && item.dependsOn.length > 0);
	const taskNames = items.map((item, i) => item?.name?.trim() || `#${i + 1}`);
	const depsByIndex: number[][] = items.map(() => []);
	const optionalDepsByIndex: number[][] = items.map(() => []);
	const waveByIndex = Array.from<number>({ length: items.length }).fill(0);
	let maxWave = 0;

	if (hasDependencies) {
		const indexByName = new Map<string, number>();
		for (let i = 0; i < items.length; i++) {
			const name = items[i]?.name?.trim();
			if (name) {
				indexByName.set(name.toLowerCase(), i);
			}
		}

		for (let i = 0; i < items.length; i++) {
			const item = items[i]!;
			const deps = item.dependsOn;
			if (!Array.isArray(deps) || deps.length === 0) continue;
			const label = item.name?.trim() ? `\`${item.name.trim()}\`` : `#${i + 1}`;
			const seenDeps = new Set<number>();
			const optionalSet = new Set<number>();
			const modeAny = item.dependsOnMode === "any";
			for (const rawDep of deps) {
				const parsed = parseDependencySpec(typeof rawDep === "string" ? rawDep : "");
				const isOptional = modeAny || parsed.optional;
				if (!parsed.name) {
					return `Task ${label} has an empty entry in \`dependsOn\`. Every \`dependsOn\` entry must match a sibling \`tasks[].name\` in the same call.`;
				}
				const upstreamIndex = indexByName.get(parsed.name.toLowerCase());
				if (upstreamIndex === undefined) {
					return `Task ${label} dependsOn unknown task \`${parsed.name}\`. Every \`dependsOn\` entry must match a sibling \`tasks[].name\` in the same call.`;
				}
				if (upstreamIndex === i) {
					return `Task ${label} cannot depend on itself in \`dependsOn\`.`;
				}
				if (!seenDeps.has(upstreamIndex)) {
					seenDeps.add(upstreamIndex);
					depsByIndex[i]!.push(upstreamIndex);
					if (isOptional) {
						optionalSet.add(upstreamIndex);
					}
				} else if (!isOptional) {
					optionalSet.delete(upstreamIndex);
				}
			}
			optionalDepsByIndex[i] = depsByIndex[i]!.filter(u => optionalSet.has(u));
		}

		const visitState = new Uint8Array(items.length);
		const resolveWave = (index: number): number => {
			if (visitState[index] === 1) return -1;
			if (visitState[index] === 2) return waveByIndex[index]!;
			visitState[index] = 1;
			const deps = depsByIndex[index]!;
			let maxUpstreamWave = -1;
			for (const depIndex of deps) {
				const depWave = resolveWave(depIndex);
				if (depWave < 0) return -1;
				if (depWave > maxUpstreamWave) {
					maxUpstreamWave = depWave;
				}
			}
			const wave = deps.length === 0 ? 0 : maxUpstreamWave + 1;
			waveByIndex[index] = wave;
			visitState[index] = 2;
			return wave;
		};

		for (let i = 0; i < items.length; i++) {
			const wave = resolveWave(i);
			if (wave < 0) {
				return "Circular `dependsOn` dependency detected in `tasks[]`.";
			}
			if (wave > maxWave) {
				maxWave = wave;
			}
		}

		if (maxWave + 1 > maxWaves) {
			return `Task \`dependsOn\` DAG depth (${maxWave + 1} waves) exceeds maximum supported wave depth (${maxWaves}). Keep DAG waves shallow (<= ${maxWaves} waves).`;
		}
	}

	const weights = items.map(item => estimateTaskMedianWeight(item));
	const earliestStart = Array.from<number>({ length: items.length }).fill(0);
	const earliestFinish = Array.from<number>({ length: items.length }).fill(0);
	const latestStart = Array.from<number>({ length: items.length }).fill(0);
	const latestFinish = Array.from<number>({ length: items.length }).fill(0);
	const totalFloat = Array.from<number>({ length: items.length }).fill(0);
	const isCritical = Array.from<boolean>({ length: items.length }).fill(false);
	const remainingPathWeight = Array.from<number>({ length: items.length }).fill(0);
	const dependentCount = Array.from<number>({ length: items.length }).fill(0);

	const waveBuckets: number[][] = Array.from({ length: maxWave + 1 }, () => []);
	const succByIndex: number[][] = items.map(() => []);
	for (let i = 0; i < items.length; i++) {
		waveBuckets[waveByIndex[i]!]!.push(i);
		for (const u of depsByIndex[i]!) {
			succByIndex[u]!.push(i);
		}
	}

	// Forward pass (wave 0 -> maxWave)
	for (let w = 0; w <= maxWave; w++) {
		for (const i of waveBuckets[w]!) {
			const deps = depsByIndex[i]!;
			let es = 0;
			for (const u of deps) {
				if (earliestFinish[u]! > es) {
					es = earliestFinish[u]!;
				}
			}
			earliestStart[i] = round4(es);
			earliestFinish[i] = round4(es + weights[i]!);
		}
	}

	const criticalPathLength = items.length === 0 ? 0 : round4(Math.max(...earliestFinish));

	// Backward pass & transitive descendant count (maxWave -> 0)
	const descendants: Array<Set<number>> = items.map(() => new Set<number>());
	for (let w = maxWave; w >= 0; w--) {
		for (const i of waveBuckets[w]!) {
			const succs = succByIndex[i]!;
			let lf = criticalPathLength;
			if (succs.length > 0) {
				lf = Math.min(...succs.map(v => latestStart[v]!));
				const descSet = descendants[i]!;
				for (const v of succs) {
					descSet.add(v);
					for (const d of descendants[v]!) {
						descSet.add(d);
					}
				}
				dependentCount[i] = descSet.size;
			}
			latestFinish[i] = round4(lf);
			latestStart[i] = round4(lf - weights[i]!);
			const rawFloat = round4(latestStart[i]! - earliestStart[i]!);
			totalFloat[i] = rawFloat <= 1e-6 ? 0 : Math.max(0, rawFloat);
			isCritical[i] = totalFloat[i] <= 1e-6;
			remainingPathWeight[i] = Math.max(0, round4(criticalPathLength - latestStart[i]!));
		}
	}

	const comparePriority = (a: number, b: number): number => {
		if (waveByIndex[a] !== waveByIndex[b]) {
			return waveByIndex[a]! - waveByIndex[b]!;
		}
		if (isCritical[a] !== isCritical[b]) {
			return isCritical[a] ? -1 : 1;
		}
		if (totalFloat[a] !== totalFloat[b]) {
			return totalFloat[a]! - totalFloat[b]!;
		}
		if (remainingPathWeight[b] !== remainingPathWeight[a]) {
			return remainingPathWeight[b]! - remainingPathWeight[a]!;
		}
		if (dependentCount[b] !== dependentCount[a]) {
			return dependentCount[b]! - dependentCount[a]!;
		}
		return a - b;
	};

	let waves: number[][];
	let priorityOrder: number[];
	if (hasDependencies) {
		waves = waveBuckets.map(bucket => [...bucket].sort(comparePriority));
		priorityOrder = waves.flat();
	} else {
		waves = [items.map((_, i) => i)];
		priorityOrder = items.map((_, i) => i).sort(comparePriority);
	}

	const criticalChainIndices = priorityOrder.filter(i => isCritical[i]!);
	const projectBuffer = round4(Math.sqrt(criticalChainIndices.reduce((sum, i) => sum + weights[i]! * weights[i]!, 0)));
	const feedingBuffers = items.map((_, i) => {
		if (!isCritical[i]) return 0;
		const nonCritPreds = depsByIndex[i]!.filter(u => !isCritical[u]);
		if (nonCritPreds.length === 0) return 0;
		return round4(Math.sqrt(nonCritPreds.reduce((sum, u) => sum + weights[u]! * weights[u]!, 0)));
	});

	return {
		hasDependencies,
		taskNames,
		waves,
		depsByIndex,
		optionalDepsByIndex,
		waveByIndex,
		weights,
		earliestStart,
		earliestFinish,
		latestStart,
		latestFinish,
		totalFloat,
		isCritical,
		criticalChainIndices,
		remainingPathWeight,
		dependentCount,
		criticalPathLength,
		projectBuffer,
		feedingBuffers,
		priorityOrder,
	};
}

/**
 * Resolve the effective maximum DAG wave count for a `tasks[]` batch.
 * When Scalable RSI is enabled and the batch forms a valid acyclic DAG deeper than
 * `MAX_TASK_DAG_WAVES`, relaxes the wave cap up to `MAX_RSI_RELAXED_DAG_WAVES`.
 */
export function resolveAdaptiveMaxDagWaves(items: readonly TaskItem[], scalableRsiEnabled = false): number {
	if (!scalableRsiEnabled || items.length <= MAX_TASK_DAG_WAVES) {
		return MAX_TASK_DAG_WAVES;
	}
	const plan = validateTaskBatchDag(items, MAX_RSI_RELAXED_DAG_WAVES);
	if (typeof plan !== "string" && plan.waves.length > MAX_TASK_DAG_WAVES) {
		return Math.min(MAX_RSI_RELAXED_DAG_WAVES, plan.waves.length);
	}
	return MAX_TASK_DAG_WAVES;
}

/**
 * Evaluate settled upstream dependencies for a downstream task using hybrid `AND/OR`
 * Set-Based Concurrent Engineering semantics.
 */
export function evaluateUpstreamDependencies(
	downstreamLabel: string,
	upstream: readonly UpstreamDependencyRecord[],
): UpstreamDependencyEvaluation {
	const required = upstream.filter(u => !u.optional);
	const optional = upstream.filter(u => u.optional === true);

	for (const u of required) {
		if (u.failed === true) {
			return {
				skipReason: `Task ${downstreamLabel} skipped: upstream dependency ${u.name} failed.`,
				activeRecords: [],
				prunedOptionalRecords: [],
			};
		}
	}

	const succeededOptional = optional.filter(u => !u.failed);
	const failedOptional = optional.filter(u => u.failed);

	if (optional.length > 0 && required.length === 0 && succeededOptional.length === 0) {
		return {
			skipReason: `Task ${downstreamLabel} skipped: all Set-Based OR dependencies failed (${failedOptional.map(u => u.name).join(", ")}).`,
			activeRecords: [],
			prunedOptionalRecords: failedOptional,
		};
	}

	return {
		activeRecords: [...required, ...succeededOptional],
		prunedOptionalRecords: failedOptional,
	};
}

/**
 * Recompute Dynamic Critical-Chain Fever Chart metrics, time-based buffer consumption
 * (`actual durationMs - d50Ms`), live float, Critical-Chain jumping (`Herroelen & Leus 2001`),
 * and remaining path weights at wave/task boundaries based on settled upstream outcomes.
 */
export function recomputeDynamicCriticalChain(
	plan: TaskDagPlan,
	settled: ReadonlyMap<number, UpstreamDependencyRecord>,
	unitMs = DEFAULT_CCPM_UNIT_MS,
): DynamicCriticalChainState {
	const effectiveUnitMs = unitMs > 0 ? unitMs : DEFAULT_CCPM_UNIT_MS;
	const n = plan.weights.length;
	const succByIndex: number[][] = Array.from({ length: n }, () => []);
	for (let i = 0; i < n; i++) {
		for (const u of plan.depsByIndex[i] ?? []) {
			succByIndex[u]!.push(i);
		}
	}

	const unreachable = new Uint8Array(n);
	for (let w = 0; w < plan.waves.length; w++) {
		for (const i of plan.waves[w] ?? []) {
			const settledRec = settled.get(i);
			if (settledRec?.failed) {
				unreachable[i] = 1;
				continue;
			}
			const deps = plan.depsByIndex[i] ?? [];
			if (deps.length === 0) continue;
			const optSet = new Set(plan.optionalDepsByIndex[i] ?? []);
			const reqDeps = deps.filter(u => !optSet.has(u));
			const optDeps = deps.filter(u => optSet.has(u));
			if (reqDeps.some(u => unreachable[u] === 1)) {
				unreachable[i] = 1;
			} else if (reqDeps.length === 0 && optDeps.length > 0 && optDeps.every(u => unreachable[u] === 1)) {
				unreachable[i] = 1;
			}
		}
	}

	// Realized weights and time-based overruns (actual durationMs vs d50Ms = weight * unitMs)
	const realizedWeights = Array.from<number>({ length: n }).fill(0);
	const overrunMsByIndex = Array.from<number>({ length: n }).fill(0);
	for (let i = 0; i < n; i++) {
		const w = plan.weights[i] ?? 0;
		const d50Ms = w * effectiveUnitMs;
		const rec = settled.get(i);
		if (rec) {
			const actualMs = rec.result?.durationMs;
			if (typeof actualMs === "number" && Number.isFinite(actualMs) && actualMs > 0) {
				overrunMsByIndex[i] = Math.max(0, Math.round(actualMs - d50Ms));
				realizedWeights[i] = round4(w + overrunMsByIndex[i]! / effectiveUnitMs);
			} else {
				realizedWeights[i] = w;
				overrunMsByIndex[i] = 0;
			}
		} else {
			realizedWeights[i] = unreachable[i] === 1 ? 0 : w;
			overrunMsByIndex[i] = 0;
		}
	}

	// Dynamic forward pass with realized durations
	const liveES = Array.from<number>({ length: n }).fill(0);
	const liveEF = Array.from<number>({ length: n }).fill(0);
	for (let w = 0; w < plan.waves.length; w++) {
		for (const i of plan.waves[w] ?? []) {
			if (unreachable[i] === 1) continue;
			let es = 0;
			for (const u of plan.depsByIndex[i] ?? []) {
				if (unreachable[u] === 0 && liveEF[u]! > es) {
					es = liveEF[u]!;
				}
			}
			liveES[i] = round4(es);
			liveEF[i] = round4(es + realizedWeights[i]!);
		}
	}

	const liveMakespan = n === 0 ? 0 : round4(Math.max(0, ...liveEF));

	// Dynamic backward pass & remaining weight calculation
	const liveLF = Array.from<number>({ length: n }).fill(liveMakespan);
	const liveLS = Array.from<number>({ length: n }).fill(0);
	const liveFloatByIndex = Array.from<number>({ length: n }).fill(0);
	const liveIsCriticalByIndex = Array.from<boolean>({ length: n }).fill(false);
	const remainingWeightByIndex = Array.from<number>({ length: n }).fill(0);

	for (let w = plan.waves.length - 1; w >= 0; w--) {
		for (const i of plan.waves[w] ?? []) {
			if (unreachable[i] === 1) {
				remainingWeightByIndex[i] = 0;
				liveFloatByIndex[i] = Number.POSITIVE_INFINITY;
				liveIsCriticalByIndex[i] = false;
				continue;
			}
			const reachableSuccs = succByIndex[i]!.filter(v => unreachable[v] === 0);
			const lf = reachableSuccs.length > 0 ? Math.min(...reachableSuccs.map(v => liveLS[v]!)) : liveMakespan;
			liveLF[i] = round4(lf);
			liveLS[i] = round4(lf - realizedWeights[i]!);
			const rawFloat = round4(liveLS[i]! - liveES[i]!);
			liveFloatByIndex[i] = rawFloat <= 1e-6 ? 0 : Math.max(0, rawFloat);
			liveIsCriticalByIndex[i] = liveFloatByIndex[i]! <= 1e-6;

			if (settled.has(i)) {
				remainingWeightByIndex[i] = 0;
			} else {
				let maxSuccRem = 0;
				for (const v of reachableSuccs) {
					if (remainingWeightByIndex[v]! > maxSuccRem) {
						maxSuccRem = remainingWeightByIndex[v]!;
					}
				}
				remainingWeightByIndex[i] = round4((plan.weights[i] ?? 0) + maxSuccRem);
			}
		}
	}

	const unsettledIndices: number[] = [];
	for (let i = 0; i < n; i++) {
		if (!settled.has(i) && unreachable[i] === 0) {
			unsettledIndices.push(i);
		}
	}

	const criticalChainJumped = unsettledIndices.some(i => liveIsCriticalByIndex[i] && !plan.isCritical[i]);

	const activeCriticalPath = unsettledIndices.sort(
		(a, b) =>
			(liveIsCriticalByIndex[a] !== liveIsCriticalByIndex[b] ? (liveIsCriticalByIndex[a] ? -1 : 1) : 0) ||
			(liveFloatByIndex[a] ?? 0) - (liveFloatByIndex[b] ?? 0) ||
			remainingWeightByIndex[b]! - remainingWeightByIndex[a]! ||
			(plan.isCritical[a] !== plan.isCritical[b] ? (plan.isCritical[a] ? -1 : 1) : 0) ||
			(plan.totalFloat[a] ?? 0) - (plan.totalFloat[b] ?? 0) ||
			a - b,
	);

	const criticalChainTotalWeight =
		plan.criticalChainIndices.reduce((acc, idx) => acc + (plan.weights[idx] ?? 0), 0) || 1;
	const completedCriticalWeight = plan.criticalChainIndices.reduce((acc, idx) => {
		const rec = settled.get(idx);
		return rec && rec.failed === false ? acc + (plan.weights[idx] ?? 0) : acc;
	}, 0);
	const criticalChainProgress = round4(Math.min(1, completedCriticalWeight / criticalChainTotalWeight));

	// Time-based CCPM buffer consumption: schedule makespan delay + critical-chain task time overruns + failure penalties
	const makespanOverrunWeight = Math.max(0, liveMakespan - plan.criticalPathLength);
	let criticalTimeOverrunWeight = 0;
	let failurePenaltyWeight = 0;
	for (const [idx, rec] of settled.entries()) {
		const w = plan.weights[idx] ?? 0;
		if (rec.failed) {
			failurePenaltyWeight += rec.optional ? 0.35 * w : w;
		} else {
			if (plan.isCritical[idx] || liveIsCriticalByIndex[idx]) {
				criticalTimeOverrunWeight += (overrunMsByIndex[idx] ?? 0) / effectiveUnitMs;
			}
			if (rec.result?.error || (rec.result?.requests ?? 0) > 25) {
				failurePenaltyWeight += 0.25 * w;
			}
		}
	}
	const timeBufferUsedWeight = Math.max(makespanOverrunWeight, criticalTimeOverrunWeight);
	const totalOverrunMs = Math.round(timeBufferUsedWeight * effectiveUnitMs);
	const bufferUsed = timeBufferUsedWeight + failurePenaltyWeight;

	const bufferConsumptionRatio = round4(plan.projectBuffer > 0 ? bufferUsed / plan.projectBuffer : 0);
	const bufferConsumptionIndex = round4(
		criticalChainProgress > 0
			? bufferConsumptionRatio / Math.max(criticalChainProgress, 0.05)
			: bufferConsumptionRatio > 0
				? 2
				: 0,
	);

	let feverZone: FeverChartZone = "green";
	if (bufferConsumptionRatio > 0.33 + 0.67 * criticalChainProgress) {
		feverZone = "red";
	} else if (bufferConsumptionRatio > 0.15 + 0.5 * criticalChainProgress) {
		feverZone = "yellow";
	}

	let bottleneckIndex: number | undefined = activeCriticalPath[0];
	if (bottleneckIndex === undefined && settled.size > 0) {
		let bestIdx: number | undefined;
		let bestScore = -1;
		for (const [idx, rec] of settled.entries()) {
			const score = (overrunMsByIndex[idx] ?? 0) + (rec.failed ? (plan.weights[idx] ?? 1) * effectiveUnitMs : 0);
			if (score > bestScore) {
				bestScore = score;
				bestIdx = idx;
			}
		}
		bottleneckIndex = bestIdx;
	}

	const shouldSurgeBottleneck = feverZone === "red" || bufferConsumptionIndex > 1.0 || criticalChainJumped;

	return {
		criticalChainProgress,
		bufferConsumptionRatio,
		bufferConsumptionIndex,
		feverZone,
		activeCriticalPath,
		remainingWeightByIndex,
		liveFloatByIndex,
		liveIsCriticalByIndex,
		overrunMsByIndex,
		totalOverrunMs,
		criticalChainJumped,
		bottleneckIndex,
		shouldSurgeBottleneck,
	};
}

/**
 * Format an explicit parent-level signal when a DAG batch experiences Critical-Chain
 * jumping, `RED` Fever Chart penetration, or `BCI > 1.0`.
 */
export function formatFeverChartParentAlert(
	plan: TaskDagPlan,
	state: DynamicCriticalChainState,
	options?: { recursiveStepGateEnabled?: boolean; bottleneckTask?: string },
): string | undefined {
	if (!state.shouldSurgeBottleneck) return undefined;
	const bottleneckName =
		state.bottleneckIndex !== undefined
			? (plan.taskNames[state.bottleneckIndex] ?? `#${state.bottleneckIndex + 1}`)
			: "unknown";
	const pctBuffer = Math.round(state.bufferConsumptionRatio * 100);
	const pctCC = Math.round(state.criticalChainProgress * 100);
	const jumpTag = state.criticalChainJumped ? " · CRITICAL-CHAIN JUMPED" : "";
	const overrunTag = state.totalOverrunMs > 0 ? ` (+${state.totalOverrunMs}ms over d50)` : "";
	let stepRecursionTag = "";
	if (options?.recursiveStepGateEnabled !== false) {
		const stepPlan = evaluateReasoningStepRecursion({
			stepIndex: 1,
			depth: 1,
			currentPromptOrBlock: options?.bottleneckTask || `Resolve bottleneck ${bottleneckName}`,
			consecutiveFailures: 1,
			feverZone: state.feverZone,
		});
		const deltaEvStr = `${stepPlan.efficiency.deltaEv >= 0 ? "+" : ""}${stepPlan.efficiency.deltaEv.toFixed(3)}`;
		stepRecursionTag = ` (evaluateReasoningStepRecursion: ${stepPlan.decision} [${stepPlan.spawnTasks.map(t => t.name).join(", ")}], ΔEV_rec=${deltaEvStr} eligible at d < 3)`;
	}
	return `⚠️ [Critical-Chain Fever Alert: ${state.feverZone.toUpperCase()} · BCI=${state.bufferConsumptionIndex.toFixed(2)} · Buffer=${pctBuffer}% · CC=${pctCC}%${jumpTag}] Active bottleneck: \`${bottleneckName}\`${overrunTag}. Recommended next action: if \`${bottleneckName}\` remains open or uncertain, spawn Set-Based OR probes (\`dependsOnMode: "any"\` or \`dependsOn: ["?Probe1", "?Probe2"]\`) with \`isolated: true\` on \`${bottleneckName}\`${stepRecursionTag}.`;
}

/**
 * Live concurrency gate for a `tasks[]` DAG batch that re-sorts waiting ready tasks
 * by the dynamically recomputed `activeCriticalPath` right before each concurrency
 * permit is granted, and triggers automatic effort surging (`effort: "hi"`) on the
 * active bottleneck when `shouldSurgeBottleneck` is true.
 */
export class DynamicDagSchedulerGate {
	readonly #plan: TaskDagPlan;
	readonly #getMaxConcurrency: () => number;
	readonly #unitMs: number;
	readonly #settled = new Map<number, UpstreamDependencyRecord>();
	readonly #waiters: Array<{
		taskIndex: number;
		resolve: (grant: { state: DynamicCriticalChainState; autoSurgeEffort?: "hi" }) => void;
	}> = [];
	#runningCount = 0;
	#drainScheduled = false;

	constructor(plan: TaskDagPlan, getMaxConcurrency: () => number, unitMs = DEFAULT_CCPM_UNIT_MS) {
		this.#plan = plan;
		this.#getMaxConcurrency = getMaxConcurrency;
		this.#unitMs = unitMs;
	}

	get settledMap(): ReadonlyMap<number, UpstreamDependencyRecord> {
		return this.#settled;
	}

	recordSettled(taskIndex: number, record: UpstreamDependencyRecord): DynamicCriticalChainState {
		this.#settled.set(taskIndex, record);
		return recomputeDynamicCriticalChain(this.#plan, this.#settled, this.#unitMs);
	}

	currentState(): DynamicCriticalChainState {
		return recomputeDynamicCriticalChain(this.#plan, this.#settled, this.#unitMs);
	}

	acquire(
		taskIndex: number,
		signal?: AbortSignal,
	): Promise<{ state: DynamicCriticalChainState; autoSurgeEffort?: "hi" } | "aborted"> {
		if (signal?.aborted) return Promise.resolve("aborted");
		const { promise, resolve } = Promise.withResolvers<
			{ state: DynamicCriticalChainState; autoSurgeEffort?: "hi" } | "aborted"
		>();
		const entry = {
			taskIndex,
			resolve: (grant: { state: DynamicCriticalChainState; autoSurgeEffort?: "hi" }) => {
				signal?.removeEventListener("abort", onAbort);
				resolve(grant);
			},
		};
		const onAbort = () => {
			const idx = this.#waiters.indexOf(entry);
			if (idx >= 0) this.#waiters.splice(idx, 1);
			resolve("aborted");
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		this.#waiters.push(entry);
		this.#scheduleDrain();
		return promise;
	}

	release(taskIndex?: number, record?: UpstreamDependencyRecord): void {
		if (taskIndex !== undefined && record !== undefined) {
			this.#settled.set(taskIndex, record);
		}
		if (this.#runningCount > 0) {
			this.#runningCount -= 1;
		}
		this.#scheduleDrain();
	}

	#scheduleDrain(): void {
		if (this.#drainScheduled) return;
		this.#drainScheduled = true;
		queueMicrotask(() => {
			queueMicrotask(() => {
				queueMicrotask(() => {
					queueMicrotask(() => {
						this.#drainScheduled = false;
						this.#drain();
					});
				});
			});
		});
	}

	#drain(): void {
		const rawMax = this.#getMaxConcurrency();
		const limit = Number.isFinite(rawMax) && rawMax > 0 ? Math.floor(rawMax) : Number.POSITIVE_INFINITY;
		if (this.#runningCount >= limit || this.#waiters.length === 0) return;
		// Promise continuations run after this drain: settlement cannot change its ranking.
		const state = recomputeDynamicCriticalChain(this.#plan, this.#settled, this.#unitMs);
		const rankOf = (idx: number): number => {
			const pos = state.activeCriticalPath.indexOf(idx);
			return pos >= 0 ? pos : Number.MAX_SAFE_INTEGER;
		};
		this.#waiters.sort(
			(a, b) =>
				(this.#plan.waveByIndex[a.taskIndex] ?? 0) - (this.#plan.waveByIndex[b.taskIndex] ?? 0) ||
				rankOf(a.taskIndex) - rankOf(b.taskIndex) ||
				a.taskIndex - b.taskIndex,
		);
		while (this.#runningCount < limit && this.#waiters.length > 0) {
			const winner = this.#waiters.shift()!;
			this.#runningCount += 1;
			const isLeadBottleneck =
				state.activeCriticalPath[0] === winner.taskIndex || state.liveIsCriticalByIndex[winner.taskIndex] === true;
			const autoSurgeEffort = state.shouldSurgeBottleneck && isLeadBottleneck ? "hi" : undefined;
			winner.resolve({ state, autoSurgeEffort });
		}
	}
}

/**
 * Strip nested upstream/telemetry handoff sections from prior waves so only the
 * immediate upstream agent's atomic output propagates (AoT Markov property).
 */
export function contractMarkovianUpstreamText(text: string): string {
	return text
		.replace(/\n*# Upstream Dependency Outputs\n- \*\*[\s\S]*$/, "")
		.replace(/\n*# TDAG Adaptation & Set-Based Pruning\n- Pruned optional branch \*\*[\s\S]*$/, "")
		.replace(/\n*# Critical-Chain & Wave Telemetry\n- Wave \d+\/\d+ · Role: [\s\S]*$/, "")
		.replace(/\n*# Intra-Iteration Recursive Reasoning Checkpoint \[step=[\s\S]*$/, "")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

function truncateText(text: string, maxChars: number): string {
	if (maxChars <= 0 || text.length <= maxChars) return text;
	return `${text.slice(0, maxChars)}… [truncated]`;
}

/**
 * Format settled upstream dependency records as a compact `# Upstream Dependency Outputs`
 * blackboard section (`O(1)` reference + structured summary handoff) and combine with `baseContext`.
 */
export function appendUpstreamDependencyContext(
	baseContext: string | undefined,
	upstream: readonly UpstreamDependencyRecord[],
	targetAgentName?: string,
	telemetry?: DagWaveTelemetryContext,
	limits: { output: number; dependency: number } = {
		output: MAX_UPSTREAM_OUTPUT_CHARS,
		dependency: MAX_UPSTREAM_DEPENDENCY_CHARS,
	},
): string {
	if (upstream.length === 0 && !telemetry?.prunedOptionalRecords?.length) {
		return baseContext ?? "";
	}
	const isVerifier = isVerificationSubagent(targetAgentName);
	const sections: string[] = [];

	if (upstream.length > 0) {
		const lines: string[] = ["# Upstream Dependency Outputs"];
		for (const u of upstream) {
			const outputLimit = u.noSafeContinuation ? 0 : limits.output;
			const dependencyLimit = u.noSafeContinuation ? 0 : limits.dependency;
			const artifactRef = u.result?.outputPath ? `, artifact: \`${u.result.outputPath}\`` : "";
			const header = `- **${u.name}** (\`agent://${u.agentId}\`${artifactRef}):`;
			let rawPayload: string;
			if (u.result?.structuredOutput !== undefined) {
				rawPayload = JSON.stringify(u.result.structuredOutput);
				if (isVerifier) {
					rawPayload = sanitizeVerifierText(rawPayload);
				}
				rawPayload = truncateText(rawPayload, dependencyLimit);
			} else {
				let text = u.result?.output?.trim() || u.errorText?.trim() || "(no output)";
				text = contractMarkovianUpstreamText(text) || "(no output)";
				if (isVerifier) {
					text = sanitizeVerifierText(text);
				}
				rawPayload = truncateText(text, outputLimit);
			}
			const fullEntry = `${header} ${rawPayload}`;
			const entry = truncateText(fullEntry, dependencyLimit);
			lines.push(entry);
			if (rawPayload.endsWith("… [truncated]") || entry !== fullEntry) {
				lines.push(`  Read ${u.continuation ?? `agent://${u.agentId}`} for the full output before relying on it.`);
			}
		}
		sections.push(lines.join("\n"));
	}

	if (telemetry?.prunedOptionalRecords && telemetry.prunedOptionalRecords.length > 0) {
		const prunedLines: string[] = [
			"# TDAG Adaptation & Set-Based Pruning",
			...telemetry.prunedOptionalRecords.map(
				r => `- Pruned optional branch **${r.name}** (\`agent://${r.agentId}\`): ${r.errorText || "failed"}`,
			),
		];
		sections.push(prunedLines.join("\n"));
	}

	if (
		telemetry?.feverState &&
		(telemetry.isCritical || telemetry.feverState.feverZone !== "green" || telemetry.autoSurged)
	) {
		const jumpedCrit =
			telemetry.feverState.criticalChainJumped &&
			telemetry.feverState.liveIsCriticalByIndex[telemetry.taskIndex] === true &&
			!telemetry.isCritical;
		const roleLabel = jumpedCrit
			? "CRITICAL-CHAIN (JUMPED, liveFloat=0)"
			: telemetry.isCritical
				? "CRITICAL-CHAIN (float=0)"
				: `FEEDING (float=${telemetry.totalFloat})`;
		const surgeLabel = telemetry.autoSurged ? " · SURGED: effort=hi" : "";
		const telemetryLines: string[] = [
			"# Critical-Chain & Wave Telemetry",
			`- Wave ${telemetry.waveIndex + 1}/${telemetry.totalWaves} · Role: ${roleLabel} · Fever Chart: ${telemetry.feverState.feverZone.toUpperCase()} (BCI=${telemetry.feverState.bufferConsumptionIndex.toFixed(2)})${surgeLabel}`,
		];
		sections.push(telemetryLines.join("\n"));
	}

	const trimmedBase = baseContext?.trim();
	if (
		trimmedBase &&
		telemetry &&
		telemetry.recursiveStepGateEnabled !== false &&
		((telemetry.prunedOptionalRecords?.length ?? 0) > 0 ||
			telemetry.feverState?.feverZone === "yellow" ||
			telemetry.feverState?.feverZone === "red" ||
			telemetry.autoSurged)
	) {
		const prunedErrorText =
			telemetry.prunedOptionalRecords && telemetry.prunedOptionalRecords.length > 0
				? telemetry.prunedOptionalRecords.map(r => `${r.name}: ${r.errorText || "failed"}`).join("; ")
				: undefined;
		const checkpoint = evaluateReasoningStepCheckpoint({
			assignment: trimmedBase,
			stepIndex: telemetry.waveIndex + 1,
			consecutiveErrors: telemetry.prunedOptionalRecords?.length ?? 0,
			lastErrorText: prunedErrorText,
			feverZone: telemetry.feverState?.feverZone ?? (telemetry.autoSurged ? "red" : undefined),
			bufferConsumptionIndex: telemetry.feverState?.bufferConsumptionIndex,
		});
		if (checkpoint.shouldRecurse && checkpoint.checkpointDirective) {
			sections.push(checkpoint.checkpointDirective);
		}
	}

	const section = sections.join("\n\n");
	return trimmedBase ? `${trimmedBase}\n\n${section}` : section;
}
