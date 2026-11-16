# Tensor RSI Candidate Population Evaluation (`tensor-rsi-population.ts`)

> **Notice: API-only module with no production caller yet.**
> The functions in this module (`evolveTensorRsiPopulation`, `evolveTensorRsiPopulationAsync`,
> `evaluateOptInTensorRsiPopulation`, `buildTensorRsiInputsFromArchive`) are exported and re-exported
> from `packages/coding-agent/src/task/recursive-self-improvement.ts` as an opt-in evaluation surface.
> There is currently no automated production caller wired into the main agent loop.

---

## 1. Architectural Boundary: Routing & Policy Weights $\neq$ Cloud LLM Weights

`evolveTensorRsiPopulation` and `evolveTensorRsiPopulationAsync` evaluate finite populations of task-orchestration policy candidates (`candidateVectors` $P \in \mathbb{R}^{N \times K}$) across evaluation scenarios or routing arms (`scenarioMatrix` $S \in \mathbb{R}^{K \times M}$) weighted by a scenario simplex distribution (`modelWeights` $w \in \Delta^{M-1}$).

- **Orchestration & Routing Scope**:
  - Each row of `candidateVectors` represents a $K$-dimensional policy/routing vector (for example, measured archive outcome metrics such as Lyapunov potential $\Phi$, verification rate $p_{\text{verified}}$, cost efficiency $1 / (1 + \text{expectedCost})$, and latency speedup).
  - `modelWeights`, `evaluationWeights`, and `updatedModelWeights` are length-$M$ probability distributions on the scenario simplex $\Delta^{M-1}$ ($\forall m,\, w_m \ge 0$ and $\sum_{m=1}^M w_m = 1$).
- **Not Cloud LLM Neural Weights**:
  - These vectors and simplex weights are **not** neural network parameters of cloud or local language models.
  - Running `evolveTensorRsiPopulation` or `evaluateOptInTensorRsiPopulation` never performs gradient updates on LLM transformer weights and never mutates shared session configuration or promoted archive state automatically.

---

## 2. Explicit Input Contract vs. Synthetic Benchmark Fixture (API-Only)

### Explicit-Input Evaluation (`workloadMode: "explicit_inputs"`, default — API-Only, No Production Caller Yet)
Real evaluation requires all of the following explicit inputs:
1. `candidateVectors` (or `candidateMatrix`): finite $N \times K$ numeric matrix ($2 \le N \le 20,000$, $1 \le K \le 1,024$; $N=1$ returns `status: "insufficient_evidence"`, `verified: false` because nonregression with a single candidate is vacuous).
2. `scenarioMatrix` (or `evaluationMatrix`): finite $K \times M$ numeric matrix ($1 \le M \le 4,096$).
3. `candidateIds`: array of $N$ unique, non-empty candidate identifier strings.
4. `scenarioIds`: array of $M$ unique, non-empty scenario identifier strings.
5. `sourceMetadata`: provenance descriptor with a non-empty `sourceId` and `datasetKind !== "synthetic_benchmark_fixture"`.
6. Explicit incumbent declaration for archive evaluation (`incumbentId` or `baselineCandidateIndex` in `buildTensorRsiInputsFromArchive` and `evaluateOptInTensorRsiPopulation`, with no silent default to archive index `0`; `recommendedParams` is returned only when `evaluation.verified && evaluation.promotionEligible`).

If any required input is missing or malformed, `evolveTensorRsiPopulation` returns immediately with:
- `status: "insufficient_evidence"` (for omitted inputs or $N=1$) or `status: "invalid_input"` (for malformed shapes, `NaN`/`Infinity` entries, or intermediate floating-point overflow)
- `verified: false`
- `promotionEligible: false`
- `nonregressionVerified: false`
- `backend: "none"`

It never fabricates random Gaussian matrices to certify synthetic utility gains as real policy improvements, and `buildTensorRsiInputsFromArchive` uses the 4 recorded archive outcome metrics (`lyapunovPotential`, `pVerified`, `1 / (1 + expectedCost)`, `latencySpeedup`) with the $4 \times 4$ identity projection $I_4$ (or a caller-supplied `scenarioMatrix`) rather than inventing arbitrary scenario weighting constants.

### Synthetic Throughput Fixture (`workloadMode: "benchmark_synthetic"`)
The seeded synthetic workload (supporting $N = 10,000$ rows, $K = 64$, $M = 256$) is restricted strictly to explicit benchmarking via `workloadMode: "benchmark_synthetic"` or `runTensorRsiSyntheticBenchmarkFixture(...)`. Synthetic runs always return:
- `status: "benchmark_only"`
- `isSyntheticBenchmark: true`
- `verified: false`
- `promotionEligible: false`

---

## 3. TF32 Screening, TS Cross-Verification, and Exact Compensated float64 Reference Precision

1. **Independent TS Cross-Verification & Subprocess Verification (B1)**:
   - TypeScript independently recomputes the reference `float64` baseline and winning candidate scores using error-free Veltkamp/Dekker `TwoProduct` (`134217729 = 2^{27} + 1`) + Shewchuk `fsum` (plus all $N$ candidate scores when $N \cdot K \cdot M \le 2 \times 10^6$, and the reported argmax and screening winner for larger $N$) directly from the input buffers, and runs `selectReferenceCandidateWithTolerance` in TypeScript.
   - If a Python subprocess returns stdout that disagrees with the TypeScript `float64` reference computation or selection (e.g. a fake `pythonExecutable` claiming a tie winner on `[[1],[1]]`), the result returns `status: "error"`, `verified: false`, `promotionEligible: false`.

2. **Error-Free `TwoProduct` + Shewchuk `fsum` / `math.fsum` Reference Dot Products & Overflow Rejection (B2, B3, B4)**:
   - Reference dot products use Veltkamp/Dekker error-free product transformation (`TwoProduct` with splitter $2^{27} + 1 = 134{,}217{,}729$, decomposing each non-overflowing `float64` product $a \cdot b = p + e$ into its rounded product $p$ and exact rounding error tail $e$) followed by Shewchuk's adaptive floating-point summation (`fsum` in TypeScript and `math.fsum` in Python). Each per-scenario dot product and the final weighted sum are rounded once to IEEE-754 `float64`, eliminating intermediate summation cancellation ($P = [[3.5, 0, 0], [10^{16}, 3, -10^{16}]]$, $S = [[1], [1], [1]] \to [3.5, 3.0]$) and product-rounding cancellation ($P = [[0, -0.5], [10^8 + 1, -10^{16}]]$, $S = [[10^8 - 1], [1]] \to [-0.5, -1.0]$); tolerance $\tau$ (`referenceTolerance`) is an absolute threshold (not scale-aware for extreme $\sim 10^{16}$ baseline magnitudes where 1 ULP exceeds $\tau$).
   - Non-finite intermediate products or sums (such as $[10^{308}, -10^{308}]$ against $S = [[10], [10]]$ yielding `NaN`, or $[10^{308}]$ yielding `Infinity`) are rejected in both Python and TypeScript with `status: "invalid_input"`, `verified: false`, `promotionEligible: false`, and an explicit diagnostic reason.
   - The full length-$N$ `referenceCandidateScores` array is always returned for all $N \le 20,000$ (including $N > 2,048$) and never drops non-finite elements.
3. **CUDA / cuBLAS TF32 Screening (`cublas_sgemm_tf32_mode`) & Honest Timing**:
   - Per the primary [NVIDIA cuBLAS documentation](https://docs.nvidia.com/cuda/cublas), `CUBLAS_TF32_TENSOR_OP_MATH` (`3`) rounds IEEE-754 `float32` inputs to 19-bit TensorFloat-32 (`TF32`: 1 sign bit, 8 exponent bits, 10 mantissa bits).
   - Portable library discovery checks `OMP_CUDA_LIB_DIR`, `CUDA_HOME`, `CUDA_PATH`, `/opt/cuda/lib64`, `/usr/local/cuda/lib64`, system multiarch paths, and `ctypes.util.find_library`.
   - Every CUDA runtime and cuBLAS call (`cudaGetDeviceCount`, `cudaSetDevice`, `cublasCreate_v2`, `cublasSetMathMode`, `cudaMalloc`, `cudaMemcpy`, `cublasSgemm_v2`, `cudaDeviceSynchronize`, `cudaFree`, `cublasDestroy_v2`) checks its return code. When CUDA is absent or any call fails, the exact failure or fallback reason is surfaced in `cudaFallbackReason` and `reasons`.
   - Setting `cublasSetMathMode(handle, CUBLAS_TF32_TENSOR_OP_MATH)` requests TF32 math mode on the handle (`cublasMathModeSet: true`), but handle configuration alone does not prove hardware Tensor Core instruction dispatch.
   - On the CPU/TypeScript fallback paths (`numpy_float64_cpu`, `ts_float64_fallback`), `kernelTimeMs` and `throughputGflops` measure CPU `float64` matrix evaluation only and are explicitly documented as CPU execution, never a hardware Tensor Core kernel.

4. **Decisive Reference Ranking, Simplex Normalization, and Runtime Contract (B5)**:
   - Approximate `TF32` screening scores (`screeningBestCandidateIndex`, `screeningBestCandidateScore`) **never** authorize promotion.
   - All candidate scores are recomputed in IEEE-754 `float64` reference precision (`referencePrecision: "float64"`) against a **fixed evaluation objective** $w^{\text{eval}} \in \Delta^{M-1}$.
   - With incumbent index $b$ (`baselineCandidateIndex`) and tolerance $\tau \ge 0$ (`referenceTolerance`):
     - Eligible improving set: $E = \{ i \in \{0, \dots, N-1\} \mid s^{\text{ref}}_i > s^{\text{ref}}_b + \tau \}$.
     - If $E = \emptyset$, the incumbent $b$ is retained (`bestCandidateIndex = b`, `utilityGain = 0`, `promotionEligible = false`). Ties and near-ties within $\tau$ never displace the incumbent.
     - If $E \neq \emptyset$, let $s^* = \max_{j \in E} s^{\text{ref}}_j$; the selector picks the lowest index in the $\tau$-optimal tie set $i^* = \min \{ i \in E \mid s^{\text{ref}}_i \ge s^* - \tau \}$.
   - Full length-$M$ `updatedModelWeights` and `evaluationWeights` are normalized on the simplex so their `float64` sum equals `1.0` exactly without `toFixed` rounding drift.
   - Runtime results expose `nonregressionVerified` (no runtime Z3 solver is invoked; the standalone Z3 contract proof lives in `packages/coding-agent/scripts/verify-tensor-rsi-contract.py`).

---

## 4. Formal Verification Scope (`verify-tensor-rsi-contract.py`)

`packages/coding-agent/scripts/verify-tensor-rsi-contract.py` uses Z3 (`z3-solver`) to verify four properties of the finite selection and nonregression contract:
1. `theorem1_finite_nonregression_and_promotion_gate`: nonregression (`utilityAfter >= utilityBefore`), $\tau$-optimality across all $N$ candidates, and strict promotion gating (verified on both improving and regressing all-negative regimes).
2. `theorem2_tensor_core_screening_cannot_authorize_promotion`: when a `TF32` rounding error $\varepsilon_{\text{TF32}} > \tau$ inflates a candidate's screening score above `s_tc[b] + tau` while `s_ref[i] <= s_ref[b] + tau`, promotion is refused, `referenceOverrodeScreening` holds, and the incumbent is retained.
3. `theorem3_deterministic_tie_and_near_tie_resolution`: near-ties within $\tau$ among improving candidates deterministically select the lowest candidate index.
4. `theorem4_simplex_weights_and_monotone_trajectory`: Multiplicative-Weights normalization preserves $\Delta^{M-1}$ ($\forall m,\, w_m > 0$ and $\sum_m w_m = 1$) and the fixed-objective running best trajectory is monotonically non-decreasing.

### Formal Model Bounds & Domain:
- The SMT model operates over the **Reals** ($N = 4$, $M = 4$, $G = 3$, incumbent index $b = 0$) as a standalone formal model of the selection and nonregression rules; it does not provide an automatic runtime code-conformance proof over IEEE-754 floating-point execution.
- Bounded model parameters: $N = 4$ candidate rows, $M = 4$ evaluation scenarios, $G = 3$ generations, incumbent index $b = 0$.
- Each theorem checks both **premise satisfiability (`sat`)** to rule out vacuous truth and **negated conclusion unsatisfiability (`unsat`)**.
- The script explicitly labels `modelScope: "finite_selection_and_nonregression_contract_only"` — it does not claim universal real-world policy optimality, causal IV identification, or anytime-valid statistical error control.
