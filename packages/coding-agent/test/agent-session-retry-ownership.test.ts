import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import * as compaction from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import retryContinueTemplate from "../src/prompts/system/retry-continue.md" with { type: "text" };
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

const socketDrop: MockResponse = {
	content: [{ type: "thinking", thinking: "partial plan" }],
	stopReason: "error",
	errorMessage:
		"The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()",
};
const overload: MockResponse = { throw: "503 service unavailable: overloaded_error" };
const overflow: MockResponse = {
	content: ["prompt is too long"],
	stopReason: "error",
	errorMessage: "prompt is too long: 250000 tokens > 200000 maximum",
	usage: { input: 250000 },
};
type RetryEnd = Extract<AgentSessionEvent, { type: "auto_retry_end" }>;
const recordSchema = type({ value: type("string") });

let fixture: TempDir;
let auth: AuthStorage;
let registry: ModelRegistry;
const cleanups: Array<() => Promise<void> | void> = [];
beforeAll(async () => {
	fixture = TempDir.createSync("@retry-ownership-");
	auth = await AuthStorage.create(path.join(fixture.path(), "auth.db"));
	registry = new ModelRegistry(auth, path.join(fixture.path(), "models.yml"));
	auth.keys.setRuntime("anthropic", "test-key");
	auth.keys.setRuntime("openai", "test-key");
	auth.keys.setRuntime("mock", "test-key");
});
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	registry.clearSuppressedSelectors();
	vi.restoreAllMocks();
});
afterAll(() => {
	auth.close();
	fixture.removeSync();
});

function isRetryControl(message: AgentMessage): boolean {
	if (message.role !== "developer") return false;
	return typeof message.content === "string"
		? message.content === retryContinueTemplate
		: message.content.some(block => block.type === "text" && block.text === retryContinueTemplate);
}

function harness(
	responses: MockResponse[],
	options: {
		compaction?: boolean;
		onControl?: (session: AgentSession) => void;
	} = {},
) {
	const dir = TempDir.createSync("@retry-owner-session-");
	const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
	const fallback = getBundledModel("openai", "gpt-5.5");
	if (!bundled || !fallback) throw new Error("Expected bundled retry fixture models");
	const mock = createMockModel({ responses, contextWindow: 200_000 });
	// Overflow recovery deliberately ignores failures stamped for another
	// model. Match the original no-op probe's model, not just its streamFn.
	const primary = options.compaction ? mock : { ...bundled, contextWindow: 200_000 };
	let toolRuns = 0;
	const record: AgentTool<typeof recordSchema, { value: string }> = {
		name: "record",
		label: "Record",
		description: "Record one value",
		parameters: recordSchema,
		async execute(_id, args) {
			toolRuns++;
			return { content: [{ type: "text", text: args.value }], details: { value: args.value } };
		},
	};
	const wires: AgentMessage[][] = [];
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model: primary, systemPrompt: ["Test"], tools: [record as AgentTool], messages: [] },
		convertToLlm,
		streamFn: (model, context, streamOptions) => {
			wires.push(structuredClone(context.messages));
			return mock.stream(model, context, streamOptions);
		},
	});
	const manager = SessionManager.create(dir.path(), path.join(dir.path(), "sessions"));
	const settings = Settings.isolated({
		"compaction.enabled": options.compaction === true,
		"compaction.autoContinue": true,
		"retry.enabled": true,
		"retry.baseDelayMs": 5,
		"retry.maxDelayMs": 100,
		"retry.maxRetries": options.compaction ? 2 : 0,
		"retry.modelFallback": !options.compaction,
		"retry.fallbackChains": { default: options.compaction ? [] : [`${fallback.provider}/${fallback.id}`] },
		"features.unexpectedStopDetection": "none",
		"todo.enabled": false,
		"todo.reminders": false,
		"power.sleepPrevention": "off",
		"contextPromotion.enabled": false,
	});
	settings.setModelRole("default", `${primary.provider}/${primary.id}`);
	const session = new AgentSession({ agent, sessionManager: manager, settings, modelRegistry: registry });
	cleanups.push(
		() => dir.removeSync(),
		() => manager.close(),
		() => session.dispose(),
	);
	mockSchedulerWaitWithClock();
	const ends: RetryEnd[] = [];
	session.subscribe(event => {
		if (event.type === "auto_retry_end") ends.push(event);
	});
	const foreign: AgentMessage = {
		role: "developer",
		content: [{ type: "text", text: retryContinueTemplate }],
		attribution: "agent",
		timestamp: 1,
	};
	manager.appendMessage(foreign);
	agent.appendMessage(foreign);
	const owned: AgentMessage[] = [];
	const append = agent.appendMessage.bind(agent);
	vi.spyOn(agent, "appendMessage").mockImplementation(message => {
		append(message);
		if (isRetryControl(message)) {
			owned.push(message);
			options.onControl?.(session);
		}
	});
	return { session, agent, manager, mock, ends, foreign, owned, wires, toolRuns: () => toolRuns };
}

function failureMessages(manager: SessionManager): AssistantMessage[] {
	return manager
		.getEntries()
		.flatMap(entry =>
			entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "error"
				? [entry.message]
				: [],
		);
}

describe("retry saga ownership", () => {
	it("removes only its own continuation after recovery and preserves completed tools and other controls", async () => {
		const h = harness([
			{
				content: [{ type: "toolCall", id: "record-1", name: "record", arguments: { value: "once" } }],
				stopReason: "toolUse",
			},
			socketDrop,
			{ content: ["recovered"], stopReason: "stop" },
			{ content: ["next answer"], stopReason: "stop" },
		]);
		await h.session.prompt("record once");
		await h.session.waitForIdle();
		expect(h.owned).toHaveLength(1);
		expect(h.agent.state.messages).not.toContain(h.owned[0]);
		expect(h.agent.state.messages).toContain(h.foreign);
		expect(h.toolRuns()).toBe(1);
		await h.session.prompt("unrelated next request");
		await h.session.waitForIdle();
		expect(h.wires.at(-1)?.filter(isRetryControl)).toHaveLength(1);
		expect(h.toolRuns()).toBe(1);
		await h.manager.flush();
		const reopened = await SessionManager.open(h.manager.getSessionFile()!, undefined, undefined, {
			suppressBreadcrumb: true,
		});
		cleanups.push(() => reopened.close());
		expect(reopened.buildSessionContext().messages.filter(isRetryControl)).toHaveLength(1);
	});

	it("removes the owned continuation when its append observer aborts before retry dispatch", async () => {
		let aborted: Promise<void> | undefined;
		const h = harness([socketDrop, { content: ["new request answer"], stopReason: "stop" }], {
			onControl: session => {
				aborted = session.abort();
			},
		});
		await h.session.prompt("interrupted request");
		await aborted;
		await h.session.waitForIdle();
		expect(h.mock.calls).toHaveLength(1);
		expect(h.owned).toHaveLength(1);
		expect(h.agent.state.messages).not.toContain(h.owned[0]);
		expect(h.agent.state.messages).toContain(h.foreign);
		await h.session.prompt("different request");
		await h.session.waitForIdle();
		expect(h.wires.at(-1)?.filter(isRetryControl)).toHaveLength(1);
		expect(failureMessages(h.manager)[0]?.retryRecovery).toBeUndefined();
	});

	it("removes the owned continuation during disposal without another provider request", async () => {
		let disposed: Promise<void> | undefined;
		const h = harness([socketDrop], {
			onControl: session => {
				disposed = session.dispose();
			},
		});
		const sessionFile = h.manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a durable disposal fixture");
		await h.session.prompt("interrupted request");
		await disposed;
		expect(h.mock.calls).toHaveLength(1);
		expect(h.owned).toHaveLength(1);
		expect(h.agent.state.messages).not.toContain(h.owned[0]);
		const reopened = await SessionManager.open(sessionFile, undefined, undefined, { suppressBreadcrumb: true });
		cleanups.push(() => reopened.close());
		const restored = reopened.buildSessionContext().messages;
		expect(restored).toContainEqual(h.foreign);
		expect(restored.filter(isRetryControl)).toHaveLength(1);
	});

	for (const withdraw of [false, true]) {
		it(`closes the owning saga when queued no-op input ${withdraw ? "is withdrawn" : "starts"}, without resetting a newer saga`, async () => {
			vi.spyOn(compaction, "prepareCompaction").mockReturnValue(undefined);
			const h = harness([overload, overflow, { content: ["new input answer"], stopReason: "stop" }], {
				compaction: true,
			});
			let oldInterruption: (() => Promise<void>) | undefined;
			const capture = TurnRecovery.prototype.captureRetryInterruption;
			vi.spyOn(TurnRecovery.prototype, "captureRetryInterruption").mockImplementation(
				function (this: TurnRecovery, reason) {
					const callback = capture.call(this, reason);
					oldInterruption ??= callback;
					return callback;
				},
			);
			let queued = false;
			h.session.subscribe(event => {
				if (
					!queued &&
					event.type === "message_end" &&
					event.message.role === "assistant" &&
					event.message.errorMessage?.includes("prompt is too long")
				) {
					queued = true;
					void h.session.prompt("new queued input", { streamingBehavior: "followUp" });
				}
			});
			let withdrawn = false;
			const debug = logger.debug.bind(logger);
			vi.spyOn(logger, "debug").mockImplementation((message, context) => {
				// Deterministic injection at the verifier's check-to-dispatch race,
				// not an assertion about diagnostic wording or private entry shape.
				if (withdraw && message === "agent.continue scheduled" && context?.source === "compaction-queued-message") {
					withdrawn = true;
					h.agent.clearAllQueues();
				}
				return debug(message, context);
			});
			await h.session.prompt("original request");
			await h.session.waitForIdle();
			expect(queued).toBe(true);
			expect(withdrawn).toBe(withdraw);
			expect(h.session.retryAttempt).toBe(0);
			expect(h.session.isRetrying).toBe(false);
			expect(h.ends).toHaveLength(1);
			expect(h.ends[0]).toMatchObject({ success: false, attempt: 1 });
			const oldFailure = failureMessages(h.manager)[0];
			expect(oldFailure?.retryRecovery).toBeUndefined();
			if (withdraw) {
				expect(h.mock.calls).toHaveLength(2);
				await h.session.prompt("different request");
				await h.session.waitForIdle();
			}
			expect(oldFailure?.retryRecovery).toBeUndefined();
			if (!oldInterruption) throw new Error("Expected an owning queued-input callback");
			let checkedSuccessor = false;
			h.session.subscribe(async event => {
				if (event.type === "auto_retry_start") {
					await oldInterruption!();
					expect(h.session.retryAttempt).toBe(1);
					checkedSuccessor = true;
				}
			});
			h.mock.push(overload);
			h.mock.push({ content: ["successor recovered"], stopReason: "stop" });
			await h.session.prompt("a new retry saga");
			await h.session.waitForIdle();
			expect(checkedSuccessor).toBe(true);
			expect(h.ends.at(-1)).toMatchObject({ success: true, attempt: 1 });
			expect(oldFailure?.retryRecovery).toBeUndefined();
			expect(failureMessages(h.manager).at(-1)?.retryRecovery?.status).toBe("recovered");
		});
	}
});
