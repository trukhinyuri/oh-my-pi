import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { Effort } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import {
	applyModelPreset,
	deleteModelPreset,
	findActiveModelPreset,
	getModelPreset,
	saveModelPreset,
} from "@oh-my-pi/pi-coding-agent/config/model-presets";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resolveRoleChain } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import {
	cfgActiveModelPreset,
	cfgModelPresets,
	type ModelPreset,
} from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	getRetryFallbackRole,
	installRetryFallbackRole,
} from "@oh-my-pi/pi-coding-agent/session/retry-fallback-chains";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	cfgDefaultThinkingLevel,
	cfgRetryFallbackChains,
	cfgTierOpenai,
} from "@oh-my-pi/pi-coding-agent/session/settings";
import { TurnRecovery, type TurnRecoveryHost } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { createSubagentSettings } from "@oh-my-pi/pi-coding-agent/task/executor";
import { expandOnlineTinyModelFallbacks } from "@oh-my-pi/pi-coding-agent/tiny/online-candidates";
import { TempDir } from "@oh-my-pi/pi-utils";

const SOL = "openai-codex/gpt-6.1-sol";
const TERRA = "openai-codex/gpt-6.1-terra";
const LUNA = "openai-codex/gpt-6.1-luna";
const ASTRA = "openai-codex/gpt-6-astra";
const roles = {
	default: `${SOL}:auto`,
	slow: `${TERRA}:auto`,
	smol: `${LUNA}:auto`,
	reviewer: `${SOL}:auto`,
	judge: "typesafe/jev-1.14.0",
};
const policy = { default: [`${SOL}:auto`, `${TERRA}:auto`], judge: [] };
const globalChains = {
	default: [ASTRA, "anthropic/claude-sonnet-4-5"],
	reviewer: [LUNA],
	[SOL]: [ASTRA],
	[TERRA]: [LUNA],
	"openai-codex/*": [LUNA],
};
const fast: ModelPreset = {
	modelRoles: roles,
	defaultThinkingLevel: "auto",
	serviceTiers: { openai: "priority", subagent: "inherit" },
	fallbackChains: policy,
};
const legacy: ModelPreset = { modelRoles: roles, defaultThinkingLevel: "auto", serviceTiers: fast.serviceTiers };
const models = [SOL, TERRA, LUNA, ASTRA].map(selector => {
	const [provider, id] = selector.split("/");
	return buildModel({
		provider: provider!,
		id: id!,
		name: id!,
		api: "openai-codex-responses",
		baseUrl: "https://codex.example.test",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 272_000,
		maxTokens: 32_000,
		serviceTiers: ["priority"],
	});
});

function rawSettings(selected = "fast") {
	return {
		modelRoles: roles,
		modelPresets: { fast, legacy },
		activeModelPreset: selected,
		defaultThinkingLevel: "auto",
		tier: { openai: "priority", subagent: "inherit" },
		retry: { fallbackChains: globalChains, enabled: true, modelFallback: true, maxRetries: 2, baseDelayMs: 1 },
	};
}

function settingsFor(selected = "fast"): Settings {
	const raw = rawSettings(selected);
	return Settings.isolated({
		modelRoles: raw.modelRoles,
		modelPresets: raw.modelPresets,
		activeModelPreset: selected,
		defaultThinkingLevel: raw.defaultThinkingLevel,
		"tier.openai": "priority",
		"tier.subagent": "inherit",
		"retry.fallbackChains": globalChains,
		"retry.enabled": true,
		"retry.modelFallback": true,
		"retry.maxRetries": 2,
		"retry.baseDelayMs": 1,
	});
}

/** Real TurnRecovery candidate resolution, including its current-model secondary chain. */
function candidates(settings: Settings, selector: string, roleHint?: string, wrapAround = false): string[] {
	const model = models.find(model => selector.startsWith(`${model.provider}/${model.id}`));
	const recovery = new TurnRecovery({
		model: () => model,
		thinkingLevel: () => Effort.High,
		settings,
		sessionManager: { getSessionId: () => "preset-policy", getEntries: () => [] },
		modelRegistry: {
			find: (provider: string, id: string) => models.find(model => model.provider === provider && model.id === id),
			hasProvider: () => true,
			getAvailable: () => models,
			getAll: () => models,
			getProviderModels: (provider: string) => models.filter(model => model.provider === provider),
			isProviderDiscoveryPending: () => false,
		},
		configWarnings: [],
	} as unknown as TurnRecoveryHost);
	return recovery
		.retryFallbackChainKeys(selector, model, { roleHint })
		.flatMap(key =>
			recovery.findRetryFallbackCandidates(key, selector, model, { wrapAround }).map(candidate => candidate.raw),
		);
}

describe("preset-scoped fallback policy", () => {
	let dir: TempDir;
	let authStorage: AuthStorage;
	let registry: ModelRegistry;
	const sessions: AgentSession[] = [];

	beforeAll(async () => {
		await initTheme();
		dir = TempDir.createSync("@pi-preset-policy-");
		authStorage = await AuthStorage.create(path.join(dir.path(), "auth.db"));
		authStorage.keys.setRuntime("openai-codex", "test-key");
		registry = new ModelRegistry(authStorage, path.join(dir.path(), "models.yml"));
	});
	beforeEach(() => {
		registry.clearSuppressedSelectors();
		vi.spyOn(registry, "getAvailable").mockReturnValue(models);
		vi.spyOn(registry, "find").mockImplementation((provider, id) =>
			models.find(model => model.provider === provider && model.id === id),
		);
		vi.spyOn(registry, "getProviderModels").mockImplementation(provider =>
			models.filter(model => model.provider === provider),
		);
		vi.spyOn(registry, "hasConfiguredAuth").mockReturnValue(true);
		vi.spyOn(registry, "getApiKey").mockResolvedValue("test-key");
	});
	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
		vi.restoreAllMocks();
	});
	afterAll(() => {
		authStorage.close();
		dir.removeSync();
	});

	function sessionFor(
		settings: Settings,
		initial = models[0]!,
		streamFn?: NonNullable<ConstructorParameters<typeof Agent>[0]>["streamFn"],
	) {
		const agent = new Agent({
			initialState: { model: initial, systemPrompt: ["Test"], messages: [], tools: [] },
			getApiKey: () => "test-key",
			...(streamFn ? { streamFn } : {}),
		});
		const session = new AgentSession({
			agent,
			settings,
			sessionManager: SessionManager.inMemory(),
			modelRegistry: registry,
		});
		sessions.push(session);
		return session;
	}

	it("replaces all global role, exact and wildcard chains and never injects Luna as a primary target", () => {
		const settings = settingsFor();
		expect(settings.getRetryFallbackChains()).toEqual(policy);
		expect(candidates(settings, `${SOL}:high`, "reviewer")).toEqual([`${TERRA}:auto`]);
		expect(candidates(settings, `${TERRA}:high`)).toEqual([`${SOL}:auto`]);
		expect(candidates(settings, `${LUNA}:high`, "smol", true)).toEqual([`${SOL}:auto`, `${TERRA}:auto`]);
		expect(cfgRetryFallbackChains.get(settings)).toEqual(globalChains);
		expect(resolveRoleChain("reviewer", settings, models).map(candidate => candidate.model.id)).toEqual([
			"gpt-6.1-sol",
			"gpt-6.1-terra",
		]);
		expect(expandOnlineTinyModelFallbacks(models[0]!, settings, models).map(model => model.id)).toEqual([
			"gpt-6.1-sol",
			"gpt-6.1-terra",
		]);
	});

	it("keeps the native judge as the only candidate when its preset chain is explicitly empty", () => {
		const settings = settingsFor();
		cfgRetryFallbackChains.override(settings, { ...globalChains, judge: [SOL, TERRA] });
		const jev = getBundledModel("typesafe", "jev-1.14.0");
		expect(jev.kind).toBe("judge");
		expect(jev.api).toBe("typesafe");
		expect(
			resolveRoleChain("judge", settings, [jev, ...models]).map(
				candidate => `${candidate.model.provider}/${candidate.model.id}`,
			),
		).toEqual(["typesafe/jev-1.14.0"]);
		expect(candidates(settings, "typesafe/jev-1.14.0", "judge")).toEqual([]);
	});

	it("selects identical-role presets by name, switches away/back, and keeps the original chains", async () => {
		const settings = settingsFor();
		const session = sessionFor(settings);
		expect(findActiveModelPreset(settings)).toBe("fast");
		expect((await applyModelPreset(settings, session, "legacy")).kind).toBe("switched");
		expect(findActiveModelPreset(settings)).toBe("legacy");
		expect(settings.getRetryFallbackChains()).toEqual(globalChains);
		expect(candidates(settings, `${SOL}:high`)).toContain(ASTRA);
		expect((await applyModelPreset(settings, session, "fast")).kind).toBe("switched");
		expect(candidates(settings, `${SOL}:high`)).toEqual([`${TERRA}:auto`]);
		expect(session.effectiveServiceTier(models[0]!)).toBe("priority");
		expect(session.effectiveServiceTier(models[1]!)).toBe("priority");
		expect(cfgRetryFallbackChains.get(settings)).toEqual(globalChains);
	});

	for (const selected of ["fast", "legacy"]) {
		it(`cold-loads the named ${selected} selection without rewriting retry configuration`, async () => {
			const agentDir = path.join(dir.path(), selected);
			fs.mkdirSync(agentDir);
			const config = JSON.stringify(rawSettings(selected));
			fs.writeFileSync(path.join(agentDir, "config.yml"), config);
			const settings = await Settings.loadReadOnly({ agentDir, cwd: agentDir });
			expect(settings.getRetryFallbackChains()).toEqual(selected === "fast" ? policy : globalChains);
			expect(findActiveModelPreset(settings)).toBe(selected);
			expect(fs.readFileSync(path.join(agentDir, "config.yml"), "utf8")).toBe(config);
		});
	}

	it("drops a policy when any recorded role, thinking level or tier diverges", () => {
		for (const diverge of [
			(settings: Settings) => settings.setModelRole("reviewer", `${LUNA}:auto`),
			(settings: Settings) => cfgDefaultThinkingLevel.override(settings, Effort.High),
			(settings: Settings) => cfgTierOpenai.override(settings, "none"),
		]) {
			const settings = settingsFor();
			diverge(settings);
			expect(findActiveModelPreset(settings)).toBeUndefined();
			expect(settings.getRetryFallbackChains()).toEqual(globalChains);
		}
	});

	it("validates policy shape without changing the legacy preset schema or startup behavior", () => {
		for (const fallbackChains of [[], null, { default: "bad" }, { default: [42] }, { default: [" "] }]) {
			const settings = settingsFor();
			cfgModelPresets.override(settings, { fast: { ...fast, fallbackChains } } as never);
			expect(getModelPreset(settings, "fast").kind).toBe("invalid");
			expect(settings.getRetryFallbackChains()).toEqual(globalChains);
		}
		const missing = settingsFor("missing");
		expect(missing.getRetryFallbackChains()).toEqual(globalChains);
		const empty = settingsFor();
		cfgModelPresets.override(empty, { fast: { ...fast, fallbackChains: {} } });
		expect(candidates(empty, SOL)).toEqual([]);
	});

	it("saves only an active policy, and deleting the selected preset restores the original chains", () => {
		const settings = settingsFor();
		expect(saveModelPreset(settings, "copy").fallbackChains).toEqual(policy);
		expect(deleteModelPreset(settings, "copy")).toBe("deleted");
		expect(settings.getRetryFallbackChains()).toEqual(globalChains);
		cfgActiveModelPreset.override(settings, "legacy");
		expect(saveModelPreset(settings, "normal").fallbackChains).toBeUndefined();
		expect(cfgRetryFallbackChains.get(settings)).toEqual(globalChains);
	});

	it("pins child policy through synthetic lists, parent switching, warm overlay restore and cold reinstall", async () => {
		const parent = settingsFor();
		const child = createSubagentSettings(parent);
		const role = "subagent:policy";
		installRetryFallbackRole(child, role, { primary: `${SOL}:auto`, chain: policy.default });
		const saved = getRetryFallbackRole(child, role);
		expect(saved?.policy).toMatchObject(policy);
		expect(candidates(child, SOL, role)).toEqual([`${TERRA}:auto`]);
		const layers = child.overlayLayers();
		await applyModelPreset(parent, sessionFor(parent), "legacy");
		expect(parent.getRetryFallbackChains()).toEqual(globalChains);
		expect(candidates(child, SOL, role)).toEqual([`${TERRA}:auto`]);
		expect(candidates(parent.restoreOverlay(layers), TERRA, role)).toEqual([`${SOL}:auto`]);
		const cold = createSubagentSettings(parent);
		installRetryFallbackRole(cold, role, saved!);
		expect(candidates(cold, TERRA, role)).toEqual([`${SOL}:auto`]);
		expect(cfgRetryFallbackChains.get(parent)).toEqual(globalChains);
	});

	it("pins absence of policy through a later parent switch and cold revival", async () => {
		const parent = settingsFor("legacy");
		const child = createSubagentSettings(parent);
		const role = "subagent:legacy";
		installRetryFallbackRole(child, role, { primary: SOL, chain: [ASTRA] });
		const saved = getRetryFallbackRole(child, role);
		expect(saved?.policy).toBeNull();
		await applyModelPreset(parent, sessionFor(parent), "fast");
		expect(child.getRetryFallbackPolicy()).toBeUndefined();
		const cold = createSubagentSettings(parent);
		installRetryFallbackRole(cold, role, saved!);
		expect(cold.getRetryFallbackPolicy()).toBeUndefined();
		expect(candidates(cold, SOL, role)).toContain(ASTRA);
	});

	it("a real failed request falls back Sol to Terra with priority, never to global Astra or Luna", async () => {
		const settings = settingsFor();
		const requests: Array<{ model: string; tier: unknown }> = [];
		const mock = createMockModel();
		const session = sessionFor(settings, models[0]!, (model, context, options) => {
			requests.push({ model: model.id, tier: options?.serviceTier });
			mock.push(
				model.id === "gpt-6.1-sol" ? { throw: "rate limit exceeded retry-after-ms=60000" } : { content: ["ok"] },
			);
			return mock.stream(model, context, options);
		});
		await applyModelPreset(settings, session, "fast");
		// Keep the first turn deterministic; the fallback's explicit :auto must restore auto.
		session.setThinkingLevel(Effort.High);
		await session.prompt("test fallback");
		expect(requests).toEqual([
			{ model: "gpt-6.1-sol", tier: "priority" },
			{ model: "gpt-6.1-terra", tier: "priority" },
		]);
		expect(session.configuredThinkingLevel()).toBe("auto");
		expect(session.model?.id).toBe("gpt-6.1-terra");
	});
});
