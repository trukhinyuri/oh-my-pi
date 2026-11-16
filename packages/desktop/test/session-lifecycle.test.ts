import { describe, expect, test } from "bun:test";
import {
	applyCurrentModeUpdate,
	applySessionBootstrap,
	bootstrapStartupSession,
	dispatchPromptOrSteer,
	ensureAcpSessionSerialized,
	findLinkedPlanForElicitation,
	resolveWireSessionId,
	spawnAndInitializeChild,
	transitionSessionMode,
} from "../electron/lib/session-lifecycle.mjs";

interface MockRuntime {
	sessionId: string;
	acpSessionId: string | undefined;
	cwd: string;
	timeline: Array<Record<string, unknown>>;
	itemIndex: Map<string, Record<string, unknown>>;
	toolItems: Map<string, Record<string, unknown>>;
	currentAssistantId: string | null;
	currentUserId: string | null;
	currentPlanId: string | null;
	modes: { availableModes: Array<{ id?: string; value?: string } | string>; currentModeId?: string } | null;
	configOptions: Array<Record<string, unknown>>;
	availableCommands: Array<Record<string, unknown>>;
	activeTurns: number;
	acpLoaded: boolean;
	acpGeneration: number;
	timelineLoaded: boolean;
	replaying: boolean;
	loadPromise: Promise<unknown> | null;
	ensurePromise: Promise<unknown> | null;
	extendedMode: string;
	offline: boolean;
}

function makeRuntime(overrides: Partial<MockRuntime> = {}): MockRuntime {
	return {
		sessionId: "sess-1",
		acpSessionId: undefined,
		cwd: "/tmp/project",
		timeline: [],
		itemIndex: new Map<string, Record<string, unknown>>(),
		toolItems: new Map<string, Record<string, unknown>>(),
		currentAssistantId: null,
		currentUserId: null,
		currentPlanId: null,
		modes: null,
		configOptions: [],
		availableCommands: [],
		activeTurns: 0,
		acpLoaded: false,
		acpGeneration: -1,
		timelineLoaded: false,
		replaying: false,
		loadPromise: null,
		ensurePromise: null,
		extendedMode: "default",
		offline: false,
		...overrides,
	};
}

describe("D-01 startup session bootstrap", () => {
	test("applySessionBootstrap applies modes, configOptions, and availableCommands and bootstrapStartupSession persists activeSessionId", async () => {
		const rtMap = new Map<string, MockRuntime>();
		const storeUpdates: Array<Record<string, unknown>> = [];
		let bootstrapEmits = 0;
		let globalModes: unknown = null;
		let globalOptions: unknown = null;

		const store = {
			data: {
				activeSessionId: "",
				activeCwd: "/tmp/workspace",
			},
			update(patch: Record<string, unknown>) {
				Object.assign(this.data, patch);
				storeUpdates.push(patch);
			},
		};

		const acp = {
			async request(method: string, params: Record<string, unknown>) {
				expect(method).toBe("session/new");
				expect(params.cwd).toBe("/tmp/workspace");
				return {
					sessionId: "acp-new-1",
					modes: { availableModes: [{ id: "default" }, { id: "plan" }], currentModeId: "default" },
					configOptions: [{ id: "model", category: "model", type: "select", currentValue: "claude-opus" }],
					availableCommands: [{ name: "plan", description: "Plan mode" }],
				};
			},
		};

		await bootstrapStartupSession({
			store,
			acp,
			sessionIndex: { resolve: async () => null },
			getOrCreateRuntime: (id: string, cwd: string) => {
				const rt = makeRuntime({ sessionId: id, cwd });
				rtMap.set(id, rt);
				return rt;
			},
			ensureAcpSession: async () => {},
			applySessionSetup: (rt: MockRuntime, res: Record<string, unknown>) =>
				applySessionBootstrap(rt, res, {
					onModes: (m: unknown) => {
						globalModes = m;
					},
					onConfigOptions: (o: unknown) => {
						globalOptions = o;
					},
				}),
			scheduleBootstrapEmit: () => {
				bootstrapEmits += 1;
			},
			defaultCwd: "/tmp/default",
		});

		expect(store.data.activeSessionId).toBe("acp-new-1");
		expect(storeUpdates).toEqual([{ activeSessionId: "acp-new-1", activeCwd: "/tmp/workspace" }]);
		const createdRt = rtMap.get("acp-new-1");
		expect(createdRt).toBeDefined();
		expect(createdRt?.acpLoaded).toBe(true);
		expect(createdRt?.modes?.currentModeId).toBe("default");
		expect(createdRt?.configOptions).toHaveLength(1);
		expect(globalModes).toEqual({ availableModes: [{ id: "default" }, { id: "plan" }], currentModeId: "default" });
		expect(globalOptions).toHaveLength(1);
		expect(bootstrapEmits).toBe(1);
	});
});

describe("D-07 elicitation linking without /plan/i regex", () => {
	test("does not link elicitation containing 'plan' in text when no explicit plan request id or kind is given", () => {
		const oldPlan = {
			kind: "plan",
			id: "plan-todo-1",
			entries: [{ content: "Step 1", status: "completed" }],
		};
		const timeline = [oldPlan];

		const linked = findLinkedPlanForElicitation(
			timeline,
			{
				sessionId: "sess-1",
				message: "Which deployment plan should we use for staging?",
				requestedSchema: {
					type: "object",
					properties: { env: { type: "string" } },
				},
			},
			42,
			"Which deployment plan should we use for staging?",
		);

		expect(linked).toBeNull();
		expect(oldPlan).not.toHaveProperty("elicitationRequestId");
	});

	test("links elicitation only when agent provides an explicit plan id or plan_review metadata", () => {
		const planA = { kind: "plan", id: "plan-a", entries: [] };
		const planB = { kind: "plan", id: "plan-b", entries: [] };
		const timeline = [planA, planB];

		const linked = findLinkedPlanForElicitation(
			timeline,
			{
				sessionId: "sess-1",
				message: "Approve execution?",
				_meta: { planId: "plan-a" },
			},
			99,
			"Approve execution?",
		);

		expect(linked).toBe(planA);
		expect((planA as Record<string, unknown>).elicitationRequestId).toBe(99);
		expect(planB).not.toHaveProperty("elicitationRequestId");
	});
});

describe("D-08 + BC-02 + BC-01 setExtendedMode / transitionSessionMode", () => {
	test("uses rt.acpSessionId when present, propagates errors, and only updates currentModeId from response or current_mode_update", async () => {
		const rt = makeRuntime({
			sessionId: "codex-imported-1",
			acpSessionId: "acp-live-77",
			modes: { availableModes: [{ id: "default" }, { id: "plan" }], currentModeId: "default" },
		});
		const calls: Array<{ method: string; params: Record<string, unknown> }> = [];

		expect(resolveWireSessionId(rt, "codex-imported-1")).toBe("acp-live-77");

		// 1) Failure must reject and leave currentModeId unchanged
		const failingAcp = {
			async request(method: string, params: Record<string, unknown>) {
				calls.push({ method, params });
				throw new Error("Unsupported ACP mode: plan");
			},
		};

		await expect(
			transitionSessionMode({
				rt,
				sessionId: "codex-imported-1",
				mode: "plan",
				acp: failingAcp,
				ensureAcpSession: async () => {},
			}),
		).rejects.toThrow("Unsupported ACP mode: plan");

		expect(calls[0]).toEqual({
			method: "session/set_mode",
			params: { sessionId: "acp-live-77", modeId: "plan" },
		});
		expect(rt.modes?.currentModeId).toBe("default");

		// 2) Success with response updates currentModeId; notifications via applyCurrentModeUpdate also update
		calls.length = 0;
		const succeedingAcp = {
			async request(method: string, params: Record<string, unknown>) {
				calls.push({ method, params });
				return { currentModeId: "plan" };
			},
		};

		await transitionSessionMode({
			rt,
			sessionId: "codex-imported-1",
			mode: "plan",
			acp: succeedingAcp,
			ensureAcpSession: async () => {},
		});

		expect(calls).toEqual([
			{
				method: "session/set_mode",
				params: { sessionId: "acp-live-77", modeId: "plan" },
			},
		]);
		expect(rt.modes?.currentModeId).toBe("plan");

		applyCurrentModeUpdate(rt, "default");
		expect(rt.modes?.currentModeId).toBe("default");
		expect(rt.extendedMode).toBe("default");
	});

	test("BC-01: vibe/goal/loop never fork a background session or send '/vibe' prompt, and reject when not advertised by agent", async () => {
		const rt = makeRuntime({
			sessionId: "sess-1",
			modes: { availableModes: [{ id: "default" }, { id: "plan" }], currentModeId: "default" },
			availableCommands: [{ name: "plan", description: "Plan" }],
		});
		const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
		const acp = {
			async request(method: string, params: Record<string, unknown>) {
				calls.push({ method, params });
				return {};
			},
		};

		await expect(
			transitionSessionMode({
				rt,
				sessionId: "sess-1",
				mode: "vibe",
				acp,
				ensureAcpSession: async () => {},
			}),
		).rejects.toThrow(/not supported over ACP/i);

		expect(calls).toHaveLength(0);
		expect(rt.extendedMode).toBe("default");
		expect(rt.modes?.currentModeId).toBe("default");
	});
});

describe("D-12 kill spawned omp acp child when initialize fails", () => {
	test("kills the spawned child process and runs cleanup when initialize rejects or times out", async () => {
		let killedWith: string | null = null;
		let cleanedUpProc: unknown = null;
		const fakeProc = {
			pid: 4242,
			kill(sig = "SIGTERM") {
				killedWith = sig;
				return true;
			},
		};

		await expect(
			spawnAndInitializeChild({
				spawnFn: () => fakeProc,
				rawRequest: async () => {
					throw Object.assign(new Error("ACP request timed out: initialize"), { code: -32001 });
				},
				onExitCleanup: (proc: unknown) => {
					cleanedUpProc = proc;
				},
				initializeParams: { protocolVersion: 1 },
				timeoutMs: 50,
			}),
		).rejects.toThrow("ACP request timed out: initialize");

		expect(killedWith).toBe("SIGTERM");
		expect(cleanedUpProc).toBe(fakeProc);
	});
});

describe("D-13 ensureAcpSession awaits in-flight rt.loadPromise", () => {
	test("waits for in-flight loadSession before deciding whether session/resume is needed", async () => {
		const rt = makeRuntime({ sessionId: "sess-race", acpLoaded: false, acpGeneration: -1 });
		const methods: string[] = [];

		const loadDeferred = Promise.withResolvers<void>();
		rt.loadPromise = (async () => {
			methods.push("session/load:start");
			await loadDeferred.promise;
			rt.acpLoaded = true;
			rt.acpGeneration = 1;
			methods.push("session/load:done");
		})();

		const acp = {
			generation: 1,
			lastError: "",
			async ensureReady() {},
			async request(method: string) {
				methods.push(method);
				return {};
			},
		};

		const ensurePromise = ensureAcpSessionSerialized({
			rt,
			acp,
			resolveCwd: (cwd: string) => cwd,
			applySessionSetup: () => {},
			resetTimeline: () => {},
			finalizeAllStreaming: () => {},
			emitTimelineReset: () => {},
			runtimes: new Map(),
		});

		// While loadPromise is still pending, session/resume must NOT have been called
		await Promise.resolve();
		expect(methods).toEqual(["session/load:start"]);

		loadDeferred.resolve();
		await ensurePromise;

		// Because loadPromise set acpLoaded=true for generation 1, session/resume is skipped entirely
		expect(methods).toEqual(["session/load:start", "session/load:done"]);
	});
});

describe("BC-12 resubmit prompt through session/prompt on steer outcome promptRequired", () => {
	test("when _session/steering returns promptRequired, submits the same blocks via session/prompt and begins turn", async () => {
		const rt = makeRuntime({
			sessionId: "sess-steer",
			acpSessionId: "acp-steer-1",
			activeTurns: 1,
		});
		const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
		const begunItems: Array<Record<string, unknown>> = [];
		const endedReasons: string[] = [];

		const acp = {
			async request(method: string, params: Record<string, unknown>) {
				requests.push({ method, params });
				if (method === "_session/steering") {
					return { outcome: "promptRequired" };
				}
				if (method === "session/prompt") {
					return { stopReason: "end_turn" };
				}
				throw new Error(`Unexpected method ${method}`);
			},
		};

		const promptBlocks = [{ type: "text", text: "follow up instruction" }];
		const userItem = { kind: "user", id: "user-1", text: "follow up instruction" };

		const result = await dispatchPromptOrSteer({
			rt,
			sessionId: "sess-steer",
			mode: "steer",
			prompt: promptBlocks,
			userItem,
			acp,
			pushItem: () => {},
			beginTurn: (_rt: unknown, item: Record<string, unknown>) => {
				begunItems.push(item);
			},
			endTurn: (_rt: unknown, reason: string) => {
				endedReasons.push(reason);
			},
		});

		expect(result).toEqual({ stopReason: "end_turn", outcome: "completed" });
		expect(requests).toEqual([
			{
				method: "_session/steering",
				params: { sessionId: "acp-steer-1", prompt: promptBlocks },
			},
			{
				method: "session/prompt",
				params: { sessionId: "acp-steer-1", prompt: promptBlocks },
			},
		]);
		expect(begunItems).toEqual([userItem]);
		expect(endedReasons).toEqual(["end_turn"]);
	});
});
