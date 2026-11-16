import { spawn, spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import type {
	RsiHyperparameters,
	RsiStructuralRegime,
	ScalableRsiArchive,
	ScalableRsiArchiveEntry,
} from "./recursive-self-improvement";

/**
 * Maximum supported candidate rows `N` for `evolveTensorRsiPopulation`.
 * Supports the 10,000-row evaluation/benchmark contract while bounding memory allocation.
 */
export const MAX_TENSOR_RSI_POPULATION = 20_000;

/** Maximum supported candidate policy feature dimension `K`. */
export const MAX_TENSOR_RSI_FEATURE_DIM = 1_024;

/** Maximum supported evaluation scenario count `M`. */
export const MAX_TENSOR_RSI_SCENARIOS = 4_096;

/** Maximum total cell budget (`N * K + K * M + N * M`) to prevent resource exhaustion. */
export const MAX_TENSOR_RSI_TOTAL_CELLS = 50_000_000;

/** Maximum Multiplicative-Weights trajectory generations `G`. */
export const MAX_TENSOR_RSI_GENERATIONS = 64;

/** Default decisive `float64` reference tolerance for incumbent nonregression and tie resolution. */
export const DEFAULT_TENSOR_RSI_REFERENCE_TOLERANCE = 1e-9;

export type TensorRsiWorkloadMode = "explicit_inputs" | "benchmark_synthetic";

export type TensorRsiEvaluationStatus =
	| "ok"
	| "benchmark_only"
	| "insufficient_evidence"
	| "invalid_input"
	| "cancelled"
	| "disabled"
	| "error";

export type TensorRsiBackendKind =
	| "cublas_sgemm_tf32_mode"
	| "numpy_float64_cpu"
	| "ts_float64_fallback"
	| "none"
	| "error";

/**
 * Provenance metadata required for production (`"explicit_inputs"`) candidate evaluation.
 *
 * Architectural boundary:
 * The candidate vectors and scenario weights evaluated by this module represent
 * task-orchestration / routing / hyperparameter policy configurations (`\Theta`, scenario simplex `\Delta^{M-1}`),
 * NEVER the neural network parameter weights of a cloud or local LLM.
 */
export interface TensorRsiSourceMetadata {
	/** Non-empty identifier of the real data source (e.g. archive snapshot ID, benchmark run ID). */
	sourceId: string;
	/** Human-readable provenance description. */
	description?: string;
	/** ISO-8601 timestamp when candidate/scenario measurements were captured. */
	capturedAt?: string;
	/** Optional structural regime tag. */
	regime?: RsiStructuralRegime;
	/** Dataset kind: production evaluations must NOT use `"synthetic_benchmark_fixture"`. */
	datasetKind?: "empirical_archive" | "recorded_telemetry" | "explicit_matrix" | "synthetic_benchmark_fixture";
}

export interface TensorRsiPopulationOptions {
	/**
	 * Explicit workload mode:
	 * - `"explicit_inputs"` (default): requires real `candidateVectors`/`candidateMatrix`,
	 *   `scenarioMatrix`/`evaluationMatrix`, `candidateIds`, `scenarioIds`, and `sourceMetadata`.
	 *   Missing inputs return `status: "insufficient_evidence"` (`verified: false`) without generating random data.
	 * - `"benchmark_synthetic"`: opt-in synthetic throughput/scaling fixture (supports 10,000+ rows).
	 *   Always returns `status: "benchmark_only"`, `verified: false`, `promotionEligible: false`.
	 */
	workloadMode?: TensorRsiWorkloadMode;
	/**
	 * Explicit `N x K` matrix of candidate policy/routing feature vectors.
	 * Row `baselineCandidateIndex` (default 0) is the incumbent policy.
	 */
	candidateVectors?: readonly (readonly number[])[];
	/** Alias for `candidateVectors` (`N x K` candidate matrix). */
	candidateMatrix?: readonly (readonly number[])[];
	/**
	 * Explicit `K x M` matrix mapping `K` candidate features to `M` evaluation scenarios / routing arms.
	 */
	scenarioMatrix?: readonly (readonly number[])[];
	/** Alias for `scenarioMatrix` (`K x M` evaluation matrix). */
	evaluationMatrix?: readonly (readonly number[])[];
	/** Explicit non-empty unique IDs for each of the `N` candidate rows. Required in `"explicit_inputs"` mode. */
	candidateIds?: readonly string[];
	/** Explicit non-empty unique IDs for each of the `M` scenario columns. Required in `"explicit_inputs"` mode. */
	scenarioIds?: readonly string[];
	/** Provenance metadata for the candidate/scenario matrices. Required in `"explicit_inputs"` mode. */
	sourceMetadata?: TensorRsiSourceMetadata;
	/** Index of the incumbent/baseline candidate in `candidateVectors` (default: 0). */
	baselineCandidateIndex?: number;
	/** Optional ID of the incumbent candidate (resolved against `candidateIds` if provided). */
	incumbentCandidateId?: string;
	/**
	 * Scenario/routing weight distribution over the `M` scenarios (`length === M`, finite, `>= 0`, `sum > 0`).
	 * Normalized to the probability simplex (`sum = 1.0`). Defaults to uniform `1 / M` when omitted.
	 * Note: these are scenario/policy evaluation weights on `\Delta^{M-1}`, NOT cloud LLM neural weights.
	 */
	modelWeights?: readonly number[];
	/**
	 * Optional fixed evaluation objective weights (`length === M`).
	 * Defaults to the normalized initial `modelWeights` (or uniform `1 / M`).
	 * Decisive candidate ranking, `utilityBefore`, `utilityAfter`, and `utilityGain` are always
	 * evaluated on this fixed objective in `float64` reference precision.
	 */
	evaluationWeights?: readonly number[];
	/** Mirror-Descent / Multiplicative-Weights online step size `eta > 0` (default: 0.25). */
	learningRate?: number;
	/** Number of Multiplicative-Weights trajectory generations (default: 1, max: 64). */
	generations?: number;
	/**
	 * Explicit tolerance `>= 0` for decisive `float64` reference ranking and incumbent nonregression
	 * (default: `1e-9`). A candidate must strictly exceed `baselineCandidateScore + referenceTolerance`
	 * in IEEE-754 `float64` reference precision on the fixed evaluation objective to displace the
	 * incumbent or qualify for promotion.
	 */
	referenceTolerance?: number;
	/** Force CPU reference execution in Python even when CUDA/cuBLAS libraries are present. */
	forceCpuFallback?: boolean;
	/** Force in-process TypeScript `Float64Array` execution (also used automatically if Python spawn fails). */
	forceTsFallback?: boolean;
	/** Optional custom Python interpreter executable (default: `"python3"`). */
	pythonExecutable?: string;
	/** Subprocess timeout in milliseconds (default: 30_000). */
	timeoutMs?: number;
	/** Optional AbortSignal for cancellable async execution (`evolveTensorRsiPopulationAsync`). */
	signal?: AbortSignal;

	// --- Synthetic benchmark fixture & legacy call-site signature compatibility ---
	/** Number of virtual RSI candidate rows for `"benchmark_synthetic"` fixture (default: 10,000, max: 20,000). */
	populationSize?: number;
	/** Feature embedding dimension `K` for `"benchmark_synthetic"` fixture (default: 64, max: 1,024). */
	featureDim?: number;
	/** Scenario count `M` for `"benchmark_synthetic"` fixture (default: 256, max: 4,096). */
	scenarioCount?: number;
	/** Deterministic PRNG seed for `"benchmark_synthetic"` fixture (default: 42). */
	seed?: number;
	/**
	 * Retained for call-site signature compatibility only.
	 * Random square QR projection is an identity transform (`Z Z^T = I_K`), not a valid causal
	 * instrumental variable; `ivDebiased` is always reported as `false` and no causal IV claim is made.
	 */
	ivDebiasing?: boolean;
	/**
	 * Retained for call-site signature compatibility only.
	 * No anytime-valid statistical error guarantee is claimed from uncalibrated matrix scores.
	 */
	baselAlpha?: number;
}

export interface TensorRsiPopulationResult {
	/**
	 * `true` ONLY when `status === "ok"`, `workloadMode === "explicit_inputs"` (real candidate & scenario
	 * matrices with IDs and provenance metadata), and the decisive `float64` reference nonregression
	 * contract holds (`nonregressionVerified === true`).
	 * NEVER `true` on `"benchmark_synthetic"`, `"insufficient_evidence"`, `"invalid_input"`, or `"error"`.
	 */
	verified: boolean;
	/** Explicit outcome status. */
	status: TensorRsiEvaluationStatus;
	/** Workload mode executed (`"explicit_inputs"` or `"benchmark_synthetic"`). */
	workloadMode: TensorRsiWorkloadMode;
	/** `true` when synthetic benchmark fixture data was used instead of real candidate/scenario matrices. */
	isSyntheticBenchmark: boolean;
	/**
	 * Honest execution backend identifier:
	 * - `"cublas_sgemm_tf32_mode"`: cuBLAS `cublasSgemm_v2` with `CUBLAS_TF32_TENSOR_OP_MATH` mode requested
	 *   and verified return code `0` (note: handle math mode requests TF32 Tensor Op math on compatible GPUs
	 *   with TF32-rounded inputs, but does not by itself prove hardware Tensor Core instruction dispatch;
	 *   decisive ranking is always recomputed in `float64` reference precision).
	 * - `"numpy_float64_cpu"`: NumPy vectorized CPU matrix multiplication.
	 * - `"ts_float64_fallback"`: In-process TypeScript `Float64Array` reference computation.
	 * - `"none"` / `"error"`: Not executed due to insufficient evidence, invalid input, cancellation, or error.
	 */
	backend: TensorRsiBackendKind | string;
	/** Detected CUDA device name when `backend === "cublas_sgemm_tf32_mode"`, or `null`. */
	cudaDeviceName: string | null;
	/** Detected CUDA compute capability (e.g. `"12.1"`) when available, or `null`. */
	cudaComputeCapability: string | null;
	/** Whether `cublasSetMathMode(handle, CUBLAS_TF32_TENSOR_OP_MATH)` returned status `0`. */
	cublasMathModeSet: boolean;
	/**
	 * Explicit diagnostic reason when CUDA/cuBLAS execution was not used or fell back to CPU/TS
	 * (for example, missing library, failed CUDA runtime/cuBLAS call, `forceCpuFallback`, or `forceTsFallback`),
	 * or `null` when `backend === "cublas_sgemm_tf32_mode"`.
	 */
	cudaFallbackReason?: string | null;
	/** Declared reference precision used for decisive candidate ranking and promotion eligibility. */
	referencePrecision: "float64";
	/** Explicit tolerance used for decisive `float64` ranking, tie resolution, and incumbent nonregression. */
	referenceTolerance: number;
	/**
	 * Maximum absolute difference `max_{i,j} |Y_screen[i,j] - Y_ref_fp64[i,j]|` between TF32-rounded screening
	 * (hardware cuBLAS TF32 mode when `backend === "cublas_sgemm_tf32_mode"`, or software TF32 rounding emulation on CPU/TS)
	 * and `float64` reference.
	 */
	maxTensorCoreAbsDiff: number;
	/** Candidate index selected by raw TF32 screening scores before `float64` reference verification. */
	screeningBestCandidateIndex: number;
	/** Candidate score from raw TF32 screening scores before `float64` reference recomputation. */
	screeningBestCandidateScore: number;
	/** Whether `float64` reference recomputation overrode the raw TF32 screening winner. */
	referenceOverrodeScreening: boolean;
	/** Number of candidates `N`. */
	populationSize: number;
	/** Feature dimension `K`. */
	featureDim: number;
	/** Scenario count `M`. */
	scenarioCount: number;
	/** Number of Multiplicative-Weights generations executed. */
	generations: number;
	/** Always `false`: synthetic square QR is not a valid causal IV; no causal IV guarantee is claimed. */
	ivDebiased: boolean;
	/** Always `0`: no anytime-valid Basel FWER guarantee is claimed without calibrated sequential p-values. */
	baselCumulativeAlpha: number;
	/**
	 * Pure matrix evaluation time in milliseconds (cuBLAS SGEMM kernel time when `backend === "cublas_sgemm_tf32_mode"`;
	 * CPU `float64` matrix evaluation time on `"numpy_float64_cpu"` or `"ts_float64_fallback"` — never a hardware Tensor Core kernel on CPU/TS paths).
	 */
	kernelTimeMs: number;
	/** Total end-to-end wall-clock execution time in milliseconds. */
	endToEndTimeMs: number;
	/**
	 * Matrix evaluation throughput in GFLOP/s (`2 * N * M * K / (kernelTimeMs * 1e6)`).
	 * Reflects hardware cuBLAS SGEMM only when `backend === "cublas_sgemm_tf32_mode"`, and CPU execution otherwise.
	 */
	throughputGflops: number;
	/** End-to-end effective throughput in GFLOP/s (`2 * N * M * K / (endToEndTimeMs * 1e6)`). */
	endToEndThroughputGflops: number;
	/** Index of the baseline/incumbent candidate (default `0`). */
	baselineCandidateIndex: number;
	/** ID of the baseline/incumbent candidate (when `candidateIds` provided). */
	baselineCandidateId: string | null;
	/** Incumbent candidate's decisive `float64` score under the fixed evaluation objective. */
	baselineCandidateScore: number;
	/** Selected candidate index after decisive `float64` reference ranking and incumbent nonregression. */
	bestCandidateIndex: number;
	/** ID of the selected best candidate (when `candidateIds` provided). */
	bestCandidateId: string | null;
	/** Selected candidate's decisive `float64` score under the fixed evaluation objective. */
	bestCandidateScore: number;
	/** Fixed evaluation objective utility of the incumbent (`=== baselineCandidateScore`). */
	utilityBefore: number;
	/** Fixed evaluation objective utility of the selected candidate (`=== bestCandidateScore`). */
	utilityAfter: number;
	/** Fixed evaluation objective gain (`utilityAfter - utilityBefore >= 0`). */
	utilityGain: number;
	/**
	 * Whether a non-incumbent candidate is eligible for promotion:
	 * Requires `status === "ok"`, `workloadMode === "explicit_inputs"`, `nonregressionVerified === true`,
	 * `bestCandidateIndex !== baselineCandidateIndex`, and `bestCandidateScore - baselineCandidateScore > referenceTolerance`
	 * in `float64` reference precision on the fixed evaluation objective.
	 * Never authorized by TensorCore approximate scores alone or by synthetic benchmark fixtures.
	 */
	promotionEligible: boolean;
	/** Whether the finite selection and incumbent nonregression invariants held in `float64` reference precision. */
	nonregressionVerified: boolean;
	/** Decisive `float64` fixed-objective candidate scores for all `N` candidates. */
	referenceCandidateScores: number[];
	/** Per-generation trajectory of fixed-objective `float64` reference scores of the running best nonregressing candidate. */
	trajectoryScores: number[];
	/** Full normalized length-`M` scenario/policy weight vector on the simplex (`sum = 1.0`, never truncated to 16). */
	updatedModelWeights: number[];
	/** Fixed normalized length-`M` evaluation objective weight vector used for decisive ranking. */
	evaluationWeights: number[];
	/** Diagnostic / validation / provenance notes explaining the decision or failure reason. */
	reasons: string[];
}

export interface OptInTensorRsiEvaluationOptions {
	/** Explicit opt-in gate; when `false` or omitted, returns `status: "disabled"` without running. */
	enabled?: boolean;
	/** Optional explicit Tensor RSI input options. */
	options?: TensorRsiPopulationOptions;
	/**
	 * Optional archive entries (or archive instance) to convert into real candidate/scenario matrices
	 * when explicit `candidateVectors`/`scenarioMatrix` are not directly provided.
	 */
	archiveEntries?: readonly ScalableRsiArchiveEntry[];
	archive?: ScalableRsiArchive;
	regime?: RsiStructuralRegime;
	requirePromotedArchiveEntries?: boolean;
	/** Explicit ID of the incumbent archive entry (required when evaluating archive entries unless `baselineCandidateIndex` is set). */
	incumbentId?: string;
	/** Explicit index of the incumbent archive entry (required when evaluating archive entries unless `incumbentId` is set). */
	baselineCandidateIndex?: number;
	/** Optional explicit `4 x M` scenario matrix for archive evaluation. */
	scenarioMatrix?: readonly (readonly number[])[];
	/** Optional explicit length-`M` scenario IDs for archive evaluation. */
	scenarioIds?: readonly string[];
}

export interface OptInTensorRsiEvaluationResult {
	evaluation: TensorRsiPopulationResult;
	/**
	 * Advisory recommended hyperparameter configuration if `archiveEntries`/`archive` were supplied
	 * and a non-incumbent candidate was verified AND `promotionEligible === true`; `null` when the
	 * incumbent is retained or evaluation is not promotion-eligible. Never mutates shared archive state.
	 */
	recommendedParams: RsiHyperparameters | null;
}

interface ValidatedTensorRsiPayload {
	workloadMode: TensorRsiWorkloadMode;
	isSyntheticBenchmark: boolean;
	nPop: number;
	kDim: number;
	mScen: number;
	baselineIndex: number;
	candidateIds: string[];
	scenarioIds: string[];
	learningRate: number;
	generations: number;
	referenceTolerance: number;
	seed: number;
	forceCpuFallback: boolean;
	forceTsFallback: boolean;
	pythonExecutable: string;
	timeoutMs: number;
	/** Flat row-major `Float64Array` of shape `N x K` (present for `"explicit_inputs"`). */
	popFlat?: Float64Array;
	/** Flat row-major `Float64Array` of shape `K x M` (present for `"explicit_inputs"`). */
	scenFlat?: Float64Array;
	/** Normalized length-`M` initial weights (`sum = 1.0`). */
	initWeights: Float64Array;
	/** Normalized length-`M` fixed evaluation weights (`sum = 1.0`). */
	evalWeights: Float64Array;
	sourceMetadata?: TensorRsiSourceMetadata;
}

function round8(value: number): number {
	return Math.round(value * 1e8) / 1e8;
}

/**
 * Shewchuk's exact adaptive floating-point summation (identical to Python `math.fsum`).
 * Eliminates intermediate catastrophic cancellation across arbitrary magnitude scales
 * (e.g. `[1e16, 3, -1e16]` -> `3.0`). Returns `NaN` if any input or intermediate sum
 * is non-finite (`NaN` or `±Infinity`).
 */
export function fsum(values: ArrayLike<number>, length = values.length): number {
	const partials: number[] = [];
	for (let idx = 0; idx < length; idx++) {
		let x = values[idx]!;
		if (!Number.isFinite(x)) {
			return Number.NaN;
		}
		let i = 0;
		for (let j = 0; j < partials.length; j++) {
			let y = partials[j]!;
			if (Math.abs(x) < Math.abs(y)) {
				const tmp = x;
				x = y;
				y = tmp;
			}
			const hi = x + y;
			if (!Number.isFinite(hi)) {
				return Number.NaN;
			}
			const yr = hi - x;
			const lo = y - yr;
			if (lo !== 0.0) {
				partials[i++] = lo;
			}
			x = hi;
		}
		partials.length = i;
		if (x !== 0.0) {
			partials.push(x);
		}
	}
	if (partials.length === 0) {
		return 0.0;
	}
	let total = partials[partials.length - 1]!;
	for (let j = partials.length - 2; j >= 0; j--) {
		total += partials[j]!;
		if (!Number.isFinite(total)) {
			return Number.NaN;
		}
	}
	return total;
}

/**
 * Normalize a non-negative weight vector onto the probability simplex `\Delta^{M-1}`
 * and adjust the largest coordinate so the IEEE-754 `float64` left-to-right sum
 * `weights.reduce((a, b) => a + b, 0)` equals `1.0` exactly without string-rounding drift.
 */
function normalizeSimplexWeightsExact(raw: ArrayLike<number>, length = raw.length): number[] {
	if (length === 0) return [];
	const total = fsum(raw, length);
	if (!Number.isFinite(total) || !(total > 0)) {
		return [];
	}
	const out = new Array<number>(length);
	let maxIdx = 0;
	for (let i = 0; i < length; i++) {
		const val = raw[i]! / total;
		out[i] = val;
		if (val > out[maxIdx]!) {
			maxIdx = i;
		}
	}
	for (let iter = 0; iter < 3; iter++) {
		const curSum = out.reduce((acc, v) => acc + v, 0);
		const diff = 1.0 - curSum;
		if (diff === 0) break;
		const adjusted = out[maxIdx]! + diff;
		if (adjusted >= 0 && Number.isFinite(adjusted)) {
			out[maxIdx] = adjusted;
		}
	}
	return out;
}

function createEmptyResult(
	status: TensorRsiEvaluationStatus,
	workloadMode: TensorRsiWorkloadMode,
	reasons: string[],
	dims?: {
		populationSize?: number;
		featureDim?: number;
		scenarioCount?: number;
		generations?: number;
		baselineCandidateIndex?: number;
		referenceTolerance?: number;
		backend?: TensorRsiBackendKind;
		endToEndTimeMs?: number;
		cudaFallbackReason?: string | null;
	},
): TensorRsiPopulationResult {
	return {
		verified: false,
		status,
		workloadMode,
		isSyntheticBenchmark: workloadMode === "benchmark_synthetic",
		backend: dims?.backend ?? (status === "error" ? "error" : "none"),
		cudaDeviceName: null,
		cudaComputeCapability: null,
		cublasMathModeSet: false,
		cudaFallbackReason: dims?.cudaFallbackReason ?? null,
		referencePrecision: "float64",
		referenceTolerance: dims?.referenceTolerance ?? DEFAULT_TENSOR_RSI_REFERENCE_TOLERANCE,
		maxTensorCoreAbsDiff: 0,
		screeningBestCandidateIndex: dims?.baselineCandidateIndex ?? 0,
		screeningBestCandidateScore: 0,
		referenceOverrodeScreening: false,
		populationSize: dims?.populationSize ?? 0,
		featureDim: dims?.featureDim ?? 0,
		scenarioCount: dims?.scenarioCount ?? 0,
		generations: dims?.generations ?? 0,
		ivDebiased: false,
		baselCumulativeAlpha: 0,
		kernelTimeMs: 0,
		endToEndTimeMs: round8(dims?.endToEndTimeMs ?? 0),
		throughputGflops: 0,
		endToEndThroughputGflops: 0,
		baselineCandidateIndex: dims?.baselineCandidateIndex ?? 0,
		baselineCandidateId: null,
		baselineCandidateScore: 0,
		bestCandidateIndex: dims?.baselineCandidateIndex ?? 0,
		bestCandidateId: null,
		bestCandidateScore: 0,
		utilityBefore: 0,
		utilityAfter: 0,
		utilityGain: 0,
		promotionEligible: false,
		nonregressionVerified: false,
		referenceCandidateScores: [],
		trajectoryScores: [],
		updatedModelWeights: [],
		evaluationWeights: [],
		reasons,
	};
}

function validateAndNormalizeSimplexWeights(
	raw: readonly number[] | undefined,
	mScen: number,
	label: string,
): { ok: true; weights: Float64Array } | { ok: false; reason: string } {
	if (raw === undefined) {
		const rawUniform = new Float64Array(mScen);
		rawUniform.fill(1.0);
		const exact = normalizeSimplexWeightsExact(rawUniform, mScen);
		return { ok: true, weights: Float64Array.from(exact) };
	}
	if (!Array.isArray(raw) || raw.length !== mScen) {
		return {
			ok: false,
			reason: `${label} length (${Array.isArray(raw) ? raw.length : "non-array"}) must equal scenarioCount (${mScen}).`,
		};
	}
	const out = new Float64Array(mScen);
	for (let j = 0; j < mScen; j++) {
		const v = raw[j];
		if (typeof v !== "number" || !Number.isFinite(v)) {
			return { ok: false, reason: `${label}[${j}] must be a finite number.` };
		}
		if (v < 0) {
			return { ok: false, reason: `${label}[${j}] must be non-negative (got ${v}).` };
		}
		out[j] = v;
	}
	const sum = fsum(out, mScen);
	if (!(sum > 0) || !Number.isFinite(sum)) {
		return { ok: false, reason: `${label} must have a strictly positive finite sum (got ${sum}).` };
	}
	const exact = normalizeSimplexWeightsExact(out, mScen);
	return { ok: true, weights: Float64Array.from(exact) };
}

function validateStringIdArray(
	ids: readonly string[] | undefined,
	expectedLen: number,
	label: string,
): { ok: true; ids: string[] } | { ok: false; reason: string } {
	if (!Array.isArray(ids) || ids.length !== expectedLen) {
		return {
			ok: false,
			reason: `${label} must be provided with exact length ${expectedLen} (got ${Array.isArray(ids) ? ids.length : "missing"}).`,
		};
	}
	const normalized: string[] = [];
	const seen = new Set<string>();
	for (let i = 0; i < expectedLen; i++) {
		const raw = ids[i];
		if (typeof raw !== "string" || raw.trim().length === 0) {
			return { ok: false, reason: `${label}[${i}] must be a non-empty string.` };
		}
		const trimmed = raw.trim();
		if (seen.has(trimmed)) {
			return { ok: false, reason: `${label} contains duplicate identifier "${trimmed}" at index ${i}.` };
		}
		seen.add(trimmed);
		normalized.push(trimmed);
	}
	return { ok: true, ids: normalized };
}

function validateOptions(
	options: TensorRsiPopulationOptions,
): { ok: true; payload: ValidatedTensorRsiPayload } | { ok: false; result: TensorRsiPopulationResult } {
	const t0 = performance.now();
	const workloadMode: TensorRsiWorkloadMode =
		options.workloadMode === "benchmark_synthetic" ? "benchmark_synthetic" : "explicit_inputs";

	const learningRate = options.learningRate ?? 0.25;
	if (typeof learningRate !== "number" || !Number.isFinite(learningRate) || learningRate <= 0 || learningRate > 10) {
		return {
			ok: false,
			result: createEmptyResult(
				"invalid_input",
				workloadMode,
				[`learningRate must be a finite number in (0, 10] (got ${String(learningRate)}).`],
				{ endToEndTimeMs: performance.now() - t0 },
			),
		};
	}

	const generations = options.generations ?? 1;
	if (
		typeof generations !== "number" ||
		!Number.isInteger(generations) ||
		generations < 1 ||
		generations > MAX_TENSOR_RSI_GENERATIONS
	) {
		return {
			ok: false,
			result: createEmptyResult(
				"invalid_input",
				workloadMode,
				[`generations must be an integer in [1, ${MAX_TENSOR_RSI_GENERATIONS}] (got ${String(generations)}).`],
				{ endToEndTimeMs: performance.now() - t0 },
			),
		};
	}

	const referenceTolerance = options.referenceTolerance ?? DEFAULT_TENSOR_RSI_REFERENCE_TOLERANCE;
	if (
		typeof referenceTolerance !== "number" ||
		!Number.isFinite(referenceTolerance) ||
		referenceTolerance < 0 ||
		referenceTolerance > 1
	) {
		return {
			ok: false,
			result: createEmptyResult(
				"invalid_input",
				workloadMode,
				[`referenceTolerance must be a finite number in [0, 1] (got ${String(referenceTolerance)}).`],
				{ endToEndTimeMs: performance.now() - t0 },
			),
		};
	}

	const timeoutMs = options.timeoutMs ?? 30_000;
	if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		return {
			ok: false,
			result: createEmptyResult(
				"invalid_input",
				workloadMode,
				[`timeoutMs must be a positive finite number (got ${String(timeoutMs)}).`],
				{ endToEndTimeMs: performance.now() - t0 },
			),
		};
	}

	if (workloadMode === "benchmark_synthetic") {
		const nPop = options.populationSize ?? 10_000;
		const kDim = options.featureDim ?? 64;
		const mScen = options.scenarioCount ?? 256;
		const seed = options.seed ?? 42;
		if (
			!Number.isInteger(nPop) ||
			nPop < 2 ||
			nPop > MAX_TENSOR_RSI_POPULATION ||
			!Number.isInteger(kDim) ||
			kDim < 1 ||
			kDim > MAX_TENSOR_RSI_FEATURE_DIM ||
			!Number.isInteger(mScen) ||
			mScen < 1 ||
			mScen > MAX_TENSOR_RSI_SCENARIOS ||
			!Number.isInteger(seed)
		) {
			return {
				ok: false,
				result: createEmptyResult(
					"invalid_input",
					workloadMode,
					[
						`Invalid synthetic benchmark dimensions: populationSize=${String(nPop)} (2..${MAX_TENSOR_RSI_POPULATION}), featureDim=${String(kDim)} (1..${MAX_TENSOR_RSI_FEATURE_DIM}), scenarioCount=${String(mScen)} (1..${MAX_TENSOR_RSI_SCENARIOS}).`,
					],
					{
						populationSize: typeof nPop === "number" ? nPop : 0,
						featureDim: typeof kDim === "number" ? kDim : 0,
						scenarioCount: typeof mScen === "number" ? mScen : 0,
						generations,
						referenceTolerance,
						endToEndTimeMs: performance.now() - t0,
					},
				),
			};
		}
		const totalCells = nPop * kDim + kDim * mScen + nPop * mScen;
		if (totalCells > MAX_TENSOR_RSI_TOTAL_CELLS) {
			return {
				ok: false,
				result: createEmptyResult(
					"invalid_input",
					workloadMode,
					[`Total matrix cell count (${totalCells}) exceeds resource limit (${MAX_TENSOR_RSI_TOTAL_CELLS}).`],
					{
						populationSize: nPop,
						featureDim: kDim,
						scenarioCount: mScen,
						generations,
						referenceTolerance,
						endToEndTimeMs: performance.now() - t0,
					},
				),
			};
		}
		const baselineIndex = options.baselineCandidateIndex ?? 0;
		if (!Number.isInteger(baselineIndex) || baselineIndex < 0 || baselineIndex >= nPop) {
			return {
				ok: false,
				result: createEmptyResult(
					"invalid_input",
					workloadMode,
					[`baselineCandidateIndex (${String(baselineIndex)}) must be in [0, ${nPop - 1}].`],
					{
						populationSize: nPop,
						featureDim: kDim,
						scenarioCount: mScen,
						generations,
						referenceTolerance,
						endToEndTimeMs: performance.now() - t0,
					},
				),
			};
		}
		const wInitRes = validateAndNormalizeSimplexWeights(options.modelWeights, mScen, "modelWeights");
		if (!wInitRes.ok) {
			return {
				ok: false,
				result: createEmptyResult("invalid_input", workloadMode, [wInitRes.reason], {
					populationSize: nPop,
					featureDim: kDim,
					scenarioCount: mScen,
					generations,
					referenceTolerance,
					endToEndTimeMs: performance.now() - t0,
				}),
			};
		}
		const wEvalRes =
			options.evaluationWeights !== undefined
				? validateAndNormalizeSimplexWeights(options.evaluationWeights, mScen, "evaluationWeights")
				: wInitRes;
		if (!wEvalRes.ok) {
			return {
				ok: false,
				result: createEmptyResult("invalid_input", workloadMode, [wEvalRes.reason], {
					populationSize: nPop,
					featureDim: kDim,
					scenarioCount: mScen,
					generations,
					referenceTolerance,
					endToEndTimeMs: performance.now() - t0,
				}),
			};
		}

		return {
			ok: true,
			payload: {
				workloadMode: "benchmark_synthetic",
				isSyntheticBenchmark: true,
				nPop,
				kDim,
				mScen,
				baselineIndex,
				candidateIds: [],
				scenarioIds: [],
				learningRate,
				generations,
				referenceTolerance,
				seed,
				forceCpuFallback: options.forceCpuFallback === true,
				forceTsFallback: options.forceTsFallback === true,
				pythonExecutable: options.pythonExecutable ?? "python3",
				timeoutMs,
				initWeights: wInitRes.weights,
				evalWeights: wEvalRes.weights,
				sourceMetadata: {
					sourceId: options.sourceMetadata?.sourceId ?? `synthetic-benchmark-seed-${seed}`,
					description: "Synthetic benchmark fixture (never certified as real policy improvement)",
					datasetKind: "synthetic_benchmark_fixture",
				},
			},
		};
	}

	// Explicit production inputs mode: require real matrices + IDs + sourceMetadata
	const rawCand = options.candidateVectors ?? options.candidateMatrix;
	const rawScen = options.scenarioMatrix ?? options.evaluationMatrix;
	if (
		rawCand === undefined ||
		rawScen === undefined ||
		options.candidateIds === undefined ||
		options.scenarioIds === undefined ||
		options.sourceMetadata === undefined
	) {
		const missing: string[] = [];
		if (rawCand === undefined) missing.push("candidateVectors/candidateMatrix");
		if (rawScen === undefined) missing.push("scenarioMatrix/evaluationMatrix");
		if (options.candidateIds === undefined) missing.push("candidateIds");
		if (options.scenarioIds === undefined) missing.push("scenarioIds");
		if (options.sourceMetadata === undefined) missing.push("sourceMetadata");
		return {
			ok: false,
			result: createEmptyResult(
				"insufficient_evidence",
				"explicit_inputs",
				[
					`Missing required real evaluation inputs (${missing.join(", ")}). Random synthetic matrices are never generated or certified as real policy utility; pass workloadMode: "benchmark_synthetic" only for explicit throughput benchmarking.`,
				],
				{
					generations,
					referenceTolerance,
					endToEndTimeMs: performance.now() - t0,
				},
			),
		};
	}

	if (
		typeof options.sourceMetadata.sourceId !== "string" ||
		options.sourceMetadata.sourceId.trim().length === 0 ||
		options.sourceMetadata.datasetKind === "synthetic_benchmark_fixture"
	) {
		return {
			ok: false,
			result: createEmptyResult(
				"insufficient_evidence",
				"explicit_inputs",
				[
					"sourceMetadata must include a non-empty sourceId and must not have datasetKind='synthetic_benchmark_fixture' in explicit_inputs mode.",
				],
				{
					generations,
					referenceTolerance,
					endToEndTimeMs: performance.now() - t0,
				},
			),
		};
	}

	if (!Array.isArray(rawCand) || rawCand.length === 0 || !Array.isArray(rawCand[0]) || rawCand[0].length === 0) {
		return {
			ok: false,
			result: createEmptyResult(
				"invalid_input",
				"explicit_inputs",
				["candidateVectors must be a non-empty 2D matrix of shape N x K (N >= 1, K >= 1)."],
				{
					generations,
					referenceTolerance,
					endToEndTimeMs: performance.now() - t0,
				},
			),
		};
	}

	const nPop = rawCand.length;
	const kDim = rawCand[0].length;
	if (nPop > MAX_TENSOR_RSI_POPULATION || kDim > MAX_TENSOR_RSI_FEATURE_DIM) {
		return {
			ok: false,
			result: createEmptyResult(
				"invalid_input",
				"explicit_inputs",
				[
					`candidateVectors shape (${nPop} x ${kDim}) exceeds resource limits (${MAX_TENSOR_RSI_POPULATION} x ${MAX_TENSOR_RSI_FEATURE_DIM}).`,
				],
				{
					populationSize: nPop,
					featureDim: kDim,
					generations,
					referenceTolerance,
					endToEndTimeMs: performance.now() - t0,
				},
			),
		};
	}

	if (!Array.isArray(rawScen) || rawScen.length !== kDim || !Array.isArray(rawScen[0]) || rawScen[0].length === 0) {
		return {
			ok: false,
			result: createEmptyResult(
				"invalid_input",
				"explicit_inputs",
				[
					`scenarioMatrix must be a non-empty 2D matrix of shape K x M matching featureDim K=${kDim} (got rows=${Array.isArray(rawScen) ? rawScen.length : "non-array"}).`,
				],
				{
					populationSize: nPop,
					featureDim: kDim,
					generations,
					referenceTolerance,
					endToEndTimeMs: performance.now() - t0,
				},
			),
		};
	}

	const mScen = rawScen[0].length;
	if (mScen > MAX_TENSOR_RSI_SCENARIOS) {
		return {
			ok: false,
			result: createEmptyResult(
				"invalid_input",
				"explicit_inputs",
				[`scenarioMatrix column count M=${mScen} exceeds resource limit (${MAX_TENSOR_RSI_SCENARIOS}).`],
				{
					populationSize: nPop,
					featureDim: kDim,
					scenarioCount: mScen,
					generations,
					referenceTolerance,
					endToEndTimeMs: performance.now() - t0,
				},
			),
		};
	}

	const totalCells = nPop * kDim + kDim * mScen + nPop * mScen;
	if (totalCells > MAX_TENSOR_RSI_TOTAL_CELLS) {
		return {
			ok: false,
			result: createEmptyResult(
				"invalid_input",
				"explicit_inputs",
				[`Total matrix cell count (${totalCells}) exceeds resource limit (${MAX_TENSOR_RSI_TOTAL_CELLS}).`],
				{
					populationSize: nPop,
					featureDim: kDim,
					scenarioCount: mScen,
					generations,
					referenceTolerance,
					endToEndTimeMs: performance.now() - t0,
				},
			),
		};
	}

	const candIdsRes = validateStringIdArray(options.candidateIds, nPop, "candidateIds");
	if (!candIdsRes.ok) {
		return {
			ok: false,
			result: createEmptyResult("invalid_input", "explicit_inputs", [candIdsRes.reason], {
				populationSize: nPop,
				featureDim: kDim,
				scenarioCount: mScen,
				generations,
				referenceTolerance,
				endToEndTimeMs: performance.now() - t0,
			}),
		};
	}

	const scenIdsRes = validateStringIdArray(options.scenarioIds, mScen, "scenarioIds");
	if (!scenIdsRes.ok) {
		return {
			ok: false,
			result: createEmptyResult("invalid_input", "explicit_inputs", [scenIdsRes.reason], {
				populationSize: nPop,
				featureDim: kDim,
				scenarioCount: mScen,
				generations,
				referenceTolerance,
				endToEndTimeMs: performance.now() - t0,
			}),
		};
	}

	let baselineIndex = options.baselineCandidateIndex ?? 0;
	if (options.incumbentCandidateId !== undefined) {
		const idx = candIdsRes.ids.indexOf(options.incumbentCandidateId.trim());
		if (idx === -1) {
			return {
				ok: false,
				result: createEmptyResult(
					"invalid_input",
					"explicit_inputs",
					[`incumbentCandidateId "${options.incumbentCandidateId}" not found in candidateIds.`],
					{
						populationSize: nPop,
						featureDim: kDim,
						scenarioCount: mScen,
						generations,
						referenceTolerance,
						endToEndTimeMs: performance.now() - t0,
					},
				),
			};
		}
		if (options.baselineCandidateIndex !== undefined && options.baselineCandidateIndex !== idx) {
			return {
				ok: false,
				result: createEmptyResult(
					"invalid_input",
					"explicit_inputs",
					[
						`baselineCandidateIndex (${options.baselineCandidateIndex}) conflicts with incumbentCandidateId "${options.incumbentCandidateId}" at index ${idx}.`,
					],
					{
						populationSize: nPop,
						featureDim: kDim,
						scenarioCount: mScen,
						generations,
						referenceTolerance,
						endToEndTimeMs: performance.now() - t0,
					},
				),
			};
		}
		baselineIndex = idx;
	}

	if (!Number.isInteger(baselineIndex) || baselineIndex < 0 || baselineIndex >= nPop) {
		return {
			ok: false,
			result: createEmptyResult(
				"invalid_input",
				"explicit_inputs",
				[`baselineCandidateIndex (${String(baselineIndex)}) must be an integer in [0, ${nPop - 1}].`],
				{
					populationSize: nPop,
					featureDim: kDim,
					scenarioCount: mScen,
					generations,
					referenceTolerance,
					endToEndTimeMs: performance.now() - t0,
				},
			),
		};
	}

	const popFlat = new Float64Array(nPop * kDim);
	for (let i = 0; i < nPop; i++) {
		const row = rawCand[i];
		if (!Array.isArray(row) || row.length !== kDim) {
			return {
				ok: false,
				result: createEmptyResult(
					"invalid_input",
					"explicit_inputs",
					[
						`candidateVectors[${i}] length (${Array.isArray(row) ? row.length : "non-array"}) must equal K=${kDim}.`,
					],
					{
						populationSize: nPop,
						featureDim: kDim,
						scenarioCount: mScen,
						generations,
						referenceTolerance,
						endToEndTimeMs: performance.now() - t0,
					},
				),
			};
		}
		const rowOffset = i * kDim;
		for (let k = 0; k < kDim; k++) {
			const v = row[k];
			if (typeof v !== "number" || !Number.isFinite(v)) {
				return {
					ok: false,
					result: createEmptyResult(
						"invalid_input",
						"explicit_inputs",
						[`candidateVectors[${i}][${k}] must be a finite number (got ${String(v)}).`],
						{
							populationSize: nPop,
							featureDim: kDim,
							scenarioCount: mScen,
							generations,
							referenceTolerance,
							endToEndTimeMs: performance.now() - t0,
						},
					),
				};
			}
			popFlat[rowOffset + k] = v;
		}
	}

	const scenFlat = new Float64Array(kDim * mScen);
	for (let k = 0; k < kDim; k++) {
		const row = rawScen[k];
		if (!Array.isArray(row) || row.length !== mScen) {
			return {
				ok: false,
				result: createEmptyResult(
					"invalid_input",
					"explicit_inputs",
					[
						`scenarioMatrix[${k}] length (${Array.isArray(row) ? row.length : "non-array"}) must equal M=${mScen}.`,
					],
					{
						populationSize: nPop,
						featureDim: kDim,
						scenarioCount: mScen,
						generations,
						referenceTolerance,
						endToEndTimeMs: performance.now() - t0,
					},
				),
			};
		}
		const rowOffset = k * mScen;
		for (let m = 0; m < mScen; m++) {
			const v = row[m];
			if (typeof v !== "number" || !Number.isFinite(v)) {
				return {
					ok: false,
					result: createEmptyResult(
						"invalid_input",
						"explicit_inputs",
						[`scenarioMatrix[${k}][${m}] must be a finite number (got ${String(v)}).`],
						{
							populationSize: nPop,
							featureDim: kDim,
							scenarioCount: mScen,
							generations,
							referenceTolerance,
							endToEndTimeMs: performance.now() - t0,
						},
					),
				};
			}
			scenFlat[rowOffset + m] = v;
		}
	}
	if (nPop < 2) {
		return {
			ok: false,
			result: createEmptyResult(
				"insufficient_evidence",
				"explicit_inputs",
				[
					"At least N >= 2 candidates (incumbent plus at least one challenger) are required for non-vacuous population evaluation (got N=1).",
				],
				{
					populationSize: nPop,
					featureDim: kDim,
					scenarioCount: mScen,
					generations,
					baselineCandidateIndex: baselineIndex,
					referenceTolerance,
					endToEndTimeMs: performance.now() - t0,
				},
			),
		};
	}

	const wInitRes = validateAndNormalizeSimplexWeights(options.modelWeights, mScen, "modelWeights");
	if (!wInitRes.ok) {
		return {
			ok: false,
			result: createEmptyResult("invalid_input", "explicit_inputs", [wInitRes.reason], {
				populationSize: nPop,
				featureDim: kDim,
				scenarioCount: mScen,
				generations,
				referenceTolerance,
				endToEndTimeMs: performance.now() - t0,
			}),
		};
	}

	const wEvalRes =
		options.evaluationWeights !== undefined
			? validateAndNormalizeSimplexWeights(options.evaluationWeights, mScen, "evaluationWeights")
			: wInitRes;
	if (!wEvalRes.ok) {
		return {
			ok: false,
			result: createEmptyResult("invalid_input", "explicit_inputs", [wEvalRes.reason], {
				populationSize: nPop,
				featureDim: kDim,
				scenarioCount: mScen,
				generations,
				referenceTolerance,
				endToEndTimeMs: performance.now() - t0,
			}),
		};
	}

	return {
		ok: true,
		payload: {
			workloadMode: "explicit_inputs",
			isSyntheticBenchmark: false,
			nPop,
			kDim,
			mScen,
			baselineIndex,
			candidateIds: candIdsRes.ids,
			scenarioIds: scenIdsRes.ids,
			learningRate,
			generations,
			referenceTolerance,
			seed: options.seed ?? 42,
			forceCpuFallback: options.forceCpuFallback === true,
			forceTsFallback: options.forceTsFallback === true,
			pythonExecutable: options.pythonExecutable ?? "python3",
			timeoutMs,
			popFlat,
			scenFlat,
			initWeights: wInitRes.weights,
			evalWeights: wEvalRes.weights,
			sourceMetadata: {
				...options.sourceMetadata,
				sourceId: options.sourceMetadata.sourceId.trim(),
			},
		},
	};
}

/**
 * Round an IEEE-754 `float64` value to 19-bit TensorFloat-32 (`TF32`: 1 sign bit,
 * 8 exponent bits, 10 mantissa bits) using round-to-nearest-even on bit 13 of the
 * IEEE-754 `float32` representation, matching the cuBLAS `CUBLAS_TF32_TENSOR_OP_MATH`
 * input conversion documented at `https://docs.nvidia.com/cuda/cublas`.
 */
export function roundFloat64ToTf32(value: number): number {
	const buf = new ArrayBuffer(4);
	const f32 = new Float32Array(buf);
	const u32 = new Uint32Array(buf);
	f32[0] = value;
	const bits = u32[0]!;
	// NaN / Inf preserve exponent bits
	if ((bits & 0x7f80_0000) === 0x7f80_0000) {
		return f32[0]!;
	}
	const lsb = (bits >>> 13) & 1;
	const roundBias = 0x0fff + lsb;
	u32[0] = (bits + roundBias) & 0xffff_e000;
	return f32[0]!;
}

const VELTKAMP_SPLITTER = 134_217_729.0; // 2^27 + 1
const TWO_PROD_SPLIT_HIGH = 2.0 ** 995;
const TWO_PROD_SPLIT_LOW = 2.0 ** -968;
const TWO_PROD_SCALE_DOWN = 2.0 ** -54;
const TWO_PROD_SCALE_UP = 2.0 ** 54;

/**
 * Veltkamp/Dekker error-free product transformation (`a * b = p + err` exactly in reals
 * for all non-overflowing IEEE-754 `float64` products), writing `p` to `out[offset]` and
 * `err` to `out[offset + 1]`. Returns `false` if `a * b` overflows or is non-finite.
 */
function pushTwoProduct(a: number, b: number, out: Float64Array, offset: number): boolean {
	const p = a * b;
	if (!Number.isFinite(p)) {
		return false;
	}
	if (p === 0.0) {
		out[offset] = 0.0;
		out[offset + 1] = 0.0;
		return true;
	}
	let sa = a;
	let sb = b;
	let scale = 1.0;
	const absA = Math.abs(sa);
	if (absA > TWO_PROD_SPLIT_HIGH) {
		sa *= TWO_PROD_SCALE_DOWN;
		scale *= TWO_PROD_SCALE_UP;
	} else if (absA < TWO_PROD_SPLIT_LOW) {
		sa *= TWO_PROD_SCALE_UP;
		scale *= TWO_PROD_SCALE_DOWN;
	}
	const absB = Math.abs(sb);
	if (absB > TWO_PROD_SPLIT_HIGH) {
		sb *= TWO_PROD_SCALE_DOWN;
		scale *= TWO_PROD_SCALE_UP;
	} else if (absB < TWO_PROD_SPLIT_LOW) {
		sb *= TWO_PROD_SCALE_UP;
		scale *= TWO_PROD_SCALE_DOWN;
	}
	const sp = p / scale;
	const ca = VELTKAMP_SPLITTER * sa;
	const aHi = ca - (ca - sa);
	const aLo = sa - aHi;
	const cb = VELTKAMP_SPLITTER * sb;
	const bHi = cb - (cb - sb);
	const bLo = sb - bHi;
	const err = (aHi * bHi - sp + aHi * bLo + aLo * bHi + aLo * bLo) * scale;
	out[offset] = p;
	out[offset + 1] = Number.isFinite(err) ? err : 0.0;
	return true;
}

/**
 * Compute candidate `candidateIdx`'s exact compensated `float64` scenario row `Y_ref[candidateIdx, :]`
 * and weighted objective score `s_ref[candidateIdx]` using Veltkamp/Dekker `TwoProduct` + Shewchuk's `fsum`.
 * Returns `NaN` if any intermediate product or sum overflows or is non-finite.
 */
function computeCandidateReferenceRowAndScore(
	popFlat: Float64Array,
	scenFlat: Float64Array,
	evalWeights: Float64Array,
	candidateIdx: number,
	kDim: number,
	mScen: number,
	yRowOut?: Float64Array,
	yRowOffset = 0,
	kScratch?: Float64Array,
	mScratch?: Float64Array,
): number {
	const kBuf = kScratch && kScratch.length >= 2 * kDim ? kScratch : new Float64Array(2 * kDim);
	const mBuf = mScratch && mScratch.length >= 2 * mScen ? mScratch : new Float64Array(2 * mScen);
	const pRow = candidateIdx * kDim;
	for (let m = 0; m < mScen; m++) {
		for (let k = 0; k < kDim; k++) {
			if (!pushTwoProduct(popFlat[pRow + k]!, scenFlat[k * mScen + m]!, kBuf, 2 * k)) {
				return Number.NaN;
			}
		}
		const yVal = fsum(kBuf, 2 * kDim);
		if (!Number.isFinite(yVal)) {
			return Number.NaN;
		}
		if (yRowOut) {
			yRowOut[yRowOffset + m] = yVal;
		}
		if (!pushTwoProduct(yVal, evalWeights[m]!, mBuf, 2 * m)) {
			return Number.NaN;
		}
	}
	return fsum(mBuf, 2 * mScen);
}

/**
 * Deterministic TypeScript `Float64Array` reference and fallback evaluator.
 * Executes the exact same TF32 screening + `float64` reference ranking +
 * Multiplicative-Weights update when Python is unavailable or `forceTsFallback` is set.
 */
function runTsFloat64Fallback(
	payload: ValidatedTensorRsiPayload,
	startWallMs: number,
	fallbackReason?: string,
): TensorRsiPopulationResult {
	const { nPop, kDim, mScen, baselineIndex, learningRate, generations, referenceTolerance } = payload;

	let popFlat = payload.popFlat;
	let scenFlat = payload.scenFlat;
	if (!popFlat || !scenFlat) {
		// Deterministic xorshift64* synthetic fixture generator when TS fallback is used in benchmark_synthetic mode
		popFlat = new Float64Array(nPop * kDim);
		scenFlat = new Float64Array(kDim * mScen);
		let state = BigInt(payload.seed || 42) ^ 0x9e3779b97f4a7c15n;
		const nextGaussian = (): number => {
			const nextU = (): number => {
				state ^= state >> 12n;
				state ^= (state << 25n) & 0xffffffffffffffffn;
				state ^= state >> 27n;
				const mult = (state * 0x2545f4914f6cdd1dn) & 0xffffffffffffffffn;
				return Number(mult >> 11n) / 9007199254740992;
			};
			const u1 = Math.max(1e-12, nextU());
			const u2 = nextU();
			return Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
		};
		for (let i = 0; i < popFlat.length; i++) {
			popFlat[i] = nextGaussian();
		}
		for (let k = 0; k < kDim; k++) {
			popFlat[baselineIndex * kDim + k] = 0;
		}
		const invSqrtK = 1.0 / Math.sqrt(kDim);
		for (let i = 0; i < scenFlat.length; i++) {
			scenFlat[i] = nextGaussian() * invSqrtK;
		}
	}

	const popTf32 = new Float64Array(nPop * kDim);
	for (let i = 0; i < popFlat.length; i++) {
		popTf32[i] = roundFloat64ToTf32(popFlat[i]!);
	}
	const scenTf32 = new Float64Array(kDim * mScen);
	for (let i = 0; i < scenFlat.length; i++) {
		scenTf32[i] = roundFloat64ToTf32(scenFlat[i]!);
	}

	const yRef = new Float64Array(nPop * mScen);
	const yRefComp = new Float64Array(nPop * mScen);
	const absY = new Float64Array(nPop * mScen);
	const yScreen = new Float64Array(nPop * mScen);
	const kBuf = new Float64Array(2 * kDim);
	const mBuf = new Float64Array(2 * mScen);
	let maxTensorCoreAbsDiff = 0;

	// Measure pure CPU float64 reference matrix multiplication (not a hardware Tensor Core kernel)
	const tKernel0 = performance.now();
	for (let i = 0; i < nPop; i++) {
		const pRow = i * kDim;
		const yRow = i * mScen;
		for (let k = 0; k < kDim; k++) {
			const pVal = popFlat[pRow + k]!;
			const sRow = k * mScen;
			for (let m = 0; m < mScen; m++) {
				const prod = pVal * scenFlat[sRow + m]!;
				if (!Number.isFinite(prod)) {
					return createEmptyResult(
						"invalid_input",
						payload.workloadMode,
						[
							`Non-finite intermediate matrix product (overflow/NaN) at candidate ${i}, feature ${k}, scenario ${m}.`,
						],
						{
							populationSize: nPop,
							featureDim: kDim,
							scenarioCount: mScen,
							generations,
							baselineCandidateIndex: baselineIndex,
							referenceTolerance,
							endToEndTimeMs: performance.now() - startWallMs,
						},
					);
				}
				const prev = yRef[yRow + m]!;
				const sum = prev + prod;
				if (!Number.isFinite(sum)) {
					return createEmptyResult(
						"invalid_input",
						payload.workloadMode,
						[`Non-finite matrix accumulation (overflow/NaN) at candidate ${i}, scenario ${m}.`],
						{
							populationSize: nPop,
							featureDim: kDim,
							scenarioCount: mScen,
							generations,
							baselineCandidateIndex: baselineIndex,
							referenceTolerance,
							endToEndTimeMs: performance.now() - startWallMs,
						},
					);
				}
				yRefComp[yRow + m] =
					yRefComp[yRow + m]! + (Math.abs(prev) >= Math.abs(prod) ? prev - sum + prod : prod - sum + prev);
				yRef[yRow + m] = sum;
				absY[yRow + m] = absY[yRow + m]! + Math.abs(prod);
			}
		}
		for (let m = 0; m < mScen; m++) {
			let val = yRef[yRow + m]! + yRefComp[yRow + m]!;
			const absSum = absY[yRow + m]!;
			if (!Number.isFinite(val) || !Number.isFinite(absSum)) {
				return createEmptyResult(
					"invalid_input",
					payload.workloadMode,
					[`Non-finite scenario payoff (overflow/NaN) at candidate ${i}, scenario ${m}.`],
					{
						populationSize: nPop,
						featureDim: kDim,
						scenarioCount: mScen,
						generations,
						baselineCandidateIndex: baselineIndex,
						referenceTolerance,
						endToEndTimeMs: performance.now() - startWallMs,
					},
				);
			}
			// Use Veltkamp/Dekker TwoProduct + Shewchuk fsum whenever cancellation is possible or matrix is small
			if (nPop * kDim * mScen <= 500_000 || absSum > 64.0 * Math.max(Math.abs(val), 1.0)) {
				for (let k = 0; k < kDim; k++) {
					if (!pushTwoProduct(popFlat[pRow + k]!, scenFlat[k * mScen + m]!, kBuf, 2 * k)) {
						return createEmptyResult(
							"invalid_input",
							payload.workloadMode,
							[`Non-finite exact product (overflow/NaN) at candidate ${i}, feature ${k}, scenario ${m}.`],
							{
								populationSize: nPop,
								featureDim: kDim,
								scenarioCount: mScen,
								generations,
								baselineCandidateIndex: baselineIndex,
								referenceTolerance,
								endToEndTimeMs: performance.now() - startWallMs,
							},
						);
					}
				}
				val = fsum(kBuf, 2 * kDim);
				if (!Number.isFinite(val)) {
					return createEmptyResult(
						"invalid_input",
						payload.workloadMode,
						[`Non-finite exact scenario payoff (overflow/NaN) at candidate ${i}, scenario ${m}.`],
						{
							populationSize: nPop,
							featureDim: kDim,
							scenarioCount: mScen,
							generations,
							baselineCandidateIndex: baselineIndex,
							referenceTolerance,
							endToEndTimeMs: performance.now() - startWallMs,
						},
					);
				}
			}
			yRef[yRow + m] = val;
		}
	}
	const kernelTimeMs = Math.max(1e-4, performance.now() - tKernel0);

	// Software TF32 screening emulation (kept separate from kernelTimeMs)
	for (let i = 0; i < nPop; i++) {
		const pRow = i * kDim;
		const yRow = i * mScen;
		for (let k = 0; k < kDim; k++) {
			const pTfVal = popTf32[pRow + k]!;
			const sRow = k * mScen;
			for (let m = 0; m < mScen; m++) {
				yScreen[yRow + m] = yScreen[yRow + m]! + pTfVal * scenTf32[sRow + m]!;
			}
		}
		for (let m = 0; m < mScen; m++) {
			const approxF32 = Math.fround(yScreen[yRow + m]!);
			yScreen[yRow + m] = approxF32;
			const diff = Math.abs(approxF32 - yRef[yRow + m]!);
			if (diff > maxTensorCoreAbsDiff) {
				maxTensorCoreAbsDiff = diff;
			}
		}
	}

	// Screening and exact TwoProduct + fsum reference scores under fixed evaluation objective
	const sScreen = new Float64Array(nPop);
	const sRef = new Float64Array(nPop);
	for (let i = 0; i < nPop; i++) {
		const yRow = i * mScen;
		let accScreen = 0;
		for (let m = 0; m < mScen; m++) {
			const w = payload.evalWeights[m]!;
			accScreen += yScreen[yRow + m]! * w;
			if (!pushTwoProduct(yRef[yRow + m]!, w, mBuf, 2 * m)) {
				return createEmptyResult(
					"invalid_input",
					payload.workloadMode,
					[`Non-finite weighted reference score product at candidate ${i}, scenario ${m}.`],
					{
						populationSize: nPop,
						featureDim: kDim,
						scenarioCount: mScen,
						generations,
						baselineCandidateIndex: baselineIndex,
						referenceTolerance,
						endToEndTimeMs: performance.now() - startWallMs,
					},
				);
			}
		}
		const exactRefScore = fsum(mBuf, 2 * mScen);
		if (!Number.isFinite(exactRefScore)) {
			return createEmptyResult(
				"invalid_input",
				payload.workloadMode,
				[`Non-finite reference candidate score (overflow/NaN) at candidate ${i}.`],
				{
					populationSize: nPop,
					featureDim: kDim,
					scenarioCount: mScen,
					generations,
					baselineCandidateIndex: baselineIndex,
					referenceTolerance,
					endToEndTimeMs: performance.now() - startWallMs,
				},
			);
		}
		sScreen[i] = accScreen;
		sRef[i] = exactRefScore;
	}

	let screeningBestIdx = 0;
	let screeningBestScore = sScreen[0]!;
	for (let i = 1; i < nPop; i++) {
		if (sScreen[i]! > screeningBestScore) {
			screeningBestScore = sScreen[i]!;
			screeningBestIdx = i;
		}
	}

	const baselineScore = sRef[baselineIndex]!;
	const selection = selectReferenceCandidateWithTolerance(sRef, baselineIndex, referenceTolerance);
	const bestIdx = selection.bestIndex;
	const bestScore = selection.bestScore;

	// Multiplicative-Weights trajectory over generations
	const wCurr = new Float64Array(payload.initWeights);
	const trajectoryScores: number[] = [];
	const topK = Math.min(64, nPop);
	let runningBestFixedScore = baselineScore;

	for (let g = 1; g <= generations; g++) {
		const sGen = new Float64Array(nPop);
		for (let i = 0; i < nPop; i++) {
			const yRow = i * mScen;
			for (let m = 0; m < mScen; m++) {
				pushTwoProduct(yRef[yRow + m]!, wCurr[m]!, mBuf, 2 * m);
			}
			sGen[i] = fsum(mBuf, 2 * mScen);
		}
		const genSel = selectReferenceCandidateWithTolerance(sGen, baselineIndex, referenceTolerance);
		const genCandidateFixedScore = sRef[genSel.bestIndex]!;
		if (genCandidateFixedScore > runningBestFixedScore + referenceTolerance) {
			runningBestFixedScore = genCandidateFixedScore;
		}
		if (bestScore > runningBestFixedScore + referenceTolerance) {
			runningBestFixedScore = bestScore;
		}
		trajectoryScores.push(round8(runningBestFixedScore));

		// Top-K indices under sGen
		const indices = Array.from({ length: nPop }, (_, idx) => idx);
		indices.sort((a, b) => sGen[b]! - sGen[a]! || a - b);
		const topIndices = indices.slice(0, topK);

		const uG = new Float64Array(mScen);
		let maxU = -Infinity;
		for (let m = 0; m < mScen; m++) {
			let sumU = 0;
			for (let t = 0; t < topIndices.length; t++) {
				sumU += yRef[topIndices[t]! * mScen + m]!;
			}
			const meanU = sumU / topIndices.length;
			uG[m] = meanU;
			if (meanU > maxU) maxU = meanU;
		}

		const wNext = new Float64Array(mScen);
		for (let m = 0; m < mScen; m++) {
			const val = wCurr[m]! * Math.exp(learningRate * (uG[m]! - maxU));
			wNext[m] = val;
		}
		const sumW = fsum(wNext, mScen);
		if (sumW > 0 && Number.isFinite(sumW)) {
			const normalizedNext = normalizeSimplexWeightsExact(wNext, mScen);
			if (normalizedNext.length === mScen) {
				for (let m = 0; m < mScen; m++) {
					wCurr[m] = normalizedNext[m]!;
				}
			}
		}
	}

	const exactUpdatedWeights = normalizeSimplexWeightsExact(wCurr, mScen);
	const exactEvalWeights = normalizeSimplexWeightsExact(payload.evalWeights, mScen);
	const utilityBefore = baselineScore;
	const utilityAfter = bestScore;
	const utilityGain = utilityAfter - utilityBefore;
	const weightSum = exactUpdatedWeights.reduce((acc, v) => acc + v, 0);
	const nonregressionVerified =
		Number.isFinite(utilityBefore) &&
		Number.isFinite(utilityAfter) &&
		utilityAfter >= utilityBefore &&
		utilityGain >= 0 &&
		(bestIdx === baselineIndex || utilityAfter - utilityBefore > referenceTolerance) &&
		Math.abs(weightSum - 1.0) <= 1e-12 &&
		trajectoryScores.every(
			(score, idx) => score >= baselineScore - 1e-12 && (idx === 0 || score >= trajectoryScores[idx - 1]! - 1e-12),
		);

	const endToEndTimeMs = Math.max(kernelTimeMs, performance.now() - startWallMs);
	const totalFlops = 2.0 * nPop * mScen * kDim;
	const throughputGflops = totalFlops / (Math.max(1e-6, kernelTimeMs) * 1e6);
	const endToEndThroughputGflops = totalFlops / (Math.max(1e-6, endToEndTimeMs) * 1e6);

	const isExplicit = payload.workloadMode === "explicit_inputs";
	const promotionEligible =
		isExplicit &&
		nonregressionVerified &&
		bestIdx !== baselineIndex &&
		utilityAfter - utilityBefore > referenceTolerance;

	const reasons: string[] = [];
	const resolvedFallbackReason =
		fallbackReason ??
		(payload.forceTsFallback
			? "forceTsFallback=true requested by caller."
			: "Executed in-process TypeScript float64 fallback.");
	if (!isExplicit) {
		reasons.push(
			"Executed synthetic benchmark fixture (workloadMode='benchmark_synthetic'); verified=false and promotionEligible=false by contract.",
		);
	} else if (promotionEligible) {
		reasons.push(
			`Candidate ${payload.candidateIds[bestIdx] ?? bestIdx} strictly beat incumbent ${payload.candidateIds[baselineIndex] ?? baselineIndex} by +${utilityGain.toFixed(8)} (> tolerance ${referenceTolerance}) in float64 reference precision.`,
		);
	} else {
		reasons.push(
			`Incumbent ${payload.candidateIds[baselineIndex] ?? baselineIndex} retained: no candidate exceeded baselineCandidateScore (${baselineScore.toFixed(8)}) by more than referenceTolerance (${referenceTolerance}) in float64 reference precision.`,
		);
	}
	reasons.push(
		`Backend ts_float64_fallback (${resolvedFallbackReason}): timings reflect CPU Float64Array execution, not a hardware Tensor Core kernel.`,
	);

	return {
		verified: isExplicit && nonregressionVerified,
		status: isExplicit ? "ok" : "benchmark_only",
		workloadMode: payload.workloadMode,
		isSyntheticBenchmark: !isExplicit,
		backend: "ts_float64_fallback",
		cudaDeviceName: null,
		cudaComputeCapability: null,
		cublasMathModeSet: false,
		cudaFallbackReason: resolvedFallbackReason,
		referencePrecision: "float64",
		referenceTolerance,
		maxTensorCoreAbsDiff: round8(maxTensorCoreAbsDiff),
		screeningBestCandidateIndex: screeningBestIdx,
		screeningBestCandidateScore: round8(screeningBestScore),
		referenceOverrodeScreening: bestIdx !== screeningBestIdx,
		populationSize: nPop,
		featureDim: kDim,
		scenarioCount: mScen,
		generations,
		ivDebiased: false,
		baselCumulativeAlpha: 0,
		kernelTimeMs: round8(kernelTimeMs),
		endToEndTimeMs: round8(endToEndTimeMs),
		throughputGflops: Math.round(throughputGflops * 100) / 100,
		endToEndThroughputGflops: Math.round(endToEndThroughputGflops * 100) / 100,
		baselineCandidateIndex: baselineIndex,
		baselineCandidateId: payload.candidateIds[baselineIndex] ?? null,
		baselineCandidateScore: round8(baselineScore),
		bestCandidateIndex: bestIdx,
		bestCandidateId: payload.candidateIds[bestIdx] ?? null,
		bestCandidateScore: round8(bestScore),
		utilityBefore: round8(utilityBefore),
		utilityAfter: round8(utilityAfter),
		utilityGain: round8(utilityGain),
		promotionEligible,
		nonregressionVerified,
		referenceCandidateScores: Array.from(sRef),
		trajectoryScores,
		updatedModelWeights: exactUpdatedWeights,
		evaluationWeights: exactEvalWeights,
		reasons,
	};
}

/**
 * Decisive `float64` reference selection rule with explicit tolerance `tau >= 0`:
 * 1. Eligible improving set: `E = { i | s_ref[i] > s_ref[baselineIndex] + tau }`.
 * 2. If `E` is empty, retain `baselineIndex` (incumbent wins ties and near-ties within `tau`).
 * 3. If `E` is non-empty, let `s_max = max_{i in E} s_ref[i]`, and select the smallest index
 *    `i in E` satisfying `s_ref[i] >= s_max - tau` (deterministic lowest-index tie/near-tie resolution).
 */
export function selectReferenceCandidateWithTolerance(
	scores: ArrayLike<number>,
	baselineIndex: number,
	tolerance: number,
): { bestIndex: number; bestScore: number } {
	const n = scores.length;
	const baseScore = scores[baselineIndex]!;
	const eligible: number[] = [];
	let maxEligibleScore = -Infinity;
	for (let i = 0; i < n; i++) {
		const s = scores[i]!;
		if (s > baseScore + tolerance) {
			eligible.push(i);
			if (s > maxEligibleScore) {
				maxEligibleScore = s;
			}
		}
	}
	if (eligible.length === 0) {
		return { bestIndex: baselineIndex, bestScore: baseScore };
	}
	for (const i of eligible) {
		if (scores[i]! >= maxEligibleScore - tolerance) {
			return { bestIndex: i, bestScore: scores[i]! };
		}
	}
	const fallbackIdx = eligible[0]!;
	return { bestIndex: fallbackIdx, bestScore: scores[fallbackIdx]! };
}

const TENSOR_RSI_PYTHON_RUNNER = `
import base64, ctypes, ctypes.util, json, math, os, sys, time
import numpy as np

def find_cuda_lib(stem):
    env_dirs = []
    for var in ("OMP_CUDA_LIB_DIR", "CUDA_HOME", "CUDA_PATH"):
        val = os.environ.get(var)
        if val:
            env_dirs.extend([val, os.path.join(val, "lib64"), os.path.join(val, "lib")])
    search_dirs = env_dirs + [
        "/opt/cuda/lib64",
        "/usr/local/cuda/lib64",
        "/usr/lib/aarch64-linux-gnu",
        "/usr/lib/x86_64-linux-gnu",
        "/usr/lib64",
        "/usr/lib",
    ]
    candidates = []
    for ver in ("13", "12", "11", ""):
        soname = f"lib{stem}.so.{ver}" if ver else f"lib{stem}.so"
        for d in search_dirs:
            candidates.append(os.path.join(d, soname))
        candidates.append(soname)
    found = ctypes.util.find_library(stem)
    if found:
        candidates.append(found)
    for cand in candidates:
        try:
            return ctypes.CDLL(cand)
        except OSError:
            continue
    return None

def round_to_tf32(arr_f64):
    f32 = np.ascontiguousarray(arr_f64, dtype=np.float32)
    u32 = f32.view(np.uint32)
    non_special = (u32 & np.uint32(0x7F800000)) != np.uint32(0x7F800000)
    lsb = (u32 >> np.uint32(13)) & np.uint32(1)
    bias = np.uint32(0x0FFF) + lsb
    rounded = np.where(non_special, (u32 + bias) & np.uint32(0xFFFFE000), u32)
    return np.ascontiguousarray(rounded.view(np.float32), dtype=np.float32)

def select_with_tolerance(scores, base_idx, tol):
    base_score = float(scores[base_idx])
    mask = scores > (base_score + tol)
    if not np.any(mask):
        return int(base_idx), base_score
    eligible_indices = np.flatnonzero(mask)
    max_score = float(np.max(scores[eligible_indices]))
    near_max = eligible_indices[scores[eligible_indices] >= (max_score - tol)]
    best_idx = int(near_max[0])
    return best_idx, float(scores[best_idx])


def exact_dot_fsum(a_vec, b_vec):
    terms = []
    for a, b in zip(a_vec.tolist(), b_vec.tolist()):
        p = a * b
        if not math.isfinite(p):
            return float("nan")
        if p == 0.0:
            continue
        sa = a
        sb = b
        scale = 1.0
        if abs(sa) > 2.0 ** 995:
            sa *= 2.0 ** -54
            scale *= 2.0 ** 54
        elif abs(sa) < 2.0 ** -968:
            sa *= 2.0 ** 54
            scale *= 2.0 ** -54
        if abs(sb) > 2.0 ** 995:
            sb *= 2.0 ** -54
            scale *= 2.0 ** 54
        elif abs(sb) < 2.0 ** -968:
            sb *= 2.0 ** 54
            scale *= 2.0 ** -54
        sp = p / scale
        ca = 134217729.0 * sa
        a_hi = ca - (ca - sa)
        a_lo = sa - a_hi
        cb = 134217729.0 * sb
        b_hi = cb - (cb - sb)
        b_lo = sb - b_hi
        err = (((a_hi * b_hi - sp) + a_hi * b_lo + a_lo * b_hi) + a_lo * b_lo) * scale
        terms.append(p)
        if err != 0.0 and math.isfinite(err):
            terms.append(err)
    try:
        return math.fsum(terms)
    except (OverflowError, ValueError):
        return float("nan")
def main():
    raw_in = sys.stdin.read()
    cfg = json.loads(raw_in) if raw_in.strip() else {}
    n_pop = int(cfg["nPop"])
    k_dim = int(cfg["kDim"])
    m_scen = int(cfg["mScen"])
    base_idx = int(cfg["baselineIndex"])
    lr = float(cfg["learningRate"])
    generations = int(cfg["generations"])
    tol = float(cfg["referenceTolerance"])
    seed = int(cfg["seed"])
    force_cpu = bool(cfg.get("forceCpuFallback", False))

    w_init = np.frombuffer(base64.b64decode(cfg["initWeightsB64"]), dtype=np.float64).copy()
    w_eval = np.frombuffer(base64.b64decode(cfg["evalWeightsB64"]), dtype=np.float64).copy()

    if "popB64" in cfg and "scenB64" in cfg:
        pop_f64 = np.frombuffer(base64.b64decode(cfg["popB64"]), dtype=np.float64).reshape((n_pop, k_dim)).copy()
        scen_f64 = np.frombuffer(base64.b64decode(cfg["scenB64"]), dtype=np.float64).reshape((k_dim, m_scen)).copy()
    else:
        rng = np.random.default_rng(seed)
        pop_f64 = rng.standard_normal((n_pop, k_dim), dtype=np.float32).astype(np.float64)
        pop_f64[base_idx, :] = 0.0
        scen_f64 = (rng.standard_normal((k_dim, m_scen), dtype=np.float32) / np.float32(np.sqrt(k_dim))).astype(np.float64)

    pop_tf32 = round_to_tf32(pop_f64)
    scen_tf32 = round_to_tf32(scen_f64)

    backend = "numpy_float64_cpu"
    cuda_device_name = None
    cuda_cc = None
    cublas_math_mode_set = False
    cuda_fallback_reason = None
    y_screen = None
    kernel_ms = 0.0

    if force_cpu:
        cuda_fallback_reason = "forceCpuFallback=true requested by caller"
    else:
        cudart = find_cuda_lib("cudart")
        cublas = find_cuda_lib("cublas")
        if cudart is None or cublas is None:
            cuda_fallback_reason = (
                f"CUDA shared libraries unavailable (cudart={'loaded' if cudart is not None else 'missing'}, "
                f"cublas={'loaded' if cublas is not None else 'missing'})"
            )
        else:
            try:
                cudaGetDeviceCount = cudart.cudaGetDeviceCount
                cudaGetDeviceCount.argtypes = [ctypes.POINTER(ctypes.c_int)]
                cudaGetDeviceCount.restype = ctypes.c_int
                cudaSetDevice = cudart.cudaSetDevice
                cudaSetDevice.argtypes = [ctypes.c_int]
                cudaSetDevice.restype = ctypes.c_int
                cudaDeviceGetAttribute = cudart.cudaDeviceGetAttribute
                cudaDeviceGetAttribute.argtypes = [ctypes.POINTER(ctypes.c_int), ctypes.c_int, ctypes.c_int]
                cudaDeviceGetAttribute.restype = ctypes.c_int
                cudaGetDeviceProperties = (
                    cudart.cudaGetDeviceProperties_v2
                    if hasattr(cudart, "cudaGetDeviceProperties_v2")
                    else cudart.cudaGetDeviceProperties
                )
                cudaGetDeviceProperties.argtypes = [ctypes.c_void_p, ctypes.c_int]
                cudaGetDeviceProperties.restype = ctypes.c_int
                cudaMalloc = cudart.cudaMalloc
                cudaMalloc.argtypes = [ctypes.POINTER(ctypes.c_void_p), ctypes.c_size_t]
                cudaMalloc.restype = ctypes.c_int
                cudaMemcpy = cudart.cudaMemcpy
                cudaMemcpy.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_size_t, ctypes.c_int]
                cudaMemcpy.restype = ctypes.c_int
                cudaFree = cudart.cudaFree
                cudaFree.argtypes = [ctypes.c_void_p]
                cudaFree.restype = ctypes.c_int
                cudaDeviceSynchronize = cudart.cudaDeviceSynchronize
                cudaDeviceSynchronize.argtypes = []
                cudaDeviceSynchronize.restype = ctypes.c_int

                cublasCreate = cublas.cublasCreate_v2
                cublasCreate.argtypes = [ctypes.POINTER(ctypes.c_void_p)]
                cublasCreate.restype = ctypes.c_int
                cublasSetMathMode = cublas.cublasSetMathMode
                cublasSetMathMode.argtypes = [ctypes.c_void_p, ctypes.c_int]
                cublasSetMathMode.restype = ctypes.c_int
                cublasSgemm = cublas.cublasSgemm_v2
                cublasSgemm.argtypes = [
                    ctypes.c_void_p, ctypes.c_int, ctypes.c_int,
                    ctypes.c_int, ctypes.c_int, ctypes.c_int,
                    ctypes.POINTER(ctypes.c_float),
                    ctypes.c_void_p, ctypes.c_int,
                    ctypes.c_void_p, ctypes.c_int,
                    ctypes.POINTER(ctypes.c_float),
                    ctypes.c_void_p, ctypes.c_int,
                ]
                cublasSgemm.restype = ctypes.c_int
                cublasDestroy = cublas.cublasDestroy_v2
                cublasDestroy.argtypes = [ctypes.c_void_p]
                cublasDestroy.restype = ctypes.c_int

                dev_cnt = ctypes.c_int(0)
                rc_dev_cnt = cudaGetDeviceCount(ctypes.byref(dev_cnt))
                if rc_dev_cnt != 0 or dev_cnt.value <= 0:
                    raise RuntimeError(f"cudaGetDeviceCount returned rc={rc_dev_cnt}, count={dev_cnt.value}")
                rc_set_dev = cudaSetDevice(0)
                if rc_set_dev != 0:
                    raise RuntimeError(f"cudaSetDevice(0) failed: rc={rc_set_dev}")

                prop_buf = ctypes.create_string_buffer(4096)
                if cudaGetDeviceProperties(prop_buf, 0) == 0:
                    cuda_device_name = prop_buf.raw[:256].split(b"\\x00", 1)[0].decode("utf-8", errors="replace").strip()
                cc_maj = ctypes.c_int(0)
                cc_min = ctypes.c_int(0)
                if (
                    cudaDeviceGetAttribute(ctypes.byref(cc_maj), 75, 0) == 0
                    and cudaDeviceGetAttribute(ctypes.byref(cc_min), 76, 0) == 0
                ):
                    cuda_cc = f"{cc_maj.value}.{cc_min.value}"

                handle = ctypes.c_void_p()
                d_pop = ctypes.c_void_p()
                d_scen = ctypes.c_void_p()
                d_out = ctypes.c_void_p()
                cleanup_errors = []
                try:
                    rc_create = cublasCreate(ctypes.byref(handle))
                    if rc_create != 0 or not handle.value:
                        raise RuntimeError(f"cublasCreate_v2 failed: {rc_create}")
                    rc_mode = cublasSetMathMode(handle, 3)
                    if rc_mode != 0:
                        raise RuntimeError(f"cublasSetMathMode(CUBLAS_TF32_TENSOR_OP_MATH=3) failed: {rc_mode}")
                    cublas_math_mode_set = True

                    out_bytes = int(n_pop * m_scen * 4)
                    rc_mpop = cudaMalloc(ctypes.byref(d_pop), pop_tf32.nbytes)
                    if rc_mpop != 0:
                        raise RuntimeError(f"cudaMalloc(d_pop) failed: rc={rc_mpop}")
                    rc_mscen = cudaMalloc(ctypes.byref(d_scen), scen_tf32.nbytes)
                    if rc_mscen != 0:
                        raise RuntimeError(f"cudaMalloc(d_scen) failed: rc={rc_mscen}")
                    rc_mout = cudaMalloc(ctypes.byref(d_out), out_bytes)
                    if rc_mout != 0:
                        raise RuntimeError(f"cudaMalloc(d_out) failed: rc={rc_mout}")

                    rc_cpop = cudaMemcpy(d_pop, pop_tf32.ctypes.data_as(ctypes.c_void_p), pop_tf32.nbytes, 1)
                    if rc_cpop != 0:
                        raise RuntimeError(f"cudaMemcpy HtoD d_pop failed: rc={rc_cpop}")
                    rc_cscen = cudaMemcpy(d_scen, scen_tf32.ctypes.data_as(ctypes.c_void_p), scen_tf32.nbytes, 1)
                    if rc_cscen != 0:
                        raise RuntimeError(f"cudaMemcpy HtoD d_scen failed: rc={rc_cscen}")

                    alpha = ctypes.c_float(1.0)
                    beta = ctypes.c_float(0.0)
                    rc_warm = cublasSgemm(
                        handle, 0, 0, m_scen, n_pop, k_dim,
                        ctypes.byref(alpha), d_scen, m_scen, d_pop, k_dim,
                        ctypes.byref(beta), d_out, m_scen
                    )
                    rc_wsync = cudaDeviceSynchronize()
                    if rc_warm != 0 or rc_wsync != 0:
                        raise RuntimeError(f"cuBLAS warmup failed: sgemm={rc_warm}, sync={rc_wsync}")

                    t0 = time.perf_counter()
                    rc_gemm = cublasSgemm(
                        handle, 0, 0, m_scen, n_pop, k_dim,
                        ctypes.byref(alpha), d_scen, m_scen, d_pop, k_dim,
                        ctypes.byref(beta), d_out, m_scen
                    )
                    rc_sync = cudaDeviceSynchronize()
                    kernel_ms = (time.perf_counter() - t0) * 1000.0
                    if rc_gemm != 0 or rc_sync != 0:
                        raise RuntimeError(f"cuBLAS timed GEMM failed: sgemm={rc_gemm}, sync={rc_sync}")

                    out_f32 = np.empty((n_pop, m_scen), dtype=np.float32)
                    rc_cout = cudaMemcpy(out_f32.ctypes.data_as(ctypes.c_void_p), d_out, out_f32.nbytes, 2)
                    if rc_cout != 0:
                        raise RuntimeError(f"cudaMemcpy DtoH out_f32 failed: rc={rc_cout}")
                    y_screen = out_f32.astype(np.float64)
                    backend = "cublas_sgemm_tf32_mode"
                finally:
                    if d_out.value:
                        rc_f_out = cudaFree(d_out)
                        if rc_f_out != 0:
                            cleanup_errors.append(f"cudaFree(d_out) failed: rc={rc_f_out}")
                    if d_scen.value:
                        rc_f_scen = cudaFree(d_scen)
                        if rc_f_scen != 0:
                            cleanup_errors.append(f"cudaFree(d_scen) failed: rc={rc_f_scen}")
                    if d_pop.value:
                        rc_f_pop = cudaFree(d_pop)
                        if rc_f_pop != 0:
                            cleanup_errors.append(f"cudaFree(d_pop) failed: rc={rc_f_pop}")
                    if handle.value:
                        rc_dest = cublasDestroy(handle)
                        if rc_dest != 0:
                            cleanup_errors.append(f"cublasDestroy_v2 failed: rc={rc_dest}")
                if cleanup_errors:
                    raise RuntimeError("; ".join(cleanup_errors))
            except Exception as exc:
                cuda_fallback_reason = f"CUDA/cuBLAS fallback ({type(exc).__name__}: {exc})"
                y_screen = None
                cublas_math_mode_set = False

    # Always compute IEEE-754 float64 reference matrix with exact math.fsum compensation for decisive ranking & nonregression
    t_cpu0 = time.perf_counter()
    with np.errstate(over="ignore", invalid="ignore"):
        y_ref = pop_f64 @ scen_f64
        abs_y = np.abs(pop_f64) @ np.abs(scen_f64)
    if not np.all(np.isfinite(abs_y)) or not np.all(np.isfinite(y_ref)):
        print(json.dumps({
            "error": "non_finite_reference_score",
            "reason": "Python reference evaluation produced non-finite (NaN/Infinity) matrix product due to floating-point overflow.",
        }))
        return
    if n_pop * k_dim * m_scen <= 500_000:
        for i in range(n_pop):
            p_row = pop_f64[i]
            for m in range(m_scen):
                val = exact_dot_fsum(p_row, scen_f64[:, m])
                if not math.isfinite(val):
                    print(json.dumps({
                        "error": "non_finite_reference_score",
                        "reason": f"Python exact_dot_fsum produced non-finite value at candidate {i}, scenario {m}.",
                    }))
                    return
                y_ref[i, m] = val
    else:
        cancel_i, cancel_m = np.nonzero(abs_y > 64.0 * np.maximum(np.abs(y_ref), 1.0))
        for i, m in zip(cancel_i.tolist(), cancel_m.tolist()):
            val = exact_dot_fsum(pop_f64[i], scen_f64[:, m])
            if not math.isfinite(val):
                print(json.dumps({
                    "error": "non_finite_reference_score",
                    "reason": f"Python exact_dot_fsum produced non-finite value at candidate {i}, scenario {m}.",
                }))
                return
            y_ref[i, m] = val
        for m in range(m_scen):
            y_ref[base_idx, m] = exact_dot_fsum(pop_f64[base_idx], scen_f64[:, m])
    cpu_ref_ms = (time.perf_counter() - t_cpu0) * 1000.0

    if y_screen is None:
        # CPU path: kernel_ms is the float64 GEMM time; TF32 screening matrix is simulated for screening comparison
        kernel_ms = cpu_ref_ms
        y_screen = (pop_tf32.astype(np.float64) @ scen_tf32.astype(np.float64)).astype(np.float32).astype(np.float64)
        backend = "numpy_float64_cpu"

    max_abs_diff = float(np.max(np.abs(y_screen - y_ref)))

    with np.errstate(over="ignore", invalid="ignore"):
        s_screen = y_screen @ w_eval
        yw_eval = y_ref * w_eval[None, :]
    if not np.all(np.isfinite(yw_eval)):
        print(json.dumps({
            "error": "non_finite_reference_score",
            "reason": "Python reference evaluation produced non-finite weighted scenario payoffs (NaN/Infinity).",
        }))
        return
    if n_pop * m_scen <= 500_000:
        s_ref = np.array([exact_dot_fsum(y_ref[i], w_eval) for i in range(n_pop)], dtype=np.float64)
    else:
        try:
            s_ref = np.array([math.fsum(row.tolist()) for row in yw_eval], dtype=np.float64)
        except (OverflowError, ValueError):
            print(json.dumps({
                "error": "non_finite_reference_score",
                "reason": "Python math.fsum overflowed while computing reference candidate scores.",
            }))
            return
    if not np.all(np.isfinite(s_ref)):
        print(json.dumps({
            "error": "non_finite_reference_score",
            "reason": "Python reference candidate scores contain non-finite (NaN/Infinity) values.",
        }))
        return
    screen_best_idx = int(np.argmax(s_screen))
    screen_best_score = float(s_screen[screen_best_idx])
    base_score = float(s_ref[base_idx])
    best_idx, best_score = select_with_tolerance(s_ref, base_idx, tol)

    w_curr = w_init.copy()
    trajectory = []
    top_k = min(64, n_pop)
    running_best_fixed = base_score

    for _ in range(generations):
        if n_pop * m_scen <= 500_000:
            s_gen = np.array([exact_dot_fsum(y_ref[i], w_curr) for i in range(n_pop)], dtype=np.float64)
        else:
            s_gen = y_ref @ w_curr
        gen_idx, _ = select_with_tolerance(s_gen, base_idx, tol)
        gen_fixed_score = float(s_ref[gen_idx])
        if gen_fixed_score > running_best_fixed + tol:
            running_best_fixed = gen_fixed_score
        if best_score > running_best_fixed + tol:
            running_best_fixed = best_score
        trajectory.append(round(running_best_fixed, 8))

        order = np.lexsort((np.arange(n_pop), -s_gen))
        top_indices = order[:top_k]
        u_g = np.mean(y_ref[top_indices, :], axis=0)
        u_shift = u_g - np.max(u_g)
        w_un = w_curr * np.exp(lr * u_shift)
        w_sum = float(math.fsum(w_un.tolist()))
        if np.isfinite(w_sum) and w_sum > 0.0:
            w_curr = w_un / w_sum

    print(json.dumps({
        "backend": backend,
        "cudaDeviceName": cuda_device_name,
        "cudaComputeCapability": cuda_cc,
        "cublasMathModeSet": cublas_math_mode_set,
        "cudaFallbackReason": cuda_fallback_reason,
        "kernelTimeMs": float(kernel_ms),
        "maxTensorCoreAbsDiff": max_abs_diff,
        "screeningBestCandidateIndex": screen_best_idx,
        "screeningBestCandidateScore": screen_best_score,
        "baselineCandidateScore": base_score,
        "bestCandidateIndex": best_idx,
        "bestCandidateScore": best_score,
        "referenceCandidateScores": [float(x) for x in s_ref],
        "trajectoryScores": trajectory,
        "updatedModelWeights": [float(x) for x in w_curr],
    }, allow_nan=False))

if __name__ == "__main__":
    main()
`;

function serializeSubprocessInput(payload: ValidatedTensorRsiPayload): string {
	const initWeightsB64 = Buffer.from(
		payload.initWeights.buffer,
		payload.initWeights.byteOffset,
		payload.initWeights.byteLength,
	).toString("base64");
	const evalWeightsB64 = Buffer.from(
		payload.evalWeights.buffer,
		payload.evalWeights.byteOffset,
		payload.evalWeights.byteLength,
	).toString("base64");

	const obj: Record<string, unknown> = {
		nPop: payload.nPop,
		kDim: payload.kDim,
		mScen: payload.mScen,
		baselineIndex: payload.baselineIndex,
		learningRate: payload.learningRate,
		generations: payload.generations,
		referenceTolerance: payload.referenceTolerance,
		seed: payload.seed,
		forceCpuFallback: payload.forceCpuFallback,
		initWeightsB64,
		evalWeightsB64,
	};
	if (payload.popFlat && payload.scenFlat) {
		obj.popB64 = Buffer.from(payload.popFlat.buffer, payload.popFlat.byteOffset, payload.popFlat.byteLength).toString(
			"base64",
		);
		obj.scenB64 = Buffer.from(
			payload.scenFlat.buffer,
			payload.scenFlat.byteOffset,
			payload.scenFlat.byteLength,
		).toString("base64");
	}
	return JSON.stringify(obj);
}

function finalizeSubprocessOutput(
	rawStdout: string,
	payload: ValidatedTensorRsiPayload,
	startWallMs: number,
): TensorRsiPopulationResult {
	const { nPop, kDim, mScen, baselineIndex, generations, referenceTolerance } = payload;

	let parsed: Record<string, unknown>;
	try {
		const decoded = JSON.parse(rawStdout.trim());
		if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
			throw new Error("Subprocess stdout is not a JSON object.");
		}
		parsed = decoded as Record<string, unknown>;
	} catch (err) {
		if (/\b(?:NaN|-?Infinity)\b/.test(rawStdout)) {
			return createEmptyResult(
				"invalid_input",
				payload.workloadMode,
				["Python subprocess output contained non-finite (NaN/Infinity) values due to floating-point overflow."],
				{
					populationSize: nPop,
					featureDim: kDim,
					scenarioCount: mScen,
					generations,
					baselineCandidateIndex: baselineIndex,
					referenceTolerance,
					endToEndTimeMs: performance.now() - startWallMs,
				},
			);
		}
		return createEmptyResult(
			"error",
			payload.workloadMode,
			[`Subprocess output failed JSON parsing: ${err instanceof Error ? err.message : String(err)}`],
			{
				populationSize: nPop,
				featureDim: kDim,
				scenarioCount: mScen,
				generations,
				baselineCandidateIndex: baselineIndex,
				referenceTolerance,
				backend: "error",
				endToEndTimeMs: performance.now() - startWallMs,
			},
		);
	}

	if (parsed.error === "non_finite_reference_score") {
		return createEmptyResult(
			"invalid_input",
			payload.workloadMode,
			[
				typeof parsed.reason === "string"
					? parsed.reason
					: "Python reference evaluation produced non-finite (NaN/Infinity) candidate scores.",
			],
			{
				populationSize: nPop,
				featureDim: kDim,
				scenarioCount: mScen,
				generations,
				baselineCandidateIndex: baselineIndex,
				referenceTolerance,
				endToEndTimeMs: performance.now() - startWallMs,
			},
		);
	}

	const backend = typeof parsed.backend === "string" ? parsed.backend : "numpy_float64_cpu";
	const cudaDeviceName = typeof parsed.cudaDeviceName === "string" ? parsed.cudaDeviceName : null;
	const cudaComputeCapability = typeof parsed.cudaComputeCapability === "string" ? parsed.cudaComputeCapability : null;
	const cublasMathModeSet = parsed.cublasMathModeSet === true;
	const cudaFallbackReason = typeof parsed.cudaFallbackReason === "string" ? parsed.cudaFallbackReason : null;
	const kernelTimeMs = Math.max(1e-4, typeof parsed.kernelTimeMs === "number" ? parsed.kernelTimeMs : 0);
	const endToEndTimeMs = Math.max(kernelTimeMs, performance.now() - startWallMs);

	const totalFlops = 2.0 * nPop * mScen * kDim;
	const throughputGflops = totalFlops / (Math.max(1e-6, kernelTimeMs) * 1e6);
	const endToEndThroughputGflops = totalFlops / (Math.max(1e-6, endToEndTimeMs) * 1e6);

	const maxTensorCoreAbsDiff =
		typeof parsed.maxTensorCoreAbsDiff === "number" && Number.isFinite(parsed.maxTensorCoreAbsDiff)
			? parsed.maxTensorCoreAbsDiff
			: 0;

	if (
		typeof parsed.screeningBestCandidateIndex !== "number" ||
		!Number.isInteger(parsed.screeningBestCandidateIndex) ||
		parsed.screeningBestCandidateIndex < 0 ||
		parsed.screeningBestCandidateIndex >= nPop ||
		typeof parsed.screeningBestCandidateScore !== "number" ||
		!Number.isFinite(parsed.screeningBestCandidateScore) ||
		typeof parsed.baselineCandidateScore !== "number" ||
		!Number.isFinite(parsed.baselineCandidateScore) ||
		typeof parsed.bestCandidateIndex !== "number" ||
		!Number.isInteger(parsed.bestCandidateIndex) ||
		parsed.bestCandidateIndex < 0 ||
		parsed.bestCandidateIndex >= nPop ||
		typeof parsed.bestCandidateScore !== "number" ||
		!Number.isFinite(parsed.bestCandidateScore)
	) {
		return createEmptyResult(
			"error",
			payload.workloadMode,
			["Subprocess output missing or invalid candidate indices or non-finite summary scores."],
			{
				populationSize: nPop,
				featureDim: kDim,
				scenarioCount: mScen,
				generations,
				baselineCandidateIndex: baselineIndex,
				referenceTolerance,
				backend: "error",
				endToEndTimeMs,
			},
		);
	}

	const screeningBestIdx = parsed.screeningBestCandidateIndex;
	const screeningBestScore = parsed.screeningBestCandidateScore;
	let baselineScore = parsed.baselineCandidateScore;
	const bestIdx = parsed.bestCandidateIndex;
	let bestScore = parsed.bestCandidateScore;

	// B2 & B4: Require full N-element finite referenceCandidateScores (never drop non-finite elements or truncate at 2048)
	if (!Array.isArray(parsed.referenceCandidateScores) || parsed.referenceCandidateScores.length !== nPop) {
		return createEmptyResult(
			"error",
			payload.workloadMode,
			[
				`Subprocess referenceCandidateScores length (${Array.isArray(parsed.referenceCandidateScores) ? parsed.referenceCandidateScores.length : "non-array"}) must equal populationSize (${nPop}).`,
			],
			{
				populationSize: nPop,
				featureDim: kDim,
				scenarioCount: mScen,
				generations,
				baselineCandidateIndex: baselineIndex,
				referenceTolerance,
				backend: "error",
				endToEndTimeMs,
			},
		);
	}

	const referenceCandidateScores = new Array<number>(nPop);
	for (let i = 0; i < nPop; i++) {
		const v = parsed.referenceCandidateScores[i];
		if (typeof v !== "number" || !Number.isFinite(v)) {
			return createEmptyResult(
				"invalid_input",
				payload.workloadMode,
				[`Subprocess referenceCandidateScores[${i}] is non-finite (${String(v)}).`],
				{
					populationSize: nPop,
					featureDim: kDim,
					scenarioCount: mScen,
					generations,
					baselineCandidateIndex: baselineIndex,
					referenceTolerance,
					endToEndTimeMs,
				},
			);
		}
		referenceCandidateScores[i] = v;
	}

	if (!Array.isArray(parsed.trajectoryScores) || parsed.trajectoryScores.length !== generations) {
		return createEmptyResult(
			"error",
			payload.workloadMode,
			[
				`Subprocess trajectoryScores length (${Array.isArray(parsed.trajectoryScores) ? parsed.trajectoryScores.length : "non-array"}) must equal generations (${generations}).`,
			],
			{
				populationSize: nPop,
				featureDim: kDim,
				scenarioCount: mScen,
				generations,
				baselineCandidateIndex: baselineIndex,
				referenceTolerance,
				backend: "error",
				endToEndTimeMs,
			},
		);
	}
	const trajectoryScores = new Array<number>(generations);
	for (let g = 0; g < generations; g++) {
		const v = parsed.trajectoryScores[g];
		if (typeof v !== "number" || !Number.isFinite(v)) {
			return createEmptyResult(
				"invalid_input",
				payload.workloadMode,
				[`Subprocess trajectoryScores[${g}] is non-finite (${String(v)}).`],
				{
					populationSize: nPop,
					featureDim: kDim,
					scenarioCount: mScen,
					generations,
					baselineCandidateIndex: baselineIndex,
					referenceTolerance,
					endToEndTimeMs,
				},
			);
		}
		trajectoryScores[g] = v;
	}

	if (!Array.isArray(parsed.updatedModelWeights) || parsed.updatedModelWeights.length !== mScen) {
		return createEmptyResult(
			"error",
			payload.workloadMode,
			[
				`Subprocess updatedModelWeights length (${Array.isArray(parsed.updatedModelWeights) ? parsed.updatedModelWeights.length : "non-array"}) must equal scenarioCount (${mScen}).`,
			],
			{
				populationSize: nPop,
				featureDim: kDim,
				scenarioCount: mScen,
				generations,
				baselineCandidateIndex: baselineIndex,
				referenceTolerance,
				backend: "error",
				endToEndTimeMs,
			},
		);
	}
	const rawUpdatedWeights = new Float64Array(mScen);
	for (let m = 0; m < mScen; m++) {
		const v = parsed.updatedModelWeights[m];
		if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
			return createEmptyResult(
				"error",
				payload.workloadMode,
				[`Subprocess updatedModelWeights[${m}] is invalid or non-finite (${String(v)}).`],
				{
					populationSize: nPop,
					featureDim: kDim,
					scenarioCount: mScen,
					generations,
					baselineCandidateIndex: baselineIndex,
					referenceTolerance,
					backend: "error",
					endToEndTimeMs,
				},
			);
		}
		rawUpdatedWeights[m] = v;
	}

	// B1: Independent TypeScript float64 recomputation of baseline, winner, and candidate scores
	if (payload.popFlat && payload.scenFlat) {
		const kBuf = new Float64Array(kDim);
		const mBuf = new Float64Array(mScen);

		const tsBaselineScore = computeCandidateReferenceRowAndScore(
			payload.popFlat,
			payload.scenFlat,
			payload.evalWeights,
			baselineIndex,
			kDim,
			mScen,
			undefined,
			0,
			kBuf,
			mBuf,
		);
		const tsBestScore = computeCandidateReferenceRowAndScore(
			payload.popFlat,
			payload.scenFlat,
			payload.evalWeights,
			bestIdx,
			kDim,
			mScen,
			undefined,
			0,
			kBuf,
			mBuf,
		);
		if (!Number.isFinite(tsBaselineScore) || !Number.isFinite(tsBestScore)) {
			return createEmptyResult(
				"invalid_input",
				payload.workloadMode,
				[
					"Independent TypeScript float64 reference recomputation detected non-finite (NaN/Infinity) candidate score.",
				],
				{
					populationSize: nPop,
					featureDim: kDim,
					scenarioCount: mScen,
					generations,
					baselineCandidateIndex: baselineIndex,
					referenceTolerance,
					endToEndTimeMs,
				},
			);
		}

		const baselineAgreeTol = 1e-7 * Math.max(1.0, Math.abs(tsBaselineScore));
		const bestAgreeTol = 1e-7 * Math.max(1.0, Math.abs(tsBestScore));
		if (
			Math.abs(baselineScore - tsBaselineScore) > baselineAgreeTol ||
			Math.abs(referenceCandidateScores[baselineIndex]! - tsBaselineScore) > baselineAgreeTol ||
			Math.abs(bestScore - tsBestScore) > bestAgreeTol ||
			Math.abs(referenceCandidateScores[bestIdx]! - tsBestScore) > bestAgreeTol
		) {
			return createEmptyResult(
				"error",
				payload.workloadMode,
				[
					`Subprocess stdout disagreed with independent TypeScript float64 reference recomputation (subprocess baseline=${baselineScore}, best[${bestIdx}]=${bestScore}; TS baseline=${tsBaselineScore}, best[${bestIdx}]=${tsBestScore}).`,
				],
				{
					populationSize: nPop,
					featureDim: kDim,
					scenarioCount: mScen,
					generations,
					baselineCandidateIndex: baselineIndex,
					referenceTolerance,
					backend: "error",
					endToEndTimeMs,
				},
			);
		}

		// Recompute all N candidates when N*K*M <= 2_000_000, or spot-check argmax + screeningBestIdx for large N
		const indicesToVerify: number[] =
			nPop * kDim * mScen <= 2_000_000
				? Array.from({ length: nPop }, (_, idx) => idx)
				: (() => {
						let maxRepIdx = 0;
						for (let i = 1; i < nPop; i++) {
							if (referenceCandidateScores[i]! > referenceCandidateScores[maxRepIdx]!) {
								maxRepIdx = i;
							}
						}
						return Array.from(new Set([baselineIndex, bestIdx, screeningBestIdx, maxRepIdx]));
					})();

		for (const idx of indicesToVerify) {
			const tsScore = computeCandidateReferenceRowAndScore(
				payload.popFlat,
				payload.scenFlat,
				payload.evalWeights,
				idx,
				kDim,
				mScen,
				undefined,
				0,
				kBuf,
				mBuf,
			);
			if (!Number.isFinite(tsScore)) {
				return createEmptyResult(
					"invalid_input",
					payload.workloadMode,
					[
						`Independent TypeScript float64 reference recomputation detected non-finite score at candidate ${idx}.`,
					],
					{
						populationSize: nPop,
						featureDim: kDim,
						scenarioCount: mScen,
						generations,
						baselineCandidateIndex: baselineIndex,
						referenceTolerance,
						endToEndTimeMs,
					},
				);
			}
			const idxAgreeTol = 1e-7 * Math.max(1.0, Math.abs(tsScore));
			if (Math.abs(referenceCandidateScores[idx]! - tsScore) > idxAgreeTol) {
				return createEmptyResult(
					"error",
					payload.workloadMode,
					[
						`Subprocess referenceCandidateScores[${idx}] (${referenceCandidateScores[idx]}) disagreed with TypeScript float64 reference score (${tsScore}).`,
					],
					{
						populationSize: nPop,
						featureDim: kDim,
						scenarioCount: mScen,
						generations,
						baselineCandidateIndex: baselineIndex,
						referenceTolerance,
						backend: "error",
						endToEndTimeMs,
					},
				);
			}
			referenceCandidateScores[idx] = tsScore;
		}

		baselineScore = tsBaselineScore;
		bestScore = tsBestScore;

		const tsSelection = selectReferenceCandidateWithTolerance(
			referenceCandidateScores,
			baselineIndex,
			referenceTolerance,
		);
		if (tsSelection.bestIndex !== bestIdx || Math.abs(tsSelection.bestScore - tsBestScore) > bestAgreeTol) {
			return createEmptyResult(
				"error",
				payload.workloadMode,
				[
					`Subprocess winner selection (index=${bestIdx}, score=${bestScore}) disagreed with TypeScript float64 reference selector (index=${tsSelection.bestIndex}, score=${tsSelection.bestScore}).`,
				],
				{
					populationSize: nPop,
					featureDim: kDim,
					scenarioCount: mScen,
					generations,
					baselineCandidateIndex: baselineIndex,
					referenceTolerance,
					backend: "error",
					endToEndTimeMs,
				},
			);
		}
	}

	const utilityBefore = baselineScore;
	const utilityAfter = bestScore;
	const utilityGain = utilityAfter - utilityBefore;

	const rawWeightSum = fsum(rawUpdatedWeights, mScen);
	if (!Number.isFinite(rawWeightSum) || Math.abs(rawWeightSum - 1.0) > 1e-4) {
		return createEmptyResult(
			"error",
			payload.workloadMode,
			[`Subprocess updatedModelWeights sum (${rawWeightSum}) is not normalized on the simplex.`],
			{
				populationSize: nPop,
				featureDim: kDim,
				scenarioCount: mScen,
				generations,
				baselineCandidateIndex: baselineIndex,
				referenceTolerance,
				backend: "error",
				endToEndTimeMs,
			},
		);
	}
	const updatedModelWeights = normalizeSimplexWeightsExact(rawUpdatedWeights, mScen);
	const evaluationWeights = normalizeSimplexWeightsExact(payload.evalWeights, mScen);
	const weightSum = updatedModelWeights.reduce((acc, v) => acc + v, 0);
	const weightsValid =
		updatedModelWeights.length === mScen &&
		updatedModelWeights.every(w => w >= 0 && Number.isFinite(w)) &&
		Math.abs(weightSum - 1.0) <= 1e-12;

	const trajectoryMonotone =
		trajectoryScores.length === generations &&
		trajectoryScores.every(
			(s, idx) => s >= baselineScore - 1e-7 && (idx === 0 || s >= trajectoryScores[idx - 1]! - 1e-7),
		);

	const nonregressionVerified =
		Number.isFinite(utilityBefore) &&
		Number.isFinite(utilityAfter) &&
		bestIdx >= 0 &&
		bestIdx < nPop &&
		utilityAfter >= utilityBefore - 1e-12 &&
		utilityGain >= -1e-12 &&
		(bestIdx === baselineIndex || utilityAfter - utilityBefore > referenceTolerance) &&
		weightsValid &&
		trajectoryMonotone;

	const isExplicit = payload.workloadMode === "explicit_inputs";
	const promotionEligible =
		isExplicit &&
		nonregressionVerified &&
		bestIdx !== baselineIndex &&
		utilityAfter - utilityBefore > referenceTolerance;

	const reasons: string[] = [];
	if (!isExplicit) {
		reasons.push(
			"Executed synthetic benchmark fixture (workloadMode='benchmark_synthetic'); verified=false and promotionEligible=false by contract.",
		);
	} else if (promotionEligible) {
		reasons.push(
			`Candidate ${payload.candidateIds[bestIdx] ?? bestIdx} strictly beat incumbent ${payload.candidateIds[baselineIndex] ?? baselineIndex} by +${utilityGain.toFixed(8)} (> tolerance ${referenceTolerance}) in float64 reference precision.`,
		);
	} else {
		reasons.push(
			`Incumbent ${payload.candidateIds[baselineIndex] ?? baselineIndex} retained: no candidate exceeded baselineCandidateScore (${baselineScore.toFixed(8)}) by more than referenceTolerance (${referenceTolerance}) in float64 reference precision.`,
		);
	}
	if (bestIdx !== screeningBestIdx) {
		reasons.push(
			`float64 reference ranking (winner=${bestIdx}) overrode TF32 screening winner (${screeningBestIdx}).`,
		);
	}
	if (cudaFallbackReason) {
		reasons.push(`CUDA fallback reason: ${cudaFallbackReason}`);
	}

	return {
		verified: isExplicit && nonregressionVerified,
		status: isExplicit ? "ok" : "benchmark_only",
		workloadMode: payload.workloadMode,
		isSyntheticBenchmark: !isExplicit,
		backend,
		cudaDeviceName,
		cudaComputeCapability,
		cublasMathModeSet,
		cudaFallbackReason,
		referencePrecision: "float64",
		referenceTolerance,
		maxTensorCoreAbsDiff: round8(maxTensorCoreAbsDiff),
		screeningBestCandidateIndex: screeningBestIdx,
		screeningBestCandidateScore: round8(screeningBestScore),
		referenceOverrodeScreening: bestIdx !== screeningBestIdx,
		populationSize: nPop,
		featureDim: kDim,
		scenarioCount: mScen,
		generations,
		ivDebiased: false,
		baselCumulativeAlpha: 0,
		kernelTimeMs: round8(kernelTimeMs),
		endToEndTimeMs: round8(endToEndTimeMs),
		throughputGflops: Math.round(throughputGflops * 100) / 100,
		endToEndThroughputGflops: Math.round(endToEndThroughputGflops * 100) / 100,
		baselineCandidateIndex: baselineIndex,
		baselineCandidateId: payload.candidateIds[baselineIndex] ?? null,
		baselineCandidateScore: round8(baselineScore),
		bestCandidateIndex: bestIdx,
		bestCandidateId: payload.candidateIds[bestIdx] ?? null,
		bestCandidateScore: round8(bestScore),
		utilityBefore: round8(utilityBefore),
		utilityAfter: round8(utilityAfter),
		utilityGain: round8(Math.max(0, utilityGain)),
		promotionEligible,
		nonregressionVerified,
		referenceCandidateScores,
		trajectoryScores,
		updatedModelWeights,
		evaluationWeights,
		reasons,
	};
}

/**
 * Evaluate RSI candidate policy/routing vectors against an explicit scenario matrix.
 *
 * Contract:
 * 1. In default `"explicit_inputs"` mode, explicit `candidateVectors` (`N x K`), `scenarioMatrix` (`K x M`),
 *    `candidateIds` (`N`), `scenarioIds` (`M`), and `sourceMetadata` are required. Absence returns
 *    `status: "insufficient_evidence"` (`verified: false`, `promotionEligible: false`) without generating
 *    random matrices.
 * 2. Synthetic random matrices are restricted strictly to `workloadMode: "benchmark_synthetic"`
 *    (or `runTensorRsiSyntheticBenchmarkFixture`), which always reports `status: "benchmark_only"`,
 *    `verified: false`, `promotionEligible: false`.
 * 3. TensorCore / TF32 SGEMM scores are treated strictly as an approximate screening step and never
 *    authorize promotion; decisive candidate ranking, incumbent nonregression, and `promotionEligible`
 *    are recomputed in IEEE-754 `float64` reference precision on a fixed evaluation objective with
 *    explicit `referenceTolerance`.
 * 4. Returns the full length-`M` normalized simplex weight vector (`updatedModelWeights`).
 */
export function evolveTensorRsiPopulation(options: TensorRsiPopulationOptions = {}): TensorRsiPopulationResult {
	const startWallMs = performance.now();
	if (options.signal?.aborted) {
		return createEmptyResult(
			"cancelled",
			options.workloadMode === "benchmark_synthetic" ? "benchmark_synthetic" : "explicit_inputs",
			["Evaluation cancelled via AbortSignal before launch."],
			{ endToEndTimeMs: performance.now() - startWallMs },
		);
	}

	const validated = validateOptions(options);
	if (!validated.ok) {
		return validated.result;
	}
	const { payload } = validated;

	if (payload.forceTsFallback) {
		return runTsFloat64Fallback(payload, startWallMs, "forceTsFallback=true requested by caller.");
	}

	const stdinPayload = serializeSubprocessInput(payload);
	const proc = spawnSync(payload.pythonExecutable, ["-c", TENSOR_RSI_PYTHON_RUNNER], {
		input: stdinPayload,
		encoding: "utf8",
		timeout: payload.timeoutMs,
		maxBuffer: 64 * 1024 * 1024,
	});

	if (proc.error) {
		const errCode = (proc.error as NodeJS.ErrnoException).code;
		if (errCode === "ETIMEDOUT" || proc.signal) {
			return createEmptyResult(
				"error",
				payload.workloadMode,
				[`Subprocess timed out after ${payload.timeoutMs}ms (${proc.error.message}).`],
				{
					populationSize: payload.nPop,
					featureDim: payload.kDim,
					scenarioCount: payload.mScen,
					generations: payload.generations,
					baselineCandidateIndex: payload.baselineIndex,
					referenceTolerance: payload.referenceTolerance,
					backend: "error",
					endToEndTimeMs: performance.now() - startWallMs,
				},
			);
		}
		return runTsFloat64Fallback(
			payload,
			startWallMs,
			`Python subprocess spawn failed (${proc.error.message}); fell back to TypeScript float64.`,
		);
	}

	if (proc.status !== 0 || !proc.stdout?.trim()) {
		const stderrMsg = (proc.stderr || "").trim();
		if (/\b(?:OverflowError|NaN|Infinity)\b/.test(stderrMsg)) {
			return createEmptyResult(
				"invalid_input",
				payload.workloadMode,
				[`Python subprocess reported non-finite overflow error: ${stderrMsg.slice(0, 240)}`],
				{
					populationSize: payload.nPop,
					featureDim: payload.kDim,
					scenarioCount: payload.mScen,
					generations: payload.generations,
					baselineCandidateIndex: payload.baselineIndex,
					referenceTolerance: payload.referenceTolerance,
					endToEndTimeMs: performance.now() - startWallMs,
				},
			);
		}
		return runTsFloat64Fallback(
			payload,
			startWallMs,
			`Python subprocess exited with status ${String(proc.status)}${stderrMsg ? ` (${stderrMsg.slice(0, 160)})` : ""}; fell back to TypeScript float64.`,
		);
	}

	return finalizeSubprocessOutput(proc.stdout, payload, startWallMs);
}

/**
 * Cancellable asynchronous Tensor RSI population evaluator.
 * Spawns `python3` via non-blocking `child_process.spawn`, keeping the JS event loop responsive
 * and supporting `AbortSignal` cancellation (`options.signal`) and timeout cleanup.
 */
export async function evolveTensorRsiPopulationAsync(
	options: TensorRsiPopulationOptions = {},
): Promise<TensorRsiPopulationResult> {
	const startWallMs = performance.now();
	const workloadMode: TensorRsiWorkloadMode =
		options.workloadMode === "benchmark_synthetic" ? "benchmark_synthetic" : "explicit_inputs";

	if (options.signal?.aborted) {
		return createEmptyResult("cancelled", workloadMode, ["Evaluation cancelled via AbortSignal before launch."], {
			endToEndTimeMs: performance.now() - startWallMs,
		});
	}

	const validated = validateOptions(options);
	if (!validated.ok) {
		return validated.result;
	}
	const { payload } = validated;

	if (payload.forceTsFallback) {
		return runTsFloat64Fallback(payload, startWallMs, "forceTsFallback=true requested by caller.");
	}

	const stdinPayload = serializeSubprocessInput(payload);

	const { promise, resolve } = Promise.withResolvers<TensorRsiPopulationResult>();
	let settled = false;
	let stdout = "";
	let stderr = "";

	const child = spawn(payload.pythonExecutable, ["-c", TENSOR_RSI_PYTHON_RUNNER], {
		stdio: ["pipe", "pipe", "pipe"],
	});

	const finish = (result: TensorRsiPopulationResult) => {
		if (settled) return;
		settled = true;
		clearTimeout(timeoutHandle);
		if (options.signal) {
			options.signal.removeEventListener("abort", onAbort);
		}
		resolve(result);
	};

	const onAbort = () => {
		try {
			child.kill("SIGKILL");
		} catch {
			// Ignore kill error on exited child
		}
		finish(
			createEmptyResult("cancelled", payload.workloadMode, ["Evaluation cancelled via AbortSignal."], {
				populationSize: payload.nPop,
				featureDim: payload.kDim,
				scenarioCount: payload.mScen,
				generations: payload.generations,
				baselineCandidateIndex: payload.baselineIndex,
				referenceTolerance: payload.referenceTolerance,
				endToEndTimeMs: performance.now() - startWallMs,
			}),
		);
	};

	if (options.signal) {
		options.signal.addEventListener("abort", onAbort, { once: true });
	}

	const timeoutHandle = setTimeout(() => {
		try {
			child.kill("SIGKILL");
		} catch {
			// Ignore kill error
		}
		finish(
			createEmptyResult("error", payload.workloadMode, [`Subprocess timed out after ${payload.timeoutMs}ms.`], {
				populationSize: payload.nPop,
				featureDim: payload.kDim,
				scenarioCount: payload.mScen,
				generations: payload.generations,
				baselineCandidateIndex: payload.baselineIndex,
				referenceTolerance: payload.referenceTolerance,
				backend: "error",
				endToEndTimeMs: performance.now() - startWallMs,
			}),
		);
	}, payload.timeoutMs);

	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk: string) => {
		stdout += chunk;
	});

	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk: string) => {
		stderr += chunk;
	});

	child.stdin.on("error", () => {
		// Ignore EPIPE if child exits early
	});
	child.stdin.end(stdinPayload);

	child.on("error", err => {
		if (settled) return;
		finish(
			runTsFloat64Fallback(
				payload,
				startWallMs,
				`Python subprocess spawn failed (${err.message}); fell back to TypeScript float64.`,
			),
		);
	});

	child.on("close", code => {
		if (settled) return;
		if (code !== 0 || !stdout.trim()) {
			const stderrMsg = stderr.trim();
			finish(
				runTsFloat64Fallback(
					payload,
					startWallMs,
					`Python subprocess exited with status ${String(code)}${stderrMsg ? ` (${stderrMsg.slice(0, 160)})` : ""}; fell back to TypeScript float64.`,
				),
			);
			return;
		}
		finish(finalizeSubprocessOutput(stdout, payload, startWallMs));
	});

	return promise;
}

/**
 * Explicit synthetic benchmark fixture runner for throughput and scaling tests (`N = 10,000` default).
 * Never certifies synthetic random matrices as `verified: true` or `promotionEligible: true`.
 */
export function runTensorRsiSyntheticBenchmarkFixture(
	options: Omit<TensorRsiPopulationOptions, "workloadMode"> = {},
): TensorRsiPopulationResult {
	return evolveTensorRsiPopulation({
		...options,
		workloadMode: "benchmark_synthetic",
	});
}

/**
 * Build explicit real candidate feature vectors (`N x 4`) and a scenario evaluation matrix (`4 x M`)
 * from recorded `ScalableRsiArchiveEntry` records without generating synthetic random entries
 * or inventing arbitrary scenario constants.
 * Requires an explicit incumbent (`incumbentId` or `baselineCandidateIndex`) and `>= 2` eligible archive entries.
 */
export function buildTensorRsiInputsFromArchive(
	entries: readonly ScalableRsiArchiveEntry[],
	options?: {
		regime?: RsiStructuralRegime;
		requirePromoted?: boolean;
		incumbentId?: string;
		baselineCandidateIndex?: number;
		scenarioMatrix?: readonly (readonly number[])[];
		scenarioIds?: readonly string[];
	},
): {
	candidateVectors: number[][];
	scenarioMatrix: number[][];
	candidateIds: string[];
	scenarioIds: string[];
	baselineCandidateIndex: number;
	sourceMetadata: TensorRsiSourceMetadata;
	orderedEntries: ScalableRsiArchiveEntry[];
} | null {
	// Incumbent must be explicitly identified (no silent default to archive index 0)
	if (options?.incumbentId === undefined && options?.baselineCandidateIndex === undefined) {
		return null;
	}

	const requirePromoted = options?.requirePromoted ?? true;
	const filtered = entries.filter(
		e =>
			e &&
			typeof e.id === "string" &&
			e.id.trim().length > 0 &&
			(options?.regime === undefined || e.regime === options.regime) &&
			(!requirePromoted || e.ratchetPromoted === true),
	);

	// Deduplicate by entry ID preserving order
	const uniqueEntries: ScalableRsiArchiveEntry[] = [];
	const seenIds = new Set<string>();
	for (const e of filtered) {
		const id = e.id.trim();
		if (!seenIds.has(id)) {
			seenIds.add(id);
			uniqueEntries.push(e);
		}
	}

	if (uniqueEntries.length < 2) {
		return null;
	}

	const candidateIds = uniqueEntries.map(e => e.id.trim());
	let baselineCandidateIndex = -1;
	if (options.incumbentId !== undefined) {
		const idx = candidateIds.indexOf(options.incumbentId.trim());
		if (idx === -1) {
			return null;
		}
		if (options.baselineCandidateIndex !== undefined && options.baselineCandidateIndex !== idx) {
			return null;
		}
		baselineCandidateIndex = idx;
	} else if (options.baselineCandidateIndex !== undefined) {
		if (
			!Number.isInteger(options.baselineCandidateIndex) ||
			options.baselineCandidateIndex < 0 ||
			options.baselineCandidateIndex >= uniqueEntries.length
		) {
			return null;
		}
		baselineCandidateIndex = options.baselineCandidateIndex;
	}

	// 4 directly recorded empirical outcome metrics per archive entry (no arbitrary scaling divisors):
	// [lyapunovPotential, pVerified, 1 / (1 + max(0, expectedCost)), latencySpeedup]
	const candidateVectors: number[][] = uniqueEntries.map(e => [
		e.lyapunovPotential,
		e.pVerified,
		1 / (1 + Math.max(0, e.expectedCost)),
		e.latencySpeedup,
	]);

	let scenarioIds: string[];
	let scenarioMatrix: number[][];
	let datasetKind: TensorRsiSourceMetadata["datasetKind"];
	let description: string;

	if (options.scenarioMatrix !== undefined || options.scenarioIds !== undefined) {
		if (
			!Array.isArray(options.scenarioMatrix) ||
			options.scenarioMatrix.length !== 4 ||
			!Array.isArray(options.scenarioMatrix[0]) ||
			options.scenarioMatrix[0].length === 0 ||
			!Array.isArray(options.scenarioIds) ||
			options.scenarioIds.length !== options.scenarioMatrix[0].length
		) {
			return null;
		}
		scenarioMatrix = options.scenarioMatrix.map(row => [...row]);
		scenarioIds = [...options.scenarioIds];
		datasetKind = "explicit_matrix";
		description = "Recorded archive outcome metrics with caller-supplied explicit scenario matrix";
	} else {
		// Identity projection I_4 onto the 4 recorded empirical archive outcome axes (no invented scenario weights)
		scenarioIds = [
			"metric:lyapunov_potential",
			"metric:p_verified",
			"metric:cost_efficiency",
			"metric:latency_speedup",
		];
		scenarioMatrix = [
			[1, 0, 0, 0],
			[0, 1, 0, 0],
			[0, 0, 1, 0],
			[0, 0, 0, 1],
		];
		datasetKind = "empirical_archive";
		description =
			"Recorded archive outcome metrics with identity metric projection (no synthetic scenario constants)";
	}

	return {
		candidateVectors,
		scenarioMatrix,
		candidateIds,
		scenarioIds,
		baselineCandidateIndex,
		sourceMetadata: {
			sourceId: `scalable-rsi-archive:${options?.regime ?? "all"}:${uniqueEntries.length}`,
			description,
			capturedAt: new Date().toISOString(),
			regime: options?.regime,
			datasetKind,
		},
		orderedEntries: uniqueEntries,
	};
}

/**
 * Opt-in input-driven Tensor RSI evaluator connected to the existing `ScalableRsiArchive`
 * workflow without automatic shared config/archive/weight mutation or guard relaxation.
 */
export function evaluateOptInTensorRsiPopulation(
	request: OptInTensorRsiEvaluationOptions,
): OptInTensorRsiEvaluationResult {
	if (request.enabled !== true) {
		return {
			evaluation: createEmptyResult("disabled", "explicit_inputs", [
				"Opt-in Tensor RSI evaluation is disabled (pass enabled: true to execute).",
			]),
			recommendedParams: null,
		};
	}

	if (request.options) {
		const evaluation = evolveTensorRsiPopulation(request.options);
		return {
			evaluation,
			recommendedParams: null,
		};
	}

	if (request.incumbentId === undefined && request.baselineCandidateIndex === undefined) {
		return {
			evaluation: createEmptyResult("insufficient_evidence", "explicit_inputs", [
				"Explicit incumbentId or baselineCandidateIndex is required for archive evaluation (refusing to silently assume archive index 0 is the incumbent).",
			]),
			recommendedParams: null,
		};
	}

	const entries = request.archiveEntries ?? request.archive?.entries() ?? [];
	const requirePromoted = request.requirePromotedArchiveEntries ?? true;
	const eligibleCount = new Set(
		entries
			.filter(
				e =>
					e &&
					typeof e.id === "string" &&
					e.id.trim().length > 0 &&
					(request.regime === undefined || e.regime === request.regime) &&
					(!requirePromoted || e.ratchetPromoted === true),
			)
			.map(e => e.id.trim()),
	).size;

	if (eligibleCount < 2) {
		return {
			evaluation: createEmptyResult("insufficient_evidence", "explicit_inputs", [
				"Insufficient promoted archive entries (< 2) to construct real candidate vectors; refusing to synthesize random candidates.",
			]),
			recommendedParams: null,
		};
	}

	const built = buildTensorRsiInputsFromArchive(entries, {
		regime: request.regime,
		requirePromoted,
		incumbentId: request.incumbentId,
		baselineCandidateIndex: request.baselineCandidateIndex,
		scenarioMatrix: request.scenarioMatrix,
		scenarioIds: request.scenarioIds,
	});
	if (!built) {
		return {
			evaluation: createEmptyResult("invalid_input", "explicit_inputs", [
				"Failed to build archive evaluation inputs: incumbentId/baselineCandidateIndex not found in eligible archive entries or conflicting/invalid scenarioMatrix.",
			]),
			recommendedParams: null,
		};
	}

	const evaluation = evolveTensorRsiPopulation({
		workloadMode: "explicit_inputs",
		candidateVectors: built.candidateVectors,
		scenarioMatrix: built.scenarioMatrix,
		candidateIds: built.candidateIds,
		scenarioIds: built.scenarioIds,
		baselineCandidateIndex: built.baselineCandidateIndex,
		sourceMetadata: built.sourceMetadata,
	});

	const selectedEntry = built.orderedEntries[evaluation.bestCandidateIndex];
	const recommendedParams =
		evaluation.verified && evaluation.promotionEligible && selectedEntry ? { ...selectedEntry.params } : null;

	return {
		evaluation,
		recommendedParams,
	};
}
