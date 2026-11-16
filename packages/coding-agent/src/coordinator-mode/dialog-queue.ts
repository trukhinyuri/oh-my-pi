// Non-Preemptive Coordinator & Ask Dialog Queue (`packages/coding-agent/src/coordinator-mode/dialog-queue.ts`)
//
// Policy (per Yuri's 2026-10-29 13:28 requirement):
// 1. Single visible dialog (Non-preemption):
//    At most one decision or confirmation dialog may be visible at a time.
//    While Yuri is viewing or typing in an open dialog, nothing replaces that
//    dialog or prints another item's `## Экран` into the chat to switch topics.
// 2. Shared queue with the executor LLM's `ask` tool:
//    Both ready-card decision dialogs and the executor LLM's `ask` calls
//    (e.g., post-decision «Отправить …?» send confirmations) enter the same queue.
// 3. Priority ordering among waiting entries:
//    - Priority 0 (`self_send_followup`): Follow-up / verification for an item
//      whose previous answer means Yuri sends/acts himself (`selfSendItemId`).
//      Kept first ahead of all other items until that item's follow-up completes.
//    - Priority 1 (`continuation`): Continuations or send confirmations of the
//      item just decided (`itemId === lastDecidedItemId`, or an `ask` question
//      carrying `Решение:` / matching `coord-<lastDecidedItemId>`). Always
//      ordered before `new_question` entries.
//    - Priority 2 (`new_question`): New coordinator decision questions for
//      subsequent queue items and general dialogs.
//    Within the same priority tier, FIFO arrival order (`seq`) is preserved.
// 4. Deferred topic/screen presentation (`onBeforePresent`):
//    A queued entry's `onBeforePresent` callback (which renders `## Экран` into
//    chat and session context) executes ONLY when the dialog queue grants the
//    active slot to that entry — never while another dialog is open.

import type { ExtensionAskDialogQuestion, ExtensionAskDialogResult } from "@oh-my-pi/pi-tui/overlays/ask-dialog";

export const BYPASS_COORDINATOR_DIALOG_QUEUE = Symbol.for("omp.coordinator.bypassDialogQueue");

export type DialogQueueKind = "self_send_followup" | "continuation" | "new_question";

export interface DialogDecisionState {
	lastDecidedItemId: string | null;
	lastDecidedChoice: string | null;
	selfSendItemId: string | null;
	decidedItemIds: ReadonlySet<string>;
}

export interface EnqueueDialogOptions<T> {
	itemId?: string;
	kind?: DialogQueueKind;
	questions?: readonly ExtensionAskDialogQuestion[];
	signal?: AbortSignal;
	/**
	 * Executed immediately before `present` when this entry wins the active
	 * dialog slot (never while another dialog is visible). Used to render the
	 * item's `## Экран` into chat right before its decision dialog opens.
	 */
	onBeforePresent?: () => void | Promise<void>;
	/**
	 * Mounts the dialog and invokes `settle(result)` when the user submits or
	 * cancels. May return a cleanup/hide callback.
	 */
	present: (settle: (value: T | undefined) => void) => (() => void) | void | Promise<(() => void) | void>;
}

interface QueuedDialogEntry<T = unknown> {
	seq: number;
	itemId?: string;
	explicitKind?: DialogQueueKind;
	questions?: readonly ExtensionAskDialogQuestion[];
	signal?: AbortSignal;
	onBeforePresent?: () => void | Promise<void>;
	present: (settle: (value: T | undefined) => void) => (() => void) | void | Promise<(() => void) | void>;
	resolve: (value: T | undefined) => void;
	reject: (reason: unknown) => void;
	settled: boolean;
	started: boolean;
	onAbort: () => void;
}

const SEND_CONFIRMATION_RE = /^\s*\**Решение:\**\s*\S/m;
const SELF_SEND_ANSWER_RE =
	/\b(?:отправил|сам\s+ответил|сам\s+отправлю|я\s+сам|наберу\s+сам|уже\s+отправил|already\s+sent|sent\s+it\s+myself|i\s+sent\s+it)\b/i;

export function isSelfSendAnswerText(text: string | undefined): boolean {
	if (!text || !text.trim()) return false;
	return SELF_SEND_ANSWER_RE.test(text.trim());
}

export function extractCoordinatorItemIdFromQuestions(
	questions?: readonly ExtensionAskDialogQuestion[],
): string | undefined {
	if (!questions || questions.length === 0) return undefined;
	for (const q of questions) {
		const id = (q.id ?? "").trim();
		if (id.startsWith("coord-") && id.length > "coord-".length) {
			return id.slice("coord-".length);
		}
	}
	return undefined;
}

export function isSendConfirmationQuestion(questions?: readonly ExtensionAskDialogQuestion[]): boolean {
	if (!questions || questions.length === 0) return false;
	return questions.some(q => SEND_CONFIRMATION_RE.test(q.question ?? ""));
}

/**
 * Classifies a dialog request's priority kind based on its `itemId`, `questions`,
 * and the current decision state (`selfSendItemId`, `lastDecidedItemId`, `decidedItemIds`).
 */
export function classifyAskDialogPriority(
	input: {
		itemId?: string;
		explicitKind?: DialogQueueKind;
		questions?: readonly ExtensionAskDialogQuestion[];
	},
	state: DialogDecisionState,
): { kind: DialogQueueKind; resolvedItemId?: string } {
	const resolvedItemId = input.itemId?.trim() || extractCoordinatorItemIdFromQuestions(input.questions);

	if (input.explicitKind === "self_send_followup") {
		return { kind: "self_send_followup", resolvedItemId };
	}
	if (resolvedItemId && state.selfSendItemId === resolvedItemId) {
		return { kind: "self_send_followup", resolvedItemId };
	}
	if (input.explicitKind === "continuation") {
		return { kind: "continuation", resolvedItemId };
	}
	if (isSendConfirmationQuestion(input.questions)) {
		if (resolvedItemId && state.selfSendItemId === resolvedItemId) {
			return { kind: "self_send_followup", resolvedItemId };
		}
		return { kind: "continuation", resolvedItemId };
	}
	if (
		resolvedItemId &&
		(state.lastDecidedItemId === resolvedItemId || state.decidedItemIds.has(resolvedItemId)) &&
		input.explicitKind !== "new_question"
	) {
		return { kind: "continuation", resolvedItemId };
	}
	return { kind: input.explicitKind ?? "new_question", resolvedItemId };
}

function priorityRankForKind(kind: DialogQueueKind): number {
	switch (kind) {
		case "self_send_followup":
			return 0;
		case "continuation":
			return 1;
		case "new_question":
			return 2;
	}
}

export class NonPreemptiveDialogQueue {
	#active = false;
	#activeItemId: string | undefined;
	#activeKind: DialogQueueKind | undefined;
	#seqCounter = 0;
	#queue: QueuedDialogEntry<unknown>[] = [];
	#lastDecidedItemId: string | null = null;
	#lastDecidedChoice: string | null = null;
	#selfSendItemId: string | null = null;
	#decidedItemIds = new Set<string>();

	isActive(): boolean {
		return this.#active;
	}

	getActiveItemId(): string | undefined {
		return this.#activeItemId;
	}

	getActiveKind(): DialogQueueKind | undefined {
		return this.#activeKind;
	}

	getPendingCount(): number {
		return this.#queue.length;
	}

	getDecisionState(): DialogDecisionState {
		return {
			lastDecidedItemId: this.#lastDecidedItemId,
			lastDecidedChoice: this.#lastDecidedChoice,
			selfSendItemId: this.#selfSendItemId,
			decidedItemIds: this.#decidedItemIds,
		};
	}

	/**
	 * Records Yuri's decision on `itemId`.
	 * - Sets `lastDecidedItemId = itemId` so subsequent continuations / send
	 *   confirmations for `itemId` outrank new queue questions.
	 * - When `isSelfSend` is true (or `answerText` indicates Yuri sends himself),
	 *   sets `selfSendItemId = itemId` so that item's follow-up stays at Priority 0.
	 */
	markDecision(
		itemId: string,
		options?: {
			choice?: string;
			answerText?: string;
			isSelfSend?: boolean;
		},
	): void {
		const cleanId = itemId.trim();
		if (!cleanId) return;
		this.#lastDecidedItemId = cleanId;
		this.#lastDecidedChoice = options?.choice ?? null;
		this.#decidedItemIds.add(cleanId);
		const selfSend = options?.isSelfSend ?? isSelfSendAnswerText(options?.answerText);
		if (selfSend) {
			this.#selfSendItemId = cleanId;
		} else if (this.#selfSendItemId === cleanId) {
			this.#selfSendItemId = null;
		}
	}

	clearSelfSendHold(itemId?: string): void {
		if (!itemId || this.#selfSendItemId === itemId) {
			this.#selfSendItemId = null;
		}
	}

	reset(): void {
		this.#lastDecidedItemId = null;
		this.#lastDecidedChoice = null;
		this.#selfSendItemId = null;
		this.#decidedItemIds.clear();
	}

	/**
	 * Enqueues a dialog presentation.
	 * - If no dialog is currently active (and no higher-priority entry is waiting),
	 *   runs `onBeforePresent` and mounts `present` immediately.
	 * - If a dialog is already visible, waits in the non-preemptive priority queue.
	 */
	enqueue<T>(options: EnqueueDialogOptions<T>): Promise<T | undefined> {
		const { promise, resolve, reject } = Promise.withResolvers<T | undefined>();
		if (options.signal?.aborted) {
			resolve(undefined);
			return promise;
		}

		const seq = ++this.#seqCounter;
		const entry: QueuedDialogEntry<T> = {
			seq,
			itemId: options.itemId,
			explicitKind: options.kind,
			questions: options.questions,
			signal: options.signal,
			onBeforePresent: options.onBeforePresent,
			present: options.present,
			resolve,
			reject,
			settled: false,
			started: false,
			onAbort: () => {
				if (entry.settled) return;
				entry.settled = true;
				options.signal?.removeEventListener("abort", entry.onAbort);
				const idx = this.#queue.indexOf(entry as QueuedDialogEntry<unknown>);
				if (idx >= 0) {
					this.#queue.splice(idx, 1);
				}
				resolve(undefined);
			},
		};

		options.signal?.addEventListener("abort", entry.onAbort, { once: true });
		this.#queue.push(entry as QueuedDialogEntry<unknown>);

		if (!this.#active) {
			this.#advance();
		}
		return promise;
	}

	#effectiveRank(entry: QueuedDialogEntry<unknown>): { rank: number; kind: DialogQueueKind; itemId?: string } {
		const classified = classifyAskDialogPriority(
			{
				itemId: entry.itemId,
				explicitKind: entry.explicitKind,
				questions: entry.questions,
			},
			this.getDecisionState(),
		);
		return {
			rank: priorityRankForKind(classified.kind),
			kind: classified.kind,
			itemId: classified.resolvedItemId,
		};
	}

	#pickNextEntry(): { entry: QueuedDialogEntry<unknown>; kind: DialogQueueKind; itemId?: string } | undefined {
		while (this.#queue.length > 0) {
			// Re-evaluate priorities dynamically using the latest decision state
			// (e.g., if Yuri just answered item A, any queued continuation for A now has rank 1/0).
			let bestIdx = 0;
			let bestMeta = this.#effectiveRank(this.#queue[0]!);
			for (let i = 1; i < this.#queue.length; i++) {
				const candidate = this.#queue[i]!;
				const meta = this.#effectiveRank(candidate);
				if (
					meta.rank < bestMeta.rank ||
					(meta.rank === bestMeta.rank && candidate.seq < this.#queue[bestIdx]!.seq)
				) {
					bestIdx = i;
					bestMeta = meta;
				}
			}
			const chosen = this.#queue.splice(bestIdx, 1)[0]!;
			if (chosen.settled || chosen.signal?.aborted) {
				chosen.settled = true;
				chosen.signal?.removeEventListener("abort", chosen.onAbort);
				chosen.resolve(undefined);
				continue;
			}
			return { entry: chosen, kind: bestMeta.kind, itemId: bestMeta.itemId };
		}
		return undefined;
	}

	#advance(): void {
		if (this.#active) return;
		const next = this.#pickNextEntry();
		if (!next) return;

		const { entry, kind, itemId } = next;
		this.#active = true;
		this.#activeItemId = itemId;
		this.#activeKind = kind;
		entry.started = true;

		let hideFn: (() => void) | void;
		let cleanedUp = false;

		const cleanupAndAdvance = () => {
			if (cleanedUp) return;
			cleanedUp = true;
			try {
				hideFn?.();
			} catch {
				// Ignore cleanup errors
			}
			if (kind === "self_send_followup" && itemId && this.#selfSendItemId === itemId) {
				this.#selfSendItemId = null;
			}
			this.#active = false;
			this.#activeItemId = undefined;
			this.#activeKind = undefined;
			this.#advance();
		};

		const settle = (value: unknown): void => {
			if (entry.settled) {
				cleanupAndAdvance();
				return;
			}
			entry.settled = true;
			entry.signal?.removeEventListener("abort", entry.onAbort);
			cleanupAndAdvance();
			entry.resolve(value);
		};

		// Replace the queued abort listener with one that settles the active dialog
		entry.signal?.removeEventListener("abort", entry.onAbort);
		entry.onAbort = () => settle(undefined);
		if (entry.signal?.aborted) {
			settle(undefined);
			return;
		}
		entry.signal?.addEventListener("abort", entry.onAbort, { once: true });

		const runMount = async () => {
			try {
				if (entry.onBeforePresent) {
					await entry.onBeforePresent();
				}
				if (entry.settled || entry.signal?.aborted) {
					settle(undefined);
					return;
				}
				hideFn = await entry.present(settle);
				if (entry.settled) {
					try {
						hideFn?.();
					} catch {
						// Ignore
					}
				}
			} catch (err) {
				if (!entry.settled) {
					entry.settled = true;
					entry.signal?.removeEventListener("abort", entry.onAbort);
					cleanupAndAdvance();
					entry.reject(err);
				}
			}
		};

		void runMount();
	}
}

const dialogQueuesBySession = new Map<string, NonPreemptiveDialogQueue>();
let defaultDialogQueue = new NonPreemptiveDialogQueue();

export function getCoordinatorDialogQueue(sessionId?: string): NonPreemptiveDialogQueue {
	if (!sessionId || !sessionId.trim()) return defaultDialogQueue;
	const key = sessionId.trim();
	let q = dialogQueuesBySession.get(key);
	if (!q) {
		q = new NonPreemptiveDialogQueue();
		dialogQueuesBySession.set(key, q);
	}
	return q;
}

export function resetCoordinatorDialogQueuesForTest(): void {
	dialogQueuesBySession.clear();
	defaultDialogQueue = new NonPreemptiveDialogQueue();
}

/**
 * Wraps an `askDialog` handler (such as `ExtensionUIContext.askDialog`) so that
 * external `ask` tool calls enter the same `NonPreemptiveDialogQueue` as Coordinator
 * ready-card questions, while calls already inside the queue (`BYPASS_COORDINATOR_DIALOG_QUEUE`)
 * mount directly without double-enqueuing.
 */
export function createQueuedAskDialog<Opts extends { signal?: AbortSignal } = { signal?: AbortSignal }>(
	rawAskDialog: (
		questions: ExtensionAskDialogQuestion[],
		dialogOptions?: Opts,
	) => Promise<ExtensionAskDialogResult | undefined>,
	dialogQueue: NonPreemptiveDialogQueue = defaultDialogQueue,
): (
	questions: ExtensionAskDialogQuestion[],
	dialogOptions?: Opts & { [BYPASS_COORDINATOR_DIALOG_QUEUE]?: boolean },
) => Promise<ExtensionAskDialogResult | undefined> {
	return (questions, dialogOptions) => {
		if (dialogOptions && dialogOptions[BYPASS_COORDINATOR_DIALOG_QUEUE] === true) {
			return rawAskDialog(questions, dialogOptions);
		}
		return dialogQueue.enqueue<ExtensionAskDialogResult>({
			questions,
			signal: dialogOptions?.signal,
			present: settle => {
				void rawAskDialog(questions, dialogOptions).then(
					res => settle(res),
					() => settle(undefined),
				);
			},
		});
	};
}
