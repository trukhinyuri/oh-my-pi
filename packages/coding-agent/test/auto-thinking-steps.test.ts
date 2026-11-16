import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { type Context, Effort, type Message } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import * as classifier from "@oh-my-pi/pi-coding-agent/auto-thinking/classifier";
import { AutoThinkingStepController, autoThinkingStepKind } from "@oh-my-pi/pi-coding-agent/auto-thinking/steps";
import * as presets from "@oh-my-pi/pi-coding-agent/config/model-preset-execution";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ModelControls, type ModelControlsHost } from "@oh-my-pi/pi-coding-agent/session/model-controls";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { AUTO_THINKING } from "@oh-my-pi/pi-tui/thinking";

const ladder = [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max];
const model = buildModel({
	id: "fixture",
	name: "fixture",
	provider: "fixture",
	api: "openai-completions",
	baseUrl: "https://example.invalid",
	reasoning: true,
	thinking: { mode: "effort", efforts: ladder },
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 8192,
});

/** Yuri's live preset shape: auto, min high, max max. */
function strictPolicy(allowed = [Effort.High, Effort.XHigh, Effort.Max], autoMaxEffort = Effort.Max) {
	vi.spyOn(presets, "modelPresetAllowedEfforts").mockReturnValue(allowed);
	vi.spyOn(presets, "modelPresetThinkingPolicy").mockReturnValue({
		mode: "auto",
		autoMinEffort: Effort.High,
		autoMaxEffort,
	});
	vi.spyOn(presets, "modelPresetEffortMetrics").mockReturnValue(undefined);
	vi.spyOn(presets, "assertModelPresetEffort").mockImplementation(() => {});
}

const user: Message = { role: "user", content: "untangle the cross-service race", timestamp: 0 };
function toolStep(toolName: string, isError = false, n = 0): Context {
	return {
		messages: [
			user,
			{
				role: "toolResult",
				toolCallId: `call-${toolName}-${n}`,
				toolName,
				isError,
				content: [{ type: "text", text: `result ${n}` }],
				timestamp: 0,
			} as Message,
		],
	};
}

function deps() {
	return { settings: Settings.isolated(), registry: {} as never, model };
}

afterEach(() => vi.restoreAllMocks());

describe("per-step auto thinking", () => {
	it("judges each step kind once per request and re-judges a new kind", async () => {
		strictPolicy();
		const judge = vi.spyOn(classifier, "classifyDifficulty").mockResolvedValue(Effort.XHigh);
		const controller = new AutoThinkingStepController();
		await controller.resolve(toolStep("read", false, 1), deps(), () => {});
		const second = await controller.resolve(toolStep("read", false, 2), deps(), () => {});
		expect(second).toBe(Effort.XHigh);
		expect(controller.lastDecision?.source).toBe("cache");
		expect(judge).toHaveBeenCalledTimes(1);
		await controller.resolve(toolStep("bash", true, 3), deps(), () => {});
		expect(judge).toHaveBeenCalledTimes(2);
		expect(autoThinkingStepKind(toolStep("bash", true))).toBe("tools:bash:error");
	});

	it("lowers a simple step to the configured minimum after a deep step, and honours the ceiling", async () => {
		strictPolicy();
		const judge = vi.spyOn(classifier, "classifyDifficulty").mockResolvedValueOnce(Effort.Max);
		const controller = new AutoThinkingStepController();
		expect(await controller.resolve(toolStep("bash", true), deps(), () => {})).toBe(Effort.Max);
		judge.mockResolvedValueOnce(Effort.Low);
		// Judge says low: the min bound (high) applies, not the previous max.
		expect(await controller.resolve(toolStep("read"), deps(), () => {})).toBe(Effort.High);

		vi.restoreAllMocks();
		strictPolicy([Effort.High, Effort.XHigh, Effort.Max], Effort.XHigh);
		vi.spyOn(classifier, "classifyDifficulty").mockResolvedValue(Effort.Max);
		expect(await new AutoThinkingStepController().resolve(toolStep("bash", true), deps(), () => {})).toBe(
			Effort.XHigh,
		);
	});

	it("falls back to the previous step's effort, else the configured level, never max, and retries next step", async () => {
		strictPolicy();
		const judge = vi.spyOn(classifier, "classifyDifficulty").mockRejectedValue(new Error("billing_error"));
		const notices: string[] = [];
		const controller = new AutoThinkingStepController();
		expect(await controller.resolve(toolStep("read", false, 1), deps(), m => notices.push(m))).toBe(Effort.High);
		expect(controller.lastDecision?.source).toBe("fallback");
		// A failure is not cached: the same kind is judged again.
		judge.mockResolvedValueOnce(Effort.XHigh);
		expect(await controller.resolve(toolStep("read", false, 2), deps(), () => {})).toBe(Effort.XHigh);
		expect(judge).toHaveBeenCalledTimes(2);
		// After a judged step, a failure keeps that step's effort.
		expect(await controller.resolve(toolStep("edit", false, 3), deps(), () => {})).toBe(Effort.XHigh);
		expect(notices.join("\n")).toContain("controller unavailable");
	});

	it("records the chosen effort of every step in the session, even when unchanged", async () => {
		strictPolicy();
		vi.spyOn(classifier, "classifyDifficulty").mockResolvedValue(Effort.XHigh);
		const agent = new Agent({ initialState: { model, systemPrompt: [], tools: [], messages: [] } });
		const sessionManager = SessionManager.inMemory();
		const host = {
			agent,
			settings: Settings.isolated(),
			modelRegistry: {} as never,
			sessionManager,
			providerSessionState: new Map(),
			model: () => agent.state.model,
			modelRole: () => "default",
			sessionId: () => "fixture",
			promptGeneration: () => 1,
			resolveActiveEditMode: () => undefined as never,
			syncAfterModelChange: async () => {},
			setModelWithProviderSessionReset: async () => {},
			clearActiveRetryFallback: () => {},
			clearInheritedProviderPromptCacheKey: () => {},
			magicKeywordEnabled: () => true,
			emit: () => {},
			emitSessionEvent: async () => {},
			emitNotice: () => {},
		} satisfies ModelControlsHost;
		const controls = new ModelControls(host, { thinkingLevel: AUTO_THINKING });
		const recorded = () =>
			sessionManager
				.getBranch()
				.filter(entry => entry.type === "thinking_level_change" && entry.configured === AUTO_THINKING).length;
		const before = recorded();
		await controls.applyAutoThinkingStep(model, toolStep("read", false, 1));
		await controls.applyAutoThinkingStep(model, toolStep("read", false, 2));
		expect(recorded() - before).toBe(2);
	});
});
