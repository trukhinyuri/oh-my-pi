/**
 * Regression: a parent's IRC message that reaches a subagent while it is generating its
 * `yield` used to refuse that yield ("Queued input takes priority…"), so the subagent had to
 * hand its result back twice (55 recorded refusals: 43 "finish now" nudges, 12 new
 * instructions). The yield is now accepted. A request to finish is satisfied by the result and
 * is not delivered; any other request is delivered afterwards in one monitored wake turn.
 */
import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { isParentFinishNudge } from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const CHILD = "QueuedYieldChild";
const PARENT = "QueuedYieldParent";
const NUDGE = "Stop now: no more tool calls. Call yield immediately with your strict JSON from what you have.";
const INSTRUCTION = "Update: claim 3 was withdrawn upstream. Re-check claim 3 against the new card.";
const QUEUED_REFUSAL = "Queued input takes priority";

const authStorage = createInMemoryAuthStorage();
authStorage.keys.setRuntime("mock", "test-key");
const modelRegistry = new ModelRegistry(authStorage);
afterAll(() => authStorage.close());

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Builds a subagent session whose `yield` receives the given parent messages mid-execution,
 *  the way they arrive while the model is still generating that call. */
function createChild(
	responses: MockResponse[],
	parentBodies: () => string[],
): { session: AgentSession; mock: MockModel } {
	const tempDir = TempDir.createSync("@pi-yield-queued-parent-");
	const mock = createMockModel({ responses });
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"retry.enabled": false,
		"todo.enabled": false,
		"todo.reminders": false,
	});
	settings.setModelRole("default", `${mock.provider}/${mock.id}`);
	const yieldSchema = type({ data: type("unknown") });
	let delivered = 0;
	const yieldTool: AgentTool<typeof yieldSchema> = {
		name: "yield",
		label: "Submit Result",
		description: "Finish the task with structured JSON output.",
		parameters: yieldSchema,
		async execute() {
			for (const body of parentBodies()) {
				await session.deliverIrcMessage({
					id: `parent-${++delivered}`,
					from: PARENT,
					to: CHILD,
					body,
					ts: Date.now(),
				});
			}
			return { content: [{ type: "text", text: "Result submitted." }], details: {} };
		},
	};
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model: mock, systemPrompt: ["Test"], tools: [yieldTool as AgentTool], messages: [] },
		convertToLlm,
		streamFn: mock.stream,
	});
	const session: AgentSession = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(tempDir.path()),
		settings,
		modelRegistry,
		agentKind: "sub",
		toolRegistry: new Map([["yield", yieldTool as AgentTool]]),
	});
	const registry = AgentRegistry.global();
	registry.register({ id: CHILD, displayName: "task", kind: "sub", parentId: PARENT, session: null });
	cleanups.push(async () => {
		registry.unregister(CHILD);
		await session!.dispose();
		tempDir.removeSync();
	});
	return { session, mock };
}

function yieldCall(id: string): MockResponse {
	return {
		content: [{ type: "toolCall", id, name: "yield", arguments: { data: { verdict: id } } }],
		stopReason: "toolUse",
	};
}

function toolResult(session: AgentSession, id: string): AgentMessage | undefined {
	return session.agent.state.messages.find(message => message.role === "toolResult" && message.toolCallId === id);
}

function contextText(mock: MockModel, call: number): string {
	return JSON.stringify(mock.calls[call]?.context.messages ?? []);
}

describe("yield with queued parent IRC", () => {
	it("accepts the yield and drops a queued request to finish as satisfied", async () => {
		const { session, mock } = createChild([yieldCall("y1"), { content: ["unexpected"], stopReason: "stop" }], () => [
			NUDGE,
		]);
		await session.prompt("verify the claims");
		const wakes: AgentMessage[][] = [];
		session.setIrcWakeTurnObserver(records => {
			wakes.push(records);
			return undefined;
		});
		await session.waitForIdle();
		await Bun.sleep(20);

		expect(toolResult(session, "y1")).toMatchObject({ isError: false });
		expect(JSON.stringify(toolResult(session, "y1"))).not.toContain(QUEUED_REFUSAL);
		expect(mock.calls).toHaveLength(1);
		expect(session.agent.hasQueuedMessages()).toBe(false);
		expect(session.ircWakesPending).toBe(false);
		expect(wakes).toHaveLength(0);
		expect(JSON.stringify(session.agent.state.messages)).not.toContain("Call yield immediately");
	});

	it("accepts the yield and delivers a queued instruction afterwards in one wake turn, without the nudge", async () => {
		const { session, mock } = createChild(
			[yieldCall("y1"), { content: ["Re-checked claim 3: still holds."], stopReason: "stop" }],
			() => [NUDGE, INSTRUCTION],
		);
		// The executor holds wakes while it drives the run and releases once the result is published.
		const release = session.holdIrcWakes();
		await session.prompt("verify the claims");
		await session.waitForIdle();
		// As the executor does: the wake monitor attaches after the run, before the hold is released.
		const wakes: AgentMessage[][] = [];
		const wakeFinished = Promise.withResolvers<void>();
		session.setIrcWakeTurnObserver(records => {
			wakes.push(records);
			return () => wakeFinished.resolve();
		});

		// First try: the result is accepted, and the instruction waits for the run to let go.
		expect(toolResult(session, "y1")).toMatchObject({ isError: false });
		expect(mock.calls).toHaveLength(1);
		expect(session.agent.hasQueuedMessages()).toBe(false);
		expect(session.hasQueuedIrcFrom(PARENT)).toBe(true);
		expect(wakes).toHaveLength(0);

		release();
		await wakeFinished.promise;
		await session.waitForIdle();

		expect(wakes).toHaveLength(1);
		expect(wakes[0]).toHaveLength(1);
		expect(wakes[0]?.[0]).toMatchObject({
			role: "custom",
			customType: "irc:incoming",
			details: { from: PARENT, fromParent: true, afterResult: true, message: INSTRUCTION },
		});
		expect(mock.calls).toHaveLength(2);
		const wakeContext = contextText(mock, 1);
		expect(wakeContext).toContain("Re-check claim 3 against the new card");
		expect(wakeContext).toContain("your parent already has");
		expect(wakeContext).not.toContain("Call yield immediately");
		expect(session.ircWakesPending).toBe(false);
	});

	it("keeps the refusal when the session has no wake turn left to deliver an instruction in", async () => {
		let first = true;
		const { session, mock } = createChild([yieldCall("y1"), yieldCall("y2")], () => {
			if (!first) return [];
			first = false;
			return [INSTRUCTION];
		});

		await session.prompt("verify the claims");
		await session.waitForIdle();

		expect(toolResult(session, "y1")).toMatchObject({ isError: true });
		expect(JSON.stringify(toolResult(session, "y1"))).toContain(QUEUED_REFUSAL);
		expect(contextText(mock, 1)).toContain("Re-check claim 3 against the new card");
		expect(toolResult(session, "y2")).toMatchObject({ isError: false });
	});
});

describe("isParentFinishNudge", () => {
	it("recognizes requests to finish and guard guidance", () => {
		for (const body of [
			NUDGE,
			"You have gathered enough evidence — please stop further searches immediately and return your final structured markdown report with citations and [E1..E5] tags now.",
			"Call the `yield` tool (`yield({ data: { runningOmpSurfaces, candidateRootCauses, summary } })`) right now to return your structured report!",
			"To fix `Unresolved partial output` on `yield`: read the continuation slice/artifact named in that partial `efetch.fcgi` read (or state explicitly in assistant text before `yield` why the visible XML slice sufficed), then call `yield` with your `claims` JSON immediately.",
			"From the main session: the 8-minute budget is over. Please stop new checks and return the structured verdict now; mark anything unfinished NOT_CHECKED with the reason.",
			"Отличная математическая проверка! Сразу верни итоговый JSON `grades` по `outputSchema` прямо в этом ходе без дополнительных вызовов инструментов.",
		]) {
			expect(isParentFinishNudge(body)).toBe(true);
		}
	});

	it("keeps anything that asks for more than the result as an instruction", () => {
		for (const body of [
			INSTRUCTION,
			"Yield now, but first fix the failing test in foo.ts.",
			"Main: please finish within ~5 minutes and yield your report with what you have; mark anything unchecked INCONCLUSIVE. Note for claim 6: judge the shipped wording and say whether the correction is accurate.",
			"`raw/pixel-open-sockets.txt` is also now on disk with exact `ss -tln`. Emit your final JSON verdicts for M1, M2, M3 now.",
			"Main: your yield is blocked by the partial-output guard on artifact://3734. Read the rest of artifact://3734 in pages. Then write local://frontier-audit/last-session.md and yield.",
			"Time budget is over. Stop researching now: within 2 minutes write local://defaults-code.md with what you have and return the schema.",
			"STOP the target-propagation amendment until ownership is resolved (keep original completed proposal otherwise).",
			"",
		]) {
			expect(isParentFinishNudge(body)).toBe(false);
		}
	});
});
