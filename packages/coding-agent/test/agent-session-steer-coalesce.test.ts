/**
 * Contract (`steering.coalesceUser`, default on): consecutive queued user steers reach the
 * model as one delivery in `one-at-a-time` mode, so an interrupt-and-send (empty Enter while
 * steers are queued) restarts the run once instead of once per steer. Agent-attributed steers
 * keep their own delivery, and turning the setting off restores one model call per steer.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModel, type MockResponseSource } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

const zeroUsage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
} satisfies AssistantMessage["usage"];

/** Which of `texts` each request carries, in request order. */
function carried(contexts: readonly Context[], texts: readonly string[]): string[][] {
	return contexts.map(context => {
		const request = JSON.stringify(context.messages);
		return texts.filter(text => request.includes(text));
	});
}

describe("AgentSession user steer coalescing", () => {
	let tempDir: TempDir;
	let session: AgentSession | undefined;
	const authStorages: AuthStorage[] = [];

	beforeAll(() => {
		tempDir = TempDir.createSync("@pi-steer-coalesce-");
	});

	afterEach(async () => {
		try {
			await session?.dispose();
		} finally {
			session = undefined;
			for (const authStorage of authStorages.splice(0)) authStorage.close();
		}
	});

	afterAll(async () => {
		await tempDir?.remove();
	});

	async function createSession(
		agent: Agent,
		overrides: Record<string, unknown> = {},
		tools: AgentTool[] = [],
	): Promise<AgentSession> {
		const settings = Settings.isolated({ "compaction.enabled": false, "retry.enabled": false, ...overrides });
		const authStorage = await AuthStorage.create(":memory:");
		authStorages.push(authStorage);
		authStorage.keys.setRuntime("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
			toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
		});
		return session;
	}

	/** The first model call stays open (a 60 s mock delay the abort cancels), so steers queue behind it. */
	async function createParkedSession(
		overrides: Record<string, unknown> = {},
	): Promise<{ session: AgentSession; mock: MockModel; streamStarted: Promise<void> }> {
		const started = Promise.withResolvers<void>();
		const responses: MockResponseSource = [
			() => {
				started.resolve();
				return { content: ["working"], delayMs: 60_000 };
			},
			{ content: ["second reply"] },
			{ content: ["third reply"] },
		];
		const mock = createMockModel({ responses });
		const agent = new Agent({
			getApiKey: () => "test-key",
			convertToLlm,
			initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: ["Test"], tools: [] },
			streamFn: mock.stream,
		});
		return { session: await createSession(agent, overrides), mock, streamStarted: started.promise };
	}

	async function interruptAndSend(session: AgentSession, running: Promise<unknown>): Promise<void> {
		// The TUI's empty Enter while steers are queued: abort the turn, the drain delivers the queue.
		expect(session.hasInterruptibleInput).toBe(true);
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		await running.catch(() => {});
		await session.waitForIdle();
	}

	it("delivers queued user steers together after an interrupt-and-send", async () => {
		const { session, mock, streamStarted } = await createParkedSession();
		const running = session.prompt("first task");
		await streamStarted;

		await session.prompt("steer A", { streamingBehavior: "steer" });
		await session.prompt("steer B", { streamingBehavior: "steer" });
		await interruptAndSend(session, running);

		expect(mock.calls).toHaveLength(2);
		expect(
			carried(
				mock.calls.map(call => call.context),
				["steer A", "steer B"],
			),
		).toEqual([[], ["steer A", "steer B"]]);
		expect(session.agent.hasQueuedMessages()).toBe(false);
	});

	it("keeps one model call per steer when steering.coalesceUser is off", async () => {
		const { session, mock, streamStarted } = await createParkedSession({ "steering.coalesceUser": false });
		const running = session.prompt("first task");
		await streamStarted;

		await session.prompt("steer A", { streamingBehavior: "steer" });
		await session.prompt("steer B", { streamingBehavior: "steer" });
		await interruptAndSend(session, running);

		expect(mock.calls).toHaveLength(3);
		expect(
			carried(
				mock.calls.map(call => call.context),
				["steer A", "steer B"],
			),
		).toEqual([[], ["steer A"], ["steer A", "steer B"]]);
	});

	it("keeps an agent-attributed steer as its own delivery", async () => {
		const { session, mock, streamStarted } = await createParkedSession();
		const running = session.prompt("first task");
		await streamStarted;

		await session.prompt("steer A", { streamingBehavior: "steer" });
		await session.sendUserMessage("notice from a bridge", { deliverAs: "steer", attribution: "agent" });
		await session.prompt("steer B", { streamingBehavior: "steer" });
		await interruptAndSend(session, running);

		// steer A, then the agent notice, then steer B: no user steer is merged across it.
		expect(mock.calls).toHaveLength(4);
		expect(
			carried(
				mock.calls.map(call => call.context),
				["steer A", "notice from a bridge", "steer B"],
			),
		).toEqual([[], ["steer A"], ["steer A", "notice from a bridge"], ["steer A", "notice from a bridge", "steer B"]]);
	});

	it("injects user steers queued during a tool batch at one boundary", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const toolStarted = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const slowTool: AgentTool = {
			name: "slow",
			label: "Slow",
			description: "Blocks until released",
			parameters: type({}),
			execute: async () => {
				toolStarted.resolve();
				await release.promise;
				return { content: [{ type: "text", text: "SLOW_DONE" }] };
			},
		};
		const contexts: Context[] = [];
		const agent = new Agent({
			getApiKey: () => "test-key",
			convertToLlm,
			initialState: { model, systemPrompt: ["Test"], tools: [slowTool], messages: [] },
			streamFn: (_model, context) => {
				contexts.push(context);
				const first = contexts.length === 1;
				const message: AssistantMessage = {
					role: "assistant",
					content: first
						? [{ type: "toolCall", id: "tc-0", name: "slow", arguments: {} }]
						: [{ type: "text", text: `reply ${contexts.length}` }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: zeroUsage,
					stopReason: first ? "toolUse" : "stop",
					timestamp: Date.now(),
				};
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({ type: "start", partial: message });
					stream.push({ type: "done", reason: first ? "toolUse" : "stop", message });
				});
				return stream;
			},
		});
		const session = await createSession(agent, { interruptMode: "wait" }, [slowTool]);

		const running = session.prompt("go");
		await toolStarted.promise;
		await session.prompt("steer A", { streamingBehavior: "steer" });
		await session.prompt("steer B", { streamingBehavior: "steer" });
		release.resolve();
		await running;
		await session.waitForIdle();

		expect(contexts).toHaveLength(2);
		expect(carried(contexts, ["SLOW_DONE", "steer A", "steer B"])).toEqual([[], ["SLOW_DONE", "steer A", "steer B"]]);
	});
});
