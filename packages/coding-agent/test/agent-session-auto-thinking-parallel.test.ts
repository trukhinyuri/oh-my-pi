/**
 * Auto-thinking classification runs ahead of `before_agent_start` instead of after it:
 * the judge call starts before the hook, its result is applied once at the old point
 * (after extension preparation, before dispatch), and an abort during setup cancels
 * the judge call and leaves the level untouched.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { Effort } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import * as autoThinkingClassifier from "@oh-my-pi/pi-coding-agent/auto-thinking/classifier";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { AUTO_THINKING } from "@oh-my-pi/pi-tui/thinking";

describe("AgentSession auto-thinking classification overlaps before_agent_start", () => {
	let session: AgentSession | undefined;
	let authStorage: AuthStorage | undefined;
	let modelRegistry: ModelRegistry;

	beforeEach(async () => {
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await session?.dispose();
		session = undefined;
		authStorage?.close();
		authStorage = undefined;
	});

	/** A session whose `before_agent_start` parks until `hook.release` resolves and records when it ran. */
	function createSession() {
		const hook = {
			entered: Promise.withResolvers<void>(),
			release: Promise.withResolvers<void>(),
			finished: false,
		};
		const emitBeforeAgentStart = vi.fn(async () => {
			hook.entered.resolve();
			await hook.release.promise;
			hook.finished = true;
			return undefined;
		});
		const extensionRunner = {
			emitBeforeAgentStart,
			emit: vi.fn().mockResolvedValue(undefined),
		} as unknown as ExtensionRunner;
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
				thinkingLevel: Effort.High,
			},
			streamFn: createMockModel({ responses: [{ content: ["Done"] }] }).stream,
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
			extensionRunner,
		});
		session.setThinkingLevel(AUTO_THINKING);
		return { session, hook, emitBeforeAgentStart };
	}

	it("starts the classifier before before_agent_start finishes and applies its level once", async () => {
		const { session, hook, emitBeforeAgentStart } = createSession();
		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
		const classifierStarted = Promise.withResolvers<void>();
		const releaseClassifier = Promise.withResolvers<void>();
		const classifierSpy = vi
			.spyOn(autoThinkingClassifier, "classifyDifficulty")
			.mockImplementation(async (input, options) => {
				expect(input.request).toBe("Implement a focused parser fix");
				expect(options.signal?.aborted).toBe(false);
				classifierStarted.resolve();
				await releaseClassifier.promise;
				return Effort.Medium;
			});
		const levelChanges: unknown[] = [];
		session.subscribe(event => {
			if (event.type === "thinking_level_changed") levelChanges.push(event.thinkingLevel);
		});

		const prompt = session.prompt("Implement a focused parser fix");
		await classifierStarted.promise;
		// The hook is parked: the judge call is in flight while before_agent_start has not completed.
		await hook.entered.promise;
		expect(hook.finished).toBe(false);
		expect(classifierSpy).toHaveBeenCalledTimes(1);
		expect(session.thinkingLevel).not.toBe(Effort.Medium);

		// Finishing the classifier while the hook is still parked does not apply the level early:
		// the apply step runs only after extension preparation resolves.
		releaseClassifier.resolve();
		await classifierSpy.mock.results[0]?.value;
		expect(session.thinkingLevel).not.toBe(Effort.Medium);
		hook.release.resolve();
		await prompt;

		expect(emitBeforeAgentStart).toHaveBeenCalledTimes(1);
		expect(classifierSpy).toHaveBeenCalledTimes(1);
		expect(promptSpy).toHaveBeenCalledTimes(1);
		expect(session.configuredThinkingLevel()).toBe(AUTO_THINKING);
		expect(session.thinkingLevel).toBe(Effort.Medium);
		expect(session.autoResolvedThinkingLevel()).toBe(Effort.Medium);
		expect(session.agent.state.thinkingLevel).toBe(Effort.Medium);
		expect(levelChanges.filter(level => level === Effort.Medium)).toHaveLength(1);
	});

	it("aborts the in-flight classifier and keeps the level when the turn is cancelled during setup", async () => {
		const { session, hook } = createSession();
		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
		const classifierStarted = Promise.withResolvers<void>();
		let classifierSignal: AbortSignal | undefined;
		const classifierSpy = vi
			.spyOn(autoThinkingClassifier, "classifyDifficulty")
			.mockImplementation(async (_input, options) => {
				classifierSignal = options.signal;
				classifierStarted.resolve();
				const aborted = Promise.withResolvers<never>();
				options.signal?.addEventListener("abort", () => aborted.reject(new Error("aborted")), { once: true });
				await aborted.promise;
				return Effort.Medium;
			});
		const levelBefore = session.thinkingLevel;

		const prompt = session.prompt("Implement a focused parser fix");
		await classifierStarted.promise;
		await hook.entered.promise;
		await session.abort();
		expect(classifierSignal?.aborted).toBe(true);
		hook.release.resolve();
		await prompt;

		expect(classifierSpy).toHaveBeenCalledTimes(1);
		expect(promptSpy).not.toHaveBeenCalled();
		expect(session.thinkingLevel).toBe(levelBefore);
		expect(session.autoResolvedThinkingLevel()).toBeUndefined();
	});

	it("cancels the early classification and re-classifies when the model changes during setup, and skips chillax", async () => {
		const { session, hook } = createSession();
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
		const secondModel = getBundledModel("anthropic", "claude-sonnet-5-5");
		if (!secondModel) throw new Error("Expected claude-sonnet-5-5 model to exist");
		const signals: (AbortSignal | undefined)[] = [];
		const models: string[] = [];
		const classifierSpy = vi
			.spyOn(autoThinkingClassifier, "classifyDifficulty")
			.mockImplementation(async (_input, options) => {
				signals.push(options.signal);
				models.push(options.model.id);
				return options.model.id === secondModel.id ? Effort.XHigh : Effort.Low;
			});

		const prompt = session.prompt("Diagnose the race");
		await hook.entered.promise;
		// Switch the active model while before_agent_start is still running.
		await session.setModel(secondModel);
		session.setThinkingLevel(AUTO_THINKING);
		hook.release.resolve();
		await prompt;

		expect(models).toEqual(["claude-sonnet-4-5", "claude-sonnet-5-5"]);
		expect(signals[0]?.aborted).toBe(true);
		expect(session.thinkingLevel).toBe(Effort.XHigh);

		// On a per-message-effort model, `chillax` settles the effort without starting a judge call.
		classifierSpy.mockClear();
		hook.release = Promise.withResolvers<void>();
		hook.release.resolve();
		await session.prompt("chillax, just wrap it up");
		expect(classifierSpy).not.toHaveBeenCalled();
		expect(session.thinkingLevel).toBe(Effort.Low);
	});
});
