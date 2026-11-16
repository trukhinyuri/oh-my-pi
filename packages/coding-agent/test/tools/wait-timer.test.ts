import { afterEach, beforeAll, describe, expect, test, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { TOOL_INTERRUPT_ABORT_REASON } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ManagedTimers } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/managed-timers";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { getThemeByName, initTheme, setThemeInstance, type Theme } from "@oh-my-pi/pi-tui/theme";
import { type CoordinationDetails, waitToolRenderer } from "@oh-my-pi/pi-tui/tools/wait";
import { createInteractiveModeContext } from "../helpers/interactive-mode-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

/** Advance the fake clock, then let the promise chains the fired timers resolved run. */
async function advance(ms: number): Promise<void> {
	vi.advanceTimersByTime(ms);
	for (let i = 0; i < 5; i++) await Promise.resolve();
}

function timerSession() {
	const disposers: Array<() => void> = [];
	const changes: Array<() => void> = [];
	const cancellations: Array<() => void> = [];
	const delivered: number[] = [];
	const session = {
		cwd: process.cwd(),
		settings: Settings.isolated({ "launch.enabled": false }),
		canWakeAfterTurn: () => true,
		queueWaitTimerWake: async (wakeAt: number, admitTurn: () => boolean) => {
			if (!admitTurn()) return;
			delivered.push(wakeAt);
		},
		registerDisposeCallback: (callback: () => void) => {
			disposers.push(callback);
		},
		registerSessionChangeCallback: (callback: () => void) => {
			changes.push(callback);
		},
		registerWaitTimerCancelCallback: (callback: () => void) => {
			cancellations.push(callback);
		},
	} as unknown as ToolSession;
	const dispose = () => {
		for (const callback of disposers) callback();
	};
	cleanups.push(dispose);
	return {
		session,
		delivered,
		dispose,
		cancel: () => {
			for (const callback of cancellations) callback();
		},
		change: () => {
			for (const callback of changes) callback();
		},
	};
}

describe("non-holding wait timer", () => {
	test("a cancelled queued callback cannot deliver or retire a replacement timer", async () => {
		vi.useFakeTimers();
		const { session, delivered, cancel } = timerSession();
		const timers = vi.spyOn(ManagedTimers.prototype, "setTimeout");
		await new WaitTool(session).execute("cancelled", { delayMs: 100 });
		const staleCallback = timers.mock.calls[0]![0];
		cancel();
		expect(vi.getTimerCount()).toBe(0);
		await new WaitTool(session).execute("replacement", { delayMs: 200 });
		await staleCallback();
		expect(delivered).toEqual([]);
		vi.advanceTimersByTime(200);
		expect(delivered).toHaveLength(1);
	});

	test.each(["delayMs", "until"] as const)(
		"%s beyond the timer limit cannot overflow into an immediate wake",
		async field => {
			vi.useFakeTimers();
			const now = Date.now();
			const max = 2 ** 31 - 1;
			const { session, delivered } = timerSession();
			const result = await new WaitTool(session).execute(
				"timer",
				field === "delayMs" ? { delayMs: max + 1000 } : { until: new Date(now + max + 1000).toISOString() },
			);
			expect(result.content).toEqual([
				{ type: "text", text: expect.stringContaining(new Date(now + max).toISOString()) },
			]);
			vi.advanceTimersByTime(max - 1);
			expect(delivered).toEqual([]);
			vi.advanceTimersByTime(1);
			expect(delivered).toEqual([now + max]);
		},
	);

	test("a second timed wait replaces the pending wake: one wake, at the newest time", async () => {
		vi.useFakeTimers();
		const now = Date.now();
		const { session, delivered } = timerSession();
		await new WaitTool(session).execute("first", { delayMs: 100 });
		// Through another tool instance, later than the pending wake: the agent
		// worked on and asked for more time, as in a turn that outlives its timer.
		const second = await new WaitTool(session).execute("second", { delayMs: 300 });
		expect(second.content).toEqual([
			{ type: "text", text: expect.stringContaining(`Wake scheduled for ${new Date(now + 300).toISOString()}`) },
		]);
		expect(second.content).toEqual([
			{
				type: "text",
				text: expect.stringContaining(`replaces the wake pending for ${new Date(now + 100).toISOString()}`),
			},
		]);
		expect(second.details?.timer).toEqual({ state: "scheduled", wakeAt: now + 300, replacedWakeAt: now + 100 });
		expect(vi.getTimerCount()).toBe(1);
		vi.advanceTimersByTime(299);
		expect(delivered).toEqual([]);
		vi.advanceTimersByTime(1);
		expect(delivered).toEqual([now + 300]);
		// An earlier time wins the same way, and the slot frees after delivery.
		await new WaitTool(session).execute("third", { delayMs: 500 });
		await new WaitTool(session).execute("fourth", { delayMs: 1 });
		vi.advanceTimersByTime(500);
		expect(delivered).toEqual([now + 300, now + 301]);
	});

	test("replacing a wake settles the replaced wake's drain and keeps one pending marker", async () => {
		vi.useFakeTimers();
		const { session } = timerSession();
		const tracked: Array<{ settled: boolean; pending: boolean }> = [];
		session.trackWaitTimerWake = wake => {
			const entry = { settled: false, pending: true };
			tracked.push(entry);
			void wake.then(() => {
				entry.settled = true;
			});
			return () => {
				entry.pending = false;
			};
		};
		await new WaitTool(session).execute("first", { delayMs: 100 });
		await new WaitTool(session).execute("second", { delayMs: 300 });
		await Promise.resolve();
		// A drain that awaited the first wake must not hang on a timer that will never fire.
		expect(tracked).toEqual([
			{ settled: true, pending: false },
			{ settled: false, pending: true },
		]);
	});

	test("a wake that came due without starting its turn is replaced, retracted and reported as overdue", async () => {
		vi.useFakeTimers();
		const now = Date.now();
		const { session, delivered } = timerSession();
		// Delivery preflight that outlasts the due time: the wake is overdue while
		// the turn that should take it is still running.
		const preflight = Promise.withResolvers<void>();
		session.queueWaitTimerWake = async (wakeAt, admitTurn) => {
			await preflight.promise;
			if (!admitTurn()) return;
			delivered.push(wakeAt);
		};
		await new WaitTool(session).execute("first", { delayMs: 100 });
		vi.advanceTimersByTime(700);
		const result = await new WaitTool(session).execute("second", { delayMs: 600_000 });
		const text = result.content.map(block => (block.type === "text" ? block.text : "")).join("");
		expect(text).toContain(`Wake scheduled for ${new Date(now + 700 + 600_000).toISOString()}`);
		expect(text).toContain(`replaces the wake set for ${new Date(now + 100).toISOString()}, which was already due`);
		// The overdue delivery finishes its preflight later: it must not start a turn.
		preflight.resolve();
		await advance(0);
		expect(delivered).toEqual([]);
		await advance(600_000);
		expect(delivered).toEqual([now + 700 + 600_000]);
	});

	test("arming returns before delivery and plain wait does not hold on the timer", async () => {
		vi.useFakeTimers();
		const now = Date.now();
		const { session, delivered } = timerSession();
		const tool = new WaitTool(session);
		await tool.execute("timer", { until: new Date(now + 1000).toISOString() });
		expect(delivered).toEqual([]);
		expect((await tool.execute("plain", {})).useless).toBe(true);
		vi.advanceTimersByTime(1000);
		expect(delivered).toEqual([now + 1000]);
	});

	test("teardown cancels the wake and rejects reuse of the disposed tool session", async () => {
		vi.useFakeTimers();
		const { session, delivered, dispose } = timerSession();
		await new WaitTool(session).execute("timer", { delayMs: 100 });
		expect(vi.getTimerCount()).toBe(1);
		dispose();
		expect(vi.getTimerCount()).toBe(0);
		vi.advanceTimersByTime(1000);
		expect(delivered).toEqual([]);
		await expect(new WaitTool(session).execute("late", { delayMs: 0 })).rejects.toThrow("disposed");
	});

	test("switching sessions drops the old wake and frees the timer slot", async () => {
		vi.useFakeTimers();
		const now = Date.now();
		const { session, delivered, change } = timerSession();
		await new WaitTool(session).execute("old", { delayMs: 100 });
		change();
		await new WaitTool(session).execute("new", { delayMs: 200 });
		vi.advanceTimersByTime(100);
		expect(delivered).toEqual([]);
		vi.advanceTimersByTime(100);
		expect(delivered).toEqual([now + 200]);
	});

	test("past times wake once on the next tick and timers do not keep the process alive", async () => {
		const { session, delivered } = timerSession();
		const fired = Promise.withResolvers<void>();
		session.queueWaitTimerWake = async (wakeAt, admitTurn) => {
			if (!admitTurn()) return;
			delivered.push(wakeAt);
			fired.resolve();
		};
		const timers = vi.spyOn(ManagedTimers.prototype, "setTimeout");
		await new WaitTool(session).execute("timer", { until: "2000-01-01T00:00:00Z" });
		expect((timers.mock.results[0]!.value as NodeJS.Timeout).hasRef()).toBe(false);
		expect(delivered).toEqual([]);
		await fired.promise;
		expect(delivered).toHaveLength(1);
	});

	test("invalid, ambiguous, unsupported and aborted requests cannot claim a scheduled wake", async () => {
		const { session, delivered } = timerSession();
		const tool = new WaitTool(session);
		for (const params of [
			{ until: "bad" },
			{ until: "2026-11-03T12:00:00" },
			{ until: "not-a-dateT00:00Z" },
			{ delayMs: Number.POSITIVE_INFINITY },
			{ delayMs: Number.NaN },
			{ delayMs: -1 },
			{ until: "2026-11-03T12:00:00Z", delayMs: 1 },
		])
			await expect(tool.execute("invalid", params)).rejects.toThrow();
		await expect(tool.execute("aborted", { delayMs: 0 }, AbortSignal.abort())).rejects.toThrow("aborted");
		const held = await new WaitTool({ ...session, queueWaitTimerWake: undefined }).execute("unsupported", {
			delayMs: 1,
		});
		expect(held.content).toEqual([{ type: "text", text: expect.stringContaining("held in-session") }]);
		expect(delivered).toEqual([]);
	});

	test.each(["delayMs", "until"] as const)(
		"a single-shot %s wait holds to the retry cap, not a scheduled wake",
		async field => {
			vi.useFakeTimers();
			const { session, delivered } = timerSession();
			session.canWakeAfterTurn = () => false;
			session.settings = Settings.isolated({ "retry.maxDelayMs": 100 });
			let completed = false;
			const run = new WaitTool(session)
				.execute(
					"hold",
					field === "delayMs" ? { delayMs: 100 } : { until: new Date(Date.now() + 100).toISOString() },
				)
				.then(result => {
					completed = true;
					return result;
				});
			await Promise.resolve();
			expect(completed).toBe(false);
			vi.advanceTimersByTime(99);
			await Promise.resolve();
			expect(completed).toBe(false);
			vi.advanceTimersByTime(1);
			expect((await run).content).toEqual([{ type: "text", text: expect.stringContaining("held in-session") }]);
			expect(delivered).toEqual([]);
			expect(vi.getTimerCount()).toBe(0);
		},
	);

	test.each(["delayMs", "until"] as const)(
		"a host that cannot wake holds a long %s in slices instead of refusing it",
		async field => {
			vi.useFakeTimers();
			const start = Date.now();
			const { session, delivered } = timerSession();
			session.canWakeAfterTurn = undefined;
			// The live case: retry.maxDelayMs 90 s, a subagent waiting 10 minutes on a build.
			session.settings = Settings.isolated({ "retry.maxDelayMs": 90_000 });
			const tool = new WaitTool(session);
			const target = new Date(start + 600_000).toISOString();
			let completed = false;
			const first = tool
				.execute("slice-1", field === "delayMs" ? { delayMs: 600_000 } : { until: target })
				.then(result => {
					completed = true;
					return result;
				});
			await advance(239_999);
			expect(completed).toBe(false);
			await advance(1);
			const held = await first;
			const text = held.content.map(block => (block.type === "text" ? block.text : "")).join("");
			expect(text).toContain("Held 4m of the requested 10m");
			expect(text).toContain(`6m remain until ${target}`);
			expect(held.details?.timer).toEqual({ state: "elapsed", wakeAt: start + 240_000, targetAt: start + 600_000 });
			// The agent follows the result: the same `until` holds the next slice, then the rest.
			const second = tool.execute("slice-2", { until: target });
			await advance(240_000);
			expect((await second).details?.timer).toEqual({
				state: "elapsed",
				wakeAt: start + 480_000,
				targetAt: start + 600_000,
			});
			const last = tool.execute("slice-3", { until: target });
			await advance(120_000);
			const done = await last;
			expect(done.content).toEqual([{ type: "text", text: expect.stringContaining("Delay elapsed") }]);
			expect(done.details?.timer).toEqual({ state: "elapsed", wakeAt: start + 600_000 });
			expect(delivered).toEqual([]);
			expect(vi.getTimerCount()).toBe(0);
		},
	);

	test("a finished background job's interrupt ends a sliced hold early and names the target", async () => {
		vi.useFakeTimers();
		const start = Date.now();
		const { session } = timerSession();
		session.canWakeAfterTurn = () => false;
		const controller = new AbortController();
		const held = new WaitTool(session).execute("hold", { delayMs: 900_000 }, controller.signal);
		await advance(30_000);
		controller.abort(TOOL_INTERRUPT_ABORT_REASON);
		const result = await held;
		expect(result.details?.interrupted).toBe(true);
		expect(result.content).toEqual([
			{ type: "text", text: expect.stringContaining(new Date(start + 900_000).toISOString()) },
		]);
		expect(vi.getTimerCount()).toBe(0);
	});

	test("a delay too long for a date still holds one slice and reports a readable target", async () => {
		vi.useFakeTimers();
		const { session } = timerSession();
		session.canWakeAfterTurn = () => false;
		const held = new WaitTool(session).execute("huge", { delayMs: Number.MAX_VALUE });
		await advance(240_000);
		const result = await held;
		expect(result.content).toEqual([{ type: "text", text: expect.stringContaining("+275760-09-13T00:00:00.000Z") }]);
		expect(vi.getTimerCount()).toBe(0);
	});

	test("retry.maxDelayMs 0 lifts the per-call limit: one call holds the whole delay", async () => {
		vi.useFakeTimers();
		const start = Date.now();
		const { session, delivered } = timerSession();
		session.canWakeAfterTurn = undefined;
		session.settings = Settings.isolated({ "retry.maxDelayMs": 0 });
		const held = new WaitTool(session).execute("uncapped", { delayMs: 600_000 });
		await advance(600_000);
		expect((await held).details?.timer).toEqual({ state: "elapsed", wakeAt: start + 600_000 });
		expect(delivered).toEqual([]);
	});

	test.each(["before", "during"] as const)(
		"a holding delay is interruptible %s admission without a later wake",
		async when => {
			vi.useFakeTimers();
			const { session, delivered } = timerSession();
			session.canWakeAfterTurn = () => false;
			const controller = new AbortController();
			if (when === "before") controller.abort(TOOL_INTERRUPT_ABORT_REASON);
			const held = new WaitTool(session).execute("hold", { delayMs: 100 }, controller.signal);
			if (when === "during") controller.abort(TOOL_INTERRUPT_ABORT_REASON);
			expect((await held).details?.interrupted).toBe(true);
			vi.advanceTimersByTime(100);
			expect(delivered).toEqual([]);
			expect(vi.getTimerCount()).toBe(0);
		},
	);

	test("external cancellation aborts a holding delay and releases its timer", async () => {
		vi.useFakeTimers();
		const { session } = timerSession();
		session.canWakeAfterTurn = () => false;
		const controller = new AbortController();
		const held = new WaitTool(session).execute("hold", { delayMs: 100 }, controller.signal);
		controller.abort();
		await expect(held).rejects.toThrow("aborted");
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe("timed wait card", () => {
	const ansi = /\x1b\[[0-9;]*m|\x1b\]8;[^\x1b\x07]*(?:\x07|\x1b\\)/g;
	const collapsed = { expanded: false, isPartial: false };
	let uiTheme: Theme;
	let warningGlyph: string;

	beforeAll(async () => {
		const loaded = await getThemeByName("dark");
		if (!loaded) throw new Error("theme unavailable");
		uiTheme = loaded;
		setThemeInstance(uiTheme);
		warningGlyph = uiTheme.styledSymbol("status.warning", "warning").replace(ansi, "");
	});

	function card(result: { content: Array<{ type: string; text?: string }>; details?: CoordinationDetails }) {
		return waitToolRenderer.renderResult(result, collapsed, uiTheme).render(160).join("\n").replace(ansi, "");
	}

	function nativeTone(result: { content: Array<{ type: string; text?: string }>; details?: CoordinationDetails }) {
		return waitToolRenderer.describeResult({ ...result, isError: false }, collapsed)?.tone;
	}

	/** The wall clock the person reads in their own timezone. */
	function clock(ms: number): string {
		const at = new Date(ms);
		const pad = (n: number) => String(n).padStart(2, "0");
		return `${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
	}

	test("a scheduled wake shows when the session wakes, not a warning", async () => {
		vi.useFakeTimers();
		const { session } = timerSession();
		const wakeAt = Date.now() + 60_000;
		const result = await new WaitTool(session).execute("timer", { until: new Date(wakeAt).toISOString() });
		const text = card(result);
		expect(text).not.toContain(warningGlyph);
		expect(text).toContain(clock(wakeAt));
		expect(nativeTone(result)).not.toBe("warning");
	});

	test("a delay held inside the turn reads as finished, not a warning", async () => {
		vi.useFakeTimers();
		const { session } = timerSession();
		session.canWakeAfterTurn = () => false;
		const wakeAt = Date.now() + 100;
		const held = new WaitTool(session).execute("hold", { delayMs: 100 });
		vi.advanceTimersByTime(100);
		const result = await held;
		const text = card(result);
		expect(text).not.toContain(warningGlyph);
		expect(text).toContain(clock(wakeAt));
		expect(nativeTone(result)).toBe("success");
	});

	test("a sliced hold shows the time it held to and the time the delay ends", async () => {
		vi.useFakeTimers();
		const { session } = timerSession();
		session.canWakeAfterTurn = () => false;
		const start = Date.now();
		const held = new WaitTool(session).execute("hold", { delayMs: 600_000 });
		await advance(240_000);
		const result = await held;
		const text = card(result);
		expect(text).not.toContain(warningGlyph);
		expect(text).toContain(clock(start + 240_000));
		expect(text).toContain(clock(start + 600_000));
		expect(nativeTone(result)).toBe("success");
	});

	test("a wake saved in an older session reads as scheduled when the session is resumed", () => {
		const wakeAt = Date.parse("2026-11-08T21:28:41.204Z");
		const saved = {
			content: [
				{
					type: "text",
					text: `Wake scheduled for ${new Date(wakeAt).toISOString()}. End the turn if nothing else is actionable. The wake lasts only while this session remains open.`,
				},
			],
			details: { op: "wait", jobs: [] } satisfies CoordinationDetails,
		};
		const text = card(saved);
		expect(text).not.toContain(warningGlyph);
		expect(text).toContain(clock(wakeAt));
		expect(nativeTone(saved)).toBe("info");
	});

	test("a wait with nothing to wait on still warns", async () => {
		const { session } = timerSession();
		const result = await new WaitTool(session).execute("plain", {});
		expect(card(result)).toContain(warningGlyph);
		expect(nativeTone(result)).toBe("warning");
	});
});

async function sdkSession(onSlow?: () => Promise<void>) {
	const root = TempDir.createSync("@wait-timer-");
	cleanups.push(() => root.removeSync());
	const auth = createInMemoryAuthStorage();
	cleanups.push(() => auth.close());
	auth.keys.setRuntime("mock", "test-key");
	const mock = createMockModel({
		responses: onSlow ? [{ content: [{ type: "toolCall", name: "slow", arguments: {} }] }] : [],
		handler: { content: ["Finished."] },
	});
	const { session } = await createAgentSession({
		cwd: root.path(),
		agentDir: root.path(),
		modelRegistry: new ModelRegistry(auth),
		model: mock,
		sessionManager: SessionManager.inMemory(root.path()),
		settings: Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
		}),
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		rules: [],
		preloadedCustomToolPaths: [],
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
		bindProcessState: false,
		extensions: [],
		toolNames: onSlow ? ["wait", "slow"] : ["wait"],
		customTools: onSlow
			? [
					{
						name: "slow",
						label: "Slow",
						description: "Controlled in-flight tool",
						parameters: type({}),
						async execute() {
							await onSlow();
							return { content: [{ type: "text" as const, text: "SLOW_DONE" }] };
						},
					},
				]
			: [],
	});
	cleanups.push(() => session.dispose());
	session.enableWakesAfterTurn();
	session.agent.streamFn = mock.stream;
	const tool = session.getToolByName("wait");
	if (!tool) throw new Error("SDK did not register wait");
	return { session, tool, mock };
}

function timerMessages(session: AgentSession) {
	return session.messages.filter(message => message.role === "custom" && message.customType === "wait-timer");
}

describe("SDK wait timer delivery", () => {
	test.each(["aside", "agent-steer", "busy", "send-aside"] as const)(
		"%s does not cancel the active turn's timer",
		async input => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const { session, tool } = await sdkSession(async () => {
				entered.resolve();
				await release.promise;
			});
			const run = session.prompt("active task");
			try {
				await entered.promise;
				await tool.execute("pending", { delayMs: 10_000 });
				switch (input) {
					case "aside":
						await session.prompt("non-interrupting note", { streamingBehavior: "aside" });
						break;
					case "agent-steer":
						await session.prompt("agent note", { attribution: "agent", streamingBehavior: "steer" });
						break;
					case "busy":
						await expect(session.prompt("rejected prompt")).rejects.toThrow();
						break;
					case "send-aside":
						await session.sendUserMessage("non-interrupting note", { deliverAs: "aside" });
						break;
				}
				expect(session.hasPendingAsyncWork()).toBe(true);
			} finally {
				release.resolve();
				await run;
				await session.abort();
			}
		},
	);

	test.each(["agent", "aside"] as const)("an idle %s message preserves the pending timer", async kind => {
		const { session, tool } = await sdkSession();
		await session.prompt("initial task");
		await tool.execute("pending", { delayMs: 10_000 });
		await session.sendUserMessage(
			"non-superseding note",
			kind === "agent" ? { attribution: "agent" } : { deliverAs: "aside" },
		);
		expect(session.hasPendingAsyncWork()).toBe(true);
	});

	test("a wake remains pending through delivery preflight and its drain awaits the admitted turn", async () => {
		const { session, tool, mock } = await sdkSession();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const original = session.sendCustomMessage.bind(session);
		vi.spyOn(session, "sendCustomMessage").mockImplementation(async (message, options) => {
			entered.resolve();
			await release.promise;
			return original(message, options);
		});
		await tool.execute("timer", { delayMs: 1 });
		let drained = false;
		const drain = session.settleAsyncWork().then(() => {
			drained = true;
		});
		try {
			await entered.promise;
			expect(session.hasPendingAsyncWork()).toBe(true);
			expect(drained).toBe(false);
		} finally {
			release.resolve();
			await drain;
		}
		expect(mock.calls).toHaveLength(1);
		expect(drained).toBe(true);
	});

	test.each(["abort", "user prompt"] as const)("%s retracts a timer still in delivery preflight", async action => {
		const { session, tool, mock } = await sdkSession();
		await session.prompt("initial task");
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const retired = Promise.withResolvers<void>();
		const send = session.sendCustomMessage.bind(session);
		let first = true;
		vi.spyOn(session, "sendCustomMessage").mockImplementation(async (message, options) => {
			if (!first) return send(message, options);
			first = false;
			entered.resolve();
			await release.promise;
			try {
				return await send(message, options);
			} finally {
				retired.resolve();
			}
		});
		await tool.execute("old", { delayMs: 1 });
		const oldDrain = session.settleAsyncWork();
		try {
			await entered.promise;
			expect(session.hasPendingAsyncWork()).toBe(true);
			if (action === "abort") await session.abort();
			else await session.prompt("replacement task");
			expect(session.hasPendingAsyncWork()).toBe(false);
			await oldDrain;
			await tool.execute("new", { delayMs: 1 });
			await session.settleAsyncWork();
			const calls = mock.calls.length;
			release.resolve();
			await retired.promise;
			expect(mock.calls).toHaveLength(calls);
			expect(timerMessages(session)).toHaveLength(1);
		} finally {
			release.resolve();
			await retired.promise;
		}
	});

	// These SDK/TUI lifecycle integrations use real timers: a global fake clock
	// also freezes the host's abort/disposal drains. Await an actual replacement
	// wake after the cancelled deadline, rather than sleeping and guessing.
	test.each(["abort", "Esc", "prompt", "steer", "followUp", "clear", "newSession"] as const)(
		"%s cancels a pending wake, releases its drain and permits a new timer",
		async action => {
			const { session, tool, mock } = await sdkSession();
			await session.prompt("initial task");
			await tool.execute("old-timer", { delayMs: 250 });
			let drained = false;
			const drain = session.settleAsyncWork().then(() => {
				drained = true;
			});
			try {
				switch (action) {
					case "abort":
						await session.abort();
						break;
					case "Esc":
						await session.abort({ reason: USER_INTERRUPT_LABEL });
						break;
					case "prompt":
						await session.prompt("replacement task");
						break;
					case "steer":
						await session.steer("replacement task");
						break;
					case "followUp":
						await session.followUp("replacement task");
						break;
					case "clear":
						await session.resetSessionContext();
						break;
					case "newSession":
						await session.newSession();
						break;
				}
				await session.waitForIdle();
				expect(session.hasPendingAsyncWork()).toBe(false);
				await drain;
				expect(drained).toBe(true);
				await session.prompt("user owns the next turn");
				const calls = mock.calls.length;
				expect(timerMessages(session)).toEqual([]);
				await tool.execute("replacement-timer", { delayMs: 300 });
				await session.settleAsyncWork();
				expect(mock.calls).toHaveLength(calls + 1);
				expect(timerMessages(session)).toHaveLength(1);
			} finally {
				await session.dispose();
				await drain;
			}
		},
	);

	test("Esc while a tool is streaming cancels its pending timer before the next user prompt", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { session, tool, mock } = await sdkSession(async () => {
			entered.resolve();
			await release.promise;
		});
		const run = session.prompt("run a tool");
		await entered.promise;
		await tool.execute("old-timer", { delayMs: 250 });
		const aborted = session.abort({ reason: USER_INTERRUPT_LABEL });
		release.resolve();
		await aborted;
		await run;
		expect(session.hasPendingAsyncWork()).toBe(false);
		await session.prompt("new task after Esc");
		const calls = mock.calls.length;
		await tool.execute("replacement-timer", { delayMs: 300 });
		await session.settleAsyncWork();
		expect(mock.calls).toHaveLength(calls + 1);
		expect(timerMessages(session)).toHaveLength(1);
	});

	test("TUI stopAwaitingAsyncWork cancels the timer rather than reviving it on a new user turn", async () => {
		initTheme();
		const { session, tool, mock } = await sdkSession(async () => {
			await tool.execute("old-timer", { delayMs: 250 });
		});
		let end: Extract<AgentSessionEvent, { type: "agent_end" }> | undefined;
		session.subscribe(event => {
			if (event.type === "agent_end") end = event;
		});
		await session.prompt("schedule and pause");
		if (!end?.awaitingAsyncWork) throw new Error("Expected a timer-only scheduling pause");
		const controller = new EventController(
			createInteractiveModeContext({ session, sessionManager: session.sessionManager }),
		);
		await controller.handleEvent(end);
		expect(controller.isAwaitingAsyncWork()).toBe(true);
		await controller.stopAwaitingAsyncWork();
		expect(controller.isAwaitingAsyncWork()).toBe(false);
		expect(session.hasPendingAsyncWork()).toBe(false);
		await session.prompt("new user task");
		const calls = mock.calls.length;
		await tool.execute("replacement-timer", { delayMs: 300 });
		await session.settleAsyncWork();
		expect(mock.calls).toHaveLength(calls + 1);
		expect(timerMessages(session)).toHaveLength(1);
	});

	test("an idle wake re-enters the real session with an agent-attributed message", async () => {
		const { session, tool, mock } = await sdkSession();
		const finished = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "agent_end") finished.resolve();
		});
		await tool.execute("timer", { delayMs: 1 });
		await finished.promise;
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(1);
		expect(timerMessages(session)).toEqual([expect.objectContaining({ attribution: "agent", display: true })]);
		expect(JSON.stringify(mock.calls[0]?.context.messages)).toContain("Wait timer elapsed");
	});

	test("a wake during a live tool neither interrupts it nor starts a second concurrent turn", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { session, tool, mock } = await sdkSession(async () => {
			started.resolve();
			await release.promise;
		});
		let turns = 0;
		session.subscribe(event => {
			if (event.type === "agent_start") turns++;
		});
		const delivered = Promise.withResolvers<void>();
		const original = session.sendCustomMessage.bind(session);
		vi.spyOn(session, "sendCustomMessage").mockImplementation(async (message, options) => {
			const result = await original(message, options);
			if (
				typeof message === "object" &&
				message !== null &&
				"customType" in message &&
				message.customType === "wait-timer"
			)
				delivered.resolve();
			return result;
		});
		const running = session.prompt("go");
		try {
			await started.promise;
			await tool.execute("timer", { delayMs: 1 });
			await delivered.promise;
			expect(turns).toBe(1);
			expect(mock.calls).toHaveLength(1);
			expect(session.isStreaming).toBe(true);
		} finally {
			release.resolve();
			await running;
		}
		await session.waitForIdle();
		expect(turns).toBe(1);
		expect(timerMessages(session)).toHaveLength(1);
		expect(JSON.stringify(mock.calls[1]?.context.messages)).toContain("SLOW_DONE");
		expect(JSON.stringify(mock.calls[1]?.context.messages)).toContain("Wait timer elapsed");
	});

	test("SDK teardown actually disposes the registered timer", async () => {
		const { session, tool, mock } = await sdkSession();
		vi.useFakeTimers();
		const deliver = vi.spyOn(session, "sendCustomMessage");
		await tool.execute("timer", { delayMs: 1000 });
		await session.dispose();
		vi.advanceTimersByTime(2000);
		expect(deliver).not.toHaveBeenCalled();
		expect(mock.calls).toHaveLength(0);
		expect(timerMessages(session)).toEqual([]);
	});
});
