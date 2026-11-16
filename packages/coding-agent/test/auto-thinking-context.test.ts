import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import * as ai from "@oh-my-pi/pi-ai";
import { Effort, type Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	buildAutoThinkingContext,
	PREVIOUS_ASSISTANT_TAIL_CHARS,
	TOOL_ACTIVITY_WINDOW_MESSAGES,
} from "@oh-my-pi/pi-coding-agent/auto-thinking/context";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ModelControls, type ModelControlsHost } from "@oh-my-pi/pi-coding-agent/session/model-controls";
import { AUTO_THINKING } from "@oh-my-pi/pi-tui/thinking";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const NOW = 1_700_000_000_000;

function user(text: string, extra: Record<string, unknown> = {}): AgentMessage {
	return { role: "user", content: text, attribution: "user", timestamp: NOW, ...extra } as AgentMessage;
}

function assistant(text: string): AgentMessage {
	return {
		role: "assistant",
		content: text ? [{ type: "text", text }] : [{ type: "toolCall", id: "t1", name: "read", arguments: {} }],
		stopReason: "stop",
		timestamp: NOW,
	} as unknown as AgentMessage;
}

function toolResult(): AgentMessage {
	return {
		role: "toolResult",
		toolCallId: "t1",
		toolName: "read",
		content: [{ type: "text", text: "ok" }],
		isError: false,
		timestamp: NOW,
	} as unknown as AgentMessage;
}

describe("buildAutoThinkingContext", () => {
	it("returns no context fields for an empty transcript", () => {
		expect(buildAutoThinkingContext([], undefined)).toEqual({
			previousUser: undefined,
			previousAssistantTail: undefined,
			previousLevel: undefined,
			toolActivity: false,
		});
	});

	it("takes the latest human request, the latest assistant text, the previous level, and tool activity", () => {
		const history = [
			user("first request"),
			assistant("first reply"),
			user("fix the pagination test"),
			assistant(""),
			toolResult(),
			assistant("Fixed the cursor logic. Want the other endpoints too?"),
		];

		expect(buildAutoThinkingContext(history, Effort.High)).toEqual({
			previousUser: "fix the pagination test",
			previousAssistantTail: "Fixed the cursor logic. Want the other endpoints too?",
			previousLevel: Effort.High,
			toolActivity: true,
		});
	});

	it("skips synthetic and agent-attributed user messages", () => {
		const history = [
			user("real request"),
			assistant("working on it"),
			user("[system reminder]", { synthetic: true }),
			user("agent injected note", { attribution: "agent" }),
		];
		expect(buildAutoThinkingContext(history, undefined).previousUser).toBe("real request");
	});

	it("counts a tool result only inside the recent message window", () => {
		const filler = Array.from({ length: TOOL_ACTIVITY_WINDOW_MESSAGES }, () => assistant("narration"));
		const inside = [user("go"), toolResult(), ...filler.slice(1)];
		const outside = [user("go"), toolResult(), ...filler];
		expect(buildAutoThinkingContext(inside, undefined).toolActivity).toBe(true);
		expect(buildAutoThinkingContext(outside, undefined).toolActivity).toBe(false);
	});

	it("keeps the end of a long reply and never starts inside a code fence", () => {
		const reply = `Intro.\n\n\`\`\`ts\n${"const a = 1;\n".repeat(200)}\`\`\`\n\n${"x".repeat(900)} FINAL QUESTION?`;
		const { previousAssistantTail } = buildAutoThinkingContext([user("go"), assistant(reply)], undefined);
		expect(previousAssistantTail?.length).toBeLessThanOrEqual(PREVIOUS_ASSISTANT_TAIL_CHARS);
		expect(previousAssistantTail?.endsWith("FINAL QUESTION?")).toBe(true);
		expect(previousAssistantTail).not.toContain("const a");
	});
});

describe("ModelControls.applyAutoThinkingLevel context", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	const LADDER = [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh];

	function fixture(options: { answer?: string; minEffort?: string; messages?: AgentMessage[]; keyed?: boolean }) {
		const judgeModel = getBundledModel("anthropic", "claude-sonnet-4-6");
		if (!judgeModel) throw new Error("Expected bundled Claude Sonnet 4.6 model");
		const model: Model = buildModel({
			id: "mock-xhigh",
			name: "mock-xhigh",
			api: "openai-completions",
			provider: "mock",
			baseUrl: "https://example.com",
			reasoning: true,
			thinking: { mode: "effort", efforts: LADDER },
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 4096,
		});
		const settings = Settings.isolated({
			modelRoles: { judge: `${judgeModel.provider}/${judgeModel.id}` },
			...(options.minEffort === undefined ? {} : { "providers.autoThinkingMinEffort": options.minEffort }),
		});
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime(judgeModel.provider, "test-key");
		const registry = new ModelRegistry(authStorage, "/nonexistent/auto-thinking-models.yml");
		vi.spyOn(registry, "getAvailable").mockReturnValue([judgeModel]);
		const completeSimpleMock = vi.spyOn(ai, "completeSimple").mockImplementation(async () => {
			if (options.answer === undefined) throw new Error("judge unavailable");
			return {
				api: judgeModel.api,
				provider: judgeModel.provider,
				model: judgeModel.id,
				usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } },
				stopReason: "stop",
				content: [{ type: "text", text: options.answer }],
			} as never;
		});
		const messages = options.messages ?? [];
		const levels: string[] = [];
		const host = {
			agent: {
				state: { messages },
				setThinkingLevel: (level: string | undefined) => levels.push(String(level)),
				setDisableReasoning: () => {},
				metadataForProvider: () => undefined,
				telemetry: undefined,
			},
			settings,
			modelRegistry: registry,
			sessionManager: {
				getSessionId: () => "session",
				getLeafId: () => null,
				appendModelUsage: () => undefined,
				appendThinkingLevelChange: () => {},
			},
			model: () => model,
			sessionId: () => "session",
			promptGeneration: () => 0,
			magicKeywordEnabled: () => false,
			clearInheritedProviderPromptCacheKey: () => {},
			clearActiveRetryFallback: () => {},
			emit: () => {},
			emitNotice: () => {},
		} as unknown as ModelControlsHost;
		const controls = new ModelControls(host, { thinkingLevel: AUTO_THINKING });
		return { controls, completeSimpleMock, messages };
	}

	const sentToJudge = (
		mock: { mock: { calls: Array<[unknown, { messages: unknown }, ...unknown[]]> } },
		call: number,
	) => JSON.stringify(mock.mock.calls[call]?.[1].messages);

	it("hands the judge the previous request and reply from the live transcript", async () => {
		const { controls, completeSimpleMock } = fixture({
			answer: "high",
			messages: [user("fix the pagination test"), assistant("Cursor logic fixed. Apply to the other endpoints?")],
		});

		await controls.applyAutoThinkingLevel("yes, apply it to all of them please", 0);

		const state = sentToJudge(completeSimpleMock, 0);
		expect(state).toContain("<previous_request>fix the pagination test</previous_request>");
		expect(state).toContain(
			"<previous_agent_message>Cursor logic fixed. Apply to the other endpoints?</previous_agent_message>",
		);
		expect(state).toContain("<agent_mid_task>no</agent_mid_task>");
		expect(controls.autoResolvedThinkingLevel).toBe(Effort.High);
	});

	it("keeps the resolved level for a short follow-up after tool work, without a second judge call", async () => {
		const { controls, completeSimpleMock, messages } = fixture({
			answer: "xhigh",
			messages: [user("diagnose the deadlock"), toolResult(), assistant("Narrowed to lock ordering.")],
		});

		await controls.applyAutoThinkingLevel("diagnose the intermittent deadlock across both services", 0);
		expect(controls.autoResolvedThinkingLevel).toBe(Effort.XHigh);
		// Tool work in the transcript: "continue" keeps the level without asking the judge.
		messages.push(user("diagnose the intermittent deadlock across both services"), toolResult());
		await controls.applyAutoThinkingLevel("continue", 0);

		expect(completeSimpleMock).toHaveBeenCalledTimes(1);
		expect(controls.autoResolvedThinkingLevel).toBe(Effort.XHigh);
	});

	it("passes no transcript context for a delegated solution-space turn", async () => {
		const { controls, completeSimpleMock } = fixture({
			answer: "high",
			messages: [user("fix the pagination test"), assistant("done")],
		});

		await controls.applyAutoThinkingLevel("subtask", 0, "cause open, no repro");

		const state = sentToJudge(completeSimpleMock, 0);
		expect(state).toContain("<solution_space>cause open, no repro</solution_space>");
		expect(state).not.toContain("previous_request");
	});

	it("lifts the fallback level to the floor when classification fails", async () => {
		const unfloored = fixture({});
		await unfloored.controls.applyAutoThinkingLevel("rename a helper", 0);
		// Provisional level: the model default (High) under the xhigh ceiling.
		expect(unfloored.controls.autoResolvedThinkingLevel).toBe(Effort.High);

		const floored = fixture({ minEffort: "xhigh" });
		await floored.controls.applyAutoThinkingLevel("rename a helper", 0);
		expect(floored.controls.autoResolvedThinkingLevel).toBe(Effort.XHigh);
	});
});
