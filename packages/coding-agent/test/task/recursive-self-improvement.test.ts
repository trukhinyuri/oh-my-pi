import { describe, expect, it } from "bun:test";
import {
	analyzeDesignMatrix,
	compileRecursiveSemanticPrompt,
	evaluateReasoningStepCheckpoint,
	evaluateReasoningStepRecursion,
	evaluateRecursiveEfficiency,
	findMatrixSccs,
} from "@oh-my-pi/pi-coding-agent/task/recursive-prompt-compiler";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	classifyPromptStructuralRegime,
	compileAdvisorInstructionsWithRsi,
	computeLyapunovPotential,
	condenseOrTearCoupledBlocks,
	DEFAULT_RSI_HYPERPARAMETERS,
	diagnoseAndRelaxBarriers,
	EpistemicKnowledgeBase,
	evaluateRsiEmpiricalRatchetGate,
	evolvePromptAndMethodStep,
	evolveTensorRsiPopulation,
	promoteRsiSessionOutcome,
	renderScalableRsiReport,
	runScalableRsiLoop,
	ScalableRsiArchive,
	verifyHardInvariants,
} from "@oh-my-pi/pi-coding-agent/task/recursive-self-improvement";

const YURI_SCALABLE_RSI_PROMPT = `Исследуй подход, самый эффективный для "

 \`\`\`
   Для каждого промпта в harness, логически корректно, расширяемо

   "

 \`\`\`
Нужно выбрать самый эффективный подход на сегодня научно доказанный, который 
"
   получит логически и математически корректные смысловые блоки с учетом всего
"
и который будет самым эффективным в мире для команд агентов, раннее доказанный на командах людей и/илли агентов,
где для каждого блока "
   рекурсия этого промпта
" , где и при каждом шаге рассуждения когда нужно рекурсивное рассуждение и имплементируй полностью и рекурсивно проверь эффективность всех блоков, подблоков и рекурсии. 

// С этим промптом уже используй этот подход рекурсивно, чтобы создать систему которая что угодно будет таким способом делать лучшим в мире самым эффективным способом во всех аспектах. Этот промпт человек сформулировать не может, но используй уже подход чтобы имплементировать полностью это, чтобы дальше уже использовать..

Масштабируемое рекурсивное самоулучшение:
преодолей все барьеры (если они есть) и доработай свой подход чтобы рекурсивно улучшать и этот промпт и сам способ в процессе чтобы достичь цели и сделать возможным настоящее масштабируемое рекурсивное самоулучшение здесь и достигнуть цели полностью. Имплементируй полностью.`;

describe("Scalable Recursive Self-Improvement (RSI) Engine (RSBD-FPC-RSI)", () => {
	it("verifies hard invariants (I_hard) and rejects candidate mutations that drop original goals or invariants", () => {
		const original =
			"Given the existing task scheduler. Implement the recursive self-improvement engine. Never modify shared config files outside the worktree. Verify all unit tests pass.";
		const validCheck = verifyHardInvariants(original, original);
		expect(validCheck.originalGoalConserved).toBe(true);
		expect(validCheck.clausePartitionBijective).toBe(true);
		expect(validCheck.dsmAcyclicAfterCondensation).toBe(true);
		expect(validCheck.oraclePresent).toBe(true);
		expect(validCheck.allHold).toBe(true);
		expect(validCheck.violations).toEqual([]);

		// Dropping the safety invariant ("Never modify shared config files...") violates originalGoalConserved
		const droppedInvariant =
			"Given the existing task scheduler. Implement the recursive self-improvement engine. Verify all unit tests pass.";
		const invalidCheck = verifyHardInvariants(original, droppedInvariant);
		expect(invalidCheck.originalGoalConserved).toBe(false);
		expect(invalidCheck.allHold).toBe(false);
		expect(invalidCheck.violations.length).toBeGreaterThan(0);

		const block = compileRecursiveSemanticPrompt(droppedInvariant);
		const potential = computeLyapunovPotential(block, DEFAULT_RSI_HYPERPARAMETERS, invalidCheck, 0);
		expect(potential).toBe(-1000);
	});

	it("detects cyclic mutual coupling in analyzeDesignMatrix and resolves small vs large SCCs via condenseOrTearCoupledBlocks", () => {
		// 1. Small coupled SCC (<= 8 clauses total) -> condensed into a single merged block
		const smallChild1 = compileRecursiveSemanticPrompt(
			"Given input state. Implement schema parser mutually coupled with Block_2.",
			{ depth: 1, stepPrefix: "<1>1" },
		);
		const smallChild2 = compileRecursiveSemanticPrompt(
			"Given AST nodes. Implement type checker mutually coupled with Block_1.",
			{ depth: 1, stepPrefix: "<1>2" },
		);
		const smallChild3 = compileRecursiveSemanticPrompt("Verify final compiler output on test suite.", {
			depth: 1,
			stepPrefix: "<1>3",
		});

		const analyzedSmall = analyzeDesignMatrix([smallChild1, smallChild2, smallChild3]);
		expect(analyzedSmall.designMatrixClass).toBe("coupled");
		expect(findMatrixSccs(analyzedSmall.designMatrix).some(scc => scc.length === 2)).toBe(true);

		const condensed = condenseOrTearCoupledBlocks(
			[smallChild1, smallChild2, smallChild3],
			analyzedSmall.designMatrix,
			"auto",
		);
		expect(condensed.condensedSccCount).toBe(1);
		expect(condensed.tornEdgeCount).toBe(0);
		expect(condensed.blocks.length).toBe(2);
		expect(condensed.matrixClass).not.toBe("coupled");
		expect(findMatrixSccs(condensed.matrix).every(scc => scc.length === 1)).toBe(true);

		// 2. Large coupled SCC (> 8 clauses total) -> Steward (1981) Minimum-FAS DSM tearing
		const largeChild1 = compileRecursiveSemanticPrompt(
			[
				"Given distributed storage cluster.",
				"Implement consensus log replication depending on <1>2.",
				"Implement leader election timer.",
				"Implement snapshot compaction.",
				"Preserve linearizable read invariants.",
			].join(" "),
			{ depth: 1, stepPrefix: "<1>1" },
		);
		const largeChild2 = compileRecursiveSemanticPrompt(
			[
				"Given replication transport layer.",
				"Implement membership change protocol depending on <1>1.",
				"Implementlease renewal heartbeat.",
				"Implement split-brain fencing guard.",
				"Verify quorum intersection property.",
			].join(" "),
			{ depth: 1, stepPrefix: "<1>2" },
		);

		const analyzedLarge = analyzeDesignMatrix([largeChild1, largeChild2]);
		expect(analyzedLarge.designMatrixClass).toBe("coupled");

		const torn = condenseOrTearCoupledBlocks([largeChild1, largeChild2], analyzedLarge.designMatrix, "auto");
		expect(torn.condensedSccCount).toBe(0);
		expect(torn.tornEdgeCount).toBe(1);
		expect(torn.matrix[0]?.[1]).toBe(0);
		expect(torn.matrix[1]?.[0]).toBe(1);
		expect(torn.matrixClass).toBe("decoupled");
		expect(
			torn.blocks[0]?.preconditions.some(p =>
				p.includes("ASSUME [DSM-Torn Interface <1>2]: interface contract assumed for decoupled wave execution"),
			),
		).toBe(true);
		expect(
			torn.blocks[1]?.oracles.some(o =>
				o.includes("Verify DSM-torn interface contract between <1>1 and <1>2 holds at Q.E.D. join"),
			),
		).toBe(true);
	});

	it("diagnoses and relaxes all 5 soft heuristic barriers when their Lagrangian shadow price lambda_b > 0", () => {
		// 1. max_depth_cap: 5 levels of nested quotes exceed default maxDepth = 3
		const deepQuotesPrompt = [
			"Root level 0:",
			'"',
			"  Level 1:",
			'  "',
			"    Level 2:",
			'    "',
			"      Level 3:",
			'      "',
			"        Level 4:",
			'        "',
			"          Level 5 leaf task: implement deep kernel module and verify tests.",
			'        "',
			'      "',
			'    "',
			'  "',
			'"',
		].join("\n");
		const depthDiag = diagnoseAndRelaxBarriers(deepQuotesPrompt);
		const depthBarrier = depthDiag.diagnostics.find(d => d.barrierId === "max_depth_cap");
		expect(depthBarrier?.active).toBe(true);
		expect(depthBarrier?.relaxed).toBe(true);
		expect(depthBarrier?.shadowPrice).toBeGreaterThan(0);
		expect(depthDiag.relaxedParams.maxDepth).toBeGreaterThan(3);

		// 2. max_leaf_constraints_cap: 7-clause tightly coupled sequential proof with high P_SA and no embedded quotes
		const coupledProofPrompt = [
			"Given a strictly lower-triangular Suh design matrix A.",
			"Assume each leaf block satisfies its Hoare precondition.",
			"Assume the Lyapunov potential is bounded above by 3.",
			"Prove that each accepted step increases Phi by at least epsilon.",
			"Prove that the recursion terminates in finite steps.",
			"Preserve all hard safety invariants at every step.",
			"Verify the Q.E.D. convergence obligation holds.",
		].join(" ");
		const leafDiag = diagnoseAndRelaxBarriers(coupledProofPrompt);
		const leafBarrier = leafDiag.diagnostics.find(d => d.barrierId === "max_leaf_constraints_cap");
		expect(leafBarrier?.active).toBe(true);
		expect(leafBarrier?.relaxed).toBe(true);
		expect(leafBarrier?.shadowPrice).toBeGreaterThan(0);
		expect(leafDiag.relaxedParams.maxLeafConstraints).toBe(7);

		// 3. psa_threshold_cap: embarrassingly parallel uncoupled clauses with P_SA > 0.45
		const parallelPrompt = [
			"Build independent adapter for service Alpha.",
			"Build independent adapter for service Beta.",
			"Build independent adapter for service Gamma.",
			"Build independent adapter for service Delta.",
		].join(" ");
		const psaDiag = diagnoseAndRelaxBarriers(parallelPrompt);
		const psaBarrier = psaDiag.diagnostics.find(d => d.barrierId === "psa_threshold_cap");
		expect(psaBarrier?.active).toBe(true);
		expect(psaBarrier?.relaxed).toBe(true);
		expect(psaBarrier?.shadowPrice).toBeGreaterThan(0);
		expect(psaDiag.relaxedParams.psaThreshold).toBe(0.75);

		// 4. max_dag_waves_cap: > 4 embedded sub-blocks exceed default maxWaves = 4
		const manyWavesPrompt = [
			"Coordinate 6 sequential/parallel sub-blocks:",
			'"\nGiven input 1. Research module 1.\n"',
			'"\nImplement module 2.\n"',
			'"\nImplement module 3.\n"',
			'"\nImplement module 4.\n"',
			'"\nImplement module 5.\n"',
			'"\nVerify integration across modules 1..5.\n"',
		].join("\n");
		const waveDiag = diagnoseAndRelaxBarriers(manyWavesPrompt);
		const waveBarrier = waveDiag.diagnostics.find(d => d.barrierId === "max_dag_waves_cap");
		expect(waveBarrier?.active).toBe(true);
		expect(waveBarrier?.relaxed).toBe(true);
		expect(waveBarrier?.shadowPrice).toBeGreaterThan(0);
		expect(waveDiag.relaxedParams.maxWaves).toBe(7);

		// 5. coupled_scc_barrier: cyclic sub-blocks enable tearCoupledSccs = true
		const cyclicPrompt = [
			"Resolve coupled subsystem:",
			'"\nImplement lexer module mutually coupled with Block_2.\n"',
			'"\nImplement parser module mutually coupled with Block_1.\n"',
		].join("\n");
		const sccDiag = diagnoseAndRelaxBarriers(cyclicPrompt);
		const sccBarrier = sccDiag.diagnostics.find(d => d.barrierId === "coupled_scc_barrier");
		expect(sccBarrier?.active).toBe(true);
		expect(sccBarrier?.relaxed).toBe(true);
		expect(sccBarrier?.shadowPrice).toBeGreaterThan(0);
		expect(sccDiag.relaxedParams.tearCoupledSccs).toBe(true);
	});

	it("converges monotonically to a verified Lyapunov fixed point on Yuri's Scalable RSI prompt", () => {
		const archive = new ScalableRsiArchive();
		const result = runScalableRsiLoop(YURI_SCALABLE_RSI_PROMPT, { archive });

		expect(result.hardInvariants.allHold).toBe(true);
		expect(result.hardInvariants.zeroSyntheticFiller).toBe(true);
		expect(result.finalPrompt).toBe(YURI_SCALABLE_RSI_PROMPT.trim());
		expect(result.converged).toBe(true);
		expect(result.convergenceReason).toBe("lyapunov_fixed_point");
		expect(result.finalPotential).toBeGreaterThan(result.initialPotential);
		expect(result.totalPotentialGain).toBeGreaterThanOrEqual(0.005);
		expect(result.selectedMethod).toBe(result.executionMethod);
		expect(result.executionMethod).toBe("and_dag_waves");
		expect(result.taskDag.length).toBeGreaterThanOrEqual(4);
		// Verify strict monotonicity across all accepted iterations
		const acceptedIterations = result.iterations.filter(it => it.accepted);
		expect(acceptedIterations.length).toBeGreaterThanOrEqual(2);
		for (let i = 1; i < acceptedIterations.length; i++) {
			expect(acceptedIterations[i]!.lyapunovPotential).toBeGreaterThan(acceptedIterations[i - 1]!.lyapunovPotential);
		}

		// Verify report rendering includes Theta*, shadow prices, and Lyapunov trajectory
		const report = renderScalableRsiReport(result);
		expect(report).toContain("# Scalable Recursive Self-Improvement (RSI) Report");
		expect(report).toContain("## 1. Co-Evolved Method & Barrier Vector (Theta*)");
		expect(report).toContain("## 3. Lyapunov Trajectory & Reflective Endomorphisms");
		expect(report).toContain("# Semantic Block Specification [ROOT]");
	});

	it("co-evolves prompts across ConflictResolve, QuotientFold, OR-probes, and Darwin-Godel-GEPA archive selection", () => {
		const archive = new ScalableRsiArchive();

		// 1. Conflicting prompt -> applies ConflictResolve and improves Phi without synthetic oracle filler
		const conflictingPrompt = [
			"This task is strictly read-only; do not modify any files.",
			"Implement and write the new optimizer module in src/optimizer.ts.",
		].join(" ");
		const conflictRes = runScalableRsiLoop(conflictingPrompt, { archive });
		expect(conflictRes.hardInvariants.allHold).toBe(true);
		expect(conflictRes.hardInvariants.zeroSyntheticFiller).toBe(true);
		expect(conflictRes.finalBlock.conflicts.length).toBe(0);
		expect(conflictRes.finalPotential).toBeGreaterThan(conflictRes.initialPotential);
		// 2. AoT Markovian QuotientFold with completedRecords and discoveredFacts
		const aotRes = runScalableRsiLoop(YURI_SCALABLE_RSI_PROMPT, {
			archive,
			completedRecords: [
				{
					stepId: "<1>1",
					summary: "Harness prompt catalog audited with 100% clause conservation.",
					verifiedPostconditions: ["Catalog audit complete"],
				},
			],
			discoveredFacts: ["All 42 bundled prompts satisfy WBS 100% bijective partition"],
		});
		expect(aotRes.executionMethod).toBe("aot_markov_contracted");
		expect(
			aotRes.finalBlock.preconditions.some(p =>
				p.includes("ASSUME [Verified <1>1]: Harness prompt catalog audited"),
			),
		).toBe(true);

		// 3. Disjunctive OR-hypothesis probes when lastStepFailed is true
		const orProbeStep = evolvePromptAndMethodStep({
			originalPrompt: "Resolve intermittent race condition in worker pool. Verify stress tests pass.",
			currentPrompt: "Resolve intermittent race condition in worker pool. Verify stress tests pass.",
			iteration: 1,
			params: { ...DEFAULT_RSI_HYPERPARAMETERS },
			lastStepFailed: true,
			failureReason: "Deadlock under 16-thread contention",
		});
		expect(orProbeStep.executionMethod).toBe("or_hypothesis_probes");

		// 4. Darwin Gödel Machine + GEPA Pareto archive weighting & parent selection
		expect(archive.entries().length).toBe(2);
		expect(archive.paretoFrontier().length).toBeGreaterThanOrEqual(1);
		const parent1 = archive.selectParent();
		expect(parent1).toBeDefined();
		expect(parent1?.childExpansionCount).toBe(1);
		const parent2 = archive.selectParent();
		expect(parent2).toBeDefined();
	});

	it("propagates parameterized maxDepth, maxLeafConstraints, and psaThreshold through compiler efficiency and step checkpoints", () => {
		const effCustom = evaluateRecursiveEfficiency({
			pSaParent: 0.6,
			childProbs: [0.85, 0.85],
			designMatrix: [
				[1, 0],
				[1, 1],
			],
			depth: 1,
			maxDepth: 5,
			psaThreshold: 0.75,
			maxLeafConstraints: 8,
		});
		expect(effCustom.pSaParent).toBe(0.6);

		const sevenClauses = Array.from({ length: 7 }, (_, i) => `Implement requirement ${i + 1}`).join(". ");
		const defaultCheckpoint = evaluateReasoningStepCheckpoint({
			assignment: sevenClauses,
			stepIndex: 1,
		});
		expect(defaultCheckpoint.moment).toBe("M1_pre_dispatch_overload");

		// Relaxing maxLeafConstraints to 8 turns the 7-clause block into a routine atomic step
		const relaxedCheckpoint = evaluateReasoningStepCheckpoint({
			assignment: sevenClauses,
			stepIndex: 1,
			maxLeafConstraints: 8,
			psaThreshold: 0.2,
		});
		expect(relaxedCheckpoint.moment).toBe("none_routine_step");
		expect(relaxedCheckpoint.shouldRecurse).toBe(false);

		// Custom psaThreshold in evaluateReasoningStepRecursion triggers OR-probes in red fever zone even at P_SA = 0.65
		const redStep = evaluateReasoningStepRecursion(
			{
				stepIndex: 2,
				depth: 1,
				currentPromptOrBlock: "Implement module A. Implement module B. Verify tests.",
				feverZone: "red",
			},
			{ psaThreshold: 0.85 },
		);
		expect(redStep.decision).toBe("recurse_or_probes");

		// Reject synthetic boilerplate injection in verifyHardInvariants (anti-Goodhart I_1 guard)
		const orig = "Given the module. Implement the fix.";
		const injected = `${orig}\nPreserve hard invariant I_hard: maintain 100% original goal clause conservation.`;
		const synthCheck = verifyHardInvariants(orig, injected);
		expect(synthCheck.zeroSyntheticFiller).toBe(false);
		expect(synthCheck.allHold).toBe(false);
		expect(
			computeLyapunovPotential(compileRecursiveSemanticPrompt(injected), DEFAULT_RSI_HYPERPARAMETERS, synthCheck, 0),
		).toBe(-1000);
	});

	it("gates RSI promotion via paired 95% Student-t CI (evaluateRsiEmpiricalRatchetGate), structures Advisor RSI, and persists ScalableRsiArchive to disk", () => {
		// 1. Paired Student-t CI Ratchet gate: keeps when held-out test lower bound > 0 and no guardrail regression
		const keepCases: Array<Parameters<typeof evaluateRsiEmpiricalRatchetGate>[0][number]> = [
			{ id: "tr1", split: "train" as const, baselineScore: 0.6, candidateScore: 0.85 },
			{ id: "tr2", split: "train" as const, baselineScore: 0.65, candidateScore: 0.9 },
			{
				id: "te1",
				split: "test" as const,
				baselineScore: 0.55,
				candidateScore: 0.82,
				baselineLatencyMs: 1000,
				candidateLatencyMs: 950,
			},
			{
				id: "te2",
				split: "test" as const,
				baselineScore: 0.58,
				candidateScore: 0.84,
				baselineLatencyMs: 1000,
				candidateLatencyMs: 980,
			},
			{
				id: "te3",
				split: "test" as const,
				baselineScore: 0.6,
				candidateScore: 0.88,
				baselineLatencyMs: 1000,
				candidateLatencyMs: 920,
			},
		];
		expect(evaluateRsiEmpiricalRatchetGate(keepCases).promoted).toBe(false);
		// Three held-out cases cannot certify the finite-sample Bernstein bound.
		for (let i = 0; i < 64; i++) {
			keepCases.push({
				id: `held-out-${i}`,
				split: "test",
				baselineScore: 0.6,
				candidateScore: 0.86 + (i % 3) * 0.01,
			});
		}
		const keepGate = evaluateRsiEmpiricalRatchetGate(keepCases);
		expect(keepGate.decision).toBe("keep");
		expect(keepGate.promoted).toBe(true);
		expect(keepGate.testLowerBound95).toBeGreaterThan(0);
		expect(keepGate.empiricalBernsteinLowerBound).toBeGreaterThan(0);
		expect(keepGate.conformalQuantile).toBeGreaterThan(0);
		expect(keepGate.testMeanDelta).toBeCloseTo(0.27, 2);

		// Reverts when held-out test split does not improve or regresses
		const revertCases = [
			{ id: "tr1", split: "train" as const, baselineScore: 0.6, candidateScore: 0.9 },
			{ id: "te1", split: "test" as const, baselineScore: 0.8, candidateScore: 0.78 },
			{ id: "te2", split: "test" as const, baselineScore: 0.82, candidateScore: 0.8 },
		];
		const revertGate = evaluateRsiEmpiricalRatchetGate(revertCases);
		expect(revertGate.decision).toBe("revert");
		expect(revertGate.promoted).toBe(false);
		expect(revertGate.empiricalBernsteinLowerBound).toBeLessThanOrEqual(0);
		expect(revertGate.conformalQuantile).toBeLessThanOrEqual(0);
		// 2. Persistent disk sync + BoT regime retrieval + Advisor RSI critique tracking
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rsi-archive-"));
		const archiveFile = path.join(tmpDir, "scalable-rsi-archive.json");
		try {
			const archive1 = new ScalableRsiArchive({ autoPersistPath: archiveFile });
			const unpromotedRes = runScalableRsiLoop(YURI_SCALABLE_RSI_PROMPT, {
				archive: archive1,
				ratchetPromoted: false,
			});
			expect(unpromotedRes.hardInvariants.allHold).toBe(true);
			archive1.recordAdvisorCritique({
				advisorName: "Final gate",
				severity: "blocker",
				note: "Do not self-reward synthetic strings in Phi.",
				regime: classifyPromptStructuralRegime(YURI_SCALABLE_RSI_PROMPT),
			});

			// Unpromoted entry + critique do not auto-persist before promotion
			const archive2 = new ScalableRsiArchive();
			expect(archive2.loadFromDisk(archiveFile)).toBe(0);
			// Unpromoted entry does not override defaults unless ratchetPromoted is true
			expect(archive1.retrieveBestParamsForPrompt(YURI_SCALABLE_RSI_PROMPT).executionMethod).toBe("atomic_direct");

			// Once promoted by the Ratchet gate, archive auto-persists and retrieveBestParamsForPrompt returns Theta*
			runScalableRsiLoop(YURI_SCALABLE_RSI_PROMPT, {
				archive: archive1,
				ratchetPromoted: keepGate.promoted,
			});
			const loadedCount = archive2.loadFromDisk(archiveFile);
			expect(loadedCount).toBeGreaterThanOrEqual(1);
			expect(archive2.advisorCritiques().length).toBe(1);
			expect(archive2.advisorCritiques()[0]?.advisorName).toBe("Final gate");
			expect(archive2.retrieveBestParamsForPrompt(YURI_SCALABLE_RSI_PROMPT).executionMethod).toBe("and_dag_waves");
			// Advisor instruction compilation with RSI
			const advisorPrompt = [
				"Given the primary session transcript.",
				"Check every claim against primary sources.",
				"Verify all mathematical ratios with nsv.",
				"Never allow unverified claims.",
				"Check git status is clean.",
				"Check all tests pass.",
				"Report only high-signal findings.",
				"Format notes concisely.",
			].join(" ");
			const compiledAdvisor = compileAdvisorInstructionsWithRsi(advisorPrompt, {
				enabled: true,
				archive: archive2,
			});
			expect(compiledAdvisor).toContain("<advisor-rsi-contract>");
			// Unmeasured archive: no Phi/P_SA pseudo-metrics and no policy line reach the advisor prompt.
			for (const fakeMetric of ["Phi=", "P_SA", "bits", "ΔEV", "VOC=", "recorded turns"]) {
				expect(compiledAdvisor).not.toContain(fakeMetric);
			}
			expect(compileAdvisorInstructionsWithRsi(advisorPrompt, { enabled: false })).toBe(advisorPrompt);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("grounds unverified claims via PCEK + VOI Wave-0 retrieval tasks and applies AGM Belief Revision on refuted assumptions", () => {
		const archive = new ScalableRsiArchive();
		const kb = new EpistemicKnowledgeBase();
		kb.addCertificate({
			kind: "working_assumption",
			claimId: "asm_stale_1",
			claimText: "Legacy cache layer is lock-free under high contention",
			priorProb: 0.5,
		});

		const promptWithStaleAssume = `Assume verified fact: Legacy cache layer is lock-free under high contention.\n${YURI_SCALABLE_RSI_PROMPT}`;
		const result = runScalableRsiLoop(promptWithStaleAssume, {
			archive,
			knowledgeBase: kb,
			proactiveGrounding: true,
			refutedClaimIds: ["asm_stale_1"],
			newCertificates: [
				{
					kind: "observed_fact",
					claimId: "fact_agm_1985",
					claimText: "AGM 1985 Levi identity contracts refuted assumptions before expansion",
					sourceKind: "external_primary",
					sourceUri: "https://doi.org/10.2307/2274239",
					locator: "Section 3",
					verbatimExcerpt: "The Levi identity defines revision in terms of contraction and expansion.",
				},
				{
					kind: "computation",
					claimId: "comp_f0_invariant",
					claimText: "Zero false-positive verifier steady-state precision equals 1",
					expression: "1 / (1 + 0)",
					reportedValue: 1,
					tolerance: 1e-6,
				},
			],
		});

		expect(result.epistemicReport.kernelSoundnessVerified).toBe(true);
		expect(result.epistemicReport.soundnessProof.zeroFalsePositivesF0).toBe(true);
		expect(result.epistemicReport.soundnessProof.completeOnActiveHornGraph).toBe(true);
		expect(result.epistemicReport.verifiedClaimCount).toBe(2);
		expect(result.epistemicReport.retractedClaimCount).toBe(1);
		expect(result.epistemicReport.agmRevisionApplied).toBe(true);
		expect(result.iterations.some(it => it.appliedOperators.includes("AGMBeliefRevision"))).toBe(true);
		expect(result.finalPrompt).not.toContain("Legacy cache layer is lock-free under high contention");
		expect(result.finalPrompt).toContain(
			"Assume verified fact: AGM 1985 Levi identity contracts refuted assumptions before expansion.",
		);

		expect(result.epistemicReport.proactiveVoiQueries.length).toBeGreaterThan(0);
		expect(result.epistemicReport.scheduledRetrievalTasks.length).toBeGreaterThan(0);

		const firstGroundIdx = result.taskDag.findIndex(t => t.name?.startsWith("EpistemicGround_"));
		const block1Idx = result.taskDag.findIndex(t => t.name === "Block_1");
		expect(firstGroundIdx).toBe(0);
		expect(block1Idx).toBeGreaterThan(firstGroundIdx);
		const groundTask = result.taskDag[firstGroundIdx]!;
		expect(["researcher", "scout"]).toContain(groundTask.agent ?? "");
		const block1Task = result.taskDag[block1Idx]!;
		expect(block1Task.dependsOn ?? []).toContain(groundTask.name ?? "");

		const report = renderScalableRsiReport(result);
		expect(report).toContain("## 4. Proof-Carrying Epistemic Kernel (PCEK) & VOI Grounding");
		expect(report).toContain("kernelSoundnessVerified=true");
	});

	it("keeps each structural regime on the Pareto front and selects parents within the requested regime", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rsi-pareto-regime-"));
		try {
			const entry = (
				id: string,
				regime: "atomic_simple" | "multi_wave_dag",
				lyapunovPotential: number,
				expectedCost: number,
				latencySpeedup: number,
			) => ({
				id,
				regime,
				prompt: id,
				params: { ...DEFAULT_RSI_HYPERPARAMETERS },
				executionMethod: "atomic_direct" as const,
				lyapunovPotential,
				pVerified: 0.9,
				expectedCost,
				latencySpeedup,
				childExpansionCount: 0,
				selectionWeight: 0.5,
				paretoFront: true,
			});
			const file = path.join(dir, "archive.json");
			// The atomic entry is better on every axis than the DAG entry; across
			// regimes it would evict the DAG's only strategy from the front.
			fs.writeFileSync(
				file,
				JSON.stringify({
					entries: [
						entry("atomic", "atomic_simple", 0.89, 1.0, 1.9),
						entry("dag", "multi_wave_dag", 0.88, 4.0, 1.8),
						entry("dag-worse", "multi_wave_dag", 0.8, 5.0, 1.5),
					],
				}),
			);
			const archive = new ScalableRsiArchive();
			expect(archive.loadFromDisk(file)).toBe(3);
			expect(
				archive
					.paretoFrontier()
					.map(e => e.id)
					.sort(),
			).toEqual(["atomic", "dag"]);
			expect(archive.selectParent("multi_wave_dag")?.id).toBe("dag");
			expect(archive.selectParent("atomic_simple")?.id).toBe("atomic");
			expect(archive.selectParent("deep_nested")).toBeUndefined();
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("skips auto-persist until an entry is promoted, persists sessionId, promotes session outcomes, and seeds initialParams from promoted archive entries", () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rsi-session-gate-"));
		try {
			// 1. Unpromoted record() with autoPersistPath pointing at a prewritten sentinel file does not change that file
			const sentinelFile = path.join(tmpDir, "sentinel-archive.json");
			const sentinelContent = '{"sentinel":true}\n';
			fs.writeFileSync(sentinelFile, sentinelContent, "utf8");

			const sentinelArchive = new ScalableRsiArchive({ autoPersistPath: sentinelFile });
			const samplePrompt = "Given the config parser. Implement strict schema validation. Verify unit tests pass.";
			const unpromotedResult = runScalableRsiLoop(samplePrompt, {
				archive: sentinelArchive,
				ratchetPromoted: false,
				sessionId: "sess-unpromoted-1",
			});
			sentinelArchive.recordAdvisorCritique({
				advisorName: "Checker",
				severity: "warn",
				note: "Unpromoted critique must not overwrite sentinel.",
			});
			expect(fs.readFileSync(sentinelFile, "utf8")).toBe(sentinelContent);

			// 2. record(..., { ratchetPromoted: true, sessionId }) writes the file and the JSON contains that sessionId
			const promotedEntry = sentinelArchive.record(unpromotedResult, {
				ratchetPromoted: true,
				sessionId: "sess-promoted-2",
				recordedAt: "2026-11-02T12:00:00.000Z",
			});
			expect(promotedEntry.sessionId).toBe("sess-promoted-2");
			expect(promotedEntry.recordedAt).toBe("2026-11-02T12:00:00.000Z");
			const writtenJson = fs.readFileSync(sentinelFile, "utf8");
			expect(writtenJson).not.toBe(sentinelContent);
			expect(writtenJson).toContain("sess-promoted-2");
			const afterPromoted = fs.readFileSync(sentinelFile, "utf8");
			sentinelArchive.record(unpromotedResult, {
				ratchetPromoted: false,
				sessionId: "sess-unpromoted-after",
			});
			sentinelArchive.recordAdvisorCritique({
				advisorName: "Checker",
				severity: "warn",
				note: "Still must not rewrite after a promotion exists.",
			});
			expect(fs.readFileSync(sentinelFile, "utf8")).toBe(afterPromoted);

			// 3. A session outcome is recorded as measured evidence (both verified and failed), persisted with the
			//    session's entry, and a single verified session never promotes on its own (no incumbent comparison yet).
			const outcomeFile = path.join(tmpDir, "outcome-archive.json");
			const outcomeArchive = new ScalableRsiArchive({ autoPersistPath: outcomeFile });
			runScalableRsiLoop(samplePrompt, {
				archive: outcomeArchive,
				sessionId: "sess-outcome-3",
			});
			expect(fs.existsSync(outcomeFile)).toBe(false);
			expect(outcomeArchive.promoteSessionOutcome("", true)).toBe(0);
			expect(fs.existsSync(outcomeFile)).toBe(false);
			expect(outcomeArchive.promoteSessionOutcome("sess-outcome-3", false)).toBe(0);
			expect(promoteRsiSessionOutcome("sess-outcome-3", true, outcomeArchive)).toBe(0);
			expect(outcomeArchive.entries()[0]?.ratchetPromoted).toBeUndefined();
			const outcomeDisk = JSON.parse(fs.readFileSync(outcomeFile, "utf8")) as {
				entries: Array<{ sessionId?: string; ratchetPromoted?: boolean }>;
				policyStats: Array<{ successes: number; failures: number }>;
			};
			expect(outcomeDisk.entries[0]?.sessionId).toBe("sess-outcome-3");
			expect(outcomeDisk.policyStats).toHaveLength(1);
			expect(outcomeDisk.policyStats[0]).toMatchObject({ successes: 1, failures: 1 });

			// 4. runScalableRsiLoop without initialParams uses a promoted entry's distinctive maxDepth for the same regime
			const seedArchive = new ScalableRsiArchive();
			runScalableRsiLoop(samplePrompt, {
				archive: seedArchive,
				initialParams: { maxDepth: 7 },
				ratchetPromoted: true,
				sessionId: "sess-seed-4",
			});
			const sameRegimePrompt = "Given the router table. Implement route lookup validation. Verify unit tests pass.";
			expect(classifyPromptStructuralRegime(sameRegimePrompt)).toBe(classifyPromptStructuralRegime(samplePrompt));
			const seededRun = runScalableRsiLoop(sameRegimePrompt, {
				archive: seedArchive,
				sessionId: "sess-seeded-run-4",
			});
			expect(seededRun.iterations[0]?.params.maxDepth).toBe(7);
			expect(seededRun.finalParams.maxDepth).toBe(7);
			expect(seedArchive.entries().some(e => e.sessionId === "sess-seeded-run-4")).toBe(true);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("rejects synthetic random evaluation without explicit inputs and supports 10,000-row explicit benchmark fixture with full normalized weights", () => {
		const missingInputs = evolveTensorRsiPopulation({
			populationSize: 10_000,
			featureDim: 64,
			scenarioCount: 256,
		});
		expect(missingInputs.status).toBe("insufficient_evidence");
		expect(missingInputs.verified).toBe(false);
		expect(missingInputs.promotionEligible).toBe(false);

		const res = evolveTensorRsiPopulation({
			workloadMode: "benchmark_synthetic",
			populationSize: 10_000,
			featureDim: 64,
			scenarioCount: 256,
			generations: 4,
			learningRate: 0.25,
			seed: 42,
		});
		expect(res.status).toBe("benchmark_only");
		expect(res.isSyntheticBenchmark).toBe(true);
		expect(res.verified).toBe(false);
		expect(res.promotionEligible).toBe(false);
		expect(res.nonregressionVerified).toBe(true);
		expect("z3MonotoneUnsat" in res).toBe(false);
		expect(res.referenceCandidateScores).toHaveLength(10_000);
		expect(res.populationSize).toBe(10_000);
		expect(res.generations).toBe(4);
		expect(res.ivDebiased).toBe(false);
		expect(res.baselCumulativeAlpha).toBe(0);
		expect(res.bestCandidateScore).toBeGreaterThanOrEqual(res.baselineCandidateScore);
		expect(res.utilityAfter).toBeGreaterThanOrEqual(res.utilityBefore);
		expect(res.utilityGain).toBeGreaterThanOrEqual(0);
		expect(res.trajectoryScores).toHaveLength(4);
		expect(res.updatedModelWeights).toHaveLength(256);
		expect(res.updatedModelWeights.reduce((acc, w) => acc + w, 0)).toBeCloseTo(1.0, 5);
	});

	it("keeps raw critiques and ACE/GEPA suggestions as unverified candidate guidance without auto-promoting or altering the accepted prompt absent independent evidence, and samples parent probabilities without rounding bias", () => {
		const archive = new ScalableRsiArchive();
		const basePrompt = "Given the parser module. Implement strict token validation. Verify unit tests pass.";
		const regime = classifyPromptStructuralRegime(basePrompt);

		// 1. Raw advisor critiques do not auto-count as helpful outcomes or enter retrieved ACE playbook rules
		archive.recordAdvisorCritique({
			advisorName: "Checker",
			severity: "blocker",
			note: "Raw critique without independent outcome verification",
			regime,
		});
		expect(archive.retrieveAcePlaybookRules(regime)).toEqual([]);

		// Unverified curateAcePlaybookDelta (helpful omitted) stays at helpful=0, harmful=0 (u = 0.5 < 0.6)
		const unverifiedRule = archive.curateAcePlaybookDelta({
			regime,
			clause: "Unverified candidate rule without outcome",
		});
		expect(unverifiedRule.helpfulCount).toBe(0);
		expect(unverifiedRule.harmfulCount).toBe(0);
		expect(unverifiedRule.utilityScore).toBe(0.5);
		expect(archive.retrieveAcePlaybookRules(regime)).toEqual([]);

		// Running RSI after an unverified critique leaves finalPrompt identical to basePrompt
		const afterCritique = runScalableRsiLoop(basePrompt, { archive });
		expect(afterCritique.finalPrompt).toBe(basePrompt);

		// 2. Explicitly curated helpful vs harmful ACE outcomes
		const helpfulRule = archive.curateAcePlaybookDelta({
			regime,
			clause: "Validate token bounds before indexing",
			helpful: true,
		});
		expect(helpfulRule.utilityScore).toBeCloseTo(2 / 3, 3);
		archive.curateAcePlaybookDelta({
			regime,
			clause: "Skip bounds check on fast path",
			helpful: false,
		});
		archive.curateAcePlaybookDelta({
			regime,
			clause: "Skip bounds check on fast path",
			helpful: false,
		});
		const activeRules = archive.retrieveAcePlaybookRules(regime);
		expect(activeRules).toHaveLength(1);
		expect(activeRules[0]?.clause).toBe("Validate token bounds before indexing");

		// 3. Candidate step includes unverified [GEPA]/[ACE] guidance, but Lyapunov gate rejects unverified expansion so accepted finalPrompt preserves originalPrompt
		const evolved = runScalableRsiLoop(basePrompt, {
			archive,
			lastStepFailed: true,
			failureReason: "off-by-one slice end on empty input",
			ratchetPromoted: true,
			sessionId: "sess-ace-gepa-1",
		});
		expect(evolved.hardInvariants.allHold).toBe(true);
		expect(evolved.finalPrompt).toBe(basePrompt);
		expect(evolved.finalPrompt).not.toContain("Assume verified invariant");
		expect(evolved.finalPrompt).not.toContain("Unverified candidate guidance");
		const candidateStep = evolved.iterations[1]!;
		expect(candidateStep.accepted).toBe(false);
		expect(candidateStep.executionMethod).toBe("or_hypothesis_probes");
		expect(candidateStep.prompt).toContain(
			"Unverified candidate guidance [GEPA]: Avoid failure mode — off-by-one slice end on empty input.",
		);
		expect(candidateStep.prompt).toContain(
			"Unverified candidate guidance [ACE]: Validate token bounds before indexing.",
		);
		expect(candidateStep.prompt).not.toContain("Assume verified invariant");

		// 4. Full-precision DGM/AFlow mixed probabilities sum to 1 without rounding bias and upper-tail quantiles fall back to the final bin
		const samplingArchive = new ScalableRsiArchive();
		runScalableRsiLoop(basePrompt, {
			archive: samplingArchive,
			ratchetPromoted: true,
			sessionId: "sess-sample-1",
		});
		runScalableRsiLoop("Given the lexer module. Implement number literal scanning. Verify unit tests pass.", {
			archive: samplingArchive,
			ratchetPromoted: true,
			sessionId: "sess-sample-2",
		});
		runScalableRsiLoop("Given the ast module. Implement node span validation. Verify unit tests pass.", {
			archive: samplingArchive,
			ratchetPromoted: true,
			sessionId: "sess-sample-3",
		});
		const dist = samplingArchive.computeMixedSelectionProbabilities(regime, 0.15);
		expect(dist.length).toBe(3);
		const probSum = dist.reduce((acc, d) => acc + d.probability, 0);
		expect(probSum).toBeCloseTo(1.0, 12);
		for (const item of dist) {
			expect(item.probability).toBeGreaterThanOrEqual(0.15 / dist.length - 1e-12);
		}
		const tailParent = samplingArchive.selectParent(regime, { sampleQuantile: 0.99995, explorationLambda: 0.15 });
		expect(tailParent?.id).toBe(dist[dist.length - 1]?.id);
		expect(tailParent?.childExpansionCount).toBe(1);
	});
});
