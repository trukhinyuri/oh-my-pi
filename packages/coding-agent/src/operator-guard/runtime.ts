/**
 * Core runtime for Operator Guard (Variant 1, nodes 1–8).
 *
 * Lives inside `AgentSession` and intercepts both loop tool calls
 * (`AgentSession.#beforeToolCall` / `#afterToolCall`) and bridged/eval tool calls
 * (`ExtensionRunner.setToolCallPreflight`), plus turn-end settle verification.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import type { ExtensionMode, ExtensionUIContext } from "../extensibility/extensions/types";
import type { GoalModeState, GoalRuntime } from "../goals";
import type { PlanModeState } from "../plan-mode/state";
import { cfgPlanStrictReadOnly } from "../plan-mode/settings";
import type { ClientBridge } from "../session/client-bridge";
import type { ToolSession } from "../tools";
import { resolveToolTier } from "../tools/approval";
import { targetsLocalSandbox } from "../tools/plan-mode-guard";
import { isPreviewResolutionToolCall, isProposeToolCall } from "../tools/resolve";
import { type EvidenceCriticResult, type EvidenceCriticRunner, runEvidenceTableCritic } from "./critic";
import {
	extractEvidenceTables,
	type FileQuoteMismatch,
	TurnEpistemicLedger,
	type UngroundedNumericClaim,
	verifyFileQuotes,
} from "./epistemic";
import { classifyIrreversibleAction, type IrreversibleActionClassification } from "./irreversible";
import {
	cfgOperatorGuardAcpPolicy,
	cfgOperatorGuardBindAcceptanceToGoal,
	cfgOperatorGuardEpistemicCheck,
	cfgOperatorGuardGoalsPaths,
	cfgOperatorGuardHeadlessPolicy,
	cfgOperatorGuardIntakeTimeoutSeconds,
	cfgOperatorGuardMaxStepFailures,
	cfgOperatorGuardMode,
	cfgOperatorGuardReconBudgetSeconds,
	cfgOperatorGuardResearchSaturation,
	cfgOperatorGuardRpcPolicy,
	cfgOperatorGuardSaturationThreshold,
	cfgOperatorGuardScope,
	cfgOperatorGuardSubagentPolicy,
	type OperatorGuardMode,
	type OperatorGuardSurfacePolicy,
} from "./settings";
import { ResearchSaturationTracker, type StepDiagnosisInput, StepFailureTracker } from "./stopping";

export type OperatorGuardSurface = "interactive" | "subagent" | "scheduled" | "acp" | "rpc";
export type OperatorTriageTier = "T0" | "T1" | "T2";

export interface IntakeGoalAlignment {
	readonly goalRef: string;
	readonly status: "aligned" | "conflict" | "missing_criteria";
	readonly draftCriteria?: string;
}

export interface IntakeOption {
	readonly label: string;
	readonly description: string;
	readonly kind: "as_requested" | "better_alternative" | "abort";
}

export interface IntakePremiseCheck {
	readonly status: "sound" | "challenged";
	readonly contradiction?: string;
	readonly evidenceLocator?: string;
	readonly outcomeA?: string;
	readonly outcomeB?: string;
}

export interface IntakeSubmission {
	readonly understanding: string;
	readonly assumptions: readonly string[];
	readonly risks: readonly string[];
	readonly acceptanceChecks: readonly string[];
	readonly goalAlignment: IntakeGoalAlignment;
	readonly options: readonly IntakeOption[];
	readonly recommended: number;
	readonly triageTier?: OperatorTriageTier;
	readonly premiseCheck?: IntakePremiseCheck;
}

export interface IntakeRecord extends IntakeSubmission {
	readonly cleared: boolean;
	readonly surface: OperatorGuardSurface;
	readonly policy: OperatorGuardSurfacePolicy;
	readonly selectedOption?: string;
	readonly selectedKind?: IntakeOption["kind"];
	readonly customInput?: string;
	readonly timedOut: boolean;
	readonly goalVerifiedOnDisk?: boolean;
	readonly timestamp: number;
}

export interface OperatorGuardSettleOutcome {
	readonly action: "pass" | "continue" | "tag";
	readonly reminder?: string;
	readonly tagSuffix?: string;
	readonly ungroundedNumbers?: readonly UngroundedNumericClaim[];
	readonly quoteMismatches?: readonly FileQuoteMismatch[];
	readonly criticResult?: EvidenceCriticResult;
	readonly uncoveredAnchors?: readonly string[];
}

export interface OperatorGuardHost {
	readonly settings: Settings;
	getCwd(): string;
	getAgentKind(): "main" | "sub";
	getRunnerMode(): ExtensionMode | "interactive";
	hasUI(): boolean;
	getUIContext(): ExtensionUIContext | undefined;
	getClientBridge(): ClientBridge | undefined;
	getPlanModeState(): PlanModeState | undefined;
	getGoalModeState(): GoalModeState | undefined;
	getGoalRuntime(): GoalRuntime | undefined;
	getToolSession(): ToolSession;
	criticRunner?: EvidenceCriticRunner;
	now?: () => number;
}

const ALWAYS_ALLOWED_META_TOOLS: Record<string, true> = {
	operator_guard: true,
	ask: true,
	todo: true,
	think: true,
	yield: true,
};

const SHORT_CONTINUATION_RE =
	/^(?:да|ок|окей|продолжай|продолжи|делай|выполняй|вперёд|вперед|согласен|подтверждаю|yes|ok|okay|continue|proceed|go\s+ahead|do\s+it)[.!?\s]*$/iu;

export const DISCUSS_TRIGGER_RE =
	/^(?:\/discuss(?![\p{L}\p{N}_-])|давай\s+интерактивно\s+обсудим|интерактивно\s+обсудим|обсуди\s+со\s+мной|давай\s+обсудим)(?![\p{L}\p{N}_])/iu;

const PURE_STATUS_PREFIX_RE =
	/^(?:что\s+сейчас|какой\s+статус|покажи\s+статус|проверь\s+статус|сколько\s+времени|где\s+лежит|status(?![\p{L}\p{N}_])|what\s+is(?![\p{L}\p{N}_]))/iu;

const MUTATION_VERB_RE =
	/(?<![\p{L}\p{N}_])(?:исправ|сделай|создай|удали|обнови|настрой|перепиши|добавь|реализуй|собери|почини|измени|переименуй|перенеси)|(?<![\p{L}\p{N}_])(?:fix|refactor|create|delete|update|implement|build|write|edit|remove|change)(?![\p{L}\p{N}_])/iu;

const T2_ARCHITECTURAL_RE =
	/(?<![\p{L}\p{N}_])(?:архитектур|спроектируй|монорепозитор|миграци|рефакторинг\s+ядра|стратеги|варианты\s+решения|выбери\s+подход)|(?<![\p{L}\p{N}_])(?:design|architecture|trade-?offs?)(?![\p{L}\p{N}_])/iu;

const BASH_FORBIDDEN_META_RE = /[><|;&`\r\n]|\$\(|\$\{|\btee\b/u;

const BASH_SAFE_DIAGNOSTIC_PATTERNS: readonly RegExp[] = [
	/^git(?:\s+--no-pager)?\s+(?:status|diff|log|show|rev-parse|ls-files|describe)(?:\s+(?!--output\b|--ext-diff\b)\S+)*$/u,
	/^git(?:\s+--no-pager)?\s+branch(?:\s+(?:--show-current|--list|-a|--all|-r|--remotes|-v|-vv))*$/u,
	/^agent-time(?:\s+(?:now|when|workdays|lint)\b.*)?$/u,
	/^qalc(?:\s+(?!--file\b|-f\b).+)?$/u,
	/^(?:~\/\.local\/bin\/)?nsv\s+(?:arith|ratio|units|sat)\b.*$/u,
	/^omp-peers\s+(?:live|inbox|status|list)\b.*$/u,
	/^(?:~\/\.omp\/agent\/bin\/)?omp-lease\s+status(?:\s+\S+)*$/u,
	/^hyprctl\s+(?:monitors|clients|activewindow|activeworkspace|workspaces|version|devices|layers|binds|cursorpos)\b.*$/u,
	/^pwd$/u,
	/^uname(?:\s+-[a-zA-Z]+)*$/u,
	/^which\s+[-\w./]+$/u,
	/^command\s+-v\s+[-\w./]+$/u,
];

const EVAL_MUTATION_PATTERNS: readonly RegExp[] = [
	/\bwrite\s*\(/u,
	/\.write\s*\(/u,
	/\b(?:writeFile|writeFileSync|appendFile|appendFileSync|unlink|unlinkSync|rmSync|rmdir|rmdirSync|mkdir|mkdirSync|rename|renameSync|copyFile|copyFileSync|chmod|chmodSync|chown|chownSync|truncate|truncateSync|symlink|symlinkSync)\b/u,
	/\bBun\.(?:write|\$)\b/u,
	/\bopen\s*\([^)]*(?:['"][wax+][bt+]*['"]|mode\s*=\s*['"][wax+])/u,
	/\.(?:write_text|write_bytes)\s*\(/u,
	/\bos\.(?:remove|unlink|rmdir|mkdir|makedirs|rename|replace|chmod|chown|system|popen)\b/u,
	/\bshutil\./u,
	/\bsubprocess\.(?:Popen|run|call|check_call|check_output)\b/u,
	/\bchild_process\b/u,
	/\b(?:spawn|spawnSync|exec|execSync|execFile|execFileSync)\s*\(/u,
	/(?:^|\n)\s*!/u,
	/(?:^|\n)\s*%(?:pip|bun)\b/u,
	/\bcomputer\.(?:click|doubleClick|move|drag|dragStart|dragMove|dragEnd|dragHandle|scroll|type|paste|press|holdKeys|holdMouse|apps\.open|control\.acquire|clipboard\.write|clipboard\.restore)\b/u,
	/\.(?:click|doubleClick|type|paste|press|drag|setValue|perform|fill)\s*\(/u,
	/\btool\.(?:edit|write|bash|python|task)\b/u,
	/omp-lease/u,
];

export function classifyOperatorTriage(text: string, discussActive: boolean): OperatorTriageTier {
	const trimmed = text.trim();
	if (discussActive || DISCUSS_TRIGGER_RE.test(trimmed)) {
		return "T2";
	}
	if (SHORT_CONTINUATION_RE.test(trimmed)) {
		return "T0";
	}
	if (
		trimmed.length > 0 &&
		trimmed.length <= 140 &&
		(trimmed.endsWith("?") || PURE_STATUS_PREFIX_RE.test(trimmed)) &&
		!MUTATION_VERB_RE.test(trimmed) &&
		!T2_ARCHITECTURAL_RE.test(trimmed)
	) {
		return "T0";
	}
	if (trimmed.length >= 280 || T2_ARCHITECTURAL_RE.test(trimmed)) {
		return "T2";
	}
	return "T1";
}

/**
 * Pure pre-intake reconnaissance filter for `bash` and `eval` (Step 4 only;
 * Plan Mode strict read-only lock in Step 1 keeps blocking all `bash`/`eval`).
 */
export function isSafePreIntakeReconCall(toolName: string, args: unknown): boolean {
	if (!isRecord(args)) return false;
	if (toolName === "bash") {
		const command = typeof args.command === "string" ? args.command.trim() : "";
		if (!command || BASH_FORBIDDEN_META_RE.test(command)) return false;
		return BASH_SAFE_DIAGNOSTIC_PATTERNS.some(pattern => pattern.test(command));
	}
	if (toolName === "eval") {
		const code = typeof args.code === "string" ? args.code : "";
		if (!code.trim()) return false;
		return !EVAL_MUTATION_PATTERNS.some(pattern => pattern.test(code));
	}
	return false;
}
/** A reply that says part of its research did not run. */
const INCOMPLETE_RESEARCH_DISCLOSURE_RE = /NOT[_ ]CHECKED|не\s+проверен|\b402\b|недоступ|unavailable|unverified/iu;
const WEB_URL_RE = /^https?:\/\//iu;

function extractEditTargetPaths(inputText: string): { paths: string[]; hasDeleteOrMove: boolean } {
	const paths: string[] = [];
	let hasDeleteOrMove = false;
	for (const rawLine of inputText.split(/\r?\n/u)) {
		const trimmed = rawLine.trim();
		const header = /^\[([^\]#]+)(?:#[0-9A-Fa-f]+)?\]$/u.exec(trimmed);
		if (header?.[1]) {
			paths.push(header[1].trim());
			continue;
		}
		if (/^(?:REM\b|MV\s+)/u.test(trimmed)) {
			hasDeleteOrMove = true;
		}
	}
	return { paths, hasDeleteOrMove };
}

function expandHomePath(p: string): string {
	if (p === "~") return os.homedir();
	if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
	return p;
}

export class OperatorGuardRuntime {
	readonly #host: OperatorGuardHost;
	readonly epistemicLedger = new TurnEpistemicLedger();
	readonly stepFailures = new StepFailureTracker();
	readonly researchSaturation = new ResearchSaturationTracker();
	/**
	 * Read tools whose failure left research unanswered, by tool name, with the error summary.
	 * An entry lasts until another route grounds the work or a settled reply discloses the gap,
	 * so an operator steer in between does not drop it.
	 */
	readonly unresolvedReadToolFailures = new Map<string, string>();

	#intakePending = false;
	#currentTaskClearedIntake = false;
	#triageTier: OperatorTriageTier = "T1";
	#discussTopic: string | undefined;
	#discussActive = false;
	#guardOverriddenByDiscuss = false;
	#reconStartedAtMs: number | undefined;
	#lastIntakeRecord: IntakeRecord | undefined;
	#auditLoggedForTurn = false;
	readonly #auditLog: IntakeRecord[] = [];
	readonly #approvedActions = new Set<string>();
	#settleContinuationCount = 0;
	readonly #verifiedTableHashes = new Set<string>();

	constructor(host: OperatorGuardHost) {
		this.#host = host;
	}

	#now(): number {
		return this.#host.now ? this.#host.now() : Date.now();
	}

	get mode(): OperatorGuardMode {
		const configured = cfgOperatorGuardMode.get(this.#host.settings);
		return configured === "off" && this.#discussActive ? "card" : configured;
	}

	get intakePending(): boolean {
		return this.#intakePending;
	}

	get triageTier(): OperatorTriageTier {
		return this.#triageTier;
	}

	get discussActive(): boolean {
		return this.#discussActive;
	}

	get discussTopic(): string | undefined {
		return this.#discussTopic;
	}

	get reconRemainingSeconds(): number | null {
		if (!this.#intakePending || this.#reconStartedAtMs === undefined) return null;
		const budgetSec = cfgOperatorGuardReconBudgetSeconds.get(this.#host.settings);
		if (!Number.isFinite(budgetSec) || budgetSec <= 0) return null;
		const elapsedMs = Math.max(0, this.#now() - this.#reconStartedAtMs);
		const remainingMs = Math.max(0, budgetSec * 1000 - elapsedMs);
		return Math.ceil(remainingMs / 1000);
	}

	get lastIntakeRecord(): IntakeRecord | undefined {
		return this.#lastIntakeRecord;
	}

	get auditLog(): readonly IntakeRecord[] {
		return this.#auditLog;
	}

	setDiscussMode(active: boolean, topic?: string): { active: boolean; topic?: string } {
		this.#discussActive = active;
		const trimmedTopic = topic?.trim();
		if (active) {
			if (trimmedTopic) {
				this.#discussTopic = trimmedTopic;
			}
			this.#triageTier = "T2";
			if (cfgOperatorGuardMode.get(this.#host.settings) === "off") {
				cfgOperatorGuardMode.override(this.#host.settings, "card");
				this.#guardOverriddenByDiscuss = true;
			}
		} else {
			this.#discussTopic = undefined;
			this.#reconStartedAtMs = undefined;
			if (this.#guardOverriddenByDiscuss) {
				cfgOperatorGuardMode.override(this.#host.settings, "off");
				this.#guardOverriddenByDiscuss = false;
				this.#intakePending = false;
			}
		}
		return { active: this.#discussActive, topic: this.#discussTopic };
	}

	getStatus(contextHasUI?: boolean) {
		const sat = this.researchSaturation.state;
		return {
			mode: this.mode,
			surface: this.resolveSurface(contextHasUI),
			effectiveIntakePolicy: this.resolveEffectiveIntakePolicy(contextHasUI),
			intakePending: this.#intakePending,
			triageTier: this.#triageTier,
			discussActive: this.#discussActive,
			...(this.#discussTopic ? { discussTopic: this.#discussTopic } : {}),
			reconRemainingSeconds: this.reconRemainingSeconds,
			lockedSteps: this.stepFailures.lockedSteps,
			research: sat
				? {
						queriesUsed: sat.queries.length,
						budgetSearches: sat.budgetSearches,
						uncoveredAnchors: this.researchSaturation.uncoveredAnchors(),
						lastNovelRate: sat.lastNovelRate,
						saturated: sat.saturated,
					}
				: null,
		};
	}

	resetSession(): void {
		this.#intakePending = false;
		this.#currentTaskClearedIntake = false;
		this.#triageTier = "T1";
		this.#discussTopic = undefined;
		this.#discussActive = false;
		if (this.#guardOverriddenByDiscuss) {
			cfgOperatorGuardMode.override(this.#host.settings, "off");
			this.#guardOverriddenByDiscuss = false;
		}
		this.#reconStartedAtMs = undefined;
		this.#lastIntakeRecord = undefined;
		this.#auditLoggedForTurn = false;
		this.#auditLog.length = 0;
		this.#approvedActions.clear();
		this.#settleContinuationCount = 0;
		this.#verifiedTableHashes.clear();
		this.epistemicLedger.reset();
		this.stepFailures.reset();
		this.researchSaturation.reset();
		this.unresolvedReadToolFailures.clear();
	}
	resolveSurface(contextHasUI?: boolean): OperatorGuardSurface {
		if (this.#host.getAgentKind() === "sub") return "subagent";
		if (this.#host.getClientBridge() !== undefined) return "acp";
		const runnerMode = this.#host.getRunnerMode();
		if (runnerMode === "rpc") return "rpc";
		const hasUI = contextHasUI ?? this.#host.hasUI();
		return hasUI ? "interactive" : "scheduled";
	}

	resolveEffectiveIntakePolicy(contextHasUI?: boolean): OperatorGuardSurfacePolicy {
		const mode = this.mode;
		if (mode === "off") return "exempt";
		const surface = this.resolveSurface(contextHasUI);
		const hasUI = contextHasUI ?? this.#host.hasUI();
		switch (surface) {
			case "interactive":
				return mode;
			case "subagent":
				return cfgOperatorGuardSubagentPolicy.get(this.#host.settings);
			case "scheduled":
				return cfgOperatorGuardHeadlessPolicy.get(this.#host.settings);
			case "acp":
				return cfgOperatorGuardAcpPolicy.get(this.#host.settings);
			case "rpc":
				return hasUI
					? cfgOperatorGuardRpcPolicy.get(this.#host.settings)
					: cfgOperatorGuardHeadlessPolicy.get(this.#host.settings);
		}
	}

	/** Called whenever a genuine operator message (prompt, steer, followUp, manual resume) enters the session. */
	onOperatorMessage(text: string): void {
		this.#settleContinuationCount = 0;
		this.#auditLoggedForTurn = false;
		this.#approvedActions.clear();
		// Figures verified earlier in the session stay grounded across follow-ups and steers.
		this.epistemicLedger.resetTurnClaims();
		if (text) this.epistemicLedger.seedText(text);

		const trimmed = text.trim();
		if (DISCUSS_TRIGGER_RE.test(trimmed)) {
			this.#discussActive = true;
			const extractedTopic = trimmed
				.replace(DISCUSS_TRIGGER_RE, "")
				.replace(/^[:\s—–-]+/u, "")
				.trim();
			if (extractedTopic) {
				this.#discussTopic = extractedTopic;
			}
		}

		if (this.mode === "off") {
			this.#intakePending = false;
			this.#reconStartedAtMs = undefined;
			return;
		}

		const tier = classifyOperatorTriage(trimmed, this.#discussActive);
		this.#triageTier = tier;

		if (tier === "T0" && this.mode !== "block" && !this.#discussActive) {
			if (!this.#intakePending) {
				this.#reconStartedAtMs = undefined;
			}
			return;
		}

		const scope = cfgOperatorGuardScope.get(this.#host.settings);
		if (
			!this.#discussActive &&
			scope === "new_task" &&
			this.#currentTaskClearedIntake &&
			!this.#intakePending &&
			SHORT_CONTINUATION_RE.test(trimmed)
		) {
			return;
		}
		this.#currentTaskClearedIntake = false;
		this.#intakePending = true;
		this.#reconStartedAtMs = this.#now();
		this.#lastIntakeRecord = undefined;
	}

	async #isReadOrLocalSandboxCall(
		tool: Pick<AgentTool, "name" | "approval">,
		args: unknown,
		context?: AgentToolContext,
		signal?: AbortSignal,
	): Promise<boolean> {
		if (ALWAYS_ALLOWED_META_TOOLS[tool.name] === true) return true;
		const recordArgs = isRecord(args) ? args : undefined;
		if (isProposeToolCall({ name: tool.name, arguments: recordArgs })) return true;
		if (isPreviewResolutionToolCall({ name: tool.name, arguments: recordArgs })) return true;

		const toolSession = this.#host.getToolSession();
		if (tool.name === "write" && recordArgs && typeof recordArgs.path === "string") {
			if (await targetsLocalSandbox(toolSession, recordArgs.path, signal)) return true;
		}
		if (tool.name === "edit" && recordArgs && typeof recordArgs.input === "string") {
			const { paths, hasDeleteOrMove } = extractEditTargetPaths(recordArgs.input);
			if (!hasDeleteOrMove && paths.length > 0) {
				let allLocal = true;
				for (const target of paths) {
					if (!(await targetsLocalSandbox(toolSession, target, signal))) {
						allLocal = false;
						break;
					}
				}
				if (allLocal) return true;
			}
		}

		const tier = resolveToolTier(tool, args, context);
		return tier === "read";
	}

	/**
	 * Pre-execution gate shared by loop tool calls and bridged (`eval` -> `tool.*` / `xd://`) calls.
	 */
	async beforeToolCall(
		toolCallId: string,
		tool: Pick<AgentTool, "name" | "approval">,
		args: unknown,
		context?: AgentToolContext,
		signal?: AbortSignal,
	): Promise<{ block?: boolean; reason?: string } | undefined> {
		const isReadOnlyOrSandbox = await this.#isReadOrLocalSandboxCall(tool, args, context, signal);
		const isSafePreIntakeRecon = !isReadOnlyOrSandbox && isSafePreIntakeReconCall(tool.name, args);

		// 1. Node 3b: Plan Mode strict read-only lock (closes the bash/eval gap in plan mode).
		const planState = this.#host.getPlanModeState();
		if (planState?.enabled && cfgPlanStrictReadOnly.get(this.#host.settings) && !isReadOnlyOrSandbox) {
			return {
				block: true,
				reason: `Plan mode strict read-only guard: tool "${tool.name}" is a write/exec operation and cannot run during planning. Use read-only tools (\`read\`, \`grep\`, \`glob\`, \`find\`, \`web_search\`, \`lsp\`, \`ast_grep\`), draft the plan in \`${planState.planFilePath}\`, and submit via \`write\` to \`xd://propose\`.`,
			};
		}

		// 2. Node 8b: Research search-budget check on `web_search`.
		if (
			this.mode !== "off" &&
			cfgOperatorGuardResearchSaturation.get(this.#host.settings) &&
			tool.name === "web_search"
		) {
			const budgetBlock = this.researchSaturation.checkBeforeSearch();
			if (budgetBlock) return budgetBlock;
		}

		if (tool.name === "ask") {
			this.#reconStartedAtMs = undefined;
		}

		if (isReadOnlyOrSandbox) {
			return undefined;
		}

		// 2b. Initial recon budget (default 45s) before first operator check-in (`intake` or `ask`).
		// Runs after the read-only exit: plain reads (read/grep/glob/find/lsp/web_search, local sandbox writes)
		// never count against the budget, so long legitimate reading is not blocked. Only the non-read
		// exploration that is otherwise allowed before intake (safe `bash`/`eval` diagnostics) is budgeted;
		// every other write/exec call is stopped by the intake check below with its own message.
		if (isSafePreIntakeRecon && this.mode !== "off" && this.#intakePending && this.#reconStartedAtMs !== undefined) {
			const policy = this.resolveEffectiveIntakePolicy(context?.hasUI);
			const reconBudgetSec = cfgOperatorGuardReconBudgetSeconds.get(this.#host.settings);
			if (
				(policy === "card" || policy === "block" || policy === "permission") &&
				Number.isFinite(reconBudgetSec) &&
				reconBudgetSec > 0 &&
				this.#now() - this.#reconStartedAtMs > reconBudgetSec * 1000
			) {
				return {
					block: true,
					reason: `Operator Guard recon budget (${reconBudgetSec}s) reached before first operator check-in: stop silent \`${tool.name}\` exploration and present your initial understanding/question via \`operator_guard(op="intake")\` or \`ask\` now. Read-only tools (\`read\`, \`grep\`, \`glob\`, \`find\`, \`lsp\`) stay available.`,
				};
			}
		}

		// 3. Node 8a: 2-failure step stop & root-cause diagnostic lock.
		if (this.mode !== "off") {
			const stepBlock = this.stepFailures.checkBeforeMutation(tool.name, args);
			if (stepBlock) return stepBlock;
		}

		// 4. Node 1 + Node 3a + Node 6: First write/exec call after operator message requires intake.
		if (this.mode !== "off" && this.#intakePending && !isSafePreIntakeRecon) {
			const policy = this.resolveEffectiveIntakePolicy(context?.hasUI);
			if (policy === "exempt") {
				this.#intakePending = false;
				this.#reconStartedAtMs = undefined;
			} else if (policy === "audit") {
				if (!this.#auditLoggedForTurn) {
					this.#auditLoggedForTurn = true;
					this.#auditLog.push({
						understanding: `(auto-audit on ${this.resolveSurface(context?.hasUI)} surface before ${tool.name})`,
						assumptions: [],
						risks: [],
						acceptanceChecks: [],
						goalAlignment: { goalRef: "headless", status: "aligned" },
						options: [],
						recommended: 0,
						triageTier: this.#triageTier,
						cleared: true,
						surface: this.resolveSurface(context?.hasUI),
						policy: "audit",
						timedOut: false,
						timestamp: this.#now(),
					});
				}
				this.#intakePending = false;
				this.#reconStartedAtMs = undefined;
			} else if (policy === "refuse") {
				return {
					block: true,
					reason: `Operator Guard (${this.resolveSurface(context?.hasUI)} policy=refuse): write/exec tool "${tool.name}" is refused without interactive operator intake.`,
				};
			} else {
				const premiseHint =
					this.#triageTier === "T2" || this.#discussActive
						? ' Include `premiseCheck` (`status: "sound"` or `"challenged"` with `contradiction`, `evidenceLocator`, `outcomeA`, `outcomeB`).'
						: "";
				return {
					block: true,
					reason: `Operator Guard intake required before first write/exec call ("${tool.name}"): first gather any needed facts with read-only tools, then call \`operator_guard\` with \`op: "intake"\` (understanding, assumptions, risks, acceptanceChecks, goalAlignment, 2–4 options including "as_requested" and "better_alternative", and recommended index).${premiseHint}`,
				};
			}
		}
		// 5. Node 4: Pre-irreversible / external action check (exact command, untimed card, refuse without UI).
		if (this.mode !== "off") {
			const irreversible = classifyIrreversibleAction(tool.name, args);
			if (irreversible) {
				const actionKey = `${tool.name}:${irreversible.exactAction}`;
				if (this.#approvedActions.has(actionKey)) {
					this.#approvedActions.delete(actionKey);
					return undefined;
				}
				const decision = await this.#confirmIrreversibleAction(
					toolCallId,
					tool.name,
					irreversible,
					context,
					signal,
				);
				if (!decision.approved) {
					return { block: true, reason: decision.reason };
				}
			}
		}

		return undefined;
	}

	async #confirmIrreversibleAction(
		toolCallId: string,
		toolName: string,
		action: IrreversibleActionClassification,
		context?: AgentToolContext,
		signal?: AbortSignal,
	): Promise<{ approved: true } | { approved: false; reason: string }> {
		const hasUI = context?.hasUI ?? this.#host.hasUI();
		const ui = context?.ui ?? (hasUI ? this.#host.getUIContext() : undefined);
		const bridge = this.#host.getClientBridge();

		if (hasUI && ui) {
			const approveLabel = "Confirm exact action";
			const cancelLabel = "Refuse action";
			const questionText = `[Irreversible / External Action — ${action.kind.toUpperCase()}]\n${action.summary}\nExact command/target:\n${action.exactAction}`;

			if (ui.askDialog) {
				const dialogRes = await ui.askDialog(
					[
						{
							id: "confirm_irreversible",
							header: "Untimed check",
							question: questionText,
							options: [
								{
									label: cancelLabel,
									description: "Keep blocked and choose a safer or reversible alternative.",
								},
								{
									label: approveLabel,
									description: "Execute this exact command/action once (no timer).",
									preview: `\`\`\`\n${action.exactAction}\n\`\`\``,
								},
							],
							recommended: 0,
						},
					],
					// Node 4 invariant: NEVER pass a timeout on irreversible/external confirmations.
					{ timeout: undefined, signal },
				);
				if (dialogRes && dialogRes.kind === "submit") {
					const first = dialogRes.results[0];
					if (first && !first.timedOut && first.selectedOptions.includes(approveLabel)) {
						return { approved: true };
					}
					const note = first?.customInput ? ` Operator note: ${first.customInput}` : "";
					return {
						approved: false,
						reason: `Operator refused irreversible/external action (${action.summary}: ${action.exactAction}).${note}`,
					};
				}
				if (dialogRes !== undefined) {
					return {
						approved: false,
						reason: `Operator cancelled irreversible/external confirmation (${action.summary}).`,
					};
				}
				// `dialogRes === undefined` on ACP clients without form support: fall through to bridge/select.
			}

			if (!bridge?.capabilities.requestPermission) {
				const selected = await ui.select(questionText, [cancelLabel, approveLabel], {
					timeout: undefined,
					signal,
				});
				if (selected === approveLabel) return { approved: true };
				return {
					approved: false,
					reason: `Operator refused irreversible/external action (${action.summary}: ${action.exactAction}).`,
				};
			}
		}

		if (bridge?.capabilities.requestPermission && bridge.requestPermission) {
			const outcome = await bridge.requestPermission(
				{
					toolCallId,
					toolName,
					title: `[Irreversible/${action.kind}] ${action.summary}: ${action.exactAction}`,
				},
				[
					{ optionId: "allow_once", name: "Confirm exact action", kind: "allow_once" },
					{ optionId: "reject_once", name: "Refuse action", kind: "reject_once" },
				],
				signal,
			);
			if (outcome.outcome === "selected" && outcome.optionId === "allow_once") {
				return { approved: true };
			}
			return {
				approved: false,
				reason: `ACP operator refused or cancelled irreversible/external action (${action.summary}: ${action.exactAction}).`,
			};
		}

		return {
			approved: false,
			reason: `Operator Guard refused irreversible/external action because this session has no interactive UI (${this.resolveSurface(hasUI)}): ${action.summary} — ${action.exactAction}`,
		};
	}

	/** Explicit pre-confirmation via `operator_guard(op="confirm_action")`. */
	async confirmActionExplicitly(
		toolCallId: string,
		targetTool: string,
		exactAction: string,
		summary: string,
		context?: AgentToolContext,
		signal?: AbortSignal,
	): Promise<{ approved: boolean; reason?: string }> {
		const res = await this.#confirmIrreversibleAction(
			toolCallId,
			targetTool,
			{ kind: "external", summary, exactAction },
			context,
			signal,
		);
		if (res.approved) {
			this.#approvedActions.add(`${targetTool}:${exactAction}`);
			return { approved: true };
		}
		return { approved: false, reason: res.reason };
	}

	async verifyGoalRefOnDisk(goalRef: string): Promise<boolean | undefined> {
		const configuredPaths = cfgOperatorGuardGoalsPaths.get(this.#host.settings);
		if (!Array.isArray(configuredPaths) || configuredPaths.length === 0) return undefined;
		const trimmed = goalRef.trim();
		if (!trimmed) return false;
		const needle = trimmed.toLowerCase();

		for (const rawDir of configuredPaths) {
			if (typeof rawDir !== "string" || !rawDir.trim()) continue;
			const resolved = path.resolve(this.#host.getCwd(), expandHomePath(rawDir.trim()));
			try {
				const stat = await fs.stat(resolved);
				if (stat.isFile()) {
					const text = await fs.readFile(resolved, "utf8");
					if (path.basename(resolved).toLowerCase().includes(needle) || text.toLowerCase().includes(needle)) {
						return true;
					}
				} else if (stat.isDirectory()) {
					const entries = await fs.readdir(resolved, { withFileTypes: true });
					for (const entry of entries) {
						if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
						if (entry.name.toLowerCase().includes(needle)) return true;
						const content = await fs.readFile(path.join(resolved, entry.name), "utf8");
						if (content.toLowerCase().includes(needle)) return true;
					}
				}
			} catch {
				// Unreadable goal path does not crash intake.
			}
		}
		return false;
	}

	async submitIntake(
		toolCallId: string,
		submission: IntakeSubmission,
		context?: AgentToolContext,
		signal?: AbortSignal,
	): Promise<IntakeRecord> {
		const surface = this.resolveSurface(context?.hasUI);
		const policy = this.resolveEffectiveIntakePolicy(context?.hasUI);
		const goalVerifiedOnDisk = await this.verifyGoalRefOnDisk(submission.goalAlignment.goalRef);

		if (policy === "exempt" || policy === "audit") {
			const record: IntakeRecord = {
				...submission,
				cleared: true,
				surface,
				policy,
				selectedOption: submission.options[submission.recommended]?.label,
				selectedKind: submission.options[submission.recommended]?.kind,
				timedOut: false,
				goalVerifiedOnDisk,
				timestamp: this.#now(),
			};
			this.#intakePending = false;
			this.#currentTaskClearedIntake = true;
			this.#reconStartedAtMs = undefined;
			this.#lastIntakeRecord = record;
			this.#auditLog.push(record);
			await this.#bindAcceptanceChecksIfConfigured(submission);
			return record;
		}

		if (policy === "refuse") {
			const record: IntakeRecord = {
				...submission,
				cleared: false,
				surface,
				policy,
				timedOut: false,
				goalVerifiedOnDisk,
				timestamp: this.#now(),
			};
			this.#lastIntakeRecord = record;
			this.#auditLog.push(record);
			return record;
		}

		const cardMarkdown = this.formatIntakeMarkdown(submission, goalVerifiedOnDisk);
		const hasUI = context?.hasUI ?? this.#host.hasUI();
		const ui = context?.ui ?? (hasUI ? this.#host.getUIContext() : undefined);
		const bridge = this.#host.getClientBridge();

		const timeoutSec = cfgOperatorGuardIntakeTimeoutSeconds.get(this.#host.settings);
		// `card` uses configured timer; `block` never auto-times out.
		const effectiveTimeoutMs =
			policy === "card" && Number.isFinite(timeoutSec) && timeoutSec > 0 ? Math.trunc(timeoutSec * 1000) : undefined;

		if (policy !== "permission" && hasUI && ui) {
			if (ui.askDialog) {
				const dialogRes = await ui.askDialog(
					[
						{
							id: "operator_guard_intake",
							header: "Проверка входа",
							question: `${submission.understanding}\nЦель: ${submission.goalAlignment.goalRef} (${submission.goalAlignment.status})`,
							options: submission.options.map(opt => ({
								label: opt.label,
								description: opt.description,
								preview: cardMarkdown,
							})),
							recommended: submission.recommended,
						},
					],
					{ timeout: effectiveTimeoutMs, signal },
				);

				if (dialogRes && dialogRes.kind === "submit" && dialogRes.results[0]) {
					const answer = dialogRes.results[0];
					const chosenLabel =
						answer.selectedOptions[0] ??
						(answer.timedOut ? submission.options[submission.recommended]?.label : undefined);
					const chosenOpt = submission.options.find(opt => opt.label === chosenLabel);
					const abortedByChoice = chosenOpt?.kind === "abort";
					const cleared = !abortedByChoice && (Boolean(chosenLabel) || Boolean(answer.customInput?.trim()));
					const record: IntakeRecord = {
						...submission,
						cleared,
						surface,
						policy,
						selectedOption: chosenLabel,
						selectedKind: chosenOpt?.kind,
						customInput: answer.customInput,
						timedOut: Boolean(answer.timedOut),
						goalVerifiedOnDisk,
						timestamp: this.#now(),
					};
					this.#reconStartedAtMs = undefined;
					if (cleared) {
						this.#intakePending = false;
						this.#currentTaskClearedIntake = true;
						await this.#bindAcceptanceChecksIfConfigured(submission);
					} else {
						this.#intakePending = true;
						this.#currentTaskClearedIntake = false;
					}
					this.#lastIntakeRecord = record;
					this.#auditLog.push(record);
					return record;
				}
				if (dialogRes && dialogRes.kind === "chat") {
					const record: IntakeRecord = {
						...submission,
						cleared: false,
						surface,
						policy,
						timedOut: false,
						goalVerifiedOnDisk,
						timestamp: this.#now(),
					};
					this.#reconStartedAtMs = undefined;
					this.#intakePending = true;
					this.#currentTaskClearedIntake = false;
					this.#lastIntakeRecord = record;
					this.#auditLog.push(record);
					return record;
				}
				// `dialogRes === undefined` when ACP lacks form elicitation -> fall through to ACP permission / ui.select.
			}

			if (!bridge?.capabilities.requestPermission) {
				const labels = submission.options.map((opt, idx) =>
					idx === submission.recommended ? `${opt.label} (Recommended)` : opt.label,
				);
				let timedOut = false;
				const selectedRaw = await ui.select(`${cardMarkdown}\n\nSelect route:`, labels, {
					timeout: effectiveTimeoutMs,
					signal,
					onTimeout: () => {
						timedOut = true;
					},
				});
				const selectedIdx = timedOut ? submission.recommended : labels.findIndex(label => label === selectedRaw);
				const chosenOpt = selectedIdx >= 0 ? submission.options[selectedIdx] : undefined;
				const cleared = chosenOpt !== undefined && chosenOpt.kind !== "abort";
				const record: IntakeRecord = {
					...submission,
					cleared,
					surface,
					policy,
					selectedOption: chosenOpt?.label,
					selectedKind: chosenOpt?.kind,
					timedOut,
					goalVerifiedOnDisk,
					timestamp: this.#now(),
				};
				this.#reconStartedAtMs = undefined;
				if (cleared) {
					this.#intakePending = false;
					this.#currentTaskClearedIntake = true;
					await this.#bindAcceptanceChecksIfConfigured(submission);
				} else {
					this.#intakePending = true;
					this.#currentTaskClearedIntake = false;
				}
				this.#lastIntakeRecord = record;
				this.#auditLog.push(record);
				return record;
			}
		}

		// ACP permission-card fallback (e.g., Frontier chat card).
		if (bridge?.capabilities.requestPermission && bridge.requestPermission) {
			const permOptions = submission.options.map((opt, idx) => ({
				optionId: `opt_${idx}`,
				name: idx === submission.recommended ? `${opt.label} (Recommended)` : opt.label,
				kind: (opt.kind === "abort" ? "reject_once" : "allow_once") as "allow_once" | "reject_once",
			}));
			const outcome = await bridge.requestPermission(
				{
					toolCallId,
					toolName: "operator_guard",
					title: `${submission.understanding} [Goal: ${submission.goalAlignment.goalRef}]`,
				},
				permOptions,
				signal,
			);
			const selectedIdx =
				outcome.outcome === "selected" && outcome.optionId.startsWith("opt_")
					? Number.parseInt(outcome.optionId.slice(4), 10)
					: -1;
			const chosenOpt = selectedIdx >= 0 ? submission.options[selectedIdx] : undefined;
			const cleared = chosenOpt !== undefined && chosenOpt.kind !== "abort";
			const record: IntakeRecord = {
				...submission,
				cleared,
				surface,
				policy: "permission",
				selectedOption: chosenOpt?.label,
				selectedKind: chosenOpt?.kind,
				timedOut: false,
				goalVerifiedOnDisk,
				timestamp: this.#now(),
			};
			this.#reconStartedAtMs = undefined;
			if (cleared) {
				this.#intakePending = false;
				this.#currentTaskClearedIntake = true;
				await this.#bindAcceptanceChecksIfConfigured(submission);
			} else {
				this.#intakePending = true;
				this.#currentTaskClearedIntake = false;
			}
			this.#lastIntakeRecord = record;
			this.#auditLog.push(record);
			return record;
		}

		// Headless fallback if card was requested without UI or bridge.
		const fallbackRecord: IntakeRecord = {
			...submission,
			cleared: false,
			surface,
			policy,
			timedOut: false,
			goalVerifiedOnDisk,
			timestamp: this.#now(),
		};
		this.#lastIntakeRecord = fallbackRecord;
		this.#auditLog.push(fallbackRecord);
		return fallbackRecord;
	}

	async #bindAcceptanceChecksIfConfigured(submission: IntakeSubmission): Promise<void> {
		if (!cfgOperatorGuardBindAcceptanceToGoal.get(this.#host.settings)) return;
		const goalRuntime = this.#host.getGoalRuntime();
		const goalState = this.#host.getGoalModeState();
		if (!goalRuntime || !goalState?.goal) return;
		if (goalState.goal.acceptance || goalState.goal.status === "complete" || goalState.goal.status === "dropped") {
			return;
		}
		const shellChecks = submission.acceptanceChecks
			.filter(item => item.startsWith("cmd:"))
			.map(item => item.slice(4).trim())
			.filter(Boolean);
		if (shellChecks.length > 0) {
			try {
				await goalRuntime.setAcceptanceChecks(shellChecks, "agent");
			} catch {
				// Leave existing frozen acceptance untouched if concurrent update raced.
			}
		}
	}

	formatIntakeMarkdown(submission: IntakeSubmission, goalVerifiedOnDisk?: boolean): string {
		const lines: string[] = [
			`### Понимание задачи`,
			submission.understanding,
			"",
			`### Связь с целью`,
			`- Цель: \`${submission.goalAlignment.goalRef}\` (${submission.goalAlignment.status}${goalVerifiedOnDisk !== undefined ? `, disk=${goalVerifiedOnDisk ? "verified" : "not-found"}` : ""})`,
		];
		if (submission.goalAlignment.draftCriteria) {
			lines.push(`- Черновик критерия: ${submission.goalAlignment.draftCriteria}`);
		}
		if (submission.triageTier) {
			lines.push(`- Уровень триажа: \`${submission.triageTier}\``);
		}
		if (submission.premiseCheck) {
			if (submission.premiseCheck.status === "challenged") {
				lines.push(
					"",
					"### Проверка предпосылок (найдено противоречие)",
					`- Противоречие: ${submission.premiseCheck.contradiction ?? ""}`,
					`- Источник: ${submission.premiseCheck.evidenceLocator ?? ""}`,
					`- Исход А (как запрошено): ${submission.premiseCheck.outcomeA ?? ""}`,
					`- Исход Б (рекомендуется): ${submission.premiseCheck.outcomeB ?? ""}`,
				);
			} else {
				lines.push(
					"",
					"### Проверка предпосылок",
					`- Предпосылки проверены: противоречий не найдено${submission.premiseCheck.evidenceLocator ? ` (Источник: ${submission.premiseCheck.evidenceLocator})` : ""}`,
				);
			}
		}
		if (submission.assumptions.length > 0) {
			lines.push("", "### Допущения", ...submission.assumptions.map(a => `- ${a}`));
		}
		if (submission.risks.length > 0) {
			lines.push("", "### Риски", ...submission.risks.map(r => `- ${r}`));
		}
		lines.push("", "### Проверка приёмки", ...submission.acceptanceChecks.map(c => `- ${c}`));
		return lines.join("\n");
	}

	/**
	 * Post-execution hook: updates epistemic ledger, step-failure counter, and
	 * research saturation tracker, returning passive context notices when needed.
	 * `details` is the tool result's structured payload: a search whose every provider
	 * failed reports that there (`details.error`), in an otherwise ordinary result.
	 */
	afterToolCall(
		tool: Pick<AgentTool, "name" | "approval">,
		args: unknown,
		resultText: string,
		isError: boolean,
		context?: AgentToolContext,
		details?: unknown,
	): { additionalContext?: string } | undefined {
		if (this.mode === "off") return undefined;

		const searchError =
			tool.name === "web_search" && isRecord(details) && typeof details.error === "string" ? details.error : "";
		const effectiveError = isError || searchError.length > 0;
		const recordArgs = isRecord(args) ? args : undefined;
		if (tool.name === "web_search" && effectiveError) {
			const summary = (searchError || resultText).replace(/\s+/gu, " ").trim().slice(0, 240) || "tool error";
			this.unresolvedReadToolFailures.set(tool.name, summary);
		} else if (
			!effectiveError &&
			(tool.name === "web_search" ||
				(tool.name === "read" && typeof recordArgs?.path === "string" && WEB_URL_RE.test(recordArgs.path.trim())) ||
				(tool.name === "eval" && typeof recordArgs?.code === "string" && /\bbrowser\./u.test(recordArgs.code)))
		) {
			// Another web route answered: the failed search no longer leaves the work ungrounded.
			this.unresolvedReadToolFailures.clear();
		}

		this.epistemicLedger.recordToolCall(tool.name, args, resultText, effectiveError);
		this.researchSaturation.noteTextEvidence(resultText);

		const notices: string[] = [];
		const tier = resolveToolTier(tool, args, context);
		if (tier === "read" && !effectiveError && ALWAYS_ALLOWED_META_TOOLS[tool.name] !== true) {
			this.stepFailures.noteReadInspection();
		} else if (tier !== "read") {
			const lockNotice = this.stepFailures.recordOutcome(
				tool.name,
				args,
				effectiveError,
				resultText,
				cfgOperatorGuardMaxStepFailures.get(this.#host.settings),
			);
			if (lockNotice) notices.push(lockNotice);
		}

		if (
			!effectiveError &&
			tool.name === "web_search" &&
			cfgOperatorGuardResearchSaturation.get(this.#host.settings)
		) {
			const query = typeof recordArgs?.query === "string" ? recordArgs.query : "";
			const satNotice = this.researchSaturation.recordSearch(
				query,
				resultText,
				cfgOperatorGuardSaturationThreshold.get(this.#host.settings),
			);
			if (satNotice) notices.push(satNotice);
		}

		return notices.length > 0 ? { additionalContext: notices.join("\n\n") } : undefined;
	}

	diagnoseStep(input: StepDiagnosisInput): { ok: true; unlocked: string[] } | { ok: false; error: string } {
		return this.stepFailures.diagnose(input);
	}

	/**
	 * Settle-time enforcement (Nodes 7 & 8): checks uncovered research anchors,
	 * deterministic file:line quotes, ungrounded derived numbers, and evidence tables.
	 */
	async checkAtSettle(assistantMessage: AssistantMessage, signal?: AbortSignal): Promise<OperatorGuardSettleOutcome> {
		if (this.mode === "off") return { action: "pass" };
		if (this.#host.getAgentKind() === "sub") return { action: "pass" };

		const assistantText = assistantMessage.content
			.filter(block => block.type === "text")
			.map(block => block.text)
			.join("\n")
			.trim();
		if (!assistantText) return { action: "pass" };

		const issues: string[] = [];

		// 1. Node 8b: Uncovered pre-registered research anchor works.
		const uncoveredAnchors = cfgOperatorGuardResearchSaturation.get(this.#host.settings)
			? this.researchSaturation.uncoveredAnchors()
			: [];
		if (uncoveredAnchors.length > 0 && this.#settleContinuationCount === 0) {
			issues.push(
				`Uncovered pre-registered research anchor works: ${uncoveredAnchors.join(", ")}. Search/read them or explicitly mark them unreachable.`,
			);
		}

		// A read tool failed and nothing replaced it: the reply either grounds the work or says so.
		const undisclosedFailures =
			this.unresolvedReadToolFailures.size > 0 && !INCOMPLETE_RESEARCH_DISCLOSURE_RE.test(assistantText);
		if (undisclosedFailures) {
			for (const [toolName, summary] of this.unresolvedReadToolFailures) {
				issues.push(
					`\`${toolName}\` failed (${summary}) and no other route replaced it. Ground the affected claims another way (\`read\` on a source URL, \`browser\`) or state explicitly which part was not checked (\`[не проверено]\` / \`NOT_CHECKED\`).`,
				);
			}
		}

		const epistemicMode = cfgOperatorGuardEpistemicCheck.get(this.#host.settings);
		let quoteMismatches: FileQuoteMismatch[] = [];
		let ungroundedNumbers: UngroundedNumericClaim[] = [];
		let criticResult: EvidenceCriticResult | undefined;

		if (epistemicMode !== "off") {
			// 2. Node 7b: Deterministic file:line quote verification on disk.
			quoteMismatches = await verifyFileQuotes(assistantText, this.#host.getCwd());
			if (quoteMismatches.length > 0) {
				for (const m of quoteMismatches.slice(0, 5)) {
					issues.push(
						`Quote mismatch at \`${m.locator}\`: quoted "${m.quoted}", actual file window has "${m.actualExcerpt}".`,
					);
				}
			}

			// 3. Node 7a: Ungrounded quantitative claims in prose without computation tool output.
			ungroundedNumbers = this.epistemicLedger.findUngroundedClaims(assistantText);
			if (ungroundedNumbers.length > 0) {
				const sample = ungroundedNumbers
					.slice(0, 6)
					.map(c => `"${c.token}"`)
					.join(", ");
				issues.push(
					`Ungrounded quantitative claim(s) not backed by tool output or user prompt in this turn: ${sample}. Compute them with \`eval\`/\`bash\` or mark explicitly as \`[не проверено]\`.`,
				);
			}

			// 4. Node 7c: Independent evidence-table critic when Markdown evidence tables are present.
			if (epistemicMode === "critic") {
				const tables = extractEvidenceTables(assistantText);
				if (tables.length > 0) {
					const combined = tables.join("\n\n");
					if (!this.#verifiedTableHashes.has(combined)) {
						const runner = this.#host.criticRunner ?? runEvidenceTableCritic;
						criticResult = await runner(this.#host.getToolSession(), combined, assistantText, signal);
						if (criticResult.verdict === "pass") {
							this.#verifiedTableHashes.add(combined);
						} else if (criticResult.verdict === "fail") {
							const details = criticResult.findings
								.slice(0, 5)
								.map(f => `[${f.row}] ${f.issue} (${f.locator})`)
								.join("; ");
							issues.push(`Independent evidence-table critic FAILED: ${criticResult.summary} — ${details}`);
						}
					}
				}
			}
		}

		if (issues.length === 0) {
			// Nothing pending, or the reply disclosed the gap to the operator.
			this.unresolvedReadToolFailures.clear();
			return { action: "pass", criticResult };
		}

		const maxContinuations = this.mode === "block" ? 2 : 1;
		if (this.#settleContinuationCount < maxContinuations) {
			this.#settleContinuationCount++;
			return {
				action: "continue",
				reminder: [
					"<operator-guard-verification>",
					"Kernel verification caught unresolved issues before delivering this reply:",
					...issues.map(item => `- ${item}`),
					"Fix every item using tools (or mark genuinely unreachable estimates `[не проверено]`) and reply cleanly.",
					"</operator-guard-verification>",
				].join("\n"),
				ungroundedNumbers,
				quoteMismatches,
				criticResult,
				uncoveredAnchors,
			};
		}

		// Retry cap reached: deterministically tag unverified claims so the operator sees kernel provenance.
		const unverifiedTokens = ungroundedNumbers.map(u => u.token);
		const mismatchLocs = quoteMismatches.map(m => m.locator);
		const parts: string[] = [];
		if (unverifiedTokens.length > 0)
			parts.push(`числа без инструментального расчёта: ${unverifiedTokens.join(", ")}`);
		if (mismatchLocs.length > 0) parts.push(`несверенные цитаты: ${mismatchLocs.join(", ")}`);
		if (criticResult?.verdict === "fail") parts.push(`замечания критика таблицы: ${criticResult.summary}`);
		if (uncoveredAnchors.length > 0) parts.push(`непокрытые работы: ${uncoveredAnchors.join(", ")}`);
		if (undisclosedFailures)
			parts.push(`инструмент не дал результата: ${[...this.unresolvedReadToolFailures.keys()].join(", ")}`);
		// The tag below tells the operator; the gap is no longer silent.
		this.unresolvedReadToolFailures.clear();

		return {
			action: parts.length > 0 ? "tag" : "pass",
			tagSuffix:
				parts.length > 0
					? `\n\n> [Ядро omp · Operator Guard: не подтверждено инструментом — ${parts.join("; ")}]`
					: undefined,
			ungroundedNumbers,
			quoteMismatches,
			criticResult,
			uncoveredAnchors,
		};
	}
}
