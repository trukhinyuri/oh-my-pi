import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	appendUpstreamDependencyContext,
	contractMarkovianUpstreamText,
	formatFeverChartParentAlert,
	recomputeDynamicCriticalChain,
	validateTaskBatchDag,
} from "@oh-my-pi/pi-coding-agent/task/dag-scheduler";
import { createSubagentRunMonitor } from "@oh-my-pi/pi-coding-agent/task/executor";
import {
	type CompiledSemanticBlock,
	compileRecursiveSemanticPrompt,
	compileSemanticBlocksToTaskDag,
	contractCompletedSemanticWave,
	DEFAULT_MAX_LEAF_CONSTRAINTS,
	evaluateReasoningStepCheckpoint,
	evaluateReasoningStepRecursion,
	evaluateRecursiveEfficiency,
	extractEmbeddedSubBlocks,
	findMatrixSccs,
	MAX_RECURSIVE_PROMPT_DEPTH,
	normalizeSubagentAssignment,
	renderCompiledSemanticPrompt,
	splitIntoAtomicClauses,
	validateHarnessPromptCatalog,
} from "@oh-my-pi/pi-coding-agent/task/recursive-prompt-compiler";

const YURI_META_RECURSIVE_PROMPT = `Исследуй подход, самый эффективный для "
    
    Для каждого промпта в harness, логически корректно, расширяемо
    
    " 
Нужно выбрать самый эффективный подход на сегодня научно доказанный, который 
"
    получит логически и математически корректные смысловые блоки с учетом всего
"
и который будет самым эффективным в мире для команд агентов, раннее доказанный на командах людей и/илли агентов,
где для каждого блока "
    рекурсия этого промпта
" и имплементируй полностью. 

// С этим промптом уже используй этот подход рекурсивно, чтобы создать систему которая что угодно будет таким способом делать лучшим в мире самым эффективным способом во всех аспектах. Этот промпт человек сформулировать не может, но используй уже подход чтобы имплементировать полностью это, чтобы дальше уже использовать..`;

const YURI_V2_META_RECURSIVE_PROMPT = `Исследуй подход, самый эффективный для "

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

// С этим промптом уже используй этот подход рекурсивно, чтобы создать систему которая что угодно будет таким способом делать лучшим в мире самым эффективным способом во всех аспектах. Этот промпт человек сформулировать не может, но используй уже подход чтобы имплементировать полностью это, чтобы дальше уже использовать..`;

const YURI_META_RECURSIVE_PROMPT_V2 = `Исследуй подход, самый эффективный для "
    
    Для каждого промпта в harness, логически корректно, расширяемо
    
    " 
Нужно выбрать самый эффективный подход на сегодня научно доказанный, который 
"
    получит логически и математически корректные смысловые блоки с учетом всего
"
и который будет самым эффективным в мире для команд агентов, раннее доказанный на командах людей и/илли агентов,
где для каждого блока "
    рекурсия этого промпта
" и имплементируй полностью, не только для каждого промпта, но и для каждого шага итерации в правильные моменты reasoning рекурсивно как эффективно в конкретном случае (эффективность проверяется также рекурсивно).

// С этим промптом уже используй этот подход рекурсивно, чтобы создать систему которая что угодно будет таким способом делать лучшим в мире самым эффективным способом во всех аспектах. Этот промпт человек сформулировать не может, но используй уже подход чтобы имплементировать полностью это, чтобы дальше уже использовать..`;

describe("Recursive Semantic Block Decomposition & Fixed-Point Compiler (RSBD-FPC)", () => {
	it("extracts embedded quoted sub-blocks, conserves every clause verbatim once with zero synthetic filler, and compiles Yuri's prompt to a fixed point", () => {
		const { extractedSubBlocks } = extractEmbeddedSubBlocks(YURI_META_RECURSIVE_PROMPT);
		expect(extractedSubBlocks).toEqual([
			"Для каждого промпта в harness, логически корректно, расширяемо",
			"получит логически и математически корректные смысловые блоки с учетом всего",
			"рекурсия этого промпта",
		]);

		const compiled = compileRecursiveSemanticPrompt(YURI_META_RECURSIVE_PROMPT);
		expect(compiled.stepId).toBe("ROOT");
		expect(compiled.depth).toBe(0);
		expect(compiled.isAtomicLeaf).toBe(false);
		expect(compiled.stoppingReason).toBe("decomposed_into_subblocks");
		expect(compiled.children.length).toBe(3);

		// Verify Lamport <1>1, <1>2, <1>3 hierarchical numbering and base-case fixed point on leaves
		expect(compiled.children.map(c => c.stepId)).toEqual(["<1>1", "<1>2", "<1>3"]);
		for (const child of compiled.children) {
			expect(child.depth).toBe(1);
			expect(child.isAtomicLeaf).toBe(true);
			expect(child.clauses.length).toBeGreaterThan(0);
		}

		// Strict Conservation Check: every clause in ROOT appears verbatim and exactly once across categories
		const partitioned = [
			...compiled.preconditions,
			...compiled.postconditions,
			...compiled.subblockDirectives,
			...compiled.invariants,
			...compiled.oracles,
			...compiled.formatConstraints,
		];
		expect(partitioned.length).toBe(compiled.clauses.length);
		for (const clause of compiled.clauses) {
			expect(partitioned.filter(p => p === clause.text).length).toBe(1);
		}

		// "научно доказанный" is a goal/postcondition, NOT misclassified as an oracle
		expect(compiled.oracles.some(o => o.includes("научно доказанный"))).toBe(false);
		expect(compiled.postconditions.some(p => p.includes("научно доказанный"))).toBe(true);

		// Zero synthetic filler strings
		const rendered = renderCompiledSemanticPrompt(compiled);
		expect(rendered).not.toContain("Execute within active workspace");
		expect(rendered).not.toContain("Verify postconditions against primary sources");
		expect(rendered).toContain("# Semantic Block Specification [ROOT]");
		expect(rendered).toContain("- **<1>1**");
		expect(rendered).toContain("- **<1>2**");
		expect(rendered).toContain("- **<1>3**");
		expect(rendered).toContain("- **<1>4. Q.E.D.");
	});

	it("never splits inside inline code spans (`<1>4. Q.E.D.`) or fenced code blocks", () => {
		const promptWithCodeSpan =
			"Do not call any tools. Reply ONLY with the exact `# Semantic Block Specification [ROOT]` section and `<1>1`, `<1>2`, `<1>3`, `<1>4. Q.E.D.` lines that were automatically appended to your assignment!";
		const clauses = splitIntoAtomicClauses(promptWithCodeSpan);
		expect(clauses.length).toBe(2);
		expect(clauses[0]).toBe("Do not call any tools.");
		expect(clauses[1]).toContain("`<1>4. Q.E.D.` lines that were automatically appended");
	});

	it("orders clauses in cognitive-to-emission order and chunks >6-clause prompts even within a single category", () => {
		const multiConstraintPrompt = [
			"Format the final summary as a markdown table with 10 lines.",
			"Verify all results with bun test and tsgo check.",
			"Never modify shared config files outside the worktree.",
			"Given the existing dag-scheduler.ts module in packages/coding-agent.",
			"Implement the recursive prompt compiler module.",
			"Decompose complex prompts into hierarchical sub-blocks.",
			"Ensure zero regressions across all 40 existing DAG tests.",
			"Preserve backwards compatibility with single-line prompts.",
		].join(" ");

		const compiled = compileRecursiveSemanticPrompt(multiConstraintPrompt);
		expect(compiled.clauses.length).toBeGreaterThan(DEFAULT_MAX_LEAF_CONSTRAINTS);
		expect(compiled.isAtomicLeaf).toBe(false);
		expect(compiled.children.length).toBeGreaterThanOrEqual(2);
		expect(compiled.designMatrixClass).toBe("decoupled");

		// Also test 8 pure postcondition clauses (single category) -> must still chunk into <= 6 per child
		const singleCategory8 = Array.from({ length: 8 }, (_, i) => `Build component module number ${i + 1}`).join(". ");
		const singleCatCompiled = compileRecursiveSemanticPrompt(singleCategory8);
		expect(singleCatCompiled.isAtomicLeaf).toBe(false);
		expect(singleCatCompiled.children.length).toBe(2);
		expect(singleCatCompiled.children[0]!.clauses.length).toBeLessThanOrEqual(DEFAULT_MAX_LEAF_CONSTRAINTS);
		expect(singleCatCompiled.children[1]!.clauses.length).toBeLessThanOrEqual(DEFAULT_MAX_LEAF_CONSTRAINTS);
	});

	it("detects pairwise constraint conflicts (read-only vs implement, JSON-only vs markdown prose)", () => {
		const conflictingPrompt = [
			"This task is strictly read-only; do not modify any files.",
			"Implement and write the new parser file in src/parser.ts.",
			"Return only valid JSON output.",
			"Include a prose header and markdown section outside JSON.",
		].join(" ");

		const compiled = compileRecursiveSemanticPrompt(conflictingPrompt);
		expect(compiled.conflicts.length).toBe(2);
		expect(compiled.conflicts[0]?.reason).toContain("Read-only boundary conflicts");
		expect(compiled.conflicts[1]?.reason).toContain("JSON-only output format conflicts");

		const normalized = normalizeSubagentAssignment(conflictingPrompt, { enabled: true });
		expect(normalized).toContain("## 4b. Conflict Precedence Resolution (DEDUCE)");
		// When opt-in enabled is false, returns original prompt untouched
		expect(normalizeSubagentAssignment(conflictingPrompt, { enabled: false })).toBe(conflictingPrompt);
	});

	it("preserves short atomic prompts and pre-structured # Target briefs without bloat (ADaPT base case)", () => {
		const simpleAtomic = "Inspect packages/coding-agent/src/task/dag-scheduler.ts and report exported functions.";
		expect(normalizeSubagentAssignment(simpleAtomic, { enabled: true })).toBe(simpleAtomic);

		const preStructured = "# Target\nEdit foo.ts\n\n# Acceptance\nTests pass.";
		expect(normalizeSubagentAssignment(preStructured, { enabled: true })).toBe(preStructured);
	});

	it("hands every nested sub-block its source sentences verbatim, without stacking punctuation per level", () => {
		const source = [
			"Implement the tokenizer module.",
			"Implement the parser module!",
			"Implement the resolver module?",
			"Implement the emitter module.",
			"Implement the linker module.",
			"Implement the bundler module.",
			"Wait for the build to finish...",
			"Implement the logger module.",
		];
		const blocks: CompiledSemanticBlock[] = [];
		const collect = (block: CompiledSemanticBlock): void => {
			blocks.push(block);
			for (const child of block.children) collect(child);
		};
		const root = compileRecursiveSemanticPrompt(source.join(" "), { maxLeafConstraints: 4, psaThreshold: 1 });
		collect(root);
		// A failing step re-splits a sub-block's text into thirds and recompiles them one level deeper.
		for (const child of root.children) {
			collect(
				evaluateReasoningStepCheckpoint({
					assignment: child.rawText,
					stepIndex: 1,
					depth: 1,
					feverZone: "red",
					psaThreshold: 0,
				}).residualBlock,
			);
		}

		const nested = blocks.filter(b => b.depth > 0);
		expect(Math.max(...nested.map(b => b.depth))).toBe(MAX_RECURSIVE_PROMPT_DEPTH);
		expect(nested.filter(b => b.depth === 2 && b.clauses.length < 4).length).toBeGreaterThanOrEqual(2);
		for (const block of nested) {
			// The input's own ellipsis is the only run of dots; no `..`, `!.` or `?.` is added at any depth.
			expect(block.rawText.replace("finish...", "")).not.toMatch(/\.\.|[!?]\./u);
			expect(block.rawText).toBe(block.clauses.map(c => c.text).join(" "));
			for (const clause of block.clauses) expect(source).toContain(clause.text);
		}
		expect(root.children.flatMap(c => c.clauses.map(cl => cl.text)).sort()).toEqual([...source].sort());
	});

	it("recurses across 4 nested quote levels and enforces exact depth ceiling d_max = 3", () => {
		const level1 = [
			"Root prompt wrapping level 1:",
			'"',
			"  Level 1 block wrapping level 2:",
			'  "',
			"    Level 2 block wrapping level 3:",
			'    "',
			"      Level 3 inner block with nested sub-quote:",
			'      "',
			"        Level 4 leaf block that must stop at d_max",
			'      "',
			'    "',
			'  "',
			'"',
		].join("\n");

		const compiled = compileRecursiveSemanticPrompt(level1);
		let cursor = compiled;
		let maxObservedDepth = 0;
		while (cursor.children.length > 0) {
			cursor = cursor.children[0]!;
			maxObservedDepth = Math.max(maxObservedDepth, cursor.depth);
		}
		expect(maxObservedDepth).toBe(MAX_RECURSIVE_PROMPT_DEPTH);
		expect(cursor.isAtomicLeaf).toBe(true);
		expect(cursor.stoppingReason).toBe("max_depth_reached");
	});

	it("compiles a semantic block tree and Suh matrix [A] into an executable TaskItem[] DAG via compileSemanticBlocksToTaskDag", () => {
		const compiled = compileRecursiveSemanticPrompt(YURI_META_RECURSIVE_PROMPT);
		const dagItems = compileSemanticBlocksToTaskDag(compiled, { includeVerifier: true });
		expect(dagItems.length).toBe(4);
		expect(dagItems.map(i => i.name)).toEqual(["Block_1", "Block_2", "Block_3", "QEDVerifier"]);
		expect(dagItems[2]?.dependsOn).toEqual(["Block_1", "Block_2"]);
		expect(dagItems[3]?.agent).toBe("verifier");
		expect(dagItems[3]?.dependsOn).toEqual(["Block_1", "Block_2", "Block_3"]);

		const dagPlan = validateTaskBatchDag(dagItems);
		expect(typeof dagPlan).toBe("object");
		if (typeof dagPlan !== "string") {
			expect(dagPlan.hasDependencies).toBe(true);
			expect(dagPlan.waves.length).toBe(3);
		}
	});

	it("validates 100% clause conservation across all bundled prompts in packages/coding-agent/src/prompts/", () => {
		const promptsDir = path.resolve(import.meta.dir, "../../src/prompts");
		const promptMap: Record<string, string> = {};
		const walk = (dir: string) => {
			for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
				const full = path.join(dir, entry.name);
				if (entry.isDirectory()) {
					walk(full);
				} else if (entry.name.endsWith(".md")) {
					promptMap[path.relative(promptsDir, full)] = fs.readFileSync(full, "utf8");
				}
			}
		};
		walk(promptsDir);

		const report = validateHarnessPromptCatalog(promptMap);
		expect(report.totalPrompts).toBeGreaterThan(30);
		expect(report.conservedPrompts).toBe(report.totalPrompts);
	});

	it("handles Yuri's v2 prompt with markdown code fences wrapping quote delimiters and preserves real fenced code blocks", () => {
		const { cleanedMainText, extractedSubBlocks } = extractEmbeddedSubBlocks(YURI_V2_META_RECURSIVE_PROMPT);
		expect(extractedSubBlocks).toEqual([
			"Для каждого промпта в harness, логически корректно, расширяемо",
			"получит логически и математически корректные смысловые блоки с учетом всего",
			"рекурсия этого промпта",
		]);
		expect(cleanedMainText).not.toContain("```");
		expect(extractedSubBlocks.every(b => !b.includes("```"))).toBe(true);

		const realFencedPrompt = "Check this code:\n```\nconst x = 42;\n```\nAnd verify output.";
		const realResult = extractEmbeddedSubBlocks(realFencedPrompt);
		expect(realResult.extractedSubBlocks).toEqual([]);
		expect(realResult.cleanedMainText).toContain("```\nconst x = 42;\n```");

		const compiledV2 = compileRecursiveSemanticPrompt(YURI_V2_META_RECURSIVE_PROMPT);
		expect(compiledV2.children.length).toBe(3);
		expect(compiledV2.efficiency.metaDepth).toBe(1);
		expect(compiledV2.efficiency.isNetEfficient).toBe(true);
		expect(compiledV2.efficiency.childReports.length).toBe(3);
		expect(compiledV2.clauses.some(c => c.text.includes("при каждом шаге рассуждения"))).toBe(true);

		// The model sees structure only: keyword-prior scores (bits, P_SA, ΔEV, rho, VOC, m*) are not measurements.
		const renderedV2 = renderCompiledSemanticPrompt(compiledV2);
		expect(renderedV2).toContain("matrix=");
		for (const fakeMetric of ["bits", "P_SA", "ΔEV", "rho=", "VOC=", "m*=", "I="]) {
			expect(renderedV2).not.toContain(fakeMetric);
		}
		for (const clause of compiledV2.clauses) {
			expect(renderedV2).toContain(clause.text);
		}
	});

	it("evaluates recursive efficiency (m*=1) across complex blocks, atomic leaves, and prunes unproductive decompositions", () => {
		const atomicLeaf = compileRecursiveSemanticPrompt("Inspect dag-scheduler.ts and report exported types.");
		const leafEff = evaluateRecursiveEfficiency(atomicLeaf);
		expect(leafEff.metaDepth).toBe(1);
		expect(leafEff.isNetEfficient).toBe(false);
		expect(leafEff.efficiencyRatio).toBeLessThan(1);
		expect(leafEff.childReports).toEqual([]);

		const complexPrompt = Array.from({ length: 8 }, (_, i) => `Implement subsystem module ${i + 1}`).join(". ");
		const complexCompiled = compileRecursiveSemanticPrompt(complexPrompt);
		expect(complexCompiled.efficiency.metaDepth).toBe(1);
		expect(complexCompiled.efficiency.efficiencyRatio).toBeGreaterThan(1);
		expect(complexCompiled.efficiency.isNetEfficient).toBe(true);
		expect(complexCompiled.efficiency.childReports.length).toBe(2);

		// Speculative decomposition of 2 same-phase clauses under high psaThreshold is pruned as net-inefficient
		const twoClauseSamePhase = "Build helper alpha. Build helper beta.";
		const pruned = compileRecursiveSemanticPrompt(twoClauseSamePhase, { psaThreshold: 0.95 });
		expect(pruned.isAtomicLeaf).toBe(true);
		expect(pruned.children).toEqual([]);
		expect(pruned.stoppingReason).toBe("recursive_efficiency_pruned");
		expect(pruned.efficiency.isNetEfficient).toBe(false);

		// Multi-phase coupled sequential chain under high P_SA collapses via recursive_efficiency_gate with deltaEv < 0
		const coupledSequentialChain =
			"Given the existing config file. Implement the parser update. Verify the result with tests.";
		const gated = compileRecursiveSemanticPrompt(coupledSequentialChain, { forceCandidateGeneration: true });
		expect(gated.isAtomicLeaf).toBe(true);
		expect(gated.children).toEqual([]);
		expect(gated.stoppingReason).toBe("recursive_efficiency_gate");
		expect(gated.efficiency.deltaEv).toBeLessThan(0);
		expect(gated.efficiency.shouldRecurse).toBe(false);
	});

	it("evaluates intra-iteration reasoning checkpoints across M1..M4 and keeps routine steps at zero recursion overhead", () => {
		// Routine step -> none_routine_step, shouldRecurse: false, checkpointDirective: ""
		const routine = evaluateReasoningStepCheckpoint({
			assignment: "Given the input config. Update the timeout constant.",
			stepIndex: 1,
			consecutiveErrors: 0,
			feverZone: "green",
			requestsUsed: 1,
			softRequestBudget: 12,
		});
		expect(routine.moment).toBe("none_routine_step");
		expect(routine.shouldRecurse).toBe(false);
		expect(routine.checkpointDirective).toBe("");

		// M1: pre-dispatch overload (>6 clauses or conflicts)
		const overloaded = evaluateReasoningStepCheckpoint({
			assignment: Array.from({ length: 8 }, (_, i) => `Implement requirement ${i + 1}`).join(". "),
			stepIndex: 1,
		});
		expect(overloaded.moment).toBe("M1_pre_dispatch_overload");
		expect(overloaded.shouldRecurse).toBe(true);
		expect(overloaded.checkpointDirective).toContain(
			"# Intra-Iteration Recursive Reasoning Checkpoint [step=1, moment=M1_pre_dispatch_overload",
		);

		// M2: step failure or contradiction
		const failedStep = evaluateReasoningStepCheckpoint({
			assignment: "Given the schema file. Implement the validator function. Verify all unit tests pass.",
			stepIndex: 2,
			consecutiveErrors: 1,
			lastErrorText: "TypeError: expected boolean but got undefined",
		});
		expect(failedStep.moment).toBe("M2_step_failure_or_contradiction");
		expect(failedStep.shouldRecurse).toBe(true);
		expect(failedStep.residualBlock.isAtomicLeaf).toBe(false);
		expect(failedStep.residualBlock.children.length).toBeGreaterThanOrEqual(2);
		expect(failedStep.checkpointDirective).toContain("moment=M2_step_failure_or_contradiction");
		expect(failedStep.checkpointDirective).toContain(
			"Устранить ошибку шага: TypeError: expected boolean but got undefined",
		);

		// M3: uncertainty or buffer overrun + AoT Markovian verifiedClauses contraction
		const overrunStep = evaluateReasoningStepCheckpoint({
			assignment: "Given the workspace root. Update the parser module. Verify with bun test.",
			stepIndex: 3,
			verifiedClauses: ["Given the workspace root"],
			feverZone: "red",
			bufferConsumptionIndex: 1.4,
		});
		expect(overrunStep.moment).toBe("M3_uncertainty_or_buffer_overrun");
		expect(overrunStep.shouldRecurse).toBe(true);
		expect(overrunStep.residualBlock.clauses.some(c => c.text.includes("Given the workspace root"))).toBe(false);
		expect(overrunStep.residualBlock.children.length).toBeGreaterThanOrEqual(2);
		expect(overrunStep.checkpointDirective).toContain("moment=M3_uncertainty_or_buffer_overrun");

		// M4: pre-commit Q.E.D. gate
		const preCommitStep = evaluateReasoningStepCheckpoint({
			assignment: "Implement the feature cleanly. Verify all acceptance tests pass.",
			stepIndex: 4,
			preCommit: true,
		});
		expect(preCommitStep.moment).toBe("M4_pre_commit_qed_gate");
		expect(preCommitStep.shouldRecurse).toBe(true);
		expect(preCommitStep.checkpointDirective).toContain("moment=M4_pre_commit_qed_gate");
	});

	it("strips Intra-Iteration Recursive Reasoning Checkpoint in contractMarkovianUpstreamText and injects it on stressed DAG waves", () => {
		const upstreamWithCheckpoint = [
			"Completed wave 1 analysis.",
			"",
			"# Intra-Iteration Recursive Reasoning Checkpoint [step=1, moment=M3_uncertainty_or_buffer_overrun, rho=1.25x, VOC=+0.120, m*=1]",
			"# Semantic Block Specification [<step-1>]",
			"## 2. Target Outcome (PROVE / Q_post)",
			"- Completed wave 1 analysis.",
		].join("\n");

		expect(contractMarkovianUpstreamText(upstreamWithCheckpoint)).toBe("Completed wave 1 analysis.");

		const stressedContext = appendUpstreamDependencyContext(
			"Given the upstream findings. Synthesize the final architecture. Verify all invariants.",
			[],
			"task",
			{
				waveIndex: 1,
				totalWaves: 2,
				taskIndex: 1,
				isCritical: true,
				totalFloat: 0,
				prunedOptionalRecords: [
					{ name: "ProbeA", agentId: "ProbeA", failed: true, optional: true, errorText: "ProbeA timed out" },
				],
			},
		);
		expect(stressedContext).toContain("# TDAG Adaptation & Set-Based Pruning");
		expect(stressedContext).toContain(
			"# Intra-Iteration Recursive Reasoning Checkpoint [step=2, moment=M2_step_failure_or_contradiction",
		);
	});

	it("compiles YURI_META_RECURSIVE_PROMPT_V2 with step-level recursive efficiency gating and ΔEV_rec metrics", () => {
		const compiled = compileRecursiveSemanticPrompt(YURI_META_RECURSIVE_PROMPT_V2);
		expect(compiled.isAtomicLeaf).toBe(false);
		expect(compiled.children.length).toBe(3);
		expect(compiled.efficiency.shouldRecurse).toBe(true);
		expect(compiled.efficiency.childEfficiencyChecked).toBe(true);
		expect(compiled.efficiency.deltaEv).toBeGreaterThan(0);
		expect(
			compiled.clauses.some(c =>
				c.text.includes(
					"не только для каждого промпта, но и для каждого шага итерации в правильные моменты reasoning рекурсивно как эффективно в конкретном случае (эффективность проверяется также рекурсивно)",
				),
			),
		).toBe(true);

		// ΔEV_rec drives the internal recursion gate above but is a heuristic, so it is not rendered to the model.
		const rendered = renderCompiledSemanticPrompt(compiled);
		expect(rendered).not.toContain("ΔEV_rec");
		expect(rendered).toContain("<1>3");
	});

	it("computes positive ΔEV_rec on decomposable low-P_SA tasks and negative ΔEV_rec on sequential high-P_SA tasks", () => {
		const decomposable = evaluateRecursiveEfficiency({
			pSaParent: 0.28,
			childProbs: [0.75, 0.78, 0.72],
			designMatrix: [
				[1, 0, 0],
				[0, 1, 0],
				[0, 0, 1],
			],
			depth: 0,
		});
		expect(decomposable.deltaEv).toBeGreaterThan(0);
		expect(decomposable.shouldRecurse).toBe(true);
		expect(decomposable.sCoupling).toBe(0);

		const sequentialHighPsa = evaluateRecursiveEfficiency({
			pSaParent: 0.84,
			childProbs: [0.85, 0.85],
			designMatrix: [
				[1, 0],
				[1, 1],
			],
			depth: 1,
		});
		expect(sequentialHighPsa.sCoupling).toBe(1);
		expect(sequentialHighPsa.deltaEv).toBeLessThan(0);
		expect(sequentialHighPsa.shouldRecurse).toBe(false);
	});

	it("detects Tarjan strongly connected components on cyclic vs lower-triangular Suh matrices via findMatrixSccs", () => {
		const lowerTriangular = [
			[1, 0, 0],
			[1, 1, 0],
			[1, 1, 1],
		];
		const dagSccs = findMatrixSccs(lowerTriangular);
		expect(dagSccs.every(scc => scc.length === 1)).toBe(true);

		const cyclicMatrix = [
			[1, 1, 0],
			[1, 1, 0],
			[0, 1, 1],
		];
		const cyclicSccs = findMatrixSccs(cyclicMatrix);
		expect(cyclicSccs.some(scc => scc.length === 2 && scc[0] === 0 && scc[1] === 1)).toBe(true);

		const cyclicEff = evaluateRecursiveEfficiency({
			pSaParent: 0.25,
			childProbs: [0.8, 0.8, 0.8],
			designMatrix: cyclicMatrix,
			depth: 0,
		});
		expect(cyclicEff.shouldRecurse).toBe(false);
	});

	it("contracts completed semantic waves into ASSUME preconditions and updates Q.E.D. quotient via contractCompletedSemanticWave", () => {
		const root = compileRecursiveSemanticPrompt(YURI_META_RECURSIVE_PROMPT_V2);
		expect(root.children.length).toBe(3);

		const afterWave1 = contractCompletedSemanticWave(root, [
			{
				stepId: "<1>1",
				summary: "All harness prompts inventoried and classified.",
				verifiedPostconditions: ["100% prompt coverage"],
			},
			{
				stepId: "<1>2",
				summary: "Hoare-Lamport-Suh block algebra proven.",
			},
		]);
		expect(afterWave1.children.length).toBe(1);
		expect(afterWave1.children[0]?.stepId).toBe("<1>3");
		expect(
			afterWave1.preconditions.some(p =>
				p.includes("ASSUME [Verified <1>1]: All harness prompts inventoried and classified."),
			),
		).toBe(true);
		expect(
			afterWave1.preconditions.some(p =>
				p.includes("ASSUME [Verified <1>2]: Hoare-Lamport-Suh block algebra proven."),
			),
		).toBe(true);
		expect(afterWave1.qedObligation).toContain("(<1>3)");

		const fullyContracted = contractCompletedSemanticWave(afterWave1, [
			{
				stepId: "<1>3",
				summary: "Recursive compiler and step gate implemented.",
			},
		]);
		expect(fullyContracted.children.length).toBe(0);
		expect(fullyContracted.isAtomicLeaf).toBe(true);
		expect(fullyContracted.qedObligation).toContain("ROOT. Q.E.D. Atomic leaf verified directly by oracle.");
	});

	it("evaluates mid-reasoning step recursion across all 4 decisions (prune_completed, continue_atomic, recurse_or_probes, recurse_and_dag)", () => {
		// 1. prune_completed (FlashResearch Gate 5)
		const pruned = evaluateReasoningStepRecursion({
			stepIndex: 1,
			depth: 1,
			currentPromptOrBlock: "Verify final output formatting.",
			goalSatisfaction: 0.95,
			qualityScore: 0.9,
			consecutiveFailures: 0,
			verificationStatus: "confirmed",
		});
		expect(pruned.decision).toBe("prune_completed");
		expect(pruned.spawnTasks).toEqual([]);

		// 2. continue_atomic (Wang anti-overthinking on simple atomic step or maxDepth)
		const atomic = evaluateReasoningStepRecursion({
			stepIndex: 2,
			depth: 1,
			currentPromptOrBlock: "Update single constant in config.ts.",
		});
		expect(atomic.decision).toBe("continue_atomic");
		expect(atomic.spawnTasks).toEqual([]);

		const depthCapped = evaluateReasoningStepRecursion({
			stepIndex: 3,
			depth: MAX_RECURSIVE_PROMPT_DEPTH,
			currentPromptOrBlock: YURI_META_RECURSIVE_PROMPT_V2,
			consecutiveFailures: 2,
		});
		expect(depthCapped.decision).toBe("continue_atomic");
		expect(depthCapped.reason).toBe("max_depth_reached");

		// 3. recurse_or_probes (ADaPT / SPLIT disjunctive ?Probe_1, ?Probe_2 on failure/refutation)
		const orProbes = evaluateReasoningStepRecursion({
			stepIndex: 4,
			depth: 1,
			currentPromptOrBlock: "Resolve deadlock in distributed transaction coordinator.",
			consecutiveFailures: 2,
			verificationStatus: "refuted",
			feverZone: "red",
		});
		expect(orProbes.decision).toBe("recurse_or_probes");
		expect(orProbes.efficiency.deltaEv).toBeGreaterThan(0);
		expect(orProbes.spawnTasks.map(t => t.name)).toEqual(["Probe_1", "Probe_2", "VerifierJoin"]);
		expect(orProbes.spawnTasks[2]?.dependsOn).toEqual(["?Probe_1", "?Probe_2"]);
		expect(orProbes.spawnTasks[2]?.dependsOnMode).toBe("any");

		// 4. recurse_and_dag (AoT / THREAD conjunctive AND-DAG on discovered independent subproblems)
		const andDag = evaluateReasoningStepRecursion({
			stepIndex: 5,
			depth: 1,
			currentPromptOrBlock: "Implement full-stack telemetry pipeline.",
			discoveredSubproblems: [
				"Implement collector ring-buffer in packages/telemetry/collector.ts",
				"Implement exporter batching client in packages/telemetry/exporter.ts",
				"Verify collector and exporter integration tests pass",
			],
		});
		expect(andDag.decision).toBe("recurse_and_dag");
		expect(andDag.efficiency.shouldRecurse).toBe(true);
		expect(andDag.spawnTasks.map(t => t.name)).toEqual(["Block_1", "Block_2", "Block_3", "QEDVerifier"]);
	});

	it("exercises createSubagentRunMonitor steer checkpoint: fires exactly once on 2 tool errors, respects task.recursiveStepGate=false, and skips after yield or abort", async () => {
		const createHarness = (settingsOverrides: Record<string, unknown> = {}) => {
			const steered: Array<{ text: string; options: unknown }> = [];
			let listener: ((event: unknown) => void) | undefined;
			const fakeSession = {
				subscribe: (fn: (event: unknown) => void) => {
					listener = fn;
					return () => {
						listener = undefined;
					};
				},
				sendUserMessage: async (text: string, options?: unknown) => {
					steered.push({ text, options });
				},
				abort: async () => {},
				isAdvisorActive: () => false,
				state: { messages: [] },
			};
			const monitor = createSubagentRunMonitor({
				index: 0,
				id: "SubagentStepTest",
				agent: {
					name: "worker",
					description: "Test worker",
					systemPrompt: "You are a worker.",
					source: "bundled",
				},
				task: "Implement module alpha and verify tests pass.",
				assignment: "Given existing module. Implement module alpha. Verify tests pass.",
				settings: Settings.isolated(settingsOverrides),
				softRequestBudget: 10,
				softRequestBudgetNotice: true,
				maxRuntimeMs: 0,
				completionProbe: false,
			});
			monitor.setActiveSession(fakeSession as never);
			monitor.attach(fakeSession as never);
			return {
				steered,
				monitor,
				emit: (event: unknown) => listener?.(event),
			};
		};

		// 1. When enabled (task.recursivePromptCompiler = true, task.recursiveStepGate = true): 2 consecutive non-yield tool errors send steer exactly once
		const h1 = createHarness({ "task.recursivePromptCompiler": true, "task.recursiveStepGate": true });
		h1.emit({
			type: "tool_execution_end",
			toolCallId: "tc-1",
			toolName: "bash",
			isError: true,
			result: { content: [{ type: "text", text: "Command exited with code 1: syntax error" }] },
		});
		await Promise.resolve();
		expect(h1.steered.length).toBe(0);

		h1.emit({
			type: "tool_execution_end",
			toolCallId: "tc-2",
			toolName: "bash",
			isError: true,
			result: { content: [{ type: "text", text: "Command exited with code 1: missing import" }] },
		});
		await Promise.resolve();
		expect(h1.steered.length).toBe(1);
		expect(h1.steered[0]?.text).toContain("M2_step_failure_or_contradiction");
		expect(h1.steered[0]?.options).toEqual({ deliverAs: "steer", attribution: "agent" });

		// 3rd consecutive error must NOT send a duplicate steer
		h1.emit({
			type: "tool_execution_end",
			toolCallId: "tc-3",
			toolName: "bash",
			isError: true,
			result: { content: [{ type: "text", text: "Command exited with code 1: third error" }] },
		});
		await Promise.resolve();
		expect(h1.steered.length).toBe(1);
		h1.monitor.finish();

		// 2. When task.recursiveStepGate = false: 0 steers sent even after 2 errors AND 50% budget
		const hDisabled = createHarness({ "task.recursiveStepGate": false });
		for (let i = 1; i <= 5; i++) {
			hDisabled.emit({
				type: "message_end",
				message: { role: "assistant", content: [{ type: "text", text: `step ${i}` }] },
			});
			hDisabled.emit({
				type: "tool_execution_end",
				toolCallId: `tc-dis-${i}`,
				toolName: "bash",
				isError: true,
				result: { content: [{ type: "text", text: "Error" }] },
			});
		}
		await Promise.resolve();
		expect(hDisabled.steered.length).toBe(0);
		hDisabled.monitor.finish();

		// Also verify appendUpstreamDependencyContext and formatFeverChartParentAlert respect recursiveStepGateEnabled: false
		const dag = validateTaskBatchDag([
			{ name: "SlowRoot", agent: "builder", task: "Build slow root", solutionSpace: "s" },
			{ name: "Child", agent: "verifier", task: "Verify child", solutionSpace: "s", dependsOn: ["SlowRoot"] },
		]);
		if (typeof dag !== "string") {
			const settled = new Map([
				[
					0,
					{
						name: "SlowRoot",
						agentId: "SlowRoot_1",
						failed: false,
						result: { durationMs: 120_000, output: "Done" } as never,
					},
				],
			]);
			const feverState = recomputeDynamicCriticalChain(dag, settled);
			const alertEnabled = formatFeverChartParentAlert(dag, feverState, { recursiveStepGateEnabled: true });
			const alertDisabled = formatFeverChartParentAlert(dag, feverState, { recursiveStepGateEnabled: false });
			expect(alertEnabled).toContain("evaluateReasoningStepRecursion: recurse_or_probes");
			expect(alertDisabled).not.toContain("evaluateReasoningStepRecursion");

			const ctxDisabled = appendUpstreamDependencyContext(
				"Given input. Implement parser.",
				[{ name: "SlowRoot", agentId: "SlowRoot_1", failed: false }],
				"worker",
				{
					waveIndex: 1,
					totalWaves: 2,
					taskIndex: 1,
					isCritical: true,
					totalFloat: 0,
					feverState,
					autoSurged: true,
					recursiveStepGateEnabled: false,
				},
			);
			expect(ctxDisabled).not.toContain("# Intra-Iteration Recursive Reasoning Checkpoint");
		}

		// 3. After requestAbort: 0 steers sent
		const hAborted = createHarness();
		hAborted.monitor.requestAbort("signal");
		hAborted.emit({
			type: "tool_execution_end",
			toolCallId: "tc-ab-1",
			toolName: "bash",
			isError: true,
			result: { content: [{ type: "text", text: "Err 1" }] },
		});
		hAborted.emit({
			type: "tool_execution_end",
			toolCallId: "tc-ab-2",
			toolName: "bash",
			isError: true,
			result: { content: [{ type: "text", text: "Err 2" }] },
		});
		await Promise.resolve();
		expect(hAborted.steered.length).toBe(0);
		hAborted.monitor.finish();

		// 4. While yield is pending / accepted: 0 steers sent
		const hYield = createHarness();
		hYield.emit({
			type: "tool_execution_start",
			toolCallId: "tc-yield-1",
			toolName: "yield",
			args: { output: "final" },
		});
		hYield.emit({
			type: "tool_execution_end",
			toolCallId: "tc-y-err-1",
			toolName: "bash",
			isError: true,
			result: { content: [{ type: "text", text: "Err 1" }] },
		});
		hYield.emit({
			type: "tool_execution_end",
			toolCallId: "tc-y-err-2",
			toolName: "bash",
			isError: true,
			result: { content: [{ type: "text", text: "Err 2" }] },
		});
		await Promise.resolve();
		expect(hYield.steered.length).toBe(0);
		hYield.monitor.finish();
	});
});
