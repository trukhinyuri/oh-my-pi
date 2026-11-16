import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	buildTensorRsiInputsFromArchive,
	DEFAULT_RSI_HYPERPARAMETERS,
	evaluateOptInTensorRsiPopulation,
	evolveTensorRsiPopulation,
	evolveTensorRsiPopulationAsync,
	runScalableRsiLoop,
	runTensorRsiSyntheticBenchmarkFixture,
	ScalableRsiArchive,
	type TensorRsiSourceMetadata,
} from "../../src/task/recursive-self-improvement";
const VALID_METADATA: TensorRsiSourceMetadata = {
	sourceId: "test-telemetry-batch-001",
	description: "Deterministic unit test matrix fixture",
	capturedAt: "2026-11-03T00:00:00.000Z",
	regime: "parallel_uncoupled",
	datasetKind: "explicit_matrix",
};

describe("Tensor RSI Population Evaluation & Selection Contract", () => {
	it("returns insufficient_evidence (never random utility certified as real) when explicit inputs, IDs, or sourceMetadata are absent", () => {
		const bare = evolveTensorRsiPopulation({});
		expect(bare.status).toBe("insufficient_evidence");
		expect(bare.verified).toBe(false);
		expect(bare.promotionEligible).toBe(false);
		expect(bare.nonregressionVerified).toBe(false);
		expect(bare.backend).toBe("none");
		expect(bare.reasons.join(" ")).toContain("Missing required real evaluation inputs");

		const missingIds = evolveTensorRsiPopulation({
			candidateVectors: [
				[1, 0],
				[0, 1],
			],
			scenarioMatrix: [
				[0.5, 0.2],
				[0.3, 0.8],
			],
			sourceMetadata: VALID_METADATA,
		});
		expect(missingIds.status).toBe("insufficient_evidence");
		expect(missingIds.verified).toBe(false);
		expect(missingIds.promotionEligible).toBe(false);

		const syntheticDisguisedAsReal = evolveTensorRsiPopulation({
			candidateVectors: [
				[1, 0],
				[0, 1],
			],
			scenarioMatrix: [
				[0.5, 0.2],
				[0.3, 0.8],
			],
			candidateIds: ["cand-0", "cand-1"],
			scenarioIds: ["scen-0", "scen-1"],
			sourceMetadata: {
				sourceId: "fake-real",
				datasetKind: "synthetic_benchmark_fixture",
			},
		});
		expect(syntheticDisguisedAsReal.status).toBe("insufficient_evidence");
		expect(syntheticDisguisedAsReal.verified).toBe(false);
		expect(syntheticDisguisedAsReal.promotionEligible).toBe(false);
	});

	it("matches exact float64 analytical oracle on known candidate and scenario matrices", () => {
		// P (3 x 2):
		// cand-0 (incumbent): [1.0, 2.0]
		// cand-1:             [3.0, 1.0]
		// cand-2:             [2.0, 4.0]
		// S (2 x 3):
		// feature-0: [0.5, 1.0, 0.0]
		// feature-1: [0.25, 0.5, 1.5]
		// Y = P @ S (3 x 3):
		// cand-0: [1*0.5 + 2*0.25, 1*1.0 + 2*0.5, 1*0.0 + 2*1.5] = [1.0, 2.0, 3.0]
		// cand-1: [3*0.5 + 1*0.25, 3*1.0 + 1*0.5, 3*0.0 + 1*1.5] = [1.75, 3.5, 1.5]
		// cand-2: [2*0.5 + 4*0.25, 2*1.0 + 4*0.5, 2*0.0 + 4*1.5] = [2.0, 4.0, 6.0]
		// Weights w = [2, 3, 5] -> normalized [0.2, 0.3, 0.5]:
		// score(cand-0) = 0.2*1.0 + 0.3*2.0 + 0.5*3.0 = 2.30
		// score(cand-1) = 0.2*1.75 + 0.3*3.5 + 0.5*1.5 = 2.15
		// score(cand-2) = 0.2*2.0 + 0.3*4.0 + 0.5*6.0 = 4.60
		const res = evolveTensorRsiPopulation({
			candidateVectors: [
				[1.0, 2.0],
				[3.0, 1.0],
				[2.0, 4.0],
			],
			scenarioMatrix: [
				[0.5, 1.0, 0.0],
				[0.25, 0.5, 1.5],
			],
			candidateIds: ["cand-0", "cand-1", "cand-2"],
			scenarioIds: ["scen-a", "scen-b", "scen-c"],
			modelWeights: [2, 3, 5],
			generations: 3,
			learningRate: 0.2,
			sourceMetadata: VALID_METADATA,
		});

		expect(res.status).toBe("ok");
		expect(res.verified).toBe(true);
		expect(res.isSyntheticBenchmark).toBe(false);
		expect(res.referencePrecision).toBe("float64");
		expect(res.baselineCandidateIndex).toBe(0);
		expect(res.baselineCandidateId).toBe("cand-0");
		expect(res.baselineCandidateScore).toBeCloseTo(2.3, 8);
		expect(res.bestCandidateIndex).toBe(2);
		expect(res.bestCandidateId).toBe("cand-2");
		expect(res.bestCandidateScore).toBeCloseTo(4.6, 8);
		expect(res.utilityBefore).toBeCloseTo(2.3, 8);
		expect(res.utilityAfter).toBeCloseTo(4.6, 8);
		expect(res.utilityGain).toBeCloseTo(2.3, 8);
		expect(res.promotionEligible).toBe(true);
		expect(res.nonregressionVerified).toBe(true);
		expect(res.referenceCandidateScores).toHaveLength(3);
		expect(res.referenceCandidateScores[0]).toBeCloseTo(2.3, 8);
		expect(res.referenceCandidateScores[1]).toBeCloseTo(2.15, 8);
		expect(res.referenceCandidateScores[2]).toBeCloseTo(4.6, 8);
		expect(res.evaluationWeights).toEqual([0.2, 0.3, 0.5]);
		expect(res.updatedModelWeights).toHaveLength(3);
		const weightSum = res.updatedModelWeights.reduce((a, b) => a + b, 0);
		expect(weightSum).toBeCloseTo(1.0, 6);
		expect(res.ivDebiased).toBe(false);
		expect(res.baselCumulativeAlpha).toBe(0);
	});

	it("handles exact ties deterministically: incumbent tie retains incumbent, non-incumbent tie selects lowest index", () => {
		// Case 1: Candidate 1 and Candidate 2 tie with Incumbent 0 -> Incumbent 0 retained, promotionEligible = false
		const incumbentTie = evolveTensorRsiPopulation({
			candidateVectors: [
				[1.0, 1.0],
				[1.0, 1.0],
				[0.5, 0.5],
			],
			scenarioMatrix: [
				[1.0, 0.0],
				[0.0, 1.0],
			],
			candidateIds: ["incumbent", "clone-1", "worse-2"],
			scenarioIds: ["s0", "s1"],
			sourceMetadata: VALID_METADATA,
		});
		expect(incumbentTie.status).toBe("ok");
		expect(incumbentTie.bestCandidateIndex).toBe(0);
		expect(incumbentTie.bestCandidateId).toBe("incumbent");
		expect(incumbentTie.utilityGain).toBe(0);
		expect(incumbentTie.promotionEligible).toBe(false);

		// Case 2: Candidate 1 and Candidate 2 both strictly beat Incumbent 0 and tie each other -> lowest index (1) wins
		const improvingTie = evolveTensorRsiPopulation({
			candidateVectors: [
				[1.0, 1.0],
				[2.5, 2.5],
				[2.5, 2.5],
			],
			scenarioMatrix: [
				[1.0, 0.0],
				[0.0, 1.0],
			],
			candidateIds: ["incumbent", "tied-first", "tied-second"],
			scenarioIds: ["s0", "s1"],
			sourceMetadata: VALID_METADATA,
		});
		expect(improvingTie.status).toBe("ok");
		expect(improvingTie.bestCandidateIndex).toBe(1);
		expect(improvingTie.bestCandidateId).toBe("tied-first");
		expect(improvingTie.utilityGain).toBeCloseTo(1.5, 8);
		expect(improvingTie.promotionEligible).toBe(true);
	});

	it("handles near-ties and prevents TF32 screening rounding reversals from authorizing promotion", () => {
		// 1. TF32 rounding reversal against incumbent:
		// In TF32 (10-bit mantissa), 1.0006 rounds up to 1 + 2^-10 = 1.0009765625, so [1.0006, -0.0007]
		// scores ~1.00027657 > 1.0 in TF32 screening, whereas in exact float64 its score is 0.9999 < 1.0!
		const tf32Reversal = evolveTensorRsiPopulation({
			candidateVectors: [
				[1.0, 0.0],
				[1.0006, -0.0007],
			],
			scenarioMatrix: [
				[1.0, 1.0],
				[1.0, 1.0],
			],
			candidateIds: ["incumbent-0", "tf32-artifact-1"],
			scenarioIds: ["s0", "s1"],
			referenceTolerance: 1e-6,
			sourceMetadata: VALID_METADATA,
		});
		expect(tf32Reversal.status).toBe("ok");
		expect(tf32Reversal.screeningBestCandidateIndex).toBe(1);
		expect(tf32Reversal.bestCandidateIndex).toBe(0);
		expect(tf32Reversal.referenceOverrodeScreening).toBe(true);
		expect(tf32Reversal.baselineCandidateScore).toBeCloseTo(1.0, 8);
		expect(tf32Reversal.bestCandidateScore).toBeCloseTo(1.0, 8);
		expect(tf32Reversal.promotionEligible).toBe(false);

		// 2. Near-tie within referenceTolerance of incumbent (positive delta 5e-7 <= referenceTolerance 1e-5):
		// Must retain incumbent and refuse promotion.
		const incumbentNearTie = evolveTensorRsiPopulation({
			candidateVectors: [
				[1.0, 1.0],
				[1.0 + 5e-7, 1.0 + 5e-7],
			],
			scenarioMatrix: [
				[1.0, 0.0],
				[0.0, 1.0],
			],
			candidateIds: ["incumbent-0", "near-tie-1"],
			scenarioIds: ["s0", "s1"],
			referenceTolerance: 1e-5,
			sourceMetadata: VALID_METADATA,
		});
		expect(incumbentNearTie.status).toBe("ok");
		expect(incumbentNearTie.bestCandidateIndex).toBe(0);
		expect(incumbentNearTie.utilityGain).toBe(0);
		expect(incumbentNearTie.promotionEligible).toBe(false);

		// 3. Near-tie between two improving candidates within referenceTolerance (1e-5):
		// Candidate 1 = 2.0, Candidate 2 = 2.0 + 3e-6 -> lowest index within tolerance (Candidate 1) wins.
		const improvingNearTie = evolveTensorRsiPopulation({
			candidateVectors: [
				[1.0, 1.0],
				[2.0, 2.0],
				[2.0 + 3e-6, 2.0 + 3e-6],
			],
			scenarioMatrix: [
				[1.0, 0.0],
				[0.0, 1.0],
			],
			candidateIds: ["incumbent-0", "improving-1", "improving-2"],
			scenarioIds: ["s0", "s1"],
			referenceTolerance: 1e-5,
			sourceMetadata: VALID_METADATA,
		});
		expect(improvingNearTie.status).toBe("ok");
		expect(improvingNearTie.bestCandidateIndex).toBe(1);
		expect(improvingNearTie.bestCandidateId).toBe("improving-1");
		expect(improvingNearTie.promotionEligible).toBe(true);
	});

	it("validates malformed, NaN, Infinity, empty, jagged, and out-of-bounds inputs", () => {
		const emptyMatrix = evolveTensorRsiPopulation({
			candidateVectors: [],
			scenarioMatrix: [],
			candidateIds: [],
			scenarioIds: [],
			sourceMetadata: VALID_METADATA,
		});
		expect(emptyMatrix.status).toBe("invalid_input");
		expect(emptyMatrix.verified).toBe(false);

		const nanEntry = evolveTensorRsiPopulation({
			candidateVectors: [
				[1.0, Number.NaN],
				[0.5, 0.5],
			],
			scenarioMatrix: [
				[1.0, 0.0],
				[0.0, 1.0],
			],
			candidateIds: ["c0", "c1"],
			scenarioIds: ["s0", "s1"],
			sourceMetadata: VALID_METADATA,
		});
		expect(nanEntry.status).toBe("invalid_input");
		expect(nanEntry.verified).toBe(false);
		expect(nanEntry.reasons.join(" ")).toContain("finite number");

		const infEntry = evolveTensorRsiPopulation({
			candidateVectors: [
				[1.0, 0.0],
				[0.5, 0.5],
			],
			scenarioMatrix: [
				[1.0, Number.POSITIVE_INFINITY],
				[0.0, 1.0],
			],
			candidateIds: ["c0", "c1"],
			scenarioIds: ["s0", "s1"],
			sourceMetadata: VALID_METADATA,
		});
		expect(infEntry.status).toBe("invalid_input");
		expect(infEntry.verified).toBe(false);

		const jaggedCand = evolveTensorRsiPopulation({
			candidateVectors: [[1.0, 2.0], [1.0]],
			scenarioMatrix: [
				[1.0, 0.0],
				[0.0, 1.0],
			],
			candidateIds: ["c0", "c1"],
			scenarioIds: ["s0", "s1"],
			sourceMetadata: VALID_METADATA,
		});
		expect(jaggedCand.status).toBe("invalid_input");

		const negativeWeight = evolveTensorRsiPopulation({
			candidateVectors: [
				[1.0, 0.0],
				[0.5, 0.5],
			],
			scenarioMatrix: [
				[1.0, 0.0],
				[0.0, 1.0],
			],
			candidateIds: ["c0", "c1"],
			scenarioIds: ["s0", "s1"],
			modelWeights: [0.5, -0.5],
			sourceMetadata: VALID_METADATA,
		});
		expect(negativeWeight.status).toBe("invalid_input");

		const zeroSumWeights = evolveTensorRsiPopulation({
			candidateVectors: [
				[1.0, 0.0],
				[0.5, 0.5],
			],
			scenarioMatrix: [
				[1.0, 0.0],
				[0.0, 1.0],
			],
			candidateIds: ["c0", "c1"],
			scenarioIds: ["s0", "s1"],
			modelWeights: [0, 0],
			sourceMetadata: VALID_METADATA,
		});
		expect(zeroSumWeights.status).toBe("invalid_input");

		const duplicateIds = evolveTensorRsiPopulation({
			candidateVectors: [
				[1.0, 0.0],
				[0.5, 0.5],
			],
			scenarioMatrix: [
				[1.0, 0.0],
				[0.0, 1.0],
			],
			candidateIds: ["dup", "dup"],
			scenarioIds: ["s0", "s1"],
			sourceMetadata: VALID_METADATA,
		});
		expect(duplicateIds.status).toBe("invalid_input");
	});

	it("preserves incumbent nonregression and correct selection on all-negative payoff matrices", () => {
		// Subcase A: All candidate scores are negative, and Candidate 2 (-1.5) is less negative than Incumbent 0 (-4.0)
		const allNegImproving = evolveTensorRsiPopulation({
			candidateVectors: [
				[-4.0, -4.0],
				[-6.0, -5.0],
				[-1.5, -1.5],
			],
			scenarioMatrix: [
				[1.0, 0.0],
				[0.0, 1.0],
			],
			candidateIds: ["neg-incumbent", "neg-worse", "neg-better"],
			scenarioIds: ["s0", "s1"],
			sourceMetadata: VALID_METADATA,
		});
		expect(allNegImproving.status).toBe("ok");
		expect(allNegImproving.verified).toBe(true);
		expect(allNegImproving.baselineCandidateScore).toBeCloseTo(-4.0, 8);
		expect(allNegImproving.bestCandidateIndex).toBe(2);
		expect(allNegImproving.bestCandidateScore).toBeCloseTo(-1.5, 8);
		expect(allNegImproving.utilityBefore).toBeCloseTo(-4.0, 8);
		expect(allNegImproving.utilityAfter).toBeCloseTo(-1.5, 8);
		expect(allNegImproving.utilityGain).toBeCloseTo(2.5, 8);
		expect(allNegImproving.promotionEligible).toBe(true);

		// Subcase B: All candidate scores are negative, and Incumbent 0 (-1.0) is the least negative
		const allNegRegressing = evolveTensorRsiPopulation({
			candidateVectors: [
				[-1.0, -1.0],
				[-3.0, -2.5],
				[-5.0, -4.0],
			],
			scenarioMatrix: [
				[1.0, 0.0],
				[0.0, 1.0],
			],
			candidateIds: ["neg-incumbent-best", "neg-cand-1", "neg-cand-2"],
			scenarioIds: ["s0", "s1"],
			sourceMetadata: VALID_METADATA,
		});
		expect(allNegRegressing.status).toBe("ok");
		expect(allNegRegressing.verified).toBe(true);
		expect(allNegRegressing.bestCandidateIndex).toBe(0);
		expect(allNegRegressing.bestCandidateScore).toBeCloseTo(-1.0, 8);
		expect(allNegRegressing.utilityGain).toBe(0);
		expect(allNegRegressing.promotionEligible).toBe(false);
	});

	it("produces identical decisive results across CUDA/default, NumPy CPU fallback, and TypeScript float64 fallback", () => {
		const baseOpts = {
			candidateVectors: [
				[0.5, 1.5, -0.5, 2.0],
				[1.2, 0.8, 0.4, 1.1],
				[2.5, 1.0, 1.5, 3.0],
			],
			scenarioMatrix: [
				[0.4, 0.1, 0.7, 0.2, 0.5],
				[0.3, 0.6, 0.2, 0.8, 0.1],
				[0.2, 0.2, 0.5, 0.3, 0.4],
				[0.5, 0.9, 0.1, 0.4, 0.7],
			],
			candidateIds: ["c0", "c1", "c2"],
			scenarioIds: ["s0", "s1", "s2", "s3", "s4"],
			generations: 3,
			learningRate: 0.3,
			sourceMetadata: VALID_METADATA,
		};

		const defaultRes = evolveTensorRsiPopulation(baseOpts);
		const cpuRes = evolveTensorRsiPopulation({ ...baseOpts, forceCpuFallback: true });
		const tsRes = evolveTensorRsiPopulation({ ...baseOpts, forceTsFallback: true });
		const missingPyRes = evolveTensorRsiPopulation({
			...baseOpts,
			pythonExecutable: "/nonexistent/python3-binary",
		});

		expect(cpuRes.backend).toBe("numpy_float64_cpu");
		expect(tsRes.backend).toBe("ts_float64_fallback");
		expect(missingPyRes.backend).toBe("ts_float64_fallback");

		for (const other of [cpuRes, tsRes, missingPyRes]) {
			expect(other.verified).toBe(true);
			expect(other.bestCandidateIndex).toBe(defaultRes.bestCandidateIndex);
			expect(other.baselineCandidateScore).toBeCloseTo(defaultRes.baselineCandidateScore, 7);
			expect(other.bestCandidateScore).toBeCloseTo(defaultRes.bestCandidateScore, 7);
			expect(other.utilityGain).toBeCloseTo(defaultRes.utilityGain, 7);
			expect(other.updatedModelWeights).toHaveLength(5);
			for (let m = 0; m < 5; m++) {
				expect(other.updatedModelWeights[m]!).toBeCloseTo(defaultRes.updatedModelWeights[m]!, 6);
			}
		}
	});

	it("supports 10,000-row explicit benchmark fixture and returns full 256-element normalized weight vector", () => {
		const bench = runTensorRsiSyntheticBenchmarkFixture({
			populationSize: 10_000,
			featureDim: 64,
			scenarioCount: 256,
			generations: 4,
			learningRate: 0.25,
			seed: 42,
		});

		expect(bench.status).toBe("benchmark_only");
		expect(bench.workloadMode).toBe("benchmark_synthetic");
		expect(bench.isSyntheticBenchmark).toBe(true);
		// Synthetic benchmark fixture never certifies verified=true or promotionEligible=true
		expect(bench.verified).toBe(false);
		expect(bench.promotionEligible).toBe(false);
		// Finite nonregression invariant holds on the benchmark fixture
		expect(bench.nonregressionVerified).toBe(true);
		expect(bench.populationSize).toBe(10_000);
		expect(bench.featureDim).toBe(64);
		expect(bench.scenarioCount).toBe(256);
		expect(bench.generations).toBe(4);
		expect(bench.kernelTimeMs).toBeGreaterThan(0);
		expect(bench.endToEndTimeMs).toBeGreaterThanOrEqual(bench.kernelTimeMs);
		expect(bench.throughputGflops).toBeGreaterThan(0);
		expect(bench.endToEndThroughputGflops).toBeGreaterThan(0);
		expect(bench.bestCandidateScore).toBeGreaterThanOrEqual(bench.baselineCandidateScore);
		expect(bench.utilityAfter).toBeGreaterThanOrEqual(bench.utilityBefore);
		expect(bench.trajectoryScores).toHaveLength(4);
		// Full length-N (10,000) referenceCandidateScores and length-M (256) normalized weight vector
		expect(bench.referenceCandidateScores).toHaveLength(10_000);
		expect(bench.updatedModelWeights).toHaveLength(256);
		expect(bench.evaluationWeights).toHaveLength(256);
		const sumW = bench.updatedModelWeights.reduce((acc, w) => acc + w, 0);
		expect(sumW).toBe(1.0);
		expect(bench.evaluationWeights.reduce((acc, w) => acc + w, 0)).toBe(1.0);
		expect(bench.updatedModelWeights.every(w => w >= 0 && Number.isFinite(w))).toBe(true);
		expect("z3MonotoneUnsat" in bench).toBe(false);
	});

	it("B1: recomputes baseline and winner in float64 in TS and rejects spoofed subprocess stdout on true ties", () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tensor-rsi-b1-"));
		try {
			// Case A: Fake pythonExecutable returning empty referenceCandidateScores and inflated bestCandidateScore=9 on true tie [[1],[1]]
			const fakeScriptA = path.join(tmpDir, "fakepy-a.sh");
			fs.writeFileSync(
				fakeScriptA,
				[
					"#!/bin/sh",
					"cat >/dev/null",
					'echo \'{"backend":"cublas_sgemm_tf32_mode","cudaDeviceName":"fake","cublasMathModeSet":true,"kernelTimeMs":1,"maxTensorCoreAbsDiff":0,"screeningBestCandidateIndex":1,"screeningBestCandidateScore":9,"baselineCandidateScore":1,"bestCandidateIndex":1,"bestCandidateScore":9,"referenceCandidateScores":[],"trajectoryScores":[9],"updatedModelWeights":[1.0]}\'',
				].join("\n"),
				{ mode: 0o755 },
			);

			const resA = evolveTensorRsiPopulation({
				candidateVectors: [[1], [1]],
				scenarioMatrix: [[1]],
				candidateIds: ["a", "b"],
				scenarioIds: ["s"],
				sourceMetadata: VALID_METADATA,
				pythonExecutable: fakeScriptA,
			});
			expect(resA.status).toBe("error");
			expect(resA.verified).toBe(false);
			expect(resA.promotionEligible).toBe(false);
			expect(resA.nonregressionVerified).toBe(false);

			// Case B: Fake pythonExecutable returning full [1, 1] scores and baselineCandidateScore=1, bestCandidateScore=1,
			// but falsely claiming bestCandidateIndex=1 on a true tie [[1],[1]]
			const fakeScriptB = path.join(tmpDir, "fakepy-b.sh");
			fs.writeFileSync(
				fakeScriptB,
				[
					"#!/bin/sh",
					"cat >/dev/null",
					'echo \'{"backend":"cublas_sgemm_tf32_mode","cudaDeviceName":"fake","cublasMathModeSet":true,"kernelTimeMs":1,"maxTensorCoreAbsDiff":0,"screeningBestCandidateIndex":1,"screeningBestCandidateScore":1,"baselineCandidateScore":1,"bestCandidateIndex":1,"bestCandidateScore":1,"referenceCandidateScores":[1,1],"trajectoryScores":[1],"updatedModelWeights":[1.0]}\'',
				].join("\n"),
				{ mode: 0o755 },
			);

			const resB = evolveTensorRsiPopulation({
				candidateVectors: [[1], [1]],
				scenarioMatrix: [[1]],
				candidateIds: ["a", "b"],
				scenarioIds: ["s"],
				sourceMetadata: VALID_METADATA,
				pythonExecutable: fakeScriptB,
			});
			expect(resB.status).toBe("error");
			expect(resB.verified).toBe(false);
			expect(resB.promotionEligible).toBe(false);
			expect(resB.nonregressionVerified).toBe(false);
			expect(resB.reasons.join(" ")).toContain("disagreed with TypeScript float64 reference");
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("B2 & m2: returns full N-entry referenceCandidateScores for N > 2048 on Python/CUDA and TS paths and normalizes M=300 weights to exact 1.0", () => {
		const N = 2_500;
		const K = 4;
		const M = 4;
		const P = Array.from({ length: N }, (_, i) => [
			(i % 11) * 0.1,
			((i + 3) % 7) * 0.15,
			((i + 5) % 13) * 0.05,
			i === 1234 ? 5.0 : 0.2,
		]);
		const S = [
			[0.25, 0.25, 0.25, 0.25],
			[0.25, 0.25, 0.25, 0.25],
			[0.25, 0.25, 0.25, 0.25],
			[0.25, 0.25, 0.25, 0.25],
		];
		const candidateIds = Array.from({ length: N }, (_, i) => `cand-${i}`);
		const scenarioIds = ["s0", "s1", "s2", "s3"];

		const pyRes = evolveTensorRsiPopulation({
			candidateVectors: P,
			scenarioMatrix: S,
			candidateIds,
			scenarioIds,
			sourceMetadata: VALID_METADATA,
			forceTsFallback: false,
		});
		const tsRes = evolveTensorRsiPopulation({
			candidateVectors: P,
			scenarioMatrix: S,
			candidateIds,
			scenarioIds,
			sourceMetadata: VALID_METADATA,
			forceTsFallback: true,
		});

		expect(pyRes.status).toBe("ok");
		expect(pyRes.verified).toBe(true);
		expect(pyRes.referenceCandidateScores).toHaveLength(N);
		expect(tsRes.referenceCandidateScores).toHaveLength(N);
		expect(pyRes.bestCandidateIndex).toBe(1234);
		expect(tsRes.bestCandidateIndex).toBe(1234);

		// m2: M=300 weights sum to 1.0 exactly in float64 after output normalization
		const mLarge = 300;
		const sLarge = [Array.from({ length: mLarge }, (_, idx) => (idx + 1) / mLarge)];
		const wRes = evolveTensorRsiPopulation({
			candidateVectors: [[1], [2]],
			scenarioMatrix: sLarge,
			candidateIds: ["a", "b"],
			scenarioIds: Array.from({ length: mLarge }, (_, idx) => `s-${idx}`),
			sourceMetadata: VALID_METADATA,
			generations: 3,
		});
		expect(wRes.updatedModelWeights).toHaveLength(mLarge);
		expect(wRes.evaluationWeights).toHaveLength(mLarge);
		expect(wRes.updatedModelWeights.reduce((a, b) => a + b, 0)).toBe(1.0);
		expect(wRes.evaluationWeights.reduce((a, b) => a + b, 0)).toBe(1.0);
	});

	it("B3: computes compensated exact reference scores so P=[[3.5,0,0],[1e16,3,-1e16]], S=[[1],[1],[1]] picks true best 3.5 across all backends", () => {
		for (const mode of [
			{ forceTsFallback: false, forceCpuFallback: false },
			{ forceTsFallback: false, forceCpuFallback: true },
			{ forceTsFallback: true, forceCpuFallback: false },
		]) {
			// Incumbent 0 has true score 3.5; challenger 1 has [1e16, 3, -1e16] . [1, 1, 1] = 3.0 (naive float64 gives 4.0)
			const retainRes = evolveTensorRsiPopulation({
				candidateVectors: [
					[3.5, 0, 0],
					[1e16, 3, -1e16],
				],
				scenarioMatrix: [[1], [1], [1]],
				candidateIds: ["incumbent-3.5", "cancellation-3.0"],
				scenarioIds: ["s0"],
				sourceMetadata: VALID_METADATA,
				...mode,
			});
			expect(retainRes.status).toBe("ok");
			expect(retainRes.verified).toBe(true);
			expect(retainRes.promotionEligible).toBe(false);
			expect(retainRes.bestCandidateIndex).toBe(0);
			expect(retainRes.baselineCandidateScore).toBe(3.5);
			expect(retainRes.bestCandidateScore).toBe(3.5);
			expect(retainRes.utilityGain).toBe(0);
			expect(retainRes.referenceCandidateScores).toEqual([3.5, 3.0]);

			// Reversed order: Incumbent 0 has [1e16, 3, -1e16] (score 3.0); challenger 1 has [3.5, 0, 0] (score 3.5)
			const promoteRes = evolveTensorRsiPopulation({
				candidateVectors: [
					[1e16, 3, -1e16],
					[3.5, 0, 0],
				],
				scenarioMatrix: [[1], [1], [1]],
				candidateIds: ["cancellation-3.0", "challenger-3.5"],
				scenarioIds: ["s0"],
				sourceMetadata: VALID_METADATA,
				...mode,
			});
			expect(promoteRes.status).toBe("ok");
			expect(promoteRes.verified).toBe(true);
			expect(promoteRes.promotionEligible).toBe(true);
			expect(promoteRes.bestCandidateIndex).toBe(1);
			expect(promoteRes.baselineCandidateScore).toBe(3.0);
			expect(promoteRes.bestCandidateScore).toBe(3.5);
			expect(promoteRes.utilityGain).toBe(0.5);
			expect(promoteRes.referenceCandidateScores).toEqual([3.0, 3.5]);

			// Veltkamp/Dekker TwoProduct exact product-rounding test:
			// (1e8 + 1) * (1e8 - 1) = 1e16 - 1 exactly, but float64 rounds the product to 1e16 (losing -1)
			// without TwoProduct. With TwoProduct + fsum, candidate 1 scores (1e16 - 1) - 1e16 = -1.0 < -0.5.
			const twoProdRes = evolveTensorRsiPopulation({
				candidateVectors: [
					[0, -0.5],
					[1e8 + 1, -1e16],
				],
				scenarioMatrix: [[1e8 - 1], [1]],
				candidateIds: ["incumbent-minus-0.5", "twoprod-minus-1.0"],
				scenarioIds: ["s0"],
				sourceMetadata: VALID_METADATA,
				...mode,
			});
			expect(twoProdRes.status).toBe("ok");
			expect(twoProdRes.verified).toBe(true);
			expect(twoProdRes.promotionEligible).toBe(false);
			expect(twoProdRes.bestCandidateIndex).toBe(0);
			expect(twoProdRes.baselineCandidateScore).toBe(-0.5);
			expect(twoProdRes.bestCandidateScore).toBe(-0.5);
			expect(twoProdRes.utilityGain).toBe(0);
			expect(twoProdRes.referenceCandidateScores).toEqual([-0.5, -1.0]);
		}
	});

	it("B4 & m5: rejects non-finite reference scores (overflow to NaN or Infinity) and N=1 vacuous populations with explicit reasons", () => {
		for (const forceTsFallback of [false, true]) {
			// Candidate [1e308, -1e308] against S=[[10], [10]] overflows products to +Inf + -Inf = NaN
			const nanOverflow = evolveTensorRsiPopulation({
				candidateVectors: [
					[0, 0],
					[1e308, -1e308],
				],
				scenarioMatrix: [[10], [10]],
				candidateIds: ["a", "b"],
				scenarioIds: ["s"],
				sourceMetadata: VALID_METADATA,
				forceTsFallback,
			});
			expect(nanOverflow.status).toBe("invalid_input");
			expect(nanOverflow.verified).toBe(false);
			expect(nanOverflow.promotionEligible).toBe(false);
			expect(nanOverflow.nonregressionVerified).toBe(false);
			expect(nanOverflow.reasons.join(" ")).toMatch(/non-finite|overflow|NaN|Infinity/i);

			// Candidate [1e308] against S=[[10]] overflows to +Infinity
			const infOverflow = evolveTensorRsiPopulation({
				candidateVectors: [[0], [1e308]],
				scenarioMatrix: [[10]],
				candidateIds: ["a", "b"],
				scenarioIds: ["s"],
				sourceMetadata: VALID_METADATA,
				forceTsFallback,
			});
			expect(infOverflow.status).toBe("invalid_input");
			expect(infOverflow.verified).toBe(false);
			expect(infOverflow.promotionEligible).toBe(false);
			expect(infOverflow.nonregressionVerified).toBe(false);
			expect(infOverflow.reasons.join(" ")).toMatch(/non-finite|overflow|NaN|Infinity/i);

			// Incumbent [1e308] against S=[[10]] overflows to +Infinity
			const baseInfOverflow = evolveTensorRsiPopulation({
				candidateVectors: [[1e308], [1]],
				scenarioMatrix: [[10]],
				candidateIds: ["a", "b"],
				scenarioIds: ["s"],
				sourceMetadata: VALID_METADATA,
				forceTsFallback,
			});
			expect(baseInfOverflow.status).toBe("invalid_input");
			expect(baseInfOverflow.verified).toBe(false);
			expect(baseInfOverflow.promotionEligible).toBe(false);
			expect(baseInfOverflow.nonregressionVerified).toBe(false);
			expect(baseInfOverflow.reasons.join(" ")).toMatch(/non-finite|overflow|NaN|Infinity/i);

			// m5: N=1 single-candidate population is rejected as insufficient_evidence (verified=false)
			const singleCandidate = evolveTensorRsiPopulation({
				candidateVectors: [[1]],
				scenarioMatrix: [[1]],
				candidateIds: ["only-one"],
				scenarioIds: ["s"],
				sourceMetadata: VALID_METADATA,
				forceTsFallback,
			});
			expect(singleCandidate.status).toBe("insufficient_evidence");
			expect(singleCandidate.verified).toBe(false);
			expect(singleCandidate.promotionEligible).toBe(false);
			expect(singleCandidate.nonregressionVerified).toBe(false);
		}
	});

	it("keeps event loop responsive during evolveTensorRsiPopulationAsync and supports AbortSignal cancellation", async () => {
		let immediateTicks = 0;
		let running = true;
		const pumpImmediate = () => {
			if (!running) return;
			immediateTicks += 1;
			setImmediate(pumpImmediate);
		};
		setImmediate(pumpImmediate);

		try {
			const asyncRes = await evolveTensorRsiPopulationAsync({
				workloadMode: "benchmark_synthetic",
				populationSize: 10_000,
				featureDim: 64,
				scenarioCount: 256,
				generations: 2,
				seed: 7,
			});
			expect(asyncRes.status).toBe("benchmark_only");
			expect(asyncRes.nonregressionVerified).toBe(true);
			expect(asyncRes.updatedModelWeights).toHaveLength(256);
			expect(immediateTicks).toBeGreaterThan(0);
		} finally {
			running = false;
		}

		// Mid-flight cancellation via AbortController on the next event-loop turn
		const controller = new AbortController();
		const cancelPromise = evolveTensorRsiPopulationAsync({
			workloadMode: "benchmark_synthetic",
			populationSize: 10_000,
			featureDim: 64,
			scenarioCount: 256,
			generations: 8,
			signal: controller.signal,
		});
		setImmediate(() => controller.abort());
		const cancelled = await cancelPromise;
		expect(cancelled.status).toBe("cancelled");
		expect(cancelled.verified).toBe(false);
		expect(cancelled.promotionEligible).toBe(false);
	});

	it("connects opt-in archive evaluation with explicit incumbent requirement and gates recommendedParams on promotionEligible", () => {
		const archive = new ScalableRsiArchive();
		runScalableRsiLoop("Given a verified schema. Implement route validation. Verify unit tests pass.", {
			archive,
			initialParams: { ...DEFAULT_RSI_HYPERPARAMETERS, maxDepth: 3 },
			ratchetPromoted: true,
			sessionId: "sess-optin-1",
		});
		runScalableRsiLoop(
			"Given a coupled workflow:Sub-block A: parse AST.Sub-block B: emit IR.Verify all checks pass.",
			{
				archive,
				initialParams: { ...DEFAULT_RSI_HYPERPARAMETERS, maxDepth: 5, maxWaves: 6 },
				ratchetPromoted: true,
				sessionId: "sess-optin-2",
			},
		);

		const entriesBefore = archive.entries();
		expect(entriesBefore.length).toBe(2);

		const disabledRes = evaluateOptInTensorRsiPopulation({
			enabled: false,
			archive,
		});
		expect(disabledRes.evaluation.status).toBe("disabled");
		expect(disabledRes.recommendedParams).toBeNull();

		// Omitting incumbentId / baselineCandidateIndex is refused (no silent index 0)
		const missingIncumbentRes = evaluateOptInTensorRsiPopulation({
			enabled: true,
			archive,
		});
		expect(missingIncumbentRes.evaluation.status).toBe("insufficient_evidence");
		expect(missingIncumbentRes.evaluation.verified).toBe(false);
		expect(missingIncumbentRes.recommendedParams).toBeNull();
		expect(buildTensorRsiInputsFromArchive(entriesBefore)).toBeNull();

		// Determine which of the two entries scores higher so we test both promotionEligible=true and promotionEligible=false
		const builtWith0 = buildTensorRsiInputsFromArchive(entriesBefore, {
			incumbentId: entriesBefore[0]!.id,
		});
		expect(builtWith0).not.toBeNull();
		expect(builtWith0?.candidateIds).toHaveLength(2);
		expect(builtWith0?.scenarioIds).toHaveLength(4);
		expect(builtWith0?.scenarioMatrix).toEqual([
			[1, 0, 0, 0],
			[0, 1, 0, 0],
			[0, 0, 1, 0],
			[0, 0, 0, 1],
		]);

		const evalFrom0 = evaluateOptInTensorRsiPopulation({
			enabled: true,
			archive,
			incumbentId: entriesBefore[0]!.id,
		});
		const evalFrom1 = evaluateOptInTensorRsiPopulation({
			enabled: true,
			archive,
			incumbentId: entriesBefore[1]!.id,
		});
		expect(evalFrom0.evaluation.status).toBe("ok");
		expect(evalFrom0.evaluation.verified).toBe(true);
		expect(evalFrom1.evaluation.status).toBe("ok");
		expect(evalFrom1.evaluation.verified).toBe(true);

		// Exactly one direction promotes a challenger (recommendedParams != null), and the other retains incumbent (recommendedParams === null)
		if (evalFrom0.evaluation.promotionEligible) {
			expect(evalFrom0.recommendedParams).toEqual(entriesBefore[1]!.params);
			expect(evalFrom1.evaluation.promotionEligible).toBe(false);
			expect(evalFrom1.recommendedParams).toBeNull();
		} else {
			expect(evalFrom0.recommendedParams).toBeNull();
			expect(evalFrom1.evaluation.promotionEligible).toBe(true);
			expect(evalFrom1.recommendedParams).toEqual(entriesBefore[0]!.params);
		}

		// Archive entries remain unmutated
		expect(archive.entries()).toEqual(entriesBefore);
	});

	it("verifies finite selection and nonregression contract via standalone Z3 script with explicit N=4, M=4 bounds over Reals", () => {
		const scriptPath = path.resolve(import.meta.dir, "../../scripts/verify-tensor-rsi-contract.py");
		const proc = spawnSync("python3", [scriptPath], {
			encoding: "utf8",
			timeout: 15_000,
		});
		expect(proc.status).toBe(0);
		const report = JSON.parse(proc.stdout.trim()) as {
			verified: boolean;
			modelScope: string;
			scopeBounds: {
				candidateCountN: number;
				scenarioCountM: number;
				trajectoryGenerationsG: number;
				incumbentIndex: number;
				arithmeticDomain: string;
			};
			scopeLimitations: {
				universalRealWorldCorrectnessClaimed: boolean;
				causalIvIdentificationClaimed: boolean;
				anytimeValidStatisticalGuaranteeClaimed: boolean;
				cloudLlmWeightMutationClaimed: boolean;
			};
			theorems: Record<string, { verified: boolean; negatedConclusionUnsat: boolean }>;
		};
		expect(report.verified).toBe(true);
		expect(report.modelScope).toBe("finite_selection_and_nonregression_contract_only");
		expect(report.scopeBounds.candidateCountN).toBe(4);
		expect(report.scopeBounds.scenarioCountM).toBe(4);
		expect(report.scopeBounds.trajectoryGenerationsG).toBe(3);
		expect(report.scopeBounds.incumbentIndex).toBe(0);
		expect(report.scopeBounds.arithmeticDomain).toContain("Reals");
		expect(report.scopeLimitations.universalRealWorldCorrectnessClaimed).toBe(false);
		expect(report.scopeLimitations.causalIvIdentificationClaimed).toBe(false);
		expect(report.scopeLimitations.anytimeValidStatisticalGuaranteeClaimed).toBe(false);
		expect(report.scopeLimitations.cloudLlmWeightMutationClaimed).toBe(false);
		for (const thm of Object.values(report.theorems)) {
			expect(thm.verified).toBe(true);
			expect(thm.negatedConclusionUnsat).toBe(true);
		}
	});
});
