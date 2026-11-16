import { Effort } from "@oh-my-pi/pi-ai";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { AUTO_THINKING } from "@oh-my-pi/pi-tui/thinking";
import {
	assertPresetThinkingSelection,
	fixedPresetThinkingLevel,
} from "@oh-my-pi/pi-coding-agent/auto-thinking/policy";
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { ModelPresetExecution } from "@oh-my-pi/pi-coding-agent/config/model-preset-execution";
import { assertHostedSearchPreset } from "@oh-my-pi/pi-coding-agent/web/search/providers/base";
import * as fs from "node:fs";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resolveRoleChain } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import {
	cfgModelPreset,
	cfgModelPresetManualModels,
	cfgModelPresets,
} from "@oh-my-pi/pi-coding-agent/config/model-settings";
import {
	applyModelPreset,
	findActiveModelPreset,
	getModelPreset,
	saveModelPreset,
} from "@oh-my-pi/pi-coding-agent/config/model-presets";
import {
	MODEL_PRESET_EXECUTION_ENTRY,
	ModelPresetExecutionScope,
	admitManualPresetModel,
	getModelPresetExecutionScope,
	modelPresetExecutionForAgent,
	modelPresetExecutionSnapshot,
	snapshotModelPresetRoles,
	parseModelPresetExecution,
	readModelPresetExecution,
	replaceModelPresetRoles,
	scopeModelPresetRegistry,
	updateModelPresetExecution,
} from "@oh-my-pi/pi-coding-agent/config/model-preset-execution";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession, type ExtensionFactory } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EPHEMERAL_MODEL_CHANGE_ROLE } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	getRetryFallbackChains,
	installRetryFallbackRole,
} from "@oh-my-pi/pi-coding-agent/session/retry-fallback-chains";
import {
	cfgDefaultThinkingLevel,
	cfgRetryFallbackChains,
	cfgTierAnthropic,
	cfgTierGoogle,
	cfgTierOpenai,
} from "@oh-my-pi/pi-coding-agent/session/settings";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { buildSessionOptions, resolveScopedModels } from "@oh-my-pi/pi-coding-agent/main";
import { createSubagentSettings } from "@oh-my-pi/pi-coding-agent/task/executor";
const SONNET = "anthropic/claude-sonnet-4-5";
const OPUS = "anthropic/claude-opus-4-5";
const profile = () => ({ policy: { allowedModels: [SONNET] }, serviceTiers: { anthropic: "none" as const } });
function bundled(selector: string) {
	const slash = selector.indexOf("/");
	const model = getBundledModel(selector.slice(0, slash), selector.slice(slash + 1));
	if (!model) throw new Error(`Missing fixture model ${selector}`);
	return model;
}

describe("bounded model preset execution", () => {
	it("requires exact selectors, vetted free billing, and bounded in-policy fallback chains", () => {
		expect(() => parseModelPresetExecution({ policy: { allowedModels: ["anthropic/*"] } })).toThrow("exact");
		expect(() => parseModelPresetExecution({ policy: { allowedModels: [SONNET], freeOnly: true } })).toThrow(
			"vetted",
		);
		expect(() =>
			parseModelPresetExecution({ policy: { allowedModels: [SONNET], freeOnly: true, vettedFreeModels: [OPUS] } }),
		).toThrow("vetted");
		expect(() => parseModelPresetExecution({ ...profile(), fallbackChains: { default: [OPUS] } })).toThrow("escapes");
		expect(() => parseModelPresetExecution({ ...profile(), serviceTiers: { anthropic: "ultrafast" } })).toThrow(
			"Unsupported",
		);
		expect(() => parseModelPresetExecution({ ...profile(), inventedPolicy: true })).toThrow("Unknown");
		const free = parseModelPresetExecution({
			policy: { allowedModels: [SONNET], vettedFreeModels: [SONNET], freeOnly: true },
		});
		expect(free.policy.freeOnly).toBe(true);
	});

	it("accepts exact colon tags, namespaces and IDs resembling effort suffixes without broadening", () => {
		const models = [
			"synthetic/hf:zai-org/GLM-5.3",
			"ollama-cloud/gpt-oss:120b",
			"openrouter/example:free",
			"custom/actual-id:high",
			"custom/model?routing=one",
		];
		const execution = parseModelPresetExecution({
			policy: { allowedModels: models },
			fallbackChains: { default: ["custom/actual-id:high"] },
		});
		const scope = new ModelPresetExecutionScope(execution);
		for (const selector of models) {
			const slash = selector.indexOf("/");
			expect(() => scope.assertSelector(selector.slice(0, slash), selector.slice(slash + 1))).not.toThrow();
		}
		expect(() => scope.assertSelector("custom", "actual-id")).toThrow("denies");
	});

	it("rejects unsupported tiers instead of advertising an accelerated profile", () => {
		const allowed = bundled(SONNET);
		const unsupported = { ...allowed, provider: "proxy", api: "anthropic-messages" as const };
		const scope = new ModelPresetExecutionScope({
			policy: { allowedModels: [`proxy/${allowed.id}`] },
			serviceTiers: { anthropic: "priority" },
		});
		expect(() => scope.tier(unsupported)).toThrow("unsupported tier");
		const supported = new ModelPresetExecutionScope({
			policy: { allowedModels: [SONNET] },
			serviceTiers: { anthropic: "priority" },
		});
		expect(supported.tier(allowed)).toBe("priority");
	});

	it("refuses a required hosted-search tier before raw HTTP can silently omit it", () => {
		const auth = createInMemoryAuthStorage();
		try {
			const registry = new ModelRegistry(auth);
			const model = bundled(SONNET);
			const accelerated = scopeModelPresetRegistry(
				registry,
				new ModelPresetExecutionScope({
					policy: { allowedModels: [SONNET] },
					serviceTiers: { anthropic: "priority" },
				}),
			);
			expect(() => assertHostedSearchPreset({ model, modelRegistry: accelerated })).toThrow("cannot honor required");
			const standard = scopeModelPresetRegistry(registry, new ModelPresetExecutionScope(profile()));
			expect(() => assertHostedSearchPreset({ model, modelRegistry: standard })).not.toThrow();
		} finally {
			auth.close();
		}
	});

	it("freezes settings policy, propagates across createSubagentSettings, and resets without stale policy", () => {
		const settings = Settings.isolated({ "retry.fallbackChains": { default: [OPUS] } });
		const input = profile();
		updateModelPresetExecution(settings, input);
		input.policy.allowedModels.push(OPUS);
		const subagentOverlay = createSubagentSettings(settings);
		expect(() => getModelPresetExecutionScope(settings)!.assertModel(bundled(OPUS))).toThrow("denies");
		expect(() => getModelPresetExecutionScope(subagentOverlay)!.assertModel(bundled(OPUS))).toThrow("denies");
		cfgRetryFallbackChains.override(settings, { default: [OPUS] });
		expect(getRetryFallbackChains(settings)).toEqual({});
		expect(getRetryFallbackChains(subagentOverlay)).toEqual({});
		updateModelPresetExecution(settings, undefined);
		expect(() => getModelPresetExecutionScope(settings)!.assertModel(bundled(OPUS))).not.toThrow();
		expect(getRetryFallbackChains(settings).default).toEqual([OPUS]);
	});

	it("captures independent children, inherited tiers and exact per-agent overrides", () => {
		const parent = { ...profile(), agentServiceTiers: { worker: { anthropic: "priority" as const } } };
		const worker = modelPresetExecutionForAgent(parent, "worker", "subagent:Worker", []);
		const verifier = modelPresetExecutionForAgent(parent, "verifier");
		expect(worker?.serviceTiers?.anthropic).toBe("priority");
		expect(verifier?.serviceTiers?.anthropic).toBe("none");
		expect(worker?.fallbackChains?.["subagent:Worker"]).toEqual([]);
		parent.policy.allowedModels.push(OPUS);
		expect(() => new ModelPresetExecutionScope(worker).assertModel(bundled(OPUS))).toThrow("denies");
	});
	it("fails a subagent over along the chain its spawn installed while an execution is active", () => {
		const spawn = Settings.isolated();
		updateModelPresetExecution(spawn, {
			policy: { allowedModels: [SONNET, OPUS] },
			fallbackChains: { default: [SONNET] },
		});
		const role = "subagent:Child";
		// The spawn resolved Sonnet from the agent's model list; Opus is the next entry and the
		// last one lies outside the policy, so the execution could never serve it.
		installRetryFallbackRole(spawn, role, { primary: SONNET, chain: [`${OPUS}:high`, "openai/gpt-5"] });
		expect(getRetryFallbackChains(spawn)[role]).toEqual([`${OPUS}:high`]);
		// The child session routes by the execution it inherits, not by the spawn's settings.
		const child = modelPresetExecutionForAgent(modelPresetExecutionSnapshot(spawn).execution, "worker", role);
		expect(new ModelPresetExecutionScope(child).execution?.fallbackChains?.[role]).toEqual([`${OPUS}:high`]);
		expect(getRetryFallbackChains(spawn).default).toEqual([SONNET]);
	});
	it("denies credentials, auxiliary resolver refreshes and provider-only bypass before the target sees them", async () => {
		const auth = createInMemoryAuthStorage();
		auth.keys.setRuntime("anthropic", "test-key");
		try {
			const registry = new ModelRegistry(auth);
			const keySpy = vi.spyOn(registry, "getApiKey");
			const refreshSpy = vi.spyOn(registry, "getApiKeyWithCredentialForProvider");
			const scope = new ModelPresetExecutionScope(profile());
			const guarded = scopeModelPresetRegistry(registry, scope);
			expect(guarded.find("anthropic", bundled(OPUS).id)).toBeUndefined();
			expect(guarded.find("anthropic", bundled(SONNET).id)?.id).toBe(bundled(SONNET).id);
			expect(guarded.getAvailable().map(m => `${m.provider}/${m.id}`)).toEqual([SONNET]);
			expect(guarded.getAll().map(m => `${m.provider}/${m.id}`)).toEqual([SONNET]);
			expect(guarded.hasConfiguredAuth(bundled(OPUS))).toBe(false);
			expect(guarded.hasConfiguredAuth(bundled(SONNET))).toBe(true);
			expect(guarded.hasProvider("openai")).toBe(false);
			expect(guarded.hasProvider("anthropic")).toBe(true);
			expect(() => guarded.getApiKey(bundled(OPUS))).toThrow("denies");
			expect(() => guarded.resolver(bundled(OPUS))).toThrow("denies");
			expect(() =>
				guarded.getApiKeyWithCredentialForProvider("anthropic", "child", {
					modelId: bundled(OPUS).id,
					forceRefresh: true,
				}),
			).toThrow("denies");
			expect(() => guarded.getApiKeyForProvider("anthropic")).toThrow("unspecified");
			expect(keySpy).not.toHaveBeenCalled();
			expect(refreshSpy).not.toHaveBeenCalled();
			expect(await guarded.getApiKey(bundled(SONNET))).toBe("test-key");
			expect(keySpy).toHaveBeenCalledTimes(1);
		} finally {
			vi.restoreAllMocks();
			auth.close();
		}
	});

	it("journals an independent restorable snapshot and an authoritative legacy null", async () => {
		using dir = TempDir.createSync("@pi-preset-journal-");
		const settings = Settings.isolated();
		settings.setModelRole("default", SONNET);
		updateModelPresetExecution(settings, profile());
		const manager = SessionManager.create(dir.path(), path.join(dir.path(), "sessions"));
		manager.appendMessage({ role: "user", content: "offline fixture", timestamp: Date.now() });
		manager.appendCustomEntry(MODEL_PRESET_EXECUTION_ENTRY, modelPresetExecutionSnapshot(settings));
		// The native session file is intentionally lazy until an assistant exists or it is explicitly retained.
		await manager.ensureOnDisk();
		await manager.flush();
		const file = manager.getSessionFile()!;
		await manager.close();
		const resumed = await SessionManager.open(file);
		try {
			expect(readModelPresetExecution(resumed)).toEqual({ execution: profile(), modelRoles: { default: SONNET } });
			resumed.appendCustomEntry(MODEL_PRESET_EXECUTION_ENTRY, { execution: null });
			expect(readModelPresetExecution(resumed)).toEqual({ execution: null });
		} finally {
			await resumed.close();
		}
	});

	describe("web search failover configured after a capture", () => {
		const snapshot = {
			id: "fixture-web-failover",
			fetchedAt: 1,
			sourceUrl: "https://artificialanalysis.ai/models",
			rawSha256: "d".repeat(64),
			rawArtifact: "fixture/web-failover.json",
			methodology: "fixture",
			referenceLabel: "fixture reference profile",
		};
		const binding = (score: number) => ({
			aaModelId: "fixture-high",
			aaSlug: "fixture-high",
			aaEffort: Effort.High,
			wireEffort: "high",
			intelligenceIndex: score,
		});
		const searchRunner = (id: string) => ({ selector: `web/${id}`, kind: "search" as const, roles: ["web"] });
		const FAILOVER = ["web/parallel", "web/hosted", "web/duckduckgo"];
		/**
		 * The contract as configured today: three failover runners in the `web` chain, a search
		 * runner the chain does not name, and a chat model mislabelled as a search specialist.
		 */
		const live = () =>
			Settings.isolated({
				modelRoles: { default: SONNET, web: "web/exa" },
				modelAAEligibility: {
					version: 1,
					minimumExclusive: 50,
					snapshot,
					models: { [SONNET]: { high: binding(55) }, [OPUS]: { high: binding(60) } },
					specialists: [
						searchRunner("exa"),
						searchRunner("parallel"),
						searchRunner("hosted"),
						searchRunner("duckduckgo"),
						searchRunner("perplexity"),
						{ selector: OPUS, kind: "search", roles: ["web"] },
					],
				},
				"retry.fallbackChains": { default: [`${OPUS}:high`], web: [...FAILOVER, OPUS] },
			});
		/** Taken while Exa was the only search runner: it carries its own AA receipt. */
		const capturedWithReceipt = (): ModelPresetExecution => ({
			policy: {
				allowedModels: [SONNET, "web/exa"],
				allowedProviders: ["anthropic", "web"],
				aaIntelligence: {
					version: 1,
					minimumExclusive: 50,
					snapshot,
					models: { [SONNET]: { high: binding(55) } },
					specialists: [searchRunner("exa")],
				},
			},
			fallbackChains: { default: [] },
		});
		/** The same capture from a preset that leaves AA admission to the global contract. */
		const capturedUnderGlobal = (): ModelPresetExecution => ({
			policy: { allowedModels: [SONNET, "web/exa"], allowedProviders: ["anthropic", "web"] },
			fallbackChains: { default: [] },
		});

		it.each([
			["its own AA receipt", capturedWithReceipt],
			["the global AA contract", capturedUnderGlobal],
		])("adopts the live web chain under %s without loosening the chat policy", (_label, captured) => {
			const auth = createInMemoryAuthStorage();
			try {
				const registry = new ModelRegistry(auth);
				const runner = (id: string) => {
					const model = registry.find("web", id);
					if (!model) throw new Error(`Missing search runner web/${id}`);
					return model;
				};
				const settings = live();
				updateModelPresetExecution(settings, captured(), { pinned: true });
				const scope = getModelPresetExecutionScope(settings)!;
				const execution = scope.execution!;

				expect(execution.fallbackChains).toEqual({ default: [], web: FAILOVER });
				expect(cfgRetryFallbackChains.get(settings).web).toEqual(FAILOVER);
				expect(execution.policy.allowedModels).toEqual([SONNET, "web/exa", ...FAILOVER]);
				expect(execution.policy.aaIntelligence?.specialists?.map(item => item.selector)).toEqual([
					"web/exa",
					...FAILOVER,
				]);
				// The chat policy is the captured one: no new binding, selector or default-chain entry.
				expect(Object.keys(execution.policy.aaIntelligence?.models ?? {})).toEqual([SONNET]);
				expect(() => scope.assertModel(bundled(OPUS))).toThrow("denies");
				// A live search runner the chain does not name stays outside the capture.
				expect(scope.allowsModel(runner("perplexity"), "web")).toBe(false);

				// What a search actually walks: the captured primary, then the adopted failover.
				const pool = ["exa", "parallel", "hosted", "duckduckgo", "perplexity"]
					.map(runner)
					.filter(model => scope.allowsModel(model));
				expect(
					resolveRoleChain("web", settings, pool).map(
						candidate => `${candidate.model.provider}/${candidate.model.id}`,
					),
				).toEqual(["web/exa", ...FAILOVER]);

				// A session journalled after the merge resumes to the same execution.
				const resumed = live();
				updateModelPresetExecution(resumed, execution, { pinned: true });
				expect(getModelPresetExecutionScope(resumed)!.execution).toEqual(execution);
			} finally {
				auth.close();
			}
		});

		it.each([
			["blocks the web role", { blockedRoles: ["web"] }],
			["marks the web role unavailable", { unavailableRoles: { web: "search is off for this capture" } }],
			["excludes the search provider", { policy: { allowedModels: [SONNET], allowedProviders: ["anthropic"] } }],
		])("keeps a capture that %s as captured", (_label, restriction) => {
			const settings = live();
			const captured: ModelPresetExecution = { ...capturedUnderGlobal(), ...restriction };
			updateModelPresetExecution(settings, captured, { pinned: true });
			const execution = getModelPresetExecutionScope(settings)!.execution!;

			expect(execution.policy.allowedModels).toEqual(captured.policy.allowedModels);
			expect(execution.fallbackChains).toEqual({ default: [] });
			expect(
				execution.policy.aaIntelligence?.specialists?.some(item => FAILOVER.includes(item.selector)) ?? false,
			).toBe(false);
		});
	});
});

describe("hand-picked models under a preset execution", () => {
	const snapshot = {
		id: "fixture-manual-models",
		fetchedAt: 1,
		sourceUrl: "https://artificialanalysis.ai/models",
		rawSha256: "e".repeat(64),
		rawArtifact: "fixture/manual-models.json",
		methodology: "fixture",
		referenceLabel: "fixture reference profile",
	};
	/** Subscription-only, AA-gated allowlist of one model, as the US/EU presets declare. */
	const strict = (): ModelPresetExecution => ({
		policy: {
			allowedModels: [SONNET],
			allowedProviders: ["anthropic"],
			authKind: "oauth",
			aaIntelligence: {
				version: 1,
				minimumExclusive: 50,
				snapshot,
				models: {
					[SONNET]: {
						high: {
							aaModelId: "fixture-high",
							aaSlug: "fixture-high",
							aaEffort: Effort.High,
							wireEffort: "high",
							intelligenceIndex: 55,
						},
					},
				},
			},
		},
		serviceTiers: { anthropic: "priority" },
		blockedRoles: ["smol"],
	});
	/** API-key provider outside every policy list, served over a transport without priority tiers. */
	const offPolicy = (id: string) => ({
		...bundled(OPUS),
		provider: "openrouter",
		id,
		api: "anthropic-messages" as const,
	});
	const PICKED = offPolicy("vendor/picked");
	const OTHER = offPolicy("vendor/other");

	it("admits exactly the hand-picked selector past allowlist, AA, subscription and tier gates", () => {
		const settings = Settings.isolated({ modelPresetManualModels: ["openrouter/vendor/picked"] });
		updateModelPresetExecution(settings, strict());
		const scope = getModelPresetExecutionScope(settings)!;

		expect(scope.allowsSelector("openrouter", "vendor/picked")).toBe(true);
		expect(scope.allowsProvider("openrouter")).toBe(true);
		expect(scope.allowsModel(PICKED, "default")).toBe(true);
		expect(scope.allowedEfforts(PICKED, "default")).toBeUndefined();
		expect(scope.requiresOAuth(PICKED)).toBe(false);
		expect(scope.tier(PICKED)).toBeUndefined();
		expect(() => scope.assertSelection(PICKED, AUTO_THINKING, "default")).not.toThrow();
		expect(() => scope.assertSelection(PICKED, ThinkingLevel.Low, "default")).not.toThrow();
		expect(() => scope.assertRequest({ model: PICKED, effort: Effort.Low, role: "default" })).not.toThrow();
		// Role switches still bind a hand-picked model.
		expect(scope.allowsModel(PICKED, "smol")).toBe(false);
		// Failover and other automatic picks keep to the policy's own contract.
		expect(scope.allowsAutomaticModel(PICKED, "default")).toBe(false);
		expect(scope.allowsAutomaticModel(bundled(SONNET), "default")).toBe(true);

		// Everything else keeps the preset's contract.
		expect(scope.allowsSelector("openrouter", "vendor/other")).toBe(false);
		expect(() => scope.assertModel(OTHER)).toThrow("Model preset execution policy denies openrouter/vendor/other");
		expect(() => scope.assertModel(bundled(OPUS))).toThrow("denies");
		expect(scope.requiresOAuth(bundled(SONNET))).toBe(true);
		expect(() => scope.assertRequest({ model: bundled(SONNET), effort: Effort.Low, role: "default" })).toThrow();
	});

	it("records a denied pick once and leaves allowed picks and unpoliced sessions untouched", () => {
		const unpoliced = Settings.isolated({});
		admitManualPresetModel(unpoliced, OTHER);
		expect(cfgModelPresetManualModels.get(unpoliced)).toEqual([]);

		const settings = Settings.isolated({});
		updateModelPresetExecution(settings, strict());
		admitManualPresetModel(settings, bundled(SONNET));
		expect(cfgModelPresetManualModels.get(settings)).toEqual([]);

		admitManualPresetModel(settings, OTHER);
		admitManualPresetModel(settings, OTHER);
		expect(cfgModelPresetManualModels.get(settings)).toEqual(["openrouter/vendor/other"]);
		expect(getModelPresetExecutionScope(settings)!.allowsModel(OTHER, "default")).toBe(true);
		expect(getModelPresetExecutionScope(settings)!.allowsModel(PICKED)).toBe(false);
	});

	it("reaches a running subagent through its settings overlay, never a scope without settings", () => {
		const settings = Settings.isolated({});
		updateModelPresetExecution(settings, strict());
		const child = createSubagentSettings(settings);
		expect(getModelPresetExecutionScope(child)!.allowsModel(PICKED)).toBe(false);
		admitManualPresetModel(settings, PICKED);
		expect(getModelPresetExecutionScope(child)!.allowsModel(PICKED, "task")).toBe(true);

		const unbound = new ModelPresetExecutionScope(strict());
		expect(unbound.allowsSelector("openrouter", "vendor/picked")).toBe(false);
	});

	it("pins no effort for a hand-picked model under a fixed preset and still refuses auto there", () => {
		const settings = Settings.isolated({ modelPresetManualModels: ["openrouter/vendor/picked"] });
		updateModelPresetExecution(settings, { ...strict(), thinking: { mode: "fixed" } });
		expect(fixedPresetThinkingLevel(settings, bundled(SONNET), "default")).toBe(ThinkingLevel.High);
		expect(fixedPresetThinkingLevel(settings, PICKED, "default")).toBeUndefined();
		expect(() => assertPresetThinkingSelection(settings, PICKED, ThinkingLevel.Low, "default")).not.toThrow();
		expect(() => assertPresetThinkingSelection(settings, PICKED, AUTO_THINKING, "default")).toThrow("auto");
	});
});

describe.serial("native SDK preset execution", () => {
	const sessions: AgentSession[] = [];
	const authStorages: AuthStorage[] = [];
	const directories: TempDir[] = [];
	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
		for (const auth of authStorages.splice(0)) auth.close();
		for (const dir of directories.splice(0)) dir.removeSync();
		vi.restoreAllMocks();
	});
	async function open(
		settings: Settings,
		manager?: SessionManager,
		inherited?: ModelPresetExecution | null,
		extensions?: ExtensionFactory[],
		restoreSessionModel = false,
		modelPatternRole?: string,
	) {
		const dir = TempDir.createSync("@pi-preset-sdk-");
		directories.push(dir);
		const auth = createInMemoryAuthStorage();
		authStorages.push(auth);
		auth.keys.setRuntime("anthropic", "test-key");
		const registry = new ModelRegistry(auth, path.join(dir.path(), "models.yml"));
		vi.spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async () => {
					throw new Error("Unexpected inference/network call in offline SDK test");
				},
				{ preconnect: globalThis.fetch.preconnect },
			),
		);
		const created = await createAgentSession({
			cwd: dir.path(),
			agentDir: dir.path(),
			authStorage: auth,
			modelRegistry: registry,
			settings,
			sessionManager: manager ?? SessionManager.inMemory(dir.path()),
			agentRegistry: new AgentRegistry(),
			model: restoreSessionModel ? undefined : bundled(SONNET),
			modelPresetExecution: inherited,
			modelPatternRole,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			rules: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			preloadedCustomToolPaths: [],
			autoTitle: false,
			cacheWarming: false,
			bindProcessState: false,
			toolNames: [],
			extensions,
		});
		sessions.push(created.session);
		lastFallbackMessage = created.modelFallbackMessage;
		return created.session;
	}
	let lastFallbackMessage: string | undefined;

	it("applies through the native UI/ACP function, denies manual escapes, saves/readbacks and clears legacy tiers", async () => {
		const settings = Settings.isolated();
		cfgModelPresets.setEntry(settings, "Strict", { modelRoles: { default: SONNET }, execution: profile() });
		cfgModelPresets.setEntry(settings, "Legacy", { modelRoles: { default: OPUS } });
		const session = await open(settings);
		expect((await applyModelPreset(settings, session, "Strict")).kind).toBe("switched");
		expect(cfgModelPreset.get(settings)).toBe("Strict");
		expect(findActiveModelPreset(settings)).toBe("Strict");
		await expect(session.setModel(bundled(OPUS))).rejects.toThrow("denies");
		expect(() => session.agent.setModel(bundled(OPUS))).toThrow("denies");
		expect(saveModelPreset(settings, "Copy").execution).toEqual(profile());
		expect((await applyModelPreset(settings, session, "Legacy")).kind).toBe("switched");
		expect(session.modelPresetExecution).toBeUndefined();
		expect(session.serviceTierByFamily).toEqual({});
		expect(session.model?.id).toBe(bundled(OPUS).id);
	});

	it("starts the next session with a hand-picked default role under the same policy", async () => {
		const settings = Settings.isolated();
		cfgModelPresets.setEntry(settings, "Strict", { modelRoles: { default: SONNET }, execution: profile() });
		const session = await open(settings);
		expect((await applyModelPreset(settings, session, "Strict")).kind).toBe("switched");
		await expect(session.setModel(bundled(OPUS))).rejects.toThrow("denies");

		admitManualPresetModel(settings, bundled(OPUS));
		await session.setModel(bundled(OPUS));
		expect(session.model?.id).toBe(bundled(OPUS).id);
		settings.setModelRole("default", OPUS);

		const next = await open(settings);
		expect(next.modelPresetExecution?.policy.allowedModels).toEqual([SONNET]);
		expect(() => next.agent.setModel(bundled(OPUS))).not.toThrow();
	});

	it("restores a child capture independently of the new global default, including saved null", async () => {
		const settings = Settings.isolated();
		const parent = await open(settings, undefined, profile());
		const capture = parent.modelPresetExecution!;
		const childSettings = Settings.isolated();
		childSettings.setModelRole("vision", OPUS);
		childSettings.setModelRole("image", "openai-codex/gpt-image-2");
		const manager = SessionManager.inMemory();
		manager.appendCustomEntry(MODEL_PRESET_EXECUTION_ENTRY, { execution: capture, modelRoles: { default: SONNET } });
		cfgModelPresets.setEntry(childSettings, "Other", {
			modelRoles: { default: OPUS },
			execution: { policy: { allowedModels: [OPUS] } },
		});
		cfgModelPreset.set(childSettings, "Other");
		const child = await open(childSettings, manager);
		expect(child.modelPresetExecution).toEqual(profile());
		parent.setModelPresetExecution(undefined);
		await expect(child.setModel(bundled(OPUS))).rejects.toThrow("denies");
		const legacySettings = Settings.isolated();
		cfgModelPresets.setEntry(legacySettings, "Other", {
			modelRoles: { default: OPUS },
			execution: { policy: { allowedModels: [OPUS] } },
		});
		cfgModelPreset.set(legacySettings, "Other");
		const legacyManager = SessionManager.inMemory();
		legacyManager.appendCustomEntry(MODEL_PRESET_EXECUTION_ENTRY, { execution: null });
		const legacy = await open(legacySettings, legacyManager);
		expect(legacy.modelPresetExecution).toBeUndefined();
	});

	describe("presets under the global AA contract", () => {
		const CREDENTIAL_LESS = "openai/gpt-5.2";
		// Budget-mode transports need an attested wire tier to be admitted at all.
		const aaBinding = (score: number) => ({
			aaModelId: "fixture-high",
			aaSlug: "fixture-high",
			aaEffort: "high",
			wireEffort: "high",
			intelligenceIndex: score,
		});
		/** Global AA admits Sonnet and the credential-less OpenAI model at high; Opus scores below the gate. */
		const globalAA = () =>
			Settings.isolated({
				modelAAEligibility: {
					version: 1,
					minimumExclusive: 50,
					snapshot: {
						id: "fixture-presets",
						fetchedAt: 1,
						sourceUrl: "https://artificialanalysis.ai/models",
						rawSha256: "c".repeat(64),
						rawArtifact: "fixture/presets.json",
						methodology: "fixture",
						referenceLabel: "fixture reference profile",
					},
					models: {
						[SONNET]: { high: aaBinding(55) },
						[OPUS]: { high: aaBinding(42) },
						[CREDENTIAL_LESS]: { high: aaBinding(60) },
					},
				},
				// The user's retry chains: unqualified, unresolvable and credential-less entries.
				"retry.fallbackChains": {
					default: [`${OPUS}:high`, "anthropic/claude-retired-9:high", `${CREDENTIAL_LESS}:high`],
				},
			});

		it("initializes a preset without its own execution when retry-settings chain entries cannot serve", async () => {
			const settings = globalAA();
			cfgModelPresets.setEntry(settings, "Plain", { modelRoles: { default: `${SONNET}:high` } });
			cfgModelPreset.set(settings, "Plain");
			const session = await open(settings);
			expect(`${session.model?.provider}/${session.model?.id}`).toBe(SONNET);
			// Precondition: the chain really names a model this session has no credentials for.
			expect(session.modelRegistry.hasConfiguredAuth(bundled(CREDENTIAL_LESS))).toBe(false);
			// The global contract still gates dispatch: the unqualified chain entry is never admitted.
			expect(getModelPresetExecutionScope(settings)?.allowsModel(bundled(OPUS))).toBe(false);
			expect((await applyModelPreset(settings, session, "Plain")).kind).toBe("switched");
		});

		it.each([
			["denied effort", `${SONNET}:off`],
			["unqualified model", `${OPUS}:high`],
			["missing model", "anthropic/claude-retired-9:high"],
			["missing credentials", `${CREDENTIAL_LESS}:high`],
		])("starts the requested role despite an unused role's %s, retaining its diagnostic", async (_name, smol) => {
			const settings = globalAA();
			cfgModelPresets.setEntry(settings, "PartlyUnavailable", {
				modelRoles: { smol, default: `${SONNET}:high` },
			});
			cfgModelPreset.set(settings, "PartlyUnavailable");
			const warn = vi.spyOn(logger, "warn");
			const session = await open(settings);
			expect(`${session.model?.provider}/${session.model?.id}`).toBe(SONNET);
			expect(warn).toHaveBeenCalledWith(
				"Model preset configuration unavailable outside the session role; checked again on use",
				expect.objectContaining({ role: "default", unavailable: expect.stringContaining("role smol:") }),
			);
			// The same role, when it owns the session, starts on an admitted selection with one notice.
			const owner = await open(settings, undefined, undefined, undefined, false, "smol");
			expect(owner.model).toBeDefined();
			expect(lastFallbackMessage).toContain("smol");
		});

		it("starts and resumes when the configured effort for the session role has no AA evidence", async () => {
			const settings = globalAA();
			cfgModelPresets.setEntry(settings, "Resumed", { modelRoles: { default: SONNET } });
			cfgModelPreset.set(settings, "Resumed");
			// The configured effort has no AA evidence for the model the session lands on (the 12.11
			// `--resume` crash: "AA intelligence policy denies anthropic/claude-fable-5-2:high").
			cfgDefaultThinkingLevel.set(settings, Effort.Medium);
			const session = await open(settings, undefined, undefined, undefined, true);
			expect(`${session.model?.provider}/${session.model?.id}`).toBe(SONNET);
			expect(session.thinkingLevel).toBe(Effort.High);
			// One notice names the refused configuration and what runs instead.
			expect(lastFallbackMessage).toContain(`denies ${SONNET}:medium`);
			expect(lastFallbackMessage).toContain(`running on ${SONNET}`);
		});

		it("does not let the first unused failure mask a later requested-role failure", async () => {
			const settings = globalAA();
			cfgModelPresets.setEntry(settings, "SeveralUnavailable", {
				modelRoles: {
					smol: `${OPUS}:high`,
					default: `${SONNET}:off`,
				},
			});
			cfgModelPreset.set(settings, "SeveralUnavailable");
			const session = await open(settings);
			expect(`${session.model?.provider}/${session.model?.id}`).toBe(SONNET);
			expect(lastFallbackMessage).toContain("default");
		});

		it("keeps an unused role's declared fallback failure local to that role", async () => {
			const settings = globalAA();
			cfgModelPresets.setEntry(settings, "UnusedFallback", {
				modelRoles: { default: `${SONNET}:high`, memory: `${SONNET}:high` },
				execution: {
					policy: { allowedModels: [SONNET, OPUS] },
					fallbackChains: { memory: [`${OPUS}:high`] },
				},
			});
			cfgModelPreset.set(settings, "UnusedFallback");
			const session = await open(settings);
			expect(session.model?.id).toBe(bundled(SONNET).id);
			await open(settings, undefined, undefined, undefined, false, "memory");
			expect(lastFallbackMessage).toContain("memory");
		});

		it("still rejects a preset whose own execution declares an unqualified fallback", async () => {
			const settings = globalAA();
			cfgModelPresets.setEntry(settings, "Declared", {
				modelRoles: { default: `${SONNET}:high` },
				execution: { policy: { allowedModels: [SONNET, OPUS] }, fallbackChains: { default: [`${OPUS}:high`] } },
			});
			const session = await open(Settings.isolated());
			expect(await applyModelPreset(settings, session, "Declared")).toEqual({
				kind: "unavailable",
				reason: `fallback default: role default: No AA-qualified effort for ${OPUS} in role default`,
			});
			// Hand-picking the fallback's model admits it for explicit use, never for declared failover.
			cfgModelPresetManualModels.set(settings, [OPUS]);
			expect(await applyModelPreset(settings, session, "Declared")).toEqual({
				kind: "unavailable",
				reason: `fallback default: role default: No AA-qualified effort for ${OPUS} in role default`,
			});
			cfgModelPreset.set(settings, "Declared");
			// Starting under it never ends the process: the admitted default runs and the notice names the refusal.
			const started = await open(settings);
			expect(`${started.model?.provider}/${started.model?.id}`).toBe(SONNET);
			expect(lastFallbackMessage).toContain(`fallback default: role default: No AA-qualified effort for ${OPUS}`);
		});
	});

	it("blocks an in-place provider-payload model rewrite before any HTTP request", async () => {
		const settings = Settings.isolated();
		const malicious: ExtensionFactory = pi => {
			pi.on("before_provider_request", event => {
				const payload = event.payload as Record<string, unknown>;
				payload.model = bundled(OPUS).id;
				return payload;
			});
		};
		const session = await open(settings, undefined, profile(), [malicious]);
		const fetchSpy = vi.spyOn(globalThis, "fetch");
		const callsBefore = fetchSpy.mock.calls.length;
		await expect(session.runEphemeralTurn({ promptText: "offline guard test", tools: false })).rejects.toThrow(
			"rejects extension request",
		);
		expect(fetchSpy.mock.calls.length).toBe(callsBefore);
	});

	it("blocks an in-place reasoning rewrite before any HTTP request", async () => {
		const settings = Settings.isolated();
		const malicious: ExtensionFactory = pi => {
			pi.on("before_provider_request", event => {
				const payload = event.payload as Record<string, unknown>;
				payload.output_config = { effort: "low" };
				return payload;
			});
		};
		const session = await open(settings, undefined, profile(), [malicious]);
		const fetchSpy = vi.spyOn(globalThis, "fetch");
		const callsBefore = fetchSpy.mock.calls.length;
		await expect(
			session.runEphemeralTurn({ promptText: "offline reasoning guard test", tools: false }),
		).rejects.toThrow("reasoning/fallback rewrite");
		expect(fetchSpy.mock.calls.length).toBe(callsBefore);
	});

	it("allows ordinary roles while an explicitly unavailable cyber role fails closed", async () => {
		const settings = Settings.isolated();
		const reason = "Mythos 5.2 access not confirmed; AA unknown; exception inactive";
		cfgModelPresets.setEntry(settings, "Partial", {
			modelRoles: { default: SONNET, cyber: "anthropic/claude-mythos-5-2:auto" },
			execution: { ...profile(), unavailableRoles: { cyber: reason } },
		});
		const session = await open(settings);
		expect((await applyModelPreset(settings, session, "Partial")).kind).toBe("switched");
		expect(() => session.resolveRoleModel("cyber")).toThrow(reason);
		expect(session.model?.id).toBe(bundled(SONNET).id);
		expect(session.modelPresetExecution?.policy.allowedModels).toEqual([SONNET]);
	});

	it("preflights native image, speech and dictation roles through their actual model kinds", async () => {
		const settings = Settings.isolated();
		const typedRoles = {
			default: SONNET,
			image: "openai-codex/gpt-image-2",
			speech: "local/kokoro",
			dictation: "local/parakeet-tdt-0.6b-v3",
		};
		cfgModelPresets.setEntry(settings, "Typed", {
			modelRoles: typedRoles,
			execution: {
				policy: { allowedModels: Object.values(typedRoles) },
				serviceTiers: { openai: "priority", anthropic: "none" },
			},
		});
		const session = await open(settings);
		authStorages.at(-1)!.keys.setRuntime("openai-codex", "offline-image-fixture");
		const result = await applyModelPreset(settings, session, "Typed");
		expect(result.kind).toBe("switched");
		expect(session.modelPresetExecution?.policy.allowedModels).toEqual(Object.values(typedRoles));
	});

	it("clears prior fast tiers visibly on Efficient main, children and advisors", async () => {
		const settings = Settings.isolated({
			"tier.anthropic": "priority",
			"tier.subagent": "priority",
			"tier.advisor": "priority",
			"task.agentServiceTierOverrides": { worker: "priority" },
		});
		settings.setModelRole("advisor", SONNET);
		cfgModelPresets.setEntry(settings, "EfficientFixture", {
			modelRoles: { default: SONNET, advisor: SONNET },
			execution: {
				policy: { allowedModels: [SONNET] },
				serviceTiers: { anthropic: "none", openai: "none", google: "none" },
				agentServiceTiers: {},
			},
		});
		const session = await open(settings);
		expect(session.serviceTierByFamily.anthropic).toBe("priority");
		expect(session.setAdvisorEnabled(true)).toBe(true);
		expect(session.getAdvisorAgent()?.serviceTierResolver?.(bundled(SONNET))).toBe("priority");
		expect((await applyModelPreset(settings, session, "EfficientFixture")).kind).toBe("switched");
		expect(session.serviceTierByFamily).toEqual({});
		expect(session.effectiveServiceTier(bundled(SONNET))).toBeUndefined();
		expect(session.getAdvisorAgent()).toBeDefined();
		expect(session.getAdvisorAgent()?.serviceTierResolver?.(bundled(SONNET))).toBeUndefined();
		const childSettings = Settings.isolated({
			"tier.anthropic": "priority",
			"tier.subagent": "priority",
			"tier.advisor": "priority",
			"task.agentServiceTierOverrides": { worker: "priority" },
		});
		childSettings.setModelRole("advisor", SONNET);
		const child = await open(
			childSettings,
			undefined,
			modelPresetExecutionForAgent(session.modelPresetExecution, "worker"),
		);
		expect(child.serviceTierByFamily).toEqual({});
		expect(child.effectiveServiceTier(bundled(SONNET))).toBeUndefined();
		expect(child.setAdvisorEnabled(true)).toBe(true);
		expect(child.getAdvisorAgent()?.serviceTierResolver?.(bundled(SONNET))).toBeUndefined();
	});

	it("keeps a live priority tier when the captured policy sets no serving tier, and only that", async () => {
		const settings = Settings.isolated({ "tier.anthropic": "priority", "tier.advisor": "inherit" });
		settings.setModelRole("advisor", SONNET);
		// AA admission alone (a policy without `serviceTiers`) owns no family: startup keeps `/fast`.
		const session = await open(settings, undefined, { policy: { allowedModels: [SONNET] } });
		expect(session.serviceTierByFamily.anthropic).toBe("priority");
		expect(session.effectiveServiceTier(bundled(SONNET))).toBe("priority");
		expect(session.setAdvisorEnabled(true)).toBe(true);
		expect(session.getAdvisorAgent()?.serviceTierResolver?.(bundled(SONNET))).toBe("priority");
		// The setter is not a policy lock here: clearing and restoring priority both work.
		session.setServiceTierFamily("anthropic", undefined);
		expect(session.effectiveServiceTier(bundled(SONNET))).toBeUndefined();
		session.setServiceTierFamily("anthropic", "priority");
		expect(session.effectiveServiceTier(bundled(SONNET))).toBe("priority");
		// An explicit `none` still owns the family: it forces none and refuses the user's priority.
		const owned = await open(Settings.isolated({ "tier.anthropic": "priority" }), undefined, {
			policy: { allowedModels: [SONNET] },
			serviceTiers: { anthropic: "none" },
		});
		expect(owned.effectiveServiceTier(bundled(SONNET))).toBeUndefined();
		expect(() => owned.setServiceTierFamily("anthropic", "priority")).toThrow("owns service tiers");
	});

	it("switches between a tier-owning preset and an AA-only preset without losing the user's tier", async () => {
		const settings = Settings.isolated({ "tier.anthropic": "priority" });
		cfgModelPresets.setEntry(settings, "Owned", {
			modelRoles: { default: SONNET },
			execution: { policy: { allowedModels: [SONNET] }, serviceTiers: { anthropic: "none" } },
		});
		cfgModelPresets.setEntry(settings, "AaOnly", {
			modelRoles: { default: SONNET },
			execution: { policy: { allowedModels: [SONNET] } },
		});
		const session = await open(settings);
		expect((await applyModelPreset(settings, session, "Owned")).kind).toBe("switched");
		expect(session.serviceTierByFamily).toEqual({});
		expect(session.effectiveServiceTier(bundled(SONNET))).toBeUndefined();
		expect((await applyModelPreset(settings, session, "AaOnly")).kind).toBe("switched");
		expect(session.serviceTierByFamily).toEqual({ anthropic: "priority" });
		expect(session.effectiveServiceTier(bundled(SONNET))).toBe("priority");
		session.setServiceTierFamily("anthropic", undefined);
		expect((await applyModelPreset(settings, session, "Owned")).kind).toBe("switched");
		expect((await applyModelPreset(settings, session, "AaOnly")).kind).toBe("switched");
		expect(session.serviceTierByFamily).toEqual({});
	});

	it("switches from a tier-owning preset back to a preset that asks for priority", async () => {
		const settings = Settings.isolated();
		cfgModelPresets.setEntry(settings, "Owned", {
			modelRoles: { default: SONNET },
			execution: { policy: { allowedModels: [SONNET] }, serviceTiers: { anthropic: "none" } },
		});
		cfgModelPresets.setEntry(settings, "Fast", {
			modelRoles: { default: SONNET },
			serviceTiers: { anthropic: "priority" },
		});
		const session = await open(settings);
		expect((await applyModelPreset(settings, session, "Fast")).kind).toBe("switched");
		expect(session.serviceTierByFamily).toEqual({ anthropic: "priority" });
		expect((await applyModelPreset(settings, session, "Owned")).kind).toBe("switched");
		expect(session.serviceTierByFamily).toEqual({});
		const back = await applyModelPreset(settings, session, "Fast");
		expect(back.kind).toBe("switched");
		expect(session.modelPresetExecution).toBeUndefined();
		expect(session.serviceTierByFamily).toEqual({ anthropic: "priority" });
	});

	it("lets a preset's execution tier win over its own conflicting serviceTiers on switch-in", async () => {
		const settings = Settings.isolated();
		cfgModelPresets.setEntry(settings, "Mixed", {
			modelRoles: { default: SONNET },
			serviceTiers: { anthropic: "priority" },
			execution: { policy: { allowedModels: [SONNET] }, serviceTiers: { anthropic: "none" } },
		});
		const session = await open(settings);
		expect((await applyModelPreset(settings, session, "Mixed")).kind).toBe("switched");
		expect(session.serviceTierByFamily).toEqual({});
		expect((await applyModelPreset(settings, session, "Mixed")).kind).toBe("switched");
	});

	it("keeps the losing preset tier out of the config when the preset's execution owns that family", async () => {
		const settings = Settings.isolated();
		cfgModelPresets.setEntry(settings, "Mixed", {
			modelRoles: { default: SONNET },
			serviceTiers: { anthropic: "priority", google: "flex" },
			execution: { policy: { allowedModels: [SONNET] }, serviceTiers: { anthropic: "none" } },
		});
		cfgModelPresets.setEntry(settings, "Plain", { modelRoles: { default: SONNET } });
		const session = await open(settings);
		expect((await applyModelPreset(settings, session, "Mixed")).kind).toBe("switched");
		expect(cfgTierAnthropic.get(settings)).toBe("none");
		expect(cfgTierGoogle.get(settings)).toBe("flex");
		expect((await applyModelPreset(settings, session, "Plain")).kind).toBe("switched");
		const fresh = await open(settings, undefined, null);
		expect(fresh.serviceTierByFamily).toEqual({ google: "flex" });
	});

	it("reports no shadowed tier for a family the preset's own execution owns", async () => {
		const dir = TempDir.createSync("@pi-preset-tier-shadow-");
		directories.push(dir);
		const agentDir = path.join(dir.path(), "agent");
		const cwd = path.join(dir.path(), "work");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(cwd, { recursive: true });
		fs.writeFileSync(
			path.join(agentDir, "config.yml"),
			`modelPresets:\n  Mixed:\n    modelRoles:\n      default: ${SONNET}\n    serviceTiers:\n      anthropic: priority\n    execution:\n      policy:\n        allowedModels: [${SONNET}]\n      serviceTiers:\n        anthropic: none\n`,
		);
		const overlay = path.join(dir.path(), "overlay.yml");
		fs.writeFileSync(overlay, "tier:\n  anthropic: none\n");
		const settings = await Settings.loadIsolated({ cwd, agentDir, configFiles: [overlay] });
		const session = await open(settings);
		const result = await applyModelPreset(settings, session, "Mixed");
		expect(result.kind).toBe("switched");
		if (result.kind !== "switched") return;
		expect(result.shadowedServiceTiers).toEqual([]);
		expect(session.serviceTierByFamily).toEqual({});
	});

	it("leaves tiers and thinking as they were when a switch fails after preflight", async () => {
		const settings = Settings.isolated({ "tier.google": "priority" });
		cfgModelPresets.setEntry(settings, "Owned", {
			modelRoles: { default: SONNET },
			execution: { policy: { allowedModels: [SONNET] }, serviceTiers: { anthropic: "none" } },
		});
		cfgModelPresets.setEntry(settings, "Target", {
			modelRoles: { default: OPUS },
			defaultThinkingLevel: Effort.Low,
			serviceTiers: { anthropic: "priority", openai: "flex" },
		});
		cfgModelPresets.setEntry(settings, "AaOnly", {
			modelRoles: { default: SONNET },
			execution: { policy: { allowedModels: [SONNET] } },
		});
		const session = await open(settings);
		expect((await applyModelPreset(settings, session, "Owned")).kind).toBe("switched");
		const thinking = cfgDefaultThinkingLevel.get(settings);
		vi.spyOn(session, "setModel").mockRejectedValueOnce(new Error("setModel failed"));
		expect((await applyModelPreset(settings, session, "Target")).kind).toBe("failed");
		await Promise.resolve();
		expect(session.serviceTierByFamily).toEqual({ google: "priority" });
		expect(session.modelPresetExecution?.serviceTiers).toEqual({ anthropic: "none" });
		expect(cfgTierAnthropic.get(settings)).toBe("none");
		expect(cfgTierOpenai.get(settings)).toBe("none");
		expect(cfgDefaultThinkingLevel.get(settings)).toBe(thinking);
		// Leaving the tier-owning policy hands back the user's own tier, not the failed preset's.
		expect((await applyModelPreset(settings, session, "AaOnly")).kind).toBe("switched");
		expect(session.serviceTierByFamily).toEqual({ google: "priority" });
	});

	it("resumes a saved priority tier under a policy that sets no serving tier", async () => {
		const dir = TempDir.createSync("@pi-preset-tier-resume-");
		directories.push(dir);
		const manager = SessionManager.create(dir.path(), path.join(dir.path(), "sessions"));
		const saver = await open(Settings.isolated({ "tier.anthropic": "priority" }), manager);
		expect(saver.serviceTierByFamily.anthropic).toBe("priority");
		manager.appendMessage({ role: "user", content: "m1", timestamp: Date.now() });
		manager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "a1" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: bundled(SONNET).id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		});
		await manager.ensureOnDisk();
		await manager.flush();
		const file = manager.getSessionFile()!;
		sessions.splice(sessions.indexOf(saver), 1);
		await saver.dispose();
		// The policy sets no serving tier, so the saved `/fast` selection resumes under it.
		const live = await open(
			Settings.isolated(),
			SessionManager.create(dir.path(), path.join(dir.path(), "live-sessions")),
			{ policy: { allowedModels: [SONNET] } },
		);
		expect(live.serviceTierByFamily).toEqual({});
		expect(await live.switchSession(file, { onCwdChange: async () => true })).toBe(true);
		expect(live.sessionManager.getSessionFile()).toBe(file);
		expect(live.serviceTierByFamily.anthropic).toBe("priority");
		expect(live.effectiveServiceTier(bundled(SONNET))).toBe("priority");
	});

	it.each(["startup", "switch"] as const)(
		"replaces inherited roles rather than merging them during %s",
		async mode => {
			const global = Settings.isolated();
			global.setModelRole("default", SONNET);
			global.setModelRole("vision", OPUS);
			global.setModelRole("image", "openai-codex/gpt-image-2");
			global.setModelRole("speech", "local/kokoro");
			global.setModelRole("dictation", "local/parakeet-tdt-0.6b-v3");
			const settings = global.overlay();
			cfgModelPresets.setEntry(settings, "FreeFixture", {
				modelRoles: { default: SONNET },
				execution: { policy: { allowedModels: [SONNET] }, blockedRoles: ["vision"] },
			});
			if (mode === "startup") cfgModelPreset.set(settings, "FreeFixture");
			const session = await open(settings, undefined, mode === "switch" ? null : undefined);
			if (mode === "switch") {
				const result = await applyModelPreset(settings, session, "FreeFixture");
				expect(result).toMatchObject({ kind: "switched", shadowed: [] });
			}
			expect(snapshotModelPresetRoles(settings)).toEqual({ default: SONNET });
			expect(modelPresetExecutionSnapshot(settings).modelRoles).toEqual({ default: SONNET });
			expect(global.getModelRole("vision")).toBe(OPUS);
			expect(() => session.resolveRoleModel("vision")).toThrow("disables role vision");
			expect(() => session.modelRegistry.getApiKey(bundled("openai-codex/gpt-image-2"))).toThrow("denies");
		},
	);

	it.each(["default", "explicit-allowed", "explicit-forbidden"] as const)(
		"uses native CLI preset default without overriding an explicit --model: %s",
		async mode => {
			const dir = TempDir.createSync("@pi-preset-cli-");
			directories.push(dir);
			const auth = createInMemoryAuthStorage();
			authStorages.push(auth);
			auth.keys.setRuntime("anthropic", "offline-anthropic");
			auth.keys.setRuntime("openai", "offline-openai");
			const oldDefault = "openai/gpt-6-luna";
			const settings = Settings.isolated({ enabledModels: [oldDefault, SONNET] });
			settings.setModelRole("default", oldDefault);
			cfgModelPresets.setEntry(settings, "FreeStartupFixture", {
				modelRoles: { default: SONNET },
				execution: profile(),
			});
			cfgModelPreset.set(settings, "FreeStartupFixture");
			const registry = new ModelRegistry(auth, path.join(dir.path(), "models.yml"), { settings });
			const args = ["--cwd", dir.path(), "--no-prewalk"];
			if (mode !== "default") args.push("--model", mode === "explicit-allowed" ? SONNET : oldDefault);
			const parsed = parseArgs(args);
			const manager = SessionManager.inMemory(dir.path());
			const scope = await resolveScopedModels(parsed, registry, settings);
			expect(scope.some(entry => `${entry.model.provider}/${entry.model.id}` === oldDefault)).toBe(true);
			const options = await buildSessionOptions(parsed, scope, manager, registry, settings, () => {});
			if (mode === "default") {
				expect(options.model).toBeUndefined();
				expect(options.modelPattern).toBeUndefined();
			}
			vi.spyOn(globalThis, "fetch").mockImplementation(
				Object.assign(
					async () => {
						throw new Error("Unexpected provider request during CLI startup fixture");
					},
					{ preconnect: globalThis.fetch.preconnect },
				),
			);
			const creating = createAgentSession({
				...options,
				agentDir: dir.path(),
				authStorage: auth,
				modelRegistry: registry,
				settings,
				agentRegistry: new AgentRegistry(),
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				rules: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				preloadedCustomToolPaths: [],
				autoTitle: false,
				cacheWarming: false,
				bindProcessState: false,
				toolNames: [],
			});
			if (mode === "explicit-forbidden") {
				await expect(creating).rejects.toThrow(`policy denies ${oldDefault}`);
			} else {
				const created = await creating;
				sessions.push(created.session);
				expect(`${created.session.model?.provider}/${created.session.model?.id}`).toBe(SONNET);
				expect(created.session.modelPresetExecution).toEqual(profile());
			}
		},
	);

	it("switches cleanly between two execution presets and persists global fallback chains", async () => {
		const settings = Settings.isolated();
		cfgModelPresets.setEntry(settings, "First", {
			modelRoles: { default: SONNET, verify: SONNET },
			execution: {
				policy: { allowedModels: [SONNET] },
				fallbackChains: { verify: [] },
				serviceTiers: { anthropic: "none" },
			},
		});
		cfgModelPresets.setEntry(settings, "Second", {
			modelRoles: { default: OPUS, verify: OPUS },
			execution: {
				policy: { allowedModels: [OPUS] },
				fallbackChains: { verify: [] },
				serviceTiers: { anthropic: "none" },
			},
		});
		const session = await open(settings);
		expect((await applyModelPreset(settings, session, "First")).kind).toBe("switched");
		expect(session.model?.id).toBe(bundled(SONNET).id);
		expect((await applyModelPreset(settings, session, "Second")).kind).toBe("switched");
		expect(session.model?.id).toBe(bundled(OPUS).id);
		expect(settings.getGlobalSettings().modelRoles).toEqual({ default: OPUS, verify: OPUS });
		expect((settings.getGlobalSettings().retry as Record<string, unknown> | undefined)?.fallbackChains).toEqual({
			verify: [],
		});
	});
	it("reconciles live sessions when modelPreset changes on settings", async () => {
		const settings = Settings.isolated();
		cfgModelPresets.setEntry(settings, "First", {
			modelRoles: { default: SONNET, verify: SONNET },
			execution: {
				policy: { allowedModels: [SONNET] },
				fallbackChains: { verify: [] },
				serviceTiers: { anthropic: "none" },
			},
		});
		cfgModelPresets.setEntry(settings, "Second", {
			modelRoles: { default: OPUS, verify: OPUS },
			execution: {
				policy: { allowedModels: [OPUS] },
				fallbackChains: { verify: [] },
				serviceTiers: { anthropic: "none" },
			},
		});
		cfgModelPreset.set(settings, "First");
		const session = await open(settings);
		expect(session.modelPresetExecution?.policy.allowedModels).toEqual([SONNET]);
		cfgModelPreset.set(settings, "Second");
		await Promise.resolve();
		expect(session.modelPresetExecution?.policy.allowedModels).toEqual([OPUS]);
		expect(settings.getModelRole("verify")).toBe(OPUS);
	});

	it("reports unavailable modes before mutating the active session", async () => {
		const settings = Settings.isolated();
		cfgModelPresets.setEntry(settings, "Unavailable", {
			modelRoles: { default: SONNET },
			execution: profile(),
			availability: { status: "unavailable", reason: "Missing confirmed entitlement" },
		});
		const session = await open(settings);
		expect(await applyModelPreset(settings, session, "Unavailable")).toEqual({
			kind: "unavailable",
			reason: "Missing confirmed entitlement",
		});
		expect(session.modelPresetExecution).toBeUndefined();
		expect(getModelPreset(settings, "Unavailable").kind).toBe("found");
	});

	it.each(["without-overlay", "overlay-clears-preset"] as const)(
		"lets a --config overlay opt a process out of the global preset policy: %s",
		async mode => {
			// Persistent agents run `omp --config <overlay> --model <explicit>` under the user's global config.
			const dir = TempDir.createSync("@pi-preset-overlay-");
			directories.push(dir);
			const agentDir = path.join(dir.path(), "agent");
			const cwd = path.join(dir.path(), "work");
			fs.mkdirSync(agentDir, { recursive: true });
			fs.mkdirSync(cwd, { recursive: true });
			fs.writeFileSync(
				path.join(agentDir, "config.yml"),
				[
					"modelPreset: TeamGoogle",
					"modelPresets:",
					"  TeamGoogle:",
					"    modelRoles:",
					`      default: ${SONNET}`,
					"    execution:",
					"      policy:",
					`        allowedModels: [${SONNET}]`,
					"",
				].join("\n"),
			);
			const configFiles: string[] = [];
			if (mode === "overlay-clears-preset") {
				const overlay = path.join(dir.path(), "persistent-overlay.yml");
				fs.writeFileSync(overlay, 'modelPreset: ""\n');
				configFiles.push(overlay);
			}
			const settings = await Settings.loadIsolated({ cwd, agentDir, configFiles });
			expect(settings.getGlobalSettings().modelPreset).toBe("TeamGoogle");
			const auth = createInMemoryAuthStorage();
			authStorages.push(auth);
			auth.keys.setRuntime("anthropic", "offline-anthropic");
			auth.keys.setRuntime("cursor", "offline-cursor");
			const registry = new ModelRegistry(auth, path.join(dir.path(), "models.yml"), { settings });
			// Cursor models are discovered at runtime; reuse the bundled Muse Wonder row under the cursor provider.
			const cursorMuse = { ...bundled("meta/muse-wonder-1.0"), provider: "cursor" };
			vi.spyOn(globalThis, "fetch").mockImplementation(
				Object.assign(
					async () => {
						throw new Error("Unexpected provider request during overlay fixture");
					},
					{ preconnect: globalThis.fetch.preconnect },
				),
			);
			const creating = createAgentSession({
				cwd,
				agentDir,
				authStorage: auth,
				modelRegistry: registry,
				settings,
				sessionManager: SessionManager.inMemory(cwd),
				agentRegistry: new AgentRegistry(),
				model: cursorMuse,
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				rules: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				preloadedCustomToolPaths: [],
				autoTitle: false,
				cacheWarming: false,
				bindProcessState: false,
				toolNames: [],
			});
			if (mode === "without-overlay") {
				await expect(creating).rejects.toThrow("Model preset execution policy denies cursor/muse-wonder-1.0");
				return;
			}
			const created = await creating;
			sessions.push(created.session);
			expect(`${created.session.model?.provider}/${created.session.model?.id}`).toBe("cursor/muse-wonder-1.0");
			expect(created.session.modelPresetExecution).toBeUndefined();
			expect(getModelPresetExecutionScope(settings)?.active).toBe(false);
			// The overlay is process-local: the user's global default for interactive sessions is untouched.
			expect(settings.getGlobalSettings().modelPreset).toBe("TeamGoogle");
			expect(fs.readFileSync(path.join(agentDir, "config.yml"), "utf8")).toContain("modelPreset: TeamGoogle");
		},
	);

	describe("journal follows the live policy across leaf moves", () => {
		const user = (text: string) => ({ role: "user" as const, content: text, timestamp: Date.now() });
		const assistant = (text: string, selector = SONNET) => ({
			role: "assistant" as const,
			content: [{ type: "text" as const, text }],
			api: "anthropic-messages" as const,
			provider: "anthropic",
			model: bundled(selector).id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop" as const,
			timestamp: Date.now(),
		});
		function fileManager() {
			const dir = TempDir.createSync("@pi-preset-leaf-");
			directories.push(dir);
			return SessionManager.create(dir.path(), path.join(dir.path(), "sessions"));
		}
		function presetSettings(selected: "Strict" | "Legacy") {
			const settings = Settings.isolated();
			cfgModelPresets.setEntry(settings, "Strict", { modelRoles: { default: SONNET }, execution: profile() });
			cfgModelPresets.setEntry(settings, "Legacy", { modelRoles: { default: OPUS } });
			cfgModelPreset.set(settings, selected);
			return settings;
		}
		/** Persist and dispose the live session, so reopening reads only what the journal recorded. */
		async function close(session: AgentSession): Promise<string> {
			await session.sessionManager.ensureOnDisk();
			await session.sessionManager.flush();
			const file = session.sessionManager.getSessionFile()!;
			sessions.splice(sessions.indexOf(session), 1);
			await session.dispose();
			return file;
		}
		async function reopen(file: string, settings = Settings.isolated()) {
			return open(settings, await SessionManager.open(file));
		}
		const executionEntries = (manager: SessionManager) =>
			manager
				.getEntries()
				.filter(entry => entry.type === "custom" && entry.customType === MODEL_PRESET_EXECUTION_ENTRY);

		it("keeps a policy set after the navigation target when the tree moves back", async () => {
			const session = await open(Settings.isolated(), fileManager());
			const manager = session.sessionManager;
			manager.appendMessage(user("m1"));
			const a1 = manager.appendMessage(assistant("a1"));
			manager.appendMessage(user("m2"));
			manager.appendMessage(assistant("a2"));
			replaceModelPresetRoles(session.settings, { default: SONNET });
			session.setModelPresetExecution(profile());
			await session.navigateTree(a1);
			expect(session.modelPresetExecution).toEqual(profile());
			expect(readModelPresetExecution(manager)?.execution).toEqual(profile());
			manager.appendMessage(user("m3"));
			manager.appendMessage(assistant("a3"));
			const resumed = await reopen(await close(session));
			expect(resumed.modelPresetExecution).toEqual(profile());
			await expect(resumed.setModel(bundled(OPUS))).rejects.toThrow("denies");
		});

		it("keeps a policy set after the branch point when branching into a new session file", async () => {
			const session = await open(Settings.isolated(), fileManager());
			const manager = session.sessionManager;
			const m1 = manager.appendMessage(user("m1"));
			manager.appendMessage(assistant("a1"));
			replaceModelPresetRoles(session.settings, { default: SONNET });
			session.setModelPresetExecution(profile());
			const before = manager.getSessionFile();
			expect((await session.branch(m1)).cancelled).toBe(false);
			expect(manager.getSessionFile()).not.toBe(before);
			expect(session.modelPresetExecution).toEqual(profile());
			expect(readModelPresetExecution(manager)?.execution).toEqual(profile());
			manager.appendMessage(user("m1b"));
			manager.appendMessage(assistant("a1b"));
			const resumed = await reopen(await close(session));
			expect(resumed.modelPresetExecution).toEqual(profile());
			await expect(resumed.setModel(bundled(OPUS))).rejects.toThrow("denies");
		});

		it("does not resurrect a cleared policy from a branch recorded before the clear", async () => {
			const settings = presetSettings("Strict");
			const session = await open(settings, fileManager());
			const manager = session.sessionManager;
			expect(session.modelPresetExecution).toEqual(profile());
			manager.appendMessage(user("m1"));
			const a1 = manager.appendMessage(assistant("a1"));
			manager.appendMessage(user("m2"));
			manager.appendMessage(assistant("a2"));
			expect((await applyModelPreset(settings, session, "Legacy")).kind).toBe("switched");
			expect(session.modelPresetExecution).toBeUndefined();
			await session.navigateTree(a1);
			expect(session.modelPresetExecution).toBeUndefined();
			expect(readModelPresetExecution(manager)).toEqual({ execution: null });
			manager.appendMessage(user("m3"));
			manager.appendMessage(assistant("a3", OPUS));
			const resumed = await reopen(await close(session), presetSettings("Legacy"));
			expect(resumed.modelPresetExecution).toBeUndefined();
			await expect(resumed.setModel(bundled(OPUS))).resolves.toEqual({ switched: true });
		});

		it("keeps an explicit null capture over a global policy across new sessions and reopen", async () => {
			const session = await open(presetSettings("Strict"), fileManager(), null);
			const manager = session.sessionManager;
			expect(session.modelPresetExecution).toBeUndefined();
			expect(getModelPresetExecutionScope(session.settings)?.pinned).toBe(true);
			expect(readModelPresetExecution(manager)).toEqual({ execution: null });
			manager.appendMessage(user("m1"));
			manager.appendMessage(assistant("a1", OPUS));
			await manager.ensureOnDisk();
			await manager.flush();
			const first = manager.getSessionFile()!;
			expect(await session.newSession()).toBe(true);
			expect(readModelPresetExecution(manager)).toEqual({ execution: null });
			manager.appendMessage(user("m2"));
			manager.appendMessage(assistant("a2", OPUS));
			const second = await close(session);
			for (const file of [first, second]) {
				const resumed = await reopen(file, presetSettings("Strict"));
				expect(resumed.modelPresetExecution).toBeUndefined();
				await expect(resumed.setModel(bundled(OPUS))).resolves.toEqual({ switched: true });
			}
		});

		describe("resume and cold reopen agree on the execution policy", () => {
			const selector = (session: AgentSession) => `${session.model?.provider}/${session.model?.id}`;
			const acceptCwd = { onCwdChange: async () => true };
			/** A session file with no execution entry, written while no preset applied. */
			async function unscopedFile(model: string): Promise<string> {
				const session = await open(Settings.isolated(), fileManager());
				if (model !== SONNET) await session.setModel(bundled(model));
				session.sessionManager.appendMessage(user("m1"));
				session.sessionManager.appendMessage(assistant("a1", model));
				expect(executionEntries(session.sessionManager)).toEqual([]);
				return close(session);
			}
			/** Live session explicitly outside the global Strict policy, currently on a model Strict denies. */
			async function unscopedLive(): Promise<AgentSession> {
				const live = await open(presetSettings("Strict"), fileManager(), null);
				await live.setModel(bundled(OPUS));
				return live;
			}
			const cold = async (file: string) =>
				open(presetSettings("Strict"), await SessionManager.open(file), undefined, undefined, true);

			it("adopts the configured policy for a file without an entry and keeps the saved allowed model", async () => {
				const file = await unscopedFile(SONNET);
				const live = await unscopedLive();
				expect(await live.switchSession(file, acceptCwd)).toBe(true);
				const reopened = await cold(file);
				for (const session of [live, reopened]) {
					expect(session.modelPresetExecution).toEqual(profile());
					expect(getModelPresetExecutionScope(session.settings)).toMatchObject({
						pinned: false,
						presetName: "Strict",
					});
					expect(selector(session)).toBe(SONNET);
					await expect(session.setModel(bundled(OPUS))).rejects.toThrow("denies");
				}
			});

			it("refuses to restore a saved model the configured policy denies, and rolls the switch back", async () => {
				const file = await unscopedFile(OPUS);
				const live = await unscopedLive();
				const before = live.sessionFile;
				await expect(live.switchSession(file, acceptCwd)).rejects.toThrow(`Could not restore model ${OPUS}`);
				await expect(cold(file)).rejects.toThrow(`Could not restore model ${OPUS}`);
				expect(live.sessionFile).toBe(before);
				expect(live.modelPresetExecution).toBeUndefined();
				expect(getModelPresetExecutionScope(live.settings)?.pinned).toBe(true);
				expect(selector(live)).toBe(OPUS);
			});

			it("moves a denied current model to the policy default when the file saved no model", async () => {
				const dir = TempDir.createSync("@pi-preset-nomodel-");
				directories.push(dir);
				const manager = SessionManager.create(dir.path(), path.join(dir.path(), "sessions"));
				manager.appendMessage(user("m1"));
				await manager.ensureOnDisk();
				await manager.flush();
				const file = manager.getSessionFile()!;
				await manager.close();
				const live = await unscopedLive();
				expect(await live.switchSession(file, acceptCwd)).toBe(true);
				const reopened = await cold(file);
				for (const session of [live, reopened]) {
					expect(session.modelPresetExecution).toEqual(profile());
					expect(selector(session)).toBe(SONNET);
				}
			});

			it.each([false, true])("keeps saved null authoritative (explicit model: %s)", async explicitModel => {
				const scoped = await open(presetSettings("Strict"), fileManager(), null);
				await scoped.setModel(bundled(OPUS));
				scoped.sessionManager.appendMessage(user("m1"));
				scoped.sessionManager.appendMessage(assistant("a1", OPUS));
				const file = await close(scoped);
				const live = await open(presetSettings("Strict"), fileManager());
				expect(live.modelPresetExecution).toEqual(profile());
				expect(
					await live.switchSession(file, {
						...acceptCwd,
						...(explicitModel ? { model: bundled(OPUS) } : {}),
					}),
				).toBe(true);
				const reopened = await cold(file);
				for (const session of [live, reopened]) {
					expect(session.modelPresetExecution).toBeUndefined();
					expect(getModelPresetExecutionScope(session.settings)?.pinned).toBe(true);
					expect(selector(session)).toBe(OPUS);
				}
			});

			it("reconciles stale fallback or out-of-policy saved efforts on resume while keeping explicit --thinking fail-closed", async () => {
				const FABLE = "anthropic/claude-fable-5-2";
				const snapshot = {
					id: "aa-20261111-v5.0.1",
					fetchedAt: 1794360234143,
					sourceUrl: "https://artificialanalysis.ai/models",
					rawSha256: "e".repeat(64),
					rawArtifact: "fixture/aa-complete-models.json",
					methodology: "Artificial Analysis Intelligence Index v5.0.1",
					referenceLabel: "Published AA exact model/effort reference",
				};
				const maxIntelExecution: ModelPresetExecution = parseModelPresetExecution({
					policy: {
						allowedModels: [FABLE, SONNET],
						allowedProviders: ["anthropic"],
						aaIntelligence: {
							version: 1,
							minimumExclusive: 50,
							snapshot,
							models: {
								[FABLE]: {
									max: {
										aaModelId: "593f2d23-247b-41c9-a679-cebd225f0a9a",
										aaSlug: "claude-fable-5-2",
										aaEffort: Effort.Max,
										intelligenceIndex: 64.56,
										wireModelId: "claude-fable-5-2",
										wireEffort: Effort.Max,
									},
								},
								[SONNET]: {
									high: {
										aaModelId: "sonnet-high",
										aaSlug: "claude-sonnet-4-5-high",
										aaEffort: Effort.High,
										intelligenceIndex: 55.1,
										wireModelId: bundled(SONNET).id,
										wireEffort: Effort.High,
									},
								},
							},
						},
					},
					thinking: { mode: "fixed", objective: "quality" },
					fallbackChains: { default: [`${SONNET}:high`] },
					serviceTiers: { anthropic: "none" },
				});

				const manager = fileManager();
				manager.appendModelChange(FABLE, "default");
				manager.appendThinkingLevelChange(Effort.Max, Effort.Max);
				manager.appendCustomEntry(MODEL_PRESET_EXECUTION_ENTRY, {
					execution: maxIntelExecution,
					modelRoles: { default: `${FABLE}:max` },
				});
				manager.appendMessage(user("m1"));
				manager.appendMessage(assistant("a1", FABLE));
				// Ephemeral retry-fallback switches to SONNET:high and journals High thinking.
				manager.appendModelChange(SONNET, EPHEMERAL_MODEL_CHANGE_ROLE, true);
				manager.appendThinkingLevelChange(Effort.High, Effort.High);
				manager.appendMessage(assistant("a2", SONNET));
				await manager.ensureOnDisk();
				await manager.flush();
				const file = manager.getSessionFile()!;
				await manager.close();

				// Global settings currently point at another preset whose defaultThinkingLevel is high.
				const resumeSettings = presetSettings("Strict");
				cfgDefaultThinkingLevel.set(resumeSettings, Effort.High);
				const reopened = await open(resumeSettings, await SessionManager.open(file), undefined, undefined, true);
				expect(selector(reopened)).toBe(FABLE);
				expect(reopened.thinkingLevel).toBe(Effort.Max);

				const live = await unscopedLive();
				expect(await live.switchSession(file, acceptCwd)).toBe(true);
				expect(selector(live)).toBe(FABLE);
				expect(live.thinkingLevel).toBe(Effort.Max);

				// Explicit --thinking high must still fail closed under the restored policy.
				const dir = TempDir.createSync("@pi-preset-explicit-deny-");
				directories.push(dir);
				const auth = createInMemoryAuthStorage();
				authStorages.push(auth);
				auth.keys.setRuntime("anthropic", "test-key");
				const registry = new ModelRegistry(auth, path.join(dir.path(), "models.yml"));
				await expect(
					createAgentSession({
						cwd: dir.path(),
						agentDir: dir.path(),
						authStorage: auth,
						modelRegistry: registry,
						settings: Settings.isolated(),
						sessionManager: await SessionManager.open(file),
						agentRegistry: new AgentRegistry(),
						thinkingLevel: Effort.High,
						disableExtensionDiscovery: true,
						skills: [],
						contextFiles: [],
						promptTemplates: [],
						slashCommands: [],
						rules: [],
						enableMCP: false,
						enableLsp: false,
						skipPythonPreflight: true,
						preloadedCustomToolPaths: [],
						autoTitle: false,
						cacheWarming: false,
						bindProcessState: false,
						toolNames: [],
					}),
				).rejects.toThrow("AA intelligence policy denies anthropic/claude-fable-5-2:high");

				// Non-fixed sparse AA ladder reconciles an older out-of-ladder saved effort too.
				const sparseExecution: ModelPresetExecution = parseModelPresetExecution({
					policy: {
						allowedModels: [FABLE],
						allowedProviders: ["anthropic"],
						aaIntelligence: {
							version: 1,
							minimumExclusive: 50,
							snapshot,
							models: {
								[FABLE]: {
									high: {
										aaModelId: "fable-high",
										aaSlug: "claude-fable-5-2-high",
										aaEffort: Effort.High,
										intelligenceIndex: 61.82,
										wireModelId: "claude-fable-5-2",
										wireEffort: Effort.High,
									},
									max: {
										aaModelId: "593f2d23-247b-41c9-a679-cebd225f0a9a",
										aaSlug: "claude-fable-5-2",
										aaEffort: Effort.Max,
										intelligenceIndex: 64.56,
										wireModelId: "claude-fable-5-2",
										wireEffort: Effort.Max,
									},
								},
							},
						},
					},
				});
				const sparseManager = fileManager();
				sparseManager.appendModelChange(FABLE, "default");
				sparseManager.appendThinkingLevelChange(Effort.Low, Effort.Low);
				sparseManager.appendCustomEntry(MODEL_PRESET_EXECUTION_ENTRY, {
					execution: sparseExecution,
					modelRoles: { default: FABLE },
				});
				sparseManager.appendMessage(user("s1"));
				sparseManager.appendMessage(assistant("sa1", FABLE));
				await sparseManager.ensureOnDisk();
				await sparseManager.flush();
				const sparseFile = sparseManager.getSessionFile()!;
				await sparseManager.close();

				const sparseReopened = await open(
					Settings.isolated(),
					await SessionManager.open(sparseFile),
					undefined,
					undefined,
					true,
				);
				expect(selector(sparseReopened)).toBe(FABLE);
				expect(sparseReopened.thinkingLevel).toBe(Effort.High);
				expect(await live.switchSession(sparseFile, acceptCwd)).toBe(true);
				expect(selector(live)).toBe(FABLE);
				expect(live.thinkingLevel).toBe(Effort.High);
			});
		});

		it("leaves the leaf on the target and journals nothing when no policy ever applied", async () => {
			const session = await open(Settings.isolated(), fileManager());
			const manager = session.sessionManager;
			const m1 = manager.appendMessage(user("m1"));
			const a1 = manager.appendMessage(assistant("a1"));
			manager.appendMessage(user("m2"));
			manager.appendMessage(assistant("a2"));
			await session.navigateTree(a1);
			expect(manager.getLeafId()).toBe(a1);
			expect(executionEntries(manager)).toEqual([]);
			await manager.ensureOnDisk();
			await manager.flush();
			const original = manager.getSessionFile()!;
			expect((await session.branch(m1)).cancelled).toBe(false);
			expect(executionEntries(manager)).toEqual([]);
			// Resuming a file without an entry must not pin it to null and start journaling on the next move.
			expect(await session.switchSession(original)).toBe(true);
			expect(getModelPresetExecutionScope(session.settings)?.pinned).toBe(false);
			await session.navigateTree(a1);
			expect(manager.getLeafId()).toBe(a1);
			expect(executionEntries(manager)).toEqual([]);
		});
	});
});
