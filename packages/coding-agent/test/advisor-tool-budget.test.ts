import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { AdvisorConfig } from "@oh-my-pi/pi-tui/overlays/advisor-config";
import { AdvisorToolBudget, renderAdvisorToolBudgetNotice } from "../src/advisor/tool-budget";
import { createInMemoryAuthStorage, fixedAdvisorTools } from "./helpers/agent-session-setup";

const zeroUsage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
} satisfies AssistantMessage["usage"];

type ToolCall = { name: "read" | "advise"; arguments: Record<string, unknown> };

describe("advisor per-review tool budget (maxToolCalls)", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;

	beforeAll(() => {
		tempDir = TempDir.createSync("@pi-advisor-tool-budget-");
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
	});

	afterAll(async () => {
		authStorage.close();
		await tempDir.remove();
	});

	/**
	 * Live advisor built through the real `SessionAdvisors` path. `turns` scripts
	 * the advisor model one review turn at a time (each entry is one assistant
	 * message's tool calls); the queue restarts for every review so a second
	 * review replays the same script. After the script runs out the model stops.
	 */
	function createAdvisor(
		advisorConfig: AdvisorConfig,
		turns: ToolCall[][],
	): { executed: string[]; contexts: Context[]; state: { reviewStarts: number } } {
		const primaryMock = createMockModel({
			provider: "anthropic",
			responses: [{ content: ["primary complete"] }, { content: ["primary complete"] }],
		});
		const advisorMock = createMockModel({ provider: "anthropic" });
		const executed: string[] = [];
		const readTool: AgentTool = {
			name: "read",
			label: "Read",
			description: "Mock read tool",
			parameters: type({ "path?": "string" }),
			execute: async (_id, args) => {
				const path = args && typeof args === "object" && "path" in args ? args.path : undefined;
				executed.push(typeof path === "string" ? path : "");
				return { content: [{ type: "text" as const, text: "file contents" }] };
			},
		};
		const contexts: Context[] = [];
		const state = { reviewStarts: 0 };
		let script: ToolCall[][] = [];
		let id = 0;
		const advisorStreamFn: typeof advisorMock.stream = (_model, context) => {
			contexts.push(context);
			if (context.messages.at(-1)?.role === "user") {
				state.reviewStarts++;
				script = [...turns];
			}
			const calls = script.shift();
			const message: AssistantMessage = calls
				? {
						role: "assistant",
						content: calls.map(call => ({ type: "toolCall", id: `tc-${++id}`, ...call })),
						api: advisorMock.api,
						provider: advisorMock.provider,
						model: advisorMock.id,
						usage: zeroUsage,
						stopReason: "toolUse",
						timestamp: Date.now(),
					}
				: {
						role: "assistant",
						content: [{ type: "text", text: "Done." }],
						api: advisorMock.api,
						provider: advisorMock.provider,
						model: advisorMock.id,
						usage: zeroUsage,
						stopReason: "stop",
						timestamp: Date.now(),
					};
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				stream.push({ type: "start", partial: message });
				stream.push({ type: "done", reason: calls ? "toolUse" : "stop", message });
			});
			return stream;
		};
		const settings = Settings.isolated({
			"advisor.syncBacklog": "1",
			"compaction.enabled": false,
			"todo.enabled": false,
			"model.toolCallLoopGuard.enabled": false,
		});
		session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model: primaryMock, systemPrompt: [], tools: [] },
				streamFn: primaryMock.stream,
			}),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
			advisorTools: fixedAdvisorTools(readTool),
			advisorStreamFn,
			advisorConfigs: [advisorConfig],
		});
		settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
		expect(session.setAdvisorEnabled(true)).toBe(true);
		const advisor = session.getAdvisorAgent();
		if (!advisor) throw new Error("Expected advisor agent to be active");
		advisor.setModel(advisorMock);
		return { executed, contexts, state };
	}

	const read = (path: string): ToolCall => ({ name: "read", arguments: { path } });
	const advise = (note: string): ToolCall => ({ name: "advise", arguments: { note, severity: "nit" } });

	it("refuses the third tool call at maxToolCalls: 2, tells the advisor, and still accepts advise", async () => {
		const { executed, contexts } = createAdvisor({ name: "Bounded", maxToolCalls: 2 }, [
			[read("a.ts")],
			[read("b.ts")],
			[read("c.ts"), advise("c.ts was never read")],
			[read("d.ts")],
		]);
		if (!session) throw new Error("Expected live session");
		await session.prompt("review the current update");
		expect(await session.waitForAdvisorCatchup(2_000)).toBe(true);

		// Calls one and two ran; the third did not.
		expect(executed).toEqual(["a.ts", "b.ts"]);
		// The refusal is an explicit error tool result the model can read.
		const advisor = session.getAdvisorAgent();
		if (!advisor) throw new Error("Expected advisor agent");
		const refusals = advisor.state.messages.filter(
			m =>
				m.role === "toolResult" &&
				m.toolName === "read" &&
				m.isError === true &&
				JSON.stringify(m.content).includes("Tool budget exhausted"),
		);
		expect(refusals).toHaveLength(1);
		// Request 0 follows the Session update, 1 follows a.ts, 2 follows b.ts: the
		// batch that spent the budget, so the notice is in request 2's context and
		// that request is the final turn.
		const notice = renderAdvisorToolBudgetNotice("advise", 2);
		expect(contexts.findIndex(context => JSON.stringify(context.messages).includes(notice))).toBe(2);
		// The final turn (read c.ts refused + advise) ended the review: the fourth
		// scripted turn (read d.ts) was never requested.
		expect(contexts).toHaveLength(3);
		// `advise` still worked after the limit.
		const cards = session.agent.state.messages.filter(
			m => m.role === "custom" && JSON.stringify(m).includes("c.ts was never read"),
		);
		expect(cards).toHaveLength(1);
		// A bounded silent review is not a provider failure.
		expect(advisor.state.error).toBeUndefined();
	});

	it("resets the counter on every new review", async () => {
		const { executed, state } = createAdvisor({ name: "Bounded", maxToolCalls: 2 }, [
			[read("a.ts")],
			[read("b.ts")],
			[read("c.ts")],
		]);
		if (!session) throw new Error("Expected live session");
		await session.prompt("first update");
		expect(await session.waitForAdvisorCatchup(2_000)).toBe(true);
		await session.prompt("second update");
		expect(await session.waitForAdvisorCatchup(2_000)).toBe(true);

		expect(state.reviewStarts).toBe(2);
		// Two executed calls per review: the budget started fresh for the second.
		expect(executed).toEqual(["a.ts", "b.ts", "a.ts", "b.ts"]);
	});

	it("changes nothing without the key", async () => {
		const { executed, contexts } = createAdvisor({ name: "Unbounded" }, [
			[read("a.ts")],
			[read("b.ts")],
			[read("c.ts")],
			[read("d.ts"), advise("all read")],
			[read("e.ts")],
		]);
		if (!session) throw new Error("Expected live session");
		await session.prompt("review the current update");
		expect(await session.waitForAdvisorCatchup(2_000)).toBe(true);

		expect(executed).toEqual(["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"]);
		expect(contexts.some(context => JSON.stringify(context.messages).includes("Tool budget exhausted"))).toBe(false);
		// Five tool turns plus the final text stop.
		expect(contexts).toHaveLength(6);
	});

	it("counts only non-advise calls and refuses once the budget is spent", () => {
		const budget = new AdvisorToolBudget({ maxToolCalls: 2, adviseToolName: "advise" });
		const call = (id: string, name: string) => ({ toolCall: { type: "toolCall" as const, id, name, arguments: {} } });
		expect(budget.beforeToolCall(call("1", "advise"))).toBeUndefined();
		expect(budget.beforeToolCall(call("2", "read"))).toBeUndefined();
		expect(budget.beforeToolCall(call("3", "read"))).toBeUndefined();
		expect(budget.used).toBe(2);
		expect(budget.beforeToolCall(call("4", "read"))?.block).toBe(true);
		expect(budget.beforeToolCall(call("5", "advise"))).toBeUndefined();
		budget.reset();
		expect(budget.used).toBe(0);
		expect(budget.beforeToolCall(call("6", "read"))).toBeUndefined();
		const unbounded = new AdvisorToolBudget({ maxToolCalls: undefined, adviseToolName: "advise" });
		expect(unbounded.enabled).toBe(false);
		for (let i = 0; i < 50; i++) expect(unbounded.beforeToolCall(call(String(i), "read"))).toBeUndefined();
	});
});
