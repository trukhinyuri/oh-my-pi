// Coordinator Ready-Card Pipeline (`packages/coding-agent/src/coordinator-mode/pipeline.ts`)
// Implements:
// 1. Zero-LLM first question (`/coordinator [domain]`): load state.json + cards, rank via
//    `rankCoordinatorQueueGcMu`, pick highest-ranked presentable card (`## Экран` + `.ask.json`),
//    render screen into chat + session context, and immediately mount the decision dialog.
// 2. Lookahead (K=2, <=3 concurrent, dedupe per item, stale-first) via code-level subagent
//    (`runStructuredSubagent` + `AsyncJobManager`), never writing `state.json` or acting outward.
// 3. Non-blocking decision handoff: log decision via `metrics.py log-decision` + telemetry,
//    dispatch concise execution prompt to main LLM, and immediately present the next ready item.
// 4. Non-preemptive dialog queue integration.
// 5. Post-dialog background startup checks (`metrics.py snapshot`, `collectors.py check`,
//    `watch.py check`, `signals.py pending --json --limit 30`) with one-line summary.

import * as childProcess from "node:child_process";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { AgentBusyError } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { ExtensionAskDialogQuestion, ExtensionAskDialogResult } from "@oh-my-pi/pi-tui/overlays/ask-dialog";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import { MAIN_AGENT_ID } from "../registry/agent-registry";
import { resolveExecutablePath } from "../subprocess/executable-path";
import type { ToolSession } from "../tools";
import {
	reserveStructuredSubagentId,
	runStructuredSubagent,
	type StructuredSubagentResult,
} from "../task/structured-subagent";
import {
	type CoordinatorCardRecord,
	type CoordinatorQueueStateLoadResult,
	loadCoordinatorCardRecord,
	loadCoordinatorQueueAndCards,
	parseIsoTimestampMs,
	type RankedCoordinatorItemWithCard,
	resolveCoordinatorStateDir,
} from "./card-store";
import type { CoordinatorDomain } from "./coordinator-engine";
import {
	BYPASS_COORDINATOR_DIALOG_QUEUE,
	getCoordinatorDialogQueue,
	isSelfSendAnswerText,
	type NonPreemptiveDialogQueue,
} from "./dialog-queue";
import { reconcileCoordinatorObservedOutcomes } from "./outcome-calibration";
import { loadCoordinatorProfile } from "./profile";
import { getCoordinatorProductMetrics, recordCoordinatorMetricEvent } from "./telemetry";

const execFileAsync = promisify(childProcess.execFile);

export const DEFAULT_LOOKAHEAD_K = 2;
export const DEFAULT_MAX_CONCURRENT_PREPS = 3;
/** One hook run per candidate screen; the hook is a local script, 15 s is already pathological. */
export const DEFAULT_DECISION_SCREEN_TIMEOUT_MS = 15_000;
/** How many structurally ready cards go through the hook at once before the first accepted one is shown. */
const DECISION_SCREEN_CANDIDATES = 5;
/** A gate verdict describes one exact pair of files; 5 minutes keeps a slow card from re-running the hook per loop. */
const DECISION_SCREEN_VERDICT_TTL_MS = 5 * 60_000;

/**
 * Awaits a preparation result. Without `timeoutMs` the wait ends only when the preparations
 * themselves settle: aborting them at a fixed deadline threw away finished work (telemetry
 * showed preparations taking up to 97.7 s against a 30 s deadline).
 */
async function withinPreparationDeadline<T>(promise: Promise<T>, timeoutMs?: number): Promise<T | undefined> {
	if (timeoutMs === undefined) return promise;
	const deadline = Promise.withResolvers<undefined>();
	const timer = setTimeout(() => deadline.resolve(undefined), timeoutMs);
	try {
		return await Promise.race([promise, deadline.promise]);
	} finally {
		clearTimeout(timer);
	}
}

export interface CoordinatorPrepStructuredOutput {
	status: "ready" | "blocked";
	card_path: string;
	ask_path: string;
	delta_for_writer: Record<string, unknown>;
	blocked_reason: string | null;
}

export const COORDINATOR_PREP_OUTPUT_SCHEMA = {
	type: "object",
	additionalProperties: false,
	required: ["status", "card_path", "ask_path", "delta_for_writer", "blocked_reason"],
	properties: {
		status: {
			type: "string",
			enum: ["ready", "blocked"],
		},
		card_path: {
			type: "string",
			minLength: 1,
		},
		ask_path: {
			type: "string",
			minLength: 1,
		},
		delta_for_writer: {
			type: "object",
		},
		blocked_reason: {
			type: ["string", "null"],
		},
	},
} as const;

export type CoordinatorDecisionChoice = "A" | "B" | "C" | "other" | "unclear";

export interface CoordinatorParsedAnswer {
	cancelled: boolean;
	choice: CoordinatorDecisionChoice;
	chosenLabel?: string;
	customText?: string;
	note?: string;
	isSelfSend: boolean;
}

export interface CoordinatorDecisionExecutionInput {
	itemId: string;
	title: string;
	choice: CoordinatorDecisionChoice;
	chosenLabel?: string;
	customText?: string;
	note?: string;
	shownAtIso: string;
	answeredAtIso: string;
	decisionSeconds: number;
	cardPath: string;
	draftPath?: string;
	target?: string;
	recipient?: string;
	/** Agent dir whose coordinator profile names the user in the prompt. */
	agentDir?: string;
}

export type CoordinatorPrepPriorityKind = "shown_stale_refresh" | "lookahead_stale" | "lookahead_missing";

export interface CoordinatorPrepJobRequest {
	item: RankedCoordinatorItemWithCard;
	priorityKind: CoordinatorPrepPriorityKind;
	brief: string;
	stateDir: string;
	agentDir?: string;
	signal?: AbortSignal;
}

export type CoordinatorPrepRunner = (request: CoordinatorPrepJobRequest) => Promise<CoordinatorPrepStructuredOutput>;

export interface BackgroundChecksSummary {
	summaryLine: string;
	staleCollectors: string[];
	newWatchReplies: number;
	totalWatchPending: number;
	urgentSignals: number;
	totalSignals: number;
	snapshotOk: boolean;
	durationsMs: {
		collectorsCheckMs: number;
		watchCheckMs: number;
		signalsPendingMs: number;
		metricsSnapshotMs: number;
	};
}

export function isLookaheadEnabled(explicitOption?: boolean): boolean {
	if (explicitOption !== undefined) return explicitOption;
	const raw = (process.env.OMP_COORDINATOR_LOOKAHEAD ?? "").trim().toLowerCase();
	if (raw === "0" || raw === "false" || raw === "off" || raw === "no") {
		return false;
	}
	return true;
}

export function formatCoordinatorPrepEta(prepDurationMsP50: number | null): string {
	if (prepDurationMsP50 === null || !Number.isFinite(prepDurationMsP50) || prepDurationMsP50 <= 0) {
		return "нет замеров";
	}
	const sec = Math.max(1, Math.round(prepDurationMsP50 / 1000));
	return `~${sec} с (p50 ${Math.round(prepDurationMsP50)} мс)`;
}

/** Size of the terminal the decision screen is drawn in; unknown when stdout is not a TTY. */
function decisionTerminalSize(): { rows: number; cols: number } | undefined {
	return process.stdout.rows && process.stdout.columns
		? { rows: process.stdout.rows, cols: process.stdout.columns }
		: undefined;
}

export function buildCoordinatorPrepBrief(
	item: RankedCoordinatorItemWithCard,
	stateDir: string,
	agentDir?: string,
): string {
	const baseAgentDir = agentDir?.trim() ? path.resolve(agentDir.trim()) : getAgentDir();
	const templatePath = path.join(baseAgentDir, "skills", "coordinator", "references", "brief-template.md");
	// The template is the one place that defines the screen's format, limits and checks.
	const templateRef = fsSync.existsSync(templatePath)
		? templatePath
		: "skill://coordinator/references/brief-template.md";
	const hookPath = path.join(baseAgentDir, "hooks", "pre", "ask-guard.ts");
	// The subagent checks its screen against the terminal size the pipeline's own gate will use.
	const term = decisionTerminalSize();
	const termEnv = term ? `ASK_GUARD_TERM=${term.rows}x${term.cols} ` : "";

	const cardsDir = path.join(stateDir, "cards");
	const cardPath = path.join(cardsDir, `${item.id}.md`);
	const askPath = path.join(cardsDir, `${item.id}.ask.json`);
	const draftsDir = path.join(path.dirname(stateDir), "send-drafts");
	const draftPath = path.join(draftsDir, `${item.id}.md`);
	const refreshNote =
		item.card.exists && item.card.isStale
			? `Карточка ${cardPath} старше 60 минут (last_verified_at=${item.last_verified_at ?? "нет"}): выполни дельта-чтение в системе-владельце и обнови экран до текущего состояния.`
			: `Собери карточку с нуля по первоисточникам.`;

	return [
		`# Target`,
		`Пункт \`${item.id}\` · область \`${item.normalizedDomain}\` · приоритет \`${item.priority ?? "P1"}\` · получатель \`${item.recipient ?? "—"}\` · цель \`${item.goal_id ?? "W1"}\`.`,
		`Заголовок: ${item.title}`,
		`Объект/канал: ${item.target ?? "—"} (${item.channel ?? "—"})`,
		`Текущий вопрос: ${item.decision_ask ?? item.title}`,
		`Известные факты: ${item.evidence_summary ?? item.situation ?? "требуется проверка первоисточника"}`,
		refreshNote,
		"",
		`# Change`,
		`1. Прочитай \`${templateRef}\` и выполни раздел "Шаблон" для этого пункта; формат, лимиты и проверки экрана — только оттуда и из \`skill://coordinator/references/card-v2.md\`, \`skill://coordinator/references/decision-screen.md\`.`,
		`2. Проверь живое состояние в системе-владельце (только чтение; история >48 ч — skill://corp-archive). Запиши карточку \`${cardPath}\` (во frontmatter — \`sources_read_at: <ISO-время последнего живого чтения>\`: по нему карточка считается свежей 60 минут и в следующем запуске), окно выбора \`${askPath}\` (один объект-селектор с \`"id": "coord-${item.id}"\`) и, если есть внешний ответ, черновик \`${draftPath}\`.`,
		`3. Доведи проверку экрана до кода 0: \`COORD_REQUIRE_CONTEXT_PACK=1 ${termEnv}bun ${hookPath} --screen ${cardPath} < ${askPath}\`.`,
		"",
		`# Границы`,
		`Только чтение внешних систем. Ничего не отправлять, не менять \`state.json\`, не вызывать writer-команды \`coord_ctl.py\`.`,
		"",
		`# Acceptance`,
		`Верни structured output JSON со схемой: { status: "ready" | "blocked", card_path: "${cardPath}", ask_path: "${askPath}", delta_for_writer: { "last_verified_at": "<ISO-время последнего живого чтения>" }, blocked_reason: null | "..." }.`,
		`\`status: "ready"\` — только если проверка хука на шаге 3 вернула код 0; иначе \`status: "blocked"\` и причина в \`blocked_reason\`.`,
	]
		.filter(Boolean)
		.join("\n");
}

export type CoordinatorDecisionScreenVerdict =
	| { verdict: "ok" }
	| { verdict: "rejected"; reason: string }
	| { verdict: "unavailable"; reason: string };

const DECISION_SCREEN_TIMEOUT = Symbol("decision-screen-timeout");

/** A refusal reason stays one readable phrase: at most this many findings and characters. */
const HOOK_REJECTION_MAX_FINDINGS = 3;
const HOOK_REJECTION_MAX_CHARS = 300;
/** Refused cards named one by one in a failure message; the rest are counted. */
const GATE_REJECTIONS_NAMED = 3;

/**
 * The hook prints a fixed title and two numbered rules, then one `- окно «id»: <finding>` line per
 * defect, then a fixed closing line. Only the findings say what is wrong with this card; the fixed
 * lines are identical for every refusal. Output of any other shape is summarized by its first lines.
 */
function summarizeHookRejection(stdout: string): string {
	const lines = stdout
		.split(/\r?\n/)
		.map(line => line.trim())
		.filter(Boolean);
	const findings = lines
		.filter(line => line.startsWith("- "))
		.map(line => line.slice(2).replace(/^(?:окно|window) «[^»]*»:\s*/u, ""));
	const source = findings.length > 0 ? findings : lines;
	const shown: string[] = [];
	let length = 0;
	for (const text of source) {
		if (shown.length >= HOOK_REJECTION_MAX_FINDINGS) break;
		if (shown.length > 0 && length + text.length > HOOK_REJECTION_MAX_CHARS) break;
		shown.push(text.length > HOOK_REJECTION_MAX_CHARS ? `${text.slice(0, HOOK_REJECTION_MAX_CHARS - 1)}…` : text);
		length += text.length;
	}
	const omitted = source.length - shown.length;
	return `${shown.join("; ")}${omitted > 0 ? ` (и ещё ${omitted})` : ""}`;
}

/**
 * Screen policy lives in one place — the `ask` guard hook — so the native pipeline asks that hook
 * about exactly the text the user will see instead of keeping a second, drifting copy of the rules.
 * A gate defect never blocks a dialog (the hook itself fails open): a missing hook, a spawn
 * failure or a timeout returns `unavailable`, and the pipeline shows the card and says so once.
 */
export async function checkCoordinatorDecisionScreen(
	card: CoordinatorCardRecord,
	options?: {
		agentDir?: string;
		timeoutMs?: number;
		term?: { rows: number; cols: number };
		/** Hook CLI reads decision packets from `COORD_STATE_DIR`; a temp state dir must not read the live one. */
		stateDir?: string;
	},
): Promise<CoordinatorDecisionScreenVerdict> {
	const agentDir = options?.agentDir?.trim() ? path.resolve(options.agentDir.trim()) : getAgentDir();
	const hookPath = path.join(agentDir, "hooks", "pre", "ask-guard.ts");
	if (!fsSync.existsSync(hookPath)) {
		return { verdict: "unavailable", reason: `нет файла хука ${hookPath}` };
	}
	const [first, ...rest] = card.askQuestions;
	if (!first) {
		return { verdict: "unavailable", reason: "в карточке нет окна выбора для проверки хуком" };
	}
	const term = options?.term ?? decisionTerminalSize();
	const payload = new TextEncoder().encode(
		JSON.stringify({
			// The hook applies the coordinator screen rules to ids with this prefix; the card's
			// single selector is the decision window this gate exists for.
			questions: [{ ...first, id: `coord-${card.itemId}` }, ...rest],
			screenText: card.screenMarkdown,
		}),
	);
	const timeoutMs = options?.timeoutMs ?? DEFAULT_DECISION_SCREEN_TIMEOUT_MS;
	const env: Record<string, string> = { ...Bun.env, BUN_BE_BUN: "1" };
	if (term) env.ASK_GUARD_TERM = `${term.rows}x${term.cols}`;
	if (options?.stateDir?.trim()) env.COORD_STATE_DIR = path.resolve(options.stateDir.trim());

	let killHook: (() => void) | undefined;
	const timeout = Promise.withResolvers<typeof DECISION_SCREEN_TIMEOUT>();
	const timer = setTimeout(() => timeout.resolve(DECISION_SCREEN_TIMEOUT), timeoutMs);
	try {
		const execution = (async () => {
			// Re-enter the running executable with `BUN_BE_BUN=1`: the installed `omp` is a
			// standalone binary that embeds Bun, so there is no `bun` on PATH to rely on.
			const spawned = Bun.spawn([resolveExecutablePath(), hookPath], {
				env,
				stdin: payload,
				stdout: "pipe",
				stderr: "pipe",
				windowsHide: true,
			});
			killHook = () => spawned.kill();
			// Drain both pipes concurrently with exit: a chatty rejection fills the pipe buffer.
			const [exitCode, stdout, stderr] = await Promise.all([
				spawned.exited,
				new Response(spawned.stdout).text(),
				new Response(spawned.stderr).text(),
			]);
			return { exitCode, stdout, stderr };
		})();
		const outcome = await Promise.race([execution, timeout.promise]);
		if (outcome === DECISION_SCREEN_TIMEOUT) {
			killHook?.();
			return { verdict: "unavailable", reason: `хук не ответил за ${timeoutMs} мс` };
		}
		if (outcome.exitCode === 0) return { verdict: "ok" };
		// The hook prints its findings to stdout before exiting 1. Code 1 with nothing on stdout is
		// the runtime's exit code for an uncaught error: a hook defect, not a verdict on the screen.
		const reason = outcome.exitCode === 1 ? summarizeHookRejection(outcome.stdout) : "";
		if (reason) return { verdict: "rejected", reason };
		const stderrLines = outcome.stderr
			.split(/\r?\n/)
			.map(line => line.trim())
			.filter(Boolean);
		const stderrSummary = (stderrLines.find(line => /^error\b/i.test(line)) ?? stderrLines.at(-1) ?? "").slice(
			0,
			200,
		);
		return {
			verdict: "unavailable",
			reason: `хук вышел с кодом ${outcome.exitCode}${stderrSummary ? `: ${stderrSummary}` : ""}`,
		};
	} catch (error) {
		return {
			verdict: "unavailable",
			reason: `хук не запустился: ${error instanceof Error ? error.message : String(error)}`,
		};
	} finally {
		clearTimeout(timer);
	}
}

const UNCLEAR_ANSWER_RE = /\b(?:не\s*понимаю|непонятно|мало\s*данных|unclear|not\s*clear)\b/i;

export function parseCoordinatorDialogAnswer(
	result: ExtensionAskDialogResult | undefined,
	questions: readonly ExtensionAskDialogQuestion[],
): CoordinatorParsedAnswer {
	if (!result) {
		return { cancelled: true, choice: "other", isSelfSend: false };
	}
	if (result.kind === "chat") {
		return {
			cancelled: false,
			choice: "other",
			customText: "User requested to chat about this item",
			isSelfSend: false,
		};
	}

	const first = result.results[0];
	if (!first) {
		return { cancelled: true, choice: "other", isSelfSend: false };
	}

	const customInput = first.customInput?.trim();
	const note = first.note?.trim();
	const selectedLabel = first.selectedOptions[0]?.trim();

	if (!selectedLabel && !customInput && !note) {
		return { cancelled: true, choice: "other", isSelfSend: false };
	}

	if (customInput) {
		const isUnclear = UNCLEAR_ANSWER_RE.test(customInput);
		return {
			cancelled: false,
			choice: isUnclear ? "unclear" : "other",
			customText: customInput,
			...(note ? { note } : {}),
			isSelfSend: isSelfSendAnswerText(customInput),
		};
	}

	let choice: CoordinatorDecisionChoice = "other";
	if (selectedLabel) {
		if (UNCLEAR_ANSWER_RE.test(selectedLabel)) {
			choice = "unclear";
		} else {
			const prefixMatch = /^\s*\**([ABC])\b/i.exec(selectedLabel);
			if (prefixMatch?.[1]) {
				choice = prefixMatch[1].toUpperCase() as "A" | "B" | "C";
			} else {
				const qOpts = questions[0]?.options ?? [];
				const idx = qOpts.findIndex(o => o.label.trim() === selectedLabel);
				if (idx === 0) choice = "A";
				else if (idx === 1) choice = "B";
				else if (idx === 2) choice = "C";
			}
		}
	}

	// If the user attached a modification note to an option, record choice as "other" per skill §3
	if (note && note.length > 0) {
		if (UNCLEAR_ANSWER_RE.test(note)) {
			choice = "unclear";
		} else {
			choice = "other";
		}
	}

	const combinedText = [selectedLabel ?? "", note ?? ""].join(" ").trim();
	return {
		cancelled: false,
		choice,
		chosenLabel: selectedLabel,
		...(note ? { note } : {}),
		isSelfSend: isSelfSendAnswerText(combinedText),
	};
}

export function buildCoordinatorExecutionPrompt(input: CoordinatorDecisionExecutionInput): string {
	const selectionSummary = input.customText
		? `Свой вариант (Other): «${input.customText}»`
		: `${input.choice}${input.chosenLabel ? ` — ${input.chosenLabel}` : ""}`;
	const user = loadCoordinatorProfile(input.agentDir).userName;
	const noteLine = input.note ? `\n- **Замечание ${user.genitive}**: «${input.note}»` : "";
	const draftLine = input.draftPath ? `\n- **Черновик**: \`${input.draftPath}\`` : "";
	const targetLine = input.target ? `\n- **Целевой объект**: \`${input.target}\` (${input.recipient ?? "—"})` : "";

	return [
		`# Исполнение решения Координатора · пункт \`${input.itemId}\``,
		`- **Пункт**: \`${input.itemId}\` (${input.title})`,
		`- **Выбор ${user.genitive}**: **${selectionSummary}**${noteLine}`,
		`- **Таймстемпы**: показано \`${input.shownAtIso}\` · ответ \`${input.answeredAtIso}\` · время решения \`${input.decisionSeconds.toFixed(1)}s\``,
		`- **Карточка**: \`${input.cardPath}\`${draftLine}${targetLine}`,
		"",
		`## Контракт исполнения (skill://coordinator §3)`,
		`1. Прочитай \`skill://coordinator\` (§3) и карточку \`${input.cardPath}\`, затем доведи выбранное действие по пункту \`${input.itemId}\` до проверенного конечного состояния.`,
		`2. Сначала положи черновик в систему-владельца и НЕ отправляй (Gmail/GitLab — нативный draft; Slack/Jira/Slite — поле Reply/комментария в Chrome ${user.genitive}). Внешняя отправка (Slack / Gmail / Jira / Slite / Calendar) разрешена ТОЛЬКО после отдельного подтверждения ${user.genitive} в окне \`ask\` «Отправить …?» (\`id: "coord-${input.itemId}"\`, первая строка \`Решение: ${input.choice} · ${input.answeredAtIso}\`, вторая — \`Черновик в <система, ветка/поле> — проверь там\`) в этой сессии; если ${user.nominative} поправил черновик, перечитай и подтверждай его версию.`,
		`3. **НЕ выводи** \`## Экран\` и **НЕ открывай** окна выбора решений для других пунктов очереди — \`omp\` показывает следующие вопросы автоматически через ready-card pipeline.`,
	].join("\n");
}

export async function logCoordinatorDecision(options: {
	itemId: string;
	choice: CoordinatorDecisionChoice;
	decisionSeconds: number;
	agentDir?: string;
	runMetricsScript?: boolean;
}): Promise<void> {
	const roundedSeconds = Math.max(0, Math.round(options.decisionSeconds * 10) / 10);
	recordCoordinatorMetricEvent({
		kind: "decision_recorded",
		itemId: options.itemId,
		optionId: options.choice,
		decisionSeconds: roundedSeconds,
		latencyMs: roundedSeconds * 1000,
		agentDir: options.agentDir,
	});

	const defaultAgentDir = getAgentDir();
	const targetAgentDir = options.agentDir?.trim() ? path.resolve(options.agentDir.trim()) : defaultAgentDir;
	const isCustomTestDir = path.resolve(targetAgentDir) !== path.resolve(defaultAgentDir);

	if (isCustomTestDir) {
		// In isolated tests with a custom agentDir, never write to real ~/.omp/agent/state/metrics/decisions.jsonl!
		const metricsDir = path.join(targetAgentDir, "state", "metrics");
		try {
			fsSync.mkdirSync(metricsDir, { recursive: true });
			const row = {
				ts: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
				item: options.itemId,
				choice: options.choice,
				seconds: roundedSeconds,
			};
			fsSync.appendFileSync(path.join(metricsDir, "decisions.jsonl"), `${JSON.stringify(row)}\n`, "utf8");
		} catch {
			// Ignore write errors in test temp dir
		}
		return;
	}

	if (options.runMetricsScript === false) return;
	const metricsScript = path.join(targetAgentDir, "skills", "coordinator", "scripts", "metrics.py");
	try {
		if (fsSync.existsSync(metricsScript)) {
			await execFileAsync(
				"python3",
				[metricsScript, "log-decision", options.itemId, options.choice, "--seconds", String(roundedSeconds)],
				{ timeout: 5_000 },
			);
		}
	} catch {
		// Non-blocking: telemetry SQLite already recorded the event
	}
}

interface PendingPrepTask {
	item: RankedCoordinatorItemWithCard;
	priorityKind: CoordinatorPrepPriorityKind;
	seq: number;
}

export type CoordinatorPrepOutcomeStatus = "ready" | "blocked" | "failed";

/** How one preparation ended: the pipeline reports reasons from here, never a generic timeout text. */
export interface CoordinatorPrepOutcome {
	itemId: string;
	status: CoordinatorPrepOutcomeStatus;
	reason?: string;
	durationMs: number;
	/** Freshness of the live read that produced the card, when the subagent reported it. */
	verifiedAtIso?: string;
}

function prepPriorityRank(kind: CoordinatorPrepPriorityKind): number {
	switch (kind) {
		case "shown_stale_refresh":
			return 0;
		case "lookahead_stale":
			return 1;
		case "lookahead_missing":
			return 2;
	}
}

/**
 * Manages background lookahead preparation:
 * - Keeps the next `K = 2` items (rank order, excluding shown/in-flight) prepared.
 * - Starts background prep jobs for those without a fresh card.
 * - Enforces `<= 3` concurrent prep jobs (`maxConcurrent = 3`).
 * - Deduplicates per item (`inFlightItemIds`).
 * - Prioritizes stale card refreshes first (`shown_stale_refresh` -> `lookahead_stale` -> `lookahead_missing`).
 */
export class CoordinatorLookaheadManager {
	readonly lookaheadK: number;
	readonly maxConcurrent: number;
	readonly stateDir: string;
	readonly agentDir?: string;
	readonly #prepRunner: CoordinatorPrepRunner;
	readonly #onCardReady?: (
		itemId: string,
		output: CoordinatorPrepStructuredOutput,
		card: CoordinatorCardRecord,
	) => void;
	readonly #inFlight = new Map<string, Promise<CoordinatorPrepStructuredOutput | undefined>>();
	readonly #onIdle?: () => void;
	readonly #onError?: (message: string) => void;
	readonly #completedInSession = new Set<string>();
	readonly #shownItemIds = new Set<string>();
	readonly #deltasByItem = new Map<string, Record<string, unknown>>();
	readonly #outcomes = new Map<string, CoordinatorPrepOutcome>();
	/** Why the screen hook rejected a card, carried into the next preparation's brief. */
	readonly #prepNotes = new Map<string, string>();
	#itemWaiters = new Set<() => void>();
	#pendingQueue: PendingPrepTask[] = [];
	#seq = 0;
	#disposed = false;
	#abortController = new AbortController();

	constructor(options: {
		stateDir: string;
		agentDir?: string;
		lookaheadK?: number;
		maxConcurrent?: number;
		prepRunner: CoordinatorPrepRunner;
		onCardReady?: (itemId: string, output: CoordinatorPrepStructuredOutput, card: CoordinatorCardRecord) => void;
		onIdle?: () => void;
		onError?: (message: string) => void;
	}) {
		this.stateDir = options.stateDir;
		this.agentDir = options.agentDir;
		this.lookaheadK = options.lookaheadK ?? DEFAULT_LOOKAHEAD_K;
		this.maxConcurrent = options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT_PREPS;
		this.#prepRunner = options.prepRunner;
		this.#onCardReady = options.onCardReady;
		this.#onIdle = options.onIdle;
		this.#onError = options.onError;
	}

	markShown(itemId: string): void {
		this.#shownItemIds.add(itemId);
	}

	isInFlight(itemId: string): boolean {
		return this.#inFlight.has(itemId);
	}

	getInFlightIds(): string[] {
		return [...this.#inFlight.keys()];
	}

	getPendingIds(): string[] {
		return this.#pendingQueue.map(t => t.item.id);
	}

	getCompletedIds(): string[] {
		return [...this.#completedInSession];
	}

	getRecordedDelta(itemId: string): Record<string, unknown> | undefined {
		return this.#deltasByItem.get(itemId);
	}

	getOutcomes(): CoordinatorPrepOutcome[] {
		return [...this.#outcomes.values()];
	}

	getOutcome(itemId: string): CoordinatorPrepOutcome | undefined {
		return this.#outcomes.get(itemId);
	}

	/** True while any preparation runs or waits for a slot. */
	isBusy(): boolean {
		return this.#inFlight.size > 0 || this.#pendingQueue.length > 0;
	}

	/**
	 * Freshness each finished preparation reported for its own live read. The subagent may not write
	 * `state.json`, so without this override a freshly prepared card still read as stale.
	 */
	getVerifiedAtOverrides(): ReadonlyMap<string, string> {
		const overrides = new Map<string, string>();
		for (const outcome of this.#outcomes.values()) {
			if (outcome.status === "ready" && outcome.verifiedAtIso) overrides.set(outcome.itemId, outcome.verifiedAtIso);
		}
		return overrides;
	}

	setPrepNote(itemId: string, reason: string): void {
		this.#prepNotes.set(itemId, reason);
	}

	getPrepNote(itemId: string): string | undefined {
		return this.#prepNotes.get(itemId);
	}

	/** Resolves once nothing runs for `itemId` and nothing waits in the queue for it. */
	async waitForItem(itemId: string): Promise<void> {
		while (this.#inFlight.has(itemId) || this.#pendingQueue.some(task => task.item.id === itemId)) {
			const inFlight = this.#inFlight.get(itemId);
			if (inFlight) {
				await inFlight.catch(() => undefined);
				continue;
			}
			// Queued behind other preparations: the next job that settles re-checks the queue.
			const waiter = Promise.withResolvers<void>();
			this.#itemWaiters.add(waiter.resolve);
			await waiter.promise;
			if (this.#disposed) return;
		}
	}

	#releaseItemWaiters(): void {
		const waiters = [...this.#itemWaiters];
		this.#itemWaiters.clear();
		for (const resolve of waiters) resolve();
	}

	dispose(): void {
		this.#disposed = true;
		this.#pendingQueue = [];
		this.#abortController.abort();
		this.#releaseItemWaiters();
	}

	/**
	 * Starts nothing new and lets running preparations finish. A pipeline that could not show a
	 * screen still owns useful work: the cards those jobs write serve the next `/coordinator`.
	 */
	stopScheduling(): void {
		this.#pendingQueue = [];
		this.#releaseItemWaiters();
	}

	/**
	 * Schedules background prep jobs for:
	 * 1. `currentShownItem` if its card is stale (`shown_stale_refresh` — refreshed first).
	 * 2. Up to `K = 2` next items (or up to `maxConcurrent = 3` when `nothingReady` is true)
	 *    that lack a fresh presentable card, ordered stale-first (`lookahead_stale` before `lookahead_missing`).
	 */
	scheduleLookahead(
		rankedItems: readonly RankedCoordinatorItemWithCard[],
		options?: {
			currentShownItem?: RankedCoordinatorItemWithCard;
			/** No card is showable (at launch or after a miss): use every slot, not the lookahead window. */
			nothingReady?: boolean;
			enabled?: boolean;
			/** Prepare these items even when their card is fresh — the screen hook rejected it. */
			forcePrepIds?: ReadonlySet<string>;
		},
	): {
		startedIds: string[];
		queuedIds: string[];
		inFlightIds: string[];
	} {
		if (this.#disposed || !isLookaheadEnabled(options?.enabled)) {
			return { startedIds: [], queuedIds: [], inFlightIds: this.getInFlightIds() };
		}

		const startedBefore = new Set(this.#inFlight.keys());
		const shownStale = options?.currentShownItem;
		if (
			shownStale &&
			shownStale.card.isStale &&
			!this.#inFlight.has(shownStale.id) &&
			!this.#completedInSession.has(shownStale.id) &&
			!this.#pendingQueue.some(p => p.item.id === shownStale.id)
		) {
			this.#pendingQueue.push({
				item: shownStale,
				priorityKind: "shown_stale_refresh",
				seq: ++this.#seq,
			});
		}

		// Determine how many lookahead slots are already occupied by non-shown in-flight or queued items
		const activeLookaheadCount =
			[...this.#inFlight.keys()].filter(id => id !== shownStale?.id).length +
			this.#pendingQueue.filter(p => p.priorityKind !== "shown_stale_refresh").length;

		const targetWindow = options?.nothingReady ? this.maxConcurrent : this.lookaheadK;
		const remainingLookaheadSlots = Math.max(0, targetWindow - activeLookaheadCount);

		if (remainingLookaheadSlots > 0) {
			const forced = options?.forcePrepIds;
			// Candidates in rank order excluding shown, in-flight, queued, and already-completed items
			const eligible = rankedItems.filter(
				it =>
					it.id !== shownStale?.id &&
					!this.#shownItemIds.has(it.id) &&
					!this.#inFlight.has(it.id) &&
					!this.#pendingQueue.some(p => p.item.id === it.id) &&
					(forced?.has(it.id) === true || !this.#completedInSession.has(it.id)),
			);

			// Filter to items that do NOT already have a fresh presentable card
			const needingPrep = eligible.filter(it => forced?.has(it.id) === true || !it.card.fresh);

			// Order stale cards first (fast delta refresh) before missing cards in rank order
			const staleGroup = needingPrep.filter(it => it.card.presentable && it.card.isStale);
			const missingGroup = needingPrep.filter(it => !(it.card.presentable && it.card.isStale));
			const orderedCandidates = [...staleGroup, ...missingGroup].slice(0, remainingLookaheadSlots);

			for (const candidate of orderedCandidates) {
				const priorityKind: CoordinatorPrepPriorityKind =
					candidate.card.presentable && candidate.card.isStale ? "lookahead_stale" : "lookahead_missing";
				// A rejected fresh card becomes "not done yet" so the queue below can prepare it again.
				if (forced?.has(candidate.id) === true) this.#completedInSession.delete(candidate.id);
				this.#pendingQueue.push({
					item: candidate,
					priorityKind,
					seq: ++this.#seq,
				});
			}
		}

		this.#pumpQueue();

		const startedNow = [...this.#inFlight.keys()].filter(id => !startedBefore.has(id));
		return {
			startedIds: startedNow,
			queuedIds: this.getPendingIds(),
			inFlightIds: this.getInFlightIds(),
		};
	}

	/**
	 * Queues one more preparation of an item whose freshly prepared screen the hook refused. It
	 * repairs work already started, so the lookahead window does not apply: with two other
	 * preparations still running the window is full and the retry would be dropped for good. The
	 * caller allows it once per item.
	 */
	prepareAgain(item: RankedCoordinatorItemWithCard, enabled?: boolean): boolean {
		if (this.#disposed || !isLookaheadEnabled(enabled)) return false;
		if (this.#inFlight.has(item.id) || this.#pendingQueue.some(task => task.item.id === item.id)) return false;
		this.#completedInSession.delete(item.id);
		this.#pendingQueue.push({ item, priorityKind: "lookahead_stale", seq: ++this.#seq });
		this.#pumpQueue();
		return true;
	}

	#pumpQueue(): void {
		if (this.#disposed) return;
		// Highest priority first, then arrival order: the queue is ordered where it is consumed.
		this.#pendingQueue.sort((a, b) => {
			const rankDiff = prepPriorityRank(a.priorityKind) - prepPriorityRank(b.priorityKind);
			if (rankDiff !== 0) return rankDiff;
			return a.seq - b.seq;
		});
		while (this.#inFlight.size < this.maxConcurrent && this.#pendingQueue.length > 0) {
			const nextTask = this.#pendingQueue.shift()!;
			const itemId = nextTask.item.id;
			if (this.#inFlight.has(itemId) || this.#completedInSession.has(itemId)) {
				continue;
			}
			const startedAtIso = new Date().toISOString();
			const tStart = performance.now();
			const baseBrief = buildCoordinatorPrepBrief(nextTask.item, this.stateDir, this.agentDir);
			const prepNote = this.#prepNotes.get(itemId);
			const brief = prepNote
				? `${baseBrief}\n\n# Отклонение хука\nПрошлый экран отклонён хуком ask-guard:\n${prepNote}\nИсправь экран и окно выбора по этому тексту.`
				: baseBrief;
			const runPromise = Promise.try(() =>
				this.#prepRunner({
					item: nextTask.item,
					priorityKind: nextTask.priorityKind,
					brief,
					stateDir: this.stateDir,
					agentDir: this.agentDir,
					signal: this.#abortController.signal,
				}),
			)
				.then(output => {
					if (this.#disposed) return undefined;
					const durationMs = Math.max(0, performance.now() - tStart);
					if (output.delta_for_writer && typeof output.delta_for_writer === "object") {
						this.#deltasByItem.set(itemId, output.delta_for_writer);
					}
					const reloadedCard = loadCoordinatorCardRecord(itemId, this.stateDir, {
						cardPath: output.card_path || nextTask.item.card.cardPath,
						lastVerifiedAt:
							typeof output.delta_for_writer?.last_verified_at === "string"
								? output.delta_for_writer.last_verified_at
								: nextTask.item.last_verified_at,
					});
					const ready = output.status === "ready" && reloadedCard.presentable;
					this.#outcomes.set(itemId, {
						itemId,
						status: ready ? "ready" : "blocked",
						...(ready
							? { verifiedAtIso: this.#resolveVerifiedAtIso(output, startedAtIso, durationMs) }
							: {
									reason:
										output.blocked_reason ??
										reloadedCard.notPresentableReason ??
										"карточка не прошла проверку экрана",
								}),
						durationMs,
					});
					if (!ready) return output;
					// A failed preparation says nothing about how long a real one takes.
					recordCoordinatorMetricEvent({
						kind: "prep_ready",
						itemId,
						latencyMs: durationMs,
						tier: "background",
						agentDir: this.agentDir,
					});
					this.#onCardReady?.(itemId, output, reloadedCard);
					return output;
				})
				.catch(error => {
					this.#outcomes.set(itemId, {
						itemId,
						status: "failed",
						reason: String(error),
						durationMs: Math.max(0, performance.now() - tStart),
					});
					this.#onError?.(`Coordinator preparation failed for ${itemId}: ${error}`);
					return undefined;
				})
				.finally(() => {
					this.#inFlight.delete(itemId);
					this.#completedInSession.add(itemId);
					this.#pumpQueue();
					this.#releaseItemWaiters();
					if (this.#inFlight.size === 0 && this.#pendingQueue.length === 0) this.#onIdle?.();
				});

			this.#inFlight.set(itemId, runPromise);
		}
	}

	/**
	 * Freshness of the live read behind a ready card. The subagent cannot write `state.json`, so this
	 * value is the only freshness the writer will ever see; a timestamp the subagent reports outside
	 * its own run window is not evidence, and then the end of the run is the best known bound.
	 */
	#resolveVerifiedAtIso(output: CoordinatorPrepStructuredOutput, startedAtIso: string, durationMs: number): string {
		const startMs = Date.parse(startedAtIso);
		const endMs = startMs + durationMs;
		const readMs = parseIsoTimestampMs(output.delta_for_writer?.last_verified_at);
		if (readMs !== undefined && readMs >= startMs && readMs <= endMs) return new Date(readMs).toISOString();
		return new Date(endMs).toISOString();
	}
}

/**
 * Maps a settled preparation subagent to the pipeline outcome. Only an explicit `ready` in an
 * answer the executor validated counts: an `invalid` or `unavailable` payload can still say
 * `ready`. Otherwise the preparation was cancelled, failed or ended without a valid final JSON:
 * the card on disk can be the old one, so it proves nothing about this run, and a card the
 * subagent did write is judged by its own `sources_read_at` on the next reload.
 */
export function coordinatorPrepOutputFromResult(
	result: Pick<
		StructuredSubagentResult["result"],
		"structuredOutput" | "aborted" | "abortReason" | "error" | "exitCode"
	>,
	itemId: string,
	stateDir: string,
): CoordinatorPrepStructuredOutput {
	const cardPath = path.join(stateDir, "cards", `${itemId}.md`);
	const askPath = path.join(stateDir, "cards", `${itemId}.ask.json`);
	const structured = result.structuredOutput;
	const structuredData = structured?.status === "valid" ? structured.data : undefined;
	if (structuredData && typeof structuredData === "object" && "status" in structuredData) {
		const d = structuredData as Record<string, unknown>;
		const ready = d.status === "ready";
		return {
			status: ready ? "ready" : "blocked",
			card_path: typeof d.card_path === "string" ? d.card_path : cardPath,
			ask_path: typeof d.ask_path === "string" ? d.ask_path : askPath,
			delta_for_writer:
				d.delta_for_writer && typeof d.delta_for_writer === "object"
					? (d.delta_for_writer as Record<string, unknown>)
					: {},
			blocked_reason:
				typeof d.blocked_reason === "string"
					? d.blocked_reason
					: ready || d.status === "blocked"
						? null
						: `подготовка вернула статус «${String(d.status)}»`,
		};
	}
	return {
		status: "blocked",
		card_path: cardPath,
		ask_path: askPath,
		delta_for_writer: {},
		blocked_reason: result.aborted
			? `подготовка отменена${result.abortReason ? `: ${result.abortReason}` : ""}`
			: (result.error ??
				structured?.error ??
				`подготовка завершилась без структурированного ответа (код ${result.exitCode})`),
	};
}

/** One live preparation per card file: a second request for the same item shares the running job. */
const inFlightPrepByCardPath = new Map<string, Promise<CoordinatorPrepStructuredOutput>>();

/**
 * Default production prep runner: spawns a background subagent via `runStructuredSubagent`
 * registered on the session's `AsyncJobManager` (visible in the TUI background jobs HUD).
 */
export function createSubagentPrepRunner(toolSession: ToolSession): CoordinatorPrepRunner {
	const runPrepJob = async (request: CoordinatorPrepJobRequest): Promise<CoordinatorPrepStructuredOutput> => {
		// The label is shown verbatim in the job panel; the reserved agent id keeps its own 48-char limit.
		const label = `coord-prep-${request.item.id}`;
		const manager = toolSession.asyncJobManager;
		const id = await reserveStructuredSubagentId(toolSession, { label });
		const ownerId = toolSession.getAgentId?.() ?? MAIN_AGENT_ID;

		const executeSubagent = async (
			signal?: AbortSignal,
			reportProgress?: (text: string, details?: Record<string, unknown>) => Promise<void>,
		) => {
			const execution = await runStructuredSubagent({
				session: toolSession,
				invocationKind: "task",
				assignment: request.brief,
				outputSchema: COORDINATOR_PREP_OUTPUT_SCHEMA,
				schemaMode: "strict",
				identity: { id, label },
				detached: true,
				retainArtifacts: true,
				signal,
				onProgress: progress => {
					void reportProgress?.(`Preparing card ${request.item.id}...`, { progress: [progress] });
				},
			});
			return coordinatorPrepOutputFromResult(execution.result, request.item.id, request.stateDir);
		};

		if (!manager) {
			return executeSubagent(request.signal);
		}

		const { promise, resolve, reject } = Promise.withResolvers<CoordinatorPrepStructuredOutput>();
		const resultText = (out: CoordinatorPrepStructuredOutput) =>
			`Prepared card ${request.item.id} (${out.status}${out.blocked_reason ? `: ${out.blocked_reason.slice(0, 200)}` : ""})`;
		let jobId: string;
		try {
			jobId = manager.register(
				"task",
				label,
				async ({ signal, reportProgress, markRunning }) => {
					markRunning();
					const combinedSignal = request.signal ? AbortSignal.any([request.signal, signal]) : signal;
					try {
						const out = await executeSubagent(combinedSignal, reportProgress);
						resolve(out);
						return resultText(out);
					} catch (err) {
						reject(err);
						throw err;
					}
				},
				{ id, agentId: id, ownerId },
			);
		} catch (error) {
			// Without a job there is nothing to see or cancel in the job panel, and a preparation has
			// no deadline of its own: refuse it with the reason instead of running it unseen.
			const message = error instanceof Error ? error.message : String(error);
			return coordinatorPrepOutputFromResult(
				{ exitCode: 1, error: `не удалось поставить фоновое задание: ${message}` },
				request.item.id,
				request.stateDir,
			);
		}
		// Preparation is the coordinator's own bookkeeping: its completion must not wake the main model.
		manager.acknowledgeDeliveries([jobId]);
		return promise;
	};

	return (request: CoordinatorPrepJobRequest): Promise<CoordinatorPrepStructuredOutput> => {
		const cardPath = path.join(request.stateDir, "cards", `${request.item.id}.md`);
		const running = inFlightPrepByCardPath.get(cardPath);
		if (running) return running;
		const promise = runPrepJob(request);
		inFlightPrepByCardPath.set(cardPath, promise);
		void promise
			.finally(() => {
				if (inFlightPrepByCardPath.get(cardPath) === promise) inFlightPrepByCardPath.delete(cardPath);
			})
			.catch(() => {});
		return promise;
	};
}

/**
 * Runs the 4 startup health/signal checks in the background AFTER the first dialog is mounted:
 * - `metrics.py snapshot`
 * - `collectors.py check --json`
 * - `watch.py check --json`
 * - `signals.py pending --json --limit 30`
 * When `useTempStateCopy` is true (or `agentDir` is a test dir), writes go to a temporary directory
 * so real `~/.omp/agent/state/**` files are never touched during tests/benchmarks.
 */
export async function runCoordinatorBackgroundChecks(options?: {
	agentDir?: string;
	useTempStateCopy?: boolean;
	customRunner?: () => Promise<BackgroundChecksSummary>;
}): Promise<BackgroundChecksSummary> {
	if (options?.customRunner) {
		return options.customRunner();
	}

	const defaultAgentDir = getAgentDir();
	const baseAgentDir = options?.agentDir?.trim() ? path.resolve(options.agentDir.trim()) : defaultAgentDir;
	const isTempTest =
		options?.useTempStateCopy === true || path.resolve(baseAgentDir) !== path.resolve(defaultAgentDir);

	const scriptsDir = path.join(defaultAgentDir, "skills", "coordinator", "scripts");
	const collectorsScript = path.join(scriptsDir, "collectors.py");
	const watchScript = path.join(scriptsDir, "watch.py");
	const metricsScript = path.join(scriptsDir, "metrics.py");
	const signalsScript = path.join(defaultAgentDir, "archive", "bin", "signals.py");

	let tmpRoot: string | undefined;
	try {
		const envBase = { ...process.env };
		let envWatch = envBase;
		let envMetrics = envBase;

		if (isTempTest) {
			tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-coord-checks-"));
			const tmpWatch = path.join(tmpRoot, "watch");
			const realWatch = path.join(defaultAgentDir, "state", "watch");
			if (fsSync.existsSync(realWatch)) {
				await fs.cp(realWatch, tmpWatch, { recursive: true });
			} else {
				await fs.mkdir(tmpWatch, { recursive: true });
			}
			envWatch = { ...envBase, OMP_WATCH_DIR: tmpWatch };

			const tmpHome = path.join(tmpRoot, "home");
			await fs.mkdir(path.join(tmpHome, ".omp", "agent", "state"), { recursive: true });
			const realHome = os.homedir();
			for (const entry of await fs.readdir(realHome)) {
				if (entry === ".omp") continue;
				try {
					await fs.symlink(path.join(realHome, entry), path.join(tmpHome, entry));
				} catch {
					// Ignore
				}
			}
			for (const entry of await fs.readdir(defaultAgentDir)) {
				if (entry === "state") continue;
				try {
					await fs.symlink(path.join(defaultAgentDir, entry), path.join(tmpHome, ".omp", "agent", entry));
				} catch {
					// Ignore
				}
			}
			const realState = path.join(defaultAgentDir, "state");
			if (fsSync.existsSync(realState)) {
				for (const entry of await fs.readdir(realState)) {
					if (entry === "metrics") {
						await fs.cp(
							path.join(realState, "metrics"),
							path.join(tmpHome, ".omp", "agent", "state", "metrics"),
							{ recursive: true },
						);
					} else {
						try {
							await fs.symlink(path.join(realState, entry), path.join(tmpHome, ".omp", "agent", "state", entry));
						} catch {
							// Ignore
						}
					}
				}
			}
			envMetrics = { ...envBase, HOME: tmpHome };
		}

		const runTimed = async (cmd: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number) => {
			const t0 = performance.now();
			try {
				const { stdout } = await execFileAsync(cmd, args, { env, timeout: timeoutMs });
				return { ok: true, stdout, elapsedMs: Math.round((performance.now() - t0) * 100) / 100 };
			} catch (err) {
				const stdout =
					err && typeof err === "object" && "stdout" in err && typeof err.stdout === "string" ? err.stdout : "";
				return { ok: false, stdout, elapsedMs: Math.round((performance.now() - t0) * 100) / 100 };
			}
		};

		const [colRes, sigRes, watchRes, snapRes] = await Promise.all([
			fsSync.existsSync(collectorsScript)
				? runTimed("python3", [collectorsScript, "check", "--json"], envBase, 15_000)
				: Promise.resolve({ ok: true, stdout: "{}", elapsedMs: 0 }),
			fsSync.existsSync(signalsScript)
				? runTimed("python3", [signalsScript, "pending", "--json", "--limit", "30"], envBase, 15_000)
				: Promise.resolve({ ok: true, stdout: "[]", elapsedMs: 0 }),
			fsSync.existsSync(watchScript)
				? runTimed("python3", [watchScript, "check", "--json"], envWatch, 25_000)
				: Promise.resolve({ ok: true, stdout: "{}", elapsedMs: 0 }),
			fsSync.existsSync(metricsScript)
				? runTimed("python3", [metricsScript, "snapshot"], envMetrics, 160_000)
				: Promise.resolve({ ok: true, stdout: "{}", elapsedMs: 0 }),
		]);

		const staleCollectors: string[] = [];
		try {
			const parsedCol = JSON.parse(colRes.stdout || "{}") as {
				collectors?: Array<{ name?: string; status?: string }>;
			};
			for (const c of parsedCol.collectors ?? []) {
				if (c.status && c.status !== "ok" && c.name) {
					staleCollectors.push(c.name);
				}
			}
		} catch {
			// Ignore parse error
		}

		let newWatchReplies = 0;
		let totalWatchPending = 0;
		try {
			const parsedWatch = JSON.parse(watchRes.stdout || "{}") as {
				pending?: Array<{ new?: boolean }>;
			};
			const pending = parsedWatch.pending ?? [];
			totalWatchPending = pending.length;
			newWatchReplies = pending.filter(p => p.new === true).length;
		} catch {
			// Ignore
		}

		let urgentSignals = 0;
		let totalSignals = 0;
		try {
			const parsedSig = JSON.parse(sigRes.stdout || "[]") as Array<{ priority?: string }>;
			if (Array.isArray(parsedSig)) {
				totalSignals = parsedSig.length;
				urgentSignals = parsedSig.filter(s => s.priority === "urgent").length;
			}
		} catch {
			// Ignore
		}

		const colPart =
			staleCollectors.length > 0
				? `сборщики: ${staleCollectors.length} stale/fail (${staleCollectors.slice(0, 3).join(", ")})`
				: "сборщики: ok";
		const watchPart = `ответы watch: ${newWatchReplies} новых (${totalWatchPending} в очереди)`;
		const sigPart = `сигналы: ${urgentSignals} urgent (${totalSignals} не разобрано)`;
		const summaryLine = `🔍 Фон: ${colPart} · ${watchPart} · ${sigPart}`;

		return {
			summaryLine,
			staleCollectors,
			newWatchReplies,
			totalWatchPending,
			urgentSignals,
			totalSignals,
			snapshotOk: snapRes.ok,
			durationsMs: {
				collectorsCheckMs: colRes.elapsedMs,
				watchCheckMs: watchRes.elapsedMs,
				signalsPendingMs: sigRes.elapsedMs,
				metricsSnapshotMs: snapRes.elapsedMs,
			},
		};
	} finally {
		if (tmpRoot) {
			await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
		}
	}
}

export interface CoordinatorPipelineHost {
	sessionId?: string;
	agentDir?: string;
	stateDir?: string;
	domain?: CoordinatorDomain | string;
	lookaheadEnabled?: boolean;
	lookaheadK?: number;
	maxConcurrentPreps?: number;
	dialogQueue?: NonPreemptiveDialogQueue;
	prepRunner?: CoordinatorPrepRunner;
	backgroundChecksRunner?: () => Promise<BackgroundChecksSummary>;
	runBackgroundChecks?: boolean;
	runMetricsLogDecisionScript?: boolean;
	preparationTimeoutMs?: number;
	/**
	 * Screen policy gate for one card: the `ask` hook's verdict on the exact text that would be shown.
	 * Defaults to {@link checkCoordinatorDecisionScreen}; tests inject a fake.
	 */
	checkDecisionScreen?: (card: CoordinatorCardRecord) => Promise<CoordinatorDecisionScreenVerdict>;
	/** Resume the model path read-only; a failed or stale card authorizes no outward action. */
	fallbackToModel?: (reason: string) => void | Promise<void>;
	/**
	 * Renders the full `## Экран` markdown as a visible chat message and records
	 * it into session context so the executor LLM sees what Yuri saw.
	 */
	renderScreenMessage: (screenMarkdown: string, item: RankedCoordinatorItemWithCard) => void | Promise<void>;
	/**
	 * Opens the decision dialog for `questions` (same component/UX as the `ask` tool)
	 * and resolves when Yuri submits an answer or cancels.
	 * `onMounted` fires synchronously when the dialog is mounted on screen.
	 */
	openDecisionDialog: (
		questions: ExtensionAskDialogQuestion[],
		item: RankedCoordinatorItemWithCard,
		onMounted: () => void,
	) => Promise<ExtensionAskDialogResult | undefined>;
	/**
	 * Dispatches the post-decision execution prompt to the main LLM
	 * (`session.prompt` when idle, else `session.followUp` / queue) without blocking
	 * presentation of the next ready question.
	 */
	dispatchExecutionToLlm: (executionPrompt: string, input: CoordinatorDecisionExecutionInput) => void | Promise<void>;
	/**
	 * Shows a concise status notice in the TUI.
	 */
	showStatus?: (message: string) => void;
	/**
	 * Shows an explicit error notice when `state.json` is missing or unreadable.
	 */
	showError?: (message: string) => void;
}

export interface CoordinatorPipelineStartResult {
	status:
		| "presented_ready_card"
		| "preparing_zero_ready"
		| "empty_queue"
		| "error_preparation"
		| "error_state_missing"
		| "error_state_unreadable";
	firstItemId?: string;
	ttfqMs?: number;
	etaText?: string;
	preparingItemIds?: string[];
	errorMessage?: string;
	decisionsHandled: number;
}

/**
 * Runs the Coordinator ready-card pipeline for `/coordinator [domain]`:
 * - Zero-LLM first question from ready card (`## Экран` + `.ask.json`), recording TTFQ.
 * - Lookahead (K=2, <=3 concurrent, dedupe, stale-first) in background.
 * - Non-blocking decision handoff (`metrics.py log-decision` + main LLM execution + immediate next dialog).
 */
export class CoordinatorPipelineSession {
	readonly #host: CoordinatorPipelineHost;
	readonly #dialogQueue: NonPreemptiveDialogQueue;
	readonly #lookahead: CoordinatorLookaheadManager;
	readonly #stateDir: string;
	readonly #decidedInSession = new Set<string>();
	/** Screen-hook verdicts keyed per item for one exact card/ask pair. */
	readonly #gateVerdicts = new Map<string, { key: string; verdict: CoordinatorDecisionScreenVerdict; atMs: number }>();
	#gateUnavailableReported = false;
	#prepEvents: Array<{ kind: "ready"; itemId: string } | { kind: "idle" }> = [];
	#prepEventWaiter: (() => void) | undefined;
	#commandStartedAtMs = 0;
	#firstDialogMounted = false;
	#firstTtfqMs: number | undefined;
	#firstShownItemId: string | undefined;
	#decisionsHandled = 0;
	#backgroundChecksPromise: Promise<BackgroundChecksSummary> | undefined;
	#failure: CoordinatorPipelineStartResult | undefined;

	constructor(host: CoordinatorPipelineHost) {
		this.#host = host;
		this.#dialogQueue = host.dialogQueue ?? getCoordinatorDialogQueue(host.sessionId);
		const stateDir = resolveCoordinatorStateDir({ agentDir: host.agentDir, stateDir: host.stateDir });
		this.#stateDir = stateDir;
		const noopRunner: CoordinatorPrepRunner = async req => ({
			status: "blocked",
			card_path: req.item.card.cardPath,
			ask_path: req.item.card.askPath,
			delta_for_writer: {},
			blocked_reason: "No prepRunner configured",
		});
		this.#lookahead = new CoordinatorLookaheadManager({
			stateDir,
			agentDir: host.agentDir,
			lookaheadK: host.lookaheadK ?? DEFAULT_LOOKAHEAD_K,
			maxConcurrent: host.maxConcurrentPreps ?? DEFAULT_MAX_CONCURRENT_PREPS,
			prepRunner: host.prepRunner ?? noopRunner,
			onError: message => (host.showError ?? host.showStatus)?.(message),
			onIdle: () => this.#pushPrepEvent({ kind: "idle" }),
			onCardReady: itemId => this.#pushPrepEvent({ kind: "ready", itemId }),
		});
	}

	getLookaheadManager(): CoordinatorLookaheadManager {
		return this.#lookahead;
	}

	getDialogQueue(): NonPreemptiveDialogQueue {
		return this.#dialogQueue;
	}

	getBackgroundChecksPromise(): Promise<BackgroundChecksSummary> | undefined {
		return this.#backgroundChecksPromise;
	}

	#pushPrepEvent(event: { kind: "ready"; itemId: string } | { kind: "idle" }): void {
		this.#prepEvents.push(event);
		const waiter = this.#prepEventWaiter;
		this.#prepEventWaiter = undefined;
		waiter?.();
	}

	/** The single wait point for "a preparation finished or everything settled"; nothing else resolves it. */
	#nextPrepEvent(): Promise<{ kind: "ready"; itemId: string } | { kind: "idle" }> {
		const queued = this.#prepEvents.shift();
		if (queued) return Promise.resolve(queued);
		const next = Promise.withResolvers<{ kind: "ready"; itemId: string } | { kind: "idle" }>();
		this.#prepEventWaiter = () => next.resolve(this.#prepEvents.shift()!);
		return next.promise;
	}

	dispose(): void {
		this.#lookahead.dispose();
		this.#pushPrepEvent({ kind: "idle" });
	}

	/**
	 * Records observed outcomes for scored items that resolved since the last run, off the first-card
	 * path. Skipped when a state dir override comes without its agent dir: the telemetry DB would then
	 * belong to a different state than the one just read.
	 */
	#scheduleOutcomeReconcile(): void {
		if (this.#host.stateDir && !this.#host.agentDir) return;
		const agentDir = this.#host.agentDir;
		const stateDir = resolveCoordinatorStateDir({ agentDir, stateDir: this.#host.stateDir });
		setTimeout(() => {
			try {
				reconcileCoordinatorObservedOutcomes({ agentDir, stateDir });
			} catch {
				// Calibration bookkeeping must never break the coordinator.
			}
		}, 0);
	}

	async start(): Promise<CoordinatorPipelineStartResult> {
		this.#commandStartedAtMs = performance.now();
		const loaded = this.#reloadQueue();

		if (!loaded.ok) {
			const errMsg = loaded.errorMessage ?? `Coordinator state error: ${loaded.status}`;
			if (this.#host.showError) {
				this.#host.showError(errMsg);
			} else {
				this.#host.showStatus?.(errMsg);
			}
			return {
				status: loaded.status === "error_state_missing" ? "error_state_missing" : "error_state_unreadable",
				errorMessage: errMsg,
				decisionsHandled: 0,
			};
		}

		this.#scheduleOutcomeReconcile();

		if (loaded.rankedItems.length === 0) {
			this.#host.showStatus?.(
				`🧭 Координатор: в выбранной области нет открытых пунктов, ожидающих решения ${loadCoordinatorProfile(this.#host.agentDir).userName.genitive}.`,
			);
			return {
				status: "empty_queue",
				decisionsHandled: 0,
			};
		}

		// Reasons the screen hook gave for refusing a structurally ready card.
		const gateRejections = new Map<string, string>();
		let queue = loaded;
		const firstShowable = await this.#pickNextShowableItem(queue, gateRejections);
		if (firstShowable) {
			const presented = await this.#presentFrom(firstShowable, queue, gateRejections);
			if (presented) return presented;
			// Every candidate lost its screen at the display boundary: prepare, as with none at all.
			queue = this.#reloadQueue();
		}

		recordCoordinatorMetricEvent({
			kind: "lookahead_miss",
			agentDir: this.#host.agentDir,
		});
		const metrics = getCoordinatorProductMetrics(this.#host.agentDir);
		const etaText = formatCoordinatorPrepEta(metrics.prepDurationMsP50);

		// A fresh card the hook refused is prepared again once, with the refusal in its brief.
		const forcedOnce = new Set<string>();
		const forcePrepIds = new Set<string>();
		for (const [itemId, reason] of gateRejections) {
			if (this.#lookahead.getOutcome(itemId)) continue;
			forcePrepIds.add(itemId);
			forcedOnce.add(itemId);
			this.#lookahead.setPrepNote(itemId, reason);
		}
		const sched = this.#lookahead.scheduleLookahead(queue.rankedItems, {
			nothingReady: true,
			enabled: this.#host.lookaheadEnabled,
			forcePrepIds,
		});
		const preparingItemIds = [...sched.startedIds];
		if (sched.startedIds.length === 0 && sched.inFlightIds.length === 0) {
			const state = this.#prepStateSummary(gateRejections);
			return this.#preparationFailed(
				state ? `Подготовка карточек не запущена: ${state}` : "Подготовка карточек не запущена.",
			);
		}
		const prepNames = this.#describePrepTargets(
			sched.startedIds.length > 0 ? sched.startedIds : sched.queuedIds,
			queue,
		);
		this.#host.showStatus?.(
			`🧭 Координатор: свежих проверенных карточек нет — готовлю в фоне: ${prepNames} · экран появится сам · ETA: ${etaText}`,
		);

		while (true) {
			const event = await withinPreparationDeadline(this.#nextPrepEvent(), this.#host.preparationTimeoutMs);
			if (!event) {
				const seconds = Math.max(1, Math.round((this.#host.preparationTimeoutMs ?? 0) / 1000));
				const state = this.#prepStateSummary(gateRejections);
				return this.#preparationFailed(
					`Срок ожидания подготовки (${seconds} с) истёк. Состояние: ${state ?? "подготовки не запускались"}`,
				);
			}
			const reloaded = this.#reloadQueue();
			const showable = await this.#pickNextShowableItem(reloaded, gateRejections);
			if (showable) {
				const presented = await this.#presentFrom(showable, reloaded, gateRejections, {
					etaText,
					preparingItemIds,
				});
				if (presented) return presented;
			}
			if (event.kind === "ready") {
				// The card this preparation produced still has no showable screen: hand the hook's
				// refusal to a second preparation, at most once per item and run.
				const reason = gateRejections.get(event.itemId);
				const item = reloaded.rankedItems.find(it => it.id === event.itemId);
				if (reason && item && !forcedOnce.has(event.itemId)) {
					forcedOnce.add(event.itemId);
					this.#lookahead.setPrepNote(event.itemId, reason);
					if (this.#lookahead.prepareAgain(item, this.#host.lookaheadEnabled)) {
						preparingItemIds.push(event.itemId);
					}
				}
			}
			if (event.kind === "idle" && !this.#lookahead.isBusy()) {
				const state = this.#prepStateSummary(gateRejections);
				return this.#preparationFailed(
					`Подготовка завершилась без готовой карточки. Причины: ${state ?? "причины не сообщены"}`,
				);
			}
		}
	}

	/**
	 * Runs the question loop from `item`. Returns the pipeline result, or `undefined` when no screen
	 * was shown because every candidate lost its screen at the display boundary.
	 */
	async #presentFrom(
		item: RankedCoordinatorItemWithCard,
		loaded: CoordinatorQueueStateLoadResult,
		gateRejections: Map<string, string>,
		preparation?: { etaText: string; preparingItemIds: string[] },
	): Promise<CoordinatorPipelineStartResult | undefined> {
		recordCoordinatorMetricEvent({
			kind: "lookahead_hit",
			itemId: item.id,
			agentDir: this.#host.agentDir,
		});
		const outcome = await this.#runQuestionLoop(item, loaded, gateRejections);
		if (this.#failure) return this.#failure;
		if (outcome === "nothing_showable") return undefined;
		return {
			status: "presented_ready_card",
			firstItemId: this.#firstShownItemId ?? item.id,
			ttfqMs: this.#firstTtfqMs,
			...preparation,
			decisionsHandled: this.#decisionsHandled,
		};
	}

	/** `id (P1[, reason])` for the preparations actually started, not for a rank window. */
	#describePrepTargets(ids: readonly string[], loaded: CoordinatorQueueStateLoadResult): string {
		if (ids.length === 0) return "очередь подготовки пуста";
		const byId = new Map(loaded.rankedItems.map(item => [item.id, item]));
		return ids
			.slice(0, 4)
			.map(id => {
				const item = byId.get(id);
				if (!item) return id;
				const reason = item.card.notPresentableReason;
				return `${id} (${item.priority ?? "P1"}${reason ? `, ${reason}` : ""})`;
			})
			.join(", ");
	}

	/** Why each item has no showable screen: its preparation outcome, the hook's refusal, or a running job. */
	#prepStateSummary(gateRejections: ReadonlyMap<string, string>): string | undefined {
		const parts: string[] = [];
		for (const outcome of this.#lookahead.getOutcomes()) {
			const hookReason = gateRejections.get(outcome.itemId);
			const reason = [
				outcome.reason ??
					(outcome.status === "ready" ? "карточка готова, но экран не прошёл проверку" : outcome.status),
				hookReason ? `хук: ${hookReason}` : "",
			]
				.filter(Boolean)
				.join("; ");
			parts.push(`${outcome.itemId} — ${reason}`);
		}
		// A long list of refused cards is not news: name the highest-ranked ones and count the rest.
		const refused = [...gateRejections].filter(([itemId]) => !this.#lookahead.getOutcome(itemId));
		for (const [itemId, reason] of refused.slice(0, GATE_REJECTIONS_NAMED)) {
			parts.push(`${itemId} — экран отклонён хуком: ${reason}`);
		}
		if (refused.length > GATE_REJECTIONS_NAMED) {
			parts.push(`хук отклонил ещё карточек: ${refused.length - GATE_REJECTIONS_NAMED}`);
		}
		const inFlight = this.#lookahead.getInFlightIds();
		if (inFlight.length > 0) parts.push(`ещё готовятся: ${inFlight.join(", ")}`);
		return parts.length > 0 ? parts.join("; ") : undefined;
	}

	async #preparationFailed(reason: string): Promise<CoordinatorPipelineStartResult> {
		// Not showing a screen is no reason to abort preparations that are still running.
		this.#lookahead.stopScheduling();
		const message = `Координатор: ${reason} Перехожу к модельному разбору; внешние действия не разрешены.`;
		(this.#host.showError ?? this.#host.showStatus)?.(message);
		await this.#host.fallbackToModel?.(message);
		this.#failure = { status: "error_preparation", errorMessage: message, decisionsHandled: this.#decisionsHandled };
		return this.#failure;
	}

	#reloadQueue(): CoordinatorQueueStateLoadResult {
		return loadCoordinatorQueueAndCards({
			agentDir: this.#host.agentDir,
			stateDir: this.#host.stateDir,
			domain: this.#host.domain,
			// A preparation reports its own live-read time; without it a fresh card read as stale.
			verifiedAtOverrides: this.#lookahead.getVerifiedAtOverrides(),
		});
	}

	async #gateVerdict(card: CoordinatorCardRecord): Promise<CoordinatorDecisionScreenVerdict> {
		const key = `${card.cardMtimeMs}:${card.askMtimeMs}`;
		const cached = this.#gateVerdicts.get(card.itemId);
		if (cached && cached.key === key && Date.now() - cached.atMs <= DECISION_SCREEN_VERDICT_TTL_MS) {
			return cached.verdict;
		}
		let verdict: CoordinatorDecisionScreenVerdict;
		try {
			verdict = this.#host.checkDecisionScreen
				? await this.#host.checkDecisionScreen(card)
				: await checkCoordinatorDecisionScreen(card, { agentDir: this.#host.agentDir, stateDir: this.#stateDir });
		} catch (error) {
			// A gate defect must never block a dialog: the screen shows and the status line says why.
			verdict = {
				verdict: "unavailable",
				reason: `проверка экрана упала: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
		this.#gateVerdicts.set(card.itemId, { key, verdict, atMs: Date.now() });
		return verdict;
	}

	/**
	 * First structurally ready candidate, in rank order, whose screen the hook accepts. The hook runs
	 * for five candidates at a time and the walk goes on until one passes or none are left: stopping
	 * after the first five let five refused cards hide every card ranked below them. Verdicts are
	 * cached per pair of card files, so a later walk re-runs the hook only for cards that changed.
	 */
	async #pickNextShowableItem(
		loaded: CoordinatorQueueStateLoadResult,
		gateRejections: Map<string, string>,
	): Promise<RankedCoordinatorItemWithCard | undefined> {
		const candidates = loaded.presentableItems.filter(item => !this.#decidedInSession.has(item.id));
		for (let offset = 0; offset < candidates.length; offset += DECISION_SCREEN_CANDIDATES) {
			const batch = candidates.slice(offset, offset + DECISION_SCREEN_CANDIDATES);
			const verdicts = await Promise.all(batch.map(item => this.#gateVerdict(item.card)));
			for (const [index, verdict] of verdicts.entries()) {
				const candidate = batch[index]!;
				if (verdict.verdict === "rejected") {
					gateRejections.set(candidate.id, verdict.reason);
					continue;
				}
				gateRejections.delete(candidate.id);
				if (verdict.verdict === "unavailable" && !this.#gateUnavailableReported) {
					this.#gateUnavailableReported = true;
					this.#host.showStatus?.(
						`🧭 Координатор: проверка экрана хуком недоступна (${verdict.reason}) — показываю без неё.`,
					);
				}
				return candidate;
			}
		}
		return undefined;
	}

	async #runQuestionLoop(
		initialItem: RankedCoordinatorItemWithCard,
		initialLoaded: CoordinatorQueueStateLoadResult,
		gateRejections: Map<string, string>,
	): Promise<"done" | "nothing_showable"> {
		let currentItem: RankedCoordinatorItemWithCard | undefined = initialItem;
		let currentLoaded = initialLoaded;
		let previousAnswerAtPerfMs: number | undefined;

		while (currentItem) {
			let itemToPresent: RankedCoordinatorItemWithCard = currentItem;
			// Set when the card lost its showable screen while the dialog waited for its slot.
			let notShown = false;
			let hookRefusal: string | undefined;

			let shownAtEpochMs = Date.now();
			const dialogResult = await this.#dialogQueue.enqueue<ExtensionAskDialogResult>({
				itemId: itemToPresent.id,
				kind: "new_question",
				questions: itemToPresent.card.askQuestions,
				onBeforePresent: async () => {
					// The queue can wait behind another dialog: revalidate at the
					// actual display boundary, including freshness and changed files.
					const latest = this.#reloadQueue().presentableItems.find(it => it.id === itemToPresent.id);
					if (!latest) {
						notShown = true;
						return;
					}
					itemToPresent = latest;
					// The card files can change while the queue waits; the hook checks the text
					// about to be shown, and its verdict is cached until either file changes.
					const verdict = await this.#gateVerdict(itemToPresent.card);
					if (verdict.verdict === "rejected") {
						notShown = true;
						hookRefusal = verdict.reason;
						return;
					}
					this.#lookahead.markShown(itemToPresent.id);
					if (itemToPresent.card.isStale) {
						recordCoordinatorMetricEvent({
							kind: "stale_shown",
							itemId: itemToPresent.id,
							agentDir: this.#host.agentDir,
						});
					}
					if (itemToPresent.card.askSynthesized) {
						recordCoordinatorMetricEvent({
							kind: "ask_synthesized",
							itemId: itemToPresent.id,
							agentDir: this.#host.agentDir,
						});
					}
					await this.#host.renderScreenMessage(itemToPresent.card.renderedScreen, itemToPresent);
				},
				present: settle => {
					if (notShown) {
						settle(undefined);
						return;
					}
					const onMounted = () => {
						shownAtEpochMs = Date.now();
						const nowPerf = performance.now();
						if (!this.#firstDialogMounted) {
							this.#firstDialogMounted = true;
							this.#firstShownItemId = itemToPresent.id;
							const ttfqMs = Math.max(0, Math.round((nowPerf - this.#commandStartedAtMs) * 1000) / 1000);
							this.#firstTtfqMs = ttfqMs;
							recordCoordinatorMetricEvent({
								kind: "ttfq",
								itemId: itemToPresent.id,
								latencyMs: ttfqMs,
								freshItemsCount: currentLoaded.freshPresentableItems.length,
								totalItemsCount: Math.max(1, currentLoaded.awaitingYuriCount),
								agentDir: this.#host.agentDir,
							});
							// Start background lookahead and startup checks AFTER first dialog is mounted
							const lookahead = this.#lookahead.scheduleLookahead(currentLoaded.rankedItems, {
								currentShownItem: itemToPresent,
								enabled: this.#host.lookaheadEnabled,
							});
							// Names come from the preparations this call started, not from a rank window.
							if (lookahead.startedIds.length > 0) {
								this.#host.showStatus?.(
									`🧭 В фоне готовлю: ${this.#describePrepTargets(lookahead.startedIds, currentLoaded)} — пока показываю готовый пункт ${itemToPresent.id}`,
								);
							}
							if (this.#host.runBackgroundChecks !== false) {
								this.#backgroundChecksPromise = runCoordinatorBackgroundChecks({
									agentDir: this.#host.agentDir,
									customRunner: this.#host.backgroundChecksRunner,
								});
								void this.#backgroundChecksPromise
									.then(summary => {
										this.#host.showStatus?.(summary.summaryLine);
									})
									.catch(() => {});
							}
						} else if (previousAnswerAtPerfMs !== undefined) {
							const waitMs = Math.max(0, Math.round((nowPerf - previousAnswerAtPerfMs) * 1000) / 1000);
							previousAnswerAtPerfMs = undefined;
							recordCoordinatorMetricEvent({
								kind: "next_question_wait",
								itemId: itemToPresent.id,
								latencyMs: waitMs,
								agentDir: this.#host.agentDir,
							});
							this.#lookahead.scheduleLookahead(currentLoaded.rankedItems, {
								currentShownItem: itemToPresent,
								enabled: this.#host.lookaheadEnabled,
							});
						}
					};

					void this.#host
						.openDecisionDialog(itemToPresent.card.askQuestions, itemToPresent, onMounted)
						.then(res => settle(res))
						.catch(() => settle(undefined));
				},
			});
			if (notShown) {
				// One card without a showable screen is one refused candidate, not a reason to hand
				// the whole queue to the model: take the next one, and prepare when there is none.
				if (hookRefusal) gateRejections.set(itemToPresent.id, hookRefusal);
				currentLoaded = this.#reloadQueue();
				currentItem = await this.#pickNextShowableItem(currentLoaded, gateRejections);
				if (currentItem) continue;
				if (!this.#firstDialogMounted) return "nothing_showable";
				this.#scheduleAfterMiss(currentLoaded, gateRejections);
				break;
			}

			const answeredAtEpochMs = Date.now();
			const answeredAtPerfMs = performance.now();
			const parsedAnswer = parseCoordinatorDialogAnswer(dialogResult, itemToPresent.card.askQuestions);
			if (parsedAnswer.cancelled) {
				break;
			}
			// A preliminary screen cannot authorize even staging a draft. Re-read
			// after delta preparation and ask again against the fresh screen.
			const latest = this.#reloadQueue();
			if (
				itemToPresent.card.isStale ||
				latest.rankedItems.find(it => it.id === itemToPresent.id)?.card.isStale !== false
			) {
				this.#host.showStatus?.("Предварительно: выбор не разрешает внешних действий. Жду дельта-чтение.");
				// Wait for this item's own preparation: waiting for every running job let an
				// unrelated card decide whether the refresh counted as finished.
				await this.#lookahead.waitForItem(itemToPresent.id);
				currentLoaded = this.#reloadQueue();
				const refreshed: RankedCoordinatorItemWithCard | undefined = currentLoaded.presentableItems.find(
					it => it.id === itemToPresent.id && !it.card.isStale,
				);
				if (!refreshed) {
					// The refresh may have finished and failed: say why instead of "not finished".
					const outcome = this.#lookahead.getOutcome(itemToPresent.id);
					await this.#preparationFailed(
						outcome?.reason
							? `Дельта-чтение ${itemToPresent.id} не дало свежего экрана: ${outcome.reason}.`
							: `Дельта-чтение ${itemToPresent.id} не дало свежего экрана; требуется новый проверенный экран.`,
					);
					break;
				}
				currentItem = refreshed;
				continue;
			}

			this.#decidedInSession.add(itemToPresent.id);
			this.#decisionsHandled += 1;
			const decisionSeconds = Math.max(0, (answeredAtEpochMs - shownAtEpochMs) / 1000);

			// Update dialog queue priority state so any continuation / send confirmation for this item goes before new questions
			this.#dialogQueue.markDecision(itemToPresent.id, {
				choice: parsedAnswer.choice,
				answerText: parsedAnswer.customText ?? parsedAnswer.chosenLabel,
				isSelfSend: parsedAnswer.isSelfSend,
			});

			// (a) Non-blocking decision logging (`metrics.py log-decision` + telemetry)
			void logCoordinatorDecision({
				itemId: itemToPresent.id,
				choice: parsedAnswer.choice,
				decisionSeconds,
				agentDir: this.#host.agentDir,
				runMetricsScript: this.#host.runMetricsLogDecisionScript,
			});

			const execInput: CoordinatorDecisionExecutionInput = {
				itemId: itemToPresent.id,
				title: itemToPresent.title,
				choice: parsedAnswer.choice,
				chosenLabel: parsedAnswer.chosenLabel,
				customText: parsedAnswer.customText,
				note: parsedAnswer.note,
				shownAtIso: new Date(shownAtEpochMs).toISOString(),
				answeredAtIso: new Date(answeredAtEpochMs).toISOString(),
				decisionSeconds,
				cardPath: itemToPresent.card.cardPath,
				draftPath:
					typeof itemToPresent.card.frontmatter.draft === "string" &&
					itemToPresent.card.frontmatter.draft !== "none"
						? itemToPresent.card.frontmatter.draft
						: undefined,
				target:
					typeof itemToPresent.card.frontmatter.target === "string"
						? itemToPresent.card.frontmatter.target
						: itemToPresent.target,
				recipient: itemToPresent.recipient,
				agentDir: this.#host.agentDir,
			};
			const execPrompt = buildCoordinatorExecutionPrompt(execInput);

			// (b) Send execution to the main LLM (fire-and-forget so presenting the next question never waits for LLM)
			void Promise.try(() => this.#host.dispatchExecutionToLlm(execPrompt, execInput)).catch(() => {});

			// If Yuri's answer means he sends himself, keep that item's follow-up first (do not auto-push a new topic on top)
			if (parsedAnswer.isSelfSend) {
				break;
			}

			// (c) Immediately present the next ready item
			previousAnswerAtPerfMs = answeredAtPerfMs;
			currentLoaded = this.#reloadQueue();
			const nextReady = await this.#pickNextShowableItem(currentLoaded, gateRejections);
			if (nextReady) {
				recordCoordinatorMetricEvent({
					kind: "lookahead_hit",
					itemId: nextReady.id,
					agentDir: this.#host.agentDir,
				});
				currentItem = nextReady;
			} else {
				const remainingUndecided = currentLoaded.rankedItems.filter(it => !this.#decidedInSession.has(it.id));
				if (remainingUndecided.length > 0) this.#scheduleAfterMiss(currentLoaded, gateRejections);
				currentItem = undefined;
			}
		}
		return "done";
	}

	/** Nothing is showable right now: note the miss and prepare what comes next, refused screens included. */
	#scheduleAfterMiss(loaded: CoordinatorQueueStateLoadResult, gateRejections: ReadonlyMap<string, string>): void {
		recordCoordinatorMetricEvent({
			kind: "lookahead_miss",
			agentDir: this.#host.agentDir,
		});
		const forcePrepIds = new Set([...gateRejections.keys()].filter(itemId => !this.#lookahead.getOutcome(itemId)));
		for (const itemId of forcePrepIds) {
			const reason = gateRejections.get(itemId);
			if (reason) this.#lookahead.setPrepNote(itemId, reason);
		}
		this.#lookahead.scheduleLookahead(loaded.rankedItems, {
			nothingReady: true,
			enabled: this.#host.lookaheadEnabled,
			forcePrepIds,
		});
		// Every slot can be busy with other preparations. The refused card ranked first is the next
		// decision, so its repair is queued regardless; the rest stay bounded by the slots above.
		const nextRefused = loaded.rankedItems.find(item => forcePrepIds.has(item.id));
		if (nextRefused) this.#lookahead.prepareAgain(nextRefused, this.#host.lookaheadEnabled);
	}
}

function createCoordinatorScreenAssistantMessage(screenMarkdown: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: screenMarkdown }],
		api: "openai-responses",
		provider: "coordinator",
		model: "ready-card",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

/** `/coordinator` runs one pipeline per session; a second run shares the first instead of racing it. */
const activeCoordinatorPipelines = new Map<
	string,
	{ promise: Promise<CoordinatorPipelineStartResult>; domain: string; preparing: () => string }
>();

/**
 * TUI adapter for `/coordinator [domain]`: connects `InteractiveModeContext` to `CoordinatorPipelineSession`.
 */
export async function runCoordinatorTuiPipeline(
	ctx: {
		session: {
			sessionId?: string;
			isStreaming?: boolean;
			/**
			 * The live tool session — the same object the `task` tool gets, so a prepared subagent
			 * sees skills, rules and context files. Without it there is no production prep runner.
			 */
			toolSession?: ToolSession;
			agent?: {
				appendMessage?: (msg: AssistantMessage) => void;
			};
			prompt: (text: string, options?: { synthetic?: boolean }) => Promise<unknown>;
			followUp: (text: string, images?: undefined, options?: { synthetic?: boolean }) => Promise<unknown>;
			sendCustomMessage?: (
				payload: { customType: string; content: string; display?: boolean; attribution?: "agent" | "user" },
				options?: { deliverAs?: "nextTurn" | "followUp" | "steer" | "aside"; triggerTurn?: boolean },
			) => Promise<boolean>;
		};
		sessionManager?: {
			getSessionId?: () => string;
			appendMessage?: (msg: AssistantMessage) => string;
		};
		ui?: {
			requestRender?: () => void;
		};
		addMessageToChat?: (msg: AssistantMessage) => unknown;
		getToolUIContext?: () =>
			| {
					askDialog?: (
						questions: ExtensionAskDialogQuestion[],
						dialogOptions?: {
							signal?: AbortSignal;
							onMounted?: () => void;
							[BYPASS_COORDINATOR_DIALOG_QUEUE]?: boolean;
						},
					) => Promise<ExtensionAskDialogResult | undefined>;
			  }
			| undefined;
		showStatus: (msg: string) => void;
		showError?: (msg: string) => void;
	},
	rawArgs: string,
	options?: {
		agentDir?: string;
		stateDir?: string;
		lookaheadEnabled?: boolean;
		prepRunner?: CoordinatorPrepRunner;
		runBackgroundChecks?: boolean;
		runMetricsLogDecisionScript?: boolean;
		preparationTimeoutMs?: number;
	},
): Promise<CoordinatorPipelineStartResult> {
	const sessionId = ctx.sessionManager?.getSessionId?.() ?? ctx.session.sessionId ?? "default";
	const dialogQueue = getCoordinatorDialogQueue(sessionId);
	const domain = rawArgs.trim().split(/\s+/)[0] || "all";

	// A second `/coordinator` typed while the first still prepares would start a second pipeline,
	// duplicate every preparation and (before the shared prep runner) collide on agent ids.
	const running = activeCoordinatorPipelines.get(sessionId);
	if (running) {
		const preparing = running.preparing();
		ctx.showStatus(
			`🧭 Координатор уже работает в этой сессии (область: ${running.domain}; готовятся: ${preparing || "—"}). Повторный запуск не нужен: экран или причина отказа появятся сами.${preparing ? " Остановить подготовку: /jobs kill <id>." : ""}`,
		);
		return running.promise;
	}

	const toolSession = ctx.session.toolSession;
	const prepRunner = options?.prepRunner ?? (toolSession ? createSubagentPrepRunner(toolSession) : undefined);
	let pipeline: CoordinatorPipelineSession | undefined;

	const promise = (async () => {
		const session = new CoordinatorPipelineSession({
			sessionId,
			agentDir: options?.agentDir,
			stateDir: options?.stateDir,
			domain,
			lookaheadEnabled: options?.lookaheadEnabled,
			dialogQueue,
			prepRunner,
			checkDecisionScreen: card =>
				checkCoordinatorDecisionScreen(card, {
					agentDir: options?.agentDir,
					stateDir: options?.stateDir,
				}),
			runBackgroundChecks: options?.runBackgroundChecks,
			runMetricsLogDecisionScript: options?.runMetricsLogDecisionScript,
			preparationTimeoutMs: options?.preparationTimeoutMs,
			fallbackToModel: async reason => {
				const prompt = `/skill:coordinator ${rawArgs}\n${reason}\nСначала дельта-чтение и полный экран решения. Ничего не отправлять и не менять во внешних системах.`;
				if (ctx.session.isStreaming) await ctx.session.followUp(prompt, undefined, { synthetic: true });
				else {
					try {
						await ctx.session.prompt(prompt, { synthetic: true });
					} catch (error) {
						if (!(error instanceof AgentBusyError)) throw error;
						await ctx.session.followUp(prompt, undefined, { synthetic: true });
					}
				}
			},
			showStatus: msg => ctx.showStatus(msg),
			showError: msg => (ctx.showError ? ctx.showError(msg) : ctx.showStatus(msg)),
			renderScreenMessage: async screenMarkdown => {
				const assistantMsg = createCoordinatorScreenAssistantMessage(screenMarkdown);
				if (ctx.addMessageToChat) {
					ctx.addMessageToChat(assistantMsg);
					ctx.ui?.requestRender?.();
				} else {
					ctx.showStatus(screenMarkdown);
				}
				// Enter session context so the executor LLM sees the exact screen Yuri saw
				if (!ctx.session.isStreaming && ctx.session.agent?.appendMessage) {
					ctx.session.agent.appendMessage(assistantMsg);
					ctx.sessionManager?.appendMessage?.(assistantMsg);
				} else if (ctx.session.sendCustomMessage) {
					await ctx.session.sendCustomMessage(
						{
							customType: "coordinator-screen",
							content: screenMarkdown,
							display: false,
							attribution: "agent",
						},
						{ deliverAs: "nextTurn", triggerTurn: false },
					);
				}
			},
			openDecisionDialog: async (questions, _item, onMounted) => {
				const toolUi = ctx.getToolUIContext?.();
				if (toolUi?.askDialog) {
					return toolUi.askDialog(questions, { [BYPASS_COORDINATOR_DIALOG_QUEUE]: true, onMounted });
				}
				return undefined;
			},
			dispatchExecutionToLlm: async execPrompt => {
				if (ctx.session.isStreaming) {
					await ctx.session.followUp(execPrompt, undefined, { synthetic: true });
					return;
				}
				try {
					await ctx.session.prompt(execPrompt, { synthetic: true });
				} catch (err) {
					if (!(err instanceof AgentBusyError)) throw err;
					await ctx.session.followUp(execPrompt, undefined, { synthetic: true });
				}
			},
		});
		pipeline = session;
		return session.start();
	})();

	activeCoordinatorPipelines.set(sessionId, {
		promise,
		domain,
		preparing: () => pipeline?.getLookaheadManager().getInFlightIds().join(", ") ?? "",
	});
	void promise
		.finally(() => {
			if (activeCoordinatorPipelines.get(sessionId)?.promise === promise) {
				activeCoordinatorPipelines.delete(sessionId);
			}
		})
		.catch(() => {});
	return promise;
}
