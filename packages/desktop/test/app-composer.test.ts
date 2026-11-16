import { describe, expect, test } from "bun:test";
import {
	applyTerminalUpdateEvent,
	applyTimelineAppend,
	createFileAutocompleteController,
	createOptimisticUserItem,
	createSessionSwitchLoader,
	extractCanonicalUserItemId,
	FILE_AUTOCOMPLETE_DEBOUNCE_MS,
	reconcileOptimisticUserId,
	reconcileTimelineUpsert,
	reduceRunningState,
	reduceSessionScopedEvent,
	resolvePsiSimulationResult,
	SessionLoadGuard,
	type SessionScopedState,
} from "../src/lib/app-composer-state";
import { createDraftStore, DEFAULT_DRAFT_STORAGE_KEY } from "../src/lib/composer-draft-store";
import type { AssistantTimelineItem, OmpTimelineItem, OmpUsageSummary, UserTimelineItem } from "../src/types";

function createFakeTimerHarness() {
	let nextId = 1;
	const pending = new Map<number, { fn: () => void; ms: number }>();
	return {
		setTimer: (fn: () => void, ms: number): number => {
			const id = nextId++;
			pending.set(id, { fn, ms });
			return id;
		},
		clearTimer: (handle: unknown): void => {
			pending.delete(handle as number);
		},
		pendingCount: (): number => pending.size,
		lastDelay: (): number | undefined => {
			const values = Array.from(pending.values());
			return values[values.length - 1]?.ms;
		},
		runAll: (): void => {
			const entries = Array.from(pending.entries());
			pending.clear();
			for (const [, entry] of entries) {
				entry.fn();
			}
		},
	};
}

function createFakeStorage() {
	const map = new Map<string, string>();
	let writeCount = 0;
	return {
		getItem: (key: string): string | null => map.get(key) ?? null,
		setItem: (key: string, value: string): void => {
			writeCount++;
			map.set(key, value);
		},
		removeItem: (key: string): void => {
			writeCount++;
			map.delete(key);
		},
		getWriteCount: (): number => writeCount,
		dump: (): Record<string, string> => Object.fromEntries(map.entries()),
	};
}

interface DeferredResult<T> {
	promise: Promise<T>;
	resolve: (val: T) => void;
	reject: (err: unknown) => void;
}

describe("OMP Desktop App & Composer defects (D-02, D-03, D-04, D-05, D-10, D-16, D-18, D-20)", () => {
	test("D-02: ignores timeline-update, turn-state, permission, elicitation, and usage events from non-active sessions", () => {
		const initialUsage: OmpUsageSummary = { contextUsed: 1200, contextSize: 1_000_000, costUsd: 0.01 };
		const existingItem: UserTimelineItem = {
			kind: "user",
			id: "user-1",
			text: "Active session prompt",
			timestamp: 1000,
		};
		const baseState: SessionScopedState = {
			activeSessionId: "sess-active",
			timeline: [existingItem],
			isRunning: false,
			usage: initialUsage,
		};

		// Foreign timeline upsert
		const afterForeignUpsert = reduceSessionScopedEvent(baseState, {
			type: "timeline-update",
			payload: {
				sessionId: "sess-foreign",
				op: "upsert",
				items: [{ kind: "assistant", id: "asst-foreign", text: "leaked", thoughtText: "", timestamp: 1001 }],
			},
		});
		expect(afterForeignUpsert.applied).toBe(false);
		expect(afterForeignUpsert.timeline).toEqual([existingItem]);

		// Foreign turn-state
		const afterForeignTurn = reduceSessionScopedEvent(baseState, {
			type: "turn-state",
			payload: { sessionId: "sess-foreign", status: "running" },
		});
		expect(afterForeignTurn.applied).toBe(false);
		expect(afterForeignTurn.isRunning).toBe(false);

		// Foreign permission-request & elicitation-request
		const afterForeignPerm = reduceSessionScopedEvent(baseState, {
			type: "permission-request",
			payload: {
				sessionId: "sess-foreign",
				item: {
					kind: "approval",
					id: "approval-1",
					requestId: "req-1",
					sessionId: "sess-foreign",
					toolCallId: "tc-1",
					title: "Run rm",
					options: [],
					timestamp: 1002,
				},
			},
		});
		expect(afterForeignPerm.applied).toBe(false);
		expect(afterForeignPerm.timeline).toHaveLength(1);
		expect(afterForeignPerm.isRunning).toBe(false);

		// Foreign usage-update
		const afterForeignUsage = reduceSessionScopedEvent(baseState, {
			type: "usage-update",
			payload: {
				sessionId: "sess-foreign",
				usage: { contextUsed: 999_999, contextSize: 1_000_000, costUsd: 42.5 },
			},
		});
		expect(afterForeignUsage.applied).toBe(false);
		expect(afterForeignUsage.usage).toEqual(initialUsage);

		// Matching session events ARE applied
		const afterActiveUpsert = reduceSessionScopedEvent(baseState, {
			type: "timeline-update",
			payload: {
				sessionId: "sess-active",
				op: "upsert",
				items: [{ kind: "assistant", id: "asst-active", text: "ok", thoughtText: "", timestamp: 1003 }],
			},
		});
		expect(afterActiveUpsert.applied).toBe(true);
		expect(afterActiveUpsert.timeline).toHaveLength(2);

		const afterActiveUsage = reduceSessionScopedEvent(afterActiveUpsert, {
			type: "usage-update",
			payload: {
				sessionId: "sess-active",
				usage: { contextUsed: 4500, costUsd: 0.05 },
			},
		});
		expect(afterActiveUsage.applied).toBe(true);
		expect(afterActiveUsage.usage.contextUsed).toBe(4500);
		expect(afterActiveUsage.usage.costUsd).toBe(0.05);
	});

	test("D-03: drops stale loadSession responses when switching sessions A -> B out of order", async () => {
		const deferredA = Promise.withResolvers<{ sessionId: string; timeline: OmpTimelineItem[] }>();
		const deferredB = Promise.withResolvers<{ sessionId: string; timeline: OmpTimelineItem[] }>();

		let visibleSessionId = "";
		let visibleTimeline: OmpTimelineItem[] = [];

		const guard = new SessionLoadGuard();
		const loader = createSessionSwitchLoader(
			(sessionId: string) => (sessionId === "sess-A" ? deferredA.promise : deferredB.promise),
			(sessionId, _cwd, res) => {
				visibleSessionId = sessionId;
				visibleTimeline = res.timeline;
			},
			guard,
		);

		const switchAPromise = loader.selectSession("sess-A", "/repo/a");
		const switchBPromise = loader.selectSession("sess-B", "/repo/b");

		const timelineB: OmpTimelineItem[] = [{ kind: "user", id: "u-b", text: "Message in B", timestamp: 200 }];
		const timelineA: OmpTimelineItem[] = [{ kind: "user", id: "u-a", text: "Stale message in A", timestamp: 100 }];

		// B resolves first, then slow A resolves later
		deferredB.resolve({ sessionId: "sess-B", timeline: timelineB });
		const resB = await switchBPromise;
		expect(resB.applied).toBe(true);
		expect(resB.stale).toBe(false);
		expect(visibleSessionId).toBe("sess-B");
		expect(visibleTimeline).toEqual(timelineB);

		deferredA.resolve({ sessionId: "sess-A", timeline: timelineA });
		const resA = await switchAPromise;
		expect(resA.applied).toBe(false);
		expect(resA.stale).toBe(true);
		expect(visibleSessionId).toBe("sess-B");
		expect(visibleTimeline).toEqual(timelineB);
	});

	test("D-04: reconciles optimistic user message with main user upsert or returned id without duplicates", () => {
		const optimistic = createOptimisticUserItem("Fix the race condition", [], 1000, 1);
		expect(optimistic.id).toBe("usr-1000-1");

		// Case 1: main's user upsert arrives with `user-...` id
		const mainUserItem: UserTimelineItem = {
			kind: "user",
			id: "user-1005-1",
			text: "Fix the race condition",
			timestamp: 1005,
		};
		const afterUpsert = reconcileTimelineUpsert([optimistic], [mainUserItem]);
		expect(afterUpsert).toHaveLength(1);
		expect(afterUpsert[0]).toEqual(mainUserItem);

		// Subsequent upsert of the same main item updates in-place
		const afterSecondUpsert = reconcileTimelineUpsert(afterUpsert, [mainUserItem]);
		expect(afterSecondUpsert).toHaveLength(1);

		// Case 2: sendPrompt returns canonical id before upsert arrives
		const canonicalId = extractCanonicalUserItemId({ userItemId: "user-2000-1", outcome: "completed" });
		expect(canonicalId).toBe("user-2000-1");
		const renamed = reconcileOptimisticUserId([optimistic], optimistic.id, canonicalId);
		expect(renamed).toHaveLength(1);
		expect(renamed[0].id).toBe("user-2000-1");
		const afterUpsertOnRenamed = reconcileTimelineUpsert(renamed, [
			{ kind: "user", id: "user-2000-1", text: "Fix the race condition", timestamp: 2000 },
		]);
		expect(afterUpsertOnRenamed).toHaveLength(1);

		// Case 3: sendPrompt returns canonical id after upsert already arrived
		const deduplicated = reconcileOptimisticUserId([optimistic, mainUserItem], optimistic.id, mainUserItem.id);
		expect(deduplicated).toHaveLength(1);
		expect(deduplicated[0].id).toBe("user-1005-1");
	});

	test("D-05: draft store keys drafts per sessionId, debounces storage writes, and flushes on beforeunload", () => {
		const timers = createFakeTimerHarness();
		const storage = createFakeStorage();
		let unloadListener: (() => void) | null = null;
		const fakeWindow = {
			addEventListener: (type: string, listener: () => void) => {
				if (type === "beforeunload") unloadListener = listener;
			},
			removeEventListener: (type: string, listener: () => void) => {
				if (type === "beforeunload" && unloadListener === listener) unloadListener = null;
			},
		};

		const store = createDraftStore({
			storage,
			debounceMs: 200,
			setTimer: timers.setTimer,
			clearTimer: timers.clearTimer,
			now: () => 5000,
		});
		const detach = store.attachBeforeUnload(fakeWindow);

		store.setDraft("sess-A", "d");
		store.setDraft("sess-A", "dr");
		store.setDraft("sess-A", "draft for A");
		store.setDraft("sess-B", "draft for B");

		// In-memory values are available immediately per session, but debounced storage has not written yet
		expect(store.getDraft("sess-A")).toBe("draft for A");
		expect(store.getDraft("sess-B")).toBe("draft for B");
		expect(store.getDraft("sess-C")).toBe("");
		expect(storage.getWriteCount()).toBe(0);
		expect(timers.pendingCount()).toBe(1);

		// Firing debounce timer writes once
		timers.runAll();
		expect(storage.getWriteCount()).toBe(1);

		// Another edit followed by beforeunload flushes immediately without waiting for timer
		store.setDraft("sess-A", "updated A before unload");
		expect(store.hasPendingFlush()).toBe(true);
		expect(unloadListener).not.toBeNull();
		unloadListener!();
		expect(store.hasPendingFlush()).toBe(false);
		expect(storage.getWriteCount()).toBe(2);

		// Re-hydrating a new store from the same storage recovers per-session drafts
		const restoredStore = createDraftStore({
			storage,
			storageKey: DEFAULT_DRAFT_STORAGE_KEY,
			debounceMs: 200,
			setTimer: timers.setTimer,
			clearTimer: timers.clearTimer,
		});
		expect(restoredStore.getDraft("sess-A")).toBe("updated A before unload");
		expect(restoredStore.getDraft("sess-B")).toBe("draft for B");

		detach();
		expect(unloadListener).toBeNull();
	});

	test("D-10: resolvePsiSimulationResult returns error state and never fabricates constant numbers on backend failure", () => {
		// Backend returns { unsupported: true }
		const unsupportedRes = resolvePsiSimulationResult("Check rollout", { unsupported: true }, 3000);
		expect(unsupportedRes.ok).toBe(false);
		if (!unsupportedRes.ok) {
			expect(unsupportedRes.error).toContain("unsupported");
			expect(unsupportedRes.errorItem.kind).toBe("assistant");
			expect(unsupportedRes.errorItem.text).toContain("Ψ simulation error");
			expect(unsupportedRes.errorItem.text).not.toContain("0.83");
			expect(unsupportedRes.errorItem.text).not.toContain("84.2");
		}

		// Backend throws / returns undefined
		const undefinedRes = resolvePsiSimulationResult("Check rollout", undefined, 3001);
		expect(undefinedRes.ok).toBe(false);

		// Backend returns valid simulation without deBruijnVerifiedF0 -> defaults to false, never true
		const validRes = resolvePsiSimulationResult(
			"Check rollout",
			{
				scenarioId: "scen-real-1",
				queryMode: "intervention",
				outcomeCredal: { low: 0.61, point: 0.72, high: 0.81 },
				optimalActionId: "act-1",
				optimalActionLabel: "Canary",
				riskAdjustedEu: 19.5,
			},
			3002,
		);
		expect(validRes.ok).toBe(true);
		if (validRes.ok) {
			expect(validRes.item.outcomeCredal.point).toBe(0.72);
			expect(validRes.item.riskAdjustedEu).toBe(19.5);
			expect(validRes.item.deBruijnVerifiedF0).toBe(false);
			expect(validRes.item.criticalPath.hpcBackend).toBeUndefined();
			expect(validRes.item.criticalPath.executionTimeMs).toBeUndefined();
			expect(validRes.item.criticalPath.rolloutCount).toBeUndefined();
		}
	});

	test("D-16: handles timeline-update append deltas for text and thought and requests reload on unknown id", () => {
		const initialAssistant: AssistantTimelineItem = {
			kind: "assistant",
			id: "asst-1",
			text: "Hello",
			thoughtText: "Step 1",
			isThinking: true,
			isStreaming: true,
			timestamp: 1000,
		};
		const state: SessionScopedState = {
			activeSessionId: "sess-1",
			timeline: [initialAssistant],
			isRunning: true,
			usage: { contextUsed: 0, contextSize: 1_000_000, costUsd: 0 },
		};

		// Append to text
		const afterTextAppend = reduceSessionScopedEvent(state, {
			type: "timeline-update",
			payload: {
				sessionId: "sess-1",
				kind: "append",
				id: "asst-1",
				field: "text",
				value: " world!",
			},
		});
		expect(afterTextAppend.applied).toBe(true);
		expect(afterTextAppend.needsReloadSessionId).toBeNull();
		expect((afterTextAppend.timeline[0] as AssistantTimelineItem).text).toBe("Hello world!");

		// Append to thought
		const afterThoughtAppend = reduceSessionScopedEvent(afterTextAppend, {
			type: "timeline-update",
			payload: {
				sessionId: "sess-1",
				kind: "append",
				id: "asst-1",
				field: "thought",
				value: " -> Step 2",
			},
		});
		expect(afterThoughtAppend.applied).toBe(true);
		expect(afterThoughtAppend.needsReloadSessionId).toBeNull();
		expect((afterThoughtAppend.timeline[0] as AssistantTimelineItem).thoughtText).toBe("Step 1 -> Step 2");

		// Unknown item id -> ignore delta, preserve timeline, and request reload of active session
		const afterUnknownAppend = reduceSessionScopedEvent(afterThoughtAppend, {
			type: "timeline-update",
			payload: {
				sessionId: "sess-1",
				kind: "append",
				id: "asst-missing",
				field: "text",
				value: "orphan chunk",
			},
		});
		expect(afterUnknownAppend.timeline).toEqual(afterThoughtAppend.timeline);
		expect(afterUnknownAppend.needsReloadSessionId).toBe("sess-1");

		// Direct applyTimelineAppend check
		const directUnknown = applyTimelineAppend(afterThoughtAppend.timeline, {
			id: "asst-missing",
			field: "text",
			value: "chunk",
		});
		expect(directUnknown.applied).toBe(false);
		expect(directUnknown.needsReload).toBe(true);

		// Terminal append delta
		const terms = applyTerminalUpdateEvent(
			[{ id: "term-1", title: "bash", cwd: "/repo", output: "line1\n", isRunning: true }],
			{ kind: "terminal-append", id: "term-1", chunk: "line2\n" },
		);
		expect(terms[0].output).toBe("line1\nline2\n");
	});

	test("D-18: derives isRunning strictly from turn-state events of the active session", () => {
		let isRunning = false;

		// Active session starts turn
		isRunning = reduceRunningState(
			isRunning,
			{ type: "turn-state", payload: { sessionId: "sess-1", status: "running" } },
			"sess-1",
		);
		expect(isRunning).toBe(true);

		// Foreign session finishes turn -> active session stays running
		isRunning = reduceRunningState(
			isRunning,
			{ type: "turn-state", payload: { sessionId: "sess-2", status: "idle" } },
			"sess-1",
		);
		expect(isRunning).toBe(true);

		// Active session enters approval -> still running
		isRunning = reduceRunningState(
			isRunning,
			{ type: "turn-state", payload: { sessionId: "sess-1", status: "approval" } },
			"sess-1",
		);
		expect(isRunning).toBe(true);

		// Active session finishes turn -> idle
		isRunning = reduceRunningState(
			isRunning,
			{ type: "turn-state", payload: { sessionId: "sess-1", status: "idle" } },
			"sess-1",
		);
		expect(isRunning).toBe(false);
	});

	test("D-20: debounces @ file autocomplete by 150 ms and drops stale out-of-order results", async () => {
		const timers = createFakeTimerHarness();
		const requests: Array<{ cwd: string; query: string }> = [];
		const deferredByQuery = new Map<string, DeferredResult<{ files: string[] }>>();
		const appliedResults: string[][] = [];

		const controller = createFileAutocompleteController({
			debounceMs: FILE_AUTOCOMPLETE_DEBOUNCE_MS,
			setTimer: timers.setTimer,
			clearTimer: timers.clearTimer,
			fetchFiles: ({ cwd, query }) => {
				requests.push({ cwd, query });
				const d = Promise.withResolvers<{ files: string[] }>();
				deferredByQuery.set(query, d);
				return d.promise;
			},
			onResults: files => {
				appliedResults.push(files);
			},
		});

		// Rapid keystrokes within 150 ms debounce window
		controller.schedule({ trigger: "@", cwd: "/repo", query: "a" });
		controller.schedule({ trigger: "@", cwd: "/repo", query: "ap" });
		controller.schedule({ trigger: "@", cwd: "/repo", query: "app" });

		expect(timers.lastDelay()).toBe(150);
		expect(requests).toHaveLength(0);

		// Fire debounce for "app"
		timers.runAll();
		expect(requests).toEqual([{ cwd: "/repo", query: "app" }]);

		// User types further ("app.t") and its debounce fires before "app" resolves
		controller.schedule({ trigger: "@", cwd: "/repo", query: "app.t" });
		timers.runAll();
		expect(requests).toEqual([
			{ cwd: "/repo", query: "app" },
			{ cwd: "/repo", query: "app.t" },
		]);

		// Newer request "app.t" resolves first
		deferredByQuery.get("app.t")!.resolve({ files: ["src/App.tsx"] });
		await Promise.resolve();
		expect(appliedResults).toEqual([["src/App.tsx"]]);

		// Older stale request "app" resolves later -> must be ignored
		deferredByQuery.get("app")!.resolve({ files: ["src/old-app.ts", "src/App.tsx"] });
		await Promise.resolve();
		expect(appliedResults).toEqual([["src/App.tsx"]]);
	});
});
