import type {
	AssistantTimelineItem,
	OmpTerminalTab,
	OmpTimelineItem,
	OmpUsageSummary,
	PsiScenarioTimelineItem,
	UserAttachment,
	UserTimelineItem,
} from "../types";

export const FILE_AUTOCOMPLETE_DEBOUNCE_MS = 150;

let optimisticUserSeq = 0;

export function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * D-02: Determine whether an incoming IPC/ACP event belongs to the currently active session.
 */
export function extractEventSessionId(payload: unknown): string {
	if (!isRecord(payload)) return "";
	if (typeof payload.sessionId === "string" && payload.sessionId.length > 0) {
		return payload.sessionId;
	}
	if (isRecord(payload.item) && typeof payload.item.sessionId === "string" && payload.item.sessionId.length > 0) {
		return payload.item.sessionId;
	}
	return "";
}

export function isEventForActiveSession(activeSessionId: string, eventSessionId: string | undefined | null): boolean {
	return Boolean(activeSessionId && eventSessionId && activeSessionId === eventSessionId);
}

/**
 * D-04: Optimistic user message creation & reconciliation with main's canonical user item.
 */
export function isOptimisticUserItem(item: OmpTimelineItem): item is UserTimelineItem {
	return item.kind === "user" && item.id.startsWith("usr-");
}

export function createOptimisticUserItem(
	text: string,
	attachments?: UserAttachment[],
	now = Date.now(),
	suffix?: string | number,
): UserTimelineItem {
	const seq = suffix !== undefined ? suffix : ++optimisticUserSeq;
	return {
		kind: "user",
		id: `usr-${now}-${seq}`,
		text,
		attachments: attachments && attachments.length > 0 ? attachments : undefined,
		timestamp: now,
	};
}

export function extractCanonicalUserItemId(sendPromptResult: unknown): string | null {
	if (!isRecord(sendPromptResult)) return null;
	for (const key of ["userItemId", "itemId", "id"]) {
		const candidate = sendPromptResult[key];
		if (typeof candidate === "string" && candidate.length > 0) {
			return candidate;
		}
	}
	if (isRecord(sendPromptResult.userItem) && typeof sendPromptResult.userItem.id === "string") {
		return sendPromptResult.userItem.id;
	}
	return null;
}

export function reconcileOptimisticUserId(
	prevTimeline: readonly OmpTimelineItem[],
	optimisticId: string,
	canonicalId: string | undefined | null,
): OmpTimelineItem[] {
	if (!canonicalId || canonicalId === optimisticId) {
		return [...prevTimeline];
	}
	const optIdx = prevTimeline.findIndex(item => item.id === optimisticId);
	if (optIdx < 0) {
		return [...prevTimeline];
	}
	const hasCanonical = prevTimeline.some(item => item.id === canonicalId);
	if (hasCanonical) {
		return prevTimeline.filter(item => item.id !== optimisticId);
	}
	const next = [...prevTimeline];
	next[optIdx] = { ...next[optIdx], id: canonicalId };
	return next;
}

export function reconcileTimelineUpsert(
	prevTimeline: readonly OmpTimelineItem[],
	incomingItems: readonly OmpTimelineItem[],
): OmpTimelineItem[] {
	const next = [...prevTimeline];
	for (const item of incomingItems) {
		const exactIdx = next.findIndex(existing => existing.id === item.id);
		if (exactIdx >= 0) {
			next[exactIdx] = item;
			continue;
		}
		if (item.kind === "user") {
			const incomingTrimmed = (item.text ?? "").trim();
			let optIdx = next.findIndex(
				existing =>
					isOptimisticUserItem(existing) &&
					(existing.text === item.text || existing.text.trim() === incomingTrimmed),
			);
			if (optIdx < 0 && incomingTrimmed.length === 0) {
				optIdx = next.findIndex(existing => isOptimisticUserItem(existing));
			}
			if (optIdx >= 0) {
				next[optIdx] = item;
				continue;
			}
		}
		next.push(item);
	}
	return next;
}

/**
 * D-16: Apply `{ sessionId, kind: 'append', id, field: 'text'|'thought', value }` on `timeline-update`.
 * Unknown id -> ignore and signal a reload of that session via the existing load path.
 */
export interface TimelineAppendDelta {
	id: string;
	field: "text" | "thought";
	value: string;
}

export interface TimelineAppendResult {
	timeline: OmpTimelineItem[];
	applied: boolean;
	needsReload: boolean;
}

export function applyTimelineAppend(
	prevTimeline: readonly OmpTimelineItem[],
	delta: TimelineAppendDelta,
): TimelineAppendResult {
	if (!delta.id || (delta.field !== "text" && delta.field !== "thought")) {
		return { timeline: [...prevTimeline], applied: false, needsReload: true };
	}
	const idx = prevTimeline.findIndex(item => item.id === delta.id);
	if (idx < 0) {
		return { timeline: [...prevTimeline], applied: false, needsReload: true };
	}
	const next = [...prevTimeline];
	const current = next[idx] as unknown as Record<string, unknown>;
	const chunk = typeof delta.value === "string" ? delta.value : String(delta.value ?? "");

	if (delta.field === "text") {
		const prevText = typeof current.text === "string" ? current.text : "";
		next[idx] = { ...current, text: prevText + chunk } as unknown as OmpTimelineItem;
	} else {
		const prevThought =
			typeof current.thoughtText === "string"
				? current.thoughtText
				: typeof current.thought === "string"
					? current.thought
					: "";
		const updatedThought = prevThought + chunk;
		if ("thought" in current && !("thoughtText" in current)) {
			next[idx] = { ...current, thought: updatedThought } as unknown as OmpTimelineItem;
		} else if ("thought" in current && "thoughtText" in current) {
			next[idx] = {
				...current,
				thoughtText: updatedThought,
				thought: updatedThought,
			} as unknown as OmpTimelineItem;
		} else {
			next[idx] = { ...current, thoughtText: updatedThought } as unknown as OmpTimelineItem;
		}
	}

	return { timeline: next, applied: true, needsReload: false };
}

/**
 * D-18: Derive `isRunning` from `turn-state` events for the active session, never from `sendPrompt` finally.
 */
export function isRunningFromTurnStatus(status: string | undefined | null, fallback = false): boolean {
	if (status === "running" || status === "approval") return true;
	if (status === "idle" || status === "error") return false;
	return fallback;
}

export function reduceRunningState(
	currentIsRunning: boolean,
	event: { type: string; payload: unknown },
	activeSessionId: string,
): boolean {
	const eventSessionId = extractEventSessionId(event.payload);
	if (!isEventForActiveSession(activeSessionId, eventSessionId)) {
		return currentIsRunning;
	}
	if (event.type === "turn-state" && isRecord(event.payload)) {
		const status = typeof event.payload.status === "string" ? event.payload.status : undefined;
		return isRunningFromTurnStatus(status, currentIsRunning);
	}
	if (event.type === "timeline-update" && isRecord(event.payload)) {
		if (typeof event.payload.isRunning === "boolean") {
			return event.payload.isRunning;
		}
	}
	if (event.type === "permission-request" || event.type === "elicitation-request") {
		return true;
	}
	return currentIsRunning;
}

/**
 * Unified reducer for session-scoped renderer events (`timeline-update`, `turn-state`,
 * `permission-request`, `elicitation-request`, `usage-update`).
 */
export interface SessionScopedState {
	activeSessionId: string;
	timeline: OmpTimelineItem[];
	isRunning: boolean;
	usage: OmpUsageSummary;
}

export interface SessionScopedReduction extends SessionScopedState {
	applied: boolean;
	needsReloadSessionId: string | null;
}

export function reduceSessionScopedEvent(
	state: SessionScopedState,
	event: { type: string; payload: unknown },
): SessionScopedReduction {
	const { type, payload } = event;
	if (
		type !== "timeline-update" &&
		type !== "turn-state" &&
		type !== "permission-request" &&
		type !== "elicitation-request" &&
		type !== "usage-update"
	) {
		return { ...state, applied: false, needsReloadSessionId: null };
	}

	const eventSessionId = extractEventSessionId(payload);
	if (!isEventForActiveSession(state.activeSessionId, eventSessionId)) {
		return { ...state, applied: false, needsReloadSessionId: null };
	}

	if (!isRecord(payload)) {
		return { ...state, applied: false, needsReloadSessionId: null };
	}

	if (type === "timeline-update") {
		let nextTimeline = state.timeline;
		let needsReloadSessionId: string | null = null;
		const isAppend = payload.kind === "append" || payload.op === "append";

		if (isAppend) {
			const field = payload.field === "thought" ? "thought" : payload.field === "text" ? "text" : null;
			const id = typeof payload.id === "string" ? payload.id : "";
			const value = typeof payload.value === "string" ? payload.value : String(payload.value ?? "");
			if (!field || !id) {
				needsReloadSessionId = state.activeSessionId;
			} else {
				const res = applyTimelineAppend(state.timeline, { id, field, value });
				nextTimeline = res.timeline;
				if (res.needsReload) {
					needsReloadSessionId = state.activeSessionId;
				}
			}
		} else if (payload.op === "upsert" && Array.isArray(payload.items)) {
			nextTimeline = reconcileTimelineUpsert(state.timeline, payload.items as OmpTimelineItem[]);
		} else if (Array.isArray(payload.timeline)) {
			nextTimeline = [...(payload.timeline as OmpTimelineItem[])];
		}

		const nextIsRunning = typeof payload.isRunning === "boolean" ? payload.isRunning : state.isRunning;

		return {
			...state,
			timeline: nextTimeline,
			isRunning: nextIsRunning,
			applied: true,
			needsReloadSessionId,
		};
	}

	if (type === "turn-state") {
		const nextIsRunning = reduceRunningState(state.isRunning, event, state.activeSessionId);
		return {
			...state,
			isRunning: nextIsRunning,
			applied: true,
			needsReloadSessionId: null,
		};
	}

	if (type === "permission-request" || type === "elicitation-request") {
		if (!isRecord(payload.item)) {
			return { ...state, applied: false, needsReloadSessionId: null };
		}
		const incomingItem = payload.item as unknown as OmpTimelineItem;
		const nextTimeline = reconcileTimelineUpsert(state.timeline, [incomingItem]);
		return {
			...state,
			timeline: nextTimeline,
			isRunning: true,
			applied: true,
			needsReloadSessionId: null,
		};
	}

	if (type === "usage-update") {
		const rawPatch = isRecord(payload.usage) ? payload.usage : payload;
		const nextUsage: OmpUsageSummary = { ...state.usage };
		if (typeof rawPatch.contextUsed === "number") nextUsage.contextUsed = rawPatch.contextUsed;
		if (typeof rawPatch.contextSize === "number") nextUsage.contextSize = rawPatch.contextSize;
		if (typeof rawPatch.costUsd === "number") nextUsage.costUsd = rawPatch.costUsd;
		if (typeof rawPatch.thoughtTokens === "number") nextUsage.thoughtTokens = rawPatch.thoughtTokens;
		if (Array.isArray(rawPatch.providerReports)) {
			nextUsage.providerReports = rawPatch.providerReports as OmpUsageSummary["providerReports"];
		}
		return {
			...state,
			usage: nextUsage,
			applied: true,
			needsReloadSessionId: null,
		};
	}

	return { ...state, applied: false, needsReloadSessionId: null };
}

/**
 * D-16: Terminal update helper supporting full tab replacement and `terminal-append` deltas.
 */
export function applyTerminalUpdateEvent(prevTerminals: readonly OmpTerminalTab[], payload: unknown): OmpTerminalTab[] {
	if (!isRecord(payload)) return [...prevTerminals];
	if (Array.isArray(payload.terminals)) {
		return [...(payload.terminals as OmpTerminalTab[])];
	}
	if (payload.kind === "terminal-append" && typeof payload.id === "string" && typeof payload.chunk === "string") {
		const idx = prevTerminals.findIndex(t => t.id === payload.id);
		if (idx < 0) return [...prevTerminals];
		const next = [...prevTerminals];
		next[idx] = {
			...next[idx],
			output: (next[idx].output ?? "") + payload.chunk,
		};
		return next;
	}
	if (isRecord(payload.tab) && typeof payload.tab.id === "string") {
		const updatedTab = payload.tab as unknown as OmpTerminalTab;
		const idx = prevTerminals.findIndex(t => t.id === updatedTab.id);
		if (idx >= 0) {
			const next = [...prevTerminals];
			next[idx] = updatedTab;
			return next;
		}
		return [...prevTerminals, updatedTab];
	}
	return [...prevTerminals];
}

/**
 * D-03: Load-token guard to drop stale `loadSession` responses on rapid session switching.
 */
export interface LoadTokenState {
	readonly token: number;
	readonly sessionId: string;
}

export function createInitialLoadTokenState(sessionId = ""): LoadTokenState {
	return { token: 0, sessionId };
}

export function nextLoadToken(prev: LoadTokenState, sessionId: string): LoadTokenState {
	return {
		token: prev.token + 1,
		sessionId,
	};
}

export function isCurrentLoadToken(current: LoadTokenState, token: number, sessionId: string): boolean {
	return current.token === token && current.sessionId === sessionId;
}

export class SessionLoadGuard {
	#state: LoadTokenState = createInitialLoadTokenState();

	begin(sessionId: string): number {
		this.#state = nextLoadToken(this.#state, sessionId);
		return this.#state.token;
	}

	isCurrent(token: number, sessionId: string): boolean {
		return isCurrentLoadToken(this.#state, token, sessionId);
	}

	get state(): LoadTokenState {
		return this.#state;
	}
}

export interface SessionSwitchResult<TResult> {
	applied: boolean;
	stale: boolean;
	result?: TResult;
}

export function createSessionSwitchLoader<TResult extends { timeline?: OmpTimelineItem[] }>(
	loadSession: (sessionId: string, cwd: string) => Promise<TResult>,
	onApplied: (sessionId: string, cwd: string, result: TResult) => void,
	guard: SessionLoadGuard = new SessionLoadGuard(),
) {
	return {
		guard,
		async selectSession(sessionId: string, cwd: string): Promise<SessionSwitchResult<TResult>> {
			const token = guard.begin(sessionId);
			const result = await loadSession(sessionId, cwd);
			if (!guard.isCurrent(token, sessionId)) {
				return { applied: false, stale: true, result };
			}
			onApplied(sessionId, cwd, result);
			return { applied: true, stale: false, result };
		},
	};
}

/**
 * D-10: Validate `_omp/psi/simulate` backend response; surface an error state and never fabricate constant numbers.
 */
export type PsiSimulationResolution =
	| {
			ok: true;
			item: PsiScenarioTimelineItem;
	  }
	| {
			ok: false;
			error: string;
			errorItem: AssistantTimelineItem;
	  };

function isFiniteNumber(val: unknown): val is number {
	return typeof val === "number" && Number.isFinite(val);
}

export function resolvePsiSimulationResult(
	rawQuery: string | undefined,
	payload: unknown,
	now = Date.now(),
): PsiSimulationResolution {
	const queryText = (rawQuery || "Evaluate optimal architecture & zero-regression rollout path").trim();

	if (!isRecord(payload)) {
		const error = "Ψ foresight simulation failed: backend returned no response.";
		return {
			ok: false,
			error,
			errorItem: {
				kind: "assistant",
				id: `psi-error-${now}`,
				text: `**Ψ simulation error:** ${error}`,
				thoughtText: "",
				isThinking: false,
				isStreaming: false,
				timestamp: now,
			},
		};
	}

	if (payload.unsupported === true || payload.success === false || typeof payload.error === "string") {
		const reason =
			typeof payload.error === "string" && payload.error.trim().length > 0
				? payload.error.trim()
				: payload.unsupported === true
					? "Ψ foresight simulation backend (_omp/psi/simulate) is unsupported or unavailable."
					: "Ψ foresight simulation request failed.";
		return {
			ok: false,
			error: reason,
			errorItem: {
				kind: "assistant",
				id: `psi-error-${now}`,
				text: `**Ψ simulation error:** ${reason}`,
				thoughtText: "",
				isThinking: false,
				isStreaming: false,
				timestamp: now,
			},
		};
	}

	const credal = isRecord(payload.outcomeCredal) ? payload.outcomeCredal : null;
	if (
		!credal ||
		!isFiniteNumber(credal.low) ||
		!isFiniteNumber(credal.point) ||
		!isFiniteNumber(credal.high) ||
		!isFiniteNumber(payload.riskAdjustedEu)
	) {
		const error = "Ψ foresight simulation returned incomplete or unverified metrics.";
		return {
			ok: false,
			error,
			errorItem: {
				kind: "assistant",
				id: `psi-error-${now}`,
				text: `**Ψ simulation error:** ${error}`,
				thoughtText: "",
				isThinking: false,
				isStreaming: false,
				timestamp: now,
			},
		};
	}

	const scenarioId =
		typeof payload.scenarioId === "string" && payload.scenarioId.trim().length > 0
			? payload.scenarioId.trim()
			: `psi-scen-${now}`;

	const rawCp = isRecord(payload.criticalPath) ? payload.criticalPath : {};
	const feverZone =
		rawCp.feverZone === "red" || rawCp.feverZone === "yellow" || rawCp.feverZone === "green"
			? rawCp.feverZone
			: "green";

	const item: PsiScenarioTimelineItem = {
		kind: "psi_scenario",
		id: `psi-card-${scenarioId}`,
		scenarioId,
		queryText: typeof payload.queryText === "string" && payload.queryText.trim() ? payload.queryText : queryText,
		queryMode:
			payload.queryMode === "predictive" ||
			payload.queryMode === "intervention" ||
			payload.queryMode === "counterfactual"
				? payload.queryMode
				: "intervention",
		outcomeCredal: {
			low: credal.low,
			point: credal.point,
			high: credal.high,
			conformalRadius: isFiniteNumber(credal.conformalRadius) ? credal.conformalRadius : undefined,
			sampleCount: isFiniteNumber(credal.sampleCount) ? credal.sampleCount : undefined,
			epistemicStatus:
				credal.epistemicStatus === "calibrated_empirical" ||
				credal.epistemicStatus === "evidence_grounded" ||
				credal.epistemicStatus === "explicit_prior" ||
				credal.epistemicStatus === "ungrounded_prior"
					? credal.epistemicStatus
					: undefined,
		},
		optimalActionId: typeof payload.optimalActionId === "string" ? payload.optimalActionId : "unspecified_action",
		optimalActionLabel:
			typeof payload.optimalActionLabel === "string" ? payload.optimalActionLabel : "Unspecified action",
		riskAdjustedEu: payload.riskAdjustedEu,
		topEventChains: Array.isArray(payload.topEventChains)
			? (payload.topEventChains as PsiScenarioTimelineItem["topEventChains"])
			: [],
		sensitivityRanking: Array.isArray(payload.sensitivityRanking)
			? (payload.sensitivityRanking as PsiScenarioTimelineItem["sensitivityRanking"])
			: [],
		criticalPath: {
			criticalNodeIds: Array.isArray(rawCp.criticalNodeIds) ? (rawCp.criticalNodeIds as string[]) : [],
			criticalityIndexByNode: isRecord(rawCp.criticalityIndexByNode)
				? (rawCp.criticalityIndexByNode as Record<string, number>)
				: {},
			makespanD50: isFiniteNumber(rawCp.makespanD50) ? rawCp.makespanD50 : 0,
			makespanP90: isFiniteNumber(rawCp.makespanP90) ? rawCp.makespanP90 : 0,
			makespanVaR95: isFiniteNumber(rawCp.makespanVaR95) ? rawCp.makespanVaR95 : undefined,
			makespanCVaR95: isFiniteNumber(rawCp.makespanCVaR95) ? rawCp.makespanCVaR95 : 0,
			ccpmProjectBuffer: isFiniteNumber(rawCp.ccpmProjectBuffer) ? rawCp.ccpmProjectBuffer : undefined,
			bufferConsumptionIndex: isFiniteNumber(rawCp.bufferConsumptionIndex) ? rawCp.bufferConsumptionIndex : 0,
			feverZone,
			hpcBackend:
				rawCp.hpcBackend === "numba_cuda_gb10" || rawCp.hpcBackend === "numpy_vectorized"
					? rawCp.hpcBackend
					: undefined,
			rolloutCount: isFiniteNumber(rawCp.rolloutCount) ? rawCp.rolloutCount : undefined,
			executionTimeMs: isFiniteNumber(rawCp.executionTimeMs) ? rawCp.executionTimeMs : undefined,
		},
		evsiQueries: Array.isArray(payload.evsiQueries)
			? (payload.evsiQueries as PsiScenarioTimelineItem["evsiQueries"])
			: [],
		nodes: Array.isArray(payload.nodes) ? (payload.nodes as PsiScenarioTimelineItem["nodes"]) : [],
		deBruijnVerifiedF0: payload.deBruijnVerifiedF0 === true,
		priorGroundingStatus:
			payload.priorGroundingStatus === "fully_grounded" ||
			payload.priorGroundingStatus === "partially_grounded" ||
			payload.priorGroundingStatus === "ungrounded_structural_priors"
				? payload.priorGroundingStatus
				: undefined,
		ungroundedNodeIds: Array.isArray(payload.ungroundedNodeIds) ? (payload.ungroundedNodeIds as string[]) : undefined,
		brierSkillScore: isFiniteNumber(payload.brierSkillScore) ? payload.brierSkillScore : undefined,
		expectedCalibrationError: isFiniteNumber(payload.expectedCalibrationError)
			? payload.expectedCalibrationError
			: undefined,
		winklerIntervalScore90: isFiniteNumber(payload.winklerIntervalScore90)
			? payload.winklerIntervalScore90
			: undefined,
		committed: payload.committed === true,
		timestamp: now,
	};

	return { ok: true, item };
}

/**
 * D-20: Debounced `@` file autocomplete controller (150 ms) with stale response suppression.
 */
export function normalizeWorkspaceFiles(res: unknown): string[] {
	if (!isRecord(res) || !Array.isArray(res.files)) return [];
	return res.files
		.map(f => {
			if (typeof f === "string") return f;
			if (isRecord(f)) {
				const candidate = f.relativePath || f.path || f.name || "";
				return typeof candidate === "string" ? candidate : "";
			}
			return "";
		})
		.filter(Boolean);
}

export interface FileAutocompleteRequestParams {
	cwd: string;
	query: string;
}

export interface FileAutocompleteControllerOptions {
	debounceMs?: number;
	fetchFiles: (params: FileAutocompleteRequestParams) => Promise<unknown>;
	onResults: (files: string[], context: { cwd: string; query: string; requestId: number }) => void;
	setTimer?: (fn: () => void, ms: number) => unknown;
	clearTimer?: (handle: unknown) => void;
}

export interface FileAutocompleteScheduleInput {
	trigger: "@" | "/" | "$" | null;
	cwd: string;
	query: string;
}

export interface FileAutocompleteController {
	schedule(input: FileAutocompleteScheduleInput): number;
	cancel(): void;
	readonly currentRequestId: number;
}

export function createFileAutocompleteController(
	options: FileAutocompleteControllerOptions,
): FileAutocompleteController {
	const debounceMs = options.debounceMs ?? FILE_AUTOCOMPLETE_DEBOUNCE_MS;
	const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
	const clearTimer = options.clearTimer ?? (handle => clearTimeout(handle as number));

	let requestSeq = 0;
	let timerHandle: unknown = null;

	const clearPendingTimer = () => {
		if (timerHandle !== null) {
			clearTimer(timerHandle);
			timerHandle = null;
		}
	};

	return {
		schedule(input: FileAutocompleteScheduleInput): number {
			const reqId = ++requestSeq;
			clearPendingTimer();

			if (input.trigger !== "@") {
				return reqId;
			}

			const runFetch = () => {
				timerHandle = null;
				if (reqId !== requestSeq) return;
				void (async () => {
					try {
						const res = await options.fetchFiles({ cwd: input.cwd, query: input.query });
						if (reqId !== requestSeq) return;
						const files = normalizeWorkspaceFiles(res);
						options.onResults(files, { cwd: input.cwd, query: input.query, requestId: reqId });
					} catch {
						// Ignore transient autocomplete errors
					}
				})();
			};

			if (debounceMs <= 0) {
				runFetch();
			} else {
				timerHandle = setTimer(runFetch, debounceMs);
			}
			return reqId;
		},

		cancel(): void {
			requestSeq++;
			clearPendingTimer();
		},

		get currentRequestId(): number {
			return requestSeq;
		},
	};
}
