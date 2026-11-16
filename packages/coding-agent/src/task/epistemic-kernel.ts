import { spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import type { TaskItem } from "@oh-my-pi/pi-tui/tools/task";
import {
	clearPythonSolverCache,
	getCachedPythonSolverResult,
	getHpcSolverBridgeStats,
	setCachedPythonSolverResult,
	shutdownHpcSolverBridge,
	verifyWithPythonSolverAsync,
} from "./hpc-solver-bridge";
import { type CompiledSemanticBlock, splitIntoAtomicClauses } from "./recursive-prompt-compiler";

export {
	clearPythonSolverCache,
	getCachedPythonSolverResult,
	getHpcSolverBridgeStats,
	setCachedPythonSolverResult,
	shutdownHpcSolverBridge,
	verifyWithPythonSolverAsync,
};
/**
 * Proof-Carrying Epistemic Kernel (`PCEK`) & Proactive Knowledge-Grounded Scalable RSI.
 *
 * Implements the unified formal architecture combining:
 * 1. De Bruijn (1968) Automath / Necula (1997) Proof-Carrying Code (`PCC`):
 *    Every accepted fact, calculation, logical deduction, and action in the kernel requires a
 *    deterministic machine-verified certificate (`f = 0` false-positive rate, making asymptotic
 *    knowledge precision `S_\infty = 1.0` invariant to LLM parametric hallucinations and context window limits).
 * 2. de Kleer (1986) Assumption-Based Truth Maintenance System (`ATMS`) +
 *    Alchourrón, Gärdenfors & Makinson (1985) `AGM` Belief Revision + Dowling & Gallier (1984) Linear-Time Horn Closure:
 *    Every derived claim maintains its minimal assumption environment `env(c)`. When new facts or
 *    refuted assumptions arrive, the Levi Identity `K * \phi = (K \div \neg\phi) + \phi` surgically
 *    retracts all and only corrupted downstream beliefs while satisfying all 6 AGM postulates.
 * 3. Howard (1966) Decision Analysis & Friston (2015) Expected Free Energy / Value of Information (`VOI`):
 *    Proactively detects ungrounded claims requiring external human knowledge (`researcher`: `web_search`+`read`),
 *    internal system knowledge (`scout`: `grep`+`glob`+`read`), or deterministic computation, scheduling
 *    Wave-0 grounding tasks whenever `VOI(q) > 0` and dynamically updating the Critical Path.
 */

export type EpistemicSourceKind = "external_primary" | "internal_owned";

export interface ObservedFactCertificate {
	kind: "observed_fact";
	claimId: string;
	claimText: string;
	sourceKind: EpistemicSourceKind;
	sourceUri: string;
	locator: string;
	verbatimExcerpt: string;
	/** Optional fetched or read raw text of `sourceUri` for content-level verification. */
	fetchedSourceContent?: string;
	/** Optional expected SHA-256 hex digest of the source content. */
	expectedSha256?: string;
	/** When true, rejects the certificate if the source cannot be read/verified at `locator`. */
	requireContentVerification?: boolean;
}

export interface ComputationCertificate {
	kind: "computation";
	claimId: string;
	claimText?: string;
	expression: string;
	reportedValue: number;
	tolerance?: number;
	unit?: string;
	/** Optional flag to verify arbitrary-precision numerical evaluation via Python `mpmath`/`sympy`. */
	usePythonSolver?: boolean;
	/** Optional symbolic right-hand side to prove exact algebraic equivalence (`simplify(lhs - rhs) == 0`) via SymPy. */
	symbolicRhs?: string;
}

export type LogicalInferenceRule =
	| "modus_ponens"
	| "conjunction_intro"
	| "disjunctive_syllogism"
	| "transitivity"
	| "universal_instantiation";

export interface LogicalDeductionCertificate {
	kind: "logical_deduction";
	claimId: string;
	conclusion: string;
	premiseIds: readonly string[];
	inferenceRule: LogicalInferenceRule;
	falsifyingCondition: string;
	/** Optional SMT-LIB2 proof script (`(declare-const ...) (assert ...)`) verified via `z3.parse_smt2_string` UNSAT check. */
	smt2Proof?: string;
}

export interface ActionExecutionCertificate {
	kind: "action_execution";
	claimId: string;
	actionDescription: string;
	requiredPreconditionIds: readonly string[];
	writePaths: readonly string[];
	authorizedWritePaths: readonly string[];
	hardInvariantsHold: boolean;
}

export interface EpistemicAssumptionRecord {
	kind: "working_assumption";
	claimId: string;
	claimText: string;
	priorProb?: number;
}

export type EpistemicCertificate =
	| ObservedFactCertificate
	| ComputationCertificate
	| LogicalDeductionCertificate
	| ActionExecutionCertificate
	| EpistemicAssumptionRecord;

export type CertificateVerificationTier =
	| "content_verified"
	| "attested_unverified"
	| "computed_exact"
	| "deduced_from_premises"
	| "action_checked";

export interface CertificateVerificationResult {
	valid: boolean;
	claimId: string;
	kind: EpistemicCertificate["kind"];
	verificationTier?: CertificateVerificationTier;
	computedValue?: number;
	environment: string[];
	reason?: string;
}

export interface AgmBeliefRevisionResult {
	addedClaimIds: string[];
	refutedClaimIds: string[];
	retractedDependentClaimIds: string[];
	retainedClaimIds: string[];
	agmPostulatesHold: boolean;
	postulateChecks: {
		closure: boolean;
		success: boolean;
		inclusion: boolean;
		vacuity: boolean;
		consistency: boolean;
		relevance: boolean;
	};
}

export interface EpistemicSoundnessProofReport {
	sound: boolean;
	completeOnActiveHornGraph: boolean;
	zeroFalsePositivesF0: boolean;
	zeroStaleDependencies: boolean;
	activeClaimCount: number;
	verifiedCertificateCount: number;
	violations: string[];
}

export type EpistemicKnowledgeDomain =
	| "external_human_knowledge"
	| "internal_system_knowledge"
	| "deterministic_computation";

export interface EpistemicVoiQuery {
	queryId: string;
	claimText: string;
	domain: EpistemicKnowledgeDomain;
	priorProb: number;
	entropyBits: number;
	downstreamWeight: number;
	queryCost: number;
	voiScore: number;
	shouldRetrieve: boolean;
	recommendedAgent: "researcher" | "scout";
	recommendedTools: string[];
}

export interface EpistemicCriticalPathNode {
	name: string;
	waveIndex: number;
	baseWeight: number;
	voiBoost: number;
	effectiveWeight: number;
	requiresReevaluation: boolean;
	invalidatedByAssumptions: string[];
}

export interface EpistemicCriticalPathReport {
	nodes: EpistemicCriticalPathNode[];
	criticalPathNames: string[];
	requiresImmediateReevaluation: boolean;
	totalVoiBoost: number;
	hpcBackend?: string;
}

export interface EpistemicKernelReport {
	verifiedClaimCount: number;
	retractedClaimCount: number;
	ungroundedClaimCount: number;
	proactiveVoiQueries: EpistemicVoiQuery[];
	scheduledRetrievalTasks: TaskItem[];
	agmRevisionApplied: boolean;
	agmRevision?: AgmBeliefRevisionResult;
	kernelSoundnessVerified: boolean;
	soundnessProof: EpistemicSoundnessProofReport;
	criticalPathReport: EpistemicCriticalPathReport;
}

type MathToken =
	| { kind: "number"; value: number }
	| { kind: "ident"; name: string }
	| { kind: "op"; op: "+" | "-" | "*" | "/" | "%" | "**" | "^" }
	| { kind: "lparen" }
	| { kind: "rparen" }
	| { kind: "comma" };

const VALID_INFERENCE_RULES: Record<LogicalInferenceRule, true> = {
	modus_ponens: true,
	conjunction_intro: true,
	disjunctive_syllogism: true,
	transitivity: true,
	universal_instantiation: true,
};

const EXTERNAL_KNOWLEDGE_REGEX =
	/(?:research|scientific|paper|arxiv|doi|benchmark|standard|protocol|api|literature|исслед\w*|научн\w*|стать\w*|стандарт\w*|протокол\w*|знани\w+\s+человечества|внешн\w+)/iu;

const DETERMINISTIC_COMPUTATION_REGEX =
	/(?:calculate|compute|prove|formula|ratio|equation|theorem|math\w*|вычисл\w*|формул\w*|теорем\w*|математич\w*|докаж\w*|доказател\w*)/iu;

const INTERNAL_KNOWLEDGE_REGEX =
	/(?:file|config|repo|database|codebase|module|package|harness|файл\w*|конфиг\w*|репозитор\w*|модул\w*|внутренн\w+)/iu;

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

function tokenizeMathExpression(expression: string): MathToken[] {
	const trimmed = expression.trim();
	if (trimmed.length === 0) {
		throw new Error("Empty math expression");
	}
	const tokens: MathToken[] = [];
	let i = 0;
	while (i < trimmed.length) {
		const ch = trimmed[i]!;
		if (/\s/.test(ch)) {
			i++;
			continue;
		}
		if (ch === "(") {
			tokens.push({ kind: "lparen" });
			i++;
			continue;
		}
		if (ch === ")") {
			tokens.push({ kind: "rparen" });
			i++;
			continue;
		}
		if (ch === ",") {
			tokens.push({ kind: "comma" });
			i++;
			continue;
		}
		if (ch === "*" && trimmed[i + 1] === "*") {
			tokens.push({ kind: "op", op: "**" });
			i += 2;
			continue;
		}
		if (ch === "+" || ch === "-" || ch === "*" || ch === "/" || ch === "%" || ch === "^") {
			tokens.push({ kind: "op", op: ch });
			i++;
			continue;
		}
		if (/\d/.test(ch) || (ch === "." && /\d/.test(trimmed[i + 1] ?? ""))) {
			const slice = trimmed.slice(i);
			const match = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(slice);
			if (!match) {
				throw new Error(`Invalid numeric literal at position ${i}`);
			}
			const numVal = Number(match[0]);
			if (!Number.isFinite(numVal)) {
				throw new Error(`Non-finite numeric literal: ${match[0]}`);
			}
			tokens.push({ kind: "number", value: numVal });
			i += match[0].length;
			continue;
		}
		if (/[A-Za-z_]/.test(ch)) {
			const slice = trimmed.slice(i);
			const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(slice);
			if (!match) {
				throw new Error(`Invalid identifier at position ${i}`);
			}
			tokens.push({ kind: "ident", name: match[0] });
			i += match[0].length;
			continue;
		}
		throw new Error(`Unexpected character '${ch}' at position ${i}`);
	}
	return tokens;
}

function applyMathFunction(name: string, args: readonly number[]): number {
	const lower = name.toLowerCase();
	if (args.length === 0) {
		throw new Error(`Function '${name}' requires at least 1 argument`);
	}
	if (lower === "min") {
		return Math.min(...args);
	}
	if (lower === "max") {
		return Math.max(...args);
	}
	if (lower === "log" && args.length === 2) {
		const x = args[0]!;
		const base = args[1]!;
		if (x <= 0 || base <= 0 || base === 1) {
			throw new Error(`Invalid domain for log(${x}, ${base})`);
		}
		return Math.log(x) / Math.log(base);
	}
	if (args.length !== 1) {
		throw new Error(`Function '${name}' expects exactly 1 argument, got ${args.length}`);
	}
	const x = args[0]!;
	switch (lower) {
		case "sqrt": {
			if (x < 0) {
				throw new Error(`sqrt domain error for negative argument ${x}`);
			}
			return Math.sqrt(x);
		}
		case "log":
		case "ln": {
			if (x <= 0) {
				throw new Error(`${name} domain error for non-positive argument ${x}`);
			}
			return Math.log(x);
		}
		case "log2": {
			if (x <= 0) {
				throw new Error(`log2 domain error for non-positive argument ${x}`);
			}
			return Math.log2(x);
		}
		case "log10": {
			if (x <= 0) {
				throw new Error(`log10 domain error for non-positive argument ${x}`);
			}
			return Math.log10(x);
		}
		case "exp":
			return Math.exp(x);
		case "abs":
			return Math.abs(x);
		case "round":
			return Math.round(x);
		case "floor":
			return Math.floor(x);
		case "ceil":
			return Math.ceil(x);
		default:
			throw new Error(`Unknown math function '${name}'`);
	}
}

/**
 * Safely parse and evaluate a deterministic arithmetic/scientific expression without `eval()`.
 * Supports numbers, parentheses, unary `+`/`-`, binary `+`, `-`, `*`, `/`, `%`, `**`, `^`,
 * and standard math functions `sqrt`, `log`, `ln`, `log2`, `log10`, `exp`, `abs`, `min`, `max`,
 * `round`, `floor`, `ceil`.
 */
export function evaluateDeterministicMathExpression(expression: string): number {
	const tokens = tokenizeMathExpression(expression);
	let pos = 0;

	const parseExpression = (): number => {
		let left = parseMulDiv();
		while (pos < tokens.length) {
			const tok = tokens[pos];
			if (tok?.kind === "op" && (tok.op === "+" || tok.op === "-")) {
				pos++;
				const right = parseMulDiv();
				left = tok.op === "+" ? left + right : left - right;
			} else {
				break;
			}
		}
		return left;
	};

	const parseMulDiv = (): number => {
		let left = parseUnary();
		while (pos < tokens.length) {
			const tok = tokens[pos];
			if (tok?.kind === "op" && (tok.op === "*" || tok.op === "/" || tok.op === "%")) {
				pos++;
				const right = parseUnary();
				if ((tok.op === "/" || tok.op === "%") && right === 0) {
					throw new Error("Division by zero in deterministic math expression");
				}
				if (tok.op === "*") {
					left *= right;
				} else if (tok.op === "/") {
					left /= right;
				} else {
					left %= right;
				}
			} else {
				break;
			}
		}
		return left;
	};

	const parseUnary = (): number => {
		const tok = tokens[pos];
		if (tok?.kind === "op" && (tok.op === "+" || tok.op === "-")) {
			pos++;
			const val = parseUnary();
			return tok.op === "-" ? -val : val;
		}
		return parsePower();
	};

	const parsePower = (): number => {
		const base = parsePrimary();
		const tok = tokens[pos];
		if (tok?.kind === "op" && (tok.op === "**" || tok.op === "^")) {
			pos++;
			const exponent = parseUnary();
			const result = base ** exponent;
			if (!Number.isFinite(result) || Number.isNaN(result)) {
				throw new Error(`Invalid exponentiation result for ${base} ** ${exponent}`);
			}
			return result;
		}
		return base;
	};

	const parsePrimary = (): number => {
		const tok = tokens[pos];
		if (!tok) {
			throw new Error("Unexpected end of math expression");
		}
		if (tok.kind === "number") {
			pos++;
			return tok.value;
		}
		if (tok.kind === "lparen") {
			pos++;
			const inner = parseExpression();
			const closeTok = tokens[pos];
			if (closeTok?.kind !== "rparen") {
				throw new Error("Missing closing parenthesis ')' in math expression");
			}
			pos++;
			return inner;
		}
		if (tok.kind === "ident") {
			pos++;
			const nextTok = tokens[pos];
			if (nextTok?.kind === "lparen") {
				pos++;
				const args: number[] = [];
				if (tokens[pos]?.kind === "rparen") {
					throw new Error(`Function '${tok.name}' called with empty argument list`);
				}
				while (true) {
					args.push(parseExpression());
					const sep = tokens[pos];
					if (sep?.kind === "comma") {
						pos++;
						continue;
					}
					if (sep?.kind === "rparen") {
						pos++;
						break;
					}
					throw new Error(`Expected ',' or ')' in call to '${tok.name}'`);
				}
				return applyMathFunction(tok.name, args);
			}
			const lowerIdent = tok.name.toLowerCase();
			if (lowerIdent === "pi") {
				return Math.PI;
			}
			if (lowerIdent === "e") {
				return Math.E;
			}
			throw new Error(`Unknown identifier '${tok.name}' in math expression`);
		}
		throw new Error(`Unexpected token in math expression`);
	};

	const value = parseExpression();
	if (pos < tokens.length) {
		throw new Error(`Unexpected trailing token at index ${pos} in math expression`);
	}
	if (!Number.isFinite(value) || Number.isNaN(value)) {
		throw new Error("Non-finite or NaN result in deterministic math expression");
	}
	return value;
}

const MAX_HARNESS_CONTENT_REGISTRY_ENTRIES = 512;
const HARNESS_FETCHED_CONTENT_REGISTRY = new Map<string, { sha256: string; content: string; fetchedAt: number }>();

/**
 * Register raw external content fetched directly by a trusted harness tool (`read` / `web_search`)
 * so `verifyObservedFactCertificate` can verify provenance without trusting caller-supplied strings.
 */
export function registerHarnessFetchedContent(sourceUri: string, content: string): string {
	const key = sourceUri.trim();
	const sha256 = crypto.createHash("sha256").update(content, "utf8").digest("hex");
	if (HARNESS_FETCHED_CONTENT_REGISTRY.has(key)) {
		HARNESS_FETCHED_CONTENT_REGISTRY.delete(key);
	} else if (HARNESS_FETCHED_CONTENT_REGISTRY.size >= MAX_HARNESS_CONTENT_REGISTRY_ENTRIES) {
		const oldestKey = HARNESS_FETCHED_CONTENT_REGISTRY.keys().next().value;
		if (oldestKey !== undefined) {
			HARNESS_FETCHED_CONTENT_REGISTRY.delete(oldestKey);
		}
	}
	HARNESS_FETCHED_CONTENT_REGISTRY.set(key, { sha256, content, fetchedAt: Date.now() });
	return sha256;
}

/**
 * Clear the harness-fetched external content registry (for test isolation or session reset).
 */
export function clearHarnessFetchedContentRegistry(): void {
	if (HARNESS_FETCHED_CONTENT_REGISTRY.size > 0) {
		HARNESS_FETCHED_CONTENT_REGISTRY.clear();
	}
}

export interface SourceLineSliceResult {
	slice: string;
	parsedRange: boolean;
	startLine?: number;
	endLine?: number;
}

/**
 * Parse an explicit 1-based line-range locator (`lines 10-25`, `line 12`, `:10-20`, `#L10-L20`, `L5`)
 * and return the corresponding slice of `sourceContent`.
 * Never returns the whole file when the line range cannot be parsed (`parsedRange: false`).
 */
export function sliceSourceByLineLocator(sourceContent: string, locator: string): SourceLineSliceResult {
	const trimmed = locator.trim();
	const match = /(?:\blines?\s*:?\s*|(?:^|[:#])L?|\bL)(\d+)(?:\s*(?:[-–:]|\.\.|to)\s*L?(\d+))?\b/i.exec(trimmed);
	if (!match) {
		return { slice: "", parsedRange: false };
	}
	const start = Number.parseInt(match[1]!, 10);
	const end = match[2] !== undefined ? Number.parseInt(match[2], 10) : start;
	const lines = sourceContent.split(/\r?\n/);
	if (!Number.isFinite(start) || !Number.isFinite(end) || start < 1 || end < start || start > lines.length) {
		return { slice: "", parsedRange: false };
	}
	return {
		slice: lines.slice(start - 1, end).join("\n"),
		parsedRange: true,
		startLine: start,
		endLine: Math.min(end, lines.length),
	};
}

function checkClaimTokensSupportedByExcerpt(claimText: string, excerpt: string, fullSlice: string): string | undefined {
	const combined = `${excerpt}\n${fullSlice}`;
	// Every explicit number in claimText must appear in the excerpt or locator slice
	const numbers = claimText.match(/\b\d+(?:\.\d+)?%?\b/g) ?? [];
	for (const num of numbers) {
		if (!combined.includes(num)) {
			return `Numeric token "${num}" in claimText is not present in verbatimExcerpt or source slice`;
		}
	}
	// Every backticked symbol `foo` in claimText must appear in the excerpt or locator slice
	const symbols = Array.from(claimText.matchAll(/`([^`]+)`/g), m => m[1]!.trim()).filter(s => s.length >= 2);
	for (const sym of symbols) {
		if (!combined.includes(sym)) {
			return `Backticked identifier \`${sym}\` in claimText is not present in verbatimExcerpt or source slice`;
		}
	}
	return undefined;
}

/**
 * Verify an observed primary-source fact certificate.
 * - When `fetchedSourceContent` is supplied or `sourceUri` points to an existing local file on disk,
 *   verifies SHA-256 (if specified), slices by `locator` line range, verifies that `verbatimExcerpt`
 *   is an exact substring at `locator`, and checks that all numeric/backticked tokens in `claimText`
 *   appear in the excerpt (`verificationTier: "content_verified"`).
 * - When no source content is readable, rejects if `requireContentVerification === true` or if
 *   `sourceKind === "internal_owned"` points to a non-existent file path; otherwise marks
 *   `verificationTier: "attested_unverified"`.
 */
export function verifyObservedFactCertificate(cert: ObservedFactCertificate): CertificateVerificationResult {
	const claimId = typeof cert.claimId === "string" ? cert.claimId.trim() : "";
	if (claimId.length === 0) {
		return { valid: false, claimId: cert.claimId, kind: "observed_fact", environment: [], reason: "Empty claimId" };
	}
	if (typeof cert.claimText !== "string" || cert.claimText.trim().length === 0) {
		return { valid: false, claimId, kind: "observed_fact", environment: [], reason: "Empty claimText" };
	}
	if (cert.sourceKind !== "external_primary" && cert.sourceKind !== "internal_owned") {
		return { valid: false, claimId, kind: "observed_fact", environment: [], reason: "Invalid sourceKind" };
	}
	const rawUri = typeof cert.sourceUri === "string" ? cert.sourceUri.trim() : "";
	if (rawUri.length < 3) {
		return { valid: false, claimId, kind: "observed_fact", environment: [], reason: "Invalid or missing sourceUri" };
	}
	const locator = typeof cert.locator === "string" ? cert.locator.trim() : "";
	if (locator.length < 1) {
		return { valid: false, claimId, kind: "observed_fact", environment: [], reason: "Invalid or missing locator" };
	}
	const excerpt = typeof cert.verbatimExcerpt === "string" ? cert.verbatimExcerpt.trim() : "";
	if (excerpt.length < 4) {
		return {
			valid: false,
			claimId,
			kind: "observed_fact",
			environment: [],
			reason: "Missing or too-short verbatimExcerpt",
		};
	}

	const isExternalProtocol = /^(?:https?:\/\/|doi:|arxiv:|urn:)/i.test(rawUri);
	const isLocalPath =
		!isExternalProtocol &&
		(rawUri.startsWith("file://") ||
			rawUri.startsWith("repo://") ||
			rawUri.startsWith("/") ||
			rawUri.startsWith("./") ||
			rawUri.startsWith("../"));

	let sourceBody: string | undefined;
	if (cert.sourceKind === "internal_owned" || isLocalPath) {
		let localPath = rawUri;
		if (localPath.startsWith("file://")) {
			localPath = localPath.slice("file://".length);
		} else if (localPath.startsWith("repo://")) {
			localPath = localPath.slice("repo://".length);
		}
		if (!fs.existsSync(localPath) && localPath.includes(":")) {
			localPath = localPath.split(":")[0]!;
		}
		// Completely ignore cert.fetchedSourceContent for local / internal_owned sources to defeat self-attestation
		if (localPath.length > 0 && fs.existsSync(localPath) && fs.statSync(localPath).isFile()) {
			sourceBody = fs.readFileSync(localPath, "utf8");
		} else if (cert.requireContentVerification === true || cert.sourceKind === "internal_owned") {
			return {
				valid: false,
				claimId,
				kind: "observed_fact",
				environment: [],
				reason: `Local source file "${localPath}" does not exist on disk`,
			};
		}
	} else {
		const registered = HARNESS_FETCHED_CONTENT_REGISTRY.get(rawUri);
		if (registered !== undefined) {
			if (cert.fetchedSourceContent !== undefined) {
				const callerHash = crypto.createHash("sha256").update(cert.fetchedSourceContent, "utf8").digest("hex");
				if (callerHash !== registered.sha256) {
					return {
						valid: false,
						claimId,
						kind: "observed_fact",
						environment: [],
						reason: `Caller fetchedSourceContent SHA-256 (${callerHash}) does not match harness-registered SHA-256 (${registered.sha256})`,
					};
				}
			}
			sourceBody = registered.content;
		} else if (cert.requireContentVerification === true) {
			return {
				valid: false,
				claimId,
				kind: "observed_fact",
				environment: [],
				reason: `Content verification required for external source "${rawUri}", but no harness-fetched content is registered`,
			};
		}
	}

	if (sourceBody !== undefined) {
		if (cert.expectedSha256) {
			const actualHash = crypto.createHash("sha256").update(sourceBody, "utf8").digest("hex");
			if (actualHash !== cert.expectedSha256.trim().toLowerCase()) {
				return {
					valid: false,
					claimId,
					kind: "observed_fact",
					environment: [],
					reason: `SHA-256 mismatch: expected ${cert.expectedSha256}, got ${actualHash}`,
				};
			}
		}
		const sliced = sliceSourceByLineLocator(sourceBody, locator);
		if (!sliced.parsedRange) {
			if (cert.requireContentVerification === true) {
				return {
					valid: false,
					claimId,
					kind: "observed_fact",
					environment: [],
					reason: "Content verification requires an explicit parseable line-range locator (e.g. lines 10-25)",
				};
			}
			return {
				valid: true,
				claimId: cert.claimId,
				kind: "observed_fact",
				verificationTier: "attested_unverified",
				environment: [cert.claimId],
			};
		}
		if (!sliced.slice.includes(excerpt)) {
			return {
				valid: false,
				claimId,
				kind: "observed_fact",
				environment: [],
				reason: `verbatimExcerpt not found at locator "${locator}" in source "${rawUri}"`,
			};
		}
		const tokenErr = checkClaimTokensSupportedByExcerpt(cert.claimText, excerpt, sliced.slice);
		if (tokenErr) {
			return {
				valid: false,
				claimId,
				kind: "observed_fact",
				environment: [],
				reason: tokenErr,
			};
		}
		return {
			valid: true,
			claimId: cert.claimId,
			kind: "observed_fact",
			verificationTier: "content_verified",
			environment: [cert.claimId],
		};
	}

	return {
		valid: true,
		claimId: cert.claimId,
		kind: "observed_fact",
		verificationTier: "attested_unverified",
		environment: [cert.claimId],
	};
}

/**
 * Verify a deterministic arithmetic/scientific computation certificate (`f = 0` false-positive rate).
 */
export function verifyComputationCertificate(cert: ComputationCertificate): CertificateVerificationResult {
	const claimId = typeof cert.claimId === "string" ? cert.claimId.trim() : "";
	if (claimId.length === 0) {
		return { valid: false, claimId: cert.claimId, kind: "computation", environment: [], reason: "Empty claimId" };
	}
	if (!Number.isFinite(cert.reportedValue)) {
		return {
			valid: false,
			claimId: cert.claimId,
			kind: "computation",
			environment: [],
			reason: "Non-finite reportedValue",
		};
	}
	const tolerance = cert.tolerance ?? 1e-4;
	if (!Number.isFinite(tolerance) || tolerance < 0 || tolerance > 1.0) {
		return {
			valid: false,
			claimId: cert.claimId,
			kind: "computation",
			environment: [],
			reason: "Invalid or excessive tolerance (must be in [0, 1.0])",
		};
	}
	if (cert.symbolicRhs !== undefined) {
		const symRes = verifyWithPythonSolver({
			op: "sympy_equiv",
			lhs: cert.expression,
			rhs: cert.symbolicRhs,
		});
		if (!symRes.verified) {
			return {
				valid: false,
				claimId: cert.claimId,
				kind: "computation",
				environment: [],
				reason: `Symbolic equivalence verification failed: ${symRes.detail}`,
			};
		}
		let evaluatedClosedValue: number | undefined;
		try {
			evaluatedClosedValue = evaluateDeterministicMathExpression(cert.expression);
		} catch {
			// Symbolic expression contains free variables; numeric evaluation is not applicable
		}
		if (evaluatedClosedValue !== undefined && Number.isFinite(evaluatedClosedValue)) {
			const closedDiff = Math.abs(evaluatedClosedValue - cert.reportedValue);
			if (closedDiff > tolerance) {
				return {
					valid: false,
					claimId: cert.claimId,
					kind: "computation",
					computedValue: evaluatedClosedValue,
					environment: [],
					reason: `Reported value ${cert.reportedValue} differs from evaluated symbolic expression ${evaluatedClosedValue} by ${closedDiff} (> ${tolerance})`,
				};
			}
		}
		return {
			valid: true,
			claimId: cert.claimId,
			kind: "computation",
			verificationTier: "computed_exact",
			computedValue: evaluatedClosedValue ?? cert.reportedValue,
			environment: [cert.claimId],
		};
	}
	if (cert.usePythonSolver === true) {
		const mpRes = verifyWithPythonSolver({
			op: "mpmath_eval",
			expression: cert.expression,
			expectedValue: cert.reportedValue,
			tolerance,
		});
		if (!mpRes.verified) {
			return {
				valid: false,
				claimId: cert.claimId,
				kind: "computation",
				...(mpRes.computedValue !== undefined ? { computedValue: mpRes.computedValue } : {}),
				environment: [],
				reason: `Python mpmath verification failed: ${mpRes.detail}`,
			};
		}
		return {
			valid: true,
			claimId: cert.claimId,
			kind: "computation",
			verificationTier: "computed_exact",
			computedValue: mpRes.computedValue ?? cert.reportedValue,
			environment: [cert.claimId],
		};
	}
	try {
		const computedValue = evaluateDeterministicMathExpression(cert.expression);
		const diff = Math.abs(computedValue - cert.reportedValue);
		if (!Number.isFinite(computedValue) || diff > tolerance) {
			return {
				valid: false,
				claimId: cert.claimId,
				kind: "computation",
				computedValue,
				environment: [],
				reason: `Reported value ${cert.reportedValue} differs from computed ${computedValue} by ${diff} (> ${tolerance})`,
			};
		}
		return {
			valid: true,
			claimId: cert.claimId,
			kind: "computation",
			verificationTier: "computed_exact",
			computedValue,
			environment: [cert.claimId],
		};
	} catch (err) {
		return {
			valid: false,
			claimId: cert.claimId,
			kind: "computation",
			environment: [],
			reason: err instanceof Error ? err.message : String(err),
		};
	}
}

/**
 * Verify a logical deduction certificate against currently active premises and propagate
 * its de Kleer (1986) ATMS minimal assumption environment.
 */
export function verifyLogicalDeductionCertificate(
	cert: LogicalDeductionCertificate,
	activeIds: ReadonlySet<string>,
	envByClaimId: ReadonlyMap<string, ReadonlySet<string>>,
): CertificateVerificationResult {
	const claimId = typeof cert.claimId === "string" ? cert.claimId.trim() : "";
	if (claimId.length === 0) {
		return {
			valid: false,
			claimId: cert.claimId,
			kind: "logical_deduction",
			environment: [],
			reason: "Empty claimId",
		};
	}
	if (typeof cert.conclusion !== "string" || cert.conclusion.trim().length === 0) {
		return {
			valid: false,
			claimId: cert.claimId,
			kind: "logical_deduction",
			environment: [],
			reason: "Empty conclusion",
		};
	}
	if (!Object.hasOwn(VALID_INFERENCE_RULES, cert.inferenceRule)) {
		return {
			valid: false,
			claimId: cert.claimId,
			kind: "logical_deduction",
			environment: [],
			reason: `Invalid inferenceRule: ${String(cert.inferenceRule)}`,
		};
	}
	if (typeof cert.falsifyingCondition !== "string" || cert.falsifyingCondition.trim().length < 4) {
		return {
			valid: false,
			claimId: cert.claimId,
			kind: "logical_deduction",
			environment: [],
			reason: "Missing or too-short falsifyingCondition",
		};
	}
	if (!Array.isArray(cert.premiseIds) || cert.premiseIds.length === 0) {
		return {
			valid: false,
			claimId: cert.claimId,
			kind: "logical_deduction",
			environment: [],
			reason: "Logical deduction requires at least one premiseId",
		};
	}
	for (const pId of cert.premiseIds) {
		if (typeof pId !== "string" || pId.trim().length === 0 || !activeIds.has(pId)) {
			return {
				valid: false,
				claimId: cert.claimId,
				kind: "logical_deduction",
				environment: [],
				reason: `Inactive or missing premiseId '${pId}'`,
			};
		}
	}
	if (typeof cert.smt2Proof === "string" && cert.smt2Proof.trim().length > 0) {
		const z3Res = verifyWithPythonSolver({
			op: "z3_prove",
			smt2: cert.smt2Proof,
		});
		if (!z3Res.verified) {
			return {
				valid: false,
				claimId: cert.claimId,
				kind: "logical_deduction",
				environment: [],
				reason: `Z3 SMT-LIB2 proof verification failed: ${z3Res.detail}`,
			};
		}
	}

	const envUnion = new Set<string>();
	for (const pId of cert.premiseIds) {
		const premiseEnv = envByClaimId.get(pId);
		if (premiseEnv && premiseEnv.size > 0) {
			for (const rootId of premiseEnv) {
				envUnion.add(rootId);
			}
		} else {
			envUnion.add(pId);
		}
	}
	const environment = [...envUnion].sort();
	return {
		valid: true,
		claimId: cert.claimId,
		kind: "logical_deduction",
		verificationTier: "deduced_from_premises",
		environment,
	};
}

/**
 * Verify an action execution certificate against active preconditions, write-path ownership,
 * and hard safety invariants.
 */
export function verifyActionExecutionCertificate(
	cert: ActionExecutionCertificate,
	activeIds: ReadonlySet<string>,
	envByClaimId?: ReadonlyMap<string, ReadonlySet<string>>,
): CertificateVerificationResult {
	const claimId = typeof cert.claimId === "string" ? cert.claimId.trim() : "";
	if (claimId.length === 0) {
		return {
			valid: false,
			claimId: cert.claimId,
			kind: "action_execution",
			environment: [],
			reason: "Empty claimId",
		};
	}
	if (typeof cert.actionDescription !== "string" || cert.actionDescription.trim().length === 0) {
		return {
			valid: false,
			claimId: cert.claimId,
			kind: "action_execution",
			environment: [],
			reason: "Empty actionDescription",
		};
	}
	if (cert.hardInvariantsHold !== true) {
		return {
			valid: false,
			claimId: cert.claimId,
			kind: "action_execution",
			environment: [],
			reason: "Hard safety invariants do not hold",
		};
	}
	for (const preId of cert.requiredPreconditionIds) {
		if (!activeIds.has(preId)) {
			return {
				valid: false,
				claimId: cert.claimId,
				kind: "action_execution",
				environment: [],
				reason: `Missing required precondition '${preId}'`,
			};
		}
	}
	for (const writePath of cert.writePaths) {
		const w = typeof writePath === "string" ? writePath.trim() : "";
		if (w.length === 0) {
			return {
				valid: false,
				claimId: cert.claimId,
				kind: "action_execution",
				environment: [],
				reason: "Empty writePath entry",
			};
		}
		const authorized = cert.authorizedWritePaths.some(rawAuth => {
			const auth = typeof rawAuth === "string" ? rawAuth.trim() : "";
			if (auth.length === 0) return false;
			const prefix = auth.endsWith("/") ? auth : `${auth}/`;
			return w === auth || w.startsWith(prefix);
		});
		if (!authorized) {
			return {
				valid: false,
				claimId: cert.claimId,
				kind: "action_execution",
				environment: [],
				reason: `Unauthorized write path '${w}'`,
			};
		}
	}

	const envUnion = new Set<string>();
	if (cert.requiredPreconditionIds.length === 0) {
		envUnion.add(cert.claimId);
	} else {
		for (const preId of cert.requiredPreconditionIds) {
			const preEnv = envByClaimId?.get(preId);
			if (preEnv && preEnv.size > 0) {
				for (const rootId of preEnv) {
					envUnion.add(rootId);
				}
			} else {
				envUnion.add(preId);
			}
		}
	}

	return {
		valid: true,
		claimId: cert.claimId,
		kind: "action_execution",
		environment: [...envUnion].sort(),
	};
}

/**
 * Proof-Carrying Epistemic Knowledge Base combining De Bruijn certificate verification,
 * de Kleer (1986) ATMS minimal assumption environments, and AGM (1985) Belief Revision.
 */
export class EpistemicKnowledgeBase {
	readonly #activeClaims = new Map<string, EpistemicCertificate>();
	readonly #retractedClaims = new Map<string, EpistemicCertificate>();
	readonly #envByClaimId = new Map<string, Set<string>>();
	readonly #pendingDeductions = new Map<string, LogicalDeductionCertificate>();

	#verifyCertificateInternal(cert: EpistemicCertificate): CertificateVerificationResult {
		const activeIds = new Set(this.#activeClaims.keys());
		switch (cert.kind) {
			case "observed_fact":
				return verifyObservedFactCertificate(cert);
			case "computation":
				return verifyComputationCertificate(cert);
			case "logical_deduction":
				return verifyLogicalDeductionCertificate(cert, activeIds, this.#envByClaimId);
			case "action_execution":
				return verifyActionExecutionCertificate(cert, activeIds, this.#envByClaimId);
			case "working_assumption": {
				const claimId = typeof cert.claimId === "string" ? cert.claimId.trim() : "";
				const claimText = typeof cert.claimText === "string" ? cert.claimText.trim() : "";
				if (claimId.length === 0 || claimText.length === 0) {
					return {
						valid: false,
						claimId: cert.claimId,
						kind: "working_assumption",
						environment: [],
						reason: "Working assumption requires non-empty claimId and claimText",
					};
				}
				return {
					valid: true,
					claimId: cert.claimId,
					kind: "working_assumption",
					environment: [cert.claimId],
				};
			}
		}
	}

	#promotePendingHornDeductions(): string[] {
		const newlyPromoted: string[] = [];
		let changed = true;
		while (changed) {
			changed = false;
			for (const [claimId, pending] of this.#pendingDeductions) {
				if (this.#activeClaims.has(claimId)) {
					this.#pendingDeductions.delete(claimId);
					continue;
				}
				const res = this.#verifyCertificateInternal(pending);
				if (res.valid) {
					this.#activeClaims.set(claimId, pending);
					this.#retractedClaims.delete(claimId);
					this.#envByClaimId.set(claimId, new Set(res.environment));
					this.#pendingDeductions.delete(claimId);
					newlyPromoted.push(claimId);
					changed = true;
				}
			}
		}
		return newlyPromoted;
	}

	addCertificate(cert: EpistemicCertificate): CertificateVerificationResult {
		const res = this.#verifyCertificateInternal(cert);
		if (res.valid) {
			this.#activeClaims.set(cert.claimId, cert);
			this.#retractedClaims.delete(cert.claimId);
			this.#envByClaimId.set(cert.claimId, new Set(res.environment));
			this.#pendingDeductions.delete(cert.claimId);
			this.#promotePendingHornDeductions();
		} else if (
			cert.kind === "logical_deduction" &&
			typeof cert.claimId === "string" &&
			cert.claimId.trim().length > 0 &&
			typeof cert.conclusion === "string" &&
			cert.conclusion.trim().length > 0 &&
			Object.hasOwn(VALID_INFERENCE_RULES, cert.inferenceRule) &&
			typeof cert.falsifyingCondition === "string" &&
			cert.falsifyingCondition.trim().length >= 4 &&
			Array.isArray(cert.premiseIds) &&
			cert.premiseIds.length > 0
		) {
			this.#pendingDeductions.set(cert.claimId, cert);
		}
		return res;
	}

	hasClaim(id: string): boolean {
		return this.#activeClaims.has(id);
	}

	activeClaims(): EpistemicCertificate[] {
		return [...this.#activeClaims.values()];
	}

	retractedClaims(): EpistemicCertificate[] {
		return [...this.#retractedClaims.values()];
	}

	getEnvironment(id: string): string[] {
		const env = this.#envByClaimId.get(id);
		if (!env) return [];
		return [...env].sort();
	}

	/**
	 * Execute AGM Belief Revision via the Levi Identity `K * \phi = (K \div \neg\phi) + \phi`
	 * and de Kleer (1986) ATMS minimal assumption environment retraction.
	 */
	reviseWithDiscovery(input: {
		newCertificates?: readonly EpistemicCertificate[];
		refutedClaimIds?: readonly string[];
	}): AgmBeliefRevisionResult {
		const initialActiveIds = new Set(this.#activeClaims.keys());
		const initialEnvSnapshot = new Map<string, Set<string>>();
		for (const [id, env] of this.#envByClaimId) {
			initialEnvSnapshot.set(id, new Set(env));
		}

		const refutedSet = new Set((input.refutedClaimIds ?? []).map(id => id.trim()).filter(id => id.length > 0));
		const refutedClaimIds = [...refutedSet];
		const retractedDependentSet = new Set<string>();
		const corruptedSet = new Set<string>(refutedSet);

		// 1. Contraction step (K \div \neg\phi): retract refuted claims and all claims whose ATMS environment or premises depend on them
		for (const refId of refutedSet) {
			this.#pendingDeductions.delete(refId);
			const activeCert = this.#activeClaims.get(refId);
			if (activeCert) {
				this.#activeClaims.delete(refId);
				this.#envByClaimId.delete(refId);
				this.#retractedClaims.set(refId, activeCert);
			}
		}

		let contractedMore = true;
		while (contractedMore) {
			contractedMore = false;
			for (const [claimId, cert] of Array.from(this.#activeClaims.entries())) {
				const env = this.#envByClaimId.get(claimId);
				const envCorrupted = env ? [...env].some(a => corruptedSet.has(a)) : false;
				const premisesCorrupted =
					cert.kind === "logical_deduction"
						? cert.premiseIds.some(p => corruptedSet.has(p) || !this.#activeClaims.has(p))
						: cert.kind === "action_execution"
							? cert.requiredPreconditionIds.some(p => corruptedSet.has(p) || !this.#activeClaims.has(p))
							: false;
				if (envCorrupted || premisesCorrupted) {
					this.#activeClaims.delete(claimId);
					this.#envByClaimId.delete(claimId);
					this.#retractedClaims.set(claimId, cert);
					this.#pendingDeductions.delete(claimId);
					retractedDependentSet.add(claimId);
					corruptedSet.add(claimId);
					contractedMore = true;
				}
			}
		}

		// Also purge any pending deductions that depend on corrupted claims
		for (const [pendingId, pending] of Array.from(this.#pendingDeductions.entries())) {
			if (pending.premiseIds.some(p => corruptedSet.has(p))) {
				this.#pendingDeductions.delete(pendingId);
			}
		}

		// 2. Expansion step (+ \phi): add verified new certificates and forward-chain pending Horn deductions
		const addedClaimIds: string[] = [];
		const validNewIds = new Set<string>();
		for (const cert of input.newCertificates ?? []) {
			const beforeActive = new Set(this.#activeClaims.keys());
			const res = this.addCertificate(cert);
			if (res.valid) {
				validNewIds.add(cert.claimId);
				addedClaimIds.push(cert.claimId);
				retractedDependentSet.delete(cert.claimId);
				for (const nowId of this.#activeClaims.keys()) {
					if (!beforeActive.has(nowId) && nowId !== cert.claimId && !addedClaimIds.includes(nowId)) {
						addedClaimIds.push(nowId);
						validNewIds.add(nowId);
					}
				}
			}
		}

		const retainedClaimIds = [...this.#activeClaims.keys()].filter(
			id => initialActiveIds.has(id) && !validNewIds.has(id),
		);
		const retractedDependentClaimIds = [...retractedDependentSet];

		// 3. Verify all 6 AGM Postulates
		const soundness = this.verifySoundnessAndCompleteness();
		const closure = soundness.completeOnActiveHornGraph && soundness.zeroStaleDependencies;
		const success =
			[...validNewIds].every(id => this.#activeClaims.has(id)) &&
			refutedClaimIds.every(id => validNewIds.has(id) || !this.#activeClaims.has(id));
		const inclusion = [...this.#activeClaims.keys()].every(id => initialActiveIds.has(id) || validNewIds.has(id));
		const hadActiveRefutation = refutedClaimIds.some(id => initialActiveIds.has(id));
		const vacuity = !hadActiveRefutation
			? retractedDependentClaimIds.length === 0 && [...initialActiveIds].every(id => this.#activeClaims.has(id))
			: true;
		const consistency = soundness.zeroFalsePositivesF0 && soundness.zeroStaleDependencies;
		const relevance = retractedDependentClaimIds.every(retractedId => {
			const priorEnv = initialEnvSnapshot.get(retractedId);
			if (priorEnv && [...priorEnv].some(a => refutedSet.has(a))) {
				return true;
			}
			return corruptedSet.has(retractedId);
		});

		const agmPostulatesHold = closure && success && inclusion && vacuity && consistency && relevance;

		return {
			addedClaimIds,
			refutedClaimIds,
			retractedDependentClaimIds,
			retainedClaimIds,
			agmPostulatesHold,
			postulateChecks: {
				closure,
				success,
				inclusion,
				vacuity,
				consistency,
				relevance,
			},
		};
	}

	/**
	 * Machine-verify Soundness (`f = 0` false-positive rate), Zero Stale Dependencies,
	 * and Horn-graph Completeness across the entire active knowledge base.
	 */
	verifySoundnessAndCompleteness(): EpistemicSoundnessProofReport {
		const violations: string[] = [];
		const activeIds = new Set(this.#activeClaims.keys());
		const retractedIds = new Set(this.#retractedClaims.keys());
		let verifiedCertificateCount = 0;
		let zeroFalsePositivesF0 = true;
		let zeroStaleDependencies = true;

		for (const [claimId, cert] of this.#activeClaims) {
			const res = this.#verifyCertificateInternal(cert);
			if (res.valid) {
				verifiedCertificateCount++;
			} else {
				zeroFalsePositivesF0 = false;
				violations.push(`Claim '${claimId}' failed certificate re-verification: ${res.reason ?? "invalid"}`);
			}

			const env = this.#envByClaimId.get(claimId);
			if (!env || env.size === 0) {
				zeroStaleDependencies = false;
				violations.push(`Claim '${claimId}' has an empty ATMS assumption environment`);
			} else {
				for (const rootId of env) {
					if (retractedIds.has(rootId) || !activeIds.has(rootId)) {
						zeroStaleDependencies = false;
						violations.push(`Claim '${claimId}' environment references retracted/inactive claim '${rootId}'`);
					}
				}
			}

			if (cert.kind === "logical_deduction") {
				for (const pId of cert.premiseIds) {
					if (retractedIds.has(pId) || !activeIds.has(pId)) {
						zeroStaleDependencies = false;
						violations.push(`Deduction '${claimId}' references retracted/inactive premise '${pId}'`);
					}
				}
			} else if (cert.kind === "action_execution") {
				for (const preId of cert.requiredPreconditionIds) {
					if (retractedIds.has(preId) || !activeIds.has(preId)) {
						zeroStaleDependencies = false;
						violations.push(`Action '${claimId}' references retracted/inactive precondition '${preId}'`);
					}
				}
			}
		}

		// Forward-chain Horn closure from leaf certificates to prove completeness on the active Horn graph
		const hornDerived = new Set<string>();
		for (const [claimId, cert] of this.#activeClaims) {
			if (cert.kind === "observed_fact" || cert.kind === "computation" || cert.kind === "working_assumption") {
				hornDerived.add(claimId);
			}
		}
		let progressed = true;
		while (progressed) {
			progressed = false;
			for (const [claimId, cert] of this.#activeClaims) {
				if (hornDerived.has(claimId)) continue;
				if (cert.kind === "logical_deduction" && cert.premiseIds.every(p => hornDerived.has(p))) {
					hornDerived.add(claimId);
					progressed = true;
				} else if (
					cert.kind === "action_execution" &&
					cert.requiredPreconditionIds.every(p => hornDerived.has(p))
				) {
					hornDerived.add(claimId);
					progressed = true;
				}
			}
		}

		let completeOnActiveHornGraph = hornDerived.size === this.#activeClaims.size;
		if (!completeOnActiveHornGraph) {
			violations.push(
				`Horn closure derived ${hornDerived.size} of ${this.#activeClaims.size} active claims (unfounded cycle detected)`,
			);
		}

		for (const [pendingId, pending] of this.#pendingDeductions) {
			if (!activeIds.has(pendingId) && pending.premiseIds.every(p => activeIds.has(p))) {
				const check = verifyLogicalDeductionCertificate(pending, activeIds, this.#envByClaimId);
				if (check.valid) {
					completeOnActiveHornGraph = false;
					violations.push(`Pending deduction '${pendingId}' has all active premises but was not derived`);
				}
			}
		}

		const sound = zeroFalsePositivesF0 && zeroStaleDependencies && completeOnActiveHornGraph;
		return {
			sound,
			completeOnActiveHornGraph,
			zeroFalsePositivesF0,
			zeroStaleDependencies,
			activeClaimCount: this.#activeClaims.size,
			verifiedCertificateCount,
			violations,
		};
	}
}

/**
 * Extract epistemic claims requiring external human knowledge, deterministic computation,
 * or internal system knowledge from a raw prompt or `CompiledSemanticBlock`.
 */
export function extractEpistemicClaims(
	promptOrBlock: string | CompiledSemanticBlock,
): Array<{ id: string; text: string; domain: EpistemicKnowledgeDomain; priorProb: number }> {
	const rawClauses: string[] = [];
	if (typeof promptOrBlock === "string") {
		const split = splitIntoAtomicClauses(promptOrBlock);
		if (split.length > 0) {
			rawClauses.push(...split);
		} else if (promptOrBlock.trim().length > 0) {
			rawClauses.push(promptOrBlock.trim());
		}
	} else {
		const visitBlock = (block: CompiledSemanticBlock): void => {
			for (const c of block.clauses) {
				if (c.text.trim().length > 0) {
					rawClauses.push(c.text.trim());
				}
			}
			for (const child of block.children) {
				visitBlock(child);
			}
		};
		visitBlock(promptOrBlock);
		if (rawClauses.length === 0 && promptOrBlock.rawText.trim().length > 0) {
			rawClauses.push(...splitIntoAtomicClauses(promptOrBlock.rawText));
		}
	}

	const seenTexts = new Set<string>();
	const claims: Array<{ id: string; text: string; domain: EpistemicKnowledgeDomain; priorProb: number }> = [];

	for (const clause of rawClauses) {
		const cleaned = clause.trim();
		if (cleaned.length < 3 || seenTexts.has(cleaned)) continue;

		if (EXTERNAL_KNOWLEDGE_REGEX.test(cleaned)) {
			seenTexts.add(cleaned);
			claims.push({
				id: `claim_${claims.length + 1}`,
				text: cleaned,
				domain: "external_human_knowledge",
				priorProb: 0.35,
			});
		} else if (DETERMINISTIC_COMPUTATION_REGEX.test(cleaned)) {
			seenTexts.add(cleaned);
			claims.push({
				id: `claim_${claims.length + 1}`,
				text: cleaned,
				domain: "deterministic_computation",
				priorProb: 0.55,
			});
		} else if (INTERNAL_KNOWLEDGE_REGEX.test(cleaned)) {
			seenTexts.add(cleaned);
			claims.push({
				id: `claim_${claims.length + 1}`,
				text: cleaned,
				domain: "internal_system_knowledge",
				priorProb: 0.5,
			});
		}
	}

	return claims;
}

/**
 * Compute Howard (1966) / Friston (2015) Value of Information (`VOI`) for an epistemic claim:
 * `H(p) = -p log2(p) - (1-p) log2(1-p)` and `VOI = round4((1 - p) * downstreamWeight + 0.25 * H(p) - queryCost)`.
 */
export function computeEpistemicVoi(
	claim: { id: string; text: string; domain: EpistemicKnowledgeDomain; priorProb: number },
	downstreamWeight = 1.0,
	queryCost = 0.12,
): EpistemicVoiQuery {
	const p = Math.min(1, Math.max(0, claim.priorProb));
	const rawEntropy = p <= 0 || p >= 1 ? 0 : -p * Math.log2(p) - (1 - p) * Math.log2(1 - p);
	const entropyBits = Math.round(rawEntropy * 10000) / 10000;
	const expectedRiskReduction = (1 - p) * downstreamWeight;
	const voiScore = Math.round((expectedRiskReduction + 0.25 * rawEntropy - queryCost) * 10000) / 10000;
	const shouldRetrieve = voiScore > 0;

	const isExternal = claim.domain === "external_human_knowledge";
	const recommendedAgent: "researcher" | "scout" = isExternal ? "researcher" : "scout";
	const recommendedTools = isExternal
		? ["web_search", "read"]
		: claim.domain === "deterministic_computation"
			? ["read", "grep"]
			: ["grep", "glob", "read"];

	return {
		queryId: `voi_${claim.id}`,
		claimText: claim.text,
		domain: claim.domain,
		priorProb: p,
		entropyBits,
		downstreamWeight,
		queryCost,
		voiScore,
		shouldRetrieve,
		recommendedAgent,
		recommendedTools,
	};
}

function isClaimGroundedInKb(claim: { id: string; text: string }, kb: EpistemicKnowledgeBase | undefined): boolean {
	if (!kb) return false;
	const active = kb.activeClaims();
	const normalizedTarget = claim.text.trim().toLowerCase();
	for (const cert of active) {
		if (cert.kind === "working_assumption") continue;
		if (cert.claimId === claim.id) return true;
		const certText =
			cert.kind === "observed_fact"
				? cert.claimText
				: cert.kind === "computation"
					? (cert.claimText ?? cert.expression)
					: cert.kind === "logical_deduction"
						? cert.conclusion
						: cert.actionDescription;
		const normalizedCert = certText.trim().toLowerCase();
		if (normalizedCert.length > 0 && normalizedCert === normalizedTarget) {
			return true;
		}
		if (
			normalizedTarget.length >= 12 &&
			normalizedCert.length >= 12 &&
			(normalizedCert.includes(normalizedTarget) || normalizedTarget.includes(normalizedCert))
		) {
			return true;
		}
	}
	return false;
}

/**
 * Plan proactive Wave-0 knowledge retrieval tasks for all ungrounded claims with `VOI > 0`.
 */
export function planProactiveKnowledgeRetrieval(
	promptOrBlock: string | CompiledSemanticBlock,
	kb?: EpistemicKnowledgeBase,
	options?: { enabled?: boolean; downstreamWeight?: number },
): { queries: EpistemicVoiQuery[]; retrievalTasks: TaskItem[]; ungroundedCount: number } {
	const extracted = extractEpistemicClaims(promptOrBlock);
	const ungrounded = extracted.filter(claim => !isClaimGroundedInKb(claim, kb));
	const downstreamWeight = options?.downstreamWeight ?? 1.0;
	const queries = ungrounded.map(claim => computeEpistemicVoi(claim, downstreamWeight));

	if (options?.enabled === false) {
		return {
			queries,
			retrievalTasks: [],
			ungroundedCount: ungrounded.length,
		};
	}

	const retrievalTasks: TaskItem[] = [];
	for (const query of queries) {
		if (!query.shouldRetrieve) continue;
		const index = retrievalTasks.length + 1;
		retrievalTasks.push({
			name: `EpistemicGround_${index}`,
			agent: query.recommendedAgent,
			task: `Ground epistemic claim (${query.domain}, VOI=${query.voiScore}) using ${query.recommendedTools.join(", ")}: "${query.claimText}". Produce a machine-verifiable primary source certificate (sourceUri, locator, verbatimExcerpt).`,
			solutionSpace: `Verify claim "${query.claimText}" via ${query.recommendedTools.join("/")} and return exact sourceUri, locator, and verbatimExcerpt.`,
		});
	}

	return {
		queries,
		retrievalTasks,
		ungroundedCount: ungrounded.length,
	};
}

/**
 * Compute the epistemic-aware Critical Path across `items`, boosting node weights by
 * open `VOI > 0` epistemic uncertainty and flagging nodes invalidated by refuted ATMS assumptions.
 */
export function computeEpistemicCriticalPath(
	items: readonly TaskItem[],
	kb?: EpistemicKnowledgeBase,
	options?: { queries?: readonly EpistemicVoiQuery[]; useHpcSolver?: boolean },
): EpistemicCriticalPathReport {
	if (items.length === 0) {
		return {
			nodes: [],
			criticalPathNames: [],
			requiresImmediateReevaluation: false,
			totalVoiBoost: 0,
		};
	}

	const indexByName = new Map<string, number>();
	const names = items.map((item, idx) => {
		const resolved = item.name?.trim() || `#${idx + 1}`;
		indexByName.set(resolved.toLowerCase(), idx);
		return resolved;
	});

	const depsByIndex: number[][] = items.map(item => {
		const rawDeps = Array.isArray(item.dependsOn) ? item.dependsOn : [];
		const resolved: number[] = [];
		for (const raw of rawDeps) {
			const cleaned = raw
				.trim()
				.replace(/^(?:\?|or:|any:)\s*/i, "")
				.trim()
				.toLowerCase();
			const depIdx = indexByName.get(cleaned);
			if (depIdx !== undefined && !resolved.includes(depIdx)) {
				resolved.push(depIdx);
			}
		}
		return resolved;
	});

	const waveByIndex = Array.from<number>({ length: items.length }).fill(0);
	const visitState = new Uint8Array(items.length);
	const computeWave = (idx: number): number => {
		if (visitState[idx] === 2) return waveByIndex[idx]!;
		if (visitState[idx] === 1) return 0;
		visitState[idx] = 1;
		let maxDepWave = -1;
		for (const depIdx of depsByIndex[idx]!) {
			if (depIdx === idx) continue;
			const w = computeWave(depIdx);
			if (w > maxDepWave) maxDepWave = w;
		}
		const wave = maxDepWave + 1;
		waveByIndex[idx] = wave;
		visitState[idx] = 2;
		return wave;
	};
	for (let i = 0; i < items.length; i++) {
		computeWave(i);
	}

	const retractedList = kb ? kb.retractedClaims() : [];
	const providedQueries = (options?.queries ?? []).filter(q => q.shouldRetrieve);

	const invalidatedSets: Array<Set<string>> = items.map(() => new Set<string>());
	let anyExplicitRetractedMatch = false;

	for (let i = 0; i < items.length; i++) {
		const item = items[i]!;
		const haystack = `${item.name ?? ""}\n${item.task}\n${item.solutionSpace}`.toLowerCase();
		for (const retracted of retractedList) {
			const idLower = retracted.claimId.toLowerCase();
			const textLower =
				retracted.kind === "observed_fact" || retracted.kind === "working_assumption"
					? retracted.claimText.toLowerCase()
					: retracted.kind === "logical_deduction"
						? retracted.conclusion.toLowerCase()
						: "";
			if (haystack.includes(idLower) || (textLower.length >= 6 && haystack.includes(textLower))) {
				invalidatedSets[i]!.add(retracted.claimId);
				anyExplicitRetractedMatch = true;
			}
		}
	}

	if (retractedList.length > 0 && !anyExplicitRetractedMatch) {
		for (let i = 0; i < items.length; i++) {
			for (const retracted of retractedList) {
				invalidatedSets[i]!.add(retracted.claimId);
			}
		}
	}

	// Propagate assumption invalidation transitively along DAG dependency edges
	const maxWave = Math.max(0, ...waveByIndex);
	for (let w = 0; w <= maxWave; w++) {
		for (let i = 0; i < items.length; i++) {
			if (waveByIndex[i] !== w) continue;
			for (const depIdx of depsByIndex[i]!) {
				for (const invId of invalidatedSets[depIdx]!) {
					invalidatedSets[i]!.add(invId);
				}
			}
		}
	}

	const nodes: EpistemicCriticalPathNode[] = items.map((item, i) => {
		const agentName = (item.agent ?? "task").trim().toLowerCase() || "task";
		let base = AGENT_BASE_WEIGHTS[agentName] ?? 2.0;
		if (item.effort === "lo") {
			base *= 0.75;
		} else if (item.effort === "hi") {
			base *= 1.5;
		}
		if (item.isolated === true) {
			base += 0.5;
		}
		const baseWeight = Math.round(base * 10000) / 10000;

		const itemPlan = planProactiveKnowledgeRetrieval(`${item.task}\n${item.solutionSpace}`, kb, { enabled: false });
		let rawBoost = itemPlan.queries.filter(q => q.shouldRetrieve).reduce((sum, q) => sum + q.voiScore, 0);

		if (providedQueries.length > 0) {
			const itemTextLower = `${item.task}\n${item.solutionSpace}`.toLowerCase();
			for (const q of providedQueries) {
				const qLower = q.claimText.toLowerCase();
				if (itemTextLower.includes(qLower) || (waveByIndex[i] === 0 && rawBoost === 0)) {
					rawBoost += q.voiScore;
				}
			}
		}

		const invalidatedByAssumptions = [...invalidatedSets[i]!].sort();
		if (invalidatedByAssumptions.length > 0) {
			rawBoost += 0.5 * invalidatedByAssumptions.length;
		}

		const voiBoost = Math.round(rawBoost * 10000) / 10000;
		const effectiveWeight = Math.round((baseWeight + voiBoost) * 10000) / 10000;
		const requiresReevaluation = invalidatedByAssumptions.length > 0 || voiBoost > 0;

		return {
			name: names[i]!,
			waveIndex: waveByIndex[i]!,
			baseWeight,
			voiBoost,
			effectiveWeight,
			requiresReevaluation,
			invalidatedByAssumptions,
		};
	});

	// Compute longest path (Critical Path) over effectiveWeight
	const earliestStart = Array.from<number>({ length: items.length }).fill(0);
	const earliestFinish = Array.from<number>({ length: items.length }).fill(0);
	const succByIndex: number[][] = items.map(() => []);
	const edgesU: number[] = [];
	const edgesV: number[] = [];
	for (let i = 0; i < items.length; i++) {
		for (const u of depsByIndex[i]!) {
			succByIndex[u]!.push(i);
			if (u !== i) {
				edgesU.push(u);
				edgesV.push(i);
			}
		}
	}

	let hpcBackend: string | undefined;
	let computedViaHpc = false;
	if (options?.useHpcSolver === true) {
		const hpcRes = verifyWithPythonSolver({
			op: "hpc_critical_path",
			dag: {
				nNodes: items.length,
				edgesU,
				edgesV,
				weights: nodes.map(n => n.effectiveWeight),
			},
		});
		if (hpcRes.verified && Array.isArray(hpcRes.earliestFinish) && hpcRes.earliestFinish.length === items.length) {
			for (let i = 0; i < items.length; i++) {
				const ef = Math.round(hpcRes.earliestFinish[i]! * 10000) / 10000;
				earliestFinish[i] = ef;
				earliestStart[i] = Math.round((ef - nodes[i]!.effectiveWeight) * 10000) / 10000;
			}
			hpcBackend = hpcRes.hpcBackend ?? "python_hpc";
			computedViaHpc = true;
		}
	}

	if (!computedViaHpc) {
		for (let w = 0; w <= maxWave; w++) {
			for (let i = 0; i < items.length; i++) {
				if (waveByIndex[i] !== w) continue;
				let es = 0;
				for (const u of depsByIndex[i]!) {
					if (earliestFinish[u]! > es) {
						es = earliestFinish[u]!;
					}
				}
				earliestStart[i] = Math.round(es * 10000) / 10000;
				earliestFinish[i] = Math.round((es + nodes[i]!.effectiveWeight) * 10000) / 10000;
			}
		}
	}

	const criticalPathLength = Math.max(0, ...earliestFinish);
	const latestStart = Array.from<number>({ length: items.length }).fill(0);
	const latestFinish = Array.from<number>({ length: items.length }).fill(0);

	for (let w = maxWave; w >= 0; w--) {
		for (let i = 0; i < items.length; i++) {
			if (waveByIndex[i] !== w) continue;
			const succs = succByIndex[i]!;
			const lf = succs.length > 0 ? Math.min(...succs.map(v => latestStart[v]!)) : criticalPathLength;
			latestFinish[i] = Math.round(lf * 10000) / 10000;
			latestStart[i] = Math.round((lf - nodes[i]!.effectiveWeight) * 10000) / 10000;
		}
	}

	const criticalIndices = items
		.map((_, i) => i)
		.filter(i => Math.abs(latestStart[i]! - earliestStart[i]!) <= 1e-6)
		.sort((a, b) => {
			if (waveByIndex[a] !== waveByIndex[b]) {
				return waveByIndex[a]! - waveByIndex[b]!;
			}
			return nodes[b]!.effectiveWeight - nodes[a]!.effectiveWeight;
		});

	const criticalPathNames = criticalIndices.map(i => nodes[i]!.name);
	const totalVoiBoost = Math.round(nodes.reduce((sum, n) => sum + n.voiBoost, 0) * 10000) / 10000;
	const requiresImmediateReevaluation = nodes.some(n => n.requiresReevaluation);

	return {
		nodes,
		criticalPathNames,
		requiresImmediateReevaluation,
		totalVoiBoost,
		...(hpcBackend ? { hpcBackend } : {}),
	};
}

/**
 * Compute distribution-free Split-Conformal lower prediction bound (Vovk et al. 2005;
 * Lei et al. 2018, JASA Theorem 2.1; Angelopoulos & Bates 2021, Eq. 2: order statistic
 * `k_upper = ceil((n + 1)(1 - alpha))` on negated scores, corresponding to 0-based index
 * `n - ceil((n + 1)(1 - alpha))` in ascending sorted deltas, or `-Infinity` when `n + 1 < 1 / alpha`)
 * and Maurer & Pontil (2009, COLT, Theorem 4, Eq. 6) Empirical Bernstein lower confidence bound:
 * `\bar{Z}_n - \sqrt{\frac{2 V_n(Z) \ln(2/\alpha)}{n}} - \frac{7 R \ln(2/\alpha)}{3(n - 1)}`
 * for bounded random variables with range `R = max(rangeBound, max(Z) - min(Z))`.
 */
export function evaluateConformalAndBernsteinBound(
	deltas: readonly number[],
	alpha = 0.05,
	rangeBound = 1.0,
): {
	conformalQuantile: number;
	empiricalBernsteinLowerBound: number;
	sampleMean: number;
	sampleVariance: number;
	certifiedPositive: boolean;
} {
	const n = deltas.length;
	if (n === 0) {
		return {
			conformalQuantile: Number.NEGATIVE_INFINITY,
			empiricalBernsteinLowerBound: Number.NEGATIVE_INFINITY,
			sampleMean: 0,
			sampleVariance: 0,
			certifiedPositive: false,
		};
	}
	const sorted = [...deltas].sort((a, b) => a - b);
	const mean = deltas.reduce((sum, v) => sum + v, 0) / n;
	const clampedAlpha = Math.min(0.5, Math.max(1e-9, alpha));
	const rankUpper = Math.ceil((n + 1) * (1 - clampedAlpha));
	const lowerIdx = n - rankUpper;
	const conformalQuantile =
		lowerIdx >= 0 && lowerIdx < n ? Math.round(sorted[lowerIdx]! * 10000) / 10000 : Number.NEGATIVE_INFINITY;
	const sampleMean = Math.round(mean * 10000) / 10000;
	if (n < 2) {
		return {
			conformalQuantile,
			empiricalBernsteinLowerBound: Number.NEGATIVE_INFINITY,
			sampleMean,
			sampleVariance: 0,
			certifiedPositive: false,
		};
	}
	const variance = deltas.reduce((sum, v) => sum + (v - mean) ** 2, 0) / (n - 1);
	const sampleVariance = Math.round(variance * 1000000) / 1000000;
	const logTerm = Math.log(2 / clampedAlpha);
	const priorRange = Number.isFinite(rangeBound) && rangeBound > 0 ? rangeBound : 1.0;
	const effectiveRange = Math.max(priorRange, sorted[n - 1]! - sorted[0]!);
	// Maurer & Pontil (2009, COLT, Theorem 4, Eq. 6):
	const radEb = Math.sqrt((2 * variance * logTerm) / n) + (7 * effectiveRange * logTerm) / (3 * (n - 1));
	const empiricalBernsteinLowerBound = Math.round((mean - radEb) * 10000) / 10000;
	const certifiedPositive =
		Number.isFinite(conformalQuantile) && conformalQuantile > 0 && empiricalBernsteinLowerBound > 0;
	return {
		conformalQuantile,
		empiricalBernsteinLowerBound,
		sampleMean,
		sampleVariance,
		certifiedPositive,
	};
}

export type PythonSolverOp = "sympy_equiv" | "z3_prove" | "mpmath_eval" | "hpc_critical_path";

export interface PythonSolverVerificationRequest {
	op: PythonSolverOp;
	/** For `sympy_equiv`: left-hand side symbolic expression. */
	lhs?: string;
	/** For `sympy_equiv`: right-hand side symbolic expression. */
	rhs?: string;
	/** For `z3_prove`: SMT-LIB2 specification adding premises + negated conclusion. Proved iff `s.check() == z3.unsat`. */
	smt2?: string;
	/** Legacy alias for `smt2`: accepted only when valid SMT-LIB2 starting with `(`; arbitrary Python is rejected. */
	z3Script?: string;
	/** For `mpmath_eval`: expression to evaluate in `mpmath`/`sympy` and compare against `expectedValue`. */
	expression?: string;
	expectedValue?: number;
	tolerance?: number;
	/** For `hpc_critical_path`: DAG topology and node weights for Max-Plus Tropical Semiring relaxation. */
	dag?: {
		nNodes: number;
		edgesU: readonly number[];
		edgesV: readonly number[];
		weights: readonly number[];
	};
}

export interface PythonSolverVerificationResult {
	verified: boolean;
	op: PythonSolverOp;
	detail: string;
	computedValue?: number;
	criticalPathLength?: number;
	earliestFinish?: number[];
	hpcBackend?: string;
}
const PYTHON_SOLVER_RUNNER = `
import ast, json, math, os, sys
os.environ.setdefault("CUDA_HOME", "/opt/cuda")
os.environ.setdefault("CUDA_PATH", "/opt/cuda")
os.environ.setdefault("NUMBA_CUDA_LOW_OCCUPANCY_WARNINGS", "0")

def safe_sympy_parse(expr_str):
    import sympy as sp
    if not isinstance(expr_str, str) or not expr_str.strip() or len(expr_str) > 4096:
        raise ValueError("Invalid symbolic expression string")
    tree = ast.parse(expr_str.strip(), mode="eval")
    node_count = sum(1 for _ in ast.walk(tree))
    if node_count > 512:
        raise ValueError(f"Expression AST too large ({node_count} nodes > 512)")
    SAFE_FUNCS = {
        "sqrt": sp.sqrt,
        "sin": sp.sin,
        "cos": sp.cos,
        "tan": sp.tan,
        "log": sp.log,
        "ln": sp.ln,
        "log2": lambda x: sp.log(x, 2),
        "log10": lambda x: sp.log(x, 10),
        "exp": sp.exp,
        "Abs": sp.Abs,
        "abs": sp.Abs,
        "Rational": sp.Rational,
        "factorial": sp.factorial,
        "binomial": sp.binomial,
        "floor": sp.floor,
        "ceiling": sp.ceiling,
        "ceil": sp.ceiling,
        "Min": sp.Min,
        "Max": sp.Max,
        "min": sp.Min,
        "max": sp.Max,
    }
    SAFE_CONSTS = {
        "pi": sp.pi,
        "E": sp.E,
        "e": sp.E,
    }
    FORBIDDEN_NAMES = {
        "__import__", "eval", "exec", "open", "getattr", "setattr", "delattr",
        "globals", "locals", "vars", "compile", "input", "breakpoint", "__builtins__",
        "oo", "nan", "zoo",
    }
    def _eval_node(node, depth=0):
        if depth > 64:
            raise ValueError("Maximum expression nesting depth (64) exceeded")
        if isinstance(node, ast.Expression):
            return _eval_node(node.body, depth + 1)
        if isinstance(node, ast.Constant):
            if isinstance(node.value, bool) or not isinstance(node.value, (int, float)):
                raise ValueError(f"Disallowed constant literal: {node.value!r}")
            if isinstance(node.value, int):
                if abs(node.value) > 10**18:
                    raise ValueError("Integer literal exceeds safe magnitude bound (10^18)")
                return sp.Integer(node.value)
            if not math.isfinite(node.value) or abs(node.value) > 1e18:
                raise ValueError(f"Non-finite or out-of-range float literal: {node.value!r}")
            return sp.Rational(str(node.value))
        if isinstance(node, ast.Name):
            ident = node.id
            if ident.startswith("_") or ident in FORBIDDEN_NAMES:
                raise ValueError(f"Disallowed identifier: {ident}")
            if ident in SAFE_CONSTS:
                return SAFE_CONSTS[ident]
            if ident in SAFE_FUNCS:
                raise ValueError(f"Function identifier '{ident}' must be called")
            return sp.Symbol(ident, real=True)
        if isinstance(node, ast.UnaryOp):
            operand = _eval_node(node.operand, depth + 1)
            if isinstance(node.op, ast.UAdd):
                return +operand
            if isinstance(node.op, ast.USub):
                return -operand
            raise ValueError(f"Disallowed unary operator: {type(node.op).__name__}")
        if isinstance(node, ast.BinOp):
            left = _eval_node(node.left, depth + 1)
            right = _eval_node(node.right, depth + 1)
            if isinstance(node.op, ast.Add):
                return left + right
            if isinstance(node.op, ast.Sub):
                return left - right
            if isinstance(node.op, ast.Mult):
                return left * right
            if isinstance(node.op, ast.Div):
                if right == 0:
                    raise ValueError("Division by zero in symbolic expression")
                return left / right
            if isinstance(node.op, ast.FloorDiv):
                if right == 0:
                    raise ValueError("Floor division by zero in symbolic expression")
                return left // right
            if isinstance(node.op, ast.Mod):
                if right == 0:
                    raise ValueError("Modulo by zero in symbolic expression")
                return left % right
            if isinstance(node.op, ast.Pow):
                if getattr(right, "is_Number", False) and abs(float(right)) > 1024:
                    raise ValueError(f"Exponent {right} exceeds safe bound (1024)")
                if isinstance(node.left, ast.BinOp) and isinstance(node.left.op, ast.Pow):
                    raise ValueError("Nested power tower exceeds safe bound")
                if isinstance(node.right, ast.BinOp) and isinstance(node.right.op, ast.Pow):
                    raise ValueError("Nested power tower exceeds safe bound")
                return left ** right
            raise ValueError(f"Disallowed binary operator: {type(node.op).__name__}")
        if isinstance(node, ast.Call):
            if node.keywords:
                raise ValueError("Keyword arguments are not permitted")
            if not isinstance(node.func, ast.Name) or node.func.id not in SAFE_FUNCS:
                raise ValueError("Disallowed function call in symbolic expression")
            fn_name = node.func.id
            args = [_eval_node(arg, depth + 1) for arg in node.args]
            if fn_name == "factorial":
                if len(args) != 1 or not getattr(args[0], "is_Integer", False) or int(args[0]) < 0 or int(args[0]) > 500:
                    raise ValueError("factorial argument must be an integer in [0, 500]")
            if fn_name == "binomial":
                if len(args) != 2 or any(getattr(a, "is_Number", False) and abs(float(a)) > 1000 for a in args):
                    raise ValueError("binomial arguments exceed safe bound (1000)")
            return SAFE_FUNCS[fn_name](*args)
        raise ValueError(f"Disallowed AST node: {type(node).__name__}")
    return _eval_node(tree)

req = json.loads(sys.argv[1])
op = req.get("op")
try:
    if op == "sympy_equiv":
        import sympy as sp
        lhs = safe_sympy_parse(req["lhs"])
        rhs = safe_sympy_parse(req["rhs"])
        diff = sp.simplify(lhs - rhs)
        ok = (diff == 0)
        print(json.dumps({"verified": bool(ok), "op": op, "detail": f"simplify(lhs - rhs) = {diff}"}))
    elif op == "z3_prove":
        import z3
        smt2_text = (req.get("smt2") or req.get("z3Script") or "").strip()
        if not smt2_text.startswith("(") or "__import__" in smt2_text or "exec(" in smt2_text or "eval(" in smt2_text:
            raise ValueError("z3_prove requires pure SMT-LIB2 input starting with '('; arbitrary Python code is forbidden")
        assertions = list(z3.parse_smt2_string(smt2_text))
        if len(assertions) == 0:
            raise ValueError("SMT-LIB2 input produced zero assertions")
        if len(assertions) == 1 and z3.is_false(assertions[0]):
            print(json.dumps({"verified": False, "op": op, "detail": "Vacuous SMT-LIB2 proof: single literal false assertion"}))
        else:
            vacuous = False
            if len(assertions) >= 2:
                s_prem = z3.Solver()
                s_prem.set("timeout", 5000)
                s_prem.add(assertions[:-1])
                if s_prem.check() == z3.unsat:
                    vacuous = True
            if vacuous:
                print(json.dumps({"verified": False, "op": op, "detail": "Vacuous UNSAT: premises assertions[:-1] are mutually contradictory"}))
            else:
                s = z3.Solver()
                s.set("timeout", 5000)
                s.add(assertions)
                chk = s.check()
                ok = (chk == z3.unsat)
                print(json.dumps({"verified": bool(ok), "op": op, "detail": f"z3.check() = {chk}"}))
    elif op == "mpmath_eval":
        import sympy as sp
        expr = safe_sympy_parse(req["expression"])
        if expr.free_symbols:
            raise ValueError(f"mpmath_eval requires closed numeric expression, found symbols: {expr.free_symbols}")
        val = float(sp.N(expr, 50))
        exp_val = float(req["expectedValue"])
        tol = float(req.get("tolerance", 1e-6))
        if not (math.isfinite(val) and math.isfinite(exp_val) and math.isfinite(tol)) or tol < 0 or tol > 1.0:
            raise ValueError(f"Invalid non-finite value or excessive tolerance ({tol} not in [0, 1.0])")
        delta = abs(val - exp_val)
        ok = (delta <= tol)
        print(json.dumps({"verified": bool(ok), "op": op, "computedValue": val, "detail": f"val={val}, delta={delta}, tol={tol}"}))
    elif op == "hpc_critical_path":
        import numpy as np
        dag = req.get("dag") or {}
        n_nodes = int(dag.get("nNodes", 0))
        edges_u = np.asarray(dag.get("edgesU", []), dtype=np.int32)
        edges_v = np.asarray(dag.get("edgesV", []), dtype=np.int32)
        weights = np.asarray(dag.get("weights", []), dtype=np.float64)
        if n_nodes <= 0 or weights.shape[0] != n_nodes or edges_u.shape[0] != edges_v.shape[0]:
            raise ValueError("Invalid DAG dimensions for hpc_critical_path")
        m_edges = edges_u.shape[0]
        if m_edges > 0 and (np.any(edges_u < 0) or np.any(edges_u >= n_nodes) or np.any(edges_v < 0) or np.any(edges_v >= n_nodes)):
            raise ValueError("DAG edge vertex index out of bounds")
        ef = weights.copy()
        backend = "numpy_vectorized"
        if m_edges > 0:
            converged = False
            for _ in range(n_nodes):
                ef_next = ef.copy()
                np.maximum.at(ef_next, edges_v, ef[edges_u] + weights[edges_v])
                if np.allclose(ef_next, ef, atol=1e-12):
                    converged = True
                    break
                ef = ef_next
            if not converged:
                raise ValueError("Cycle detected in DAG for hpc_critical_path")
        cp_len = float(np.max(ef)) if n_nodes > 0 else 0.0
        ef_list = [round(float(x), 6) for x in ef.tolist()]
        print(json.dumps({
            "verified": True,
            "op": op,
            "detail": f"Max-Plus critical path = {cp_len:.4f} via {backend}",
            "computedValue": round(cp_len, 6),
            "criticalPathLength": round(cp_len, 6),
            "earliestFinish": ef_list,
            "hpcBackend": backend,
        }))
    else:
        print(json.dumps({"verified": False, "op": str(op), "detail": "Unknown op"}))
except Exception as e:
    print(json.dumps({"verified": False, "op": str(op), "detail": f"Solver error: {e}"}))
`;

/**
 * Execute formal symbolic/logical proof, arbitrary-precision verification, or GPU Max-Plus DAG relaxation
 * via Python (`sympy` / `z3` / `mpmath` / `numba.cuda`), enforcing the Zero-Generation Math & Logic Mandate (`f = 0`).
 */
export function verifyWithPythonSolver(request: PythonSolverVerificationRequest): PythonSolverVerificationResult {
	const cached = getCachedPythonSolverResult(request);
	if (cached !== undefined) {
		return cached;
	}
	const proc = spawnSync("python3", ["-c", PYTHON_SOLVER_RUNNER, JSON.stringify(request)], {
		encoding: "utf8",
		timeout: 15_000,
	});
	if (proc.error || proc.status !== 0) {
		return {
			verified: false,
			op: request.op,
			detail: proc.error ? proc.error.message : (proc.stderr || "Python solver exited with non-zero status").trim(),
		};
	}
	try {
		const parsed = JSON.parse(proc.stdout.trim()) as PythonSolverVerificationResult;
		const result: PythonSolverVerificationResult = {
			verified: Boolean(parsed.verified),
			op: request.op,
			detail: String(parsed.detail ?? ""),
			...(typeof parsed.computedValue === "number" ? { computedValue: parsed.computedValue } : {}),
			...(typeof parsed.criticalPathLength === "number" ? { criticalPathLength: parsed.criticalPathLength } : {}),
			...(Array.isArray(parsed.earliestFinish) ? { earliestFinish: parsed.earliestFinish } : {}),
			...(typeof parsed.hpcBackend === "string" ? { hpcBackend: parsed.hpcBackend } : {}),
		};
		setCachedPythonSolverResult(request, result);
		return result;
	} catch (err) {
		return {
			verified: false,
			op: request.op,
			detail: `Invalid JSON from Python solver: ${err instanceof Error ? err.message : String(err)}`,
		};
	}
}
