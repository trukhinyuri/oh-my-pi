import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { providerEntry, seedModels } from "@oh-my-pi/pi-catalog/compat/providers";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { mistralModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { filterModelsDevCatalogRows } from "@oh-my-pi/pi-catalog/provider-models/models-dev-policies";
import { apiServesKind, type Model, modelKind, runnerApiKind, type ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { applyCanonicalLimitFallback, applyGeneratedModelPolicies } from "../scripts/generated-policies";

function capabilities(overrides: Record<string, boolean>) {
	return {
		completion_chat: false,
		function_calling: false,
		reasoning: false,
		vision: false,
		ocr: false,
		moderation: false,
		audio: false,
		audio_transcription: false,
		audio_transcription_realtime: false,
		audio_speech: false,
		...overrides,
	};
}

async function discoverMistralModels(payload: unknown) {
	const options = mistralModelManagerOptions({
		apiKey: "test-key",
		fetch: async () => Response.json(payload),
	});
	const models = await options.fetchDynamicModels?.();
	if (!models) throw new Error("mistral discovery failed");
	return models;
}

type ContractFields = Pick<
	ModelSpec,
	"id" | "reasoning" | "input" | "contextWindow" | "maxTokens" | "cost" | "thinking"
>;

/** The metadata an alias row should inherit from the bundled model it aliases. */
function contract(id: string, models: readonly ContractFields[]) {
	const model = models.find(candidate => candidate.id === id);
	return (
		model && {
			reasoning: model.reasoning,
			input: model.input,
			contextWindow: model.contextWindow,
			maxTokens: model.maxTokens,
			cost: model.cost,
			efforts: model.thinking?.efforts,
		}
	);
}

describe("mistral discovery", () => {
	it("routes supported specialists to typed APIs and keeps unsupported rows out of chat", async () => {
		const models = await discoverMistralModels({
			object: "list",
			data: [
				{
					id: "mistral-small-latest",
					capabilities: capabilities({ completion_chat: true, function_calling: true }),
				},
				{ id: "mistral-embed", capabilities: capabilities({}) },
				{ id: "mistral-ocr-latest", capabilities: capabilities({ ocr: true, function_calling: true }) },
				{ id: "mistral-moderation-2603", capabilities: capabilities({ moderation: true }) },
				{ id: "voxtral-mini-transcribe-3", capabilities: capabilities({ audio_transcription: true }) },
				{ id: "voxtral-mini-tts-latest", capabilities: capabilities({ audio_speech: true }) },
			],
		});

		expect(models.map(model => [model.id, model.api, modelKind(model)])).toEqual([
			["mistral-embed", "mistral-embeddings", "embedding"],
			["mistral-small-latest", "openai-completions", "chat"],
			["voxtral-mini-transcribe-3", "mistral-transcriptions", "stt"],
			["voxtral-mini-tts-latest", "mistral-speech", "tts"],
		]);
	});

	it("reads context, vision, and reasoning from the row's capabilities", async () => {
		const models = await discoverMistralModels({
			data: [
				{
					id: "labs-unbundled-chat-2611",
					max_context_length: 262144,
					capabilities: capabilities({ completion_chat: true, vision: true, reasoning: true }),
				},
				{
					id: "labs-unbundled-text-2611",
					max_context_length: 32768,
					capabilities: capabilities({ completion_chat: true }),
				},
			],
		});

		const multimodal = models.find(model => model.id === "labs-unbundled-chat-2611");
		expect(multimodal?.contextWindow).toBe(262144);
		expect(multimodal?.input).toEqual(["text", "image"]);
		expect(multimodal?.reasoning).toBe(true);

		const text = models.find(model => model.id === "labs-unbundled-text-2611");
		expect(text?.contextWindow).toBe(32768);
		expect(text?.input).toEqual(["text"]);
		expect(text?.reasoning).toBe(false);
	});

	it("keeps rows without a capabilities object", async () => {
		const models = await discoverMistralModels({ data: [{ id: "gateway-model" }] });

		expect(models.map(model => model.id)).toEqual(["gateway-model"]);
	});

	it("maps an alias id to the bundled row of the model it aliases and keeps its own id", async () => {
		const chat = capabilities({ completion_chat: true, function_calling: true, reasoning: true, vision: true });
		const models = await discoverMistralModels({
			data: [
				{
					id: "mistral-vibe-cli-latest",
					name: "mistral-medium-latest",
					aliases: ["mistral-medium-latest", "mistral-medium-2604", "mistral-vibe-cli-with-tools"],
					max_context_length: 262144,
					capabilities: chat,
				},
				{
					id: "mistral-vibe-cli-fast",
					name: "mistral-small-2603",
					aliases: ["mistral-small-2603", "mistral-small-latest"],
					max_context_length: 262144,
					capabilities: chat,
				},
			],
		});
		const bundled = seedModels<"openai-completions">("mistral").map(model => buildModel(model));

		expect(models.map(model => model.id).sort()).toEqual(["mistral-vibe-cli-fast", "mistral-vibe-cli-latest"]);
		expect(contract("mistral-vibe-cli-latest", models)).toEqual(contract("mistral-medium-latest", bundled));
		expect(contract("mistral-vibe-cli-fast", models)).toEqual(contract("mistral-small-2603", bundled));
		expect(contract("mistral-vibe-cli-latest", models)?.cost.input).toBeGreaterThan(0);
	});

	it("keeps discovery defaults when no alias has a bundled row", async () => {
		const models = await discoverMistralModels({
			data: [
				{
					id: "acme-chat-1",
					name: "acme-chat-latest",
					aliases: ["acme-chat-latest"],
					capabilities: capabilities({ completion_chat: true }),
				},
			],
		});

		expect(contract("acme-chat-1", models)).toEqual({
			reasoning: false,
			input: ["text"],
			contextWindow: null,
			maxTokens: null,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			efforts: undefined,
		});
	});

	it("native false capability flags remove stale image, reasoning, and tool support", async () => {
		const [spec] = await discoverMistralModels({
			data: [{ id: "mistral-small-latest", capabilities: capabilities({ completion_chat: true }) }],
		});
		const model = buildModel(spec!);
		expect(model.input).toEqual(["text"]);
		expect(model.reasoning).toBe(false);
		expect(model.thinking).toBeUndefined();
		expect(model.supportsTools).toBe(false);
		expect(model.maxTokens).toBeNull();
	});

	it("uses exact native contexts, not a k/M conversion, and never infers output from context", async () => {
		// Safe metadata from authenticated GET /v1/models, 2026-11-15.
		// The cards disagree: Codestral says 128k, Ministral 3B says 256k.
		const models = await discoverMistralModels({
			data: [
				{
					id: "codestral-2508",
					name: "codestral-2508",
					max_context_length: 256000,
					capabilities: capabilities({ completion_chat: true, function_calling: true }),
				},
				{
					id: "ministral-3b-2512",
					name: "ministral-3b-2512",
					max_context_length: 131072,
					capabilities: capabilities({ completion_chat: true, function_calling: true, vision: true }),
				},
			],
		});
		expect(models.find(model => model.id === "codestral-2508")?.contextWindow).toBe(256000);
		expect(models.find(model => model.id === "ministral-3b-2512")?.contextWindow).toBe(131072);
		for (const model of models) expect(model.maxTokens).toBeNull();
	});

	it("carries only the card output cap of GLM 5.3, GLM 5.3 Flash and DeepSeek V4.1 Flash, aliases included", async () => {
		// Cards: "Max output 128k", read as 131072; 131072 and 131073 were both
		// accepted at request time, so it is the card value, not a measured ceiling.
		const chat = capabilities({ completion_chat: true, function_calling: true, reasoning: true });
		const vision = { ...chat, vision: true };
		const models = await discoverMistralModels({
			data: [
				{
					id: "zai-glm-5-3",
					name: "zai-glm-5-3",
					aliases: ["zai-glm-5", "zai-glm-latest"],
					max_context_length: 1048576,
					capabilities: chat,
				},
				{
					id: "zai-glm-latest",
					name: "zai-glm-5-3",
					aliases: ["zai-glm-5-3", "zai-glm-5"],
					max_context_length: 1048576,
					capabilities: chat,
				},
				{
					id: "future-glm-alias",
					name: "zai-glm-5-3",
					aliases: [],
					max_context_length: 1048576,
					capabilities: chat,
				},
				{
					id: "zai-glm-5-3-flash",
					name: "zai-glm-5-3-flash",
					aliases: [],
					max_context_length: 1048576,
					capabilities: vision,
				},
				{
					id: "deepseek-v4-1-flash-1017",
					name: "deepseek-v4-1-flash-1017",
					aliases: [],
					max_context_length: 1048576,
					capabilities: vision,
				},
				{
					id: "mistral-large-4-0",
					name: "mistral-large-4-0",
					aliases: [],
					max_context_length: 1048576,
					capabilities: vision,
				},
			],
		});
		// Generation must not drop the authored cap, including on a new alias.
		applyGeneratedModelPolicies(models);
		const built = new Map(models.map(spec => [spec.id, buildModel(spec) as Model<"openai-completions">]));
		for (const id of [
			"zai-glm-5-3",
			"zai-glm-latest",
			"future-glm-alias",
			"zai-glm-5-3-flash",
			"deepseek-v4-1-flash-1017",
		]) {
			expect(built.get(id)?.maxTokens, id).toBe(131072);
			expect(built.get(id)?.compat.clampOutputToModelMax, id).toBe(true);
		}
		expect(built.get("future-glm-alias")?.thinking).toMatchObject({
			efforts: [Effort.Low, Effort.High, Effort.Max],
			defaultLevel: Effort.Max,
		});
		expect(built.get("mistral-large-4-0")?.maxTokens).toBeNull();
		expect(built.get("mistral-large-4-0")?.compat.clampOutputToModelMax).toBe(false);
	});

	it("lets native vision clear the DeepSeek lineage's id-keyed image strip", async () => {
		const [spec] = await discoverMistralModels({
			data: [
				{
					id: "deepseek-v4-1-flash-1017",
					name: "deepseek-v4-1-flash-1017",
					aliases: [],
					max_context_length: 1048576,
					capabilities: capabilities({
						completion_chat: true,
						function_calling: true,
						reasoning: true,
						vision: true,
					}),
				},
			],
		});
		if (!spec) throw new Error("DeepSeek row not discovered");
		expect(spec.input).toEqual(["text", "image"]);
		expect(spec.compat).toMatchObject({ stripImageInput: false });
		expect((buildModel(spec) as Model<"openai-completions">).compat.stripImageInput).toBe(false);
		const seed = seedModels<"openai-completions">("mistral").find(model => model.id === "deepseek-v4-1-flash-1017")!;
		expect(buildModel(seed).compat.stripImageInput).toBe(false);
	});

	it("keeps still-listed GLM 5.2 with its directly probed effort and off contract", async () => {
		const chat = capabilities({ completion_chat: true, function_calling: true, reasoning: true });
		const models = await discoverMistralModels({
			data: [
				{
					id: "glm-5-2",
					name: "glm-5-2",
					aliases: ["zai-glm-5-2"],
					max_context_length: 1048576,
					capabilities: chat,
				},
				{
					id: "zai-glm-5-2",
					name: "glm-5-2",
					aliases: ["glm-5-2"],
					max_context_length: 1048576,
					capabilities: chat,
				},
			],
		});
		expect(models.map(model => model.id)).toEqual(["glm-5-2", "zai-glm-5-2"]);
		for (const spec of models) {
			const model = buildModel(spec) as Model<"openai-completions">;
			expect(model.reasoning, spec.id).toBe(true);
			expect(model.thinking?.efforts, spec.id).toEqual([Effort.Low, Effort.High, Effort.Max]);
			expect(model.thinking?.requiresEffort, spec.id).not.toBe(true);
			expect(model.compat.reasoningDisableMode, spec.id).toBe("none-effort");
			expect(model.maxTokens, spec.id).toBeNull();
			expect(model.contextWindow, spec.id).toBe(1048576);
		}
	});

	it("honors current alias identity before a stale bundled row and never invents alias roster entries", async () => {
		const models = await discoverMistralModels({
			data: [
				{
					id: "mistral-large-latest",
					name: "mistral-large-4",
					aliases: ["mistral-large-4-0", "not-returned-as-a-row"],
					max_context_length: 1048576,
					capabilities: capabilities({
						completion_chat: true,
						function_calling: true,
						vision: true,
						reasoning: true,
					}),
				},
				{
					// This alias formerly pointed at a retired Magistral model.
					id: "magistral-medium-latest",
					name: "mistral-medium-latest",
					aliases: ["mistral-medium-3-5", null, 7],
					max_context_length: 262144,
					capabilities: capabilities({
						completion_chat: true,
						function_calling: true,
						vision: true,
						reasoning: true,
					}),
				},
			],
		});
		expect(models.map(model => model.id)).toEqual(["magistral-medium-latest", "mistral-large-latest"]);
		const large = buildModel(models.find(model => model.id === "mistral-large-latest")!);
		expect(large.contextWindow).toBe(1048576);
		expect(large.maxTokens).toBeNull();
		expect(large.cost).toMatchObject({ input: 0.7, output: 2.1, cacheRead: 0.07 });
		expect(large.thinking).toMatchObject({
			efforts: [Effort.Low, Effort.Medium, Effort.High],
			defaultLevel: Effort.High,
			requiresEffort: true,
		});
		const medium = buildModel(
			models.find(model => model.id === "magistral-medium-latest")!,
		) as Model<"openai-completions">;
		expect(medium.thinking?.efforts).toEqual([Effort.High]);
		expect(medium.compat.reasoningDisableMode).toBe("none-effort");
		expect(medium.cost).toMatchObject({ input: 1.5, output: 7.5 });
	});

	it("keeps a newly discovered alias's canonical efforts through generation and rebuilding", async () => {
		const [spec] = await discoverMistralModels({
			data: [
				{
					id: "future-native-coding-alias",
					name: "mistral-large-4",
					aliases: ["mistral-large-4-0"],
					max_context_length: 1048576,
					capabilities: capabilities({
						completion_chat: true,
						function_calling: true,
						vision: true,
						reasoning: true,
					}),
				},
			],
		});
		if (!spec) throw new Error("Native alias missing");
		const models = [spec];
		applyGeneratedModelPolicies(models);
		const model = buildModel(models[0]!) as Model<"openai-completions">;
		expect(model.id).toBe("future-native-coding-alias");
		expect(model.thinking).toMatchObject({
			efforts: [Effort.Low, Effort.Medium, Effort.High],
			defaultLevel: Effort.High,
			requiresEffort: true,
		});
		expect(model.compat.reasoningEffortMap.max).toBe("high");
		expect(model.maxTokens).toBeNull();
	});

	it("keeps deprecated chat models without borrowing their replacement's contract", async () => {
		const [model] = await discoverMistralModels({
			data: [
				{
					id: "mistral-medium-3-5",
					max_context_length: 262144,
					deprecation: "2026-10-31T00:00:00Z",
					deprecation_replacement_model: "mistral-large-4-0",
					capabilities: capabilities({
						completion_chat: true,
						function_calling: true,
						vision: true,
						reasoning: true,
					}),
				},
			],
		});
		expect(model?.id).toBe("mistral-medium-3-5");
		expect(model?.contextWindow).toBe(262144);
		expect(model?.thinking?.efforts).toEqual([Effort.High]);
		expect(model?.cost.input).toBe(1.5);
	});

	it("does not confuse audio chat with image input or audio-only specialist APIs", async () => {
		const models = await discoverMistralModels({
			data: [
				{
					id: "voxtral-small-2507",
					max_context_length: 32768,
					capabilities: capabilities({ completion_chat: true, function_calling: true, audio: true }),
				},
				{ id: "voxtral-mini-transcribe-3-0", capabilities: capabilities({ audio_transcription: true }) },
				{
					id: "voxtral-mini-transcribe-realtime-3-0",
					capabilities: capabilities({ audio_transcription_realtime: true }),
				},
				{ id: "voxtral-mini-tts-3-0", capabilities: capabilities({ audio_speech: true, function_calling: true }) },
			],
		});
		const chat = models.filter(model => modelKind(model) === "chat");
		expect(chat.map(model => model.id)).toEqual(["voxtral-small-2507"]);
		expect(chat[0]?.input).toEqual(["text"]);
		expect(chat[0]?.supportsTools).toBe(true);
		expect(chat[0]?.maxTokens).toBeNull();
		expect(models.find(model => model.id === "voxtral-mini-transcribe-3-0")?.api).toBe("mistral-transcriptions");
		expect(models.find(model => model.id === "voxtral-mini-tts-3-0")?.api).toBe("mistral-speech");
	});

	const mediaRows = [
		["mistral-embed", "embedding", "mistral-embeddings", 8192],
		["mistral-embed-2312", "embedding", "mistral-embeddings", 8192],
		["codestral-embed", "embedding", "mistral-embeddings", 8192],
		["codestral-embed-2505", "embedding", "mistral-embeddings", 8192],
		["voxtral-mini-2602", "stt", "mistral-transcriptions", 16384],
		["voxtral-mini-latest", "stt", "mistral-transcriptions", 16384],
		["voxtral-mini-transcribe-3", "stt", "mistral-transcriptions", 65536],
		["voxtral-mini-transcribe-3-0", "stt", "mistral-transcriptions", 65536],
		["voxtral-small-transcribe-3", "stt", "mistral-transcriptions", 65536],
		["voxtral-small-transcribe-3-0", "stt", "mistral-transcriptions", 65536],
		["voxtral-mini-tts-2603", "tts", "mistral-speech", 4096],
		["voxtral-mini-tts-latest", "tts", "mistral-speech", 4096],
		["voxtral-mini-tts-3", "tts", "mistral-speech", 4096],
		["voxtral-mini-tts-3-0", "tts", "mistral-speech", 4096],
	] as const;

	it("seeds the native embedding, transcription and speech rows with valid runner kinds", () => {
		expect(providerEntry("mistral")?.kindApis).toMatchObject({
			embedding: "mistral-embeddings",
			stt: "mistral-transcriptions",
			tts: "mistral-speech",
		});
		const seeds = seedModels("mistral");
		for (const [id, kind, api, contextWindow] of mediaRows) {
			const seed = seeds.find(model => model.id === id);
			if (!seed) throw new Error(`Missing Mistral media seed: ${id}`);
			const model = buildModel(seed);
			expect(model, id).toMatchObject({
				id,
				api,
				kind,
				contextWindow,
				provider: "mistral",
				baseUrl: "https://api.mistral.ai/v1",
				reasoning: false,
				supportsTools: false,
				input: ["text"],
				maxTokens: null,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			});
			expect(model.pricingStatus, id).not.toBe("free");
			expect(model.thinking, id).toBeUndefined();
			expect(runnerApiKind(api), id).toBe(kind);
			expect(apiServesKind(api, kind), id).toBe(true);
			expect(apiServesKind(api, "chat"), id).toBe(false);
		}
	});

	it("preserves typed media rows and native contexts through discovery and catalog generation", async () => {
		const models = await discoverMistralModels({
			data: mediaRows.map(([id, kind, , max_context_length]) => ({
				id,
				max_context_length,
				capabilities: capabilities({
					audio_transcription: kind === "stt",
					audio_speech: kind === "tts",
					// Some TTS rows advertise function_calling; that is not chat.
					function_calling: kind === "tts",
				}),
			})),
		});
		applyGeneratedModelPolicies(models);
		applyCanonicalLimitFallback(models);
		for (const [id, kind, api, contextWindow] of mediaRows) {
			const spec = models.find(model => model.id === id);
			if (!spec) throw new Error(`Missing discovered Mistral media row: ${id}`);
			expect(buildModel(spec), id).toMatchObject({
				id,
				api,
				kind,
				contextWindow,
				provider: "mistral",
				baseUrl: "https://api.mistral.ai/v1",
				reasoning: false,
				supportsTools: false,
				input: ["text"],
				maxTokens: null,
				pricingStatus: "unknown",
			});
		}
		expect(models).toHaveLength(mediaRows.length);
	});

	it("bundles the image-generation row on its own runner api, beside the chat model it calls", () => {
		expect(providerEntry("mistral")?.kindApis).toMatchObject({ image: "mistral-image-generation" });
		const seed = seedModels("mistral").find(model => model.id === "mistral-medium-latest-image");
		if (!seed) throw new Error("Missing Mistral image seed row");
		const model = buildModel(seed);
		expect(model).toMatchObject({
			id: "mistral-medium-latest-image",
			api: "mistral-image-generation",
			kind: "image",
			// Image generation is a tool on a chat model, so the wire id is that model.
			requestModelId: "mistral-medium-latest",
			provider: "mistral",
			baseUrl: "https://api.mistral.ai/v1",
			reasoning: false,
			supportsTools: false,
			input: ["text"],
			maxTokens: null,
		});
		expect(runnerApiKind(model.api)).toBe("image");
		expect(apiServesKind(model.api, "image")).toBe(true);
		expect(apiServesKind(model.api, "chat")).toBe(false);
		// The transport row never displaces the chat model it calls.
		const chat = seedModels("mistral").find(candidate => candidate.id === "mistral-medium-latest");
		expect(chat?.api).toBe("openai-completions");
	});

	it("classifies new native media aliases without inventing aliases or matching arbitrary embed names", async () => {
		const models = await discoverMistralModels({
			data: [
				{
					id: "future-code-vectors",
					name: "codestral-embed",
					aliases: ["not-listed"],
					max_context_length: 12345,
					capabilities: capabilities({}),
				},
				{
					id: "future-transcriber",
					max_context_length: 23456,
					capabilities: capabilities({ audio_transcription: true }),
				},
				{
					id: "future-speaker",
					max_context_length: 34567,
					capabilities: capabilities({ audio_speech: true, function_calling: true }),
				},
				{ id: "not-a-real-embed-model", capabilities: capabilities({}) },
				{ id: "fim-only", capabilities: capabilities({ completion_fim: true }) },
				{ id: "realtime-only", capabilities: capabilities({ audio_transcription_realtime: true }) },
			],
		});
		expect(models.map(model => [model.id, model.api, model.contextWindow])).toEqual([
			["future-code-vectors", "mistral-embeddings", 12345],
			["future-speaker", "mistral-speech", 34567],
			["future-transcriber", "mistral-transcriptions", 23456],
		]);
	});

	it("keeps custom gateway metadata without native capabilities", async () => {
		const [model] = await discoverMistralModels({
			data: [{ id: "gateway-model", context_length: 12345, max_completion_tokens: 321 }],
		});
		expect(model?.contextWindow).toBe(12345);
		expect(model?.maxTokens).toBe(321);
	});

	it("excludes only evidenced retired ids, not still-listed or recycled aliases", () => {
		const spec = (id: string): ModelSpec<"openai-completions"> => ({
			id,
			name: id,
			api: "openai-completions",
			provider: "mistral",
			baseUrl: "https://api.mistral.ai/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: null,
			maxTokens: null,
		});
		const retained = [
			"zai-glm-5-2",
			"glm-5-2",
			"labs-leanstral-1-5-1",
			"magistral-medium-latest",
			"mistral-medium-3-5",
		];
		const retired = [
			"devstral-latest",
			"devstral-2512",
			"magistral-medium-2509",
			"mistral-large-2411",
			"pixtral-large-latest",
			"open-mistral-7b",
		];
		expect(filterModelsDevCatalogRows([...retained, ...retired].map(spec)).map(model => model.id)).toEqual(retained);
		expect(providerEntry("mistral")?.defaultModel).toBe("mistral-large-4-0");
		expect(providerEntry("mistral")?.skipCrossProviderReferenceFills).toBe(true);
	});

	let tempDir: string | undefined;
	afterEach(async () => {
		if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
		tempDir = undefined;
	});

	it("native roster and false capabilities remain authoritative through static/cache merging", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-mistral-"));
		const seed = seedModels<"openai-completions">("mistral").find(model => model.id === "mistral-small-latest")!;
		const { models } = await resolveProviderModels(
			{
				...mistralModelManagerOptions({
					apiKey: "test-key",
					fetch: async () =>
						Response.json({
							data: [
								{
									id: seed.id,
									max_context_length: 123456,
									capabilities: capabilities({ completion_chat: true }),
								},
							],
						}),
				}),
				staticModels: [seed, { ...seed, id: "unlisted-fallback-model" }],
				cacheDbPath: path.join(tempDir, "models.db"),
			},
			"online",
		);
		expect(models.map(model => model.id)).toEqual([seed.id]);
		expect(models[0]?.input).toEqual(["text"]);
		expect(models[0]?.reasoning).toBe(false);
		expect(models[0]?.thinking).toBeUndefined();
		expect(models[0]?.supportsTools).toBe(false);
		expect(models[0]?.contextWindow).toBe(123456);
		expect(models[0]?.maxTokens).toBeNull();
	});

	it("replaces stale chat metadata for native media rows during provider resolution", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-mistral-media-"));
		const ids = ["codestral-embed", "voxtral-mini-transcribe-3-0", "voxtral-mini-tts-3-0"];
		const seeds = seedModels("mistral").filter(model => ids.includes(model.id));
		expect(seeds).toHaveLength(ids.length);
		const { models } = await resolveProviderModels(
			{
				...mistralModelManagerOptions({
					apiKey: "test-key",
					fetch: async () =>
						Response.json({
							data: seeds.map(model => ({
								id: model.id,
								max_context_length: model.contextWindow,
								capabilities: capabilities({
									audio_transcription: model.api === "mistral-transcriptions",
									audio_speech: model.api === "mistral-speech",
								}),
							})),
						}),
				}),
				staticModels: seeds.map((model): ModelSpec => ({
					...model,
					api: "openai-completions",
					kind: "chat",
					reasoning: true,
					supportsTools: true,
					input: ["text", "image"],
					maxTokens: 64000,
				})),
				cacheDbPath: path.join(tempDir, "models.db"),
			},
			"online",
		);
		expect(models).toHaveLength(ids.length);
		for (const model of models) {
			const seed = seeds.find(candidate => candidate.id === model.id)!;
			expect(model, model.id).toMatchObject({
				api: seed.api,
				kind: runnerApiKind(seed.api),
				reasoning: false,
				supportsTools: false,
				input: ["text"],
				contextWindow: seed.contextWindow,
				maxTokens: null,
			});
		}
	});

	it("does not resurrect snapshot output ceilings or borrow another deployment's cap during generation", () => {
		const seed = seedModels<"openai-completions">("mistral").find(model => model.id === "mistral-large-4-0")!;
		const glm = seedModels<"openai-completions">("mistral").find(model => model.id === "zai-glm-5-3")!;
		const models: ModelSpec[] = [
			{ ...seed, maxTokens: 262144 },
			{ ...seed, provider: "nvidia", maxTokens: 262144 },
			// A stale whole-context snapshot cap returns to the card value.
			{ ...glm, maxTokens: 1048576 },
			// A non-seeded row without a discovered canonical cap stays unknown.
			{ ...glm, id: "zai-glm-5-2", maxTokens: 131072 },
		];
		applyGeneratedModelPolicies(models);
		applyCanonicalLimitFallback(models);
		expect(models[0]?.maxTokens).toBeNull();
		expect(models[1]?.maxTokens).toBe(262144);
		expect(models[2]?.maxTokens).toBe(131072);
		expect(models[3]?.maxTokens).toBeNull();
	});
});
