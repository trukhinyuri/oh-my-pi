import { describe, expect, spyOn, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	ModelPresetExecutionScope,
	modelPresetExecutionForAgent,
	modelPresetAllowedEfforts,
	modelPresetEffortMetrics,
	modelPresetThinkingPolicy,
	assertModelPresetRequest,
	parseModelPresetExecution,
	updateModelPresetExecution,
	getModelPresetExecutionScope,
	modelPresetExecutionSnapshot,
	withGlobalModelEligibility,
	assertModelPresetCredential,
	scopeModelPresetRegistry,
	presetServiceTiers,
	modelPresetOwnsServiceTier,
	modelPresetRequiresExactServing,
	modelPresetExecutionSettings,
} from "@oh-my-pi/pi-coding-agent/config/model-preset-execution";
import { resolveModelRoleValue } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import { renderProviderModels } from "@oh-my-pi/pi-coding-agent/cli/models-cli";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { ApiKeyResolution } from "@oh-my-pi/pi-ai/auth-retry";
import {
	ModelEligibilityIndex,
	parseModelEligibilityPolicy,
	type AaEffortBinding,
	type AaSnapshotProvenance,
	type ModelEligibilityPolicy,
} from "@oh-my-pi/pi-coding-agent/routing/model-eligibility";

const snapshot: AaSnapshotProvenance = {
	id: "fixture-complete-v5",
	fetchedAt: 123456,
	sourceUrl: "https://artificialanalysis.ai/models",
	rawSha256: "a".repeat(64),
	rawArtifact: "fixture/full-aa.json",
	methodology: "fixture-v5",
	referenceLabel: "AA reference profile; runtime route performance not validated",
};
function model(id = "model", provider = "fixture"): Model {
	return buildModel({
		id,
		name: id,
		provider,
		api: "openai-completions",
		baseUrl: "https://example.test/v1",
		reasoning: true,
		thinking: { mode: "effort", efforts: [Effort.Low, Effort.High, Effort.Max] },
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 8192,
	});
}
function binding(effort: Effort, intelligenceIndex: number): AaEffortBinding {
	return { aaModelId: `aa-${effort}`, aaSlug: `model-${effort}`, aaEffort: effort, intelligenceIndex };
}
function policy(): ModelEligibilityPolicy {
	return {
		version: 1,
		minimumExclusive: 50,
		snapshot,
		models: {
			"fixture/model": {
				low: binding(Effort.Low, 50),
				high: binding(Effort.High, 50.01),
				max: {
					...binding(Effort.Max, 55),
					intelligenceIndexTimePerTaskSeconds: 12,
					intelligenceIndexCostPerTaskUsd: 0.125,
					outputTokensPerSecond: 100,
				},
			},
		},
	};
}
function execution(aa = policy()) {
	return { policy: { allowedModels: ["fixture/model", "fixture/unknown", "typesafe/jev"], aaIntelligence: aa } };
}

describe("exact AA model and concrete-effort policy", () => {
	test("uses full precision and a strict threshold, never the model-wide score", () => {
		const target = { ...model(), int: 99 };
		const index = new ModelEligibilityIndex(parseModelEligibilityPolicy(policy()));
		expect(index.efforts(target)).toEqual([Effort.High, Effort.Max]);
		expect(index.efforts(model("unknown"))).toEqual([]);
		expect(() => index.assertEffort(target, Effort.Low)).toThrow("denies");
		for (const value of [NaN, Infinity, -Infinity]) {
			const invalid = policy();
			invalid.models["fixture/model"].high!.intelligenceIndex = value;
			expect(() => parseModelEligibilityPolicy(invalid)).toThrow("finite");
		}
	});

	test("does not change supported capabilities and isolates parsed evidence", () => {
		const raw = policy();
		const parsed = parseModelEligibilityPolicy(raw);
		raw.models["fixture/model"].high!.intelligenceIndex = 1;
		const target = model();
		const index = new ModelEligibilityIndex(parsed);
		expect(index.efforts(target)).toEqual([Effort.High, Effort.Max]);
		expect(index.efforts(target)).toBe(index.efforts(target));
		expect(target.thinking?.efforts).toEqual([Effort.Low, Effort.High, Effort.Max]);
		expect(Object.isFrozen(parsed.models["fixture/model"].high)).toBe(true);
	});

	test("requires a reviewed wire binding when local and AA effort labels differ", () => {
		const raw = policy();
		raw.models["fixture/model"].high!.aaEffort = Effort.Max;
		expect(() => parseModelEligibilityPolicy(raw)).toThrow("wireEffort");
		raw.models["fixture/model"].high!.wireEffort = "max";
		const index = new ModelEligibilityIndex(parseModelEligibilityPolicy(raw));
		expect(() =>
			index.assertRequest({ model: model(), effort: Effort.High, wireModelId: "model", wireEffort: "high" }),
		).toThrow("wire effort");
	});

	test("requires the final wire identity and checks bound effort and budget", () => {
		const raw = policy();
		Object.assign(raw.models["fixture/model"].high!, {
			wireModelId: "model",
			wireEffort: "high",
			thinkingBudget: 1000,
		});
		const index = new ModelEligibilityIndex(parseModelEligibilityPolicy(raw));
		const target = model();
		expect(() => index.assertRequest({ model: target, effort: Effort.High })).toThrow("normalized wire");
		expect(() => index.assertRequest({ model: target, effort: undefined, wireModelId: "model" })).toThrow(
			"concrete effort",
		);
		expect(() => index.assertRequest({ model: target, effort: Effort.High, wireModelId: "other" })).toThrow(
			"wire model",
		);
		expect(() =>
			index.assertRequest({
				model: target,
				effort: Effort.High,
				wireModelId: "model",
				wireEffort: "high",
				thinkingBudget: 10,
			}),
		).toThrow("budget");
		expect(() =>
			index.assertRequest({
				model: target,
				effort: Effort.High,
				wireModelId: "model",
				wireEffort: "high",
				thinkingBudget: 1000,
			}),
		).not.toThrow();
	});

	test("specialist exemptions require exact kind, selector and request role", () => {
		const raw = policy();
		raw.specialists = [{ selector: "typesafe/jev", kind: "judge", roles: ["judge"] }];
		const judge = { ...model("jev", "typesafe"), kind: "judge" as const, reasoning: false, thinking: undefined };
		const index = new ModelEligibilityIndex(parseModelEligibilityPolicy(raw));
		expect(index.efforts(judge, "judge")).toEqual(["off"]);
		expect(index.efforts(judge, "default")).toEqual([]);
		expect(index.efforts({ ...judge, kind: "chat" }, "judge")).toEqual([]);
		expect(index.efforts({ ...judge, id: "another-jev" }, "judge")).toEqual([]);
		expect(() => index.assertRequest({ model: judge, effort: "off" })).toThrow("explicit role");
		expect(() => index.assertRequest({ model: judge, effort: "off", role: "judge" })).not.toThrow();
		expect(() =>
			parseModelEligibilityPolicy({
				...raw,
				specialists: [{ selector: "typesafe/jev", kind: "chat", roles: ["judge"] }],
			}),
		).toThrow("non-chat");
	});

	test("unscored cyber permission is separate, exact and requires approval plus access receipts", () => {
		const raw = policy();
		raw.cyberException = {
			selector: "anthropic/claude-mythos-5-2",
			role: "cyber",
			kind: "chat",
			efforts: [Effort.High],
			approvalSource: "user decision fixture",
			accessSource: "authenticated model-discovery fixture",
			accessVerifiedAt: 123456,
		};
		const target = model("claude-mythos-5-2", "anthropic");
		const index = new ModelEligibilityIndex(parseModelEligibilityPolicy(raw));
		expect(index.efforts(target)).toEqual([]);
		expect(index.efforts(target, "default")).toEqual([]);
		expect(index.efforts(target, "cyber")).toEqual([Effort.High]);
		expect(index.metrics(target, Effort.High, "cyber")).toBeUndefined();
		expect(() =>
			index.assertRequest({ model: target, effort: Effort.High, role: "cyber", wireModelId: target.id }),
		).not.toThrow();
		expect(() =>
			parseModelEligibilityPolicy({ ...raw, cyberException: { ...raw.cyberException, accessVerifiedAt: 0 } }),
		).toThrow("observed access");
		expect(() =>
			parseModelEligibilityPolicy({ ...raw, cyberException: { ...raw.cyberException, role: "default" } }),
		).toThrow("cyber-only");
	});
});

describe("captured preset eligibility", () => {
	test("keeps inventory identities while excluding unknown choices and requests", () => {
		const scope = new ModelPresetExecutionScope(execution());
		const unknown = model("unknown");
		expect(scope.allowsInventoryModel(unknown)).toBe(true);
		expect(scope.allowsModel(unknown)).toBe(false);
		expect(() => scope.assertSelection(unknown, Effort.High)).toThrow("No AA-qualified");
		expect(() => scope.assertRequest({ model: unknown, effort: Effort.High, wireModelId: unknown.id })).toThrow(
			"denies",
		);
	});

	test("exports the same concrete pool and measured metrics without inferring missing values", () => {
		const settings = Settings.isolated();
		const target = model();
		expect(modelPresetAllowedEfforts(settings, target)).toBeUndefined();
		updateModelPresetExecution(settings, {
			...execution(),
			thinking: { mode: "auto", autoMaxEffort: Effort.Max, objective: "speed" },
		});
		expect(modelPresetAllowedEfforts(settings, target)).toEqual([Effort.High, Effort.Max]);
		expect(modelPresetAllowedEfforts(settings, model("unknown"))).toEqual([]);
		expect(modelPresetEffortMetrics(settings, target, Effort.Low)).toBeUndefined();
		expect(modelPresetEffortMetrics(settings, target, Effort.Max)?.intelligenceIndexTimePerTaskSeconds).toBe(12);
		expect(modelPresetEffortMetrics(settings, target, Effort.Max)?.intelligenceIndexCostPerTaskUsd).toBe(0.125);
		expect(modelPresetEffortMetrics(settings, target, Effort.Max)?.inputUsdPerMillion).toBeUndefined();
		expect(modelPresetThinkingPolicy(settings)?.objective).toBe("speed");
		expect(() =>
			assertModelPresetRequest(settings, {
				model: target,
				effort: Effort.Max,
				wireModelId: target.id,
				serverSideFallback: true,
			}),
		).toThrow("server-side fallback");
	});

	test("keeps qualifying reference scores with a disclosed configuration mismatch", () => {
		const aa = policy();
		aa.snapshot = { ...snapshot, configurationMismatchLabel: "AA Default Fallback; runtime fallback disabled" };
		const settings = Settings.isolated();
		updateModelPresetExecution(settings, execution(aa));
		const target = model();
		const metrics = modelPresetEffortMetrics(settings, target, Effort.High)!;
		expect(metrics.referenceLabel).toBe(snapshot.referenceLabel);
		expect(metrics.configurationMismatch).toBe(aa.snapshot.configurationMismatchLabel);
		expect(modelPresetEffortMetrics(settings, target, Effort.High)).toBe(metrics);
		expect(() =>
			assertModelPresetRequest(settings, {
				model: target,
				effort: Effort.High,
				wireModelId: target.id,
				serverSideFallback: false,
			}),
		).not.toThrow();
	});

	test("captures fixed mode independently of effort eligibility and preserves it in children", () => {
		const aa = policy();
		aa.models["fixture/model"] = { max: binding(Effort.Max, 55) };
		const parent = { ...execution(aa), thinking: { mode: "fixed" as const } };
		const scope = new ModelPresetExecutionScope(parent);
		expect(() => scope.assertSelection(model(), "auto")).toThrow("Fixed");
		expect(() => scope.assertSelection(model(), Effort.High)).toThrow("denies");
		expect(() => scope.assertSelection(model(), Effort.Max)).not.toThrow();
		const child = modelPresetExecutionForAgent(parent, "worker")!;
		aa.models["fixture/model"].max!.intelligenceIndex = 0;
		expect(new ModelPresetExecutionScope(child).allowedEfforts(model())).toEqual([Effort.Max]);
		expect(child.thinking?.mode).toBe("fixed");
		expect(() => parseModelPresetExecution({ ...execution(), thinking: { mode: "fixed" } })).toThrow(
			"one qualifying effort",
		);
	});

	test("role fallback matching skips disqualified concrete efforts without promoting them", () => {
		const settings = Settings.isolated();
		updateModelPresetExecution(settings, execution());
		const target = model();
		const result = resolveModelRoleValue("fixture/model:low,fixture/model:max", [target], { settings });
		expect(result.model).toBe(target);
		expect(result.thinkingLevel).toBe(Effort.Max);
		expect(result.matchedPatternIndex).toBe(1);
		expect(resolveModelRoleValue("fixture/model:low", [target], { settings }).model).toBeUndefined();
	});

	test("explicitly unavailable roles cannot escape through nested aliases or fallback lists", () => {
		const settings = Settings.isolated({ modelRoles: { cyber: "fixture/model:high", task: "@cyber" } });
		const reason = "Requested cyber model access is not confirmed";
		updateModelPresetExecution(settings, { ...execution(), unavailableRoles: { cyber: reason } });
		for (const selector of ["@cyber", "@task", "@task,fixture/model:max"]) {
			const result = resolveModelRoleValue(selector, [model()], { settings });
			expect(result.model).toBeUndefined();
			expect(result.warning).toContain(reason);
		}
		expect(() => modelPresetAllowedEfforts(settings, model(), "cyber")).toThrow(reason);
		expect(() =>
			assertModelPresetRequest(settings, {
				model: model(),
				effort: Effort.High,
				wireModelId: "model",
				role: "cyber",
			}),
		).toThrow(reason);
		expect(() => parseModelPresetExecution({ ...execution(), unavailableRoles: { default: reason } })).toThrow(
			"non-default",
		);
	});

	test("enforces the captured auto ceiling at selection and final dispatch", () => {
		const scope = new ModelPresetExecutionScope({
			...execution(),
			thinking: { mode: "auto", autoMaxEffort: Effort.High },
		});
		expect(scope.allowedEfforts(model())).toEqual([Effort.High]);
		expect(() => scope.assertRequest({ model: model(), effort: Effort.Max, wireModelId: "model" })).toThrow("denies");
	});

	test("global AA gates explicit selection and dispatch before any preset binding", () => {
		const settings = Settings.isolated({ modelAAEligibility: policy() });
		const scope = getModelPresetExecutionScope(settings)!;
		expect(scope.globalOnly).toBe(true);
		expect(scope.execution?.policy.allowedModels).toBeUndefined();
		expect(scope.allowsInventoryModel(model("unknown"))).toBe(true);
		expect(scope.allowsModel(model("unknown"))).toBe(false);
		expect(modelPresetAllowedEfforts(settings, model())).toEqual([Effort.High, Effort.Max]);
		expect(modelPresetThinkingPolicy(settings)).toBeUndefined();
		expect(resolveModelRoleValue("fixture/model:low", [model()], { settings }).model).toBeUndefined();
		expect(() =>
			assertModelPresetRequest(settings, { model: model(), effort: Effort.Low, wireModelId: "model" }),
		).toThrow("denies");
		expect(() =>
			assertModelPresetRequest(settings, { model: model("unknown"), effort: Effort.Max, wireModelId: "unknown" }),
		).toThrow("denies");
		expect(() =>
			assertModelPresetRequest(settings, { model: model(), effort: Effort.Max, wireModelId: "model" }),
		).not.toThrow();
	});

	test("global-only child snapshots retain exact evidence without a configured preset", () => {
		const settings = Settings.isolated({ modelAAEligibility: policy() });
		const captured = modelPresetExecutionSnapshot(settings);
		expect(captured.execution?.policy.aaIntelligence?.snapshot.id).toBe(snapshot.id);
		const child = Settings.isolated();
		updateModelPresetExecution(child, modelPresetExecutionForAgent(captured.execution, "worker"));
		expect(getModelPresetExecutionScope(child)?.globalOnly).toBe(false);
		expect(modelPresetAllowedEfforts(child, model())).toEqual([Effort.High, Effort.Max]);
		expect(() =>
			assertModelPresetRequest(child, { model: model(), effort: Effort.Low, wireModelId: "model" }),
		).toThrow("denies");
	});

	test("legacy preset whitelists receive only their global evidence subset", () => {
		const aa = policy();
		aa.models["fixture/other"] = { high: binding(Effort.High, 60) };
		const settings = Settings.isolated({ modelAAEligibility: aa });
		const captured = withGlobalModelEligibility(settings, { policy: { allowedModels: ["fixture/model"] } })!;
		expect(Object.keys(captured.policy.aaIntelligence!.models)).toEqual(["fixture/model"]);
		expect(new ModelPresetExecutionScope(captured).allowsSelector("fixture", "other")).toBe(false);
		expect(() => parseModelPresetExecution({ policy: {} })).toThrow("allowedModels");
		expect(() => parseModelPresetExecution({ policy: { aaIntelligence: aa, freeOnly: true } })).toThrow("whitelist");
	});

	test("a preset that declares its own web role never adopts the live retry chain", () => {
		const live = { ...policy(), specialists: [{ selector: "web/tavily", kind: "search", roles: ["web"] }] };
		const settings = Settings.isolated({ modelAAEligibility: live });
		cfgRetryFallbackChains.override(settings, { web: ["web/tavily"] });
		const captured = execution();
		// Open role: the live chain is the documented best-effort default and still joins.
		const open = withGlobalModelEligibility(settings, captured)!;
		expect(open.fallbackChains?.web).toEqual(["web/tavily"]);
		// Declared role: the preset owns the route, so a Mistral team cannot fall through to Tavily.
		const declared = withGlobalModelEligibility(settings, captured, { default: "fixture/model", web: "web/hosted" })!;
		expect(declared.fallbackChains?.web).toBeUndefined();
	});

	test("the session-start update keeps a declared web role off the live chain", () => {
		const live = { ...policy(), specialists: [{ selector: "web/tavily", kind: "search", roles: ["web"] }] };
		const settings = Settings.isolated({ modelAAEligibility: live });
		cfgRetryFallbackChains.override(settings, { web: ["web/tavily"] });
		// Open role: the scope mirrors the adopted failover, as before.
		updateModelPresetExecution(settings, execution(), { pinned: false, presetName: "Open" });
		expect(cfgRetryFallbackChains.get(settings).web).toEqual(["web/tavily"]);
		// Declared role: the preset owns the route, so the mirror keeps only what the preset declared.
		const declaredSettings = Settings.isolated({ modelAAEligibility: live });
		cfgRetryFallbackChains.override(declaredSettings, { web: ["web/tavily"] });
		updateModelPresetExecution(declaredSettings, execution(), {
			pinned: false,
			presetName: "TeamMistralAuto",
			declaredRoles: { default: "fixture/model", web: "mistral/mistral-small-latest" },
		});
		expect(cfgRetryFallbackChains.get(declaredSettings).web).toBeUndefined();
		expect(getModelPresetExecutionScope(declaredSettings)?.declaredRoles?.web).toBe("mistral/mistral-small-latest");
	});

	test("clearing a preset restores fallback chains without clearing global AA", () => {
		const settings = Settings.isolated({ modelAAEligibility: policy() });
		cfgRetryFallbackChains.override(settings, { default: ["fixture/model:max"] });
		getModelPresetExecutionScope(settings);
		updateModelPresetExecution(settings, execution());
		expect(cfgRetryFallbackChains.get(settings)).toEqual({});
		updateModelPresetExecution(settings, null);
		expect(getModelPresetExecutionScope(settings)?.globalOnly).toBe(true);
		expect(cfgRetryFallbackChains.get(settings)).toEqual({ default: ["fixture/model:max"] });
		expect(getModelPresetExecutionScope(settings)?.execution?.fallbackChains).toEqual({
			default: ["fixture/model:max"],
		});
		expect(modelPresetAllowedEfforts(settings, model())).toEqual([Effort.High, Effort.Max]);
	});

	test("no-preset CLI listing excludes unknown rows and labels permitted efforts separately", () => {
		const settings = Settings.isolated({ modelAAEligibility: policy() });
		const write = spyOn(process.stdout, "write").mockImplementation(() => true);
		try {
			renderProviderModels(
				{ getAvailable: () => [model(), model("unknown")], getError: () => undefined },
				"ls",
				undefined,
				true,
				"chat",
				getModelPresetExecutionScope(settings),
			);
			const payload = JSON.parse(write.mock.calls.map(([value]) => String(value)).join("")) as {
				models: { selector: string; eligibility: { permittedEfforts: string[] } }[];
			};
			expect(payload.models.map(item => item.selector)).toEqual(["fixture/model"]);
			expect(payload.models[0].eligibility.permittedEfforts).toEqual([Effort.High, Effort.Max]);
		} finally {
			write.mockRestore();
		}
	});

	test("subscription policy validates actual OAuth provenance, not provider names", () => {
		const settings = Settings.isolated();
		const profile = execution();
		updateModelPresetExecution(settings, { ...profile, policy: { ...profile.policy, authKind: "oauth" } });
		for (const resolution of [undefined, "fixture-api-key", { apiKey: "fixture-api-key", credentialId: 1 }]) {
			expect(() => assertModelPresetCredential(settings, model(), resolution)).toThrow("Subscription-only");
		}
		expect(() =>
			assertModelPresetCredential(settings, model(), {
				apiKey: "fixture-oauth",
				oauthAccess: "fixture-access",
				credentialId: 1,
			}),
		).not.toThrow();
		const judge = { ...model("jev", "typesafe"), kind: "judge" as const, reasoning: false, thinking: undefined };
		expect(() => assertModelPresetCredential(settings, judge, "fixture-controller-key")).not.toThrow();
		expect(() =>
			parseModelPresetExecution({ ...profile, policy: { ...profile.policy, authKind: "api-key" } }),
		).toThrow("authKind");
	});

	test("registry auth wrapper checks each rotation after the owning resolver", async () => {
		const profile = execution();
		const scope = new ModelPresetExecutionScope({ ...profile, policy: { ...profile.policy, authKind: "oauth" } });
		const requests: unknown[] = [];
		let resolution: ApiKeyResolution = { apiKey: "fixture-oauth", oauthAccess: "fixture-access", credentialId: 1 };
		const target = {
			find: () => model(),
			resolver: () => async (request: unknown) => {
				requests.push(request);
				return resolution;
			},
		} as unknown as ModelRegistry;
		const resolver = scopeModelPresetRegistry(target, scope).resolver(model());
		await expect(resolver({ error: undefined, lastChance: false })).resolves.toEqual(resolution);
		resolution = { apiKey: "fixture-login-api-key", credentialId: 2 };
		await expect(resolver({ error: new Error("rotate"), lastChance: true })).rejects.toThrow("Subscription-only");
		expect(requests).toHaveLength(2);
		resolution = undefined;
		await expect(resolver({ error: new Error("refusal stop"), lastChance: false })).resolves.toBeUndefined();
	});

	test("captured auto floor is an exact pool bound and invalid bounds fail closed", () => {
		const scope = new ModelPresetExecutionScope({
			...execution(),
			thinking: { mode: "auto", autoMinEffort: Effort.Max },
		});
		expect(scope.allowedEfforts(model())).toEqual([Effort.Max]);
		expect(() => scope.assertRequest({ model: model(), effort: Effort.High, wireModelId: "model" })).toThrow(
			"denies",
		);
		expect(() =>
			parseModelPresetExecution({
				...execution(),
				thinking: { mode: "auto", autoMinEffort: Effort.Max, autoMaxEffort: Effort.High },
			}),
		).toThrow("floor exceeds");
	});

	test("AA-only admission preserves live tiers and does not own their controls", () => {
		const settings = Settings.isolated({ modelAAEligibility: policy() });
		const scope = getModelPresetExecutionScope(settings)!;
		const live = { openai: "priority" as const };
		expect(presetServiceTiers(scope.execution, live)).toEqual(live);
		expect(live).toEqual({ openai: "priority" });
		expect(scope.ownsServiceTierFamily("openai")).toBe(false);
		expect(scope.ownsServiceTier(model())).toBe(false);
		const registry = scopeModelPresetRegistry({} as ModelRegistry, scope);
		expect(modelPresetRequiresExactServing(registry)).toBe(true);
		expect(modelPresetOwnsServiceTier(registry, model())).toBe(false);

		const restored = Settings.isolated();
		updateModelPresetExecution(restored, modelPresetExecutionSnapshot(settings).execution);
		const restoredScope = getModelPresetExecutionScope(restored)!;
		expect(restoredScope.globalOnly).toBe(false);
		expect(restoredScope.ownsServiceTierFamily("openai")).toBe(false);
		expect(presetServiceTiers(restoredScope.execution, live)).toEqual(live);
	});

	test("explicit none owns only its tier family and preserves unrelated live tiers", () => {
		const openai = model("model", "openai");
		const aa = policy();
		aa.models = { "openai/model": aa.models["fixture/model"]! };
		const scope = new ModelPresetExecutionScope({
			policy: { allowedModels: ["openai/model"], aaIntelligence: aa },
			serviceTiers: { openai: "none" },
		});
		expect(scope.ownsServiceTier(openai)).toBe(true);
		expect(scope.ownsServiceTier(model())).toBe(false);
		expect(scope.ownsServiceTierFamily("anthropic")).toBe(false);
		expect(scope.tier(openai)).toBeUndefined();
		expect(presetServiceTiers(scope.execution, { openai: "priority", anthropic: "auto" })).toEqual({
			anthropic: "auto",
		});
		expect(presetServiceTiers(scope.execution)).toEqual({});
	});

	test("registry policy settings belong to the exact session and cannot be rebound", () => {
		const first = Settings.isolated({ modelAAEligibility: policy() });
		const second = Settings.isolated({ modelAAEligibility: policy() });
		const firstScope = getModelPresetExecutionScope(first)!;
		const secondScope = getModelPresetExecutionScope(second)!;
		const firstRegistry = scopeModelPresetRegistry({} as ModelRegistry, firstScope);
		const secondRegistry = scopeModelPresetRegistry({} as ModelRegistry, secondScope);
		expect(modelPresetExecutionSettings(firstRegistry)).toBe(first);
		expect(modelPresetExecutionSettings(secondRegistry)).toBe(second);
		expect(modelPresetExecutionSettings({} as ModelRegistry)).toBeUndefined();
		expect(() => firstScope.bindSettings(second)).toThrow("another session");
		expect(modelPresetExecutionSettings(firstRegistry)).toBe(first);
	});

	test("budget-only routes cannot claim exact AA effort from an unbound or numeric-only budget", () => {
		const budgetModel: Model = {
			...model(),
			thinking: { mode: "budget", efforts: [Effort.High], effortBudgets: { high: 16000 } },
		};
		for (const thinkingBudget of [undefined, 1024, 16000]) {
			const aa = policy();
			aa.models["fixture/model"] = {
				high: { ...binding(Effort.High, 55), ...(thinkingBudget === undefined ? {} : { thinkingBudget }) },
			};
			const index = new ModelEligibilityIndex(parseModelEligibilityPolicy(aa));
			expect(index.efforts(budgetModel)).toEqual([]);
			for (const requestedBudget of [1024, 16000]) {
				expect(() =>
					index.assertRequest({
						model: budgetModel,
						effort: Effort.High,
						wireModelId: "model",
						thinkingBudget: requestedBudget,
					}),
				).toThrow("denies");
			}
		}
	});

	test("an attested upstream HIGH profile admits the exact normalized budget route", () => {
		const budgetModel: Model = {
			...model(),
			thinking: { mode: "budget", efforts: [Effort.High], effortBudgets: { high: 16000 } },
		};
		const aa = policy();
		aa.models["fixture/model"] = {
			high: { ...binding(Effort.High, 55), wireEffort: "HIGH", thinkingBudget: 16000 },
		};
		const index = new ModelEligibilityIndex(parseModelEligibilityPolicy(aa));
		const request = {
			model: budgetModel,
			effort: Effort.High,
			wireModelId: "model",
			wireEffort: "HIGH",
			thinkingBudget: 16000,
		};
		expect(index.efforts(budgetModel)).toEqual([Effort.High]);
		expect(() => index.assertRequest(request)).not.toThrow();
		expect(() => index.assertRequest({ ...request, wireEffort: undefined })).toThrow("wire effort");
		expect(() => index.assertRequest({ ...request, wireEffort: "LOW" })).toThrow("wire effort");
		expect(() => index.assertRequest({ ...request, thinkingBudget: 1024 })).toThrow("thinking budget");
	});
});
