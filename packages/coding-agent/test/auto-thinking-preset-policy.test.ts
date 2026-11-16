import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { type Context, Effort } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import * as presets from "@oh-my-pi/pi-coding-agent/config/model-preset-execution";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as classifier from "@oh-my-pi/pi-coding-agent/auto-thinking/classifier";
import { AutoThinkingStepController } from "@oh-my-pi/pi-coding-agent/auto-thinking/steps";
import {
	assertPresetThinkingSelection,
	autoThinkingPolicyKey,
	autoThinkingPool,
	modelPresetSessionRole,
	resolveAutoThinkingEffort,
	resolveChildThinkingSelection,
	resolvePresetFollowingEffort,
} from "@oh-my-pi/pi-coding-agent/auto-thinking/policy";
import { ModelControls, type ModelControlsHost } from "@oh-my-pi/pi-coding-agent/session/model-controls";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { AUTO_THINKING } from "@oh-my-pi/pi-tui/thinking";
import { cfgProvidersAutoThinkingMinEffort } from "@oh-my-pi/pi-coding-agent/session/settings";
import * as judgment from "@oh-my-pi/pi-coding-agent/judgment";

const ladder = [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max];
function target(id = "fixture") {
	return buildModel({
		id,
		name: id,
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
}
function policy(allowed: Effort[], mode: "auto" | "fixed" = "auto") {
	const allowedSpy = vi.spyOn(presets, "modelPresetAllowedEfforts").mockReturnValue(allowed);
	const thinkingSpy = vi
		.spyOn(presets, "modelPresetThinkingPolicy")
		.mockReturnValue({ mode, autoMaxEffort: Effort.Max, objective: "quality" });
	const metricsSpy = vi.spyOn(presets, "modelPresetEffortMetrics").mockReturnValue(undefined);
	vi.spyOn(presets, "assertModelPresetEffort").mockImplementation((_settings, _model, effort) => {
		if (!allowed.includes(effort as Effort)) throw new Error("unqualified fixture effort");
	});
	return { allowedSpy, thinkingSpy, metricsSpy };
}
function controls(level: "auto" | Effort, model = target(), ceiling?: Effort) {
	const settings = Settings.isolated();
	const agent = new Agent({ initialState: { model, systemPrompt: [], tools: [], messages: [] } });
	const notice = vi.fn();
	const host: ModelControlsHost = {
		agent,
		settings,
		modelRegistry: {} as never,
		sessionManager: SessionManager.inMemory(),
		providerSessionState: new Map(),
		model: () => agent.state.model,
		modelRole: () => "default",
		sessionId: () => "fixture",
		promptGeneration: () => 1,
		resolveActiveEditMode: () => undefined as never,
		syncAfterModelChange: async () => {},
		setModelWithProviderSessionReset: async next => {
			agent.setModel(next);
		},
		clearActiveRetryFallback: () => {},
		clearInheritedProviderPromptCacheKey: () => {},
		magicKeywordEnabled: () => true,
		emit: () => {},
		emitSessionEvent: async () => {},
		emitNotice: notice,
	};
	return { controls: new ModelControls(host, { thinkingLevel: level, thinkingLevelCeiling: ceiling }), host, notice };
}

afterEach(() => vi.restoreAllMocks());

describe("captured preset auto-thinking admission", () => {
	it("offers only exact qualified concrete controls, including sparse ladders", () => {
		policy([Effort.High, Effort.Max]);
		const deps = { settings: Settings.isolated(), model: target() };
		expect(autoThinkingPool(deps)).toEqual([Effort.High, Effort.Max]);
		expect(resolveAutoThinkingEffort(deps, Effort.Low)).toBe(Effort.High);
		expect(resolveAutoThinkingEffort(deps)).toBe(Effort.Max);
	});
	it("sends Jev only permitted choices and rejects an out-of-policy answer", async () => {
		policy([Effort.High, Effort.Max]);
		let offered: string[] = [];
		vi.spyOn(judgment, "resolveJudge").mockReturnValue({
			withCandidate: async (run: (judge: unknown, kind: string) => Promise<unknown>) =>
				run(
					{
						judge: async (request: { questions: { level: { criteria: Record<string, unknown> } } }) => {
							offered = Object.keys(request.questions.level.criteria);
							return { answers: { level: { choice: "low" } } };
						},
					},
					"native",
				),
		} as never);
		await expect(
			classifier.classifyDifficulty(
				{ request: "a new multi-step task" },
				{
					settings: Settings.isolated(),
					model: target(),
					registry: {} as never,
				},
			),
		).rejects.toThrow("unsupported level");
		expect(offered).toEqual(["high", "max"]);
	});
	it("fails closed for an empty eligible pool rather than disabling the gate", async () => {
		policy([]);
		const judge = vi.spyOn(judgment, "resolveJudge");
		await expect(
			classifier.classifyDifficulty(
				{ request: "inspect" },
				{
					settings: Settings.isolated(),
					model: target(),
					registry: {} as never,
				},
			),
		).rejects.toThrow("No AA-qualified");
		expect(judge).not.toHaveBeenCalled();
	});
	it("resolves a qualified Max singleton without consulting Jev or credentials", async () => {
		policy([Effort.Max]);
		const judge = vi.spyOn(judgment, "resolveJudge");
		expect(
			await classifier.classifyDifficulty(
				{ request: "inspect" },
				{
					settings: Settings.isolated(),
					model: target(),
					registry: {} as never,
				},
			),
		).toBe(Effort.Max);
		expect(judge).not.toHaveBeenCalled();
	});
	it("honors High ceiling and refuses Max-only when the hard child ceiling is lower", () => {
		const p = policy(ladder);
		p.thinkingSpy.mockReturnValue({ mode: "auto", autoMaxEffort: Effort.High });
		expect(autoThinkingPool({ settings: Settings.isolated(), model: target() })).toEqual([
			Effort.Low,
			Effort.Medium,
			Effort.High,
		]);
		p.allowedSpy.mockReturnValue([Effort.Max]);
		expect(() =>
			autoThinkingPool({ settings: Settings.isolated(), model: target(), thinkingLevelCeiling: Effort.XHigh }),
		).toThrow("active ceiling");
	});
	it("captured Low overrides global High without mutating the global preference", () => {
		const p = policy(ladder);
		const settings = Settings.isolated();
		cfgProvidersAutoThinkingMinEffort.override(settings, "high");
		p.thinkingSpy.mockReturnValue({ mode: "auto", autoMinEffort: Effort.Low, autoMaxEffort: Effort.Max });
		expect(autoThinkingPool({ settings, model: target() })).toEqual(ladder);
		expect(resolveAutoThinkingEffort({ settings, model: target() }, Effort.Low)).toBe(Effort.Low);
		expect(cfgProvidersAutoThinkingMinEffort.get(settings)).toBe("high");
		p.thinkingSpy.mockReturnValue(undefined);
		expect(autoThinkingPool({ settings, model: target() })).toEqual([Effort.High, Effort.XHigh]);
	});
	it("a fixed team rejects auto and lowered pins without mutating its configured level", () => {
		policy([Effort.Max], "fixed");
		const f = controls(Effort.Max);
		expect(() => f.controls.setThinkingLevel(AUTO_THINKING)).toThrow("fixes thinking");
		expect(() => f.controls.setThinkingLevel(Effort.Low)).toThrow("requires max");
		expect(f.controls.configuredThinkingLevel()).toBe(Effort.Max);
		expect(f.controls.isAutoThinking).toBe(false);
	});
	it("a fixed team ignores chillax and never calls the classifier", async () => {
		policy([Effort.Max], "fixed");
		const model = target();
		model.compat = { ...model.compat, supportsPerMessageEffort: true } as typeof model.compat;
		const f = controls(Effort.Max, model);
		const classify = vi.spyOn(classifier, "classifyDifficulty");
		expect(f.controls.applyChillax("chillax")).toBe(true);
		expect(f.controls.thinkingLevel).toBe(Effort.Max);
		expect(classify).not.toHaveBeenCalled();
		expect(f.notice).toHaveBeenCalled();
	});
	it("Jev service failure keeps the configured effort, not max, and emits a visible warning", async () => {
		policy([Effort.High, Effort.XHigh, Effort.Max]);
		const f = controls(AUTO_THINKING);
		vi.spyOn(classifier, "classifyDifficulty").mockRejectedValue(new Error("controller unavailable"));
		await f.controls.applyAutoThinkingLevel("investigate this request", 1);
		expect(f.controls.isAutoThinking).toBe(true);
		expect(f.controls.thinkingLevel).toBe(Effort.High);
		expect(f.notice).toHaveBeenCalledWith(
			"warning",
			expect.stringContaining("previous or configured effort"),
			"auto-thinking",
		);
	});
	it("same-turn auto fallback and advisor following never retain the old model's Low", () => {
		const p = policy(ladder);
		const f = controls(AUTO_THINKING);
		p.allowedSpy.mockReturnValue([Effort.High, Effort.XHigh, Effort.Max]);
		f.host.agent.setModel(target("fallback"));
		f.controls.setThinkingLevel(AUTO_THINKING);
		// Provisional auto is the configured level inside the new pool: never the old Low, and not max.
		expect(f.controls.thinkingLevel).toBe(Effort.High);
		expect(
			resolvePresetFollowingEffort(f.host.settings, f.host.agent.state.model!, ThinkingLevel.Low, "advisor"),
		).toBe(Effort.High);
	});
	it("same-model policy changes invalidate early decisions and preserve explicit role admission", () => {
		const p = policy(ladder);
		const deps = { settings: Settings.isolated(), model: target(), role: "cyber" };
		const before = autoThinkingPolicyKey(deps);
		p.allowedSpy.mockReturnValue([Effort.High]);
		expect(autoThinkingPolicyKey(deps)).not.toBe(before);
		assertPresetThinkingSelection(deps.settings, deps.model, Effort.High, "cyber");
		expect(presets.assertModelPresetEffort).toHaveBeenLastCalledWith(deps.settings, deps.model, Effort.High, "cyber");
	});
	it("a policy edit during Jev inference replaces the stale result with a current permitted effort", async () => {
		const p = policy(ladder);
		const f = controls(AUTO_THINKING);
		const pending = Promise.withResolvers<Effort>();
		vi.spyOn(classifier, "classifyDifficulty").mockReturnValue(pending.promise);
		const running = f.controls.applyAutoThinkingLevel("new task requiring classification", 1);
		p.allowedSpy.mockReturnValue([Effort.High]);
		pending.resolve(Effort.Max);
		await running;
		expect(f.controls.thinkingLevel).toBe(Effort.High);
		expect(f.notice).toHaveBeenCalledWith("warning", expect.stringContaining("policy changed"), "auto-thinking");
	});
	it("recovers the explicit child role across synthetic retry-role journal entries", () => {
		const manager = SessionManager.inMemory();
		manager.appendModelChange("fixture/model");
		manager.appendModelChange("fixture/model", "cyber");
		manager.appendModelChange("fixture/model", "subagent:worker");
		manager.appendModelChange("fixture/fallback", "fallback");
		expect(modelPresetSessionRole(manager)).toBe("cyber");
		manager.appendModelChange("fixture/model", "default");
		expect(modelPresetSessionRole(manager)).toBe("default");
	});
	it("speed objective uses measured reference TimePerTask, retaining unknown metrics", () => {
		const p = policy([Effort.High, Effort.Max]);
		p.thinkingSpy.mockReturnValue({ mode: "auto", autoMaxEffort: Effort.Max, objective: "speed" });
		p.metricsSpy.mockImplementation((_settings, _model, effort) =>
			effort === Effort.High
				? {
						intelligenceIndex: 51,
						intelligenceIndexTimePerTaskSeconds: 400,
						aaSlug: "fixture-high",
					}
				: undefined,
		);
		const state = classifier.autoThinkingObjectiveState(
			{ settings: Settings.isolated(), model: target(), registry: {} as never },
			[Effort.High, Effort.Max],
		);
		expect(state?.objective).toBe("speed");
		expect(state?.instructions).toContain("intelligenceIndexTimePerTaskSeconds");
		expect(state?.candidates[1]?.metrics).toBeUndefined();
		expect(state?.candidates[0]).not.toHaveProperty("pareto");
	});
	it("classifies each changed provider step, reusing only identical retries and publishing the wire effort", async () => {
		policy(ladder);
		const f = controls(AUTO_THINKING);
		const classify = vi
			.spyOn(classifier, "classifyDifficulty")
			.mockResolvedValueOnce(Effort.High)
			.mockResolvedValueOnce(Effort.Max);
		const context: Context = {
			messages: [{ role: "user", content: "Diagnose the dependency failure", timestamp: 1 }],
		};
		expect(await f.controls.applyAutoThinkingStep(f.host.agent.state.model!, context)).toBe(Effort.High);
		expect(f.controls.thinkingLevel).toBe(Effort.High);
		expect(await f.controls.applyAutoThinkingStep(f.host.agent.state.model!, structuredClone(context))).toBe(
			Effort.High,
		);
		expect(classify).toHaveBeenCalledTimes(1);
		context.messages.push({
			role: "toolResult",
			toolCallId: "read1",
			toolName: "read",
			content: [{ type: "text", text: "New cyclic dependency found" }],
			isError: false,
			timestamp: 2,
		});
		expect(await f.controls.applyAutoThinkingStep(f.host.agent.state.model!, context)).toBe(Effort.Max);
		expect(f.controls.thinkingLevel).toBe(Effort.Max);
		expect(classify).toHaveBeenCalledTimes(2);
		expect(JSON.stringify(classify.mock.calls[1]?.[0].stepState)).toContain("New cyclic dependency found");
	});
	it("fixed teams and singleton Max dispatch without a controller call", async () => {
		const p = policy([Effort.Max], "fixed");
		const classify = vi.spyOn(classifier, "classifyDifficulty");
		const controller = new AutoThinkingStepController();
		const deps = { settings: Settings.isolated(), model: target(), registry: {} as never };
		expect(await controller.resolve({ messages: [] }, deps, () => {})).toBeUndefined();
		p.thinkingSpy.mockReturnValue({ mode: "auto", autoMaxEffort: Effort.Max });
		expect(await controller.resolve({ messages: [] }, deps, () => {})).toBe(Effort.Max);
		expect(classify).not.toHaveBeenCalled();
	});
	it("aborted classification cannot publish effort or reuse a cancelled result", async () => {
		policy(ladder);
		const controller = new AutoThinkingStepController();
		const abort = new AbortController();
		const pending = Promise.withResolvers<Effort>();
		const classify = vi
			.spyOn(classifier, "classifyDifficulty")
			.mockReturnValueOnce(pending.promise)
			.mockResolvedValue(Effort.High);
		const deps = { settings: Settings.isolated(), model: target(), registry: {} as never };
		const running = controller.resolve({ messages: [] }, { ...deps, signal: abort.signal }, () => {});
		abort.abort();
		pending.resolve(Effort.Max);
		await expect(running).rejects.toThrow();
		expect(await controller.resolve({ messages: [] }, deps, () => {})).toBe(Effort.High);
		expect(classify).toHaveBeenCalledTimes(2);
	});
	it("global-only eligibility gates and reclassifies steps without a preset thinking mode", async () => {
		const p = policy([Effort.High, Effort.XHigh]);
		p.thinkingSpy.mockReturnValue(undefined);
		const controller = new AutoThinkingStepController();
		const classify = vi.spyOn(classifier, "classifyDifficulty").mockResolvedValue(Effort.High);
		const deps = { settings: Settings.isolated(), model: target(), registry: {} as never };
		expect(await controller.resolve({ messages: [] }, deps, () => {})).toBe(Effort.High);
		p.allowedSpy.mockReturnValue([]);
		await expect(controller.resolve({ messages: [] }, deps, () => {})).rejects.toThrow("No AA-qualified");
		expect(classify).toHaveBeenCalledTimes(1);
	});

	describe("delegated child thinking under a captured policy", () => {
		it("keeps a captured auto policy on its controller and bounds it by the child's concrete effort", () => {
			policy(ladder);
			const settings = Settings.isolated();
			expect(resolveChildThinkingSelection(settings, Effort.High, undefined)).toEqual({
				thinkingLevel: AUTO_THINKING,
				thinkingLevelCeiling: Effort.High,
			});
			// Never above either bound: the lower of the child's effort and the spawn ceiling wins.
			expect(resolveChildThinkingSelection(settings, Effort.XHigh, Effort.Medium)).toEqual({
				thinkingLevel: AUTO_THINKING,
				thinkingLevelCeiling: Effort.Medium,
			});
			expect(resolveChildThinkingSelection(settings, Effort.Low, Effort.High)).toEqual({
				thinkingLevel: AUTO_THINKING,
				thinkingLevelCeiling: Effort.Low,
			});
			expect(resolveChildThinkingSelection(settings, AUTO_THINKING, Effort.High)).toEqual({
				thinkingLevel: AUTO_THINKING,
				thinkingLevelCeiling: Effort.High,
			});
			expect(resolveChildThinkingSelection(settings, undefined, undefined)).toEqual({
				thinkingLevel: undefined,
				thinkingLevelCeiling: undefined,
			});
		});
		it("a fixed policy and a policy without a mode keep the concrete child effort", () => {
			const p = policy([Effort.Max], "fixed");
			expect(resolveChildThinkingSelection(Settings.isolated(), Effort.Max, undefined)).toEqual({
				thinkingLevel: Effort.Max,
				thinkingLevelCeiling: undefined,
			});
			p.thinkingSpy.mockReturnValue(undefined);
			expect(resolveChildThinkingSelection(Settings.isolated(), Effort.High, Effort.XHigh)).toEqual({
				thinkingLevel: Effort.High,
				thinkingLevelCeiling: Effort.XHigh,
			});
		});
		it("a bounded auto child still asks the controller every step and never exceeds the bound", async () => {
			policy(ladder);
			const f = controls(AUTO_THINKING, target(), Effort.High);
			const classify = vi.spyOn(classifier, "classifyDifficulty").mockResolvedValue(Effort.Max);
			const context: Context = { messages: [{ role: "user", content: "Diagnose the failure", timestamp: 1 }] };
			expect(f.controls.isAutoThinking).toBe(true);
			expect(await f.controls.applyAutoThinkingStep(f.host.agent.state.model!, context)).toBe(Effort.High);
			expect(classify).toHaveBeenCalledTimes(1);
			expect(f.controls.isAutoThinking).toBe(true);
			context.messages.push({
				role: "toolResult",
				toolCallId: "t1",
				toolName: "read",
				content: [{ type: "text", text: "next step evidence" }],
				isError: false,
				timestamp: 2,
			});
			expect(await f.controls.applyAutoThinkingStep(f.host.agent.state.model!, context)).toBe(Effort.High);
			expect(classify).toHaveBeenCalledTimes(2);
		});
		it("fails a bounded auto spawn up front when no qualified effort remains under the bound", () => {
			policy([Effort.High, Effort.Max]);
			const model = target();
			expect(() =>
				assertPresetThinkingSelection(Settings.isolated(), model, AUTO_THINKING, "default", Effort.Low),
			).toThrow("active ceiling");
			expect(() =>
				assertPresetThinkingSelection(Settings.isolated(), model, AUTO_THINKING, "default", Effort.High),
			).not.toThrow();
		});
	});
});
