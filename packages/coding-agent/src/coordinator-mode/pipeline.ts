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
import type { ToolSession } from "../tools";
import { reserveStructuredSubagentId, runStructuredSubagent } from "../task/structured-subagent";
import {
	type CoordinatorCardRecord,
	type CoordinatorQueueStateLoadResult,
	loadCoordinatorCardRecord,
	loadCoordinatorQueueAndCards,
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
export const DEFAULT_PREPARATION_TIMEOUT_MS = 30_000;

async function withinPreparationDeadline<T>(promise: Promise<T>, timeoutMs: number): Promise<T | undefined> {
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

export function buildCoordinatorPrepBrief(
	item: RankedCoordinatorItemWithCard,
	stateDir: string,
	agentDir?: string,
): string {
	const baseAgentDir = agentDir?.trim() ? path.resolve(agentDir.trim()) : getAgentDir();
	const templateCandidates = [
		path.join(baseAgentDir, "skills", "coordinator", "references", "brief-template.md"),
		path.join(os.homedir(), ".omp", "agent", "skills", "coordinator", "references", "brief-template.md"),
	];
	let templateRefNote = "";
	for (const candidate of templateCandidates) {
		try {
			if (fsSync.existsSync(candidate)) {
				templateRefNote = `Шаблон подготовки: ${candidate}`;
				break;
			}
		} catch {
			// Ignore
		}
	}

	const cardsDir = path.join(stateDir, "cards");
	const cardPath = path.join(cardsDir, `${item.id}.md`);
	const askPath = path.join(cardsDir, `${item.id}.ask.json`);
	const draftsDir = path.join(path.dirname(stateDir), "send-drafts");
	const draftPath = path.join(draftsDir, `${item.id}.md`);
	const refreshNote =
		item.card.exists && item.card.isStale
			? `Карточка ${cardPath} старше 60 минут (last_verified_at=${item.last_verified_at ?? "нет"}): выполни дельта-чтение в системе-владельце и обнови до свежего состояния v9.`
			: `Собери карточку v9 с нуля по первоисточникам.`;

	return [
		`# Target`,
		`Пункт \`${item.id}\` · область \`${item.normalizedDomain}\` · приоритет \`${item.priority ?? "P1"}\` · получатель \`${item.recipient ?? "—"}\` · цель \`${item.goal_id ?? "W1"}\`.`,
		`Заголовок: ${item.title}`,
		`Объект/канал: ${item.target ?? "—"} (${item.channel ?? "—"})`,
		`Текущий вопрос: ${item.decision_ask ?? item.title}`,
		`Известные факты: ${item.evidence_summary ?? item.situation ?? "требуется проверка первоисточника"}`,
		templateRefNote,
		refreshNote,
		"",
		`# Change`,
		`1. Прочитай skill://spider, ~/.omp/agent/skills/coordinator/references/decision-screen.md и card-template.md.`,
		`2. Проверь живое состояние в системе-владельце (только чтение; история >48 ч — skill://corp-archive).`,
		`3. Запиши карточку \`${cardPath}\` с полным разделом \`## Экран\` (все 15 обязательных блоков) и компактный JSON окна выбора \`${askPath}\` (варианты A/B/C с \`label\` ≤60 зн. и \`description\` ≤2 строк ≥20 зн., БЕЗ поля \`preview\`). Если есть внешний ответ — запиши черновик в \`${draftPath}\`.`,
		`4. Собери HTML через \`python3 ~/.omp/agent/skills/coordinator/scripts/render_card.py ${cardPath}\` и проверь через \`bun ~/.omp/agent/hooks/pre/ask-guard.ts --screen ${cardPath} < ${askPath}\`.`,
		"",
		`# Границы`,
		`Только чтение внешних систем. Ничего не отправлять, не менять \`state.json\`, не вызывать writer-команды \`coord_ctl.py\`.`,
		"",
		`# Acceptance`,
		`Верни structured output JSON со схемой: { status: "ready" | "blocked", card_path: "${cardPath}", ask_path: "${askPath}", delta_for_writer: { ... }, blocked_reason: null | "..." }.`,
	]
		.filter(Boolean)
		.join("\n");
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

	dispose(): void {
		this.#disposed = true;
		this.#pendingQueue = [];
		this.#abortController.abort();
	}

	async waitForAll(): Promise<void> {
		while (this.#inFlight.size > 0 || this.#pendingQueue.length > 0) {
			const current = [...this.#inFlight.values()];
			if (current.length > 0) {
				await Promise.allSettled(current);
			} else {
				break;
			}
		}
	}

	/**
	 * Schedules background prep jobs for:
	 * 1. `currentShownItem` if its card is stale (`shown_stale_refresh` — refreshed first).
	 * 2. Up to `K = 2` next items (or up to `maxConcurrent = 3` when `zeroReadyAtLaunch` is true)
	 *    that lack a fresh presentable card, ordered stale-first (`lookahead_stale` before `lookahead_missing`).
	 */
	scheduleLookahead(
		rankedItems: readonly RankedCoordinatorItemWithCard[],
		options?: {
			currentShownItem?: RankedCoordinatorItemWithCard;
			zeroReadyAtLaunch?: boolean;
			enabled?: boolean;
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

		const targetWindow = options?.zeroReadyAtLaunch ? this.maxConcurrent : this.lookaheadK;
		const remainingLookaheadSlots = Math.max(0, targetWindow - activeLookaheadCount);

		if (remainingLookaheadSlots > 0) {
			// Candidates in rank order excluding shown, in-flight, queued, and already-completed items
			const eligible = rankedItems.filter(
				it =>
					it.id !== shownStale?.id &&
					!this.#shownItemIds.has(it.id) &&
					!this.#inFlight.has(it.id) &&
					!this.#completedInSession.has(it.id) &&
					!this.#pendingQueue.some(p => p.item.id === it.id),
			);

			// Filter to items that do NOT already have a fresh presentable card
			const needingPrep = eligible.filter(it => !it.card.fresh);

			// Order stale v9 cards first (fast delta refresh) before legacy/missing cards in rank order
			const staleV9Group = needingPrep.filter(it => it.card.presentable && it.card.isStale);
			const nonV9OrMissingGroup = needingPrep.filter(it => !(it.card.presentable && it.card.isStale));
			const orderedCandidates = [...staleV9Group, ...nonV9OrMissingGroup].slice(0, remainingLookaheadSlots);

			for (const candidate of orderedCandidates) {
				const priorityKind: CoordinatorPrepPriorityKind =
					candidate.card.presentable && candidate.card.isStale ? "lookahead_stale" : "lookahead_missing";
				this.#pendingQueue.push({
					item: candidate,
					priorityKind,
					seq: ++this.#seq,
				});
			}
		}

		this.#pendingQueue.sort((a, b) => {
			const rankDiff = prepPriorityRank(a.priorityKind) - prepPriorityRank(b.priorityKind);
			if (rankDiff !== 0) return rankDiff;
			return a.seq - b.seq;
		});

		this.#pumpQueue();

		const startedNow = [...this.#inFlight.keys()].filter(id => !startedBefore.has(id));
		return {
			startedIds: startedNow,
			queuedIds: this.getPendingIds(),
			inFlightIds: this.getInFlightIds(),
		};
	}

	#pumpQueue(): void {
		if (this.#disposed) return;
		while (this.#inFlight.size < this.maxConcurrent && this.#pendingQueue.length > 0) {
			const nextTask = this.#pendingQueue.shift()!;
			const itemId = nextTask.item.id;
			if (this.#inFlight.has(itemId) || this.#completedInSession.has(itemId)) {
				continue;
			}
			const tStart = performance.now();
			const brief = buildCoordinatorPrepBrief(nextTask.item, this.stateDir, this.agentDir);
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
					recordCoordinatorMetricEvent({
						kind: "prep_completed",
						itemId,
						latencyMs: durationMs,
						tier: "background",
						agentDir: this.agentDir,
					});
					const reloadedCard = loadCoordinatorCardRecord(itemId, this.stateDir, {
						cardPath: output.card_path || nextTask.item.card.cardPath,
						lastVerifiedAt:
							typeof output.delta_for_writer?.last_verified_at === "string"
								? output.delta_for_writer.last_verified_at
								: nextTask.item.last_verified_at,
					});
					if (output.status === "ready" && reloadedCard.presentable) {
						this.#onCardReady?.(itemId, output, reloadedCard);
					}
					return output;
				})
				.catch(error => {
					this.#onError?.(`Coordinator preparation failed for ${itemId}: ${error}`);
					return undefined;
				})
				.finally(() => {
					this.#inFlight.delete(itemId);
					this.#completedInSession.add(itemId);
					this.#pumpQueue();
					if (this.#inFlight.size === 0 && this.#pendingQueue.length === 0) this.#onIdle?.();
				});

			this.#inFlight.set(itemId, runPromise);
		}
	}
}

/**
 * Default production prep runner: spawns a background subagent via `runStructuredSubagent`
 * registered on the session's `AsyncJobManager` (visible in the TUI background jobs HUD).
 */
export function createSubagentPrepRunner(toolSession: ToolSession): CoordinatorPrepRunner {
	return async (request: CoordinatorPrepJobRequest): Promise<CoordinatorPrepStructuredOutput> => {
		const label = `coord-prep-${request.item.id.slice(0, 28)}`;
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
			const structuredData = execution.result.structuredOutput?.data;
			if (structuredData && typeof structuredData === "object" && "status" in structuredData) {
				const d = structuredData as Record<string, unknown>;
				return {
					status: d.status === "blocked" ? ("blocked" as const) : ("ready" as const),
					card_path:
						typeof d.card_path === "string"
							? d.card_path
							: path.join(request.stateDir, "cards", `${request.item.id}.md`),
					ask_path:
						typeof d.ask_path === "string"
							? d.ask_path
							: path.join(request.stateDir, "cards", `${request.item.id}.ask.json`),
					delta_for_writer:
						d.delta_for_writer && typeof d.delta_for_writer === "object"
							? (d.delta_for_writer as Record<string, unknown>)
							: {},
					blocked_reason: typeof d.blocked_reason === "string" ? d.blocked_reason : null,
				};
			}
			const cardPath = path.join(request.stateDir, "cards", `${request.item.id}.md`);
			const askPath = path.join(request.stateDir, "cards", `${request.item.id}.ask.json`);
			const checkCard = loadCoordinatorCardRecord(request.item.id, request.stateDir, { cardPath });
			return {
				status: checkCard.presentable ? ("ready" as const) : ("blocked" as const),
				card_path: cardPath,
				ask_path: askPath,
				delta_for_writer: {},
				blocked_reason: checkCard.presentable ? null : "Subagent completed without valid v9 card",
			};
		};

		if (!manager) {
			return executeSubagent(request.signal);
		}

		const { promise, resolve, reject } = Promise.withResolvers<CoordinatorPrepStructuredOutput>();
		manager.register(
			"task",
			label,
			async ({ signal, reportProgress, markRunning }) => {
				markRunning();
				const combinedSignal = request.signal ? AbortSignal.any([request.signal, signal]) : signal;
				try {
					const out = await executeSubagent(combinedSignal, reportProgress);
					resolve(out);
					return `Prepared card ${request.item.id} (${out.status})`;
				} catch (err) {
					reject(err);
					throw err;
				}
			},
			{ id, agentId: id, ownerId },
		);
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
	readonly #decidedInSession = new Set<string>();
	#waitingForFirstCard = false;
	#waitingResolve: ((itemId: string | undefined) => void) | undefined;
	#commandStartedAtMs = 0;
	#firstDialogMounted = false;
	#firstTtfqMs: number | undefined;
	#decisionsHandled = 0;
	#backgroundChecksPromise: Promise<BackgroundChecksSummary> | undefined;
	#failure: CoordinatorPipelineStartResult | undefined;

	constructor(host: CoordinatorPipelineHost) {
		this.#host = host;
		this.#dialogQueue = host.dialogQueue ?? getCoordinatorDialogQueue(host.sessionId);
		const stateDir = resolveCoordinatorStateDir({ agentDir: host.agentDir, stateDir: host.stateDir });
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
			onIdle: () => {
				if (this.#waitingForFirstCard) this.#waitingResolve?.(undefined);
			},
			onCardReady: itemId => {
				if (this.#waitingForFirstCard) {
					this.#waitingForFirstCard = false;
					const resolveWait = this.#waitingResolve;
					this.#waitingResolve = undefined;
					resolveWait?.(itemId);
				}
			},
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

	dispose(): void {
		this.#lookahead.dispose();
		if (this.#waitingResolve) {
			const r = this.#waitingResolve;
			this.#waitingResolve = undefined;
			r(undefined);
		}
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

		const firstReady = this.#pickNextPresentableItem(loaded);
		if (!firstReady) {
			recordCoordinatorMetricEvent({
				kind: "lookahead_miss",
				agentDir: this.#host.agentDir,
			});
			const metrics = getCoordinatorProductMetrics(this.#host.agentDir);
			const etaText = formatCoordinatorPrepEta(metrics.prepDurationMsP50);
			const prepTargets = loaded.rankedItems.slice(0, this.#lookahead.maxConcurrent);
			const prepNames = prepTargets
				.map(it => {
					const reason = it.card.notPresentableReason ?? "нет карточки";
					return `${it.id} (${it.priority ?? "P1"}, ${reason})`;
				})
				.join(", ");
			const prepStatusMsg = `🧭 Координатор: готовых карточек v9 нет — готовлю в фоне: ${prepNames} · ETA: ${etaText}`;
			this.#host.showStatus?.(prepStatusMsg);

			this.#waitingForFirstCard = true;
			const { promise: waitPromise, resolve: waitResolve } = Promise.withResolvers<string | undefined>();
			this.#waitingResolve = waitResolve;

			const sched = this.#lookahead.scheduleLookahead(loaded.rankedItems, {
				zeroReadyAtLaunch: true,
				enabled: this.#host.lookaheadEnabled,
			});

			if (sched.startedIds.length === 0 && sched.inFlightIds.length === 0) {
				return this.#preparationFailed("Подготовка карточек не запущена.");
			}

			const finishedId = await withinPreparationDeadline(
				waitPromise,
				this.#host.preparationTimeoutMs ?? DEFAULT_PREPARATION_TIMEOUT_MS,
			);
			this.#waitingForFirstCard = false;
			this.#waitingResolve = undefined;
			if (!finishedId) {
				return this.#preparationFailed("Ни одна карточка не подготовлена до срока ожидания.");
			}

			const reloadedAfterPrep = this.#reloadQueue();
			const newlyReady =
				reloadedAfterPrep.presentableItems.find(it => it.id === finishedId) ??
				this.#pickNextPresentableItem(reloadedAfterPrep);
			if (!newlyReady) {
				return this.#preparationFailed("Подготовленная карточка не прошла проверку экрана.");
			}

			await this.#runQuestionLoop(newlyReady, reloadedAfterPrep);
			if (this.#failure) return this.#failure;
			return {
				status: "presented_ready_card",
				firstItemId: newlyReady.id,
				ttfqMs: this.#firstTtfqMs,
				etaText,
				preparingItemIds: sched.startedIds,
				decisionsHandled: this.#decisionsHandled,
			};
		}

		recordCoordinatorMetricEvent({
			kind: "lookahead_hit",
			itemId: firstReady.id,
			agentDir: this.#host.agentDir,
		});

		const higherRankedNotReady = loaded.rankedItems.filter(it => it.rank < firstReady.rank && !it.card.presentable);
		if (higherRankedNotReady.length > 0) {
			const waitingSummary = higherRankedNotReady
				.slice(0, 3)
				.map(it => `${it.id} (${it.card.notPresentableReason ?? "старый формат карточки"})`)
				.join(", ");
			this.#host.showStatus?.(
				`🧭 В фоне обновляю до v9: ${waitingSummary} — пока показываю готовый пункт ${firstReady.id}`,
			);
		}

		await this.#runQuestionLoop(firstReady, loaded);
		if (this.#failure) return this.#failure;
		return {
			status: "presented_ready_card",
			firstItemId: firstReady.id,
			ttfqMs: this.#firstTtfqMs,
			decisionsHandled: this.#decisionsHandled,
		};
	}

	async #preparationFailed(reason: string): Promise<CoordinatorPipelineStartResult> {
		this.#lookahead.dispose();
		this.#waitingForFirstCard = false;
		this.#waitingResolve = undefined;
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
		});
	}

	#pickNextPresentableItem(loaded: CoordinatorQueueStateLoadResult): RankedCoordinatorItemWithCard | undefined {
		return loaded.presentableItems.find(it => !this.#decidedInSession.has(it.id));
	}

	async #runQuestionLoop(
		initialItem: RankedCoordinatorItemWithCard,
		initialLoaded: CoordinatorQueueStateLoadResult,
	): Promise<void> {
		let currentItem: RankedCoordinatorItemWithCard | undefined = initialItem;
		let currentLoaded = initialLoaded;
		let previousAnswerAtPerfMs: number | undefined;

		while (currentItem) {
			let itemToPresent: RankedCoordinatorItemWithCard = currentItem;
			let presentationError: string | undefined;
			this.#lookahead.markShown(itemToPresent.id);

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
						presentationError = "Карточка больше не проходит проверку экрана.";
						return;
					}
					itemToPresent = latest;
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
					if (presentationError) {
						settle(undefined);
						return;
					}
					const onMounted = () => {
						shownAtEpochMs = Date.now();
						const nowPerf = performance.now();
						if (!this.#firstDialogMounted) {
							this.#firstDialogMounted = true;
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
							this.#lookahead.scheduleLookahead(currentLoaded.rankedItems, {
								currentShownItem: itemToPresent,
								enabled: this.#host.lookaheadEnabled,
							});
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
			if (presentationError) {
				await this.#preparationFailed(presentationError);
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
				await withinPreparationDeadline(
					this.#lookahead.waitForAll(),
					this.#host.preparationTimeoutMs ?? DEFAULT_PREPARATION_TIMEOUT_MS,
				);
				currentLoaded = this.#reloadQueue();
				const refreshed: RankedCoordinatorItemWithCard | undefined = currentLoaded.presentableItems.find(
					it => it.id === itemToPresent.id && !it.card.isStale,
				);
				if (!refreshed) {
					await this.#preparationFailed("Дельта-чтение не завершено; требуется новый проверенный экран.");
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
			const nextReady = this.#pickNextPresentableItem(currentLoaded);
			if (nextReady) {
				recordCoordinatorMetricEvent({
					kind: "lookahead_hit",
					itemId: nextReady.id,
					agentDir: this.#host.agentDir,
				});
				currentItem = nextReady;
			} else {
				const remainingUndecided = currentLoaded.rankedItems.filter(it => !this.#decidedInSession.has(it.id));
				if (remainingUndecided.length > 0) {
					recordCoordinatorMetricEvent({
						kind: "lookahead_miss",
						agentDir: this.#host.agentDir,
					});
					this.#lookahead.scheduleLookahead(currentLoaded.rankedItems, {
						enabled: this.#host.lookaheadEnabled,
					});
				}
				currentItem = undefined;
			}
		}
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

/**
 * TUI adapter for `/coordinator [domain]`: connects `InteractiveModeContext` to `CoordinatorPipelineSession`.
 */
export async function runCoordinatorTuiPipeline(
	ctx: {
		session: {
			sessionId?: string;
			isStreaming?: boolean;
			settings?: unknown;
			asyncJobManager?: unknown;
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
			getCwd?: () => string;
			getSessionFile?: () => string | undefined;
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

	let prepRunner = options?.prepRunner;
	if (!prepRunner && ctx.session.settings && ctx.sessionManager?.getCwd) {
		const toolSession: ToolSession = {
			cwd: ctx.sessionManager.getCwd(),
			hasUI: false,
			getSessionFile: () => ctx.sessionManager?.getSessionFile?.() ?? null,
			getSessionSpawns: () => "*",
			settings: ctx.session.settings as ToolSession["settings"],
			asyncJobManager: ctx.session.asyncJobManager as ToolSession["asyncJobManager"],
		};
		prepRunner = createSubagentPrepRunner(toolSession);
	}

	const pipeline = new CoordinatorPipelineSession({
		sessionId,
		agentDir: options?.agentDir,
		stateDir: options?.stateDir,
		domain: rawArgs.trim().split(/\s+/)[0] || "all",
		lookaheadEnabled: options?.lookaheadEnabled,
		dialogQueue,
		prepRunner,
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

	return pipeline.start();
}
