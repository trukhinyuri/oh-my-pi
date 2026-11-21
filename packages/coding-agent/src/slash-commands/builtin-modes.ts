import {
	appendTeleprompterUtterance,
	evaluateDraftConcernAllSides,
	fastTranslateInstant,
	formatTeleprompterWidgetLines,
	getSessionPriorityStatus,
	getTeleprompterState,
	getTranslateModeState,
	leaderCommand,
	loadCoordinatorProfile,
	loadLiveCoordinatorSnapshot,
	normalizeSessionPriorityTier,
	PRIORITY_TIER_SPECS,
	parseAndExecuteTranslateCommand,
	resolveRecipientLengthCeiling,
	runCoordinatorSlashCommand,
	runCoordinatorTuiPipeline,
	setPendingTranslateGhostSuggestion,
	setSessionPriority,
	setTeleprompterState,
	SUPPORTED_TRANSLATE_LANGUAGES,
} from "../coordinator-mode";
import { buildUserSkillInvocationPrompt } from "../extensibility/skills";
import { SKILL_PROMPT_MESSAGE_TYPE } from "../session/messages";

let cachedCoordAutocompleteDesc = "";
let cachedCoordAutocompleteAtMs = 0;
import { clearSubmittedText, runWithDetachedDraft } from "./helpers/draft";
import * as path from "node:path";
import { AgentBusyError } from "@oh-my-pi/pi-agent-core";
import { formatKeyHint } from "@oh-my-pi/pi-tui/app-keybindings";
import { prompt } from "@oh-my-pi/pi-utils";
import {
	formatModelString,
	getModelMatchPreferences,
	resolveCliModel,
	type ResolveCliModelResult,
} from "../config/model-resolver";
import type { Settings } from "../config/settings";
import { overlayAdmission } from "../modes/mode-composition";
import {
	applyModelPreset,
	deleteModelPreset,
	formatModelPresetSwitch,
	getModelPresetNames,
	getModelPreset,
	modelPresetReadback,
	isCleanModelPresetSwitch,
	isValidModelPresetName,
	modelPresetSavedMessage,
	type ModelPresetSession,
	saveModelPreset,
} from "../config/model-presets";
import { describeLoopCondition } from "../modes/loop-condition";
import { describeLoopLimitRuntime } from "../modes/loop-limit";
import type { InteractiveModeContext } from "../modes/types";
import ratchetKickoffPrompt from "../prompts/ratchet-kickoff.md" with { type: "text" };
import type { AgentSession } from "../session/agent-session";
import { CLI_THINKING_LEVELS, getConfiguredThinkingLevelMetadata } from "@oh-my-pi/pi-tui/thinking";
import { noThinkingMessage, resolveThinkingArgument } from "./helpers/effort";
import { commandConsumed, errorMessage, usage } from "./helpers/parse";
import type { SlashCommandSpec } from "./types";

import {
	cfgComputerBackgroundFallback,
	cfgComputerDisplay,
	cfgComputerEnabled,
	cfgComputerMaxHeight,
	cfgComputerMaxWidth,
	cfgRatchetEnabled,
} from "../tools/settings";
import { cfgPrewalkFrom, cfgPrewalkInto, cfgSkillful } from "../session/settings";
import { formatSlowModeResetClock } from "../session/anthropic-slow-mode";
import { cfgExtendedContext } from "../session/context-settings";
import { cfgGoalEnabled } from "../goals/settings";
import { cfgMultitaskEnabled } from "../multitask-mode/settings";
import { cfgPlanEnabled } from "../plan-mode/settings";
import { cfgPsiEnabled } from "../psi-mode/settings";
import { cfgOperatorGuardReconBudgetSeconds } from "../operator-guard/settings";

export function refreshStatusLine(ctx: InteractiveModeContext): void {
	ctx.statusLine.invalidate();
	ctx.ui.requestRender();
}

/**
 * Plan mode blocks both card preparation and decision execution, so `/coordinator`
 * leaves it first. The pause is the regular `/plan` toggle (its own confirmation when a
 * plan draft exists) and can be refused — a goal-mode conflict or a declined prompt —
 * so the caller must re-read the flag instead of assuming the pause happened.
 * Returns whether the coordinator pipeline may start.
 */
export async function pausePlanModeForCoordinator(
	ctx: Pick<InteractiveModeContext, "planModeEnabled" | "handlePlanModeCommand" | "showStatus">,
): Promise<boolean> {
	if (!ctx.planModeEnabled) return true;
	await ctx.handlePlanModeCommand();
	if (ctx.planModeEnabled) {
		ctx.showStatus(
			"Координатор не запущен: режим плана остался включён, а в нём подготовка карточек и исполнение решений заблокированы.",
		);
		return false;
	}
	ctx.showStatus("Режим плана приостановлен на время работы координатора.");
	return true;
}

/**
 * `/skill:forecast <situation>`; without a situation, bare `/skill:forecast` — the skill's stage 0
 * then takes the top decision card from the coordinator queue or asks which decision to forecast.
 */
export function forecastSkillPrompt(args: string): string {
	const situation = args.trim();
	return situation ? `/skill:forecast ${situation}` : "/skill:forecast";
}

export function formatDiscussKickoffPrompt(topic: string, reconBudgetSeconds = 45): string {
	const budgetLabel =
		Number.isFinite(reconBudgetSeconds) && reconBudgetSeconds > 0 ? `≤${reconBudgetSeconds}s` : "bounded";
	return [
		"<co-design-request>",
		topic.trim(),
		"</co-design-request>",
		"",
		`Interactive co-design (/discuss, T2 triage) is active: run ${budgetLabel} read-only reconnaissance first, verify premises against primary code/docs (\`premiseCheck\`: \`"sound"\` or \`"challenged"\` with \`Исход А\` vs \`Исход Б\` and \`evidenceLocator\`), step through open design choices interactively via \`ask\`, and clear \`operator_guard(op="intake")\` before any write or mutating execution.`,
	].join("\n");
}

async function applyDiscussSlashCommand(
	session: AgentSession,
	rawArgs: string,
): Promise<{ status: string; prompt?: string }> {
	const topic = rawArgs.trim();
	if (!topic) {
		const nextActive = !(session.operatorGuard?.discussActive ?? false);
		session.operatorGuard?.setDiscussMode(nextActive);
		await session.reconcileBuiltinTools?.({ refreshPrompt: false });
		return {
			status: nextActive
				? "Interactive co-design (/discuss) enabled — T2 Premise Check & step-by-step AskDialog active"
				: "Interactive co-design (/discuss) disabled",
		};
	}
	session.operatorGuard?.setDiscussMode(true, topic);
	await session.reconcileBuiltinTools?.({ refreshPrompt: false });
	const reconSec = session.settings ? cfgOperatorGuardReconBudgetSeconds.get(session.settings) : 45;
	return {
		status: "Interactive co-design (/discuss) enabled — T2 Premise Check & step-by-step AskDialog active",
		prompt: formatDiscussKickoffPrompt(topic, reconSec),
	};
}

/**
 * Resolve a `/model` / `/switch` selector the way `omp bench` and `--model`
 * do: exact `provider/id`, fuzzy ids (`opus`), role aliases (`@smol`, `smol`),
 * and `:level` thinking suffixes. Unqualified selectors prefer the session's
 * `--models` scope, else the authenticated set, before the full catalog.
 */
function resolveSessionModelSelector(
	selector: string,
	session: AgentSession,
	settings: Settings,
): ResolveCliModelResult {
	const scoped = session.scopedModels.map(entry => entry.model);
	return resolveCliModel({
		cliModel: selector,
		modelRegistry: session.modelRegistry,
		availableModels: scoped.length > 0 ? scoped : undefined,
		settings,
		preferences: getModelMatchPreferences(settings),
	});
}

/** `/fast status` label for the active model: "ultra" for the Ultrafast tier, "on" for priority, else "off". */
function formatFastModeStatus(session: AgentSession): string {
	if (session.isUltrafastModeEnabled()) return "ultra";
	return session.isFastModeEnabled() ? "on" : "off";
}

const FAST_USAGE = "Usage: /fast [on|ultra|off|status]";

/**
 * `/fast [on|ultra|off|status]` for the active model: `on` selects the
 * family's `priority` tier, `ultra` the OpenAI `ultrafast` tier, `off` clears
 * either. Bare invocation toggles between off and priority. Returns the
 * user-facing reply, or `undefined` for an unknown argument.
 */
function runFastCommand(arg: string, session: AgentSession): string | undefined {
	switch (arg) {
		case "":
		case "toggle":
			return `Fast mode ${session.toggleFastMode() ? "enabled" : "disabled"}.`;
		case "on":
			return session.setFastMode(true) ? "Fast mode enabled." : "Fast mode is unavailable for the current model.";
		case "ultra":
		case "ultrafast":
			return session.setUltrafastMode(true)
				? "Ultrafast mode enabled."
				: "Ultrafast is unavailable for the current model.";
		case "off":
			session.setFastMode(false);
			return "Fast mode disabled.";
		case "status":
			return `Fast mode is ${formatFastModeStatus(session)}.`;
		default:
			return undefined;
	}
}

const SLOW_UNSUPPORTED =
	"The current model has no slow mode: /slow uses the flex tier on OpenAI/Google models and low priority on Anthropic subscriptions.";

/**
 * `/slow [on|off|status]` for the active model: the `flex` service tier on
 * OpenAI/Google, subscription low priority (`providers.anthropic.slowMode`
 * `auto`/`off`) on Anthropic. Bare invocation toggles. Returns the user-facing
 * reply, or `undefined` for an unknown argument.
 */
function runSlowCommand(arg: string, session: AgentSession): string | undefined {
	if (arg !== "" && arg !== "toggle" && arg !== "on" && arg !== "off" && arg !== "status") return undefined;
	const anthropic = session.model?.provider === "anthropic";
	if (arg === "status") {
		const label = anthropic ? session.getAnthropicSlowModeLabel() : undefined;
		if (!session.isSlowModeEnabled()) return label ? `Slow mode is off (${label}).` : "Slow mode is off.";
		if (!anthropic) return "Slow mode is on (flex tier).";
		return label ? `Slow mode is on (${label}).` : "Slow mode is on (low priority at the Claude session limit).";
	}
	const enabled = arg === "on" || (arg !== "off" && !session.isSlowModeEnabled());
	if (!session.setSlowMode(enabled)) return SLOW_UNSUPPORTED;
	if (!session.isSlowModeEnabled()) {
		return anthropic
			? "Slow mode off: at your Claude usage limit, requests may get a short wrap-up allowance, then wait for the limit to reset."
			: "Slow mode off.";
	}
	if (!anthropic) return "Slow mode on: requests use the flex tier (lower cost, higher latency).";
	const resetsAtSec = session.getAnthropicSlowModeLane()?.activeResetsAtSec();
	return resetsAtSec !== undefined
		? `Slow mode on: continuing at low priority until your limit resets at ${formatSlowModeResetClock(resetsAtSec)}. Your weekly limit still applies, and responses may pause while waiting for spare capacity.`
		: "Slow mode on: when your Claude subscription hits its session limit and Anthropic offers low priority, requests switch to it after any wrap-up allowance.";
}

/** `/extended-context status` label for the premium long-context window setting. */
function formatExtendedContextStatus(settings: Settings): string {
	return cfgExtendedContext.get(settings) ? "on" : "off";
}

/** Applies an `/extended-context` argument and returns its operator feedback. */
function applyExtendedContextCommand(settings: Settings, args: string): string | undefined {
	const arg = args.trim().toLowerCase();
	const current = cfgExtendedContext.get(settings);
	if (!arg || arg === "toggle") {
		const enabled = !current;
		cfgExtendedContext.set(settings, enabled);
		return `Extended context ${enabled ? "enabled" : "disabled"}.`;
	}
	if (arg === "on") {
		cfgExtendedContext.set(settings, true);
		return "Extended context enabled.";
	}
	if (arg === "off") {
		cfgExtendedContext.set(settings, false);
		return "Extended context disabled.";
	}
	if (arg === "status") return `Extended context is ${formatExtendedContextStatus(settings)}.`;
	return undefined;
}

/** Detailed, session-effective `/computer status` diagnostics. */
function formatComputerUseStatus(session: AgentSession): string {
	const enabled = cfgComputerEnabled.get(session.settings);
	const active = session.getEvalPreludes().some(definition => definition.name === "computer");
	const configured = {
		display: cfgComputerDisplay.get(session.settings),
		maxWidth: cfgComputerMaxWidth.get(session.settings),
		maxHeight: cfgComputerMaxHeight.get(session.settings),
		backgroundFallback: cfgComputerBackgroundFallback.get(session.settings),
	};
	return [
		`Computer use: ${enabled ? "enabled" : "disabled"}`,
		`prelude: ${active ? "active" : "inactive"}`,
		`configured: display=${configured.display}, maxWidth=${configured.maxWidth}, maxHeight=${configured.maxHeight}, backgroundFallback=${configured.backgroundFallback}`,
	].join(" · ");
}

/**
 * Apply a session-scoped computer-use toggle; the session's setting listener
 * reconciles the prompt without a mid-session cache-busting rebuild.
 * The override is never persisted to settings.json.
 */
function applyComputerUseToggle(session: AgentSession, enable: boolean): string {
	const previous = cfgComputerEnabled.get(session.settings);
	cfgComputerEnabled.override(session.settings, enable);
	if (enable && !session.getEvalPreludes().some(definition => definition.name === "computer")) {
		cfgComputerEnabled.override(session.settings, previous);
		return "Computer use is unavailable in this session.";
	}
	return enable
		? `Computer use enabled for this session. ${formatComputerUseStatus(session)}`
		: "Computer use disabled for this session.";
}

/** Tools the ratchet loop needs: the eval kernel hosts `ratchet()`, `task` runs its analyzer. */
const RATCHET_REQUIRED_TOOLS = ["eval", "task"] as const;

/**
 * Arm `/ratchet`: enable the ratchet prelude for this session (override, never persisted) and
 * render the kickoff prompt carrying the user's request as data.
 */
function prepareRatchet(session: AgentSession, request: string): { kickoff: string } | { error: string } {
	const tools = session.getEnabledToolNames();
	const missing = RATCHET_REQUIRED_TOOLS.filter(tool => !tools.includes(tool));
	if (missing.length > 0) return { error: `/ratchet needs the ${missing.join(" and ")} tool active.` };
	const previous = cfgRatchetEnabled.get(session.settings);
	if (!previous) cfgRatchetEnabled.override(session.settings, true);
	if (!session.getEvalPreludes().some(definition => definition.name === "ratchet")) {
		if (!previous) cfgRatchetEnabled.override(session.settings, previous);
		return { error: "The ratchet eval prelude is unavailable in this session." };
	}
	const kickoff = prompt.render(ratchetKickoffPrompt, { request: request.trim() || undefined, tools }).trim();
	return { kickoff };
}

const AUTOCOMPLETE_DETAIL_LIMIT = 48;

function shortDetail(value: string, limit = AUTOCOMPLETE_DETAIL_LIMIT): string {
	const singleLine = value.replace(/\s+/g, " ").trim();
	return singleLine.length <= limit ? singleLine : `${singleLine.slice(0, limit - 1)}…`;
}

export function formatTokenCount(value: number): string {
	return value.toLocaleString();
}

export const PSI_SUBCOMMANDS = [
	{ name: "on", description: "Enable Ψ scenario mode" },
	{ name: "off", description: "Disable Ψ scenario mode" },
	{ name: "status", description: "Show Ψ scenario mode and active scenario status" },
	{
		name: "simulate",
		description: "Model the clauses as a causal chain and compute the outcome exactly from sourced inputs",
		usage: "<clause -> clause ...>",
	},
	{
		name: "whatif",
		description: "Recompute the scenario under the intervention do(X=0|1)",
		usage: "<do(nodeId=0|1)>",
	},
	{
		name: "hypothesize",
		description: "Condition on X=0|1 or apply sourced Jeffrey soft evidence",
		usage: "<nodeId=0|1|clear|prob source=… tag=O|C|D>",
	},
	{
		name: "gather",
		description: "Dispatch scout/researcher probes for every unsourced input",
	},
	{
		name: "paths",
		description: "Render outcome, joint configurations, sensitivity and makespan",
	},
	{
		name: "commit",
		description: "Write the scenario plan to local://PSI_SCENARIO.md and execute it in Multitask mode",
	},
	{
		name: "benchmark",
		description:
			"Out-of-sample k-fold benchmark of the exact engine against baselines (fixture provenance unchecked)",
	},
] as const;

/** `/concern` subcommands: one per leader of the user's coordinator profile (generic roles without one). */
function concernLeaderSubcommands(): Array<{ name: string; description: string; usage: string }> {
	return loadCoordinatorProfile().leadership.map(l => ({
		name: leaderCommand(l),
		description: `Evaluate draft against ${l.role ? `${l.role} ` : ""}${l.label}'s ${resolveRecipientLengthCeiling(l.key)}-char profile`,
		usage: "[text]",
	}));
}

export const BUILTIN_MODE_SLASH_COMMANDS: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "security",
		icon: "shield",
		description: "Plan, run, inspect, import, and compare OMP-native security scans",
		allowArgs: true,
		acpInputHint: "<plan|scan|status|cancel|scans|show|import|export|validate|compare|disposition>",
		subcommands: [
			{ name: "plan", description: "Create an immutable security scan plan" },
			{ name: "scan", description: "Start a planned or newly planned native scan" },
			{ name: "status", description: "Show native scan operation status" },
			{ name: "cancel", description: "Cancel a running native scan" },
			{ name: "scans", description: "List stored project security scans" },
			{ name: "show", description: "Render a scan or security:// resource" },
			{ name: "import", description: "Import SARIF or a Codex Security bundle" },
			{ name: "export", description: "Export a canonical bundle, SARIF, or report" },
			{ name: "validate", description: "Validate one finding with OMP-native tools" },
			{ name: "compare", description: "Compare finding lineage across two scans" },
			{ name: "disposition", description: "Set a finding disposition with rationale" },
		],
		handle: async (command, runtime) => {
			// Lazy import breaks the builtin-modes -> security/coordinator -> sdk -> builtin-registry -> builtin-modes TDZ cycle.
			const { handleSecurityCommand } = await import("./helpers/security");
			return handleSecurityCommand(command, runtime);
		},
	},
	{
		name: "settings",
		icon: "settings",
		description: "Open settings menu",
		handleTui: (_command, runtime) => {
			runtime.ctx.showSettingsSelector();
			clearSubmittedText(runtime);
		},
	},
	{
		name: "setup",
		aliases: ["providers"],
		icon: "gear",
		description: "Open provider setup",
		allowArgs: true,
		subcommands: [{ name: "providers", description: "Configure sign-in and web search providers" }],
		handleTui: async (command, runtime) => {
			const args = command.args.trim().toLowerCase();
			const opensProviders = args === "" || args === "providers";
			if (opensProviders) {
				await runtime.ctx.showProviderSetup();
			} else {
				runtime.ctx.showWarning(`Usage: /${command.name} [providers]`);
			}
			clearSubmittedText(runtime);
		},
	},
	{
		name: "coordinator",
		aliases: ["coord"],
		icon: "compass",
		description:
			"Proactive Coordinator HUD (Generalized cμ + Whittle SLA Radar, Two-Stage Fast-Ack & 6-Gate Anti-Slop Verifier)",
		acpDescription: "Render live Coordinator HUD, Whittle SLA queue, Fast-Ack & 6-Gate Anti-Slop status",
		acpInputHint:
			"[status|rank|fast-ack|verify <text>|concern [text]|style [text]|translate [lang] [text]|metrics|priority [tier]|situations|trabajo|работа|карьера|финансы|личное|семья]",
		inlineHint:
			"[status|rank|fast-ack|verify <text>|concern [text]|style [text]|translate [lang] [text]|metrics|priority|situations|работа|карьера|финансы|личное|семья]",
		// Without this the TUI dispatcher treats `/coordinator <domain>` as "not a builtin" and the
		// text goes to the model as a prompt: no pipeline, no HUD subcommand, plan mode left on.
		allowArgs: true,
		subcommandOptional: true,
		subcommands: [
			{ name: "status", description: "Show live Coordinator HUD, top decision card & 6-Gate status (<5ms SWR)" },
			{ name: "rank", description: "Rank active obligations via Generalized cμ + Whittle SLA Hazard" },
			{ name: "fast-ack", description: "Preview <60s Stage-1 Fast-Ack + Stage-2 background DAG", usage: "[id]" },
			{
				name: "verify",
				description: "Run 6-Gate Anti-Slop Verifier & auto-repair on outbound text",
				usage: "<text>",
			},
			{
				name: "concern",
				description:
					"5D Critical Concern Evaluator (Stakeholder Psychology, f=0 Facts, Goals W1/W2/P5, 2nd-Order Risks, Voice)",
				usage: "[draft or concern note]",
			},
			{
				name: "style",
				description: "Style score of a draft (heuristic, not an outcome forecast)",
				usage: "[custom draft]",
			},
			{
				name: "translate",
				description:
					"Universal Translator (RU ↔ EN auto-detect or explicit target lang: nl, de, es, fr, en, ru, off)",
				usage: "[lang|off] [text]",
			},
			{
				name: "metrics",
				description: "Show real TTFQ, next-question wait, lookahead hit rate, prep duration & decision seconds",
			},
			{
				name: "priority",
				description: "Inspect or set session CPU priority tier (measured fast/slow cores)",
				usage: "[realtime|high|normal|low|background]",
			},
			{ name: "situations", description: "Verify 8-Situation Proactive Coordinator Method Matrix" },
			{ name: "работа", description: "Filter Coordinator HUD to work domain" },
			{ name: "trabajo", description: "Filter Coordinator HUD to work domain" },
			{ name: "карьера", description: "Filter Coordinator HUD to career & HR brand domain" },
			{ name: "финансы", description: "Filter Coordinator HUD to finance domain" },
			{ name: "личное", description: "Filter Coordinator HUD to personal & epistemic truth domain" },
			{ name: "семья", description: "Filter Coordinator HUD to family domain" },
		],
		getTuiAutocompleteDescription: () => {
			const now = Date.now();
			if (!cachedCoordAutocompleteDesc || now - cachedCoordAutocompleteAtMs > 5_000) {
				const snap = loadLiveCoordinatorSnapshot();
				cachedCoordAutocompleteDesc = `Coordinator: ${snap.activeRankedCount} active · ${snap.staleE23Count} E-23`;
				cachedCoordAutocompleteAtMs = now;
			}
			return cachedCoordAutocompleteDesc;
		},
		handle: async (command, runtime) => {
			const hud = runCoordinatorSlashCommand(command.args);
			await runtime.output(hud);
			return commandConsumed();
		},
		handleTui: async (command, runtime) => {
			const rawArgs = command.args.trim();
			const firstTok = (rawArgs.split(/\s+/)[0] ?? "").toLowerCase();
			await runtime.ctx.setModeOverlay("multitask", true, { silent: true });
			refreshStatusLine(runtime.ctx);
			clearSubmittedText(runtime);

			if (
				firstTok === "verify" ||
				firstTok === "fast-ack" ||
				firstTok === "fastack" ||
				firstTok === "rank" ||
				firstTok === "metrics" ||
				firstTok === "telemetry" ||
				firstTok === "priority" ||
				firstTok === "prio" ||
				firstTok === "rt" ||
				firstTok === "situations" ||
				firstTok === "matrix" ||
				firstTok === "translate" ||
				firstTok === "tr" ||
				firstTok === "перевод" ||
				firstTok === "concern" ||
				firstTok === "consern" ||
				firstTok === "сомнение" ||
				firstTok === "critique" ||
				firstTok === "style" ||
				firstTok === "forecast" ||
				firstTok === "simulate" ||
				firstTok === "прогноз" ||
				firstTok === "исходы" ||
				firstTok === "status"
			) {
				const out = runCoordinatorSlashCommand(rawArgs)
					.replace(/^#{1,6}\s+/gm, "")
					.replace(/\*\*([^*]+)\*\*/g, "$1")
					.replace(/`([^`]+)`/g, "$1");
				runtime.ctx.showStatus(out);
				runtime.ctx.updateActiveQuestionBanner?.();
				return;
			}

			runtime.ctx.updateActiveQuestionBanner?.();
			if (await pausePlanModeForCoordinator(runtime.ctx)) {
				await runCoordinatorTuiPipeline(runtime.ctx, rawArgs);
			}
			runtime.ctx.updateActiveQuestionBanner?.();
		},
	},
	{
		name: "priority",
		aliases: ["prio", "rt"],
		icon: "rocket",
		description:
			"Set or inspect session CPU priority on the measured fast/slow cores (realtime | high | normal | low | background)",
		acpDescription: "Set or inspect session CPU priority on the measured fast/slow cores",
		acpInputHint: "[realtime|high|normal|low|background|status]",
		inlineHint: "[realtime|high|normal|low|background|status]",
		allowArgs: true,
		subcommandOptional: true,
		subcommands: [
			{
				name: "realtime",
				description: `Pin target worker to ${PRIORITY_TIER_SPECS.realtime.detail}`,
			},
			{
				name: "high",
				description: `Pin target worker to ${PRIORITY_TIER_SPECS.high.detail}`,
			},
			{
				name: "normal",
				description: PRIORITY_TIER_SPECS.normal.detail,
			},
			{
				name: "low",
				description: PRIORITY_TIER_SPECS.low.detail,
			},
			{
				name: "background",
				description: PRIORITY_TIER_SPECS.background.detail,
			},
			{
				name: "status",
				description: "Show current session CPU affinity, nice value & UI shield status",
			},
		],
		getTuiAutocompleteDescription: () => {
			const st = getSessionPriorityStatus();
			return `Priority: ${st.tier.toUpperCase()} (${st.cpuAffinityList}) · UI cores free=${st.uiShieldProtected ? "ON" : "OFF"}`;
		},
		handle: async (command, runtime) => {
			const arg = command.args.trim().toLowerCase();
			const out = runCoordinatorSlashCommand(`priority ${arg || "status"}`);
			await runtime.output(out);
			return commandConsumed();
		},
		handleTui: (command, runtime) => {
			clearSubmittedText(runtime);
			const arg = command.args.trim().toLowerCase();
			const st =
				!arg || arg === "status"
					? getSessionPriorityStatus()
					: setSessionPriority({
							tier: normalizeSessionPriorityTier(arg),
						});
			runtime.ctx.showStatus(
				`⚡ Session Priority: ${st.tier.toUpperCase()} · Cores [${st.cpuAffinityList}] · UI cores free=${st.uiShieldProtected ? "ON" : "OFF"} · nice=${st.niceValue}`,
			);
			runtime.ctx.updateActiveQuestionBanner?.();
			refreshStatusLine(runtime.ctx);
		},
	},
	{
		name: "translate",
		aliases: ["tr", "transtate", "traslate", "перевод"],
		icon: "globe",
		description:
			"Universal Translator — Sticky RU ↔ EN auto-translation or explicit target language (nl, de, es, fr, en, ru, it, pt, zh, ja, uk, hy, off)",
		acpDescription: "Toggle sticky translation mode (RU ↔ EN or target language) or translate text immediately",
		acpInputHint: "[auto|en|ru|nl|de|es|fr|it|pt|zh|ja|uk|hy|off] [text]",
		inlineHint: "[auto|en|ru|nl|de|es|fr|it|pt|zh|ja|uk|hy|off] [text]",
		allowArgs: true,
		subcommandOptional: true,
		subcommands: SUPPORTED_TRANSLATE_LANGUAGES.map(opt => ({
			name: opt.code,
			description: opt.description,
			...(opt.code !== "off" ? { usage: "[text]" } : {}),
		})),
		getTuiAutocompleteDescription: () => {
			const st = getTranslateModeState();
			if (!st.enabled) return "🌐 Translate: OFF";
			const dir = st.targetLang === "auto" ? "RU↔EN" : `→${st.targetLang.toUpperCase()}`;
			return `🌐 Translate: ON (${dir})`;
		},
		handle: async (command, runtime) => {
			const parsed = await fastTranslateInstant(command.args);
			if (parsed.mode === "toggle_off") {
				setPendingTranslateGhostSuggestion(undefined);
				await runtime.output("🌐 Translate Mode: OFF (sticky translation disabled).");
				return commandConsumed();
			}
			if (parsed.mode === "toggle_on") {
				const dir = parsed.targetLang === "auto" ? "RU ↔ EN" : `→ ${parsed.targetLang.toUpperCase()}`;
				await runtime.output(
					`🌐 Translate Mode: ON (${dir} — всё что напишешь дальше переводится автоматически; /translate off чтобы выключить).`,
				);
				return commandConsumed();
			}
			await runtime.output(
				`🌐 Перевод [${parsed.detectedSourceLang.toUpperCase()}→${parsed.resolvedTargetLang.toUpperCase()}] (Tab вставить): ${parsed.translatedText}`,
			);
			return commandConsumed();
		},
		handleTui: async (command, runtime) => {
			clearSubmittedText(runtime);
			const rawArgs = command.args.trim();
			const parsed = await fastTranslateInstant(rawArgs);
			const uiWithWidget = runtime.ctx.ui as unknown as {
				setWidget?: (
					key: string,
					lines: string[] | undefined,
					opts?: { placement?: "aboveEditor" | "belowEditor" },
				) => void;
			};
			if (parsed.mode === "toggle_off") {
				setPendingTranslateGhostSuggestion(undefined);
				runtime.ctx.setHookWidget?.("omp-translate-ghost", undefined, { placement: "belowEditor" });
				uiWithWidget.setWidget?.("omp-translate-ghost", undefined, { placement: "belowEditor" });
				runtime.ctx.showStatus("🌐 Translate Mode: OFF (автоперевод выключен)");
				runtime.ctx.updateActiveQuestionBanner?.();
				refreshStatusLine(runtime.ctx);
				return;
			}
			if (parsed.mode === "toggle_on") {
				const dir = parsed.targetLang === "auto" ? "RU ↔ EN" : `→ ${parsed.targetLang.toUpperCase()}`;
				runtime.ctx.showStatus(
					`🌐 Translate Mode: ON (${dir} — всё что напишешь дальше переводится автоматически)`,
				);
				runtime.ctx.updateActiveQuestionBanner?.();
				refreshStatusLine(runtime.ctx);
				return;
			}
			setPendingTranslateGhostSuggestion(parsed.translatedText);
			const ghostBanner = `🌐 Перевод [${parsed.detectedSourceLang.toUpperCase()}→${parsed.resolvedTargetLang.toUpperCase()}] (Tab вставить): ${parsed.translatedText}`;
			const grayLine = `\x1b[38;2;142;150;164m${ghostBanner}\x1b[0m`;
			runtime.ctx.setHookWidget?.("omp-translate-ghost", [grayLine], { placement: "belowEditor" });
			uiWithWidget.setWidget?.("omp-translate-ghost", [grayLine], { placement: "belowEditor" });
			runtime.ctx.showStatus(ghostBanner);
			runtime.ctx.updateActiveQuestionBanner?.(parsed.sourceText);
			refreshStatusLine(runtime.ctx);
		},
	},
	{
		name: "transcribe",
		aliases: ["teleprompter", "subtitles", "суфлер"],
		icon: "globe",
		description:
			"🎙️ Bilingual Teleprompter / Суфлёр — Rolling 4–5 utterance live meeting subtitle block (Bold Black on Orange-Yellow translation + Muted Gray original)",
		acpDescription: "Toggle Bilingual Teleprompter widget above editor or append a spoken utterance",
		acpInputHint: "[on|off|clear|<spoken text>]",
		inlineHint: "[on|off|clear|<spoken text>]",
		allowArgs: true,
		subcommandOptional: true,
		subcommands: [
			{ name: "on", description: "Mount Bilingual Teleprompter block above the editor" },
			{ name: "off", description: "Hide Bilingual Teleprompter block" },
			{ name: "clear", description: "Clear rolling utterance buffer" },
		],
		getTuiAutocompleteDescription: () => {
			const st = getTeleprompterState();
			return st.enabled ? `🎙️ Teleprompter: ON (${st.entries.length}/5 реплик)` : "🎙️ Teleprompter: OFF";
		},
		handle: async (command, runtime) => {
			const arg = command.args.trim();
			const lower = arg.toLowerCase();
			if (lower === "off" || lower === "выкл") {
				setTeleprompterState({ enabled: false });
				await runtime.output("🎙️ Teleprompter: OFF");
				return commandConsumed();
			}
			if (lower === "clear") {
				setTeleprompterState({ enabled: true, clear: true });
				await runtime.output(formatTeleprompterWidgetLines().join("\n"));
				return commandConsumed();
			}
			if (!arg || lower === "on") {
				setTeleprompterState({ enabled: true });
				await runtime.output(formatTeleprompterWidgetLines().join("\n"));
				return commandConsumed();
			}
			await appendTeleprompterUtterance(arg);
			await runtime.output(formatTeleprompterWidgetLines().join("\n"));
			return commandConsumed();
		},
		handleTui: async (command, runtime) => {
			clearSubmittedText(runtime);
			const arg = command.args.trim();
			const lower = arg.toLowerCase();
			const uiWithWidget = runtime.ctx.ui as unknown as {
				setWidget?: (
					key: string,
					lines: string[] | undefined,
					opts?: { placement?: "aboveEditor" | "belowEditor" },
				) => void;
			};
			if (lower === "off" || lower === "выкл") {
				setTeleprompterState({ enabled: false });
				runtime.ctx.setHookWidget?.("omp-teleprompter", undefined, { placement: "aboveEditor" });
				uiWithWidget.setWidget?.("omp-teleprompter", undefined, { placement: "aboveEditor" });
				runtime.ctx.showStatus("🎙️ Суфлёр / Teleprompter выключен");
				refreshStatusLine(runtime.ctx);
				return;
			}
			if (lower === "clear") {
				setTeleprompterState({ enabled: true, clear: true });
			} else if (!arg || lower === "on") {
				setTeleprompterState({ enabled: true });
			} else {
				await appendTeleprompterUtterance(arg);
			}
			const lines = formatTeleprompterWidgetLines();
			runtime.ctx.setHookWidget?.("omp-teleprompter", lines, { placement: "aboveEditor" });
			uiWithWidget.setWidget?.("omp-teleprompter", lines, { placement: "aboveEditor" });
			runtime.ctx.showStatus(`🎙️ Суфлёр активен (${getTeleprompterState().entries.length}/5 реплик)`);
			refreshStatusLine(runtime.ctx);
		},
	},
	{
		name: "concern",
		aliases: ["consern", "сомнение", "critique"],
		icon: "eye",
		description:
			"🤔 5D Critical Concern Evaluator — evaluates draft across Stakeholder Psychology, f=0 Provenance, Goals W1/W2/K1/P5, 2nd-Order Risks & Brevity Ceiling",
		acpDescription: "Critically evaluate outbound draft or option from all 5 sides and synthesize upgraded text",
		acpInputHint: "[draft text or concern note]",
		inlineHint: "[draft text or concern note]",
		allowArgs: true,
		subcommandOptional: true,
		// Getter: leaders come from the user's coordinator profile, read when the menu is built.
		get subcommands() {
			return concernLeaderSubcommands();
		},
		getTuiAutocompleteDescription: () => "🤔 Concern: 5D разбор со всех сторон + лучший вариант",
		handle: async (command, runtime) => {
			const out = runCoordinatorSlashCommand(`concern ${command.args}`);
			await runtime.output(out);
			return commandConsumed();
		},
		handleTui: (command, runtime) => {
			clearSubmittedText(runtime);
			const report = evaluateDraftConcernAllSides({
				text: command.args.trim() || "Checking cluster status and will update soon.",
				userConcernNote: command.args.trim() || undefined,
			});
			runtime.ctx.showStatus(
				`🤔 Concern · оценка стиля (эвристика, не прогноз исхода): ${Math.round(report.pAcceptBefore * 100)}/100 · ${report.dimensions.filter(d => d.score < 90).length}/5 замечаний${report.upgradedText !== report.originalText ? ` · 💡 Стилевая правка: ${report.upgradedText}` : ""}`,
			);
			runtime.ctx.updateActiveQuestionBanner?.();
			refreshStatusLine(runtime.ctx);
		},
	},
	{
		name: "forecast",
		aliases: ["simulate", "прогноз", "исходы"],
		icon: "stats",
		description: "Decision forecast: options, horizons, value of information (skill://forecast)",
		acpDescription: "Decision forecast: options, horizons, value of information (skill://forecast)",
		acpInputHint: "<situation or decision>",
		inlineHint: "<situation or decision>",
		allowArgs: true,
		getTuiAutocompleteDescription: () => "📈 Прогноз решения: варианты, горизонты, ценность информации",
		handle: async (command, runtime) => {
			const promptText = forecastSkillPrompt(command.args);
			// `AgentSession.prompt()` expands extension, custom and file commands but not
			// `/skill:`; ACP/RPC/print hosts hand the residual prompt straight to it. Build
			// the skill prompt here when the session can resolve the skill, so the turn
			// starts on the skill body rather than on the literal `/skill:forecast` text.
			// `skill-command` consults the builtin registry, which spreads this module's
			// specs at load: defer the reverse edge to call time so importing builtin-modes
			// first never observes BUILTIN_MODE_SLASH_COMMANDS in the import TDZ.
			const { resolveSessionSkillInvocation } = await import("../modes/skill-command");
			const resolved = resolveSessionSkillInvocation(runtime.session, promptText);
			if (!resolved) return { prompt: promptText };
			const built = await buildUserSkillInvocationPrompt(runtime.session, resolved.skills, resolved.parsed);
			const invoked = await runtime.session.promptCustomMessage(
				{
					customType: SKILL_PROMPT_MESSAGE_TYPE,
					content: built.message,
					display: true,
					details: built.details,
					attribution: "user",
				},
				{ streamingBehavior: "steer", queueChipText: promptText },
			);
			if (!invoked) return commandConsumed({ failed: true });
			// ACP's prompt turn owns the event subscription and settles on `consumed`;
			// hold it open across the skill turn (same pairing as `/retry`).
			await runtime.keepTurnOpenUntilIdle?.();
			return commandConsumed({ agentInvoked: true });
		},
		handleTui: (command, runtime) => {
			clearSubmittedText(runtime);
			const promptText = forecastSkillPrompt(command.args);
			// The TUI input controller expands a returned `/skill:` prompt itself.
			return { prompt: promptText };
		},
	},
	{
		name: "plan",
		icon: "plan",
		description: "Toggle plan mode (agent plans before executing)",
		inlineHint: "[prompt]",
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			if (!cfgPlanEnabled.get(runtime.ctx.settings)) return "Plan: disabled in settings";
			if (runtime.ctx.goalModeEnabled || runtime.ctx.goalModePaused) return "Plan: blocked by goal mode";
			if (runtime.ctx.vibeModeEnabled) return "Plan: blocked by vibe mode";
			if (runtime.ctx.multitaskModeEnabled) {
				return runtime.ctx.planModeEnabled ? "Plan: on (Multitask armed)" : "Plan: off (Multitask armed)";
			}
			if (runtime.ctx.planModeEnabled) {
				const planFile = runtime.ctx.planModePlanFilePath;
				return `Plan: on${planFile ? ` (${path.basename(planFile)})` : ""}`;
			}
			return "Plan: off";
		},
		handleTui: async (command, runtime) => {
			await runWithDetachedDraft(command, runtime, () =>
				runtime.ctx.handlePlanModeCommand(command.args || undefined, runtime.input),
			);
		},
	},
	{
		name: "plan-review",
		icon: "plan",
		description: "Re-open the plan review for the latest plan (plan mode only)",
		getTuiAutocompleteDescription: runtime =>
			runtime.ctx.planModeEnabled ? "Plan review: available" : "Plan review: plan mode inactive",
		handleTui: async (_command, runtime) => {
			await runtime.ctx.openPlanReview();
			clearSubmittedText(runtime);
		},
	},
	{
		name: "vibe",
		icon: "wave",
		description: "Toggle vibe mode (direct persistent fast/good worker sessions; read-only toolset)",
		inlineHint: "[prompt]",
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			const { ctx } = runtime;
			if (ctx.vibeModeEnabled) return "Vibe: on";
			if (ctx.planModeEnabled) return "Vibe: blocked by plan mode";
			const goalOn = ctx.goalModeEnabled || ctx.goalModePaused;
			if (goalOn && overlayAdmission("vibe", "goal") === "conflict") return "Vibe: blocked by goal mode";
			const suspended: string[] = [];
			if (ctx.multitaskModeEnabled && overlayAdmission("vibe", "multitask") === "suspend") {
				suspended.push("Multitask");
			}
			if (ctx.psiModeEnabled && overlayAdmission("vibe", "psi") === "suspend") suspended.push("Psi");
			return suspended.length > 0 ? `Vibe: off (suspends ${suspended.join(" + ")})` : "Vibe: off";
		},
		handleTui: async (command, runtime) => {
			await runWithDetachedDraft(command, runtime, () =>
				runtime.ctx.handleVibeModeCommand(command.args || undefined, runtime.input),
			);
		},
	},
	{
		name: "multitask",
		aliases: ["mt"],
		icon: "agents",
		description: "Toggle multitask mode (orchestrate multiple subagents in parallel)",
		inlineHint: "[prompt|on|off|status|help|steer <message>|fork <work>|blocks <prompt>|rsi <prompt>|build]",
		allowArgs: true,
		subcommands: [
			{ name: "on", description: "Enable multitask mode" },
			{ name: "off", description: "Disable multitask mode" },
			{
				name: "status",
				description: "Show what Enter does, running background requests, the limit and the keys",
			},
			{ name: "help", description: "Explain Multitask: Enter, background requests, queueing and the keys" },
			{
				name: "steer",
				description: "Send a message to this session while it works (read at the next action boundary)",
				usage: "<message>",
			},
			{
				name: "blocks",
				description: "Compile prompt into recursive Hoare-Lamport <d>k semantic blocks",
				usage: "<prompt>",
			},
			{
				name: "rsi",
				description:
					"Run Scalable Recursive Self-Improvement (P, Theta, M fixed-point evolution + PCEK VOI grounding) on a prompt",
				usage: "<prompt>",
			},
			{
				name: "fork",
				description: "Start separate work as a background request (same as /bg; --force repeats a running one)",
				usage: "[--force] <work>",
			},
			{ name: "build", description: "Execute the active plan across parallel subagents in multitask mode" },
		],
		getTuiAutocompleteDescription: runtime => {
			const { ctx } = runtime;
			if (!cfgMultitaskEnabled.get(ctx.settings)) return "Multitask: disabled in settings";
			if (ctx.multitaskModeSuspended) return "Multitask: suspended by vibe";
			if (ctx.planModeEnabled) {
				return ctx.multitaskModeEnabled ? "Multitask: on (with Plan)" : "Multitask: off (arm for Plan)";
			}
			if (ctx.multitaskModeEnabled) {
				return ctx.goalModeEnabled || ctx.goalModePaused ? "Multitask: on (with Goal)" : "Multitask: on";
			}
			if (ctx.vibeModeEnabled && overlayAdmission("vibe", "multitask") === "suspend") {
				return "Multitask: blocked by vibe mode";
			}
			return "Multitask: off";
		},
		handleTui: async (command, runtime) => {
			await runWithDetachedDraft(command, runtime, () =>
				runtime.ctx.handleMultitaskModeCommand(command.args || undefined, runtime.input),
			);
		},
	},
	{
		name: "psi",
		aliases: ["foresight"],
		icon: "psi",
		description: "Toggle Ψ (Psi) probabilistic scenario & causal foresight mode",
		inlineHint:
			"[prompt|on|off|status|simulate <query>|whatif <do(X=x)>|hypothesize <claim=prob>|gather|paths|commit|benchmark]",
		allowArgs: true,
		subcommands: [...PSI_SUBCOMMANDS],
		getTuiAutocompleteDescription: runtime => {
			if (!cfgPsiEnabled.get(runtime.ctx.settings)) return "Psi: disabled in settings";
			if (runtime.ctx.psiModeSuspended) return "Psi: suspended by vibe";
			if (runtime.ctx.vibeModeEnabled && overlayAdmission("vibe", "psi") === "suspend") {
				return "Psi: blocked by vibe mode";
			}
			if (runtime.ctx.psiModeEnabled) {
				if (runtime.ctx.planModeEnabled && runtime.ctx.multitaskModeEnabled) {
					return "Psi: on (with Plan + Multitask)";
				}
				if (runtime.ctx.planModeEnabled) return "Psi: on (with Plan)";
				if (runtime.ctx.goalModeEnabled || runtime.ctx.goalModePaused) return "Psi: on (with Goal)";
				if (runtime.ctx.multitaskModeEnabled) return "Psi: on (with Multitask)";
				return "Psi: on";
			}
			return "Psi: off";
		},
		handleTui: async (command, runtime) => {
			await runWithDetachedDraft(command, runtime, () =>
				runtime.ctx.handlePsiModeCommand(command.args || undefined, runtime.input),
			);
		},
	},
	{
		name: "goal",
		icon: "goal",
		description: "Toggle goal mode (persistent autonomous objective for this session)",
		subcommands: [
			{ name: "set", description: "Set or replace the goal", usage: "<objective>" },
			{ name: "show", description: "Show current goal details" },
			{
				name: "checks",
				description: "Show or manage acceptance checks",
				usage: "[set|add <command>|clear|refreeze]",
			},
			{ name: "pause", description: "Pause the current goal" },
			{ name: "resume", description: "Resume a paused goal" },
			{ name: "drop", description: "Drop the current goal" },
			{ name: "budget", description: "Adjust the token budget", usage: "<N|off>" },
		],
		inlineHint: "[objective]",
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			if (!cfgGoalEnabled.get(runtime.ctx.settings)) return "Goal: disabled in settings";
			if (runtime.ctx.planModeEnabled && overlayAdmission("plan", "goal") === "conflict") {
				return "Goal: blocked by plan mode";
			}
			if (runtime.ctx.vibeModeEnabled && overlayAdmission("vibe", "goal") === "conflict") {
				return "Goal: blocked by vibe mode";
			}
			const state = runtime.ctx.session.getGoalModeState();
			return state ? `Goal: ${state.goal.status} (${shortDetail(state.goal.objective)})` : "Goal: off";
		},
		handleTui: async (command, runtime) => {
			await runWithDetachedDraft(command, runtime, () =>
				runtime.ctx.handleGoalModeCommand(command.args || undefined, runtime.input),
			);
		},
	},
	{
		name: "guided-goal",
		icon: "compass",
		description: "Have the agent interview you in chat, then set up goal mode",
		inlineHint: "[rough objective]",
		allowArgs: true,
		handleTui: async (command, runtime) => {
			await runWithDetachedDraft(command, runtime, () =>
				runtime.ctx.handleGuidedGoalCommand(command.args || undefined, runtime.input),
			);
		},
	},
	{
		name: "discuss",
		icon: "question",
		description: "Start interactive co-design discussion (T2 triage + Premise Check + Back/Defer)",
		inlineHint: "[topic]",
		allowArgs: true,
		getTuiAutocompleteDescription: runtime =>
			runtime.ctx.session?.operatorGuard?.discussActive ? "Discuss: on (T2 co-design)" : "Discuss: off",
		handle: async (command, runtime) => {
			const res = await applyDiscussSlashCommand(runtime.session, command.args);
			await runtime.output(res.status);
			return res.prompt ? { prompt: res.prompt } : commandConsumed();
		},
		handleTui: async (command, runtime) => {
			const res = await applyDiscussSlashCommand(runtime.ctx.session, command.args);
			runtime.ctx.showStatus(res.status);
			if (runtime.ctx.statusLine) refreshStatusLine(runtime.ctx);
			clearSubmittedText(runtime);
			if (res.prompt) return { prompt: res.prompt };
		},
	},
	{
		name: "loop",
		icon: "loop",
		get description() {
			return `Toggle loop mode. While enabled, the next prompt you send re-submits after every yield. Bound it with a count/duration, or gate it with \`--until '<cmd>'\` / \`--while '<cmd>'\` — the command's exit status decides whether the next iteration runs. ${formatKeyHint("escape")} suspends the ongoing loop; /loop again to disable.`;
		},
		inlineHint: "[count|duration] [--while|--until '<cmd>'] [prompt]",
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			if (!runtime.ctx.loopModeEnabled) return "Loop: off";
			if (runtime.ctx.loopModePaused) return "Loop: paused";
			const bounds = [
				runtime.ctx.loopLimit ? describeLoopLimitRuntime(runtime.ctx.loopLimit) : undefined,
				runtime.ctx.loopCondition ? describeLoopCondition(runtime.ctx.loopCondition) : undefined,
			].filter((part): part is string => part !== undefined);
			if (bounds.length > 0) return `Loop: on (${bounds.join(", ")})`;
			if (runtime.ctx.loopPrompt) return "Loop: on (repeating prompt)";
			return "Loop: on (waiting for next prompt)";
		},
		handleTui: async (command, runtime) => {
			const prompt = await runtime.ctx.handleLoopCommand(command.args);
			clearSubmittedText(runtime);
			// Surface any inline prompt so the dispatcher returns it and the normal
			// submit flow runs the first loop iteration (recording it as the loop prompt).
			if (prompt) return { prompt };
		},
	},
	{
		name: "queue",
		icon: "inbox",
		description: "Queue a message for after the agent yields",
		inlineHint: "<message>",
		allowArgs: true,
		handleTui: async (command, runtime) => {
			await runtime.ctx.handleQueueCommand(
				command.args,
				runtime.draftDetached ? { ...runtime.input, text: command.text } : undefined,
			);
		},
	},
	{
		name: "model",
		aliases: ["models"],
		icon: "model",
		description: "Switch model for this session",
		acpDescription: "Show current model selection",
		getTuiAutocompleteDescription: runtime => {
			const model = runtime.ctx.viewSession.model;
			return model ? `Model: ${model.provider}/${model.id}` : "Model: none selected";
		},
		handle: async (command, runtime) => {
			if (command.args) {
				const selector = command.args.trim();
				const resolved = resolveSessionModelSelector(selector, runtime.session, runtime.settings);
				const match = resolved.model;
				if (!match) {
					return usage(
						`Unknown model: ${selector}. Use ACP \`session/setModel\` for picker-driven selection or list available models with /model.`,
						runtime,
					);
				}
				try {
					await runtime.session.setModel(match);
					if (resolved.thinkingLevel !== undefined) runtime.session.setThinkingLevel(resolved.thinkingLevel);
					await runtime.output(`Model set to ${match.provider}/${match.id}.`);
					await runtime.notifyTitleChanged?.();
					await runtime.notifyConfigChanged?.();
					return commandConsumed();
				} catch (err) {
					return usage(`Failed to set model: ${errorMessage(err)}`, runtime);
				}
			}

			const model = runtime.session.model;
			await runtime.output(
				model ? `Current model: ${model.provider}/${model.id}` : "No model is currently selected.",
			);
			return commandConsumed();
		},
		handleTui: (_command, runtime) => {
			runtime.ctx.showModelSelector();
			clearSubmittedText(runtime);
		},
	},
	{
		name: "switch",
		icon: "swap",
		get description() {
			return `Switch model for this session (same as ${formatKeyHint("alt+p")}); accepts fuzzy ids, provider/id, @role, :level`;
		},
		acpDescription: "Switch model for this session only",
		acpInputHint: "[model]",
		inlineHint: "[model]",
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			const model = runtime.ctx.viewSession.model;
			return model ? `Model: ${model.provider}/${model.id}` : "Model: none selected";
		},
		handle: async (command, runtime) => {
			const selector = command.args.trim();
			if (!selector) {
				const model = runtime.session.model;
				await runtime.output(
					model ? `Current model: ${model.provider}/${model.id}` : "No model is currently selected.",
				);
				return commandConsumed();
			}
			const resolved = resolveSessionModelSelector(selector, runtime.session, runtime.settings);
			if (!resolved.model) return usage(`Unknown model: ${selector}`, runtime);
			try {
				await runtime.session.setModelTemporary(resolved.model, resolved.thinkingLevel);
				await runtime.output(`Session-only model: ${formatModelString(resolved.model)}.`);
				await runtime.notifyTitleChanged?.();
				await runtime.notifyConfigChanged?.();
				return commandConsumed();
			} catch (err) {
				return usage(`Failed to switch model: ${errorMessage(err)}`, runtime);
			}
		},
		handleTui: async (command, runtime) => {
			clearSubmittedText(runtime);
			const selector = command.args.trim();
			if (!selector) {
				runtime.ctx.showModelSelector({ temporaryOnly: true });
				return;
			}
			const resolved = resolveSessionModelSelector(selector, runtime.ctx.session, runtime.ctx.settings);
			if (!resolved.model) {
				runtime.ctx.showError(`Unknown model: ${selector}`);
				return;
			}
			if (resolved.warning) runtime.ctx.showStatus(resolved.warning);
			await runtime.ctx.switchSessionModel(resolved.model, resolved.thinkingLevel);
		},
	},
	{
		name: "fast",
		icon: "fast",
		description:
			"Toggle fast service (OpenAI service_tier=priority or ultrafast, Anthropic speed=fast, Google priority)",
		acpDescription: "Toggle fast mode",
		acpInputHint: "[on|ultra|off|status]",
		subcommands: [
			{ name: "on", description: "Enable fast mode (priority tier)" },
			{ name: "ultra", description: "Enable Ultrafast (OpenAI API, or Codex and relay models that offer it)" },
			{ name: "off", description: "Disable fast mode" },
			{ name: "status", description: "Show fast mode status" },
		],
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => `Fast: ${formatFastModeStatus(runtime.ctx.session)}`,
		handle: async (command, runtime) => {
			const message = runFastCommand(command.args.trim().toLowerCase(), runtime.session);
			if (message === undefined) return usage(FAST_USAGE, runtime);
			await runtime.output(message);
			return commandConsumed();
		},
		handleTui: (command, runtime) => {
			const message = runFastCommand(command.args.trim().toLowerCase(), runtime.ctx.session);
			refreshStatusLine(runtime.ctx);
			runtime.ctx.showStatus(message ?? FAST_USAGE);
			clearSubmittedText(runtime);
		},
	},
	{
		name: "slow",
		icon: "fast",
		description:
			"Toggle slow mode: flex tier on OpenAI/Google; on Anthropic, continue at low priority after the Claude session limit",
		acpDescription: "Toggle slow mode",
		acpInputHint: "[on|off|status]",
		subcommands: [
			{ name: "on", description: "Flex tier, or Anthropic low priority at the session limit (auto)" },
			{ name: "off", description: "Standard service; stop Anthropic low priority" },
			{ name: "status", description: "Show slow mode status" },
		],
		allowArgs: true,
		getTuiAutocompleteDescription: runtime =>
			runtime.ctx.session.isSlowModeEnabled() ? "Slow mode: on" : "Slow mode: off",
		handle: async (command, runtime) => {
			const message = runSlowCommand(command.args.trim().toLowerCase(), runtime.session);
			if (message === undefined) return usage("Usage: /slow [on|off|status]", runtime);
			await runtime.output(message);
			return commandConsumed();
		},
		handleTui: (command, runtime) => {
			const message = runSlowCommand(command.args.trim().toLowerCase(), runtime.ctx.session);
			refreshStatusLine(runtime.ctx);
			runtime.ctx.showStatus(message ?? "Usage: /slow [on|off|status]");
			clearSubmittedText(runtime);
		},
	},
	{
		name: "skillful",
		icon: "compass",
		description: "Toggle listing available skills in the system prompt (session only)",
		acpDescription: "Toggle skill listing",
		acpInputHint: "[on|off|status]",
		subcommands: [
			{ name: "on", description: "List skills in the prompt for this session" },
			{ name: "off", description: "Omit the skills listing for this session" },
			{ name: "status", description: "Show skill listing status" },
		],
		allowArgs: true,
		getTuiAutocompleteDescription: runtime =>
			`Skill listing: ${cfgSkillful.get(runtime.ctx.session.settings) ? "on" : "off"}`,
		handle: async (command, runtime) => {
			const arg = command.args.trim().toLowerCase();
			if (arg === "status") {
				await runtime.output(
					`Skill listing: ${cfgSkillful.get(runtime.session.settings) ? "on" : "off"} (session override; default from the skillful setting).`,
				);
				return commandConsumed();
			}
			if (!arg || arg === "toggle" || arg === "on" || arg === "off") {
				const enabled =
					arg === "on"
						? await runtime.session.setSkillful(true)
						: arg === "off"
							? await runtime.session.setSkillful(false)
							: await runtime.session.toggleSkillful();
				await runtime.output(`Skill listing ${enabled ? "enabled" : "disabled"} for this session.`);
				return commandConsumed();
			}
			return usage("Usage: /skillful [on|off|status]", runtime);
		},
		handleTui: async (command, runtime) => {
			const arg = command.args.trim().toLowerCase();
			if (arg === "status") {
				runtime.ctx.showStatus(`Skill listing: ${cfgSkillful.get(runtime.ctx.session.settings) ? "on" : "off"}.`);
				clearSubmittedText(runtime);
				return;
			}
			if (!arg || arg === "toggle" || arg === "on" || arg === "off") {
				const enabled =
					arg === "on"
						? await runtime.ctx.session.setSkillful(true)
						: arg === "off"
							? await runtime.ctx.session.setSkillful(false)
							: await runtime.ctx.session.toggleSkillful();
				runtime.ctx.showStatus(`Skill listing ${enabled ? "enabled" : "disabled"} for this session.`);
				clearSubmittedText(runtime);
				return;
			}
			runtime.ctx.showStatus("Usage: /skillful [on|off|status]");
			clearSubmittedText(runtime);
		},
	},
	{
		name: "extended-context",
		icon: "expand",
		description: "Toggle extended context windows",
		acpDescription: "Toggle extended context",
		acpInputHint: "[on|off|status]",
		subcommands: [
			{ name: "on", description: "Enable larger context windows" },
			{ name: "off", description: "Use default or standard-pricing context windows" },
			{ name: "status", description: "Show extended context status" },
		],
		allowArgs: true,
		getTuiAutocompleteDescription: runtime =>
			`Extended context: ${formatExtendedContextStatus(runtime.ctx.settings)}`,
		handle: async (command, runtime) => {
			const output = applyExtendedContextCommand(runtime.settings, command.args);
			if (!output) return usage("Usage: /extended-context [on|off|status]", runtime);
			await runtime.output(output);
			return commandConsumed();
		},
		handleTui: (command, runtime) => {
			const output = applyExtendedContextCommand(runtime.ctx.settings, command.args);
			refreshStatusLine(runtime.ctx);
			runtime.ctx.showStatus(output ?? "Usage: /extended-context [on|off|status]");
			clearSubmittedText(runtime);
		},
	},
	{
		name: "computer",
		icon: "computer",
		description: "Toggle the native computer-use eval prelude for this session",
		acpDescription: "Toggle computer use",
		acpInputHint: "[on|off|status]",
		subcommands: [
			{ name: "on", description: "Enable computer use for this session" },
			{ name: "off", description: "Disable computer use for this session" },
			{ name: "status", description: "Show computer use status" },
		],
		allowArgs: true,
		getTuiAutocompleteDescription: runtime =>
			`Computer: ${cfgComputerEnabled.get(runtime.ctx.session.settings) ? "on" : "off"}`,
		handle: async (command, runtime) => {
			const arg = command.args.trim().toLowerCase();
			if (arg === "status") {
				await runtime.output(formatComputerUseStatus(runtime.session));
				return commandConsumed();
			}
			if (!arg || arg === "toggle" || arg === "on" || arg === "off") {
				const enable = arg === "off" ? false : arg === "on" || !cfgComputerEnabled.get(runtime.session.settings);
				await runtime.output(applyComputerUseToggle(runtime.session, enable));
				return commandConsumed();
			}
			return usage("Usage: /computer [on|off|status]", runtime);
		},
		handleTui: async (command, runtime) => {
			const arg = command.args.trim().toLowerCase();
			if (arg === "status") {
				runtime.ctx.showStatus(formatComputerUseStatus(runtime.ctx.session));
				clearSubmittedText(runtime);
				return;
			}
			if (!arg || arg === "toggle" || arg === "on" || arg === "off") {
				const enable =
					arg === "off" ? false : arg === "on" || !cfgComputerEnabled.get(runtime.ctx.session.settings);
				runtime.ctx.showStatus(applyComputerUseToggle(runtime.ctx.session, enable));
				clearSubmittedText(runtime);
				return;
			}
			runtime.ctx.showStatus("Usage: /computer [on|off|status]");
			clearSubmittedText(runtime);
		},
	},
	{
		name: "ratchet",
		icon: "loop",
		description: "Build (or reuse) an eval for an LLM flow, then hillclimb it unattended",
		inlineHint: "[flow and goal]",
		allowArgs: true,
		handle: (command, runtime) => {
			const armed = prepareRatchet(runtime.session, command.args);
			if ("error" in armed) return usage(armed.error, runtime);
			return { prompt: armed.kickoff };
		},
		handleTui: async (command, runtime) => {
			const { session } = runtime.ctx;
			const armed = prepareRatchet(session, command.args);
			clearSubmittedText(runtime);
			if ("error" in armed) {
				runtime.ctx.showWarning(armed.error);
				return;
			}
			// Same delivery as /guided-goal: the kickoff is a hidden developer message queued behind
			// any in-flight run; the agent's batched `ask` is the first thing the user sees.
			const images = runtime.input?.images?.length ? runtime.input.images : undefined;
			if (session.isStreaming) {
				await session.followUp(armed.kickoff, images, { synthetic: true });
				return;
			}
			try {
				await session.prompt(armed.kickoff, images ? { synthetic: true, images } : { synthetic: true });
			} catch (error) {
				if (!(error instanceof AgentBusyError)) throw error;
				await session.followUp(armed.kickoff, images, { synthetic: true });
			}
		},
	},
	{
		name: "prewalk",
		icon: "prewalk",
		description: "Arm, restart, or cancel a one-shot model handoff",
		allowArgs: true,
		acpDescription: "Arm, restart, or cancel prewalk",
		acpInputHint: "[into] | restart [from] [into] | off",
		subcommands: [
			{
				name: "restart",
				description: "Return to the planning model and re-arm the handoff (default prewalk.from → prewalk.into)",
				usage: "[from] [into]",
			},
			{ name: "off", description: "Cancel this session's handoff without changing the active model" },
		],
		handle: async (command, runtime) => {
			const [verb, ...rest] = command.args.trim().split(/\s+/).filter(Boolean);
			const keyword = verb?.toLowerCase();
			const restart = keyword === "restart";
			const args = restart || keyword === "off" ? rest : verb ? [verb, ...rest] : [];
			if (args.length > (restart ? 2 : keyword === "off" ? 0 : 1)) {
				return usage("Usage: /prewalk [into] | restart [from] [into] | off", runtime);
			}
			if (keyword === "off") {
				const armed = runtime.session.getPrewalkState() !== undefined;
				runtime.session.disarmPrewalk();
				await runtime.output(
					armed
						? "Prewalk off: canceled this session's pending handoff; keeping the active model."
						: "Prewalk already off for this session; keeping the active model.",
				);
				return commandConsumed();
			}
			const into = (restart ? args[1] : args[0]) ?? cfgPrewalkInto.get(runtime.settings);
			const target = resolveSessionModelSelector(into, runtime.session, runtime.settings);
			if (target.error || !target.model) {
				return usage(target.error ?? `Model "${into}" not found`, runtime);
			}
			if (!runtime.session.modelRegistry.hasConfiguredAuth(target.model)) {
				return usage(`No API key for ${target.model.provider}/${target.model.id}`, runtime);
			}
			const targetLabel = `${into} (${target.model.provider}/${target.model.id})`;
			if (restart) {
				const from = args[0] ?? cfgPrewalkFrom.get(runtime.settings);
				const source = resolveSessionModelSelector(from, runtime.session, runtime.settings);
				if (source.error || !source.model) {
					return usage(source.error ?? `Model "${from}" not found`, runtime);
				}
				if (!runtime.session.modelRegistry.hasConfiguredAuth(source.model)) {
					return usage(`No API key for ${source.model.provider}/${source.model.id}`, runtime);
				}
				const result = await runtime.session.restartPrewalk(
					source.model,
					source.thinkingLevel,
					target.model,
					target.thinkingLevel,
				);
				if (result === "rejected") return commandConsumed();
				const sourceLabel = `${from} (${source.model.provider}/${source.model.id})`;
				await runtime.output(
					result === "armed"
						? `Prewalk restarted: using ${sourceLabel} for planning, then switching to ${targetLabel} at the next edit/write (todo-gated).`
						: `Prewalk reset: using ${sourceLabel}; ${into} resolves to the same model and thinking level, so no handoff was armed.`,
				);
				return commandConsumed();
			}
			const armed = runtime.session.armPrewalk(target.model, target.thinkingLevel);
			if (armed) {
				await runtime.output(
					`Prewalk on: switching to ${target.model.provider}/${target.model.id} at the next edit/write (todo-gated).`,
				);
			}
			return commandConsumed();
		},
	},
	{
		name: "modelpreset",
		icon: "model",
		description: "Save, inspect and switch model execution presets",
		acpDescription: "Manage model presets",
		acpInputHint: "[list|show|save|switch|delete] [name]",
		inlineHint: "[save|switch|show|delete|list] [name]",
		subcommands: [
			{ name: "list", description: "List saved presets" },
			{ name: "show", description: "Read the effective captured profile or a named preset", usage: "[name]" },
			{ name: "save", description: "Save the current roles, thinking and execution policy", usage: "<name>" },
			{ name: "switch", description: "Apply a saved preset", usage: "<name>" },
			{ name: "delete", description: "Delete a saved preset", usage: "<name>" },
		],
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			const count = getModelPresetNames(runtime.ctx.settings).length;
			return count > 0 ? `Presets: ${count} saved` : "Presets: none saved";
		},
		handle: async (command, runtime) => {
			const outcome = await runPresetsCommand(command.args, runtime.settings, runtime.session);
			if (outcome.usage) return usage(outcome.message, runtime);
			await runtime.output(outcome.message);
			if (outcome.switched) await runtime.notifyTitleChanged?.();
			if (outcome.changedConfig) await runtime.notifyConfigChanged?.();
			return commandConsumed();
		},
		handleTui: async (command, runtime) => {
			clearSubmittedText(runtime);
			const { ctx } = runtime;
			let args = command.args;
			if (!args.trim()) {
				const names = getModelPresetNames(ctx.settings);
				if (names.length === 0) {
					ctx.showStatus(NO_PRESETS_MESSAGE);
					return;
				}
				const picked = await ctx.showHookSelector("Switch to model preset", names);
				if (picked === undefined) return;
				args = `switch ${picked}`;
			}
			const outcome = await runPresetsCommand(args, ctx.settings, ctx.session);
			if (outcome.switched) {
				ctx.statusLine.invalidate();
				ctx.updateEditorBorderColor();
			}
			if (outcome.failed || outcome.usage) ctx.showWarning(outcome.message);
			else ctx.showStatus(outcome.message);
			ctx.ui.requestRender();
		},
	},
	{
		name: "effort",
		icon: "gauge",
		get description() {
			return `Set reasoning effort (thinking level, intelligence) for this session; ${formatKeyHint("shift+tab")} cycles levels`;
		},
		acpDescription: "Set or show reasoning effort (thinking level, intelligence)",
		acpInputHint: "[level]",
		inlineHint: "[level]",
		allowArgs: true,
		subcommands: CLI_THINKING_LEVELS.map(level => ({
			name: level,
			description: getConfiguredThinkingLevelMetadata(level).description,
		})),
		getTuiAutocompleteDescription: runtime =>
			`Thinking: ${runtime.ctx.viewSession.configuredThinkingLevel() ?? "model default"}`,
		handle: async (command, runtime) => {
			const session = runtime.session;
			if (!command.args.trim()) {
				await runtime.output(
					session.model?.reasoning
						? `Thinking: ${session.configuredThinkingLevel() ?? "model default"}\nAvailable: ${session.getAvailableEffortSelectors().join(", ")}`
						: noThinkingMessage(session),
				);
				return commandConsumed();
			}
			const resolved = resolveThinkingArgument(session, command.args);
			if ("error" in resolved) return usage(resolved.error, runtime);
			session.setThinkingLevel(resolved.level);
			await runtime.output(`Thinking set to ${resolved.level}.`);
			// `setThinkingLevel` emits `thinking_level_changed`, which hosts with a
			// session-lifetime subscription (ACP) already turn into a config push.
			await runtime.notifyConfigChanged?.({ handledBySessionEvent: true });
			return commandConsumed();
		},
		handleTui: (command, runtime) => {
			clearSubmittedText(runtime);
			const { ctx } = runtime;
			const session = ctx.viewSession;
			if (!command.args.trim()) {
				if (session.model?.reasoning) ctx.showThinkingSelector();
				else ctx.showStatus(noThinkingMessage(session));
				return;
			}
			const resolved = resolveThinkingArgument(session, command.args);
			if ("error" in resolved) {
				ctx.showError(resolved.error);
				return;
			}
			// thinking_level_changed refreshes the status line and editor border.
			session.setThinkingLevel(resolved.level);
			ctx.showStatus(`Thinking set to ${resolved.level}.`);
		},
	},
];

const PRESETS_USAGE = "Usage: /modelpreset [list | show [name] | save <name> | switch <name> | delete <name>]";
const NO_PRESETS_MESSAGE = "No model presets saved. Use /modelpreset save <name> to create one.";

interface PresetsCommandOutcome {
	message: string;
	usage?: boolean;
	failed?: boolean;
	switched?: boolean;
	changedConfig?: boolean;
}

/** Shared by the ACP and TUI handlers of `/modelpreset`; `args` is everything after the command name. */
async function runPresetsCommand(
	args: string,
	settings: Settings,
	session: ModelPresetSession,
): Promise<PresetsCommandOutcome> {
	const [sub = "list", ...rest] = args.trim().split(/\s+/).filter(Boolean);
	const name = rest.join(" ");
	switch (sub) {
		case "show": {
			if (!name) return { message: modelPresetReadback(settings, session) };
			const lookup = getModelPreset(settings, name);
			return lookup.kind === "found"
				? { message: JSON.stringify(lookup.preset, null, 2) }
				: { message: lookup.kind === "missing" ? `Preset not found: ${name}` : lookup.reason, failed: true };
		}
		case "list": {
			const names = getModelPresetNames(settings);
			return {
				message:
					names.length > 0
						? `Model presets: ${names
								.map(name => {
									const preset = getModelPreset(settings, name);
									return preset.kind === "found" && preset.preset.availability
										? `${name} (unavailable: ${preset.preset.availability.reason})`
										: name;
								})
								.join(", ")}`
						: NO_PRESETS_MESSAGE,
			};
		}
		case "save": {
			if (!name) return { message: "Usage: /modelpreset save <name>", usage: true };
			if (!isValidModelPresetName(name)) {
				return {
					message: `Invalid preset name "${name}": use a letter, then letters, digits, - or _`,
					usage: true,
				};
			}
			saveModelPreset(settings, name);
			return { message: modelPresetSavedMessage(settings, name), changedConfig: true };
		}
		case "switch": {
			if (!name) return { message: "Usage: /modelpreset switch <name>", usage: true };
			const result = await applyModelPreset(settings, session, name);
			const message = formatModelPresetSwitch(name, result);
			const wroteRoles = result.kind === "switched" || result.kind === "failed";
			return {
				message,
				failed: !isCleanModelPresetSwitch(result),
				switched: result.kind === "switched",
				changedConfig: wroteRoles,
			};
		}
		case "delete": {
			if (!name) return { message: "Usage: /modelpreset delete <name>", usage: true };
			const result = deleteModelPreset(settings, name);
			if (result === "deleted") return { message: `Deleted model preset "${name}"`, changedConfig: true };
			if (result === "project") {
				return {
					message: `Preset "${name}" is defined by a project or --config file; remove it there`,
					failed: true,
				};
			}
			return { message: `Preset not found: ${name}`, failed: true };
		}
		default:
			return { message: PRESETS_USAGE, usage: true };
	}
}
