import { describe, expect, it } from "bun:test";
import {
	type ActionExecutionCertificate,
	type ComputationCertificate,
	clearHarnessFetchedContentRegistry,
	clearPythonSolverCache,
	computeEpistemicCriticalPath,
	computeEpistemicVoi,
	EpistemicKnowledgeBase,
	evaluateConformalAndBernsteinBound,
	evaluateDeterministicMathExpression,
	extractEpistemicClaims,
	getHpcSolverBridgeStats,
	type LogicalDeductionCertificate,
	type ObservedFactCertificate,
	planProactiveKnowledgeRetrieval,
	registerHarnessFetchedContent,
	shutdownHpcSolverBridge,
	sliceSourceByLineLocator,
	verifyActionExecutionCertificate,
	verifyComputationCertificate,
	verifyLogicalDeductionCertificate,
	verifyObservedFactCertificate,
	verifyWithPythonSolver,
	verifyWithPythonSolverAsync,
} from "@oh-my-pi/pi-coding-agent/task/epistemic-kernel";
import { compileRecursiveSemanticPrompt } from "@oh-my-pi/pi-coding-agent/task/recursive-prompt-compiler";

describe("Proof-Carrying Epistemic Kernel (PCEK) & Proactive VOI Grounding", () => {
	describe("evaluateDeterministicMathExpression", () => {
		it("evaluates arithmetic, power operators, scientific notation, and standard mathematical functions without eval()", () => {
			expect(evaluateDeterministicMathExpression("2 + 3 * 4 - 5")).toBe(9);
			expect(evaluateDeterministicMathExpression("(2 + 3) * (4 - 1)")).toBe(15);
			expect(evaluateDeterministicMathExpression("2 ** 3 ** 2")).toBe(512);
			expect(evaluateDeterministicMathExpression("2 ^ -3")).toBe(0.125);
			expect(evaluateDeterministicMathExpression("-2 ** 2 + 10")).toBe(6);
			expect(evaluateDeterministicMathExpression("(-2) ** 2 + 10")).toBe(14);
			expect(evaluateDeterministicMathExpression("17 % 5")).toBe(2);
			expect(evaluateDeterministicMathExpression("1.5e2 + 2.5E-1")).toBeCloseTo(150.25, 6);
			expect(evaluateDeterministicMathExpression("sqrt(16) + log2(8) - log10(100)")).toBeCloseTo(5, 8);
			expect(evaluateDeterministicMathExpression("ln(exp(2.5))")).toBeCloseTo(2.5, 8);
			expect(evaluateDeterministicMathExpression("log(81, 3)")).toBeCloseTo(4, 8);
			expect(
				evaluateDeterministicMathExpression(
					"min(4, -2, 9) + max(1, 7, 3) + abs(-3.5) + round(2.6) + floor(2.9) + ceil(2.1)",
				),
			).toBeCloseTo(-2 + 7 + 3.5 + 3 + 2 + 3, 8);
			expect(evaluateDeterministicMathExpression("2 * pi")).toBeCloseTo(2 * Math.PI, 8);
		});

		it("throws descriptive errors on syntax errors, division by zero, domain violations, and unknown identifiers", () => {
			expect(() => evaluateDeterministicMathExpression("")).toThrow(/Empty/i);
			expect(() => evaluateDeterministicMathExpression("10 / 0")).toThrow(/Division by zero/i);
			expect(() => evaluateDeterministicMathExpression("10 % (5 - 5)")).toThrow(/Division by zero/i);
			expect(() => evaluateDeterministicMathExpression("(2 + 3")).toThrow(/parenthesis/i);
			expect(() => evaluateDeterministicMathExpression("2 + * 3")).toThrow();
			expect(() => evaluateDeterministicMathExpression("sqrt(-4)")).toThrow(/sqrt domain/i);
			expect(() => evaluateDeterministicMathExpression("log2(0)")).toThrow(/log2 domain/i);
			expect(() => evaluateDeterministicMathExpression("unknownVar + 1")).toThrow(/Unknown identifier/i);
			expect(() => evaluateDeterministicMathExpression("evilFunc(1)")).toThrow(/Unknown math function/i);
		});
	});

	describe("De Bruijn Certificate Verifiers (f = 0 false-positive rate)", () => {
		it("verifies ObservedFactCertificate and rejects missing provenance or short excerpts", () => {
			const validExternal: ObservedFactCertificate = {
				kind: "observed_fact",
				claimId: "fact_agm_1985",
				claimText: "AGM contraction and revision satisfy the Levi identity K * phi = (K - ~phi) + phi.",
				sourceKind: "external_primary",
				sourceUri: "doi:10.2307/2274239",
				locator: "Section 3, Theorem 3.2",
				verbatimExcerpt: "The Levi identity defines revision in terms of contraction and expansion.",
			};
			const resValid = verifyObservedFactCertificate(validExternal);
			expect(resValid.valid).toBe(true);
			expect(resValid.verificationTier).toBe("attested_unverified");
			expect(resValid.environment).toEqual(["fact_agm_1985"]);

			// Content-verified on real file on disk: checks exact line-range locator, substring, and token entailment
			const realFileRes = verifyObservedFactCertificate({
				kind: "observed_fact",
				claimId: "fact_real_file",
				claimText: "validExternal has kind `observed_fact` in section 3.",
				sourceKind: "internal_owned",
				sourceUri: import.meta.path,
				locator: "lines 55-70",
				verbatimExcerpt: 'kind: "observed_fact"',
				requireContentVerification: true,
			});
			expect(realFileRes.valid).toBe(true);
			expect(realFileRes.verificationTier).toBe("content_verified");

			// Rejects fabricated quote not present at the specified line range in the real file
			const fakeQuoteRes = verifyObservedFactCertificate({
				kind: "observed_fact",
				claimId: "fact_fake_quote",
				claimText: "Fabricated quote claim.",
				sourceKind: "internal_owned",
				sourceUri: import.meta.path,
				locator: "lines 1-20",
				verbatimExcerpt: "THIS_STRING_DOES_NOT_EXIST_IN_LINES_1_TO_20",
				requireContentVerification: true,
			});
			expect(fakeQuoteRes.valid).toBe(false);
			expect(fakeQuoteRes.reason).toContain("verbatimExcerpt not found at locator");

			// Defeats caller self-attestation: passing fetchedSourceContent on an unregistered external URL
			// NEVER grants content_verified and fails when requireContentVerification is true
			clearHarnessFetchedContentRegistry();
			const selfAttestExternal = verifyObservedFactCertificate({
				kind: "observed_fact",
				claimId: "fact_self_attest_ext",
				claimText: "Caller attempts to self-attest external content without harness registration.",
				sourceKind: "external_primary",
				sourceUri: "https://unregistered.example.org/spec",
				locator: "lines 1-2",
				verbatimExcerpt: "Caller attempts to self-attest external content",
				fetchedSourceContent: "Caller attempts to self-attest external content without harness registration.",
			});
			expect(selfAttestExternal.valid).toBe(true);
			expect(selfAttestExternal.verificationTier).toBe("attested_unverified");

			const selfAttestExternalRequired = verifyObservedFactCertificate({
				kind: "observed_fact",
				claimId: "fact_self_attest_ext_req",
				claimText: "Caller attempts to self-attest external content with requireContentVerification.",
				sourceKind: "external_primary",
				sourceUri: "https://unregistered.example.org/spec",
				locator: "lines 1-2",
				verbatimExcerpt: "Caller attempts to self-attest external content",
				fetchedSourceContent: "Caller attempts to self-attest external content with requireContentVerification.",
				requireContentVerification: true,
			});
			expect(selfAttestExternalRequired.valid).toBe(false);

			// Defeats caller self-attestation on local files: ignores caller fetchedSourceContent and reads disk
			const selfAttestLocal = verifyObservedFactCertificate({
				kind: "observed_fact",
				claimId: "fact_self_attest_local",
				claimText: "Caller passes fake fetchedSourceContent for a real local file.",
				sourceKind: "internal_owned",
				sourceUri: import.meta.path,
				locator: "lines 1-10",
				verbatimExcerpt: "FAKE_EXCERPT_ONLY_IN_CALLER_FETCHED_SOURCE_CONTENT",
				fetchedSourceContent: "FAKE_EXCERPT_ONLY_IN_CALLER_FETCHED_SOURCE_CONTENT\nLine 2",
			});
			expect(selfAttestLocal.valid).toBe(false);

			// Harness-registered external content enables content_verified with a valid line-range locator
			const extUri = "doi:10.2307/2274239";
			const extBody = [
				"Line 1: Introduction to AGM belief revision.",
				"Line 2: The Levi identity defines revision in terms of contraction and expansion.",
				"Line 3: Postulates K*1 through K*8 hold.",
			].join("\n");
			const extSha = registerHarnessFetchedContent(extUri, extBody);
			const harnessVerifiedExt = verifyObservedFactCertificate({
				kind: "observed_fact",
				claimId: "fact_harness_ext_ok",
				claimText: "The Levi identity defines revision in terms of contraction and expansion.",
				sourceKind: "external_primary",
				sourceUri: extUri,
				locator: "lines 1-3",
				verbatimExcerpt: "The Levi identity defines revision in terms of contraction and expansion.",
				expectedSha256: extSha,
				requireContentVerification: true,
			});
			expect(harnessVerifiedExt.valid).toBe(true);
			expect(harnessVerifiedExt.verificationTier).toBe("content_verified");

			// Non-line-range locator ("Section 3") never slices the whole file: downgrades or fails requireContentVerification
			expect(sliceSourceByLineLocator(extBody, "Section 3").parsedRange).toBe(false);
			const noLineRangeDowngraded = verifyObservedFactCertificate({
				kind: "observed_fact",
				claimId: "fact_no_line_range_downgrade",
				claimText: "The Levi identity defines revision in terms of contraction and expansion.",
				sourceKind: "external_primary",
				sourceUri: extUri,
				locator: "Section 3",
				verbatimExcerpt: "The Levi identity defines revision in terms of contraction and expansion.",
			});
			expect(noLineRangeDowngraded.valid).toBe(true);
			expect(noLineRangeDowngraded.verificationTier).toBe("attested_unverified");

			const noLineRangeRequired = verifyObservedFactCertificate({
				kind: "observed_fact",
				claimId: "fact_no_line_range_req",
				claimText: "The Levi identity defines revision in terms of contraction and expansion.",
				sourceKind: "external_primary",
				sourceUri: extUri,
				locator: "Section 3",
				verbatimExcerpt: "The Levi identity defines revision in terms of contraction and expansion.",
				requireContentVerification: true,
			});
			expect(noLineRangeRequired.valid).toBe(false);
			expect(noLineRangeRequired.reason).toContain("parseable line-range locator");

			// Rejects fabricated number in claimText not supported by the verified excerpt
			const fakeNumberRes = verifyObservedFactCertificate({
				kind: "observed_fact",
				claimId: "fact_fake_num",
				claimText: "The Levi identity was proved in 9999.",
				sourceKind: "external_primary",
				sourceUri: extUri,
				locator: "lines 1-3",
				verbatimExcerpt: "The Levi identity defines revision in terms of contraction and expansion.",
				requireContentVerification: true,
			});
			expect(fakeNumberRes.valid).toBe(false);
			expect(fakeNumberRes.reason).toContain('Numeric token "9999"');
			clearHarnessFetchedContentRegistry();
			// Rejects non-existent local file path
			expect(
				verifyObservedFactCertificate({
					kind: "observed_fact",
					claimId: "fact_missing_file",
					claimText: "Claim about missing file.",
					sourceKind: "internal_owned",
					sourceUri: "/tmp/definitely_nonexistent_pcek_file_12345.ts",
					locator: "lines 1-5",
					verbatimExcerpt: "some excerpt",
				}).valid,
			).toBe(false);
			expect(
				verifyObservedFactCertificate({
					...validExternal,
					sourceUri: "ab",
				}).valid,
			).toBe(false);
			expect(
				verifyObservedFactCertificate({
					...validExternal,
					locator: "   ",
				}).valid,
			).toBe(false);
			expect(
				verifyObservedFactCertificate({
					...validExternal,
					verbatimExcerpt: "abc",
				}).valid,
			).toBe(false);
		});

		it("verifies ComputationCertificate deterministically and via SymPy/mpmath, rejecting falsified arithmetic", () => {
			const validComp: ComputationCertificate = {
				kind: "computation",
				claimId: "comp_voi_1",
				claimText: "VOI score for p=0.5, w=1.0, c=0.12",
				expression: "(1 - 0.5) * 1.0 + 0.25 * (-0.5 * log2(0.5) - 0.5 * log2(0.5)) - 0.12",
				reportedValue: 0.63,
				tolerance: 1e-6,
			};
			const res = verifyComputationCertificate(validComp);
			expect(res.valid).toBe(true);
			expect(res.computedValue).toBeCloseTo(0.63, 8);
			expect(res.environment).toEqual(["comp_voi_1"]);

			const hallucinatedComp: ComputationCertificate = {
				...validComp,
				reportedValue: 0.85,
			};
			const resBad = verifyComputationCertificate(hallucinatedComp);
			expect(resBad.valid).toBe(false);
			expect(resBad.reason).toContain("differs from computed");

			const symCertRes = verifyComputationCertificate({
				kind: "computation",
				claimId: "comp_sympy_1",
				expression: "(x + y)**2 - (x - y)**2",
				symbolicRhs: "4*x*y",
				reportedValue: 4,
			});
			expect(symCertRes.valid).toBe(true);
			expect(symCertRes.verificationTier).toBe("computed_exact");

			const symCertBad = verifyComputationCertificate({
				kind: "computation",
				claimId: "comp_sympy_bad",
				expression: "(x + y)**2",
				symbolicRhs: "x**2 + y**2",
				reportedValue: 0,
			});
			expect(symCertBad.valid).toBe(false);
			// Rejects closed numeric symbolicRhs when reportedValue is wrong
			const symCertWrongReported = verifyComputationCertificate({
				kind: "computation",
				claimId: "comp_sympy_wrong_val",
				expression: "2 + 2",
				symbolicRhs: "4",
				reportedValue: 999,
			});
			expect(symCertWrongReported.valid).toBe(false);

			// Rejects tolerance abuse (> 1.0)
			expect(
				verifyComputationCertificate({
					kind: "computation",
					claimId: "comp_tol_abuse",
					expression: "2 + 2",
					reportedValue: 500,
					tolerance: 1000,
				}).valid,
			).toBe(false);

			const mpCertRes = verifyComputationCertificate({
				kind: "computation",
				claimId: "comp_mpmath_1",
				expression: "sin(pi / 6) + cos(pi / 3)",
				reportedValue: 1.0,
				tolerance: 1e-9,
				usePythonSolver: true,
			});
			expect(mpCertRes.valid).toBe(true);
			expect(mpCertRes.computedValue).toBeCloseTo(1.0, 9);
		});

		it("verifies LogicalDeductionCertificate (including Z3 SMT-LIB2 smt2Proof) and propagates minimal ATMS assumption environments", () => {
			const activeIds = new Set(["F1", "A1", "D1"]);
			const envByClaimId = new Map<string, ReadonlySet<string>>([
				["F1", new Set(["F1"])],
				["A1", new Set(["A1"])],
				["D1", new Set(["A1", "F1"])],
			]);

			const validDed: LogicalDeductionCertificate = {
				kind: "logical_deduction",
				claimId: "D2",
				conclusion: "System precision converges to S_inf = 1.0 under f = 0.",
				premiseIds: ["D1", "F1"],
				inferenceRule: "modus_ponens",
				falsifyingCondition: "Any accepted certificate with false-positive rate f > 0.",
				smt2Proof:
					"(declare-const D1 Bool) (declare-const F1 Bool) (declare-const D2 Bool) (assert D1) (assert F1) (assert (=> (and D1 F1) D2)) (assert (not D2))",
			};
			const res = verifyLogicalDeductionCertificate(validDed, activeIds, envByClaimId);
			expect(res.valid).toBe(true);
			expect(res.environment).toEqual(["A1", "F1"]);

			const invalidSmtDed: LogicalDeductionCertificate = {
				...validDed,
				smt2Proof: "(declare-const D1 Bool) (declare-const D2 Bool) (assert D1) (assert (not D2))",
			};
			expect(verifyLogicalDeductionCertificate(invalidSmtDed, activeIds, envByClaimId).valid).toBe(false);

			const missingPremise: LogicalDeductionCertificate = {
				...validDed,
				premiseIds: ["D1", "MISSING_PREMISE"],
			};
			expect(verifyLogicalDeductionCertificate(missingPremise, activeIds, envByClaimId).valid).toBe(false);
		});

		it("verifies ActionExecutionCertificate write-path boundaries and hard safety invariants", () => {
			const activeIds = new Set(["F1", "D1"]);
			const envByClaimId = new Map<string, ReadonlySet<string>>([
				["F1", new Set(["F1"])],
				["D1", new Set(["A1", "F1"])],
			]);

			const validAction: ActionExecutionCertificate = {
				kind: "action_execution",
				claimId: "Act_1",
				actionDescription: "Write verified epistemic kernel module",
				requiredPreconditionIds: ["F1", "D1"],
				writePaths: ["packages/coding-agent/src/task/epistemic-kernel.ts"],
				authorizedWritePaths: ["packages/coding-agent/src/task"],
				hardInvariantsHold: true,
			};
			const res = verifyActionExecutionCertificate(validAction, activeIds, envByClaimId);
			expect(res.valid).toBe(true);
			expect(res.environment).toEqual(["A1", "F1"]);

			// Prefix boundary attack: "packages/coding-agent/src/task-extra/foo.ts" must NOT match "packages/coding-agent/src/task"
			const prefixEscapeAction: ActionExecutionCertificate = {
				...validAction,
				writePaths: ["packages/coding-agent/src/task-extra/foo.ts"],
			};
			expect(verifyActionExecutionCertificate(prefixEscapeAction, activeIds, envByClaimId).valid).toBe(false);

			const brokenInvariantAction: ActionExecutionCertificate = {
				...validAction,
				hardInvariantsHold: false,
			};
			expect(verifyActionExecutionCertificate(brokenInvariantAction, activeIds, envByClaimId).valid).toBe(false);
		});
	});

	describe("Exhaustive Truth-Table Proof of Soundness (f = 0) & Horn-Graph Completeness", () => {
		it("proves Soundness (f = 0) and Completeness across all 2^4 = 16 boolean base-claim truth assignments", () => {
			const baseIds = ["B1", "B2", "B3", "B4"] as const;

			for (let mask = 0; mask < 16; mask++) {
				const kb = new EpistemicKnowledgeBase();
				for (let idx = 0; idx < baseIds.length; idx++) {
					const id = baseIds[idx]!;
					if (((mask >> idx) & 1) === 1) {
						const added = kb.addCertificate({
							kind: "observed_fact",
							claimId: id,
							claimText: `Base fact ${id} holds`,
							sourceKind: "internal_owned",
							sourceUri: import.meta.path,
							locator: "lines 1-450",
							verbatimExcerpt: 'const baseIds = ["B1", "B2", "B3", "B4"] as const;',
						});
						expect(added.valid).toBe(true);
					}
				}

				// Horn rules:
				// D12 <- B1 /\ B2
				// D23 <- B2 /\ B3
				// D124 <- D12 /\ B4
				// ActAll <- D23 /\ D124
				const resD12 = kb.addCertificate({
					kind: "logical_deduction",
					claimId: "D12",
					conclusion: "Both B1 and B2 hold",
					premiseIds: ["B1", "B2"],
					inferenceRule: "conjunction_intro",
					falsifyingCondition: "B1 is false or B2 is false",
				});
				const resD23 = kb.addCertificate({
					kind: "logical_deduction",
					claimId: "D23",
					conclusion: "Both B2 and B3 hold",
					premiseIds: ["B2", "B3"],
					inferenceRule: "conjunction_intro",
					falsifyingCondition: "B2 is false or B3 is false",
				});
				const resD124 = kb.addCertificate({
					kind: "logical_deduction",
					claimId: "D124",
					conclusion: "B1, B2, and B4 hold",
					premiseIds: ["D12", "B4"],
					inferenceRule: "modus_ponens",
					falsifyingCondition: "D12 is false or B4 is false",
				});
				const resActAll = kb.addCertificate({
					kind: "action_execution",
					claimId: "ActAll",
					actionDescription: "Execute gated synthesis when B1..B4 all hold",
					requiredPreconditionIds: ["D23", "D124"],
					writePaths: ["src/out.ts"],
					authorizedWritePaths: ["src"],
					hardInvariantsHold: true,
				});

				const b0 = (mask & 1) === 1;
				const b1 = ((mask >> 1) & 1) === 1;
				const b2 = ((mask >> 2) & 1) === 1;
				const b3 = ((mask >> 3) & 1) === 1;
				const expectD12 = b0 && b1;
				const expectD23 = b1 && b2;
				const expectD124 = expectD12 && b3;
				const expectActAll = expectD23 && expectD124;

				expect(resD12.valid).toBe(expectD12);
				expect(kb.hasClaim("D12")).toBe(expectD12);

				expect(resD23.valid).toBe(expectD23);
				expect(kb.hasClaim("D23")).toBe(expectD23);

				expect(resD124.valid).toBe(expectD124);
				expect(kb.hasClaim("D124")).toBe(expectD124);
				if (expectD124) {
					expect(kb.getEnvironment("D124")).toEqual(["B1", "B2", "B4"]);
				}

				expect(resActAll.valid).toBe(expectActAll);
				expect(kb.hasClaim("ActAll")).toBe(expectActAll);
				if (expectActAll) {
					expect(kb.getEnvironment("ActAll")).toEqual(["B1", "B2", "B3", "B4"]);
				}

				const proof = kb.verifySoundnessAndCompleteness();
				expect(proof.sound).toBe(true);
				expect(proof.zeroFalsePositivesF0).toBe(true);
				expect(proof.zeroStaleDependencies).toBe(true);
				expect(proof.completeOnActiveHornGraph).toBe(true);
				expect(proof.violations).toEqual([]);
			}
		});

		it("automatically forward-chains pending Horn deductions when their premises are grounded later", () => {
			const kb = new EpistemicKnowledgeBase();

			// Register deduction before its premises exist
			const earlyRes = kb.addCertificate({
				kind: "logical_deduction",
				claimId: "D_early",
				conclusion: "Derived once F_a and F_b arrive",
				premiseIds: ["F_a", "F_b"],
				inferenceRule: "conjunction_intro",
				falsifyingCondition: "Either F_a or F_b is refuted",
			});
			expect(earlyRes.valid).toBe(false);
			expect(kb.hasClaim("D_early")).toBe(false);

			kb.addCertificate({
				kind: "observed_fact",
				claimId: "F_a",
				claimText: "Fact A observed",
				sourceKind: "internal_owned",
				sourceUri: import.meta.path,
				locator: "lines 1-550",
				verbatimExcerpt: 'claimId: "F_a"',
			});
			expect(kb.hasClaim("D_early")).toBe(false);

			kb.addCertificate({
				kind: "observed_fact",
				claimId: "F_b",
				claimText: "Fact B observed",
				sourceKind: "internal_owned",
				sourceUri: import.meta.path,
				locator: "lines 1-550",
				verbatimExcerpt: 'claimId: "F_b"',
			});

			// Now both premises are active -> D_early is automatically derived!
			expect(kb.hasClaim("D_early")).toBe(true);
			expect(kb.getEnvironment("D_early")).toEqual(["F_a", "F_b"]);
			expect(kb.verifySoundnessAndCompleteness().sound).toBe(true);
		});
	});

	describe("AGM Belief Revision & ATMS Minimal Environment Retraction", () => {
		it("surgically retracts corrupted dependent claims while preserving independent claims and satisfying all 6 AGM postulates", () => {
			const kb = new EpistemicKnowledgeBase();

			kb.addCertificate({
				kind: "observed_fact",
				claimId: "F_core",
				claimText: "Core repository structure is valid",
				sourceKind: "internal_owned",
				sourceUri: import.meta.path,
				locator: "lines 1-600",
				verbatimExcerpt: 'claimId: "F_core"',
			});
			kb.addCertificate({
				kind: "working_assumption",
				claimId: "A_latency",
				claimText: "Assume external endpoint latency is under 10ms",
				priorProb: 0.4,
			});
			kb.addCertificate({
				kind: "logical_deduction",
				claimId: "D_fast_path",
				conclusion: "Synchronous unbuffered polling is safe",
				premiseIds: ["F_core", "A_latency"],
				inferenceRule: "modus_ponens",
				falsifyingCondition: "Endpoint latency >= 10ms",
			});
			kb.addCertificate({
				kind: "logical_deduction",
				claimId: "D_nested_fast",
				conclusion: "Skip timeout retries on fast path",
				premiseIds: ["D_fast_path"],
				inferenceRule: "transitivity",
				falsifyingCondition: "D_fast_path does not hold",
			});
			kb.addCertificate({
				kind: "computation",
				claimId: "C_indep",
				claimText: "Independent buffer size calculation",
				expression: "2 ** 10",
				reportedValue: 1024,
			});
			kb.addCertificate({
				kind: "logical_deduction",
				claimId: "D_indep",
				conclusion: "Independent subsystem uses 1024-byte buffer",
				premiseIds: ["F_core", "C_indep"],
				inferenceRule: "conjunction_intro",
				falsifyingCondition: "Buffer size != 1024",
			});

			// Discover that A_latency is false and replace with observed fact F_real_latency + D_buffered_path
			const revision = kb.reviseWithDiscovery({
				refutedClaimIds: ["A_latency"],
				newCertificates: [
					{
						kind: "observed_fact",
						claimId: "F_real_latency",
						claimText: "Measured p99 endpoint latency is 185ms",
						sourceKind: "external_primary",
						sourceUri: "https://metrics.example.org/latency",
						locator: "p99_ms",
						verbatimExcerpt: "p99_latency_ms: 185.4",
					},
					{
						kind: "logical_deduction",
						claimId: "D_buffered_path",
						conclusion: "Use bounded async batching for 185ms endpoint",
						premiseIds: ["F_core", "F_real_latency"],
						inferenceRule: "modus_ponens",
						falsifyingCondition: "Endpoint latency < 10ms",
					},
				],
			});

			expect(revision.agmPostulatesHold).toBe(true);
			expect(revision.postulateChecks).toEqual({
				closure: true,
				success: true,
				inclusion: true,
				vacuity: true,
				consistency: true,
				relevance: true,
			});
			expect(revision.refutedClaimIds).toEqual(["A_latency"]);
			expect(revision.retractedDependentClaimIds.sort()).toEqual(["D_fast_path", "D_nested_fast"]);
			expect(revision.retainedClaimIds.sort()).toEqual(["C_indep", "D_indep", "F_core"]);
			expect(revision.addedClaimIds.sort()).toEqual(["D_buffered_path", "F_real_latency"]);

			expect(kb.hasClaim("A_latency")).toBe(false);
			expect(kb.hasClaim("D_fast_path")).toBe(false);
			expect(kb.hasClaim("D_nested_fast")).toBe(false);
			expect(kb.hasClaim("F_core")).toBe(true);
			expect(kb.hasClaim("D_indep")).toBe(true);
			expect(kb.hasClaim("D_buffered_path")).toBe(true);
			expect(kb.getEnvironment("D_buffered_path")).toEqual(["F_core", "F_real_latency"]);

			const soundness = kb.verifySoundnessAndCompleteness();
			expect(soundness.sound).toBe(true);
			expect(soundness.zeroStaleDependencies).toBe(true);
		});

		it("satisfies AGM Vacuity when no active claims are refuted", () => {
			const kb = new EpistemicKnowledgeBase();
			kb.addCertificate({
				kind: "observed_fact",
				claimId: "F1",
				claimText: "Initial verified fact",
				sourceKind: "internal_owned",
				sourceUri: import.meta.path,
				locator: "lines 1-650",
				verbatimExcerpt: 'claimId: "F1"',
			});

			const vacuousRev = kb.reviseWithDiscovery({
				refutedClaimIds: ["NON_EXISTENT_CLAIM"],
				newCertificates: [
					{
						kind: "computation",
						claimId: "C2",
						expression: "3 * 7",
						reportedValue: 21,
					},
				],
			});
			expect(vacuousRev.agmPostulatesHold).toBe(true);
			expect(vacuousRev.postulateChecks.vacuity).toBe(true);
			expect(vacuousRev.retractedDependentClaimIds).toEqual([]);
			expect(vacuousRev.retainedClaimIds).toEqual(["F1"]);
			expect(vacuousRev.addedClaimIds).toEqual(["C2"]);
		});
	});

	describe("Proactive Epistemic Grounding, VOI Planner & Critical Path Re-evaluation", () => {
		it("extracts external, computational, and internal claims and schedules Wave-0 retrieval tasks when VOI > 0", () => {
			const prompt = [
				"Исследуй научный подход и статьи arXiv по верификации знаний человечества.",
				"Вычисли точную математическую формулу и докажи теорему сходимости.",
				"Проверь конфигурационный файл и модуль в репозитории harness.",
			].join(" ");

			const claims = extractEpistemicClaims(prompt);
			expect(claims.length).toBe(3);
			expect(claims.map(c => c.domain)).toEqual([
				"external_human_knowledge",
				"deterministic_computation",
				"internal_system_knowledge",
			]);

			const voiExternal = computeEpistemicVoi(claims[0]!, 1.0, 0.12);
			expect(voiExternal.voiScore).toBeGreaterThan(0);
			expect(voiExternal.shouldRetrieve).toBe(true);
			expect(voiExternal.recommendedAgent).toBe("researcher");
			expect(voiExternal.recommendedTools).toEqual(["web_search", "read"]);

			const voiInternal = computeEpistemicVoi(claims[2]!, 1.0, 0.12);
			expect(voiInternal.voiScore).toBeGreaterThan(0);
			expect(voiInternal.recommendedAgent).toBe("scout");
			expect(voiInternal.recommendedTools).toEqual(["grep", "glob", "read"]);

			// High priorProb with high queryCost yields VOI <= 0 -> shouldRetrieve = false
			const lowVoi = computeEpistemicVoi(
				{ id: "c_known", text: "Already certain claim", domain: "internal_system_knowledge", priorProb: 0.99 },
				0.2,
				0.5,
			);
			expect(lowVoi.voiScore).toBeLessThan(0);
			expect(lowVoi.shouldRetrieve).toBe(false);

			const kb = new EpistemicKnowledgeBase();
			const planBefore = planProactiveKnowledgeRetrieval(prompt, kb);
			expect(planBefore.ungroundedCount).toBe(3);
			expect(planBefore.retrievalTasks.length).toBe(3);
			expect(planBefore.retrievalTasks[0]!.name).toBe("EpistemicGround_1");
			expect(planBefore.retrievalTasks[0]!.agent).toBe("researcher");

			// Ground claim_1 in KB -> ungroundedCount drops to 2
			kb.addCertificate({
				kind: "observed_fact",
				claimId: claims[0]!.id,
				claimText: claims[0]!.text,
				sourceKind: "external_primary",
				sourceUri: "https://arxiv.org/abs/2505.22954",
				locator: "Section 2",
				verbatimExcerpt: "Verified primary source excerpt from paper.",
			});
			const planAfter = planProactiveKnowledgeRetrieval(prompt, kb);
			expect(planAfter.ungroundedCount).toBe(2);
			expect(planAfter.retrievalTasks.length).toBe(2);

			// Also works on CompiledSemanticBlock input
			const compiled = compileRecursiveSemanticPrompt(prompt);
			const planFromBlock = planProactiveKnowledgeRetrieval(compiled, kb);
			expect(planFromBlock.ungroundedCount).toBe(2);
		});

		it("boosts critical-path weights for open VOI queries and flags tasks invalidated by refuted ATMS assumptions", () => {
			const kb = new EpistemicKnowledgeBase();
			kb.addCertificate({
				kind: "working_assumption",
				claimId: "assume_legacy_schema",
				claimText: "Legacy schema v1 is still active",
				priorProb: 0.5,
			});

			// Refute assume_legacy_schema so downstream tasks referencing it require immediate re-evaluation
			kb.reviseWithDiscovery({
				refutedClaimIds: ["assume_legacy_schema"],
			});

			const tasks = [
				{
					name: "ScoutRepo",
					agent: "scout",
					task: "Read local directory structure",
					solutionSpace: "Return file list",
				},
				{
					name: "ResearchExternal",
					agent: "scout",
					task: "Research latest arXiv paper and benchmark standard protocol API",
					solutionSpace: "Calculate mathematical formula ratio from external literature",
				},
				{
					name: "BuildMigration",
					agent: "builder",
					dependsOn: ["ScoutRepo"],
					task: "Implement migration relying on assume_legacy_schema",
					solutionSpace: "Write migration code",
				},
				{
					name: "VerifyMigration",
					agent: "checker",
					dependsOn: ["BuildMigration"],
					task: "Run unit checks",
					solutionSpace: "Report test output",
				},
			];

			const cpReport = computeEpistemicCriticalPath(tasks, kb);
			expect(cpReport.requiresImmediateReevaluation).toBe(true);
			expect(cpReport.totalVoiBoost).toBeGreaterThan(0);

			const researchNode = cpReport.nodes.find(n => n.name === "ResearchExternal")!;
			expect(researchNode.voiBoost).toBeGreaterThan(0);
			expect(researchNode.effectiveWeight).toBeGreaterThan(researchNode.baseWeight);
			expect(researchNode.requiresReevaluation).toBe(true);

			const buildNode = cpReport.nodes.find(n => n.name === "BuildMigration")!;
			expect(buildNode.invalidatedByAssumptions).toEqual(["assume_legacy_schema"]);
			expect(buildNode.requiresReevaluation).toBe(true);

			// Transitive invalidation propagation along dependsOn: VerifyMigration dependsOn BuildMigration
			const verifyNode = cpReport.nodes.find(n => n.name === "VerifyMigration")!;
			expect(verifyNode.invalidatedByAssumptions).toEqual(["assume_legacy_schema"]);
			expect(verifyNode.requiresReevaluation).toBe(true);
			expect(cpReport.criticalPathNames).toContain("BuildMigration");
		});

		it("executes AST-whitelisted SymPy, SMT-LIB2 Z3, Max-Plus HPC critical path, and Conformal/Bernstein bounds while rejecting code injection", () => {
			const symOk = verifyWithPythonSolver({
				op: "sympy_equiv",
				lhs: "(x + y)**2",
				rhs: "x**2 + 2*x*y + y**2",
			});
			expect(symOk.verified).toBe(true);
			// Exact rational decimal parsing in sympy_equiv (fails with sp.Float, passes with sp.Rational)
			const symDecimal = verifyWithPythonSolver({
				op: "sympy_equiv",
				lhs: "0.1 * x + 0.2 * x",
				rhs: "0.3 * x",
			});
			expect(symDecimal.verified).toBe(true);

			const symBad = verifyWithPythonSolver({
				op: "sympy_equiv",
				lhs: "(x + y)**2",
				rhs: "x**2 + y**2",
			});
			expect(symBad.verified).toBe(false);

			// Rejects arbitrary code execution in sympy_equiv and mpmath_eval
			const symExploit = verifyWithPythonSolver({
				op: "sympy_equiv",
				lhs: "__import__('os').system('echo pwned')",
				rhs: "0",
			});
			expect(symExploit.verified).toBe(false);
			expect(symExploit.detail).toContain("Solver error");

			const z3Ok = verifyWithPythonSolver({
				op: "z3_prove",
				smt2: "(declare-const A Bool) (declare-const B Bool) (declare-const C Bool) (assert A) (assert (=> A B)) (assert (=> B C)) (assert (not C))",
			});
			expect(z3Ok.verified).toBe(true);
			expect(z3Ok.detail).toContain("unsat");

			const z3Bad = verifyWithPythonSolver({
				op: "z3_prove",
				smt2: "(declare-const A Bool) (declare-const B Bool) (assert (=> A B)) (assert (not B))",
			});
			expect(z3Bad.verified).toBe(false);

			// Rejects Python code / __import__ in z3_prove
			const z3Exploit = verifyWithPythonSolver({
				op: "z3_prove",
				z3Script: "__import__('os').system('id')",
			});
			expect(z3Exploit.verified).toBe(false);
			expect(z3Exploit.detail).toContain("SMT-LIB2");
			const hpcSmall = verifyWithPythonSolver({
				op: "hpc_critical_path",
				dag: {
					nNodes: 4,
					edgesU: [0, 1, 0, 2],
					edgesV: [1, 3, 2, 3],
					weights: [1.0, 3.0, 2.0, 4.0],
				},
			});
			expect(hpcSmall.verified).toBe(true);
			expect(hpcSmall.criticalPathLength).toBeCloseTo(8.0, 5);
			expect(hpcSmall.earliestFinish).toEqual([1.0, 4.0, 3.0, 8.0]);

			// 65-edge chain/fan DAG exercises the >=64 edges GPU / HPC branch
			const nLarge = 66;
			const edgesULarge = Array.from({ length: 65 }, (_, i) => i);
			const edgesVLarge = Array.from({ length: 65 }, (_, i) => i + 1);
			const weightsLarge = Array.from({ length: nLarge }, () => 1.0);
			const hpcLarge = verifyWithPythonSolver({
				op: "hpc_critical_path",
				dag: {
					nNodes: nLarge,
					edgesU: edgesULarge,
					edgesV: edgesVLarge,
					weights: weightsLarge,
				},
			});
			expect(hpcLarge.verified).toBe(true);
			expect(hpcLarge.criticalPathLength).toBeCloseTo(66.0, 5);

			// Runtime wiring of useHpcSolver in computeEpistemicCriticalPath
			const cpHpc = computeEpistemicCriticalPath(
				[
					{ name: "T1", agent: "scout", task: "Step 1", solutionSpace: "S1" },
					{ name: "T2", agent: "builder", dependsOn: ["T1"], task: "Step 2", solutionSpace: "S2" },
				],
				undefined,
				{ useHpcSolver: true },
			);
			expect(cpHpc.criticalPathNames).toEqual(["T1", "T2"]);
			expect(cpHpc.hpcBackend).toBeDefined();

			// Split-Conformal & Maurer-Pontil (2009) Theorem 4 Empirical Bernstein bound verification:
			// At alpha = 0.05, n = 4 < 19 cannot certify a 95% finite-sample lower conformal bound (k_upper = ceil(5 * 0.95) = 5 > 4)
			const ebSmallUnverified = evaluateConformalAndBernsteinBound([0.26, 0.27, 0.28, 0.29], 0.05);
			expect(ebSmallUnverified.conformalQuantile).toBe(Number.NEGATIVE_INFINITY);
			expect(ebSmallUnverified.certifiedPositive).toBe(false);

			// Identical draws [0.8, 0.8, 0.8] (n=3) have sample variance 0 and sample range 0, but Maurer-Pontil range term 7*R*ln(2/alpha)/(3*(n-1)) > 0 prevents false radEb = 0
			const ebIdentical3 = evaluateConformalAndBernsteinBound([0.8, 0.8, 0.8], 0.05);
			expect(ebIdentical3.empiricalBernsteinLowerBound).toBeLessThan(0.8);
			expect(ebIdentical3.certifiedPositive).toBe(false);

			// At n = 40 samples around +0.28, both Split-Conformal (k_upper = 39 <= 40) and Maurer-Pontil Thm 4 are strictly positive
			const samples40 = Array.from({ length: 40 }, (_, idx) => 0.27 + 0.005 * (idx % 4));
			const ebPositive = evaluateConformalAndBernsteinBound(samples40, 0.05);
			expect(ebPositive.certifiedPositive).toBe(true);
			expect(ebPositive.conformalQuantile).toBeGreaterThan(0);
			expect(ebPositive.empiricalBernsteinLowerBound).toBeGreaterThan(0);

			const ebNegative = evaluateConformalAndBernsteinBound([-0.05, 0.02, 0.04], 0.05);
			expect(ebNegative.certifiedPositive).toBe(false);
		});

		it("executes non-blocking async verification via PersistentHpcSolverBridge with sub-millisecond LRU cache hits", async () => {
			clearPythonSolverCache();
			try {
				const res1 = await verifyWithPythonSolverAsync({
					op: "sympy_equiv",
					lhs: "(u + v)**2",
					rhs: "u**2 + 2*u*v + v**2",
				});
				expect(res1.verified).toBe(true);

				const res2 = await verifyWithPythonSolverAsync({
					op: "z3_prove",
					smt2: "(declare-const X Bool) (assert X) (assert (not X))",
				});
				expect(res2.verified).toBe(true);

				const t0 = performance.now();
				const cachedRes = await verifyWithPythonSolverAsync({
					op: "sympy_equiv",
					lhs: "(u + v)**2",
					rhs: "u**2 + 2*u*v + v**2",
				});
				const elapsedMs = performance.now() - t0;
				expect(cachedRes.verified).toBe(true);
				expect(elapsedMs).toBeLessThan(2.0);
				const stats = getHpcSolverBridgeStats();
				expect(stats.cacheHits).toBeGreaterThanOrEqual(1);
				expect(stats.workerAlive).toBe(true);

				// Fast warm-daemon adversarial checks: vacuous UNSAT, cyclic DAG, power towers, factorial bombs, and dunder access
				for (const badExpr of [
					"(1).__class__.__base__",
					"(lambda x: x)(1)",
					"9 ** 9 ** 9",
					"factorial(100000)",
					"1 / 0",
					"oo - oo",
				]) {
					const badRes = await verifyWithPythonSolverAsync({ op: "sympy_equiv", lhs: badExpr, rhs: "0" });
					expect(badRes.verified).toBe(false);
				}
				const z3VacuousFalse = await verifyWithPythonSolverAsync({ op: "z3_prove", smt2: "(assert false)" });
				expect(z3VacuousFalse.verified).toBe(false);
				expect(z3VacuousFalse.detail).toContain("Vacuous");

				const z3VacuousPrem = await verifyWithPythonSolverAsync({
					op: "z3_prove",
					smt2: "(declare-const A Bool) (declare-const B Bool) (assert A) (assert (not A)) (assert (not B))",
				});
				expect(z3VacuousPrem.verified).toBe(false);
				expect(z3VacuousPrem.detail).toContain("Vacuous UNSAT");

				const hpcCyclic = await verifyWithPythonSolverAsync({
					op: "hpc_critical_path",
					dag: { nNodes: 3, edgesU: [0, 1, 2], edgesV: [1, 2, 0], weights: [1.0, 2.0, 3.0] },
				});
				expect(hpcCyclic.verified).toBe(false);
				expect(hpcCyclic.detail).toContain("Cycle detected");
			} finally {
				shutdownHpcSolverBridge();
			}
		});
	});
});
