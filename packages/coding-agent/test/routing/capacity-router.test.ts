import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { ModelUsageHealth } from "@oh-my-pi/pi-ai";
import { setUnpausedProviders } from "@oh-my-pi/pi-ai/oauth";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Model, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	modelPresetExecutionForAgent,
	modelPresetExecutionSnapshot,
	updateModelPresetExecution,
} from "@oh-my-pi/pi-coding-agent/config/model-preset-execution";
import {
	AA_ATTRIBUTION,
	ArtificialAnalysisClient,
	CAPACITY_ROUTER_MARKER,
	cfgRoutingCatalogRefreshMinutes,
	cfgRoutingEnabled,
	effectiveEffortRank,
	getProviderInFlight,
	incrementProviderInFlight,
	modelsShareCatalogIdentity,
	normalizeAaBaseSlug,
	QualityIndex,
	resetProviderInFlightForTests,
	resolveEffortForScoring,
	routeModels,
	type RouterModelRegistry,
	startLiveCatalogRefreshTimer,
	targetsAreIdentityEqual,
} from "@oh-my-pi/pi-coding-agent/routing";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import {
	runStructuredSubagent,
	type StructuredSubagentRequest,
} from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";

function makeTestModel(opts: {
	provider: string;
	id: string;
	int?: number;
	tps?: number;
	contextWindow?: number;
	reasoning?: boolean;
	efforts?: Effort[];
	class?: string;
	family?: string;
	revision?: string;
}): Model {
	const spec: ModelSpec = {
		id: opts.id,
		name: opts.id,
		api: "anthropic-messages",
		provider: opts.provider,
		baseUrl: `https://api.${opts.provider}.invalid/v1`,
		reasoning: opts.reasoning ?? true,
		input: ["text"],
		cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1 },
		contextWindow: opts.contextWindow ?? 200_000,
		maxTokens: 16_384,
		...(opts.int !== undefined ? { int: opts.int } : {}),
		...(opts.tps !== undefined ? { tps: opts.tps } : {}),
		...(opts.efforts
			? {
					thinking: {
						mode: "effort",
						efforts: opts.efforts,
					},
				}
			: {}),
	};
	const built = buildModel(spec);
	if (opts.class || opts.family || opts.revision) {
		return {
			...built,
			identity: {
				...built.identity,
				...(opts.class ? { class: opts.class } : {}),
				...(opts.family ? { family: opts.family } : {}),
				...(opts.revision ? { revision: opts.revision } : {}),
			},
		};
	}
	return built;
}

function makeFakeRegistry(
	models: Model[],
	authStorage?: AuthStorage,
	options?: {
		unauthenticatedProviders?: Set<string>;
		suppressedSelectors?: Set<string>;
	},
): RouterModelRegistry & { setModels: (next: Model[]) => void } {
	let current = [...models];
	let revision = 1;
	const unauth = options?.unauthenticatedProviders ?? new Set<string>();
	const suppressed = options?.suppressedSelectors ?? new Set<string>();
	let cachedAvailable = current.filter(m => !unauth.has(m.provider));
	return {
		authStorage,
		get catalogRevision() {
			return revision;
		},
		setModels(next: Model[]) {
			current = [...next];
			cachedAvailable = current.filter(m => !unauth.has(m.provider));
			revision += 1;
		},
		getAvailable() {
			return cachedAvailable;
		},
		find(provider: string, modelId: string) {
			return current.find(m => m.provider === provider && m.id === modelId);
		},
		hasConfiguredAuth(model: Model) {
			return !unauth.has(model.provider);
		},
		isSelectorSuppressed(selector: string) {
			return suppressed.has(selector);
		},
		async getApiKey(model: Model) {
			return unauth.has(model.provider) ? undefined : `${model.provider}-key`;
		},
	};
}

/**
 * Upstream pauses google-antigravity (#18341). A fixture that routes to it models the user who turned
 * it back on (`auth.unpausedProviders`); without that opt-in the router must not pick it.
 */
function unpauseAntigravity(): void {
	setUnpausedProviders(["google-antigravity"]);
}
afterEach(() => {
	setUnpausedProviders([]);
});

describe("QualityIndex & ArtificialAnalysisClient", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-quality-index-"));
		resetProviderInFlightForTests();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await fs.rm(tempDir, { recursive: true, force: true });
	});

	it("enforces source priority (override > aa > catalog) and never mixes scales in compare()", () => {
		const modelA = makeTestModel({
			provider: "anthropic",
			id: "claude-fable-5-1",
			int: 53.4,
			efforts: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
		});
		const modelB = makeTestModel({
			provider: "google-antigravity",
			id: "gemini-4-argon",
			int: 52.6,
			efforts: [Effort.Low, Effort.Medium, Effort.High],
		});
		const modelUnscored = makeTestModel({
			provider: "custom",
			id: "mystery-model-1",
			efforts: [Effort.High],
		});

		const aaClient = new ArtificialAnalysisClient({
			cachePath: path.join(tempDir, "aa.json"),
			envKey: () => "aa_test_key",
			fetch: async () => new Response(JSON.stringify({ data: [] }), { status: 200 }),
		});
		// In AA, gemini-4-argon:high (50.4) > claude-fable-5-1:high (46.8), opposite of catalog int (52.6 < 53.4).
		aaClient.seedCache([
			{
				id: "uuid-fable-high",
				name: "Claude Fable 5.1 (High)",
				slug: "claude-fable-5-1-high",
				intelligenceIndex: 46.8,
			},
			{
				id: "uuid-argon-high",
				name: "Gemini 4 Argon (High)",
				slug: "gemini-4-argon",
				intelligenceIndex: 50.4,
			},
		]);

		const settings = Settings.isolated({
			"routing.qualityOverrides": {
				"anthropic/claude-fable-5-1:high": 99.0,
			},
		});
		const index = new QualityIndex({ settings, aaClient });

		// 1. Score uses override for modelA, AA for modelB, and undefined for modelUnscored.
		expect(index.score(modelA, Effort.High)).toEqual({ value: 99.0, source: "override" });
		expect(index.score(modelB, Effort.High)).toEqual({ value: 50.4, source: "aa" });
		expect(index.score(modelUnscored, Effort.High)).toBeUndefined();

		// 2. compare(modelA, modelB) must NOT compare override 99.0 against AA 50.4!
		// It falls down to the highest-priority common source (AA: 46.8 vs 50.4).
		const cmp = index.compare({ model: modelA, effort: Effort.High }, { model: modelB, effort: Effort.High });
		expect(cmp.source).toBe("aa");
		expect(cmp.relation).toBe("worse");
		expect(cmp.aScore).toBeCloseTo(46.8, 5);
		expect(cmp.bScore).toBeCloseTo(50.4, 5);

		// 3. When one model only has an override and the other only has catalog, no common source exists -> unknown.
		const modelOverrideOnly = makeTestModel({
			provider: "custom",
			id: "override-only",
			efforts: [Effort.High],
		});
		const settings2 = Settings.isolated({
			"routing.qualityOverrides": {
				"custom/override-only:high": 60.0,
			},
		});
		const index2 = new QualityIndex({ settings: settings2, aaClient });
		expect(index2.score(modelOverrideOnly, Effort.High)).toEqual({ value: 60.0, source: "override" });
		expect(
			index2.compare({ model: modelOverrideOnly, effort: Effort.High }, { model: modelB, effort: Effort.High }),
		).toEqual({ relation: "unknown" });
	});

	it("treats identical catalog identity (class/family/revision) at the same effort as equal regardless of scores", () => {
		const anthropicOpus = getBundledModel("anthropic", "claude-opus-5-5");
		const antigravityOpus = getBundledModel("google-antigravity", "claude-opus-5-5");
		expect(anthropicOpus).toBeDefined();
		expect(antigravityOpus).toBeDefined();

		const settings = Settings.isolated({
			"routing.qualityOverrides": {
				"anthropic/claude-opus-5-5:high": 90,
				"google-antigravity/claude-opus-5-5:high": 10,
			},
		});
		const index = new QualityIndex({ settings });
		const cmp = index.compare(
			{ model: anthropicOpus!, effort: Effort.High },
			{ model: antigravityOpus!, effort: Effort.High },
		);
		expect(cmp).toEqual({
			relation: "equal",
			delta: 0,
			source: "identity",
		});
	});
	it("does not conflate distinct models sharing (class, family, revision) such as gpt-6-astra vs gpt-6-luna or gpt-5.4-pro vs gpt-5.4-nano", () => {
		const index = new QualityIndex({ settings: Settings.isolated({}) });
		const astra = getBundledModel("openai-codex", "gpt-6-astra")!;
		const luna = getBundledModel("openai", "gpt-6-luna")!;
		const pro54 = getBundledModel("openai", "gpt-5.4-pro")!;
		const nano54 = getBundledModel("openai", "gpt-5.4-nano")!;
		expect(astra).toBeDefined();
		expect(luna).toBeDefined();
		expect(pro54).toBeDefined();
		expect(nano54).toBeDefined();

		const cmpAstraLuna = index.compare({ model: luna, effort: Effort.High }, { model: astra, effort: Effort.High });
		expect(cmpAstraLuna.source).not.toBe("identity");
		expect(cmpAstraLuna.relation).toBe("worse");

		const cmpProNano = index.compare({ model: nano54, effort: Effort.High }, { model: pro54, effort: Effort.High });
		expect(cmpProNano.source).not.toBe("identity");
		expect(cmpProNano.relation).not.toBe("equal");
	});

	it("determines effective effort from identity, explicit selection, and provider default (baked effort, bare default, auto/inherit, explicit off, differing providers)", async () => {
		const index = new QualityIndex({ settings: Settings.isolated({}) });

		// 1. Baked effort in catalog identity (`model.identity.effort`):
		// Same logicalId with different baked efforts (`-low` vs `-high`) must never compare identity-equal or catalog-equal when downgrading.
		const o3MiniLow = getBundledModel("nanogpt", "openai/o3-mini-low")!;
		const o3MiniHigh = getBundledModel("nanogpt", "openai/o3-mini-high")!;
		const kiloO3MiniHigh = getBundledModel("kilo", "openai/o3-mini-high")!;
		const bareO3Mini = getBundledModel("openai", "o3-mini")!;
		const geminiLow = getBundledModel("nanogpt", "google/gemini-3.1-pro-preview-low")!;
		const geminiHigh = getBundledModel("nanogpt", "google/gemini-3.1-pro-preview-high")!;
		expect(o3MiniLow).toBeDefined();
		expect(o3MiniHigh).toBeDefined();
		expect(kiloO3MiniHigh).toBeDefined();
		expect(bareO3Mini).toBeDefined();
		expect(geminiLow).toBeDefined();
		expect(geminiHigh).toBeDefined();

		expect(modelsShareCatalogIdentity(o3MiniLow, o3MiniHigh)).toBe(false);
		expect(modelsShareCatalogIdentity(geminiLow, geminiHigh)).toBe(false);
		expect(modelsShareCatalogIdentity(o3MiniLow, bareO3Mini)).toBe(false);
		expect(modelsShareCatalogIdentity(o3MiniHigh, kiloO3MiniHigh)).toBe(true);

		expect(resolveEffortForScoring(o3MiniLow, undefined)).toBe(Effort.Low);
		expect(resolveEffortForScoring(o3MiniHigh, undefined)).toBe(Effort.High);
		expect(resolveEffortForScoring(o3MiniLow, Effort.High)).toBe(Effort.Low);
		expect(resolveEffortForScoring(o3MiniHigh, Effort.Low)).toBe(Effort.High);

		expect(targetsAreIdentityEqual({ model: o3MiniLow }, { model: o3MiniHigh })).toBe(false);
		expect(
			targetsAreIdentityEqual({ model: o3MiniLow, effort: Effort.High }, { model: bareO3Mini, effort: Effort.High }),
		).toBe(false);
		expect(index.compare({ model: o3MiniLow }, { model: o3MiniHigh })).toEqual({ relation: "unknown" });
		expect(index.compare({ model: geminiLow }, { model: geminiHigh })).toEqual({ relation: "unknown" });
		expect(index.compare({ model: o3MiniLow }, { model: bareO3Mini })).toEqual({ relation: "unknown" });
		expect(index.compare({ model: bareO3Mini }, { model: o3MiniHigh })).toEqual({ relation: "unknown" });

		// Identical effective model + effort with baked effort across providers or against explicit effort is equal:
		expect(index.compare({ model: o3MiniHigh }, { model: kiloO3MiniHigh })).toEqual({
			relation: "equal",
			delta: 0,
			source: "identity",
		});
		expect(index.compare({ model: o3MiniHigh }, { model: bareO3Mini, effort: Effort.High })).toEqual({
			relation: "equal",
			delta: 0,
			source: "identity",
		});
		expect(index.compare({ model: o3MiniLow }, { model: bareO3Mini, effort: Effort.Low })).toEqual({
			relation: "equal",
			delta: 0,
			source: "identity",
		});

		// 2. Bare default (`effort: undefined`):
		// Bare reasoning model without `identity.effort` or `thinking.defaultLevel` has undefined effective effort (never assumed max).
		const anthOpus = getBundledModel("anthropic", "claude-opus-5-5")!;
		const agOpus = getBundledModel("google-antigravity", "claude-opus-5-5")!;
		const bedrockOpus = getBundledModel("amazon-bedrock", "anthropic.claude-opus-5-5")!;
		expect(resolveEffortForScoring(anthOpus, undefined)).toBeUndefined();
		expect(effectiveEffortRank(anthOpus, undefined)).toBeUndefined();
		expect(index.compare({ model: agOpus, effort: Effort.Low }, { model: anthOpus, effort: undefined })).toEqual({
			relation: "unknown",
		});
		expect(index.compare({ model: agOpus, effort: "off" }, { model: anthOpus, effort: undefined })).toEqual({
			relation: "unknown",
		});
		expect(index.compare({ model: anthOpus, effort: Effort.Low }, { model: anthOpus, effort: undefined })).toEqual({
			relation: "unknown",
		});
		expect(index.compare({ model: bedrockOpus, effort: undefined }, { model: anthOpus, effort: Effort.Max })).toEqual(
			{
				relation: "unknown",
			},
		);

		// Provider-declared `thinking.defaultLevel` (e.g. openrouter/google/gemini-3.1-pro-preview defaults to `medium`):
		const openrouterGemini = getBundledModel("openrouter", "google/gemini-3.1-pro-preview")!;
		const googleGemini = getBundledModel("google", "gemini-3.1-pro-preview")!;
		const openrouterCodexMini = getBundledModel("openrouter", "openai/gpt-5.1-codex-mini")!;
		const azureCodexMini = getBundledModel("azure", "gpt-5.1-codex-mini")!;
		expect(openrouterGemini.thinking?.defaultLevel).toBe(Effort.Medium);
		expect(googleGemini.thinking?.defaultLevel).toBeUndefined();
		expect(openrouterCodexMini.thinking?.defaultLevel).toBe(Effort.Medium);
		expect(azureCodexMini.thinking?.defaultLevel).toBeUndefined();
		expect(resolveEffortForScoring(openrouterGemini, undefined)).toBe(Effort.Medium);
		expect(effectiveEffortRank(openrouterGemini, undefined)).toBe(3);
		expect(resolveEffortForScoring(googleGemini, undefined)).toBeUndefined();
		expect(
			index.compare({ model: googleGemini, effort: Effort.Low }, { model: openrouterGemini, effort: undefined }),
		).toEqual({
			relation: "unknown",
		});
		expect(
			index.compare({ model: googleGemini, effort: "off" }, { model: openrouterGemini, effort: undefined }),
		).toEqual({
			relation: "unknown",
		});
		expect(
			index.compare({ model: googleGemini, effort: undefined }, { model: openrouterGemini, effort: undefined }),
		).toEqual({
			relation: "unknown",
		});
		// google/gemini-3.1-pro-preview only supports ["low", "high"] (not "medium"), whereas azure/gpt-5.1-codex-mini supports ["minimal", "low", "medium", "high"]:
		expect(
			index.compare({ model: googleGemini, effort: Effort.Medium }, { model: openrouterGemini, effort: undefined }),
		).toEqual({
			relation: "unknown",
		});
		expect(
			index.compare(
				{ model: azureCodexMini, effort: Effort.Medium },
				{ model: openrouterCodexMini, effort: undefined },
			),
		).toEqual({
			relation: "equal",
			delta: 0,
			source: "identity",
		});

		// 3. `auto` and `inherit`:
		expect(resolveEffortForScoring(anthOpus, "auto")).toBe(Effort.Max);
		expect(resolveEffortForScoring(agOpus, "auto")).toBe(Effort.High);
		expect(resolveEffortForScoring(openrouterGemini, "inherit")).toBe(Effort.Medium);
		expect(resolveEffortForScoring(o3MiniHigh, "inherit")).toBe(Effort.High);
		expect(resolveEffortForScoring(anthOpus, "inherit")).toBeUndefined();
		expect(index.compare({ model: agOpus, effort: "auto" }, { model: anthOpus, effort: "auto" })).toEqual({
			relation: "unknown",
		});
		expect(index.compare({ model: agOpus, effort: "auto" }, { model: anthOpus, effort: Effort.High })).toEqual({
			relation: "equal",
			delta: 0,
			source: "identity",
		});
		expect(index.compare({ model: agOpus, effort: Effort.Low }, { model: anthOpus, effort: "inherit" })).toEqual({
			relation: "unknown",
		});
		expect(
			index.compare(
				{ model: azureCodexMini, effort: Effort.Medium },
				{ model: openrouterCodexMini, effort: "inherit" },
			),
		).toEqual({
			relation: "equal",
			delta: 0,
			source: "identity",
		});

		// 4. Explicit `off`:
		expect(resolveEffortForScoring(anthOpus, "off")).toBe("off");
		expect(resolveEffortForScoring(o3MiniHigh, "off")).toBe("off");
		expect(resolveEffortForScoring(openrouterGemini, "off")).toBe("off");
		expect(effectiveEffortRank(anthOpus, "off")).toBe(0);
		expect(index.compare({ model: agOpus, effort: "off" }, { model: anthOpus, effort: Effort.Low })).toEqual({
			relation: "unknown",
		});
		expect(index.compare({ model: agOpus, effort: "off" }, { model: anthOpus, effort: "off" })).toEqual({
			relation: "equal",
			delta: 0,
			source: "identity",
		});
		expect(index.compare({ model: o3MiniLow, effort: "off" }, { model: bareO3Mini, effort: "off" })).toEqual({
			relation: "equal",
			delta: 0,
			source: "identity",
		});

		// 5. Differing providers vs same provider when bare (`effort: undefined`):
		expect(index.compare({ model: agOpus, effort: undefined }, { model: anthOpus, effort: undefined })).toEqual({
			relation: "unknown",
		});
		expect(index.compare({ model: bedrockOpus, effort: undefined }, { model: anthOpus, effort: undefined })).toEqual({
			relation: "unknown",
		});
		expect(index.compare({ model: anthOpus, effort: undefined }, { model: anthOpus, effort: undefined })).toEqual({
			relation: "equal",
			delta: 0,
			source: "identity",
		});
		// Unsupported explicit effort on capped provider (`agOpus` caps at `high`, does not support `max`) is not equal:
		expect(effectiveEffortRank(agOpus, Effort.Max)).toBeUndefined();
		expect(index.compare({ model: agOpus, effort: Effort.Max }, { model: anthOpus, effort: Effort.Max })).toEqual({
			relation: "unknown",
		});
	});

	it("forbids effort-blind catalog fallback when candidate effort is below primary or rejected by AA, and respects maxSupported when effort is undefined", async () => {
		const authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "k-anth");
		authStorage.keys.setRuntime("google-antigravity", "k-ag");
		authStorage.keys.setRuntime("nr-prov", "k-nr");

		const anthOpus = getBundledModel("anthropic", "claude-opus-5-5")!;
		const agOpus = getBundledModel("google-antigravity", "claude-opus-5-5")!;
		const nonReasoning = makeTestModel({
			provider: "nr-prov",
			id: "nr-high-int",
			int: 65,
			reasoning: false,
			class: "nr",
			family: "nr",
			revision: "1.0.0",
		});

		const aaClient = new ArtificialAnalysisClient({
			cachePath: path.join(tempDir, "aa-effort-check.json"),
			envKey: () => "aa_key",
			fetch: async () => new Response(JSON.stringify({ data: [] }), { status: 200 }),
		});
		aaClient.seedCache([
			{
				id: "1",
				name: "Claude Opus 5.5 (Max, Default Fallback)",
				slug: "claude-opus-5-5",
				intelligenceIndex: 59.1,
			},
			{
				id: "2",
				name: "Claude Opus 5.5 (High)",
				slug: "claude-opus-5-5-high",
				intelligenceIndex: 51.8,
			},
		]);

		const qualityIndex = new QualityIndex({ aaClient, settings: Settings.isolated({}) });
		// agOpus caps at High (51.8), while anthOpus supports Max (59.1): undefined effort must resolve to 51.8 for agOpus, not 59.1.
		expect(aaClient.getScore(anthOpus, undefined)).toBeCloseTo(59.1, 5);
		expect(aaClient.getScore(agOpus, undefined)).toBeCloseTo(51.8, 5);
		expect(
			qualityIndex.compare({ model: agOpus, effort: undefined }, { model: anthOpus, effort: undefined }),
		).toMatchObject({
			relation: "worse",
			source: "aa",
		});

		// Lower-effort candidates (:low, :off) missing from AA must NOT fall back to effort-blind catalog Model.int (57.6 == 57.6).
		expect(
			qualityIndex.compare({ model: agOpus, effort: Effort.Low }, { model: anthOpus, effort: Effort.Max }).relation,
		).toBe("unknown");
		expect(
			qualityIndex.compare({ model: agOpus, effort: "off" }, { model: anthOpus, effort: Effort.Max }).relation,
		).toBe("unknown");
		// Without AA, bare primary (`effort: undefined`) vs candidate `:low` or `:off` must also be `"unknown"` (never catalog `"equal"`).
		const noAaIndex = new QualityIndex({ settings: Settings.isolated({}) });
		expect(
			noAaIndex.compare({ model: agOpus, effort: Effort.Low }, { model: anthOpus, effort: undefined }).relation,
		).toBe("unknown");
		expect(noAaIndex.compare({ model: agOpus, effort: "off" }, { model: anthOpus, effort: undefined }).relation).toBe(
			"unknown",
		);
		const registry = makeFakeRegistry([anthOpus, agOpus, nonReasoning], authStorage);
		vi.spyOn(authStorage.health, "model").mockImplementation(async provider => ({
			state: provider === "anthropic" ? "depleted" : "healthy",
			accounts: [
				{
					credentialId: 1,
					credentialType: "oauth",
					state: provider === "anthropic" ? "depleted" : "healthy",
					remainingFraction: provider === "anthropic" ? 0 : 1.0,
				},
			],
		}));

		try {
			// Check that :low and :off are rejected (not admitted via effort-blind catalog fallback) when primary is :max,
			// and non-reasoning is rejected when primary is reasoning.
			const routedMax = await routeModels({
				patterns: [
					"anthropic/claude-opus-5-5:max",
					"google-antigravity/claude-opus-5-5:low",
					"google-antigravity/claude-opus-5-5:off",
					"nr-prov/nr-high-int",
				],
				settings: Settings.isolated({ "routing.expandCandidates": false }),
				registry,
				authStorage,
				qualityIndex,
			});
			expect(routedMax.chosen).toBeUndefined();
			expect(routedMax.patterns[0]).toBe("anthropic/claude-opus-5-5:max");

			// With tolerance=8.0, :high (delta=-7.3 on AA) is admitted while :low, :off, and non-reasoning are still rejected.
			const routedToleratedHigh = await routeModels({
				patterns: [
					"anthropic/claude-opus-5-5:max",
					"google-antigravity/claude-opus-5-5:low",
					"google-antigravity/claude-opus-5-5:off",
					"google-antigravity/claude-opus-5-5:high",
					"nr-prov/nr-high-int",
				],
				settings: Settings.isolated({ "routing.expandCandidates": false, "routing.qualityTolerance": 8.0 }),
				registry,
				authStorage,
				qualityIndex,
			});
			expect(routedToleratedHigh.chosen?.selector).toBe("google-antigravity/claude-opus-5-5:high");

			// Also when primary has undefined effort on a reasoning model, non-reasoning, :low, and :off candidates are rejected (even without AA).
			const routedUndefinedEffort = await routeModels({
				patterns: [
					"anthropic/claude-opus-5-5",
					"google-antigravity/claude-opus-5-5:low",
					"google-antigravity/claude-opus-5-5:off",
					"nr-prov/nr-high-int",
				],
				settings: Settings.isolated({ "routing.expandCandidates": false }),
				registry,
				authStorage,
				qualityIndex: noAaIndex,
			});
			expect(routedUndefinedEffort.chosen).toBeUndefined();
			expect(routedUndefinedEffort.patterns[0]).toBe("anthropic/claude-opus-5-5");
		} finally {
			authStorage.close();
		}
	});

	it("maps aliases, effort suffixes, :auto max effort, and unmapped minimal effort deterministically", () => {
		expect(normalizeAaBaseSlug("openai-codex/gpt-6.1-sol")).toBe("gpt-6-1-sol");
		expect(normalizeAaBaseSlug("kimi-code/k3.1-pro")).toBe("kimi-k3-1-pro");
		expect(normalizeAaBaseSlug("kimi-code/k3.1-pro-highspeed")).toBe("kimi-k3-1-pro");
		expect(normalizeAaBaseSlug("xai-oauth/grok-4.20-multi-agent-0309")).toBe("grok-4-20-0309");
		expect(normalizeAaBaseSlug("xai-oauth/grok-build")).toBe("grok-build-0-1-06-16");
		expect(normalizeAaBaseSlug("cursor/cursor-grok-4-7")).toBe("grok-4-7");

		const aaClient = new ArtificialAnalysisClient({
			cachePath: path.join(tempDir, "aa-map.json"),
			envKey: () => "aa_key",
			fetch: async () => new Response(JSON.stringify({ data: [] }), { status: 200 }),
		});
		aaClient.seedCache([
			{
				id: "1",
				name: "Claude Opus 5.5 (Max, Default Fallback)",
				slug: "claude-opus-5-5",
				intelligenceIndex: 59.1,
			},
			{
				id: "2",
				name: "Claude Opus 5.5 (High)",
				slug: "claude-opus-5-5-high",
				intelligenceIndex: 51.8,
			},
			{
				id: "3",
				name: "Gemini 4 Argon (High)",
				slug: "gemini-4-argon",
				intelligenceIndex: 50.4,
			},
			{
				id: "4",
				name: "Kimi K3.1 Pro",
				slug: "kimi-k3-1-pro",
				intelligenceIndex: 46.5,
			},
		]);

		const opus = getBundledModel("anthropic", "claude-opus-5-5")!;
		const argon = getBundledModel("google-antigravity", "gemini-4-argon")!;
		const kimi = getBundledModel("kimi-code", "k3.1-pro")!;

		// :auto resolves to max supported effort (`max` for opus -> 59.1; `high` for argon -> 50.4).
		expect(aaClient.getScore(opus, "auto")).toBeCloseTo(59.1, 5);
		expect(aaClient.getScore(opus, Effort.High)).toBeCloseTo(51.8, 5);
		expect(aaClient.getScore(argon, "auto")).toBeCloseTo(50.4, 5);
		expect(aaClient.getScore(argon, Effort.Low)).toBeUndefined();
		expect(aaClient.getScore(kimi, Effort.Low)).toBeCloseTo(46.5, 5);
		expect(aaClient.getScore(opus, Effort.Minimal)).toBeUndefined();
	});

	it("handles AA pagination, cache TTL, stale-while-revalidate, 429 Retry-After, 401 key disable, and offline fallback", async () => {
		const authStorage = await AuthStorage.create(path.join(tempDir, "auth.db"));
		await authStorage.credentials.set("artificial-analysis", {
			type: "api_key",
			key: "stored_key_1",
		});

		let nowMs = 1_700_000_000_000;
		const seenHeaders: string[] = [];
		const seenUrls: string[] = [];
		let mode: "paginate" | "429" | "401" | "offline" | "updated" = "paginate";

		const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			seenUrls.push(url);
			const headers = new Headers(init?.headers);
			seenHeaders.push(headers.get("x-api-key") ?? "");

			if (mode === "offline") {
				throw new Error("ECONNREFUSED simulated offline");
			}
			if (mode === "401") {
				return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 });
			}
			if (mode === "429") {
				return new Response(JSON.stringify({ error: "Rate limit" }), {
					status: 429,
					headers: { "Retry-After": "120", "X-RateLimit-Remaining": "0" },
				});
			}
			if (mode === "updated") {
				return new Response(
					JSON.stringify({
						pagination: { page: 1, page_size: 200, total_pages: 1, has_more: false },
						data: [
							{
								id: "u1",
								name: "Claude Opus 5.5 (High)",
								slug: "claude-opus-5-5-high",
								evaluations: { artificial_analysis_intelligence_index: 55.0 },
								performance: { median_output_tokens_per_second: 110 },
							},
						],
					}),
					{ status: 200, headers: { "X-RateLimit-Remaining": "95" } },
				);
			}

			const parsedUrl = new URL(url);
			const page = Number(parsedUrl.searchParams.get("page") ?? "1");
			if (page === 1) {
				return new Response(
					JSON.stringify({
						pagination: { page: 1, page_size: 200, total_pages: 2, has_more: true },
						data: [
							{
								id: "u1",
								name: "Claude Opus 5.5 (High)",
								slug: "claude-opus-5-5-high",
								evaluations: { artificial_analysis_intelligence_index: 51.8 },
								performance: { median_output_tokens_per_second: 107 },
							},
						],
					}),
					{ status: 200, headers: { "X-RateLimit-Remaining": "99" } },
				);
			}
			return new Response(
				JSON.stringify({
					pagination: { page: 2, page_size: 200, total_pages: 2, has_more: false },
					data: [
						{
							id: "u2",
							name: "Gemini 4 Argon (High)",
							slug: "gemini-4-argon",
							evaluations: { artificial_analysis_intelligence_index: 50.4 },
						},
					],
				}),
				{ status: 200, headers: { "X-RateLimit-Remaining": "98" } },
			);
		});

		const cachePath = path.join(tempDir, "cache", "artificial-analysis.json");
		const client = new ArtificialAnalysisClient({
			authStorage,
			cachePath,
			fetch: mockFetch as unknown as typeof globalThis.fetch,
			now: () => nowMs,
			ttlHours: () => 6,
			envKey: () => "env_fallback_key",
		});

		const opus = getBundledModel("anthropic", "claude-opus-5-5")!;
		const argon = getBundledModel("google-antigravity", "gemini-4-argon")!;

		try {
			// Cold cache: getScore is non-blocking (returns undefined immediately) and starts single-flight refresh.
			expect(client.getScore(opus, Effort.High)).toBeUndefined();
			expect(client.isInFlight).toBe(true);
			await client.refreshInBackground();

			// AuthStorage key took precedence over envKey, and both pages were fetched.
			expect(seenHeaders).toEqual(["stored_key_1", "stored_key_1"]);
			expect(seenUrls).toHaveLength(2);
			expect(client.getScore(opus, Effort.High)).toBeCloseTo(51.8, 5);
			expect(client.getScore(argon, Effort.High)).toBeCloseTo(50.4, 5);

			// Disk cache written with attribution and fetchedAt.
			const diskRaw = JSON.parse(await fs.readFile(cachePath, "utf8")) as {
				attribution: string;
				fetchedAt: number;
				models: unknown[];
			};
			expect(diskRaw.attribution).toBe(AA_ATTRIBUTION);
			expect(diskRaw.fetchedAt).toBe(nowMs);
			expect(diskRaw.models).toHaveLength(2);

			// Within 6h TTL: no new network calls.
			nowMs += 2 * 60 * 60 * 1000;
			expect(client.getScore(opus, Effort.High)).toBeCloseTo(51.8, 5);
			expect(seenUrls).toHaveLength(2);

			// Past 6h TTL + offline: stale-while-revalidate serves last-good 51.8 and retains cache when fetch fails.
			nowMs += 5 * 60 * 60 * 1000;
			mode = "offline";
			expect(client.getScore(opus, Effort.High)).toBeCloseTo(51.8, 5);
			await client.refreshInBackground();
			expect(client.getScore(opus, Effort.High)).toBeCloseTo(51.8, 5);

			// 429 Retry-After=120s: backs off for 120s, keeping last-good cache.
			mode = "429";
			const callsBefore429 = seenUrls.length;
			await client.refreshInBackground();
			expect(seenUrls.length).toBe(callsBefore429 + 1);
			nowMs += 30_000; // still inside 120s Retry-After
			await client.refreshInBackground();
			expect(seenUrls.length).toBe(callsBefore429 + 1);

			// Advance past Retry-After, trigger 401: disables AA for `stored_key_1`.
			nowMs += 100_000;
			mode = "401";
			await client.refreshInBackground();
			expect(client.getScore(opus, Effort.High)).toBeUndefined();
			const callsAfter401 = seenUrls.length;
			await client.refreshInBackground();
			expect(seenUrls.length).toBe(callsAfter401); // still disabled for same key

			// Rotating key in AuthStorage re-enables AA automatically.
			await authStorage.credentials.set("artificial-analysis", {
				type: "api_key",
				key: "stored_key_2",
			});
			mode = "updated";
			expect(client.getScore(opus, Effort.High)).toBeCloseTo(51.8, 5);
			await client.refreshInBackground();
			expect(client.getScore(opus, Effort.High)).toBeCloseTo(55.0, 5);
		} finally {
			authStorage.close();
		}
	});
});

describe("Capacity Router", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-capacity-router-"));
		resetProviderInFlightForTests();
	});

	afterEach(async () => {
		resetProviderInFlightForTests();
		vi.restoreAllMocks();
		await fs.rm(tempDir, { recursive: true, force: true });
	});

	it("keeps primary when healthy (hysteresis) and switches when primary is depleted or in reserve", async () => {
		const authStorage = await AuthStorage.create(":memory:");
		const primary = makeTestModel({
			provider: "anthropic",
			id: "claude-opus-5-5",
			int: 57.6,
			class: "anthropic",
			family: "opus",
			revision: "5.5.0",
			efforts: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
		});
		const mirror = makeTestModel({
			provider: "google-antigravity",
			id: "claude-opus-5-5",
			int: 57.6,
			class: "anthropic",
			family: "opus",
			revision: "5.5.0",
			efforts: [Effort.Low, Effort.Medium, Effort.High],
		});
		const registry = makeFakeRegistry([primary, mirror], authStorage);
		const settings = Settings.isolated({
			"routing.switchThreshold": 0.35,
		});

		let primaryHealth: ModelUsageHealth = {
			state: "healthy",
			accounts: [{ credentialId: 1, credentialType: "oauth", state: "healthy", remainingFraction: 0.5 }],
		};
		const mirrorHealth: ModelUsageHealth = {
			state: "healthy",
			accounts: [{ credentialId: 2, credentialType: "oauth", state: "healthy", remainingFraction: 1.0 }],
		};
		vi.spyOn(authStorage.health, "model").mockImplementation(async provider =>
			provider === "anthropic" ? primaryHealth : mirrorHealth,
		);

		try {
			// Primary weight 0.5 >= 0.35 * 1.0 -> hysteresis keeps primary first.
			const kept = await routeModels({
				role: "default",
				patterns: ["anthropic/claude-opus-5-5:high"],
				settings,
				registry,
				authStorage,
			});
			expect(kept.patterns[0]).toBe("anthropic/claude-opus-5-5:high");
			expect(kept.note).toContain(CAPACITY_ROUTER_MARKER);
			expect(kept.note).toContain("kept primary");

			// Primary enters reserve -> switches to mirror.
			primaryHealth = {
				state: "reserve",
				accounts: [{ credentialId: 1, credentialType: "oauth", state: "reserve", remainingFraction: 0.04 }],
			};
			const onReserve = await routeModels({
				role: "default",
				patterns: ["anthropic/claude-opus-5-5:high"],
				settings,
				registry,
				authStorage,
			});
			expect(onReserve.patterns[0]).toBe("google-antigravity/claude-opus-5-5:high");
			expect(onReserve.patterns[1]).toBe("anthropic/claude-opus-5-5:high");
			expect(onReserve.note).toContain(
				"routed anthropic/claude-opus-5-5:high -> google-antigravity/claude-opus-5-5:high",
			);

			// Primary is depleted -> switches to mirror.
			primaryHealth = {
				state: "depleted",
				accounts: [{ credentialId: 1, credentialType: "oauth", state: "depleted", resetsAt: Date.now() + 60_000 }],
			};
			const onDepleted = await routeModels({
				role: "default",
				patterns: ["anthropic/claude-opus-5-5:high"],
				settings,
				registry,
				authStorage,
			});
			expect(onDepleted.patterns[0]).toBe("google-antigravity/claude-opus-5-5:high");

			// Both depleted -> returns original order unchanged so fallback chain degrades normally.
			vi.spyOn(authStorage.health, "model").mockResolvedValue({
				state: "depleted",
				accounts: [{ credentialId: 1, credentialType: "oauth", state: "depleted" }],
			});
			const allExhausted = await routeModels({
				role: "default",
				patterns: ["anthropic/claude-opus-5-5:high", "openai/gpt-4o-mini"],
				settings,
				registry,
				authStorage,
			});
			expect(allExhausted.patterns).toEqual(["anthropic/claude-opus-5-5:high", "openai/gpt-4o-mini"]);
		} finally {
			authStorage.close();
		}
	});

	it("spreads concurrent spawns across 1:1 and 1:2:3 pools in proportion to capacity under DEFAULT settings", async () => {
		const authStorage = await AuthStorage.create(":memory:");
		const mA = makeTestModel({
			provider: "prov-a",
			id: "claude-opus-5-5",
			int: 58,
			class: "anthropic",
			family: "opus",
			revision: "5.5.0",
			efforts: [Effort.High],
		});
		const mB = makeTestModel({
			provider: "prov-b",
			id: "claude-opus-5-5",
			int: 58,
			class: "anthropic",
			family: "opus",
			revision: "5.5.0",
			efforts: [Effort.High],
		});
		const mC = makeTestModel({
			provider: "prov-c",
			id: "claude-opus-5-5",
			int: 58,
			class: "anthropic",
			family: "opus",
			revision: "5.5.0",
			efforts: [Effort.High],
		});
		const defaultSettings = Settings.isolated({});

		try {
			// 1) 1:1 pool with DEFAULT settings (switchThreshold = 0.35): 12 concurrent spawns split 6:6.
			const reg11 = makeFakeRegistry([mA, mB], authStorage);
			vi.spyOn(authStorage.health, "model").mockImplementation(async () => ({
				state: "healthy",
				accounts: [
					{
						credentialId: 1,
						credentialType: "oauth" as const,
						state: "healthy" as const,
						remainingFraction: 1.0,
					},
				],
			}));
			const releases11: Array<() => void> = [];
			const counts11: Record<string, number> = { "prov-a": 0, "prov-b": 0 };
			for (let i = 0; i < 12; i++) {
				const res = await routeModels({
					patterns: ["prov-a/claude-opus-5-5:high"],
					settings: defaultSettings,
					registry: reg11,
					authStorage,
					recordPlacement: true,
				});
				const chosenProvider = res.chosen!.model.provider;
				counts11[chosenProvider] = (counts11[chosenProvider] ?? 0) + 1;
				if (res.releasePlacement) releases11.push(res.releasePlacement);
			}
			expect(counts11["prov-a"]).toBe(6);
			expect(counts11["prov-b"]).toBe(6);
			for (const rel of releases11) rel();

			// 2) 1:2:3 pool with DEFAULT settings: 12 concurrent spawns split 2:4:6 in proportion to capacity.
			const reg123 = makeFakeRegistry([mA, mB, mC], authStorage);
			vi.spyOn(authStorage.health, "model").mockImplementation(async provider => {
				const count = provider === "prov-a" ? 1 : provider === "prov-b" ? 2 : 3;
				return {
					state: "healthy",
					accounts: Array.from({ length: count }, (_, idx) => ({
						credentialId: idx + 1,
						credentialType: "oauth" as const,
						state: "healthy" as const,
						remainingFraction: 1.0,
					})),
				};
			});

			const releases123: Array<() => void> = [];
			const counts123: Record<string, number> = { "prov-a": 0, "prov-b": 0, "prov-c": 0 };
			for (let i = 0; i < 12; i++) {
				const res = await routeModels({
					patterns: ["prov-a/claude-opus-5-5:high"],
					settings: defaultSettings,
					registry: reg123,
					authStorage,
					recordPlacement: true,
				});
				const chosenProvider = res.chosen!.model.provider;
				counts123[chosenProvider] = (counts123[chosenProvider] ?? 0) + 1;
				if (res.releasePlacement) releases123.push(res.releasePlacement);
			}

			expect(counts123["prov-c"]).toBeGreaterThan(counts123["prov-b"]!);
			expect(counts123["prov-b"]).toBeGreaterThan(counts123["prov-a"]!);
			expect(counts123["prov-a"]).toBeGreaterThanOrEqual(1);
			expect(getProviderInFlight("prov-a") + getProviderInFlight("prov-b") + getProviderInFlight("prov-c")).toBe(12);

			for (const rel of releases123) rel();
			expect(getProviderInFlight("prov-a")).toBe(0);
			expect(getProviderInFlight("prov-b")).toBe(0);
			expect(getProviderInFlight("prov-c")).toBe(0);
		} finally {
			authStorage.close();
		}
	});

	it("prioritizes non-degrading candidates ahead of lower-quality tolerated candidates when qualityTolerance > 0 and never subtracts deltas across sources", async () => {
		const authStorage = await AuthStorage.create(":memory:");
		const primary = makeTestModel({
			provider: "prov-primary",
			id: "m-primary",
			int: 58,
			class: "anthropic",
			family: "opus",
			revision: "5.5.0",
			efforts: [Effort.High],
		});
		const equalMirror = makeTestModel({
			provider: "prov-equal",
			id: "m-equal",
			int: 58,
			class: "anthropic",
			family: "opus",
			revision: "5.5.0",
			efforts: [Effort.High],
		});
		const degradedCandidate = makeTestModel({
			provider: "prov-degraded",
			id: "m-degraded",
			int: 56,
			class: "other",
			family: "other",
			revision: "1.0.0",
			efforts: [Effort.High],
		});
		const registry = makeFakeRegistry([primary, equalMirror, degradedCandidate], authStorage);

		vi.spyOn(authStorage.health, "model").mockImplementation(async provider => {
			if (provider === "prov-primary") {
				return {
					state: "depleted",
					accounts: [{ credentialId: 1, credentialType: "oauth", state: "depleted" }],
				};
			}
			// Degraded candidate has much higher pool capacity (5 accounts) than equalMirror (1 account).
			const acctCount = provider === "prov-degraded" ? 5 : 1;
			return {
				state: "healthy",
				accounts: Array.from({ length: acctCount }, (_, idx) => ({
					credentialId: idx + 1,
					credentialType: "oauth" as const,
					state: "healthy" as const,
					remainingFraction: 1.0,
				})),
			};
		});

		try {
			const out = await routeModels({
				patterns: ["prov-primary/m-primary:high"],
				settings: Settings.isolated({
					"routing.qualityTolerance": 3.0,
					"routing.switchThreshold": 0.35,
				}),
				registry,
				authStorage,
			});
			// Non-degrading equalMirror must win over degradedCandidate despite degradedCandidate having 5x capacity.
			expect(out.chosen?.model.provider).toBe("prov-equal");
			expect(out.patterns[0]).toBe("prov-equal/m-equal:high");
			// A weaker model found only by catalog expansion is never admitted, whatever the tolerance.
			expect(out.patterns).not.toContain("prov-degraded/m-degraded:high");

			// The same weaker model listed in the chain is admitted within tolerance, after the equal mirror.
			const declared = await routeModels({
				patterns: ["prov-primary/m-primary:high", "prov-degraded/m-degraded:high"],
				settings: Settings.isolated({
					"routing.qualityTolerance": 3.0,
					"routing.switchThreshold": 0.35,
				}),
				registry,
				authStorage,
			});
			expect(declared.chosen?.model.provider).toBe("prov-equal");
			expect(declared.patterns.indexOf("prov-equal/m-equal:high")).toBeLessThan(
				declared.patterns.indexOf("prov-degraded/m-degraded:high"),
			);
		} finally {
			authStorage.close();
		}
	});

	it("never places a lower-quality candidate (beyond tolerance) ahead of the primary across randomised inputs", async () => {
		const authStorage = await AuthStorage.create(":memory:");
		// Deterministic PRNG (Mulberry32) for reproducible property testing.
		let seed = 0x20261106;
		const rand = () => {
			seed |= 0;
			seed = (seed + 0x6d2b79f5) | 0;
			let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
			t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
			return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
		};

		try {
			for (let trial = 0; trial < 120; trial++) {
				resetProviderInFlightForTests();
				const tolerance = rand() < 0.5 ? 0 : Math.round(rand() * 30) / 10;
				const primaryInt = 40 + Math.round(rand() * 200) / 10;
				const models: Model[] = [
					makeTestModel({
						provider: "p0",
						id: "m0",
						int: primaryInt,
						class: "vendor-0",
						family: "fam-0",
						revision: "1.0.0",
						efforts: [Effort.High],
					}),
				];
				const healthByProvider = new Map<string, ModelUsageHealth>();
				const states: Array<"healthy" | "reserve" | "depleted" | "unknown"> = [
					"healthy",
					"reserve",
					"depleted",
					"unknown",
				];
				for (let k = 0; k < 8; k++) {
					const provider = `p${k}`;
					if (k > 0) {
						const candidateInt = 30 + Math.round(rand() * 300) / 10;
						models.push(
							makeTestModel({
								provider,
								id: `m${k}`,
								int: candidateInt,
								class: `vendor-${k}`,
								family: `fam-${k}`,
								revision: "1.0.0",
								efforts: [Effort.High],
							}),
						);
					}
					const st = states[Math.floor(rand() * states.length)]!;
					const rem = 0.05 + rand() * 0.95;
					const acctCount = 1 + Math.floor(rand() * 3);
					healthByProvider.set(provider, {
						state: st,
						accounts:
							st === "unknown"
								? []
								: Array.from({ length: acctCount }, (_, idx) => ({
										credentialId: idx + 1,
										credentialType: "oauth" as const,
										state: st,
										remainingFraction: rem,
									})),
					});
					const inflight = Math.floor(rand() * 3);
					for (let f = 0; f < inflight; f++) incrementProviderInFlight(provider);
				}

				vi.spyOn(authStorage.health, "model").mockImplementation(
					async provider => healthByProvider.get(provider) ?? { state: "unknown", accounts: [] },
				);

				const registry = makeFakeRegistry(models, authStorage);
				const settings = Settings.isolated({
					"routing.qualityTolerance": tolerance,
					"routing.switchThreshold": 0.35,
				});
				const out = await routeModels({
					patterns: ["p0/m0:high", "p1/m1:high", "p2/m2:high"],
					settings,
					registry,
					authStorage,
				});

				const firstSelector = out.patterns[0]!;
				const firstProvider = firstSelector.split("/")[0]!;
				const chosenModel = models.find(m => m.provider === firstProvider)!;
				expect(chosenModel).toBeDefined();
				if (chosenModel.provider !== "p0") {
					expect(chosenModel.int!).toBeGreaterThanOrEqual(primaryInt - tolerance - 1e-9);
				}
				const hasEligibleNonDegrading = models.some(m => {
					const st = healthByProvider.get(m.provider)?.state;
					const eligible = st === "healthy" || st === "unknown";
					return eligible && (m.int ?? 0) >= primaryInt - 1e-9;
				});
				if (hasEligibleNonDegrading) {
					expect(chosenModel.int!).toBeGreaterThanOrEqual(primaryInt - 1e-9);
				}
			}
		} finally {
			authStorage.close();
		}
	});

	it("adopts accounts added live in agent.db at the next call without restart", async () => {
		unpauseAntigravity();
		const dbPath = path.join(tempDir, "shared-agent.db");
		const authReader = await AuthStorage.create(dbPath);
		const authWriter = await AuthStorage.create(dbPath);

		const primary = makeTestModel({
			provider: "anthropic",
			id: "claude-opus-5-5",
			int: 57.6,
			class: "anthropic",
			family: "opus",
			revision: "5.5.0",
			efforts: [Effort.High],
		});
		const sibling = makeTestModel({
			provider: "google-antigravity",
			id: "claude-opus-5-5",
			int: 57.6,
			class: "anthropic",
			family: "opus",
			revision: "5.5.0",
			efforts: [Effort.High],
		});

		try {
			await authReader.credentials.set("anthropic", {
				type: "oauth",
				access: "tok-a",
				refresh: "ref-a",
				expires: Date.now() + 3600_000,
				email: "a@example.com",
			});
			const registry = new ModelRegistry(authReader, path.join(tempDir, "models.yml"));
			vi.spyOn(registry, "getAvailable").mockImplementation(() => {
				const out: Model[] = [];
				if (authReader.credentials.has("anthropic")) out.push(primary);
				if (authReader.credentials.has("google-antigravity")) out.push(sibling);
				return out;
			});
			vi.spyOn(registry, "find").mockImplementation((prov, id) => {
				if (prov === "anthropic" && id === "claude-opus-5-5") return primary;
				if (prov === "google-antigravity" && id === "claude-opus-5-5") return sibling;
				return undefined;
			});

			vi.spyOn(authReader.health, "model").mockImplementation(async provider => {
				const entries = authReader.credentials.list(provider);
				if (provider === "anthropic") {
					return {
						state: "depleted",
						accounts: entries.map(e => ({
							credentialId: e.id,
							credentialType: "oauth" as const,
							state: "depleted" as const,
						})),
					};
				}
				return {
					state: entries.length > 0 ? "healthy" : "depleted",
					accounts: entries.map(e => ({
						credentialId: e.id,
						credentialType: "oauth" as const,
						state: "healthy" as const,
						remainingFraction: 0.95,
					})),
				};
			});

			// Before writer adds google-antigravity account: only anthropic exists and is depleted.
			const beforeAdd = await routeModels({
				patterns: ["anthropic/claude-opus-5-5:high"],
				registry,
				authStorage: authReader,
			});
			expect(beforeAdd.patterns[0]).toBe("anthropic/claude-opus-5-5:high");

			// External writer process commits a new google-antigravity OAuth account into SQLite.
			await authWriter.credentials.set("google-antigravity", {
				type: "oauth",
				access: "tok-g",
				refresh: "ref-g",
				expires: Date.now() + 3600_000,
				email: "g@example.com",
			});

			// Next routeModels call on authReader adopts the external change and routes to google-antigravity!
			const afterAdd = await routeModels({
				patterns: ["anthropic/claude-opus-5-5:high"],
				registry,
				authStorage: authReader,
			});
			expect(afterAdd.patterns[0]).toBe("google-antigravity/claude-opus-5-5:high");
		} finally {
			authReader.close();
			authWriter.close();
		}
	});

	it("immediately drops a model removed from the catalog and admits a model added to the catalog", async () => {
		const authStorage = await AuthStorage.create(":memory:");
		const primary = makeTestModel({
			provider: "anthropic",
			id: "claude-opus-5-5",
			int: 57.6,
			class: "anthropic",
			family: "opus",
			revision: "5.5.0",
			efforts: [Effort.High],
		});
		const candidateB = makeTestModel({
			provider: "google-antigravity",
			id: "claude-opus-5-5",
			int: 57.6,
			class: "anthropic",
			family: "opus",
			revision: "5.5.0",
			efforts: [Effort.High],
		});
		const candidateC = makeTestModel({
			provider: "openai-codex",
			id: "gpt-6-astra",
			int: 58.2,
			class: "openai",
			family: "gpt",
			revision: "6.0.0",
			efforts: [Effort.High],
		});

		const registry = makeFakeRegistry([primary, candidateB], authStorage);
		vi.spyOn(authStorage.health, "model").mockImplementation(async provider =>
			provider === "anthropic"
				? {
						state: "depleted",
						accounts: [{ credentialId: 1, credentialType: "oauth", state: "depleted" }],
					}
				: {
						state: "healthy",
						accounts: [{ credentialId: 2, credentialType: "oauth", state: "healthy", remainingFraction: 0.9 }],
					},
		);

		try {
			// Initially candidateB is in the catalog and chosen.
			const step1 = await routeModels({
				patterns: ["anthropic/claude-opus-5-5:high"],
				registry,
				authStorage,
			});
			expect(step1.patterns[0]).toBe("google-antigravity/claude-opus-5-5:high");

			// candidateB disappears from the catalog -> no longer a candidate on the next call.
			registry.setModels([primary]);
			const step2 = await routeModels({
				patterns: ["anthropic/claude-opus-5-5:high"],
				registry,
				authStorage,
			});
			expect(step2.patterns).toEqual(["anthropic/claude-opus-5-5:high"]);

			// candidateC appears in the catalog -> immediately becomes a candidate on the next call.
			registry.setModels([primary, candidateC]);
			const step3 = await routeModels({
				patterns: ["anthropic/claude-opus-5-5:high"],
				registry,
				authStorage,
			});
			expect(step3.patterns[0]).toBe("openai-codex/gpt-6-astra:high");
		} finally {
			authStorage.close();
		}
	});

	it("honours accountPools restrictions per provider", async () => {
		const authStorage = await AuthStorage.create(path.join(tempDir, "pools.db"));
		await authStorage.credentials.set("anthropic", {
			type: "oauth",
			access: "a-tok",
			refresh: "a-ref",
			expires: Date.now() + 3600_000,
			email: "allowed@example.com",
		});
		await authStorage.credentials.set("google-antigravity", {
			type: "oauth",
			access: "g-tok",
			refresh: "g-ref",
			expires: Date.now() + 3600_000,
			email: "other@example.com",
		});

		const primary = makeTestModel({
			provider: "anthropic",
			id: "claude-opus-5-5",
			int: 57.6,
			class: "anthropic",
			family: "opus",
			revision: "5.5.0",
			efforts: [Effort.High],
		});
		const mirror = makeTestModel({
			provider: "google-antigravity",
			id: "claude-opus-5-5",
			int: 57.6,
			class: "anthropic",
			family: "opus",
			revision: "5.5.0",
			efforts: [Effort.High],
		});
		const registry = makeFakeRegistry([primary, mirror], authStorage);

		vi.spyOn(authStorage.health, "model").mockImplementation(async provider => {
			const creds = authStorage.credentials.list(provider);
			return {
				state: "healthy",
				accounts: creds.map(c => ({
					credentialId: c.id,
					credentialType: "oauth" as const,
					state: "healthy" as const,
					remainingFraction: provider === "google-antigravity" ? 1.0 : 0.4,
				})),
			};
		});

		try {
			// Restrict google-antigravity to an account that does not exist, excluding it from the pool.
			const routed = await routeModels({
				patterns: ["anthropic/claude-opus-5-5:high"],
				settings: Settings.isolated({ "routing.switchThreshold": 0.9 }),
				registry,
				authStorage,
				accountPools: {
					"google-antigravity": ["missing@example.com"],
				},
			});
			expect(routed.patterns).toEqual(["anthropic/claude-opus-5-5:high"]);
		} finally {
			authStorage.close();
		}
	});

	it("keeps routeModels p95 under 2 ms for 20 candidates with a warm AA cache, per-subagent Settings overlays, and zero sync I/O", async () => {
		const authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("artificial-analysis", "aa-bench-key");
		const aaCacheDir = path.join(tempDir, "cache");
		await fs.mkdir(aaCacheDir, { recursive: true });
		const models: Model[] = [];
		const aaRows: Array<{ id: string; name: string; slug: string; intelligenceIndex: number }> = [];
		for (let i = 0; i < 20; i++) {
			const provider = `prov-${i % 5}`;
			authStorage.keys.setRuntime(provider, `key-${provider}`);
			models.push(
				makeTestModel({
					provider,
					id: `model-${i}`,
					int: 55 + (i % 4),
					class: `vendor-${i % 4}`,
					family: `fam-${i % 4}`,
					revision: "1.0.0",
					efforts: [Effort.Low, Effort.Medium, Effort.High],
				}),
			);
			aaRows.push({
				id: `aa-${i}`,
				name: `Model ${i} (High)`,
				slug: `model-${i}-high`,
				intelligenceIndex: 55 + (i % 4),
			});
		}
		const aaClient = new ArtificialAnalysisClient({
			cachePath: path.join(aaCacheDir, "artificial-analysis.json"),
			authStorage,
			fetch: async () => new Response(JSON.stringify({ data: aaRows }), { status: 200 }),
		});
		await aaClient.refreshInBackground();

		const registry = makeFakeRegistry(models, authStorage);
		vi.spyOn(authStorage.health, "model").mockImplementation(async provider => ({
			state: "healthy",
			accounts: [
				{
					credentialId: 1,
					credentialType: "oauth",
					state: "healthy",
					remainingFraction: provider === "prov-0" ? 0.2 : 0.9,
					drainUrgency: provider === "prov-2" ? 1.5 : 0.8,
				},
			],
		}));

		try {
			// Warmup JIT, shared AA client, and scope cache.
			for (let i = 0; i < 15; i++) {
				const overlay = Settings.isolated({
					"routing.switchThreshold": 0.35,
					"routing.expandCandidates": true,
				});
				await routeModels({
					role: "task",
					patterns: ["prov-0/model-0:high"],
					settings: overlay,
					registry,
					authStorage,
				});
			}

			const readFileSyncSpy = vi.spyOn(fsSync, "readFileSync");
			const samples: number[] = [];
			for (let i = 0; i < 100; i++) {
				// Create a fresh Settings instance per call, matching createSubagentSettings per subagent spawn.
				const perSpawnSettings = Settings.isolated({
					"routing.switchThreshold": 0.35,
					"routing.expandCandidates": true,
				});
				const t0 = performance.now();
				const res = await routeModels({
					role: "task",
					patterns: ["prov-0/model-0:high"],
					settings: perSpawnSettings,
					registry,
					authStorage,
				});
				samples.push(performance.now() - t0);
				expect(res.patterns.length).toBeGreaterThan(1);
			}
			expect(readFileSyncSpy).not.toHaveBeenCalled();
			samples.sort((a, b) => a - b);
			const p95 = samples[Math.floor(samples.length * 0.95)]!;
			expect(p95).toBeLessThan(2.0);
		} finally {
			authStorage.close();
		}
	});
});

describe("Capacity Router under a preset execution", () => {
	const DEFAULT = "prov-default/m-default:high";
	const MIRROR = "prov-mirror/m-default:high";
	const FIRST = "prov-first/m-first:high";
	const SECOND = "prov-second/m-second:high";
	const STRANGER = "prov-stranger/m-stranger:high";
	const ALLOWED = [DEFAULT, MIRROR, FIRST, SECOND, STRANGER].map(selector => selector.replace(/:high$/, ""));
	type Pool = "depleted" | { accounts: number; remaining?: number };
	let authStorage: AuthStorage;

	beforeEach(async () => {
		resetProviderInFlightForTests();
		authStorage = await AuthStorage.create(":memory:");
	});

	afterEach(() => {
		resetProviderInFlightForTests();
		vi.restoreAllMocks();
		authStorage.close();
	});

	function fixtureModel(provider: string, id: string, int: number, family = id, contextWindow?: number): Model {
		return makeTestModel({
			provider,
			id,
			int,
			class: "fixture",
			family,
			revision: "1.0.0",
			efforts: [Effort.High],
			contextWindow,
		});
	}
	/** The declared default scores below both fallbacks, as Sol 6.1 does against Fable 5.2. */
	const defaultModel = () => fixtureModel("prov-default", "m-default", 50.3);
	/** The default's own identity served through another provider. */
	const mirrorModel = () => fixtureModel("prov-mirror", "m-default", 50.3);
	const firstFallback = (int = 60) => fixtureModel("prov-first", "m-first", int);
	const secondFallback = () => fixtureModel("prov-second", "m-second", 55);
	/** Allowed by the preset and never named by its default or fallback chain. */
	const strangerModel = () => fixtureModel("prov-stranger", "m-stranger", 62);

	function setPools(pools: Record<string, Pool>): void {
		vi.spyOn(authStorage.health, "model").mockImplementation(async provider => {
			const pool = pools[provider] ?? "depleted";
			if (pool === "depleted") {
				return { state: "depleted", accounts: [{ credentialId: 1, credentialType: "oauth", state: "depleted" }] };
			}
			return {
				state: "healthy",
				accounts: Array.from({ length: pool.accounts }, (_, idx) => ({
					credentialId: idx + 1,
					credentialType: "oauth" as const,
					state: "healthy" as const,
					remainingFraction: pool.remaining ?? 1,
				})),
			};
		});
	}

	/** A preset whose own execution declares "default DEFAULT, fallback FIRST then SECOND". */
	function presetSettings(): Settings {
		const settings = Settings.isolated({ "routing.switchThreshold": 0.35 });
		updateModelPresetExecution(settings, {
			policy: { allowedModels: ALLOWED },
			fallbackChains: { default: [FIRST, SECOND] },
		});
		return settings;
	}
	/** The same chain as plain retry settings, with no preset execution bound. */
	const plainSettings = () =>
		Settings.isolated({ "routing.switchThreshold": 0.35, "retry.fallbackChains": { default: [FIRST, SECOND] } });

	function aaBinding(index: number) {
		return { aaModelId: "fixture-high", aaSlug: "fixture-high", aaEffort: Effort.High, intelligenceIndex: index };
	}
	/** The global AA contract alone: no preset execution, the same chain in retry settings. */
	function globalContractSettings(): Settings {
		return Settings.isolated({
			"routing.switchThreshold": 0.35,
			"retry.fallbackChains": { default: [FIRST, SECOND] },
			modelAAEligibility: {
				version: 1,
				minimumExclusive: 50,
				snapshot: {
					id: "fixture-router",
					fetchedAt: 1,
					sourceUrl: "https://artificialanalysis.ai/models",
					rawSha256: "b".repeat(64),
					rawArtifact: "fixture/router.json",
					methodology: "fixture",
					referenceLabel: "fixture reference profile",
				},
				models: Object.fromEntries(ALLOWED.map(selector => [selector, { high: aaBinding(55) }])),
			},
		});
	}

	const route = (settings: Settings, registry: RouterModelRegistry, extra: { primaryIneligible?: boolean } = {}) =>
		routeModels({ role: "default", patterns: [DEFAULT], settings, registry, authStorage, ...extra });

	it("keeps the declared default while it has capacity, where the same chain without a preset is promoted", async () => {
		const models = [defaultModel(), firstFallback(), secondFallback()];
		// The default is nearly spent; both higher-quality fallbacks have far more capacity.
		setPools({
			"prov-default": { accounts: 1, remaining: 0.2 },
			"prov-first": { accounts: 3 },
			"prov-second": { accounts: 6 },
		});

		const pinned = await route(presetSettings(), makeFakeRegistry(models, authStorage));
		expect(pinned.chosen?.selector).toBe(DEFAULT);
		expect(pinned.patterns).toEqual([DEFAULT, FIRST, SECOND]);
		expect(pinned.note).toContain(`kept primary ${DEFAULT}`);

		const unpinned = await route(plainSettings(), makeFakeRegistry(models, authStorage));
		expect(unpinned.chosen?.selector).toBe(SECOND);
		expect(unpinned.patterns).toEqual([SECOND, FIRST, DEFAULT]);
	});

	it("takes fallbacks in declared order once the default has no eligible capacity", async () => {
		const models = [defaultModel(), firstFallback(), secondFallback()];
		// The later fallback has six times the capacity of the first one.
		setPools({ "prov-first": { accounts: 1 }, "prov-second": { accounts: 6 } });
		const firstDeclared = await route(presetSettings(), makeFakeRegistry(models, authStorage));
		expect(firstDeclared.chosen?.selector).toBe(FIRST);
		expect(firstDeclared.patterns).toEqual([FIRST, SECOND, DEFAULT]);
		expect(firstDeclared.note).toContain(`routed ${DEFAULT} -> ${FIRST}`);

		const unpinned = await route(plainSettings(), makeFakeRegistry(models, authStorage));
		expect(unpinned.chosen?.selector).toBe(SECOND);

		setPools({ "prov-second": { accounts: 6 } });
		const secondDeclared = await route(presetSettings(), makeFakeRegistry(models, authStorage));
		expect(secondDeclared.chosen?.selector).toBe(SECOND);
		expect(secondDeclared.patterns).toEqual([SECOND, DEFAULT]);

		setPools({});
		const exhausted = await route(presetSettings(), makeFakeRegistry(models, authStorage));
		expect(exhausted.chosen).toBeUndefined();
		expect(exhausted.patterns).toEqual([DEFAULT]);
	});

	it("orders declared fallbacks by the preset, not by quality", async () => {
		// The first declared fallback scores well below the default; the second scores above it.
		const models = [defaultModel(), firstFallback(40), secondFallback()];
		setPools({ "prov-first": { accounts: 1 }, "prov-second": { accounts: 6 } });

		const pinned = await route(presetSettings(), makeFakeRegistry(models, authStorage));
		expect(pinned.chosen?.selector).toBe(FIRST);
		expect(pinned.patterns).toEqual([FIRST, SECOND, DEFAULT]);

		// Without a preset the lower-quality entry is never promoted ahead of the primary.
		const unpinned = await route(plainSettings(), makeFakeRegistry(models, authStorage));
		expect(unpinned.chosen?.selector).toBe(SECOND);
		expect(unpinned.patterns).not.toContain(FIRST);
	});

	it("serves a declared fallback with a smaller window than the default while the live context fits it", async () => {
		// Fable 5.2 (1M) falling back to Astra (872K) and Argon (1.05M), in that declared order.
		const models = [
			fixtureModel("prov-default", "m-default", 50.3, "m-default", 1_000_000),
			fixtureModel("prov-mirror", "m-default", 50.3, "m-default", 872_000),
			fixtureModel("prov-first", "m-first", 60, "m-first", 872_000),
			fixtureModel("prov-second", "m-second", 55, "m-second", 1_048_576),
		];
		const registry = makeFakeRegistry(models, authStorage);
		setPools({ "prov-first": { accounts: 1 }, "prov-second": { accounts: 1 } });

		const pinned = await route(presetSettings(), registry);
		expect(pinned.chosen?.selector).toBe(FIRST);
		expect(pinned.patterns).toEqual([FIRST, SECOND, DEFAULT]);

		const overflowing = await routeModels({
			role: "default",
			patterns: [DEFAULT],
			settings: presetSettings(),
			registry,
			authStorage,
			contextFitsModel: model => (model.contextWindow ?? 0) > 900_000,
		});
		expect(overflowing.chosen?.selector).toBe(SECOND);
		expect(overflowing.patterns).toEqual([SECOND, DEFAULT]);

		// A route of the default's own identity can replace a usable default, so it may not shrink the window.
		setPools({ "prov-default": { accounts: 1, remaining: 0.2 }, "prov-mirror": { accounts: 6 } });
		const mirrored = await route(presetSettings(), registry);
		expect(mirrored.chosen?.selector).toBe(DEFAULT);
		expect(mirrored.patterns).not.toContain(MIRROR);

		// Without a preset the smaller window never stands in for the primary.
		setPools({ "prov-first": { accounts: 1 }, "prov-second": { accounts: 1 } });
		const unpinned = await route(plainSettings(), registry);
		expect(unpinned.chosen?.selector).toBe(SECOND);
		expect(unpinned.patterns).not.toContain(FIRST);
	});

	it("still balances the default across routes of its own identity", async () => {
		const models = [defaultModel(), mirrorModel(), firstFallback(), secondFallback()];
		const pools: Record<string, Pool> = {
			"prov-default": { accounts: 1, remaining: 0.2 },
			"prov-mirror": { accounts: 1 },
			"prov-first": { accounts: 6 },
			"prov-second": { accounts: 6 },
		};
		setPools(pools);
		const balanced = await route(presetSettings(), makeFakeRegistry(models, authStorage));
		expect(balanced.chosen?.selector).toBe(MIRROR);
		expect(balanced.patterns).toEqual([MIRROR, DEFAULT, FIRST, SECOND]);

		// Within the switch threshold the declared route itself stays first.
		setPools({ ...pools, "prov-default": { accounts: 1, remaining: 0.5 } });
		const kept = await route(presetSettings(), makeFakeRegistry(models, authStorage));
		expect(kept.chosen?.selector).toBe(DEFAULT);
		expect(kept.patterns).toEqual([DEFAULT, MIRROR, FIRST, SECOND]);

		// Every route of the default spent: only then the first declared fallback serves.
		setPools({ "prov-first": { accounts: 1 }, "prov-second": { accounts: 6 } });
		const fallback = await route(presetSettings(), makeFakeRegistry(models, authStorage));
		expect(fallback.chosen?.selector).toBe(FIRST);
	});

	it("never serves a model the preset did not name as default or fallback", async () => {
		const models = [defaultModel(), firstFallback(), strangerModel()];
		setPools({ "prov-first": { accounts: 1 }, "prov-stranger": { accounts: 9 } });
		const pinned = await route(presetSettings(), makeFakeRegistry(models, authStorage));
		expect(pinned.chosen?.selector).toBe(FIRST);
		expect(pinned.patterns).toEqual([FIRST, DEFAULT]);

		setPools({ "prov-stranger": { accounts: 9 } });
		const exhausted = await route(presetSettings(), makeFakeRegistry(models, authStorage));
		expect(exhausted.chosen).toBeUndefined();
		expect(exhausted.patterns).toEqual([DEFAULT]);

		// Without a preset an equal-or-better connected model is a routing candidate, as before.
		const unpinned = await route(plainSettings(), makeFakeRegistry(models, authStorage));
		expect(unpinned.chosen?.selector).toBe(STRANGER);
	});

	it("walks declared order when the caller already found the default unusable", async () => {
		const models = [defaultModel(), mirrorModel(), firstFallback(), secondFallback()];
		// Usage preflight shape: the provider still reports the default healthy, the caller knows better.
		setPools({
			"prov-default": { accounts: 4 },
			"prov-first": { accounts: 1 },
			"prov-second": { accounts: 6 },
		});
		const pinned = await route(presetSettings(), makeFakeRegistry(models, authStorage), { primaryIneligible: true });
		expect(pinned.chosen?.selector).toBe(FIRST);
		expect(pinned.patterns).toEqual([FIRST, SECOND, DEFAULT]);

		setPools({
			"prov-default": { accounts: 4 },
			"prov-mirror": { accounts: 1 },
			"prov-first": { accounts: 6 },
		});
		const sameIdentity = await route(presetSettings(), makeFakeRegistry(models, authStorage), {
			primaryIneligible: true,
		});
		expect(sameIdentity.chosen?.selector).toBe(MIRROR);
		expect(sameIdentity.patterns).toEqual([MIRROR, FIRST, DEFAULT]);
	});

	it("leaves routing under the global AA contract unchanged, also once a subagent captured it", async () => {
		const models = [defaultModel(), firstFallback(), secondFallback()];
		setPools({
			"prov-default": { accounts: 1, remaining: 0.2 },
			"prov-first": { accounts: 3 },
			"prov-second": { accounts: 6 },
		});
		const parent = globalContractSettings();
		const lazy = await route(parent, makeFakeRegistry(models, authStorage));
		expect(lazy.chosen?.selector).toBe(SECOND);

		const child = Settings.isolated({ "routing.switchThreshold": 0.35 });
		updateModelPresetExecution(
			child,
			modelPresetExecutionForAgent(modelPresetExecutionSnapshot(parent).execution, "worker"),
		);
		const captured = await route(child, makeFakeRegistry(models, authStorage));
		expect(captured.chosen?.selector).toBe(SECOND);
		expect(captured.patterns).toEqual(lazy.patterns);
	});
});

describe("Wiring (structured-subagent, sdk session start, turn-recovery preflight, catalog refresh timer)", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-routing-wiring-"));
		resetProviderInFlightForTests();
	});

	afterEach(async () => {
		resetProviderInFlightForTests();
		vi.restoreAllMocks();
		await fs.rm(tempDir, { recursive: true, force: true });
	});

	it("routes subagent spawns in structured-subagent, sets modelRoute note, and tracks in-flight until child ends", async () => {
		unpauseAntigravity();
		const authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "k-anth");
		authStorage.keys.setRuntime("google-antigravity", "k-ag");
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));

		const opusAnth = getBundledModel("anthropic", "claude-opus-5-5")!;
		const opusAg = getBundledModel("google-antigravity", "claude-opus-5-5")!;
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([opusAnth, opusAg]);

		vi.spyOn(authStorage.health, "model").mockImplementation(async provider =>
			provider === "anthropic"
				? {
						state: "depleted",
						accounts: [{ credentialId: 1, credentialType: "oauth", state: "depleted" }],
					}
				: {
						state: "healthy",
						accounts: [{ credentialId: 2, credentialType: "oauth", state: "healthy", remainingFraction: 0.9 }],
					},
		);

		const workerAgent: AgentDefinition = {
			name: "worker",
			description: "Test worker",
			systemPrompt: "Work.",
			source: "bundled",
			tools: ["read"],
			model: ["@task"],
		};
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [workerAgent],
			projectAgentsDir: null,
		});

		const settings = Settings.isolated({
			"task.isolation.enabled": false,
			"task.maxRecursionDepth": 2,
			modelRoles: {
				task: "anthropic/claude-opus-5-5:high",
			},
		});

		let inFlightDuringChild = 0;
		const dispatched: executorModule.ExecutorOptions[] = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			dispatched.push(options);
			inFlightDuringChild = getProviderInFlight("google-antigravity");
			options.onRoutingPlacementEnd?.();
			return {
				index: options.index ?? 0,
				id: options.id ?? "test-child",
				agent: options.agent.name,
				agentSource: options.agent.source,
				task: options.task,
				assignment: options.assignment,
				exitCode: 0,
				output: "ok",
				stderr: "",
				truncated: false,
				durationMs: 1,
				tokens: 1,
				requests: 1,
			} satisfies SingleResult;
		});

		const toolSession: ToolSession = {
			cwd: tempDir,
			hasUI: false,
			settings,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			modelRegistry,
			authStorage,
		};

		const req: StructuredSubagentRequest = {
			session: toolSession,
			invocationKind: "task",
			agent: "worker",
			assignment: "Run check",
		};

		try {
			const settled = await runStructuredSubagent(req);
			expect(dispatched).toHaveLength(1);
			expect(dispatched[0]?.modelOverride?.[0]).toBe("google-antigravity/claude-opus-5-5:high");
			expect(dispatched[0]?.modelRoute).toContain(CAPACITY_ROUTER_MARKER);
			expect(settled.policy.modelRoute).toContain(
				"routed anthropic/claude-opus-5-5:high -> google-antigravity/claude-opus-5-5:high",
			);
			expect(inFlightDuringChild).toBe(1);
			expect(getProviderInFlight("google-antigravity")).toBe(0);
		} finally {
			authStorage.close();
		}
	});

	it("releases in-flight accounting when runSubprocess is called with an already-aborted signal or when routeModels receives an aborted signal", async () => {
		const authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("google-antigravity", "k-ag");
		const opusAg = getBundledModel("google-antigravity", "claude-opus-5-5")!;
		const registry = makeFakeRegistry([opusAg], authStorage);

		try {
			const preAborted = new AbortController();
			preAborted.abort("pre-cancelled");

			// 1) routeModels with an already-aborted signal does not increment in-flight.
			const routed = await routeModels({
				patterns: ["google-antigravity/claude-opus-5-5:high"],
				settings: Settings.isolated({}),
				registry,
				authStorage,
				recordPlacement: true,
				signal: preAborted.signal,
			});
			expect(routed.releasePlacement).toBeUndefined();
			expect(getProviderInFlight("google-antigravity")).toBe(0);

			// 2) Direct runSubprocess call with an active placement and a pre-aborted signal releases in-flight on early return.
			const release = incrementProviderInFlight("google-antigravity");
			expect(getProviderInFlight("google-antigravity")).toBe(1);
			const workerAgent: AgentDefinition = {
				name: "worker",
				description: "Test worker",
				systemPrompt: "Work.",
				source: "bundled",
			};
			const res = await executorModule.runSubprocess({
				cwd: tempDir,
				agent: workerAgent,
				task: "cancelled task",
				index: 0,
				id: "aborted-child",
				signal: preAborted.signal,
				onRoutingPlacementEnd: release,
			});
			expect(res.aborted).toBe(true);
			expect(getProviderInFlight("google-antigravity")).toBe(0);
		} finally {
			authStorage.close();
		}
	});

	it("routes the default role at top-level session start when no --model or restored session model is present", async () => {
		const authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "k-anth");
		authStorage.keys.setRuntime("google-antigravity", "k-ag");
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));

		vi.spyOn(authStorage.health, "model").mockImplementation(async provider =>
			provider === "anthropic"
				? {
						state: "depleted",
						accounts: [{ credentialId: 1, credentialType: "oauth", state: "depleted" }],
					}
				: {
						state: "healthy",
						accounts: [{ credentialId: 2, credentialType: "oauth", state: "healthy", remainingFraction: 0.95 }],
					},
		);

		const settings = Settings.isolated({
			// Session start applies the operator's unpause list, so the opt-in lives in settings here.
			"auth.unpausedProviders": ["google-antigravity"],
			enabledModels: ["anthropic/claude-opus-5-5", "google-antigravity/claude-opus-5-5"],
			modelRoles: {
				default: "anthropic/claude-opus-5-5:high",
			},
		});

		try {
			const { session } = await createAgentSession({
				cwd: tempDir,
				agentDir: tempDir,
				authStorage,
				modelRegistry,
				settings,
				sessionManager: SessionManager.inMemory(),
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				rules: [],
				preloadedCustomToolPaths: [],
				toolNames: ["read"],
			});
			try {
				expect(session.model?.provider).toBe("google-antigravity");
				expect(session.model?.id).toBe("claude-opus-5-5");
			} finally {
				await session.dispose();
			}

			// Also when the configured default role's primary provider has NO credentials at all,
			// session start still routes to the authenticated equivalent provider.
			authStorage.keys.removeRuntime("anthropic");
			const { session: unauthPrimarySession } = await createAgentSession({
				cwd: tempDir,
				agentDir: tempDir,
				authStorage,
				modelRegistry,
				settings,
				sessionManager: SessionManager.inMemory(),
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				rules: [],
				preloadedCustomToolPaths: [],
				toolNames: ["read"],
			});
			try {
				expect(unauthPrimarySession.model?.provider).toBe("google-antigravity");
				expect(unauthPrimarySession.model?.id).toBe("claude-opus-5-5");
			} finally {
				await unauthPrimarySession.dispose();
			}
		} finally {
			authStorage.close();
		}
	});

	it("prefers the router's best eligible equivalent over the first chain candidate in turn-recovery usage preflight", async () => {
		unpauseAntigravity();
		const authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "k-anth");
		authStorage.keys.setRuntime("openai", "k-openai");
		authStorage.keys.setRuntime("google-antigravity", "k-ag");
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));

		const primaryModel = getBundledModel("anthropic", "claude-opus-5-5")!;
		const lowQualityFirstChain = getBundledModel("openai", "gpt-4o-mini")!;
		const equivalentSecondChain = getBundledModel("google-antigravity", "claude-opus-5-5")!;
		expect(primaryModel).toBeDefined();
		expect(lowQualityFirstChain).toBeDefined();
		expect(equivalentSecondChain).toBeDefined();

		const requestedModels: string[] = [];
		const mock = createMockModel({ responses: [{ content: ["routed preflight response"] }] });
		const agent = new Agent({
			getApiKey: model => `${model.provider}-key`,
			initialState: { model: primaryModel, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: (model, context, options) => {
				requestedModels.push(`${model.provider}/${model.id}`);
				return mock.stream(model, context, options);
			},
		});

		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.usageAwareFallback": true,
			"retry.usageReservePct": 10,
			"retry.usageReservePolicy": "auto",
			"retry.fallbackChains": {
				default: [
					`${lowQualityFirstChain.provider}/${lowQualityFirstChain.id}`,
					`${equivalentSecondChain.provider}/${equivalentSecondChain.id}`,
				],
			},
		});
		settings.setModelRole("default", `${primaryModel.provider}/${primaryModel.id}`);

		vi.spyOn(authStorage.health, "model").mockImplementation(async provider =>
			provider === primaryModel.provider
				? {
						state: "reserve",
						accounts: [{ credentialId: 1, credentialType: "oauth", state: "reserve", remainingFraction: 0.03 }],
					}
				: {
						state: "healthy",
						accounts: [{ credentialId: 2, credentialType: "oauth", state: "healthy", remainingFraction: 0.9 }],
					},
		);

		const session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
			thinkingLevel: Effort.High,
		});

		try {
			await session.prompt("Test usage preflight routing");
			await session.waitForIdle();
			// Selected the equivalent-quality second chain candidate instead of the lower-quality first candidate.
			expect(requestedModels).toEqual([`${equivalentSecondChain.provider}/${equivalentSecondChain.id}`]);
		} finally {
			await session.dispose();
			authStorage.close();
		}
	});

	it("preserves unexpired suppressions across ModelRegistry.refresh, prunes expired ones, and re-normalizes literal model IDs", async () => {
		const authStorage = await AuthStorage.create(":memory:");
		const modelsYml = path.join(tempDir, "models.yml");
		const modelRegistry = new ModelRegistry(authStorage, modelsYml);
		try {
			modelRegistry.suppressSelector("anthropic/claude-opus-5-5:high", Date.now() + 60_000);
			modelRegistry.suppressSelector("openai/gpt-4o:high", Date.now() - 1_000);
			modelRegistry.suppressSelector("custom-lit/model:max", Date.now() + 60_000);

			await modelRegistry.refresh("offline");
			expect(modelRegistry.isSelectorSuppressed("anthropic/claude-opus-5-5")).toBe(true);
			expect(modelRegistry.isSelectorSuppressed("openai/gpt-4o")).toBe(false);
			expect(modelRegistry.isSelectorSuppressed("custom-lit/model")).toBe(true);

			// Now custom-lit/model:max is registered as a literal model ID;
			// refresh re-normalizes the raw suppressed selector to the literal ID.
			modelRegistry.registerProvider("custom-lit", {
				baseUrl: "https://api.custom-lit.invalid/v1",
				apiKey: "TEST_KEY",
				api: "openai-completions",
				models: [
					{
						id: "model:max",
						name: "Literal Max Model",
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 128_000,
						maxTokens: 4_096,
					},
				],
			});
			await modelRegistry.refresh("offline");
			expect(modelRegistry.isSelectorSuppressed("custom-lit/model:max")).toBe(true);
			expect(modelRegistry.isSelectorSuppressed("custom-lit/model")).toBe(false);

			vi.useFakeTimers();
			try {
				let refreshCalls = 0;
				const fakeRegistry = {
					refreshInBackground: () => {
						refreshCalls += 1;
					},
				};
				const timerSettings = Settings.isolated({
					"routing.enabled": false,
					"routing.catalogRefreshMinutes": 1,
				});
				const stopTimer = startLiveCatalogRefreshTimer(fakeRegistry, timerSettings, {
					allowInWorkerThread: true,
				});
				// Disabled while routing.enabled === false.
				vi.advanceTimersByTime(120_000);
				expect(refreshCalls).toBe(0);

				// Enabling routing schedules the timer; advancing fires periodic refreshes.
				cfgRoutingEnabled.override(timerSettings, true);
				await Promise.resolve();
				vi.advanceTimersByTime(60_000);
				expect(refreshCalls).toBe(1);

				// Rescheduling to 2 minutes updates the interval live.
				cfgRoutingCatalogRefreshMinutes.override(timerSettings, 2);
				await Promise.resolve();
				vi.advanceTimersByTime(60_000);
				expect(refreshCalls).toBe(1);
				vi.advanceTimersByTime(60_000);
				expect(refreshCalls).toBe(2);

				stopTimer();
				vi.advanceTimersByTime(180_000);
				expect(refreshCalls).toBe(2);
			} finally {
				vi.useRealTimers();
			}
		} finally {
			authStorage.close();
		}
	});
});
