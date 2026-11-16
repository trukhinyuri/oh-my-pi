import { describe, expect, it } from "bun:test";
import { embed, EmbeddingApiError, isEmbeddingApi } from "@oh-my-pi/pi-ai/embeddings";
import { ProviderResponseError, ValidationError } from "@oh-my-pi/pi-ai/error";
import { isSpeechApi, SpeechApiError, synthesizeSpeech } from "@oh-my-pi/pi-ai/speech";
import { isTranscriptionApi, TranscriptionApiError, transcribeAudio } from "@oh-my-pi/pi-ai/transcription";
import { parseMistralErrorBody } from "@oh-my-pi/pi-ai/utils/mistral-error";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { Api, FetchImpl, Model, ModelKind } from "@oh-my-pi/pi-catalog/types";

const AUDIO = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00]);
// A preset returned by GET /v2/audio/voices?type=preset in the native smoke receipt.
const PRESET_VOICE_ID = "01a14675-dc30-778a-8d01-b5dead5a522a";

function mistralModel(id: string, api: Api, kind: ModelKind): Model<Api> {
	return buildModel({
		id,
		name: id,
		api,
		provider: "mistral",
		baseUrl: "https://api.mistral.ai/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: null,
		maxTokens: null,
		kind,
		supportsTools: false,
	});
}

interface Captured {
	url: string;
	authorization: string | null;
	body: unknown;
}

function recordingFetch(respond: () => Response): { fetch: FetchImpl; calls: Captured[] } {
	const calls: Captured[] = [];
	const fetchImpl: FetchImpl = async (input, init) => {
		calls.push({
			url: String(input),
			authorization: new Headers(init?.headers).get("authorization"),
			body: init?.body instanceof FormData ? init.body : JSON.parse(String(init?.body)),
		});
		return respond();
	};
	return { fetch: fetchImpl, calls };
}

describe("parseMistralErrorBody", () => {
	it("reads the flat Mistral envelope, including 422 detail lists and numeric codes", () => {
		expect(
			parseMistralErrorBody(
				JSON.stringify({
					object: "error",
					message: "Word-level segments are not enabled for this model",
					type: "invalid_request_invalid_args",
					param: null,
					code: "3051",
					raw_status_code: 400,
				}),
			),
		).toEqual({ detail: "Word-level segments are not enabled for this model", code: "3051" });
		expect(
			parseMistralErrorBody(
				JSON.stringify({
					object: "error",
					message: { detail: [{ loc: ["body", "language"], msg: "Invalid language alpha2 code" }] },
					type: "invalid_request_message",
				}),
			),
		).toEqual({ detail: "Invalid language alpha2 code", code: "invalid_request_message" });
		expect(parseMistralErrorBody(JSON.stringify({ detail: [{ msg: "a" }, { msg: "b" }] }))).toEqual({
			detail: "a; b",
			code: undefined,
		});
		expect(parseMistralErrorBody(JSON.stringify({ message: "x", code: 3051 }))).toEqual({
			detail: "x",
			code: "3051",
		});
		expect(parseMistralErrorBody("upstream timeout")).toEqual({ detail: "upstream timeout", code: undefined });
	});
});

describe("mistral-embeddings", () => {
	const model = mistralModel("codestral-embed", "mistral-embeddings", "embedding");

	it("is an embedding API", () => {
		expect(isEmbeddingApi("mistral-embeddings")).toBe(true);
	});

	it("sends output_dimension, never dimensions or user, and decodes the shared envelope", async () => {
		const { fetch, calls } = recordingFetch(() =>
			Response.json({
				id: "emb-1",
				object: "list",
				data: [{ object: "embedding", index: 0, embedding: [0.5, -0.25] }],
				model: "codestral-embed",
				usage: { prompt_tokens: 6, completion_tokens: 0, total_tokens: 6, prompt_audio_seconds: null },
			}),
		);
		const result = await embed(
			model,
			{ input: ["fn main() {}"], encodingFormat: "float", dimensions: 2 },
			{ apiKey: "mistral-key", fetch },
		);
		expect(calls).toEqual([
			{
				url: "https://api.mistral.ai/v1/embeddings",
				authorization: "Bearer mistral-key",
				body: { model: "codestral-embed", input: ["fn main() {}"], encoding_format: "float", output_dimension: 2 },
			},
		]);
		expect(result.embeddings).toEqual([{ index: 0, embedding: [0.5, -0.25] }]);
		expect(result.usage).toMatchObject({ input: 6, output: 0, totalTokens: 6 });
	});

	it("preserves base64 embeddings without adding an output dimension", async () => {
		const model = mistralModel("mistral-embed", "mistral-embeddings", "embedding");
		const { fetch, calls } = recordingFetch(() =>
			Response.json({
				object: "list",
				data: [{ object: "embedding", index: 0, embedding: "AACAPwAAAEA=" }],
				model: "mistral-embed",
				usage: { prompt_tokens: 2, completion_tokens: 0, total_tokens: 2 },
			}),
		);
		const result = await embed(model, { input: "hello", encodingFormat: "base64" }, { apiKey: "k", fetch });
		expect(calls[0]?.url).toBe("https://api.mistral.ai/v1/embeddings");
		expect(calls[0]?.body).toEqual({ model: "mistral-embed", input: "hello", encoding_format: "base64" });
		expect(result.model).toBe("mistral-embed");
		expect(result.embeddings).toEqual([{ index: 0, embedding: "AACAPwAAAEA=" }]);
		expect(result.usage).toMatchObject({ input: 2, output: 0, totalTokens: 2 });
	});

	it("rejects token-id input and user before dispatch", async () => {
		const { fetch, calls } = recordingFetch(() => Response.json({}));
		await expect(
			embed(model, { input: [[1, 2, 3]], encodingFormat: "float" }, { apiKey: "mistral-key", fetch }),
		).rejects.toBeInstanceOf(ValidationError);
		await expect(
			embed(model, { input: "hello", encodingFormat: "float", user: "u" }, { apiKey: "mistral-key", fetch }),
		).rejects.toBeInstanceOf(ValidationError);
		expect(calls).toHaveLength(0);
	});

	it("surfaces the Mistral error message and code", async () => {
		const { fetch } = recordingFetch(() =>
			Response.json(
				{ object: "error", message: "Invalid model: codestral-embed", type: "invalid_model", code: "1500" },
				{ status: 400 },
			),
		);
		const error = await embed(
			model,
			{ input: "hello", encodingFormat: "float" },
			{ apiKey: "mistral-key", fetch },
		).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(EmbeddingApiError);
		expect(error).toMatchObject({
			status: 400,
			code: "1500",
			message: "mistral/codestral-embed embeddings API error (400): Invalid model: codestral-embed",
		});
	});
});

describe("mistral-transcriptions", () => {
	const model = mistralModel("voxtral-mini-transcribe-3-0", "mistral-transcriptions", "stt");

	it("is a transcription API", () => {
		expect(isTranscriptionApi("mistral-transcriptions")).toBe(true);
	});

	it("posts only fields Mistral defines and normalizes the native response", async () => {
		const { fetch, calls } = recordingFetch(() =>
			Response.json({
				model: "voxtral-mini-transcribe-3-0",
				text: "Hello there.",
				language: null,
				segments: [
					{
						type: "transcription_segment",
						text: "Hello there.",
						start: 0,
						end: 1.5,
						score: null,
						speaker_id: "speaker_0",
					},
				],
				usage: { prompt_tokens: 40, completion_tokens: 4, total_tokens: 44, prompt_audio_seconds: 2 },
			}),
		);
		const result = await transcribeAudio(
			model,
			{
				audio: AUDIO,
				mimeType: "audio/wav",
				fileName: "clip.wav",
				language: "en",
				temperature: 0,
				responseFormat: "verbose_json",
			},
			{ apiKey: "mistral-key", fetch },
		);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.url).toBe("https://api.mistral.ai/v1/audio/transcriptions");
		expect(calls[0]?.authorization).toBe("Bearer mistral-key");
		const form = calls[0]?.body as FormData;
		expect([...form.keys()].sort()).toEqual(["file", "language", "model", "temperature", "timestamp_granularities"]);
		expect(form.get("model")).toBe("voxtral-mini-transcribe-3-0");
		expect(form.get("language")).toBe("en");
		expect(form.get("temperature")).toBe("0");
		// verbose_json without explicit granularities asks for segment timestamps.
		expect(form.getAll("timestamp_granularities")).toEqual(["segment"]);
		const file = form.get("file");
		expect(file).toBeInstanceOf(File);
		expect((file as File).name).toBe("clip.wav");
		expect((file as File).type).toBe("audio/wav");
		expect(new Uint8Array(await (file as File).arrayBuffer())).toEqual(AUDIO);

		expect(result.text).toBe("Hello there.");
		expect(result.language).toBeUndefined();
		expect(result.duration).toBeUndefined();
		expect(result.seconds).toBe(2);
		expect(result.segments).toEqual([
			{
				type: "transcription_segment",
				text: "Hello there.",
				start: 0,
				end: 1.5,
				score: null,
				speaker_id: "speaker_0",
				speaker: "speaker_0",
			},
		]);
		expect(result.usage).toMatchObject({ input: 40, output: 4, totalTokens: 44 });
	});

	it("repeats explicit granularities without the OpenAI [] suffix and sends none for json", async () => {
		const respond = () => Response.json({ model: "m", text: "ok", language: "fr", usage: {} });
		const explicit = recordingFetch(respond);
		await transcribeAudio(
			model,
			{ audio: AUDIO, mimeType: "audio/wav", responseFormat: "json", timestampGranularities: ["segment", "word"] },
			{ apiKey: "k", fetch: explicit.fetch },
		);
		const explicitForm = explicit.calls[0]?.body as FormData;
		expect(explicitForm.getAll("timestamp_granularities")).toEqual(["segment", "word"]);
		expect(explicitForm.has("timestamp_granularities[]")).toBe(false);
		expect(explicitForm.has("response_format")).toBe(false);

		const plain = recordingFetch(respond);
		const result = await transcribeAudio(
			model,
			{ audio: AUDIO, mimeType: "audio/wav", responseFormat: "json" },
			{ apiKey: "k", fetch: plain.fetch },
		);
		expect((plain.calls[0]?.body as FormData).has("timestamp_granularities")).toBe(false);
		expect(result.language).toBe("fr");
	});

	it("rejects a prompt instead of dropping it", async () => {
		const { fetch, calls } = recordingFetch(() => Response.json({}));
		await expect(
			transcribeAudio(
				model,
				{ audio: AUDIO, mimeType: "audio/wav", responseFormat: "json", prompt: "Names: Trukhin" },
				{ apiKey: "k", fetch },
			),
		).rejects.toBeInstanceOf(ValidationError);
		expect(calls).toHaveLength(0);
	});

	it("maps the Mistral error envelope and rejects segments without timing", async () => {
		const failing = recordingFetch(() =>
			Response.json(
				{
					object: "error",
					message: "Word-level segments are not enabled for this model",
					type: "invalid_request_invalid_args",
					code: "3051",
				},
				{ status: 400 },
			),
		);
		const error = await transcribeAudio(
			model,
			{ audio: AUDIO, mimeType: "audio/wav", responseFormat: "json", timestampGranularities: ["word"] },
			{ apiKey: "k", fetch: failing.fetch },
		).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(TranscriptionApiError);
		expect(error).toMatchObject({
			status: 400,
			code: "3051",
			message:
				"mistral/voxtral-mini-transcribe-3-0 transcription API error (400): Word-level segments are not enabled for this model",
		});

		const untimed = recordingFetch(() =>
			Response.json({ model: "m", text: "x", language: "en", segments: [{ text: "x", start: null, end: null }] }),
		);
		await expect(
			transcribeAudio(
				model,
				{ audio: AUDIO, mimeType: "audio/wav", responseFormat: "verbose_json" },
				{ apiKey: "k", fetch: untimed.fetch },
			),
		).rejects.toBeInstanceOf(ProviderResponseError);
	});
});

describe("mistral-speech", () => {
	const model = mistralModel("voxtral-mini-tts-3-0", "mistral-speech", "tts");
	const WAV = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x10, 0x20, 0x30, 0x40]);

	it("is a speech API", () => {
		expect(isSpeechApi("mistral-speech")).toBe(true);
	});

	it("sends voice_id and response_format and decodes base64 audio_data", async () => {
		const { fetch, calls } = recordingFetch(() => Response.json({ audio_data: WAV.toBase64() }));
		const result = await synthesizeSpeech(
			model,
			{ text: "The test status is ready.", voice: PRESET_VOICE_ID, format: "wav" },
			{ apiKey: "mistral-key", fetch },
		);
		expect(calls).toEqual([
			{
				url: "https://api.mistral.ai/v1/audio/speech",
				authorization: "Bearer mistral-key",
				body: {
					model: "voxtral-mini-tts-3-0",
					input: "The test status is ready.",
					voice_id: PRESET_VOICE_ID,
					response_format: "wav",
				},
			},
		]);
		expect(result.audio).toEqual(WAV);
		expect(result.mimeType).toBe("audio/wav");
	});

	it("requires a voice and rejects options the wire does not define before dispatch", async () => {
		const { fetch, calls } = recordingFetch(() => Response.json({ audio_data: WAV.toBase64() }));
		for (const request of [
			{ text: "hi", format: "mp3" as const },
			{ text: "hi", voice: "", format: "mp3" as const },
			{ text: "hi", voice: "   ", format: "mp3" as const },
			{ text: "hi", voice: PRESET_VOICE_ID, format: "aac" as const },
			{ text: "hi", voice: PRESET_VOICE_ID, format: "mp3" as const, language: "fr" },
			{ text: "hi", voice: PRESET_VOICE_ID, format: "mp3" as const, speed: 1.2 },
			{ text: "hi", voice: PRESET_VOICE_ID, format: "mp3" as const, instructions: "calm" },
			{ text: "hi", voice: PRESET_VOICE_ID, format: "mp3" as const, sampleRate: 16_000 },
			{ text: "hi", voice: PRESET_VOICE_ID, format: "mp3" as const, bitRate: 64_000 },
		]) {
			await expect(synthesizeSpeech(model, request, { apiKey: "k", fetch })).rejects.toBeInstanceOf(ValidationError);
		}
		expect(calls).toHaveLength(0);
	});

	it("reports HTTP errors and malformed audio envelopes", async () => {
		const missingVoice = recordingFetch(() =>
			Response.json({ object: "error", message: "Voice 'nope' not found.", type: "invalid_voice" }, { status: 404 }),
		);
		const httpError = await synthesizeSpeech(
			model,
			{ text: "hi", voice: "nope", format: "mp3" },
			{ apiKey: "k", fetch: missingVoice.fetch },
		).catch((caught: unknown) => caught);
		expect(httpError).toBeInstanceOf(SpeechApiError);
		expect(httpError).toMatchObject({ status: 404 });

		for (const body of [{ audio: "x" }, { audio_data: "%%%" }, { audio_data: "" }]) {
			const malformed = recordingFetch(() => Response.json(body));
			await expect(
				synthesizeSpeech(
					model,
					{ text: "hi", voice: PRESET_VOICE_ID, format: "mp3" },
					{ apiKey: "k", fetch: malformed.fetch },
				),
			).rejects.toBeInstanceOf(ProviderResponseError);
		}
	});
});
