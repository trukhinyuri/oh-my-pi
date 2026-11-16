// Modular Focus-Lock & Send-Gate Sub-Package (`packages/coding-agent/src/coordinator-mode/focus-lock.ts`)
import { createHash } from "node:crypto";

export function hashOutwardDraft(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

export interface FocusContextLockState {
	locked: boolean;
	activeItemId: string | null;
	activeChannel: string | null;
	recipient: string | null;
	target: string | null;
	senderId: string | null;
	stagedDraftHash: string | null;
	lockedAtMs: number | null;
	blockedSwitchAttempts: number;
	lastBlockedItemId: string | null;
}

let currentFocusContextLock: FocusContextLockState = {
	locked: false,
	activeItemId: null,
	activeChannel: null,
	recipient: null,
	target: null,
	senderId: null,
	stagedDraftHash: null,
	lockedAtMs: null,
	blockedSwitchAttempts: 0,
	lastBlockedItemId: null,
};

export function getFocusContextLockState(): FocusContextLockState {
	return { ...currentFocusContextLock };
}

export function acquireFocusContextLock(params: {
	itemId: string;
	channel?: string;
	recipient?: string;
	target?: string;
	senderId?: string;
	stagedDraftHash?: string;
	nowMs?: number;
}): FocusContextLockState {
	if (!checkCanSwitchVisibleAppContext(params.itemId).allowed) return getFocusContextLockState();
	const isSameItem = currentFocusContextLock.locked && currentFocusContextLock.activeItemId === params.itemId;
	currentFocusContextLock = {
		locked: true,
		activeItemId: params.itemId,
		activeChannel: params.channel ?? (isSameItem ? currentFocusContextLock.activeChannel : null),
		recipient: params.recipient ?? (isSameItem ? currentFocusContextLock.recipient : null),
		target: params.target ?? (isSameItem ? currentFocusContextLock.target : null),
		senderId: params.senderId ?? (isSameItem ? currentFocusContextLock.senderId : null),
		stagedDraftHash: params.stagedDraftHash ?? (isSameItem ? currentFocusContextLock.stagedDraftHash : null),
		lockedAtMs:
			isSameItem && params.stagedDraftHash === undefined
				? currentFocusContextLock.lockedAtMs
				: (params.nowMs ?? Date.now()),
		blockedSwitchAttempts: isSameItem ? currentFocusContextLock.blockedSwitchAttempts : 0,
		lastBlockedItemId: isSameItem ? currentFocusContextLock.lastBlockedItemId : null,
	};
	return { ...currentFocusContextLock };
}

export function checkCanSwitchVisibleAppContext(targetItemId: string): {
	allowed: boolean;
	reason: string;
	lockState: FocusContextLockState;
} {
	if (currentFocusContextLock.locked && currentFocusContextLock.activeItemId !== targetItemId) {
		currentFocusContextLock = {
			...currentFocusContextLock,
			blockedSwitchAttempts: currentFocusContextLock.blockedSwitchAttempts + 1,
			lastBlockedItemId: targetItemId,
		};
		return {
			allowed: false,
			reason: "FocusContextLock active: cannot switch visible Slack/Chrome context while current item is unanswered",
			lockState: { ...currentFocusContextLock },
		};
	}
	return {
		allowed: true,
		reason: "FocusContextLock allows context for active or unlocked item",
		lockState: { ...currentFocusContextLock },
	};
}

function releaseFocusContextLockForReason(params: {
	itemId: string;
	reason: "sent_verified" | "user_skipped" | "user_cancelled" | "user_switched";
}): FocusContextLockState {
	if (!currentFocusContextLock.locked || currentFocusContextLock.activeItemId === params.itemId) {
		currentFocusContextLock = {
			locked: false,
			activeItemId: null,
			activeChannel: null,
			recipient: null,
			target: null,
			senderId: null,
			stagedDraftHash: null,
			lockedAtMs: null,
			blockedSwitchAttempts: 0,
			lastBlockedItemId: null,
		};
	}
	return { ...currentFocusContextLock };
}

/** Explicit human park/cancel/switch only; send completion requires readback. */
export function releaseFocusContextLock(params: {
	itemId: string;
	reason: "user_skipped" | "user_cancelled" | "user_switched";
}): FocusContextLockState {
	if (!["user_skipped", "user_cancelled", "user_switched"].includes(params.reason)) return getFocusContextLockState();
	return releaseFocusContextLockForReason(params);
}

export type ConfirmDotsIndicator = "○ ○ ○" | "● ○ ○" | "● ● ○" | "● ● ●";

export interface TripleConfirmGateSnapshot {
	dots: ConfirmDotsIndicator;
	tapCount: 0 | 1 | 2 | 3;
	confirmed: boolean;
	undoActive: boolean;
	undoRemainingMs: number;
	committedFinal: boolean;
}

export type TripleConfirmAndUndoSnapshot = TripleConfirmGateSnapshot;

function formatConfirmDots(tapCount: number): ConfirmDotsIndicator {
	if (tapCount <= 0) return "○ ○ ○";
	if (tapCount === 1) return "● ○ ○";
	if (tapCount === 2) return "● ● ○";
	return "● ● ●";
}

export class TripleConfirmAndUndoGate {
	readonly decayMs: number;
	readonly undoDurationMs: number;
	#tapCount: 0 | 1 | 2 | 3 = 0;
	#lastTapMs = 0;
	#undoActive = false;
	#undoStartedAtMs = 0;
	#undoRemainingMs = 0;
	#committedFinal = false;

	constructor(options?: { decayMs?: number; undoDurationMs?: number }) {
		this.decayMs = options?.decayMs ?? 1200;
		this.undoDurationMs = options?.undoDurationMs ?? 10_000;
	}

	tapEnter(nowMs = Date.now()): TripleConfirmGateSnapshot {
		if (this.#undoActive) {
			this.#undoActive = false;
			this.#undoRemainingMs = 0;
			this.#committedFinal = true;
			return this.getState();
		}
		const nextCount = Math.min(3, this.#tapCount + 1) as 0 | 1 | 2 | 3;
		this.#tapCount = nextCount;
		this.#lastTapMs = nowMs;
		if (nextCount === 3) {
			this.#undoActive = true;
			this.#undoStartedAtMs = nowMs;
			this.#undoRemainingMs = this.undoDurationMs;
			this.#committedFinal = false;
		}
		return this.getState();
	}

	tickDecay(nowMs = Date.now()): TripleConfirmGateSnapshot {
		if (this.#undoActive) {
			const elapsed = Math.max(0, nowMs - this.#undoStartedAtMs);
			this.#undoRemainingMs = Math.max(0, this.undoDurationMs - elapsed);
			if (this.#undoRemainingMs <= 0) {
				this.#undoActive = false;
				this.#committedFinal = true;
			}
			return this.getState();
		}
		if (this.#tapCount > 0 && this.#tapCount < 3 && nowMs - this.#lastTapMs >= this.decayMs) {
			this.#tapCount = (this.#tapCount - 1) as 0 | 1 | 2;
			this.#lastTapMs = nowMs;
		}
		return this.getState();
	}

	cancelUndo(): TripleConfirmGateSnapshot {
		this.#undoActive = false;
		this.#undoRemainingMs = 0;
		this.#committedFinal = false;
		this.#tapCount = 0;
		return this.getState();
	}

	reset(): TripleConfirmGateSnapshot {
		this.#tapCount = 0;
		this.#undoActive = false;
		this.#undoRemainingMs = 0;
		this.#committedFinal = false;
		return this.getState();
	}

	getState(): TripleConfirmGateSnapshot {
		return {
			dots: formatConfirmDots(this.#tapCount),
			tapCount: this.#tapCount,
			confirmed: this.#tapCount === 3,
			undoActive: this.#undoActive,
			undoRemainingMs: this.#undoRemainingMs,
			committedFinal: this.#committedFinal,
		};
	}
}

export interface OutwardSendCompletionState {
	itemId: string;
	sentVerified: boolean;
	composerCleared: boolean | null;
	apiMessageTs: string | null;
	userConfirmed: boolean;
	canAdvanceToNextItem: boolean;
	statusSummary: string;
}

/** Readback observations, not an assertion that sending succeeded. */
export interface OutwardSendReadback {
	itemId: string;
	target: string;
	messageText: string;
	messageId: string;
	authorId: string;
	accountId: string;
	sentAtMs: number;
	observedAtMs: number;
	composerText: string;
}

export function checkOutwardSendCompletion(input: {
	itemId: string;
	readback?: OutwardSendReadback;
	nowMs?: number;
}): OutwardSendCompletionState {
	const lock = getFocusContextLockState();
	const observation = input.readback;
	const now = input.nowMs ?? Date.now();
	const composerCleared =
		typeof observation?.composerText === "string" ? observation.composerText.trim().length === 0 : null;
	const sentVerified = Boolean(
		lock.locked &&
		lock.activeItemId === input.itemId &&
		lock.target &&
		lock.senderId &&
		lock.stagedDraftHash &&
		lock.lockedAtMs !== null &&
		observation &&
		observation.itemId === input.itemId &&
		observation.target === lock.target &&
		typeof observation.messageText === "string" &&
		observation.messageText.trim().length > 0 &&
		hashOutwardDraft(observation.messageText) === lock.stagedDraftHash &&
		observation.messageId?.trim() &&
		observation.accountId?.trim() &&
		observation.authorId === lock.senderId &&
		observation.accountId === lock.senderId &&
		Number.isFinite(observation.sentAtMs) &&
		Number.isFinite(observation.observedAtMs) &&
		observation.sentAtMs >= lock.lockedAtMs &&
		observation.sentAtMs <= observation.observedAtMs &&
		observation.observedAtMs <= now &&
		now - observation.observedAtMs <= 60_000 &&
		composerCleared === true,
	);
	if (sentVerified) releaseFocusContextLockForReason({ itemId: input.itemId, reason: "sent_verified" });
	return {
		itemId: input.itemId,
		sentVerified,
		composerCleared,
		apiMessageTs: observation ? String(observation.sentAtMs) : null,
		userConfirmed: false,
		canAdvanceToNextItem: sentVerified,
		statusSummary: sentVerified
			? "Bound sent-message readback verified; focus released."
			: "Send not verified: missing, stale, or mismatched readback; focus retained.",
	};
}
