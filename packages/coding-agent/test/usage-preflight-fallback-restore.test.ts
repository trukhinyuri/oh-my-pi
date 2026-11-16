import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Model, ModelUsageHealth, ModelUsageHealthState } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

// The usage preflight pins its fallback so a cooldown cannot walk the session
// back onto a primary whose quota is spent. That pin records quota, not a
// verdict on the model: once the primary reports healthy again the session
// must return to it, while a pin set for any other reason still holds.
describe("usage-preflight fallback pin", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let primary: Model;
	let fallback: Model;
	let secondFallback: Model;
	let session: AgentSession | undefined;

	const selector = (model: Model): string => `${model.provider}/${model.id}`;

	beforeAll(() => {
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "anthropic-test-key");
		authStorage.keys.setRuntime("openai", "openai-test-key");
		modelRegistry = new ModelRegistry(authStorage);
		const primaryModel = getBundledModel("anthropic", "claude-sonnet-4-5");
		const fallbackModel = getBundledModel("openai", "gpt-4o-mini");
		const secondFallbackModel = getBundledModel("openai", "gpt-4o");
		if (!primaryModel || !fallbackModel || !secondFallbackModel) {
			throw new Error("Expected bundled test models to exist");
		}
		primary = primaryModel;
		fallback = fallbackModel;
		secondFallback = secondFallbackModel;
	});

	afterAll(() => {
		authStorage.close();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await session?.dispose();
		session = undefined;
		modelRegistry.clearSuppressedSelectors();
	});

	/** Reports `primaryState.value` for the primary and a healthy pool for every other model. */
	function mockPrimaryHealth(primaryState: { value: ModelUsageHealthState }): void {
		vi.spyOn(modelRegistry.authStorage.health, "model").mockImplementation(
			async (_provider, options): Promise<ModelUsageHealth> =>
				options.modelId === primary.id
					? {
							state: primaryState.value,
							accounts: [
								{ credentialId: 1, credentialType: "oauth", selected: true, state: primaryState.value },
							],
						}
					: { state: "healthy", accounts: [] },
		);
	}

	function fallbackSettings(chain: Model[], usageAwareFallback = true): Settings {
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.usageAwareFallback": usageAwareFallback,
			"retry.usageReservePolicy": "auto",
			"retry.fallbackChains": { default: chain.map(selector) },
		});
		settings.setModelRole("default", selector(primary));
		return settings;
	}

	it("returns to the primary once the quota that pinned the fallback recovers", async () => {
		const requestedModels: string[] = [];
		const mock = createMockModel();
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: { model: primary, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: (model, context, options) => {
				requestedModels.push(selector(model));
				mock.push({ content: ["ok"] });
				return mock.stream(model, context, options);
			},
		});
		const primaryState: { value: ModelUsageHealthState } = { value: "reserve" };
		mockPrimaryHealth(primaryState);
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: fallbackSettings([fallback]),
			modelRegistry,
		});

		await session.prompt("Quota is inside the reserve");
		await session.waitForIdle();
		expect(session.model?.id).toBe(fallback.id);

		// Missing quota data is not evidence of recovery: the pin holds.
		primaryState.value = "unknown";
		await session.prompt("Quota state is unknown");
		await session.waitForIdle();
		expect(session.model?.id).toBe(fallback.id);

		primaryState.value = "healthy";
		await session.prompt("Quota was reset");
		await session.waitForIdle();

		expect(requestedModels).toEqual([selector(fallback), selector(fallback), selector(primary)]);
		expect(session.model?.id).toBe(primary.id);
		expect(session.servingModel?.isFallback).toBe(false);
	});

	it("keeps a fallback a classifier refusal pinned after the usage preflight, even with quota back", async () => {
		const requestedModels: string[] = [];
		const mock = createMockModel();
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: { model: primary, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: (model, context, options) => {
				requestedModels.push(selector(model));
				if (model.id === fallback.id) {
					mock.push({
						content: [],
						stopReason: "error",
						stopDetails: { type: "refusal", category: "cyber", explanation: "Declined." },
						errorMessage: "Refusal (cyber): Declined.",
					});
				} else {
					mock.push({ content: ["ok"] });
				}
				return mock.stream(model, context, options);
			},
		});
		const primaryState: { value: ModelUsageHealthState } = { value: "reserve" };
		mockPrimaryHealth(primaryState);
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: fallbackSettings([fallback, secondFallback]),
			modelRegistry,
		});

		await session.prompt("Usage pins the first fallback, which then refuses");
		await session.waitForIdle();
		expect(session.model?.id).toBe(secondFallback.id);

		primaryState.value = "healthy";
		await session.prompt("Quota was reset");
		await session.waitForIdle();

		expect(requestedModels).toEqual([selector(fallback), selector(secondFallback), selector(secondFallback)]);
		expect(session.model?.id).toBe(secondFallback.id);
	});

	it.each([
		{ label: "restores a startup fallback pinned by usage health", pinnedByUsagePreflight: true, restored: true },
		{ label: "keeps a startup fallback pinned for another reason", pinnedByUsagePreflight: false, restored: false },
	])("$label once the primary is healthy", async ({ pinnedByUsagePreflight, restored }) => {
		const requestedModels: string[] = [];
		const mock = createMockModel();
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: { model: fallback, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: (model, context, options) => {
				requestedModels.push(selector(model));
				mock.push({ content: ["ok"] });
				return mock.stream(model, context, options);
			},
		});
		mockPrimaryHealth({ value: "healthy" });
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: fallbackSettings([fallback]),
			modelRegistry,
			initialRetryFallback: {
				role: "default",
				originalSelector: selector(primary),
				originalThinkingLevel: undefined,
				pinned: true,
				pinnedByUsagePreflight,
			},
		});

		await session.prompt("Startup chose the fallback");
		await session.waitForIdle();

		const served = restored ? primary : fallback;
		expect(requestedModels).toEqual([selector(served)]);
		expect(session.model?.id).toBe(served.id);
	});

	it("leaves a usage pin in place when usage-aware fallback is switched off", async () => {
		const requestedModels: string[] = [];
		const mock = createMockModel();
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: { model: fallback, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: (model, context, options) => {
				requestedModels.push(selector(model));
				mock.push({ content: ["ok"] });
				return mock.stream(model, context, options);
			},
		});
		const health = vi.spyOn(modelRegistry.authStorage.health, "model");
		const settings = fallbackSettings([fallback], false);
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
			initialRetryFallback: {
				role: "default",
				originalSelector: selector(primary),
				originalThinkingLevel: undefined,
				pinned: true,
				pinnedByUsagePreflight: true,
			},
		});

		await session.prompt("No usage evidence may lift the pin");
		await session.waitForIdle();

		expect(requestedModels).toEqual([selector(fallback)]);
		expect(health).not.toHaveBeenCalled();
	});
});
