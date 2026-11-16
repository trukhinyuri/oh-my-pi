import type { OmpAntiSlopVerification, OmpCoordinatorDecisionCard, OmpCoordinatorSnapshot } from "./types";

export function unavailableCoordinatorSnapshot(): OmpCoordinatorSnapshot {
	return {
		revision: 0,
		status: "unavailable",
		updatedAt: "",
		statePath: "",
		briefPath: "",
		profileSource: "unavailable",
		domainFilter: "all",
		totalOpenCount: 0,
		activeRankedCount: 0,
		staleE23Count: 0,
		staleE23ItemIds: [],
		whoIsWaitingHeadline: [],
		burningTodayHeadline: [],
		rankedItems: [],
		topDecisionCard: null,
		queueingSpeedupFactor: null,
		requiresHumanApproval: true,
		sendAuthorized: false,
		elapsedMs: 0,
	};
}

/** Foreground state is independent of queue refresh. Only explicit selection changes its binding. */
export interface CoordinatorDraftEditor {
	card: OmpCoordinatorDecisionCard | null;
	text: string;
	recipient: string;
	verification: OmpAntiSlopVerification | null;
	revision: number;
}
export function emptyCoordinatorEditor(): CoordinatorDraftEditor {
	return { card: null, text: "", recipient: "general", verification: null, revision: 0 };
}
export function editCoordinatorDraft(
	current: CoordinatorDraftEditor,
	changes: Partial<Pick<CoordinatorDraftEditor, "text" | "recipient">>,
): CoordinatorDraftEditor {
	return { ...current, ...changes, verification: null, revision: current.revision + 1 };
}
export function selectCoordinatorDraft(
	current: CoordinatorDraftEditor,
	card: OmpCoordinatorDecisionCard,
): CoordinatorDraftEditor {
	return {
		card,
		text: card.options[0]?.draftText ?? "",
		recipient: card.recipient,
		verification: card.options[0]?.verification ?? null,
		revision: current.revision + 1,
	};
}
export function isCurrentCoordinatorDraft(current: CoordinatorDraftEditor, captured: CoordinatorDraftEditor): boolean {
	return (
		current.revision === captured.revision &&
		current.card === captured.card &&
		current.text === captured.text &&
		current.recipient === captured.recipient
	);
}
