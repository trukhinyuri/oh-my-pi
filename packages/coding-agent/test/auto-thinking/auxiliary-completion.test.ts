import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import * as ai from "@oh-my-pi/pi-ai";
import { type Context, Effort, type Model, type SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import type { ApiKeyResolver } from "@oh-my-pi/pi-ai/auth-retry";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	createAuxiliaryRequestPolicy,
	createPolicyCompletion,
} from "@oh-my-pi/pi-coding-agent/auto-thinking/completion";
import { generateChangelogEntries } from "@oh-my-pi/pi-coding-agent/commit/changelog/generate";
import { DEFAULT_CONVENTIONAL_GENERATION_CONFIG } from "@oh-my-pi/pi-coding-agent/commit/conventional/config";
import {
	type CommitInferenceRequest,
	OmpCommitInference,
} from "@oh-my-pi/pi-coding-agent/commit/conventional/inference";
import { generateGitCommit } from "@oh-my-pi/pi-coding-agent/commit/conventional/service";
import {
	bindCommitModelPreset,
	type ResolvedCommitModel,
	resolvePrimaryModel,
	resolveSmolModel,
	scopeCommitModelRegistry,
} from "@oh-my-pi/pi-coding-agent/commit/model-selection";
import {
	getModelPresetExecutionScope,
	type ModelPresetExecution,
	ModelPresetExecutionScope,
	scopeModelPresetRegistry,
	updateModelPresetExecution,
} from "@oh-my-pi/pi-coding-agent/config/model-preset-execution";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { walkCandidates } from "@oh-my-pi/pi-coding-agent/council/eval/rater-pool";
import { createEvalRaterSource } from "@oh-my-pi/pi-coding-agent/council/eval/rater-source";
import { RegistryCouncilLlm } from "@oh-my-pi/pi-coding-agent/council/models";
import { createModelStyleNeutralizer } from "@oh-my-pi/pi-coding-agent/council/training/train";
import { attemptEditAutoRepair } from "@oh-my-pi/pi-coding-agent/edit/auto-repair";
import {
	getCompletionHandle,
	releaseCompletionHandles,
	runEvalCompletion,
} from "@oh-my-pi/pi-coding-agent/eval/completion-bridge";
import { createModelJobWidgetAuthor } from "@oh-my-pi/pi-coding-agent/job-widgets/author";
import { createModelJobCaptionWriter } from "@oh-my-pi/pi-coding-agent/job-widgets/caption";
import * as judgment from "@oh-my-pi/pi-coding-agent/judgment";
import type {
	AaEffortBinding,
	AaSnapshotProvenance,
	ModelEligibilityPolicy,
} from "@oh-my-pi/pi-coding-agent/routing/model-eligibility";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { generateCommitMessage } from "@oh-my-pi/pi-coding-agent/utils/commit-message-generator";
import { generateSessionTitle } from "@oh-my-pi/pi-coding-agent/utils/title-generator";
import type { VcsGitRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const snapshot: AaSnapshotProvenance = {
	id: "auxiliary-fixture-v1",
	fetchedAt: 123456,
	sourceUrl: "https://artificialanalysis.ai/models",
	rawSha256: "a".repeat(64),
	rawArtifact: "fixture/full-aa.json",
	methodology: "fixture-v1",
	referenceLabel: "AA reference profile; runtime route performance not validated",
};
const binding = (effort: Effort, intelligenceIndex: number): AaEffortBinding => ({
	aaModelId: `aa-${effort}`,
	aaSlug: `model-${effort}`,
	aaEffort: effort,
	intelligenceIndex,
});
const fixture = () =>
	buildModel({
		id: "model",
		name: "model",
		provider: "fixture",
		api: "openai-completions",
		baseUrl: "https://example.test/v1",
		reasoning: true,
		thinking: { mode: "effort", efforts: [Effort.Low, Effort.High, Effort.Max] },
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 8192,
	});

type Efforts = ModelEligibilityPolicy["models"][string];
function execution(
	efforts: Efforts,
	thinking: ModelPresetExecution["thinking"],
	authKind?: "oauth",
): ModelPresetExecution {
	return {
		policy: {
			allowedModels: ["fixture/model"],
			aaIntelligence: { version: 1, minimumExclusive: 50, snapshot, models: { "fixture/model": efforts } },
			...(authKind ? { authKind } : {}),
		},
		thinking,
	};
}
const fixedMax = (authKind?: "oauth") => execution({ max: binding(Effort.Max, 55) }, { mode: "fixed" }, authKind);
const autoHighMax = () =>
	execution(
		{ high: binding(Effort.High, 60), max: binding(Effort.Max, 55) },
		{ mode: "auto", autoMaxEffort: Effort.Max },
	);

function scoped(roles: Record<string, string>, policy: ModelPresetExecution): Settings {
	const settings = Settings.isolated({ modelRoles: roles });
	updateModelPresetExecution(settings, policy);
	return settings;
}
function registryOf(...models: Model[]): ModelRegistry {
	return {
		getAvailable: () => models,
		getApiKey: async () => "key",
		resolver: () => async () => "key",
	} as unknown as ModelRegistry;
}
function reply(text: string) {
	return {
		stopReason: "end_turn",
		content: [{ type: "text", text }],
		usage: { totalTokens: 1, cost: { total: 0 } },
	} as never;
}
function judgeAnswering(choice: string) {
	const judge = vi.fn(async () => ({ answers: { level: { choice } } }));
	vi.spyOn(judgment, "resolveJudge").mockReturnValue({
		withCandidate: async (run: (candidate: unknown, kind: string) => Promise<unknown>) => run({ judge }, "native"),
	} as never);
	return judge;
}
const context: Context = {
	systemPrompt: ["system"],
	messages: [{ role: "user", content: "task", timestamp: 0 }],
};

afterEach(() => vi.restoreAllMocks());

describe("auxiliary requests follow the active model policy", () => {
	it("sends exactly the fixed Max effort for a title, never disabled or Low, and never consults Jev", async () => {
		const judge = vi.spyOn(judgment, "resolveJudge");
		const complete = vi.spyOn(ai, "completeSimple").mockResolvedValue(reply("<title>Investigate resolver</title>"));
		const settings = scoped({ tiny: "fixture/model:max" }, fixedMax());

		const title = await generateSessionTitle("Investigate resolver", registryOf(fixture()), settings);

		expect(title).toBe("Investigate resolver");
		expect(complete).toHaveBeenCalledTimes(1);
		expect(complete.mock.calls[0]?.[2]).toMatchObject({
			reasoning: Effort.Max,
			disableReasoning: false,
			disableServerSideFallback: true,
		});
		expect(judge).not.toHaveBeenCalled();
	});

	it("makes one Jev decision per operation and reuses it across a transient retry", async () => {
		const judge = judgeAnswering("high");
		const complete = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce({
				stopReason: "error",
				errorMessage: "503 Service Unavailable",
				errorStatus: 503,
				content: [],
			} as never)
			.mockResolvedValue(reply("<title>Investigate resolver</title>"));
		const settings = scoped({ tiny: "fixture/model:auto" }, autoHighMax());

		await generateSessionTitle("Investigate resolver", registryOf(fixture()), settings);

		expect(complete).toHaveBeenCalledTimes(2);
		for (const call of complete.mock.calls) {
			expect(call[2]).toMatchObject({ reasoning: Effort.High, disableReasoning: false });
		}
		expect(judge).toHaveBeenCalledTimes(1);
	});

	it("lets an explicit role level outrank auto mode without consulting Jev", async () => {
		const judge = judgeAnswering("max");
		const complete = vi.spyOn(ai, "completeSimple").mockResolvedValue(reply("<title>Investigate resolver</title>"));
		const settings = scoped({ tiny: "fixture/model:high" }, autoHighMax());

		await generateSessionTitle("Investigate resolver", registryOf(fixture()), settings);

		expect(complete.mock.calls[0]?.[2]).toMatchObject({ reasoning: Effort.High, disableReasoning: false });
		expect(judge).not.toHaveBeenCalled();
	});

	it("applies the fixed effort to a commit message request", async () => {
		const complete = vi.spyOn(ai, "completeSimple").mockResolvedValue(reply("fix scope handling"));
		const settings = scoped({ smol: "fixture/model:max" }, fixedMax());

		const message = await generateCommitMessage("diff --git a/x b/x\n+change\n", registryOf(fixture()), settings);

		expect(message).toBe("fix scope handling");
		expect(complete.mock.calls[0]?.[2]).toMatchObject({ reasoning: Effort.Max, disableReasoning: false });
	});

	it("replaces a council stage's fast no-reasoning request on both its completion and stream paths", async () => {
		const complete = vi.spyOn(ai, "completeSimple").mockResolvedValue(reply("ok"));
		const stream = vi.spyOn(ai, "streamSimple").mockReturnValue(
			(async function* () {
				yield { type: "text_delta", delta: "ok" };
			})() as never,
		);
		const settings = scoped({}, fixedMax());
		const llm = new RegistryCouncilLlm(
			{ id: "p", models: { main: { extract: "fixture/model:max" }, local: {} } } as never,
			"main",
			settings,
			registryOf(fixture()),
		);
		const request = { system: "s", user: "u", fast: true, signal: new AbortController().signal };

		await llm.complete("extract", request);
		for await (const _delta of llm.stream!("extract", request)) {
			// drain
		}

		for (const options of [complete.mock.calls[0]?.[2], stream.mock.calls[0]?.[2]]) {
			expect(options).toMatchObject({ reasoning: Effort.Max, disableReasoning: false });
		}
	});

	it("returns the caller's options by identity when no policy is active", async () => {
		const model = fixture();
		const options: SimpleStreamOptions = { apiKey: "key", reasoning: Effort.Low, disableReasoning: true };
		const settings = Settings.isolated();
		const registry = registryOf(model);

		expect(createAuxiliaryRequestPolicy({ registry, settings, role: "smol" })(model, context, options)).toBe(options);
		const complete = vi.spyOn(ai, "completeSimple").mockResolvedValue(reply("ok"));
		await createPolicyCompletion({ registry, settings, role: "smol" })(model, context, options);
		expect(complete.mock.calls[0]?.[2]).toBe(options);
	});

	it("pins the serving tier only for a family the policy sets, and still guards model and fallback without AA", async () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const owned = scoped(
			{},
			{ policy: { allowedModels: ["anthropic/claude-sonnet-4-5"] }, serviceTiers: { anthropic: "none" } },
		);
		const unowned = scoped({}, { policy: { allowedModels: ["anthropic/claude-sonnet-4-5"] } });
		const options: SimpleStreamOptions = { apiKey: "key", reasoning: Effort.Low };
		const prepare = (settings: Settings, model = sonnet) =>
			createAuxiliaryRequestPolicy({ registry: registryOf(model), settings, role: "smol" })(model, context, options);

		const withTier = await prepare(owned);
		expect(withTier).toMatchObject({
			requireServiceTier: true,
			disableServerSideFallback: true,
			minimizeEffort: false,
		});
		expect(withTier?.serviceTier).toBeUndefined();
		const withoutTier = await prepare(unowned);
		expect(withoutTier).toMatchObject({ disableServerSideFallback: true, reasoning: Effort.Low });
		expect(withoutTier).not.toHaveProperty("requireServiceTier");
		await expect(Promise.resolve(prepare(unowned, fixture()))).rejects.toThrow("denies");
	});

	it("refuses a credential without OAuth provenance under a subscription-only policy", async () => {
		const model = fixture();
		const settings = scoped({ smol: "fixture/model:max" }, fixedMax("oauth"));
		const prepare = createAuxiliaryRequestPolicy({ registry: registryOf(model), settings, role: "smol" });

		await expect(Promise.resolve(prepare(model, context, { apiKey: "plain-key" }))).rejects.toThrow(
			"Subscription-only",
		);
		const prepared = await prepare(model, context, { apiKey: async () => "plain-key" });
		await expect((prepared?.apiKey as ApiKeyResolver)({ error: undefined, lastChance: false })).rejects.toThrow(
			"Subscription-only",
		);
	});
});

describe("auxiliary admission boundaries", () => {
	it("rejects a request whose effort the policy cannot qualify, rather than sending the caller's default", async () => {
		const model = fixture();
		// AA-governed, but no thinking policy and no level on the role: the caller's disableReasoning would go out.
		const settings = scoped({ smol: "fixture/model" }, execution({ max: binding(Effort.Max, 55) }, undefined));
		const prepare = createAuxiliaryRequestPolicy({ registry: registryOf(model), settings, role: "smol" });

		await expect(
			Promise.resolve(prepare(model, context, { apiKey: "key", disableReasoning: true })),
		).rejects.toThrow();
		await expect(prepare(model, context, { apiKey: "key", reasoning: Effort.Max })).resolves.toMatchObject({
			reasoning: Effort.Max,
		});
	});

	it("admits through the scoped registry's owner, and refuses a scoped registry nobody owns", async () => {
		const model = fixture();
		const owner = scoped({}, { policy: { allowedModels: ["anthropic/claude-sonnet-4-5"] } });
		const owned = scopeModelPresetRegistry(registryOf(model), getModelPresetExecutionScope(owner)!);
		await expect(
			Promise.resolve(
				createAuxiliaryRequestPolicy({ registry: owned, settings: Settings.isolated(), role: "smol" })(
					model,
					context,
					{},
				),
			),
		).rejects.toThrow("denies");

		const unbound = new ModelPresetExecutionScope({ policy: { allowedModels: ["fixture/model"] } });
		const orphan = scopeModelPresetRegistry(registryOf(model), unbound);
		await expect(
			Promise.resolve(createAuxiliaryRequestPolicy({ registry: orphan, role: "smol" })(model, context, {})),
		).rejects.toThrow("cannot be admitted");
	});
});

describe("latency-bound and explicit effort modes", () => {
	it("clamp: auto takes the lowest permitted effort, or the caller's preference inside the pool, with no Jev call", async () => {
		const judge = judgeAnswering("max");
		const model = fixture();
		const settings = scoped({ smol: "fixture/model" }, autoHighMax());
		const prepare = createAuxiliaryRequestPolicy({
			registry: registryOf(model),
			settings,
			role: "smol",
			effort: "clamp",
		});

		// The permitted pool is [high, max]: nothing named takes the lowest, a preference inside the pool stays,
		// and one below the pool lands on the lowest permitted.
		await expect(prepare(model, context, { apiKey: "key", disableReasoning: true })).resolves.toMatchObject({
			reasoning: Effort.High,
			disableReasoning: false,
		});
		await expect(prepare(model, context, { apiKey: "key", reasoning: Effort.Max })).resolves.toMatchObject({
			reasoning: Effort.Max,
		});
		await expect(prepare(model, context, { apiKey: "key", reasoning: Effort.Low })).resolves.toMatchObject({
			reasoning: Effort.High,
		});
		expect(judge).not.toHaveBeenCalled();
	});

	it("edit auto-repair under an auto policy takes the lowest permitted effort and makes no Jev call", async () => {
		using dir = TempDir.createSync("@omp-auto-repair-policy-");
		const file = path.join(dir.path(), "edited.ts");
		const prev = "export function compute(x: number) {\n\treturn x + 1;\n}\n";
		const broken = "export function compute(x: number) {\n\treturn compute(x;\n}\n";
		await Bun.write(file, broken);
		const judge = judgeAnswering("max");
		const complete = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValue(reply("export function compute(x: number) {\n\treturn compute(x);\n}\n"));
		const settings = Settings.isolated({ modelRoles: { smol: "fixture/model" }, "edit.autoRepair.enabled": true });
		updateModelPresetExecution(settings, autoHighMax());
		const session = {
			settings,
			modelRegistry: registryOf(fixture()),
			getSessionId: () => "session-1",
		} as unknown as ToolSession;

		const outcome = await attemptEditAutoRepair({
			session,
			snapshot: { path: file, prev, next: broken },
			writethrough: (async () => undefined) as never,
		});

		expect(outcome?.model).toBe("fixture/model");
		expect(complete).toHaveBeenCalled();
		for (const call of complete.mock.calls) {
			expect(call[2]).toMatchObject({
				reasoning: Effort.High,
				disableReasoning: false,
				disableServerSideFallback: true,
			});
		}
		expect(judge).not.toHaveBeenCalled();
	});
});

describe("eval completion() under a model policy", () => {
	afterEach(() => releaseCompletionHandles("Main"));

	function bridgeSession(roles: Record<string, string>): ToolSession {
		const model = fixture();
		return {
			cwd: process.cwd(),
			settings: scoped(roles, autoHighMax()),
			modelRegistry: { ...registryOf(model), find: () => model },
			getActiveModelString: () => "fixture/model",
		} as unknown as ToolSession;
	}
	async function runCompletion(tier: "smol" | "slow", session: ToolSession) {
		const { id } = await runEvalCompletion({ prompt: "q", model: tier }, { session });
		const entry = getCompletionHandle(id)!;
		await entry.promise;
		return entry;
	}

	it("keeps a permitted explicit effort, gives the tier default the preset's lowest permitted effort, and owns no tier", async () => {
		const judge = judgeAnswering("max");
		const complete = vi.spyOn(ai, "completeSimple").mockResolvedValue(reply("ok"));

		const named = await runCompletion("slow", bridgeSession({ slow: "fixture/model:max" }));
		const tierDefault = await runCompletion("smol", bridgeSession({ smol: "fixture/model" }));

		expect(named.error).toBeUndefined();
		expect(tierDefault.error).toBeUndefined();
		expect(complete.mock.calls[0]?.[2]).toMatchObject({
			reasoning: Effort.Max,
			disableReasoning: false,
			disableServerSideFallback: true,
		});
		expect(complete.mock.calls[1]?.[2]).toMatchObject({ reasoning: Effort.High, disableReasoning: false });
		for (const call of complete.mock.calls) {
			// AA admission alone does not own the serving tier.
			expect(call[2]).not.toHaveProperty("requireServiceTier");
			expect(call[2]?.serviceTier).toBeUndefined();
		}
		expect(judge).not.toHaveBeenCalled();
	});

	it("refuses an explicit effort the policy does not permit, rather than sending it", async () => {
		const complete = vi.spyOn(ai, "completeSimple").mockResolvedValue(reply("ok"));

		const entry = await runCompletion("slow", bridgeSession({ slow: "fixture/model:low" }));

		expect(entry.result).toBeUndefined();
		expect(entry.error).toBeDefined();
		expect(complete).not.toHaveBeenCalled();
	});
});

describe("omp commit generation under a model policy", () => {
	const commitRequest = (role: CommitInferenceRequest["role"]): CommitInferenceRequest => ({
		operation: role,
		role,
		promptFamily: "analysis",
		systemPrompt: "system",
		userPrompt: "diff --git a/x b/x\n+change\n",
		toolName: "create_commit",
		progressLabel: role,
	});
	/** The models and client a commit run resolves for `settings`, as the legacy pipeline builds them. */
	async function commitInference(settings: Settings, registry: ModelRegistry, override?: string) {
		const primary = await resolvePrimaryModel(override, settings, registry);
		const smol = override ? primary : await resolveSmolModel(settings, registry, primary.model, primary.apiKey);
		return new OmpCommitInference({
			primary,
			smol,
			forcePrimaryForEveryRole: override !== undefined,
			registry,
			settings,
			config: { ...DEFAULT_CONVENTIONAL_GENERATION_CONFIG, initialBackoffMs: 0 },
			cache: null,
		});
	}

	it("sends exactly the fixed preset's effort for the commit and smol roles, without consulting Jev", async () => {
		const judge = vi.spyOn(judgment, "resolveJudge");
		const complete = vi.spyOn(ai, "completeSimple").mockResolvedValue(reply("feat: change"));
		// Neither role names a level: without the policy these requests would carry no effort at all.
		const settings = scoped({ commit: "fixture/model", smol: "fixture/model" }, fixedMax());
		const inference = await commitInference(settings, registryOf(fixture()));

		await inference.complete(commitRequest("analysis"), response => response.text);
		await inference.complete(commitRequest("summary"), response => response.text);

		expect(complete).toHaveBeenCalledTimes(2);
		for (const call of complete.mock.calls) {
			expect(call[2]).toMatchObject({
				reasoning: Effort.Max,
				disableReasoning: false,
				disableServerSideFallback: true,
			});
		}
		expect(judge).not.toHaveBeenCalled();
	});

	it("makes one Jev decision per request under an auto preset and keeps it when the reply is retried", async () => {
		const judge = judgeAnswering("high");
		const complete = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(reply(""))
			.mockResolvedValue(reply("feat: change"));
		const settings = scoped({ commit: "fixture/model:auto" }, autoHighMax());
		const inference = await commitInference(settings, registryOf(fixture()));

		await expect(inference.complete(commitRequest("analysis"), response => response.text)).resolves.toBe(
			"feat: change",
		);

		expect(complete).toHaveBeenCalledTimes(2);
		for (const call of complete.mock.calls) {
			expect(call[2]).toMatchObject({ reasoning: Effort.High, disableReasoning: false });
		}
		expect(judge).toHaveBeenCalledTimes(1);
	});

	it("sends an effort the --model override names as given, and refuses an unqualified one before any provider call", async () => {
		const judge = judgeAnswering("high");
		const complete = vi.spyOn(ai, "completeSimple").mockResolvedValue(reply("feat: change"));
		const settings = scoped({ commit: "fixture/model:auto" }, autoHighMax());
		const registry = registryOf(fixture());

		const named = await commitInference(settings, registry, "fixture/model:max");
		await named.complete(commitRequest("analysis"), response => response.text);
		expect(complete.mock.calls[0]?.[2]).toMatchObject({ reasoning: Effort.Max, disableServerSideFallback: true });

		// The override is refused when it is resolved, with the policy's reason...
		await expect(commitInference(settings, registry, "fixture/model:low")).rejects.toThrow(
			"AA intelligence policy denies fixture/model:low",
		);
		// ...and a model resolved before the policy applied is refused when its request is prepared.
		const stale: ResolvedCommitModel = {
			model: fixture(),
			apiKey: "key",
			thinkingLevel: Effort.Low,
			policy: { role: "commit", effort: "explicit" },
		};
		const unqualified = new OmpCommitInference({
			primary: stale,
			smol: stale,
			registry,
			settings,
			config: { ...DEFAULT_CONVENTIONAL_GENERATION_CONFIG, maxRetries: 1 },
			cache: null,
		});
		await expect(unqualified.complete(commitRequest("analysis"), response => response.text)).rejects.toThrow(
			"AA intelligence policy denies fixture/model:low",
		);
		expect(complete).toHaveBeenCalledTimes(1);
		expect(judge).not.toHaveBeenCalled();
	});

	it("binds the configured preset for a standalone run and resolves commit models from its inventory only", async () => {
		const complete = vi.spyOn(ai, "completeSimple").mockResolvedValue(reply("feat: change"));
		const admitted = fixture();
		const outside = { ...fixture(), provider: "outside" };
		const settings = Settings.isolated({
			modelPreset: "team",
			// The preset's roles replace this one, as they do when a session starts.
			modelRoles: { commit: "outside/model" },
			modelPresets: {
				team: { modelRoles: { default: "fixture/model", commit: "fixture/model" }, execution: fixedMax() },
			},
		});

		bindCommitModelPreset(settings);
		const registry = scopeCommitModelRegistry(settings, {
			...registryOf(admitted, outside),
			find: (provider: string) => (provider === "fixture" ? admitted : outside),
		} as unknown as ModelRegistry);
		const inference = await commitInference(settings, registry);
		await inference.complete(commitRequest("analysis"), response => response.text);

		expect(complete.mock.calls[0]?.[0]).toMatchObject({ provider: "fixture", id: "model" });
		expect(complete.mock.calls[0]?.[2]).toMatchObject({ reasoning: Effort.Max, disableReasoning: false });
		await expect(commitInference(settings, registry, "outside/model")).rejects.toThrow(
			"No model available for commit generation",
		);
		expect(() => bindCommitModelPreset(Settings.isolated({ modelPreset: "ghost" }))).toThrow(
			"Cannot initialize model preset ghost: missing",
		);
	});

	it("admits changelog entries under the commit model's policy", async () => {
		const complete = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValue(reply('{"entries":{"Fixed":["Handled scope"]}}'));
		const model = fixture();
		const registry = registryOf(model);
		const input = {
			model,
			apiKey: "key",
			sessionId: "session-1",
			changelogPath: "CHANGELOG.md",
			isPackageChangelog: false,
			stat: "",
			diff: "+change",
		};

		const fixed = scoped({ commit: "fixture/model" }, fixedMax());
		await expect(
			generateChangelogEntries({ ...input, policy: { registry, settings: fixed, role: "commit" } }),
		).resolves.toEqual({ entries: { Fixed: ["Handled scope"] } });
		expect(complete.mock.calls[0]?.[2]).toMatchObject({ reasoning: Effort.Max, disableReasoning: false });

		const auto = scoped({}, autoHighMax());
		await expect(
			generateChangelogEntries({
				...input,
				thinkingLevel: Effort.Low,
				policy: { registry, settings: auto, role: "commit", effort: "explicit" },
			}),
		).rejects.toThrow("AA intelligence policy denies fixture/model:low");
		expect(complete).toHaveBeenCalledTimes(1);
	});

	it("generates the legacy and git-view message on the configured preset's commit model at its effort", async () => {
		using tmp = TempDir.createSync("@commit-preset-");
		const complete = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValue(reply("# fix(parser): corrected null dereference\n\n- Guarded empty parser input."));
		const admitted = fixture();
		const outside = { ...fixture(), provider: "outside" };
		const settings = Settings.isolated({
			modelPreset: "team",
			// What the run would use without the preset: a model its policy does not admit.
			modelRoles: { commit: "outside/model", smol: "outside/model" },
			modelPresets: {
				team: { modelRoles: { default: "fixture/model", commit: "fixture/model" }, execution: fixedMax() },
			},
			"commit.cacheEnabled": false,
		});
		const authStorage = createInMemoryAuthStorage();
		vi.spyOn(Settings, "init").mockResolvedValue(settings);
		vi.spyOn(sdk, "discoverAuthStorage").mockResolvedValue(authStorage);
		vi.spyOn(sdk, "loadCliExtensionProviders").mockResolvedValue(undefined);
		vi.spyOn(ModelRegistry.prototype, "refresh").mockResolvedValue(undefined);
		vi.spyOn(ModelRegistry.prototype, "getAvailable").mockReturnValue([outside, admitted]);
		vi.spyOn(ModelRegistry.prototype, "find").mockImplementation(provider =>
			provider === "fixture" ? admitted : outside,
		);
		vi.spyOn(ModelRegistry.prototype, "getApiKey").mockResolvedValue("key");
		vi.spyOn(vcs, "requireGit").mockReturnValue({
			changedFiles: async () => ["src/parser.ts"],
			diffText: async () =>
				"diff --git a/src/parser.ts b/src/parser.ts\n--- a/src/parser.ts\n+++ b/src/parser.ts\n@@ -1 +1 @@\n-return oldValue;\n+return newValue;\n",
			numstat: async () => [{ path: "src/parser.ts", added: 1, removed: 1 }],
			logSubjects: async () => [],
		} as unknown as VcsGitRepo);

		const generated = await generateGitCommit({ cwd: tmp.path(), stageIfEmpty: false });

		expect(generated.commit).toMatchObject({ type: "fix", scope: "parser", summary: "corrected null dereference" });
		expect(complete).toHaveBeenCalledTimes(1);
		expect(complete.mock.calls[0]?.[0]).toMatchObject({ provider: "fixture", id: "model" });
		expect(complete.mock.calls[0]?.[2]).toMatchObject({
			reasoning: Effort.Max,
			disableReasoning: false,
			disableServerSideFallback: true,
		});
	});
});

describe("council eval and training requests under a model policy", () => {
	/** The eval rater pools of the `main` install for `selectors`, with no personas on disk. */
	async function sayRaters(
		root: string,
		selectors: string[],
		policy: ModelPresetExecution | undefined,
		models: Model[],
	) {
		const settings = Settings.isolated({
			"council.eval.classifierModel": { main: selectors },
			"council.eval.autoRaters": false,
		});
		if (policy) updateModelPresetExecution(settings, policy);
		const pools = await createEvalRaterSource({
			settings,
			registry: registryOf(...models),
			paths: {
				root: path.join(root, "council"),
				memoryRoot: path.join(root, "vault", "90 Council"),
				keysDir: path.join(root, "council", "keys"),
				runtimeDir: path.join(root, "run"),
			},
		})("main", undefined);
		return pools.say;
	}
	const turn = { question: "Q?", options: ["A", "B"], say: "Берём B." };

	it("sends the level a rater selector names as given under a policy, without consulting Jev", async () => {
		using tmp = TempDir.createSync("@council-rater-policy-");
		const judge = judgeAnswering("max");
		const complete = vi.spyOn(ai, "completeSimple").mockResolvedValue(reply('{"label":"none"}'));

		const governed = await sayRaters(tmp.path(), ["fixture/model:high"], autoHighMax(), [fixture()]);
		await expect(governed[0]!.create().classify(turn)).resolves.toBe("none");
		expect(complete.mock.calls[0]?.[2]).toMatchObject({ reasoning: Effort.High, disableServerSideFallback: true });
		expect(judge).not.toHaveBeenCalled();

		// Without a policy nothing changes: the rater still asks for Low whatever its selector names.
		const ungoverned = await sayRaters(tmp.path(), ["fixture/model:high"], undefined, [fixture()]);
		await ungoverned[0]!.create().classify(turn);
		expect(complete.mock.calls[1]?.[2]?.reasoning).toBe(Effort.Low);
		expect(complete.mock.calls[1]?.[2]?.disableServerSideFallback).toBeUndefined();
	});

	it("skips a rater the policy does not admit, without a provider call, and pins the next admitted one", async () => {
		using tmp = TempDir.createSync("@council-rater-skip-");
		const complete = vi.spyOn(ai, "completeSimple").mockResolvedValue(reply('{"label":"none"}'));

		const candidates = await sayRaters(tmp.path(), ["outside/model:high", "fixture/model:high"], autoHighMax(), [
			{ ...fixture(), provider: "outside" },
			fixture(),
		]);
		const picked = await walkCandidates("say", candidates, () => undefined);

		expect(picked.rater?.modelId).toBe("fixture/model");
		expect(picked.skipped.map(skipped => skipped.modelId)).toEqual(["outside/model:high"]);
		expect(complete).toHaveBeenCalledTimes(1);
		expect(complete.mock.calls[0]?.[0]).toMatchObject({ provider: "fixture", id: "model" });

		// A rater whose model qualifies but whose request does not (its built-in Low under a policy without a
		// thinking mode) is refused when its probe is prepared: skipped with the policy's reason, nothing sent.
		const aaOnly = execution({ high: binding(Effort.High, 60) }, undefined);
		const refused = await walkCandidates(
			"say",
			await sayRaters(tmp.path(), ["fixture/model"], aaOnly, [fixture()]),
			() => undefined,
		);
		expect(refused.rater).toBeUndefined();
		expect(refused.skipped).toEqual([
			{
				modelId: "fixture/model",
				reason: expect.stringContaining("AA intelligence policy denies fixture/model:low"),
			},
		]);
		expect(complete).toHaveBeenCalledTimes(1);
	});

	it("gives a request without a named level the preset's effort with no Jev call, and refuses an unqualified Low before any provider call", async () => {
		const complete = vi.spyOn(ai, "completeSimple").mockResolvedValue(reply("neutral text"));
		const model = fixture();
		const neutralizer = (settings: Settings) =>
			createModelStyleNeutralizer({ model, apiKey: "key", registry: registryOf(model), settings });

		await expect(neutralizer(scoped({}, fixedMax())).neutralize("styled text")).resolves.toBe("neutral text");
		expect(complete.mock.calls[0]?.[2]).toMatchObject({ reasoning: Effort.Max, disableReasoning: false });

		// An auto preset raises the built-in Low into its permitted efforts without a classifier call, so a batch keeps one effort.
		const judge = judgeAnswering("max");
		await expect(neutralizer(scoped({}, autoHighMax())).neutralize("styled text")).resolves.toBe("neutral text");
		expect(complete.mock.calls[1]?.[2]).toMatchObject({
			reasoning: Effort.High,
			disableReasoning: false,
			disableServerSideFallback: true,
		});
		expect(judge).not.toHaveBeenCalled();

		// AA-governed without a thinking mode, as a standalone council run is: the request stays Low, which does not qualify.
		const aaOnly = scoped({}, execution({ high: binding(Effort.High, 60) }, undefined));
		await expect(neutralizer(aaOnly).neutralize("styled text")).rejects.toThrow(
			"AA intelligence policy denies fixture/model:low",
		);
		expect(complete).toHaveBeenCalledTimes(2);
	});
});

describe("job widget requests under a model policy", () => {
	const widgetOptions = (settings: Settings) => ({
		settings,
		modelRegistry: registryOf(fixture()),
		sessionId: () => "session-1",
	});
	/** AA-governed, no thinking mode and no level on the role: the widget's own no-reasoning request stands. */
	const maxOnly = () => scoped({ widget: "fixture/model" }, execution({ max: binding(Effort.Max, 55) }, undefined));

	it("authors a spec at the fixed preset's effort, and refuses an unqualified request before any provider call", async () => {
		const complete = vi.spyOn(ai, "completeSimple").mockResolvedValue(reply('{"rules":[]}'));
		const request = { jobId: "bg_1", brief: { kind: "bash" as const, command: "./bench.sh" }, sources: [] };
		const signal = new AbortController().signal;

		const spec = await createModelJobWidgetAuthor(widgetOptions(scoped({ widget: "fixture/model" }, fixedMax())))(
			request,
			signal,
		);

		expect(spec).toEqual({ rules: [] });
		// A reasoning effort rules out the forced tool call, so the tool becomes optional.
		expect(complete.mock.calls[0]?.[2]).toMatchObject({
			reasoning: Effort.Max,
			disableReasoning: false,
			disableServerSideFallback: true,
			toolChoice: "auto",
		});
		await expect(createModelJobWidgetAuthor(widgetOptions(maxOnly()))(request, signal)).rejects.toThrow(
			"AA intelligence policy denies fixture/model:off",
		);
		expect(complete).toHaveBeenCalledTimes(1);
	});

	it("captions a job at an auto preset's lowest permitted effort with no Jev call, and refuses an unqualified request", async () => {
		const judge = judgeAnswering("max");
		const complete = vi.spyOn(ai, "completeSimple").mockResolvedValue(reply("Runs the benchmark"));
		const brief = { kind: "bash" as const, command: "./bench.sh | tee out.log" };
		const signal = new AbortController().signal;

		const caption = await createModelJobCaptionWriter(
			widgetOptions(scoped({ widget: "fixture/model" }, autoHighMax())),
		)(brief, signal);

		expect(caption).toBe("Runs the benchmark");
		expect(complete.mock.calls[0]?.[2]).toMatchObject({
			reasoning: Effort.High,
			disableReasoning: false,
			disableServerSideFallback: true,
		});
		expect(judge).not.toHaveBeenCalled();
		await expect(createModelJobCaptionWriter(widgetOptions(maxOnly()))(brief, signal)).rejects.toThrow(
			"AA intelligence policy denies fixture/model:off",
		);
		expect(complete).toHaveBeenCalledTimes(1);
	});
});
