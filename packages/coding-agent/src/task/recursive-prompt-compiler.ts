import type { TaskItem } from "@oh-my-pi/pi-tui/tools/task";

/**
 * Recursive Semantic Block Decomposition & Fixed-Point Prompt Compiler (RSBD-FPC).
 *
 * Implements the scientifically grounded synthesis of:
 * 1. Hoare (1969) / Meyer (1992) Precondition-Postcondition-Invariant contracts `{P /\ I} S {Q /\ I}`
 *    and Dijkstra (1975) backward Weakest Precondition `wp(S1; S2, R) = wp(S1, wp(S2, R))`.
 * 2. Lamport (1995/2012) hierarchical `<d>k` structured proof/specification trees with terminal `<d>m. Q.E.D.`.
 * 3. Simon (1962) near-decomposability (`Hora` stable subassemblies) & MIL-STD-881F / NASA WBS 100% Rule.
 * 4. Suh (1990/2001) Axiomatic Design: Axiom 1 (Uncoupled diagonal / Decoupled lower-triangular matrix `[A]`)
 *    and Axiom 2 (Information content `I = sum log2(1 / p_i)` minimization).
 * 5. Vasileva (arXiv:2608.12426) compositional half-life cap (`k* <= 6` constraints per leaf block) &
 *    Anand & Chattaraj (arXiv:2608.02639) cognitive-to-emission ordering
 *    (`PRE/REASONING -> GOAL/CONTENT -> SUB-BLOCKS/STRUCTURAL -> INVARIANTS/LEXICAL -> ORACLE/Q.E.D. -> FORMAT`).
 * 6. ADaPT (arXiv:2311.05772) / FlashResearch (arXiv:2510.05145) / Kim et al. (arXiv:2512.08296)
 *    base-case fixed-point stopping gate (`d <= 3`, `P_SA > 0.45` or atomic leaf `k <= 6`).
 */

export const MAX_RECURSIVE_PROMPT_DEPTH = 3;
export const DEFAULT_MAX_LEAF_CONSTRAINTS = 6;

export type SemanticClauseCategory = "precondition" | "postcondition" | "subblock" | "invariant" | "oracle" | "format";

export type DesignMatrixCouplingClass = "uncoupled" | "decoupled" | "coupled";

export interface SemanticClause {
	id: string;
	category: SemanticClauseCategory;
	text: string;
	/** Estimated single-clause compliance probability `p_i` in (0, 1]. */
	estimatedSuccessProb: number;
	/** Suh Information content `log2(1 / p_i)` in bits. */
	informationBits: number;
}

export interface SemanticConflictDiagnostic {
	clauseA: string;
	clauseB: string;
	reason: string;
	resolution: string;
}

export type ReasoningInflectionMoment =
	| "M1_pre_dispatch_overload"
	| "M2_step_failure_or_contradiction"
	| "M3_uncertainty_or_buffer_overrun"
	| "M4_pre_commit_qed_gate"
	| "none_routine_step";

export interface RecursiveEfficiencyMetrics {
	pSaParent: number;
	pDecomp: number;
	sCoupling: number;
	latencySpeedup: number;
	optionGain: number;
	coordCost: number;
	depthDilution: number;
	deltaEv: number;
	childEfficiencyChecked: boolean;
	shouldRecurse: boolean;
	atomicExpectedCost: number;
	decomposedExpectedCost: number;
	efficiencyRatio: number;
	netVocGain: number;
	metaDepth: number;
	isNetEfficient: boolean;
	childReports: RecursiveEfficiencyMetrics[];
}

export type RecursiveEfficiencyReport = RecursiveEfficiencyMetrics;

export interface EvaluateRecursiveEfficiencyParams {
	pSaParent: number;
	childProbs: readonly number[];
	designMatrix: readonly (readonly number[])[];
	depth: number;
	maxDepth?: number;
	maxLeafConstraints?: number;
	psaThreshold?: number;
	isOrBranch?: boolean;
	hasExplicitSubBlocks?: boolean;
	childrenEfficiencyChecked?: boolean;
}

export interface CompletedSubBlockRecord {
	stepId: string;
	summary: string;
	verifiedPostconditions?: string[];
	failed?: boolean;
}

export type ReasoningStepDecision = "prune_completed" | "continue_atomic" | "recurse_or_probes" | "recurse_and_dag";

export interface ReasoningStepState {
	stepIndex: number;
	depth?: number;
	maxDepth?: number;
	currentPromptOrBlock: string | CompiledSemanticBlock;
	completedRecords?: readonly CompletedSubBlockRecord[];
	consecutiveFailures?: number;
	verificationStatus?: "confirmed" | "partial" | "refuted" | "unverified";
	feverZone?: "green" | "yellow" | "red";
	discoveredSubproblems?: readonly string[];
	goalSatisfaction?: number;
	qualityScore?: number;
}

export interface ReasoningStepRecursionPlan {
	stepIndex: number;
	depth: number;
	decision: ReasoningStepDecision;
	reason: string;
	contractedBlock: CompiledSemanticBlock;
	efficiency: RecursiveEfficiencyMetrics;
	spawnTasks: TaskItem[];
}

export interface ReasoningStepCheckpointInput {
	assignment: string;
	stepIndex: number;
	depth?: number;
	consecutiveErrors?: number;
	lastErrorText?: string;
	verifiedClauses?: readonly string[];
	requestsUsed?: number;
	softRequestBudget?: number;
	feverZone?: "green" | "yellow" | "red";
	bufferConsumptionIndex?: number;
	preCommit?: boolean;
	maxDepth?: number;
	maxLeafConstraints?: number;
	psaThreshold?: number;
}

export interface ReasoningStepCheckpointResult {
	moment: ReasoningInflectionMoment;
	shouldRecurse: boolean;
	efficiency: RecursiveEfficiencyReport;
	residualBlock: CompiledSemanticBlock;
	checkpointDirective: string;
}

export interface CompiledSemanticBlock {
	/** Lamport hierarchical step label, e.g. `<1>1`, `<2>1`, or `ROOT`. */
	stepId: string;
	/** Recursion depth `d` in `0..MAX_RECURSIVE_PROMPT_DEPTH`. */
	depth: number;
	/** Raw source slice for this block. */
	rawText: string;
	/** Preconditions / inputs / scope (`P_pre`). */
	preconditions: string[];
	/** Target outcome / postcondition (`Q_post`). */
	postconditions: string[];
	/** Sub-block / decomposition directives (`Children` directives in parent). */
	subblockDirectives: string[];
	/** Preserved invariants / write-frame / safety boundaries (`I_inv`). */
	invariants: string[];
	/** Executable verification checks / acceptance criteria (`V_oracle`). */
	oracles: string[];
	/** Output format / schema constraints. */
	formatConstraints: string[];
	/** Classified atomic clauses in cognitive-to-emission order (1-to-1 partition of input clauses). */
	clauses: SemanticClause[];
	/** Detected pairwise constraint conflicts (`DEDUCE` / `arXiv:2608.02639`). */
	conflicts: SemanticConflictDiagnostic[];
	/** Suh Axiom 1 classification of child sub-blocks (`uncoupled` diagonal, `decoupled` lower-triangular, `coupled` cyclic). */
	designMatrixClass: DesignMatrixCouplingClass;
	/** Lower-triangular / adjacency dependency matrix `[A]` among `children` (`A[i][j] = 1` if child `i` depends on `j`). */
	designMatrix: number[][];
	/** Total Suh Information Content `I = sum log2(1 / p_i)` in bits. */
	informationBits: number;
	/** Estimated single-agent base-case solve probability `P_SA = 2^(-I)`. */
	estimatedSingleAgentProb: number;
	/** True when the block reached fixed-point termination (`ADaPT` / `45%` gate / `d == d_max`). */
	isAtomicLeaf: boolean;
	/** Reason the recursion stopped or branched at this node. */
	stoppingReason:
		| "atomic_leaf_constraints"
		| "psa_above_threshold"
		| "max_depth_reached"
		| "recursive_efficiency_pruned"
		| "recursive_efficiency_gate"
		| "decomposed_into_subblocks";
	/** Recursive child blocks (`<d+1>1 .. <d+1>k`). Empty when `isAtomicLeaf` is true. */
	children: CompiledSemanticBlock[];
	/** Terminal Lamport `<d>(k+1). Q.E.D.` sufficiency obligation closing `children`. */
	qedObligation: string;
	/** Russell-Wefald bounded metareasoning & VOC efficiency evaluation (`\Delta EV_rec`, `m* = 1`). */
	efficiency: RecursiveEfficiencyMetrics;
}

export interface RecursiveCompileOptions {
	maxDepth?: number;
	maxLeafConstraints?: number;
	/** Minimum single-agent probability threshold `P_SA*` above which sequential blocks do not decompose (default `0.45`). */
	psaThreshold?: number;
	stepPrefix?: string;
	depth?: number;
	forceCandidateGeneration?: boolean;
}

export interface CompileSemanticDagOptions {
	defaultAgent?: string;
	includeVerifier?: boolean;
}

export interface HarnessPromptAuditEntry {
	id: string;
	clauseCount: number;
	conservedCount: number;
	informationBits: number;
	designMatrixClass: DesignMatrixCouplingClass;
	conflicts: SemanticConflictDiagnostic[];
	conservedExact: boolean;
}

export interface HarnessPromptCatalogReport {
	totalPrompts: number;
	conservedPrompts: number;
	conflictCount: number;
	entries: HarnessPromptAuditEntry[];
}

function round4(value: number): number {
	return Math.round(value * 10000) / 10000;
}

/**
 * Extract top-level balanced multiline quoted sub-blocks (`"...\n...\n"`) using a
 * balanced stack so nested multi-level quotes (`level1 -> level2 -> level3`) are
 * preserved inside their outer block for deeper recursion levels rather than pairing
 * an outer opener with an inner opener.
 */
export function extractEmbeddedSubBlocks(rawPrompt: string): {
	cleanedMainText: string;
	extractedSubBlocks: string[];
} {
	const rawLines = rawPrompt.split(/\r?\n/);
	const rawPrevNonEmptyTrimmed = (endIdx: number): string => {
		for (let k = endIdx; k >= 0; k--) {
			const trimmed = rawLines[k]!.trim();
			if (trimmed.length > 0) return trimmed;
		}
		return "";
	};

	const rawNextNonEmptyTrimmed = (startIdx: number): string => {
		for (let k = startIdx; k < rawLines.length; k++) {
			const trimmed = rawLines[k]!.trim();
			if (trimmed.length > 0) return trimmed;
		}
		return "";
	};

	// Strip decorative standalone markdown code fences (`^\s*```\s*$`) that wrap quote delimiters
	const lines = rawLines.filter((line, idx) => {
		if (!/^\s*```\s*$/.test(line)) return true;
		const prev = rawPrevNonEmptyTrimmed(idx - 1);
		const next = rawNextNonEmptyTrimmed(idx + 1);
		const prevIsQuote = prev === '"' || (/\S[ \t]*"$/.test(prev) && !prev.endsWith('""')) || /^"[ \t]*\S/.test(prev);
		const nextIsQuote = next === '"' || (/\S[ \t]*"$/.test(next) && !next.endsWith('""')) || /^"[ \t]*\S/.test(next);
		return !(prevIsQuote || nextIsQuote);
	});

	const extracted: string[] = [];
	const mainLines: string[] = [];
	let depth = 0;
	let currentBlockLines: string[] = [];

	// Inline quote-line patterns to avoid one-line wrapper helpers
	const nextNonEmptyLine = (startIdx: number): string => {
		for (let k = startIdx; k < lines.length; k++) {
			const trimmed = lines[k]!.trim();
			if (trimmed.length > 0) return lines[k]!;
		}
		return "";
	};

	const prevNonEmptyTrimmed = (endIdx: number): string => {
		for (let k = endIdx; k >= 0; k--) {
			const trimmed = lines[k]!.trim();
			if (trimmed.length > 0) return trimmed;
		}
		return "";
	};

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		if (/^\s*"\s*$/.test(line)) {
			const nextLine = nextNonEmptyLine(i + 1);
			const prevTrimmed = prevNonEmptyTrimmed(i - 1);
			const nextIsClosingQuote = /^\s*"\s*$/.test(nextLine);
			const prevSuggestsOpen =
				/[:«]|(?:\b(?:for|that|which|where|block|level|quote|для|который|блока)\b)\s*$/iu.test(prevTrimmed);
			if (depth === 0 || (prevSuggestsOpen && !nextIsClosingQuote)) {
				// Opening a quote level
				if (depth > 0) {
					currentBlockLines.push(line);
				}
				depth += 1;
			} else {
				// Closing a quote level
				depth -= 1;
				if (depth === 0) {
					const inner = currentBlockLines.join("\n").trim();
					currentBlockLines = [];
					if (inner.length >= 4) {
						extracted.push(inner);
						const placeholder = `[#${extracted.length}]`;
						if (mainLines.length > 0) {
							mainLines[mainLines.length - 1] = `${mainLines[mainLines.length - 1]!.trimEnd()} ${placeholder}`;
						} else {
							mainLines.push(placeholder);
						}
					}
				} else {
					currentBlockLines.push(line);
				}
			}
			continue;
		}

		if (/\S[ \t]*"\s*$/.test(line) && !/""\s*$/.test(line)) {
			const prefix = line.replace(/"\s*$/, "").trimEnd();
			if (depth === 0) {
				if (prefix) mainLines.push(prefix);
			} else {
				currentBlockLines.push(line);
			}
			depth += 1;
			continue;
		}

		if (depth > 0 && /^\s*"[ \t]*\S/.test(line)) {
			const suffix = line.replace(/^\s*"\s*/, "").trim();
			depth -= 1;
			if (depth === 0) {
				const inner = currentBlockLines.join("\n").trim();
				currentBlockLines = [];
				if (inner.length >= 4) {
					extracted.push(inner);
					const placeholder = `[#${extracted.length}]`;
					if (mainLines.length > 0) {
						mainLines[mainLines.length - 1] = `${mainLines[mainLines.length - 1]!.trimEnd()} ${placeholder}`;
					} else {
						mainLines.push(placeholder);
					}
				}
				if (suffix) mainLines.push(suffix);
			} else {
				currentBlockLines.push(line);
			}
			continue;
		}

		if (depth > 0) {
			currentBlockLines.push(line);
		} else {
			mainLines.push(line);
		}
	}

	// If an unclosed quote remained at EOF, flush its lines back to mainLines
	if (currentBlockLines.length > 0) {
		mainLines.push(...currentBlockLines);
	}

	const cleanedMainText =
		extracted.length > 0 || lines.length < rawLines.length ? mainLines.join("\n").trim() : rawPrompt.trim();
	return { cleanedMainText, extractedSubBlocks: extracted };
}

/**
 * Split a prompt or block into atomic semantic clauses while protecting:
 * 1. Fenced code blocks (```` ```...``` ````),
 * 2. Inline code spans (`` `...` ``), and
 * 3. Formal proof tokens (`Q.E.D.`, `<d>k.`, `e.g.`, `i.e.`)
 * so no clause is ever split mid-code-span or mid-abbreviation.
 */
export function splitIntoAtomicClauses(text: string): string[] {
	const trimmed = text.trim();
	if (!trimmed) return [];

	const protectedSpans: string[] = [];
	const maskSpan = (span: string): string => {
		const idx = protectedSpans.length;
		protectedSpans.push(span);
		return `__PROTECTED_SPAN_${idx}__`;
	};

	const masked = trimmed
		.replace(/```[\s\S]*?```/g, maskSpan)
		.replace(/`[^`\n]+`/g, maskSpan)
		.replace(/\b(?:Q\.E\.D\.|e\.g\.|i\.e\.|vs\.|cf\.|et\s+al\.)/gi, maskSpan)
		.replace(/<\d+>\d+\.(?=\s*Q\.E\.D\.|\s+[a-zа-яё])/gi, maskSpan);

	const unwrappedLines: string[] = [];
	for (const rawLine of masked.split(/\r?\n/)) {
		const hasGutter = /^\s*[▎│]/.test(rawLine);
		const cleanedLine = rawLine.replace(/^\s*[▎│]\s*/, "").trim();
		if (!cleanedLine) continue;
		const prev = unwrappedLines[unwrappedLines.length - 1];
		const isListItemOrHeader = /^(?:[-*•]|\d+[.)]|#|\/\/)/.test(cleanedLine);
		if (hasGutter && prev && !/[.!?।:;]$/.test(prev) && !isListItemOrHeader) {
			unwrappedLines[unwrappedLines.length - 1] = `${prev} ${cleanedLine}`;
		} else {
			unwrappedLines.push(cleanedLine);
		}
	}

	const rawLines = unwrappedLines
		.join("\n")
		.split(/\n+|(?<=[.!?।])\s+(?=[A-ZА-ЯЁ0-9#\-*•/])/u)
		.flatMap(line => line.split(/\s*;\s*(?=[A-ZА-ЯЁa-zа-яё])/u))
		.map(s => s.replace(/^[-*•,]\s+|\d+[.)]\s+|^\/\/\s*/u, "").trim())
		.filter(s => s.length >= 2);

	const seen = new Set<string>();
	const restored: string[] = [];
	for (const line of rawLines) {
		const unmasked = line
			.replace(/__PROTECTED_SPAN_(\d+)__/g, (_, idxStr: string) => protectedSpans[Number(idxStr)] ?? "")
			.trim();
		if (unmasked && !seen.has(unmasked)) {
			seen.add(unmasked);
			restored.push(unmasked);
		}
	}
	return restored;
}

/**
 * Classify a clause into one of the 6 cognitive-to-emission categories
 * (`Anand & Chattaraj arXiv:2608.02639` + `Hoare 1969`) using strict Unicode word boundaries.
 */
export function classifySemanticClause(clauseText: string): {
	category: SemanticClauseCategory;
	estimatedSuccessProb: number;
} {
	const lower = clauseText.toLowerCase();

	// 1. Invariant / Guard / Boundary (`I_inv`) — checked first so negative guards ("do not call any tools", "never modify") are never misclassified
	if (
		/(?:^|[^\p{L}\p{N}_])(?:never|must\s+not|do\s+not|don't|without|preserve|invariant|guard|boundary|read-only|isolated|avoid|нельзя|запрещено|запрещается|не\s+меняй|не\s+менять|без\s+изменений|сохраняй|инвариант)(?=$|[^\p{L}\p{N}_])/iu.test(
			lower,
		)
	) {
		return { category: "invariant", estimatedSuccessProb: 0.91 };
	}

	// 2. Format / Lexical / Schema (`C_syn`)
	if (
		/(?:^|[^\p{L}\p{N}_])(?:json|schema|format|markdown|table|mermaid|svg|outputschema|reply\s+only\s+with|print\s+only|формат|таблиц[ауеы]|схем[ауеы])(?=$|[^\p{L}\p{N}_])/iu.test(
			lower,
		) ||
		/(?:^|[^\p{L}\p{N}_])\d+\s*(?:words|lines|sentences|bullets|слов|строк|пунктов)(?=$|[^\p{L}\p{N}_])/iu.test(lower)
	) {
		const isLengthCount =
			/(?:^|[^\p{L}\p{N}_])\d+\s*(?:words|lines|sentences|bullets|слов|строк|пунктов)(?=$|[^\p{L}\p{N}_])/iu.test(
				lower,
			);
		return { category: "format", estimatedSuccessProb: isLengthCount ? 0.84 : 0.93 };
	}

	// 3. Oracle / Verification / Acceptance (`V_oracle`) — strict imperative/noun forms so adjectives like "научно доказанный" stay in Goal/Postcondition
	if (
		/(?:^|[^\p{L}\p{N}_])(?:verify|verification|test|tests|assert|check|checks|prove|oracle|acceptance|validate|q\.e\.d\.|проверь|проверить|проверка|верифицируй|верификация|тест|тесты|тестами|приёмка|критерий\s+приёмки|оракул)(?=$|[^\p{L}\p{N}_])/iu.test(
			lower,
		)
	) {
		return { category: "oracle", estimatedSuccessProb: 0.94 };
	}

	// 4. Precondition / Context / Scope (`P_pre`)
	if (
		/(?:^|[^\p{L}\p{N}_])(?:given|when|where|for\s+each|for\s+every|context|input|inputs|assume|assuming|при\s+условии|для\s+каждого|для\s+всех|контекст|вход|входные\s+данные|учитывая|с\s+учетом|с\s+учётом|в\s+harness)(?=$|[^\p{L}\p{N}_])/iu.test(
			lower,
		)
	) {
		return { category: "precondition", estimatedSuccessProb: 0.95 };
	}

	// 5. Sub-block / Recursive / Decomposition (`Children`)
	if (
		/(?:^|[^\p{L}\p{N}_])(?:recurs[\p{L}\p{N}_]*|decompos[\p{L}\p{N}_]*|sub-?blocks?|subagents?|waves?|branches|рекурси[\p{L}\p{N}_]*|декомпозиц[\p{L}\p{N}_]*|подблок[\p{L}\p{N}_]*|разлож[\p{L}\p{N}_]*)(?=$|[^\p{L}\p{N}_])/iu.test(
			lower,
		)
	) {
		return { category: "subblock", estimatedSuccessProb: 0.88 };
	}

	// 6. Default: Postcondition / Goal / Core Action (`Q_post`)
	return { category: "postcondition", estimatedSuccessProb: 0.92 };
}

/**
 * Detect pairwise constraint conflicts (`DEDUCE arXiv:2608.25894` & `arXiv:2608.02639`).
 */
export function detectSemanticConflicts(clauses: readonly SemanticClause[]): SemanticConflictDiagnostic[] {
	const conflicts: SemanticConflictDiagnostic[] = [];
	const texts = clauses.map(c => ({ id: c.id, lower: c.text.toLowerCase(), raw: c.text }));
	if (texts.some(t => t.lower.includes("precedence resolution [deduce]"))) {
		return [];
	}
	const readOnlyClause = texts.find(t =>
		/(?:^|[^\p{L}\p{N}_])(?:read-only|do\s+not\s+modify|change\s+no\s+files|не\s+менять\s+файлы|только\s+чтение)(?=$|[^\p{L}\p{N}_])/iu.test(
			t.lower,
		),
	);
	const mutatingClause = texts.find(t =>
		/(?:^|[^\p{L}\p{N}_])(?:implement|write|edit|patch|modify|create\s+file|имплементируй|реализуй|исправь\s+в\s+коде|запиши\s+файл)(?=$|[^\p{L}\p{N}_])/iu.test(
			t.lower,
		),
	);
	if (readOnlyClause && mutatingClause && readOnlyClause.id !== mutatingClause.id) {
		conflicts.push({
			clauseA: readOnlyClause.id,
			clauseB: mutatingClause.id,
			reason: "Read-only boundary conflicts with mutating implementation directive.",
			resolution:
				"When read-only guard applies to shared/protected resources, restrict writes strictly to authorized target files.",
		});
	}

	const jsonOnlyClause = texts.find(t =>
		/(?:^|[^\p{L}\p{N}_])(?:only\s+valid\s+json|json\s+only|strictly\s+json|только\s+json)(?=$|[^\p{L}\p{N}_])/iu.test(
			t.lower,
		),
	);
	const proseHeadingClause = texts.find(t =>
		/(?:^|[^\p{L}\p{N}_])(?:markdown\s+section|prose\s+header|bullet\s+list\s+outside\s+json|маркдаун\s+секц[\p{L}\p{N}_]*)(?=$|[^\p{L}\p{N}_])/iu.test(
			t.lower,
		),
	);
	if (jsonOnlyClause && proseHeadingClause && jsonOnlyClause.id !== proseHeadingClause.id) {
		conflicts.push({
			clauseA: jsonOnlyClause.id,
			clauseB: proseHeadingClause.id,
			reason:
				"Strict JSON-only output format conflicts with free-form Markdown section requirement (arXiv:2608.02639 Pair F1).",
			resolution: "Prioritize valid JSON wire format (`F1`) and embed structured sections as JSON keys.",
		});
	}

	return conflicts;
}

const CATEGORY_ORDER: Record<SemanticClauseCategory, number> = {
	precondition: 0,
	postcondition: 1,
	subblock: 2,
	invariant: 3,
	oracle: 4,
	format: 5,
};

/**
 * Compute Suh's Axiomatic Design dependency matrix `[A]` and coupling classification
 * across child semantic blocks.
 */
export function findMatrixSccs(matrix: readonly (readonly number[])[]): number[][] {
	const n = matrix.length;
	if (n === 0) return [];

	let nextIndex = 0;
	const indices = Array.from({ length: n }, () => -1);
	const lowlink = Array.from({ length: n }, () => -1);
	const onStack = Array.from({ length: n }, () => false);
	const stack: number[] = [];
	const sccs: number[][] = [];

	const strongConnect = (v: number): void => {
		indices[v] = nextIndex;
		lowlink[v] = nextIndex;
		nextIndex += 1;
		stack.push(v);
		onStack[v] = true;

		const row = matrix[v] ?? [];
		for (let w = 0; w < n; w++) {
			if (w === v || (row[w] ?? 0) === 0) continue;
			if (indices[w] === -1) {
				strongConnect(w);
				lowlink[v] = Math.min(lowlink[v]!, lowlink[w]!);
			} else if (onStack[w]) {
				lowlink[v] = Math.min(lowlink[v]!, indices[w]!);
			}
		}

		if (lowlink[v] === indices[v]) {
			const component: number[] = [];
			while (stack.length > 0) {
				const w = stack.pop()!;
				onStack[w] = false;
				component.push(w);
				if (w === v) break;
			}
			component.sort((a, b) => a - b);
			sccs.push(component);
		}
	};

	for (let v = 0; v < n; v++) {
		if (indices[v] === -1) {
			strongConnect(v);
		}
	}

	return sccs;
}

export function analyzeDesignMatrix(children: readonly CompiledSemanticBlock[]): {
	designMatrix: number[][];
	designMatrixClass: DesignMatrixCouplingClass;
} {
	const m = children.length;
	if (m === 0) {
		return { designMatrix: [], designMatrixClass: "uncoupled" };
	}
	const matrix: number[][] = Array.from({ length: m }, (_, i) =>
		Array.from({ length: m }, (__, j) => (i === j ? 1 : 0)),
	);

	for (let i = 0; i < m; i++) {
		const childI = children[i]!;
		const iHasImplOrVerify = childI.clauses.some(
			c =>
				c.category === "oracle" ||
				c.category === "subblock" ||
				/(?:^|[^\p{L}\p{N}_])(?:implement|build|integrate|verify|test|имплементир[\p{L}\p{N}_]*|реализ[\p{L}\p{N}_]*|провер[\p{L}\p{N}_]*|собер[\p{L}\p{N}_]*|рекурси[\p{L}\p{N}_]*)(?=$|[^\p{L}\p{N}_])/iu.test(
					c.text,
				),
		);
		for (let j = 0; j < i; j++) {
			const childJ = children[j]!;
			const jHasSpecOrPre = childJ.clauses.some(
				c =>
					c.category === "precondition" ||
					/(?:^|[^\p{L}\p{N}_])(?:research|investigate|design|select|define|given|исследуй[\p{L}\p{N}_]*|выбрать|спроектир[\p{L}\p{N}_]*|получит[\p{L}\p{N}_]*|для\s+каждого)(?=$|[^\p{L}\p{N}_])/iu.test(
						c.text,
					),
			);
			const iRefsJExplicitly =
				childI.rawText.includes(childJ.stepId) ||
				childI.rawText.includes(`[#${j + 1}]`) ||
				childI.rawText.includes(`Block_${j + 1}`) ||
				childI.rawText.includes(`Block ${j + 1}`);
			if ((iHasImplOrVerify && jHasSpecOrPre) || iRefsJExplicitly) {
				matrix[i]![j] = 1;
			}
			const jRefsIExplicitly =
				childJ.rawText.includes(childI.stepId) ||
				childJ.rawText.includes(`[#${i + 1}]`) ||
				childJ.rawText.includes(`Block_${i + 1}`) ||
				childJ.rawText.includes(`Block ${i + 1}`);
			const bothMutuallyCoupled =
				/\b(?:mutually\s+coupled|cyclic\s+dependency|bidirectional\s+coupling)\b/i.test(childI.rawText) &&
				/\b(?:mutually\s+coupled|cyclic\s+dependency|bidirectional\s+coupling)\b/i.test(childJ.rawText);
			if (jRefsIExplicitly || bothMutuallyCoupled) {
				matrix[j]![i] = 1;
				if (bothMutuallyCoupled) {
					matrix[i]![j] = 1;
				}
			}
		}
	}

	let hasLowerOffDiagonal = false;
	let hasUpperOffDiagonal = false;
	for (let i = 0; i < m; i++) {
		for (let j = 0; j < m; j++) {
			if (i > j && matrix[i]![j] !== 0) hasLowerOffDiagonal = true;
			if (i < j && matrix[i]![j] !== 0) hasUpperOffDiagonal = true;
		}
	}
	const sccs = findMatrixSccs(matrix);
	const hasCycle = hasUpperOffDiagonal || sccs.some(scc => scc.length > 1);

	const designMatrixClass: DesignMatrixCouplingClass = hasCycle
		? "coupled"
		: hasLowerOffDiagonal
			? "decoupled"
			: "uncoupled";

	return { designMatrix: matrix, designMatrixClass };
}

/** Sentence end already present: terminal punctuation, optionally followed by closing quotes or brackets. */
const CLAUSE_TERMINATED_RE = /[.!?।…:;]["'”’»)\]}]*$/u;
/** `splitIntoAtomicClauses` breaks on whitespace only after a bare `[.!?।]` and before one of these starts. */
const CLAUSE_SPLITS_AFTER_RE = /[.!?।]$/u;
const CLAUSE_SPLITS_BEFORE_RE = /^[A-ZА-ЯЁ0-9#\-*•/]/u;

/**
 * Rejoin atomic clauses into the text of a child block. Clauses keep their own terminal punctuation, so a `.`
 * is added only to a clause without one; joining with a bare `". "` stacked a dot per nesting level (`A.` →
 * `A..` → `A...`) in every subagent prompt. The separator is a space where `splitIntoAtomicClauses` splits
 * again and a newline elsewhere, so the child re-parses into the clauses it was given. A clause ending in `"`
 * keeps a space: a line ending in `"` would read as a quote delimiter to `extractEmbeddedSubBlocks`.
 */
function joinAtomicClauses(clauses: readonly string[]): string {
	let joined = "";
	for (const raw of clauses) {
		const clause = raw.trim();
		if (!clause) continue;
		if (joined) {
			if (!CLAUSE_TERMINATED_RE.test(joined)) joined += ".";
			const splitsOnSpace = CLAUSE_SPLITS_AFTER_RE.test(joined) && CLAUSE_SPLITS_BEFORE_RE.test(clause);
			joined += splitsOnSpace || joined.endsWith('"') ? " " : "\n";
		}
		joined += clause;
	}
	return joined;
}

/**
 * Chunk an array of clause strings so no resulting group exceeds `maxChunkSize` (`<= 6`).
 */
function chunkClauseGroup(clauses: readonly string[], maxChunkSize: number): string[] {
	if (clauses.length === 0) return [];
	if (clauses.length <= maxChunkSize) return [joinAtomicClauses(clauses)];
	const chunks: string[] = [];
	for (let i = 0; i < clauses.length; i += maxChunkSize) {
		chunks.push(joinAtomicClauses(clauses.slice(i, i + maxChunkSize)));
	}
	return chunks;
}

function computeClosedFormEfficiencyMetrics(
	params: EvaluateRecursiveEfficiencyParams,
): Omit<
	RecursiveEfficiencyMetrics,
	| "atomicExpectedCost"
	| "decomposedExpectedCost"
	| "efficiencyRatio"
	| "netVocGain"
	| "metaDepth"
	| "isNetEfficient"
	| "childReports"
> {
	const maxDepth = params.maxDepth ?? MAX_RECURSIVE_PROMPT_DEPTH;
	const psaThreshold = params.psaThreshold ?? 0.45;
	const m = params.childProbs.length;
	const childEfficiencyChecked = params.childrenEfficiencyChecked ?? true;

	if (params.depth >= maxDepth || m === 0) {
		return {
			pSaParent: round4(params.pSaParent),
			pDecomp: round4(params.pSaParent),
			sCoupling: 0,
			latencySpeedup: 1,
			optionGain: 0,
			coordCost: 0,
			depthDilution: params.depth >= maxDepth ? 0.25 : 0,
			deltaEv: -1,
			childEfficiencyChecked,
			shouldRecurse: false,
		};
	}

	let offDiag = 0;
	let upperDiag = 0;
	for (let i = 0; i < m; i++) {
		const row = params.designMatrix[i] ?? [];
		for (let j = 0; j < m; j++) {
			if (i !== j && (row[j] ?? 0) !== 0) {
				offDiag += 1;
				if (j > i) upperDiag += 1;
			}
		}
	}
	const sccs = findMatrixSccs(params.designMatrix);
	if (sccs.some(scc => scc.length > 1)) {
		upperDiag = Math.max(upperDiag, 1);
	}

	const maxDagEdges = Math.max(1, (m * (m - 1)) / 2);
	const sCoupling = m <= 1 ? 0 : round4(Math.min(1, offDiag / maxDagEdges));

	let pDecompRaw: number;
	if (params.isOrBranch) {
		const failProd = params.childProbs.reduce((prod, p) => prod * (1 - 0.95 * p), 1);
		pDecompRaw = 1 - failProd;
	} else {
		const repairFactor = 0.72 * (1 - 0.5 * sCoupling);
		pDecompRaw = params.childProbs.reduce((prod, p) => {
			const repaired = 1 - (1 - p) * (1 - repairFactor);
			return prod * repaired;
		}, 1);
	}

	const parallelFraction = 1 - sCoupling;
	const latencySpeedup = round4(1 / (sCoupling + parallelFraction / Math.max(1, m) + 0.06 * m));
	const latencyGain = Math.max(-0.25, 0.15 * (latencySpeedup - 1));
	const optionGain = round4(0.06 * (Math.sqrt(m) - 1) * parallelFraction);
	const coordCost = round4(
		0.035 * Math.pow(m, 1.35) +
			(params.pSaParent > psaThreshold && !params.hasExplicitSubBlocks ? 0.28 * sCoupling : 0.04 * sCoupling),
	);
	const depthDilution = params.depth <= 1 ? 0 : params.depth === 2 ? 0.08 : 0.25;
	const deltaEv = round4(pDecompRaw - params.pSaParent + latencyGain + optionGain - coordCost - depthDilution);
	const shouldRecurse =
		(deltaEv > 0 || (Boolean(params.hasExplicitSubBlocks) && params.depth < maxDepth)) && upperDiag === 0;

	return {
		pSaParent: round4(params.pSaParent),
		pDecomp: round4(pDecompRaw),
		sCoupling,
		latencySpeedup,
		optionGain,
		coordCost,
		depthDilution,
		deltaEv,
		childEfficiencyChecked,
		shouldRecurse,
	};
}

/**
 * Evaluate Russell-Wefald (`1991`) / Bates-Siskind (`2026`) / Kim et al. (`2025`) / SPLIT (`2026`)
 * Recursive Expected-Value Efficiency Gate (`\Delta EV_rec(B, d)`, `m* = 1`).
 */
export function evaluateRecursiveEfficiency(params: EvaluateRecursiveEfficiencyParams): RecursiveEfficiencyMetrics;
export function evaluateRecursiveEfficiency(
	block: CompiledSemanticBlock,
	hasExplicitEmbeddedSubBlocks?: boolean,
	options?: RecursiveCompileOptions,
): RecursiveEfficiencyMetrics;
export function evaluateRecursiveEfficiency(
	input: EvaluateRecursiveEfficiencyParams | CompiledSemanticBlock,
	hasExplicitEmbeddedSubBlocks = false,
	options?: RecursiveCompileOptions,
): RecursiveEfficiencyMetrics {
	if ("childProbs" in input) {
		const closed = computeClosedFormEfficiencyMetrics(input);
		const atomicExpectedCost = round4(1 / Math.max(closed.pSaParent, 0.02));
		const decomposedExpectedCost =
			input.childProbs.length === 0
				? round4(atomicExpectedCost + 1.25)
				: round4(atomicExpectedCost / Math.max(closed.latencySpeedup, 0.25));
		const efficiencyRatio = round4(atomicExpectedCost / Math.max(decomposedExpectedCost, 0.05));
		const netVocGain = round4(closed.pDecomp - closed.pSaParent - 0.0001);
		return {
			...closed,
			atomicExpectedCost,
			decomposedExpectedCost,
			efficiencyRatio,
			netVocGain,
			metaDepth: 1,
			isNetEfficient: closed.shouldRecurse,
			childReports: [],
		};
	}

	const block = input;
	const childReports = block.children.map(c => c.efficiency ?? evaluateRecursiveEfficiency(c, false, options));
	const closed = computeClosedFormEfficiencyMetrics({
		pSaParent: block.estimatedSingleAgentProb,
		childProbs: block.children.map(c => c.estimatedSingleAgentProb),
		designMatrix: block.designMatrix,
		depth: block.depth,
		maxDepth: options?.maxDepth,
		psaThreshold: options?.psaThreshold,
		maxLeafConstraints: options?.maxLeafConstraints,
		hasExplicitSubBlocks: hasExplicitEmbeddedSubBlocks,
		childrenEfficiencyChecked: block.children.every(c => c.efficiency?.childEfficiencyChecked || c.isAtomicLeaf),
	});
	const atomicExpectedCost = round4(1 / Math.max(block.estimatedSingleAgentProb, 0.02));

	if (block.children.length === 0) {
		const decomposedExpectedCost = round4(atomicExpectedCost + 1.25);
		const efficiencyRatio = round4(atomicExpectedCost / decomposedExpectedCost);
		const netVocGain = round4(0 - 0.0001);
		return {
			...closed,
			atomicExpectedCost,
			decomposedExpectedCost,
			efficiencyRatio,
			netVocGain,
			metaDepth: 1,
			isNetEfficient: false,
			childReports: [],
		};
	}

	const m = block.children.length;
	const childCost = childReports.map(r => 0.65 * r.atomicExpectedCost);
	const dp = Array.from<number>({ length: m }).fill(0);
	for (let i = 0; i < m; i++) {
		let maxPred = 0;
		const row = block.designMatrix[i] ?? [];
		for (let j = 0; j < i; j++) {
			if (row[j] === 1 && dp[j]! > maxPred) {
				maxPred = dp[j]!;
			}
		}
		dp[i] = childCost[i]! + maxPred;
	}
	const cpCost = Math.max(...dp);
	const overhead = 0.35 + 0.15 * m;
	const decomposedExpectedCost = round4(cpCost + overhead);
	const efficiencyRatio = round4(atomicExpectedCost / Math.max(decomposedExpectedCost, 0.05));
	const decomposedProb = Math.min(
		0.99,
		Math.pow(
			Math.max(...block.children.map(c => c.estimatedSingleAgentProb), 0.5),
			Math.max(1, block.designMatrixClass === "uncoupled" ? 1 : Math.ceil(m / 2)),
		),
	);
	const netVocGain = round4(decomposedProb - block.estimatedSingleAgentProb - 0.0001);
	const maxLeaf = options?.maxLeafConstraints ?? DEFAULT_MAX_LEAF_CONSTRAINTS;
	const isNetEfficient =
		hasExplicitEmbeddedSubBlocks ||
		block.clauses.length > maxLeaf ||
		block.conflicts.length > 0 ||
		efficiencyRatio > 1.0 ||
		netVocGain > 0;

	return {
		...closed,
		shouldRecurse: closed.shouldRecurse && isNetEfficient,
		atomicExpectedCost,
		decomposedExpectedCost,
		efficiencyRatio,
		netVocGain,
		metaDepth: 1,
		isNetEfficient,
		childReports,
	};
}

/**
 * Compile an arbitrary prompt (including messy, underspecified, or self-referential recursive prompts)
 * into a hierarchy of logically and mathematically well-formed Hoare-Lamport Semantic Blocks (`RSBD-FPC`),
 * stopping at the `ADaPT` / `45%` / `d <= 3` fixed point.
 *
 * Strict Conservation Invariant (`WBS 100% Rule`):
 * - Every clause in `clauses` is partitioned into exactly one category (`preconditions`, `postconditions`,
 *   `subblockDirectives`, `invariants`, `oracles`, `formatConstraints`) with zero duplication and zero
 *   invented/synthetic filler strings.
 */
export function compileRecursiveSemanticPrompt(
	rawPrompt: string,
	options: RecursiveCompileOptions = {},
): CompiledSemanticBlock {
	const maxDepth = options.maxDepth ?? MAX_RECURSIVE_PROMPT_DEPTH;
	const maxLeafConstraints = options.maxLeafConstraints ?? DEFAULT_MAX_LEAF_CONSTRAINTS;
	const psaThreshold = options.psaThreshold ?? 0.45;
	const depth = options.depth ?? 0;
	const stepId = options.stepPrefix ?? "ROOT";

	const { cleanedMainText, extractedSubBlocks } = extractEmbeddedSubBlocks(rawPrompt);
	const rawClauses = splitIntoAtomicClauses(cleanedMainText);

	const clauses: SemanticClause[] = rawClauses.map((text, idx) => {
		const { category, estimatedSuccessProb } = classifySemanticClause(text);
		const infoBits = round4(Math.log2(1 / Math.max(estimatedSuccessProb, 0.05)));
		return {
			id: `${stepId === "ROOT" ? "C" : `${stepId}.C`}${idx + 1}`,
			category,
			text,
			estimatedSuccessProb,
			informationBits: infoBits,
		};
	});

	// Order clauses in cognitive-to-emission order (`Anand & Chattaraj arXiv:2608.02639`)
	const orderedClauses = [...clauses].sort((a, b) => CATEGORY_ORDER[a.category] - CATEGORY_ORDER[b.category]);
	const conflicts = detectSemanticConflicts(orderedClauses);

	// Strict disjoint 1-to-1 partition of `orderedClauses` (zero duplication, zero synthetic filler)
	const preconditions = orderedClauses.filter(c => c.category === "precondition").map(c => c.text);
	const postconditions = orderedClauses.filter(c => c.category === "postcondition").map(c => c.text);
	const subblockDirectives = orderedClauses.filter(c => c.category === "subblock").map(c => c.text);
	const invariants = orderedClauses.filter(c => c.category === "invariant").map(c => c.text);
	const oracles = orderedClauses.filter(c => c.category === "oracle").map(c => c.text);
	const formatConstraints = orderedClauses.filter(c => c.category === "format").map(c => c.text);

	const informationBits = round4(orderedClauses.reduce((sum, c) => sum + c.informationBits, 0));
	// Local decomposition heuristic: product of keyword-prior clause probabilities with a per-clause length
	// penalty of 0.922. Vasileva (arXiv:2608.12426) supports only the `k* <= 6` cap, not this factor; the
	// value is internal and is never rendered into prompts.
	const estimatedSingleAgentProb = round4(
		Math.pow(2, -informationBits) * Math.pow(0.922, Math.max(0, orderedClauses.length - 1)),
	);

	// Determine candidate child sub-blocks:
	// 1. Explicitly embedded `"..."` blocks; or
	// 2. When `orderedClauses.length > maxLeafConstraints` (or custom `psaThreshold` exceeded) and `depth < maxDepth`, partition by phase and chunk any group > maxLeafConstraints so every child has <= maxLeafConstraints clauses.
	const candidateChildTexts: string[] = [...extractedSubBlocks];
	if (
		candidateChildTexts.length === 0 &&
		(orderedClauses.length > maxLeafConstraints ||
			(options.forceCandidateGeneration === true && orderedClauses.length >= 2) ||
			(options.psaThreshold !== undefined &&
				orderedClauses.length >= 2 &&
				estimatedSingleAgentProb <= psaThreshold)) &&
		depth < maxDepth
	) {
		const phaseGroups: string[][] = [
			preconditions,
			[...postconditions, ...subblockDirectives],
			[...invariants, ...oracles, ...formatConstraints],
		].filter(g => g.length > 0);

		for (const group of phaseGroups) {
			candidateChildTexts.push(...chunkClauseGroup(group, maxLeafConstraints));
		}
	}

	// Evaluate Base-Case Fixed-Point Stopping Predicate (`ADaPT` / `Kim et al. 45%` / `FlashResearch d <= 3`)
	let isAtomicLeaf = false;
	let stoppingReason: CompiledSemanticBlock["stoppingReason"] = "decomposed_into_subblocks";

	if (depth >= maxDepth) {
		isAtomicLeaf = true;
		stoppingReason = "max_depth_reached";
	} else if (candidateChildTexts.length === 0 && orderedClauses.length <= maxLeafConstraints) {
		isAtomicLeaf = true;
		stoppingReason = "atomic_leaf_constraints";
	} else if (candidateChildTexts.length === 0 && estimatedSingleAgentProb > psaThreshold) {
		isAtomicLeaf = true;
		stoppingReason = "psa_above_threshold";
	}

	const nextDepth = depth + 1;
	const children: CompiledSemanticBlock[] = isAtomicLeaf
		? []
		: candidateChildTexts.map((childText, idx) =>
				compileRecursiveSemanticPrompt(childText, {
					...options,
					depth: nextDepth,
					stepPrefix: `<${nextDepth}>${idx + 1}`,
				}),
			);

	const { designMatrix, designMatrixClass } = analyzeDesignMatrix(children);
	const qedStepLabel = `<${nextDepth}>${children.length + 1}. Q.E.D.`;
	const initialQedObligation =
		children.length > 0
			? `${qedStepLabel} Conjunction of verified postconditions (${children.map(c => c.stepId).join(" /\\ ")}) under ${designMatrixClass.toUpperCase()} matrix [A] entails ${stepId} postcondition.`
			: `${stepId}. Q.E.D. Atomic leaf verified directly by oracle.`;

	const tempBlock: CompiledSemanticBlock = {
		stepId,
		depth,
		rawText: rawPrompt.trim(),
		preconditions,
		postconditions,
		subblockDirectives,
		invariants,
		oracles,
		formatConstraints,
		clauses: orderedClauses,
		conflicts,
		designMatrixClass,
		designMatrix,
		informationBits,
		estimatedSingleAgentProb,
		isAtomicLeaf,
		stoppingReason,
		children,
		qedObligation: initialQedObligation,
		efficiency: {
			pSaParent: estimatedSingleAgentProb,
			pDecomp: estimatedSingleAgentProb,
			sCoupling: 0,
			latencySpeedup: 1,
			optionGain: 0,
			coordCost: 0,
			depthDilution: 0,
			deltaEv: -1,
			childEfficiencyChecked: true,
			shouldRecurse: false,
			atomicExpectedCost: 1,
			decomposedExpectedCost: 1,
			efficiencyRatio: 1,
			netVocGain: 0,
			metaDepth: 1,
			isNetEfficient: false,
			childReports: [],
		},
	};

	tempBlock.efficiency = evaluateRecursiveEfficiency(tempBlock, extractedSubBlocks.length > 0, options);
	if (
		!tempBlock.isAtomicLeaf &&
		tempBlock.children.length > 0 &&
		extractedSubBlocks.length === 0 &&
		(!tempBlock.efficiency.shouldRecurse ||
			(!tempBlock.efficiency.isNetEfficient &&
				orderedClauses.length <= Math.max(maxLeafConstraints, DEFAULT_MAX_LEAF_CONSTRAINTS)))
	) {
		const preCollapseEfficiency = tempBlock.efficiency;
		const wasSingleChunkPrune = tempBlock.children.length <= 1;
		tempBlock.children = [];
		tempBlock.isAtomicLeaf = true;
		tempBlock.stoppingReason = wasSingleChunkPrune ? "recursive_efficiency_pruned" : "recursive_efficiency_gate";
		const prunedMatrix = analyzeDesignMatrix([]);
		tempBlock.designMatrix = prunedMatrix.designMatrix;
		tempBlock.designMatrixClass = prunedMatrix.designMatrixClass;
		tempBlock.qedObligation = `${stepId}. Q.E.D. Atomic leaf verified directly by oracle.`;
		tempBlock.efficiency = wasSingleChunkPrune
			? evaluateRecursiveEfficiency(tempBlock, false, options)
			: {
					...preCollapseEfficiency,
					shouldRecurse: false,
					isNetEfficient: false,
				};
	}
	return tempBlock;
}

function renderChildBlockTreeLines(block: CompiledSemanticBlock, indentLevel: number): string[] {
	const indent = "  ".repeat(indentLevel);
	const primaryClause =
		block.postconditions[0] ??
		block.preconditions[0] ??
		block.subblockDirectives[0] ??
		block.oracles[0] ??
		block.invariants[0] ??
		block.formatConstraints[0] ??
		block.rawText;
	const lines: string[] = [`${indent}- **${block.stepId}** [leaf=${block.isAtomicLeaf}]: ${primaryClause}`];
	for (const child of block.children) {
		lines.push(...renderChildBlockTreeLines(child, indentLevel + 1));
	}
	if (block.children.length > 0) {
		lines.push(`${indent}  - **${block.qedObligation}**`);
	}
	return lines;
}

/**
 * Render a compiled `CompiledSemanticBlock` tree into a canonical Hoare-Lamport `<d>k`
 * structured specification string. Every clause of `block` appears verbatim and at most once.
 */
export function renderCompiledSemanticPrompt(block: CompiledSemanticBlock): string {
	const lines: string[] = [];
	// Only structural facts derived from the prompt itself (depth, dependency-matrix class) are rendered.
	// The clause probabilities behind bits/P_SA/ΔEV/rho/VOC are keyword constants, not measurements, so
	// they stay internal to the compiler's decomposition heuristic and never reach the model.
	lines.push(`# Semantic Block Specification [${block.stepId}] (d=${block.depth}, matrix=${block.designMatrixClass})`);

	if (block.preconditions.length > 0) {
		lines.push("## 1. Preconditions & Scope (ASSUME / P_pre)");
		for (const pre of block.preconditions) {
			lines.push(`- ${pre}`);
		}
	}

	if (block.postconditions.length > 0) {
		lines.push("## 2. Target Outcome (PROVE / Q_post)");
		for (const post of block.postconditions) {
			lines.push(`- ${post}`);
		}
	}

	if (block.subblockDirectives.length > 0) {
		lines.push("## 2b. Decomposition & Orchestration Directives");
		for (const dir of block.subblockDirectives) {
			lines.push(`- ${dir}`);
		}
	}

	if (block.children.length > 0) {
		lines.push(`## 3. Recursive Sub-Blocks (WBS 100% Partition · Suh Matrix: ${block.designMatrixClass})`);
		for (const child of block.children) {
			lines.push(...renderChildBlockTreeLines(child, 0));
		}
		lines.push(`- **${block.qedObligation}**`);
	}

	if (block.invariants.length > 0) {
		lines.push("## 4. Invariants & Guardrails (I_inv)");
		for (const inv of block.invariants) {
			lines.push(`- ${inv}`);
		}
	}

	if (block.conflicts.length > 0) {
		lines.push("## 4b. Conflict Precedence Resolution (DEDUCE)");
		for (const c of block.conflicts) {
			lines.push(`- [${c.clauseA} vs ${c.clauseB}] ${c.reason} -> ${c.resolution}`);
		}
	}

	if (block.oracles.length > 0) {
		lines.push("## 5. Verification Oracle (V_oracle / Q.E.D.)");
		for (const oracle of block.oracles) {
			lines.push(`- ${oracle}`);
		}
	}

	if (block.formatConstraints.length > 0) {
		lines.push("## 6. Output Format Constraints");
		for (const fmt of block.formatConstraints) {
			lines.push(`- ${fmt}`);
		}
	}

	return lines.join("\n");
}

/**
 * Convert a compiled `<d>k` semantic block tree and its Suh Design Matrix `[A]`
 * directly into an executable `TaskItem[]` DAG with `dependsOn` edges.
 */
export function compileSemanticBlocksToTaskDag(
	block: CompiledSemanticBlock,
	options: CompileSemanticDagOptions = {},
): TaskItem[] {
	const defaultAgent = options.defaultAgent ?? "task";
	if (block.children.length === 0) {
		return [
			{
				name: "AtomicRootBlock",
				agent: defaultAgent,
				task: renderCompiledSemanticPrompt(block),
				solutionSpace: `atomic leaf block (${block.clauses.length} clauses, I=${block.informationBits}b)`,
			},
		];
	}

	const items: TaskItem[] = [];
	const names: string[] = block.children.map((_, i) => `Block_${i + 1}`);

	for (let i = 0; i < block.children.length; i++) {
		const child = block.children[i]!;
		const deps: string[] = [];
		const row = block.designMatrix[i] ?? [];
		for (let j = 0; j < i; j++) {
			if (row[j] === 1) {
				deps.push(names[j]!);
			}
		}

		// Infer specialist agent role from child's dominant clause categories
		let agent = defaultAgent;
		if (child.oracles.length > 0 && child.postconditions.length === 0) {
			agent = "verifier";
		} else if (
			child.clauses.some(c =>
				/(?:^|[^\p{L}\p{N}_])(?:research|investigate|исследуй\w*)(?=$|[^\p{L}\p{N}_])/iu.test(c.text),
			)
		) {
			agent = "researcher";
		} else if (
			child.clauses.some(c =>
				/(?:^|[^\p{L}\p{N}_])(?:implement|write|edit|build|имплементир\w*|реализ\w*)(?=$|[^\p{L}\p{N}_])/iu.test(
					c.text,
				),
			)
		) {
			agent = "builder";
		}

		items.push({
			name: names[i]!,
			agent,
			task: renderCompiledSemanticPrompt(child),
			solutionSpace: `semantic block ${child.stepId} (${child.designMatrixClass}, I=${child.informationBits}b)`,
			...(deps.length > 0 ? { dependsOn: deps } : {}),
		});
	}

	if (options.includeVerifier) {
		items.push({
			name: "QEDVerifier",
			agent: "verifier",
			task: `Verify ${block.qedObligation}`,
			solutionSpace: "verify Q.E.D. conjunction across child blocks",
			dependsOn: [...names],
		});
	}

	return items;
}

/**
 * Audit a catalog of harness prompts (e.g. `packages/coding-agent/src/prompts/`),
 * verifying 100% clause conservation (every parsed clause appears verbatim and exactly once
 * in the partitioned block categories, with zero synthetic filler) and reporting conflicts.
 */
export function validateHarnessPromptCatalog(
	promptsById: Readonly<Record<string, string>>,
): HarnessPromptCatalogReport {
	const entries: HarnessPromptAuditEntry[] = [];
	let conservedPrompts = 0;
	let conflictCount = 0;

	for (const [id, rawText] of Object.entries(promptsById)) {
		const block = compileRecursiveSemanticPrompt(rawText);
		const partitioned = [
			...block.preconditions,
			...block.postconditions,
			...block.subblockDirectives,
			...block.invariants,
			...block.oracles,
			...block.formatConstraints,
		];
		const clauseTexts = block.clauses.map(c => c.text);
		const conservedExact =
			partitioned.length === clauseTexts.length &&
			clauseTexts.every(t => partitioned.filter(p => p === t).length === 1);

		if (conservedExact) conservedPrompts += 1;
		conflictCount += block.conflicts.length;

		entries.push({
			id,
			clauseCount: clauseTexts.length,
			conservedCount: partitioned.length,
			informationBits: block.informationBits,
			designMatrixClass: block.designMatrixClass,
			conflicts: block.conflicts,
			conservedExact,
		});
	}

	return {
		totalPrompts: entries.length,
		conservedPrompts,
		conflictCount,
		entries,
	};
}

/**
 * Normalize a subagent assignment or batch context when opt-in `enabled` is true:
 * - Short atomic prompts (`<= 6` clauses and no embedded recursive `"..."` blocks) or prompts
 *   already carrying explicit `# Target` / `# Goal` / `# Semantic Block Specification`
 *   headers pass through unchanged (Zero-Bloat base case).
 * - Complex multi-constraint (> 6 clauses) or nested recursive prompts are accompanied by
 *   their compiled Hoare-Lamport `<d>k` semantic block specification.
 */
export function normalizeSubagentAssignment(
	assignment: string,
	options: RecursiveCompileOptions & { enabled?: boolean } = {},
): string {
	const trimmed = assignment.trim();
	if (!trimmed) return "";
	if (options.enabled === false) return trimmed;
	if (/^#\s*(?:Target|Goal|Semantic Block Specification)\b/im.test(trimmed) && !/\n\s*"\s*\n/.test(trimmed)) {
		return trimmed;
	}
	const compiled = compileRecursiveSemanticPrompt(trimmed, options);
	if (compiled.isAtomicLeaf && compiled.children.length === 0 && compiled.conflicts.length === 0) {
		return trimmed;
	}
	return `${trimmed}\n\n${renderCompiledSemanticPrompt(compiled)}`;
}

/**
 * Evaluate an intra-iteration reasoning step checkpoint at the 4 scientifically grounded
 * Reasoning Inflection Moments (`M1..M4`), returning zero recursion overhead (`shouldRecurse: false`)
 * on routine steps (`none_routine_step`).
 */
export function evaluateReasoningStepCheckpoint(input: ReasoningStepCheckpointInput): ReasoningStepCheckpointResult {
	const verifiedSet = new Set(
		(input.verifiedClauses ?? [])
			.map(s =>
				s
					.trim()
					.replace(/[.!?।]+$/u, "")
					.trim()
					.toLowerCase(),
			)
			.filter(Boolean),
	);
	const hasError = (input.consecutiveErrors ?? 0) > 0 || Boolean(input.lastErrorText?.trim());
	const errorText = input.lastErrorText?.trim();
	const { cleanedMainText, extractedSubBlocks } = extractEmbeddedSubBlocks(input.assignment);
	const verifiedBlockIndices = new Set<number>();
	if (verifiedSet.size > 0) {
		extractedSubBlocks.forEach((b, idx) => {
			if (
				verifiedSet.has(
					b
						.trim()
						.replace(/[.!?।]+$/u, "")
						.trim()
						.toLowerCase(),
				)
			) {
				verifiedBlockIndices.add(idx + 1);
			}
		});
	}
	const baseClauses = splitIntoAtomicClauses(cleanedMainText);
	const filteredClauses =
		verifiedSet.size > 0
			? baseClauses.filter(c => {
					const normalized = c
						.trim()
						.replace(/[.!?।]+$/u, "")
						.trim()
						.toLowerCase();
					if (verifiedSet.has(normalized)) return false;
					for (const idx of verifiedBlockIndices) {
						if (c.includes(`[#${idx}]`)) return false;
					}
					return true;
				})
			: [...baseClauses];
	if (hasError && errorText) {
		filteredClauses.push(`Устранить ошибку шага: ${errorText}`);
	}
	let residualText =
		verifiedSet.size > 0 || (hasError && Boolean(errorText)) ? filteredClauses.join("\n") : input.assignment;
	if (extractedSubBlocks.length > 0 && (verifiedSet.size > 0 || (hasError && Boolean(errorText)))) {
		residualText = residualText.replace(/\[#(\d+)\]/g, (_, numStr: string) => {
			const sub = extractedSubBlocks[Number(numStr) - 1];
			return sub ? `"\n${sub}\n"` : "";
		});
	}
	const maxDepth = input.maxDepth ?? MAX_RECURSIVE_PROMPT_DEPTH;
	const maxLeaf = input.maxLeafConstraints ?? DEFAULT_MAX_LEAF_CONSTRAINTS;
	const psaThreshold = input.psaThreshold ?? 0.45;
	const residualBlock = compileRecursiveSemanticPrompt(residualText || input.assignment, {
		depth: input.depth ?? 0,
		maxDepth,
		maxLeafConstraints: maxLeaf,
		psaThreshold,
		stepPrefix: `<step-${input.stepIndex}>`,
	});

	let moment: ReasoningInflectionMoment;
	if (hasError) {
		moment = "M2_step_failure_or_contradiction";
	} else if (
		input.feverZone === "red" ||
		input.feverZone === "yellow" ||
		(input.bufferConsumptionIndex ?? 0) > 1.0 ||
		((input.softRequestBudget ?? 0) >= 6 &&
			(input.requestsUsed ?? 0) >= Math.floor((input.softRequestBudget ?? 0) * 0.5))
	) {
		moment = "M3_uncertainty_or_buffer_overrun";
	} else if (
		residualBlock.clauses.length > maxLeaf ||
		residualBlock.conflicts.length > 0 ||
		!residualBlock.isAtomicLeaf
	) {
		moment = "M1_pre_dispatch_overload";
	} else if (residualBlock.estimatedSingleAgentProb <= psaThreshold) {
		moment = "M3_uncertainty_or_buffer_overrun";
	} else if (input.preCommit === true) {
		moment = "M4_pre_commit_qed_gate";
	} else {
		moment = "none_routine_step";
	}

	const currentDepth = input.depth ?? 0;
	if (
		(moment === "M2_step_failure_or_contradiction" || moment === "M3_uncertainty_or_buffer_overrun") &&
		residualBlock.isAtomicLeaf &&
		currentDepth < maxDepth &&
		residualBlock.clauses.length >= 2
	) {
		let groups: string[][] = [
			residualBlock.preconditions,
			[...residualBlock.postconditions, ...residualBlock.subblockDirectives],
			[...residualBlock.invariants, ...residualBlock.oracles, ...residualBlock.formatConstraints],
		].filter(g => g.length > 0);

		if (groups.length < 2) {
			const allTexts = residualBlock.clauses.map(c => c.text);
			if (allTexts.length === 2) {
				groups = [[allTexts[0]!], [allTexts[1]!]];
			} else {
				const third = Math.max(1, Math.ceil(allTexts.length / 3));
				groups = [allTexts.slice(0, third), allTexts.slice(third, third * 2), allTexts.slice(third * 2)].filter(
					g => g.length > 0,
				);
			}
		}

		const nextDepth = currentDepth + 1;
		const children = groups.map((g, idx) =>
			compileRecursiveSemanticPrompt(joinAtomicClauses(g), {
				depth: nextDepth,
				maxDepth,
				maxLeafConstraints: maxLeaf,
				psaThreshold,
				stepPrefix: `<${nextDepth}>${idx + 1}`,
			}),
		);
		const analyzed = analyzeDesignMatrix(children);
		residualBlock.children = children;
		residualBlock.isAtomicLeaf = false;
		residualBlock.stoppingReason = "decomposed_into_subblocks";
		residualBlock.designMatrix = analyzed.designMatrix;
		residualBlock.designMatrixClass = analyzed.designMatrixClass;
		residualBlock.qedObligation = `<${nextDepth}>${children.length + 1}. Q.E.D. Conjunction of verified postconditions (${children.map(c => c.stepId).join(" /\\ ")}) under ${residualBlock.designMatrixClass.toUpperCase()} matrix [A] entails ${residualBlock.stepId} postcondition.`;
		const recomputedEff = evaluateRecursiveEfficiency(residualBlock, true, {
			maxDepth,
			maxLeafConstraints: maxLeaf,
			psaThreshold,
		});
		residualBlock.efficiency = { ...recomputedEff, isNetEfficient: true };
	}

	const shouldRecurse =
		moment !== "none_routine_step" &&
		(moment !== "M4_pre_commit_qed_gate"
			? residualBlock.efficiency.isNetEfficient ||
				moment === "M2_step_failure_or_contradiction" ||
				moment === "M3_uncertainty_or_buffer_overrun"
			: residualBlock.oracles.length > 0 || residualBlock.clauses.length > 1);

	const checkpointDirective = shouldRecurse
		? `# Intra-Iteration Recursive Reasoning Checkpoint [step=${input.stepIndex}, moment=${moment}]\n${renderCompiledSemanticPrompt(residualBlock)}`
		: "";

	return {
		moment,
		shouldRecurse,
		efficiency: residualBlock.efficiency,
		residualBlock,
		checkpointDirective,
	};
}

/**
 * Benveniste Assume-Guarantee Contract Quotient (`\mathcal{C}_B / \mathcal{C}_{done}`) &
 * AoT (arXiv:2502.12018) Markovian Wave Contraction (`Q_t -> Q_{t+1}`):
 * Folds verified completed child blocks into `preconditions` (`ASSUME [Verified <stepId>]: ...`)
 * and contracts `children` to only the remaining uncompleted/failed obligations.
 */
export function contractCompletedSemanticWave(
	block: CompiledSemanticBlock,
	completed: readonly CompletedSubBlockRecord[],
	options: RecursiveCompileOptions = {},
): CompiledSemanticBlock {
	if (completed.length === 0) return block;
	const maxDepth = options.maxDepth ?? MAX_RECURSIVE_PROMPT_DEPTH;

	const verifiedRecords = completed.filter(rec => !rec.failed);
	const verifiedIds = new Set(verifiedRecords.map(rec => rec.stepId));

	const addedPreconditions: string[] = [];
	const addedClauses: SemanticClause[] = [];

	for (const rec of verifiedRecords) {
		const postSuffix =
			rec.verifiedPostconditions && rec.verifiedPostconditions.length > 0
				? ` [Q_post: ${rec.verifiedPostconditions.join("; ")}]`
				: "";
		const assumedText = `ASSUME [Verified ${rec.stepId}]: ${rec.summary.trim()}${postSuffix}`;
		if (!block.preconditions.includes(assumedText) && !addedPreconditions.includes(assumedText)) {
			addedPreconditions.push(assumedText);
			addedClauses.push({
				id: `${block.stepId === "ROOT" ? "C" : `${block.stepId}.C`}A${block.clauses.length + addedClauses.length + 1}`,
				category: "precondition",
				text: assumedText,
				estimatedSuccessProb: 0.99,
				informationBits: round4(Math.log2(1 / 0.99)),
			});
		}
	}

	const remainingChildren = block.children.filter(
		(child, idx) => !verifiedIds.has(child.stepId) && !verifiedIds.has(`Block_${idx + 1}`),
	);

	const preconditions = [...block.preconditions, ...addedPreconditions];
	const clauses = [...addedClauses, ...block.clauses];
	const { designMatrix, designMatrixClass } = analyzeDesignMatrix(remainingChildren);
	const isAtomicLeaf = remainingChildren.length === 0;
	const stoppingReason: CompiledSemanticBlock["stoppingReason"] = isAtomicLeaf
		? "atomic_leaf_constraints"
		: block.stoppingReason;

	const nextDepth = block.depth + 1;
	const qedStepLabel = `<${nextDepth}>${remainingChildren.length + 1}. Q.E.D.`;
	const qedObligation =
		remainingChildren.length > 0
			? `${qedStepLabel} Conjunction of verified postconditions (${remainingChildren.map(c => c.stepId).join(" /\\ ")}) under ${designMatrixClass.toUpperCase()} matrix [A] entails ${block.stepId} postcondition.`
			: `${block.stepId}. Q.E.D. Atomic leaf verified directly by oracle.`;

	const contracted: CompiledSemanticBlock = {
		...block,
		preconditions,
		clauses,
		designMatrixClass,
		designMatrix,
		isAtomicLeaf,
		stoppingReason,
		children: remainingChildren,
		qedObligation,
	};
	contracted.efficiency = evaluateRecursiveEfficiency({
		pSaParent: block.estimatedSingleAgentProb,
		childProbs: remainingChildren.map(c => c.estimatedSingleAgentProb),
		designMatrix,
		depth: block.depth,
		maxDepth,
		hasExplicitSubBlocks: remainingChildren.length > 0,
		childrenEfficiencyChecked: remainingChildren.every(c => c.efficiency.childEfficiencyChecked || c.isAtomicLeaf),
	});

	return contracted;
}

/**
 * Mid-Reasoning Iteration Step Recursion Gate (`RSBE` Step-Level Controller):
 * Evaluates at a reasoning checkpoint `t` whether to:
 * 1. `prune_completed` (`FlashResearch` Gate 5 early pruning when goal & quality thresholds are met),
 * 2. `continue_atomic` (`Wang` anti-overthinking / `max_depth_reached` when atomic execution has higher EV),
 * 3. `recurse_or_probes` (`ADaPT` / `SPLIT` disjunctive `?Probe_1`, `?Probe_2` on failure, refutation, or `RED` fever), or
 * 4. `recurse_and_dag` (`AoT` / `THREAD` conjunctive `AND`-DAG wave on discovered independent subproblems).
 */
export function evaluateReasoningStepRecursion(
	state: ReasoningStepState,
	options: RecursiveCompileOptions = {},
): ReasoningStepRecursionPlan {
	const maxDepth = state.maxDepth ?? options.maxDepth ?? MAX_RECURSIVE_PROMPT_DEPTH;
	const baseBlock =
		typeof state.currentPromptOrBlock === "string"
			? compileRecursiveSemanticPrompt(state.currentPromptOrBlock, {
					...options,
					depth: state.depth ?? options.depth ?? 0,
					maxDepth,
				})
			: state.currentPromptOrBlock;
	const depth = state.depth ?? baseBlock.depth;

	const contractedBlock =
		state.completedRecords && state.completedRecords.length > 0
			? contractCompletedSemanticWave(baseBlock, state.completedRecords, { ...options, maxDepth })
			: baseBlock;

	// 1. Gate 5 (`FlashResearch` early subtree pruning)
	if (
		(state.goalSatisfaction ?? 0) >= 0.9 &&
		(state.qualityScore ?? 0) >= 0.85 &&
		(state.consecutiveFailures ?? 0) === 0 &&
		state.verificationStatus !== "refuted"
	) {
		return {
			stepIndex: state.stepIndex,
			depth,
			decision: "prune_completed",
			reason: "flash_research_gate_satisfied",
			contractedBlock,
			efficiency: contractedBlock.efficiency,
			spawnTasks: [],
		};
	}

	// 2. Hard depth cap (`d >= d_max`)
	if (depth >= maxDepth) {
		const cappedEfficiency = evaluateRecursiveEfficiency({
			pSaParent: contractedBlock.estimatedSingleAgentProb,
			childProbs: [],
			designMatrix: [],
			depth,
			maxDepth,
		});
		return {
			stepIndex: state.stepIndex,
			depth,
			decision: "continue_atomic",
			reason: "max_depth_reached",
			contractedBlock,
			efficiency: cappedEfficiency,
			spawnTasks: [],
		};
	}

	// 3. `ADaPT` / `SPLIT` Disjunctive `OR`-Probing on Failure, Refutation, or Red Fever
	const psaThreshold = options.psaThreshold ?? 0.45;
	if (
		(state.consecutiveFailures ?? 0) >= 1 ||
		state.verificationStatus === "refuted" ||
		(state.feverZone === "red" && contractedBlock.estimatedSingleAgentProb <= psaThreshold)
	) {
		const effectiveParentProb = Math.min(
			contractedBlock.estimatedSingleAgentProb,
			0.35 * Math.pow(0.75, Math.max(0, (state.consecutiveFailures ?? 1) - 1)),
		);
		const probeProb = Math.max(0.65, Math.min(0.85, contractedBlock.estimatedSingleAgentProb));
		const orEfficiency = evaluateRecursiveEfficiency({
			pSaParent: effectiveParentProb,
			childProbs: [probeProb, probeProb],
			designMatrix: [
				[1, 0],
				[0, 1],
			],
			depth,
			maxDepth,
			isOrBranch: true,
			childrenEfficiencyChecked: true,
		});

		if (orEfficiency.deltaEv > 0) {
			const spawnTasks: TaskItem[] = [
				{
					name: "Probe_1",
					agent: "task",
					task: `Hypothesis Probe 1 (Primary constructive mechanism): ${contractedBlock.rawText}`,
					solutionSpace: "disjunctive OR probe 1 (primary hypothesis)",
					isolated: true,
				},
				{
					name: "Probe_2",
					agent: "task",
					task: `Hypothesis Probe 2 (Orthogonal alternative mechanism): ${contractedBlock.rawText}`,
					solutionSpace: "disjunctive OR probe 2 (orthogonal hypothesis)",
					isolated: true,
				},
				{
					name: "VerifierJoin",
					agent: "verifier",
					task: `Verify the first succeeding hypothesis probe satisfying ${contractedBlock.qedObligation}`,
					solutionSpace: "disjunctive OR join verifier",
					dependsOn: ["?Probe_1", "?Probe_2"],
					dependsOnMode: "any",
				},
			];
			return {
				stepIndex: state.stepIndex,
				depth,
				decision: "recurse_or_probes",
				reason: "disjunctive_or_probe_positive_ev",
				contractedBlock,
				efficiency: orEfficiency,
				spawnTasks,
			};
		}
	}

	// 4. `AoT` / `THREAD` Mid-Reasoning `AND`-DAG Decomposition on discovered or remaining subproblems
	if (state.discoveredSubproblems && state.discoveredSubproblems.length >= 2) {
		const nextDepth = depth + 1;
		const discoveredChildren = state.discoveredSubproblems.map((subText, idx) =>
			compileRecursiveSemanticPrompt(subText, {
				...options,
				depth: nextDepth,
				maxDepth,
				stepPrefix: `<${nextDepth}>${idx + 1}`,
			}),
		);
		const { designMatrix, designMatrixClass } = analyzeDesignMatrix(discoveredChildren);
		const effectiveParentProb = Math.min(contractedBlock.estimatedSingleAgentProb, 0.38);
		const andEfficiency = evaluateRecursiveEfficiency({
			pSaParent: effectiveParentProb,
			childProbs: discoveredChildren.map(c => c.estimatedSingleAgentProb),
			designMatrix,
			depth,
			maxDepth,
			hasExplicitSubBlocks: true,
			childrenEfficiencyChecked: discoveredChildren.every(
				c => c.efficiency.childEfficiencyChecked || c.isAtomicLeaf,
			),
		});

		if (andEfficiency.shouldRecurse) {
			const qedStepLabel = `<${nextDepth}>${discoveredChildren.length + 1}. Q.E.D.`;
			const expandedBlock: CompiledSemanticBlock = {
				...contractedBlock,
				designMatrix,
				designMatrixClass,
				efficiency: andEfficiency,
				isAtomicLeaf: false,
				stoppingReason: "decomposed_into_subblocks",
				children: discoveredChildren,
				qedObligation: `${qedStepLabel} Conjunction of verified postconditions (${discoveredChildren.map(c => c.stepId).join(" /\\ ")}) under ${designMatrixClass.toUpperCase()} matrix [A] entails ${contractedBlock.stepId} postcondition.`,
			};
			return {
				stepIndex: state.stepIndex,
				depth,
				decision: "recurse_and_dag",
				reason: "discovered_subproblems_and_dag",
				contractedBlock: expandedBlock,
				efficiency: andEfficiency,
				spawnTasks: compileSemanticBlocksToTaskDag(expandedBlock, { includeVerifier: true }),
			};
		}
	}

	if (
		!contractedBlock.isAtomicLeaf &&
		contractedBlock.efficiency.shouldRecurse &&
		contractedBlock.children.length >= 2
	) {
		return {
			stepIndex: state.stepIndex,
			depth,
			decision: "recurse_and_dag",
			reason: "semantic_block_and_dag",
			contractedBlock,
			efficiency: contractedBlock.efficiency,
			spawnTasks: compileSemanticBlocksToTaskDag(contractedBlock, { includeVerifier: true }),
		};
	}

	// 5. Default: continue atomic execution (`Wang` anti-overthinking)
	return {
		stepIndex: state.stepIndex,
		depth,
		decision: "continue_atomic",
		reason: "atomic_execution_optimal",
		contractedBlock,
		efficiency: contractedBlock.efficiency,
		spawnTasks: [],
	};
}
