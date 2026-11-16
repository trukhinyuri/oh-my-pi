import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import type { Api, Model, Usage } from "@oh-my-pi/pi-catalog/types";
import { type } from "@oh-my-pi/omptype";
import * as AIError from "../error";
import { parseMistralErrorBody } from "../utils/mistral-error";
import { postTranscriptionRequest, TranscriptionApiError, type TranscriptionOptions } from "./transport";
import type { TranscriptionRequest, TranscriptionResult, TranscriptionSegment } from "./types";

// TranscriptionResponse in https://docs.mistral.ai/openapi.yaml (2026-11-15):
// `language` may be null, there is no `duration` or `words`, and usage is the
// shared UsageInfo (`prompt_tokens`, `completion_tokens`, `total_tokens`,
// `prompt_audio_seconds`).
const upstreamResponseSchema = type({
	text: "string",
	"language?": "string | null",
	"segments?": "object[]",
	"usage?": "object",
});

interface UpstreamUsage {
	prompt_tokens?: unknown;
	completion_tokens?: unknown;
	total_tokens?: unknown;
	prompt_audio_seconds?: unknown;
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function decodeUsage(model: Model<Api>, raw: unknown): { usage: Usage; seconds?: number } {
	const upstream = raw && typeof raw === "object" ? (raw as UpstreamUsage) : {};
	const input = finiteNumber(upstream.prompt_tokens) ?? 0;
	const output = finiteNumber(upstream.completion_tokens) ?? 0;
	const usage: Usage = {
		input,
		output,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: finiteNumber(upstream.total_tokens) ?? input + output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	calculateCost(model, usage);
	return { usage, seconds: finiteNumber(upstream.prompt_audio_seconds) };
}

/** Normalize `TranscriptionSegmentChunk`s; `speaker_id` (set when diarizing) becomes `speaker`. */
function decodeSegments(model: Model<Api>, segments: object[]): TranscriptionSegment[] {
	return segments.map((raw, position) => {
		const text = Reflect.get(raw, "text");
		const start = finiteNumber(Reflect.get(raw, "start"));
		const end = finiteNumber(Reflect.get(raw, "end"));
		if (typeof text !== "string" || start === undefined || end === undefined) {
			throw new AIError.ProviderResponseError(
				`${model.provider}/${model.id} transcription response has no text or timing at segments[${position}]`,
				{ provider: model.provider, kind: "envelope" },
			);
		}
		const speaker = Reflect.get(raw, "speaker_id");
		return { ...raw, text, start, end, ...(typeof speaker === "string" && { speaker }) };
	});
}

async function responseError(response: Response, model: Model<Api>): Promise<TranscriptionApiError> {
	const { detail, code } = parseMistralErrorBody(await response.text());
	return new TranscriptionApiError(
		`${model.provider}/${model.id} transcription API error (${response.status}): ${detail ?? response.statusText}`,
		response.status,
		{ headers: response.headers, code },
	);
}

/**
 * Call Mistral's native multipart `POST /v1/audio/transcriptions`
 * (https://docs.mistral.ai/api/endpoint/audio/transcriptions, 2026-11-15).
 *
 * The form carries only fields Mistral's AudioTranscriptionRequest defines.
 * It has no `response_format` and no free-text `prompt` (`context_bias` is a
 * word list, not a prompt), so a prompt is rejected rather than dropped.
 * Segments are returned only when `timestamp_granularities` asks for them, so
 * `verbose_json` without explicit granularities requests segment timestamps,
 * matching what that format returns on the OpenAI wire. Repeated
 * `timestamp_granularities` fields follow Mistral's own SDK encoding; word
 * granularity is left to the service, which answers 400 on models without it.
 */
export async function transcribeMistral(
	model: Model<Api>,
	request: TranscriptionRequest,
	options: TranscriptionOptions,
): Promise<TranscriptionResult> {
	if (request.prompt !== undefined) {
		throw new AIError.ValidationError("mistral-transcriptions does not support prompt");
	}
	const form = new FormData();
	const fileName = request.fileName?.trim() || "audio";
	form.append("file", new File([request.audio], fileName, { type: request.mimeType }));
	form.append("model", model.id);
	if (request.language !== undefined) form.append("language", request.language);
	if (request.temperature !== undefined) form.append("temperature", String(request.temperature));
	const granularities =
		request.timestampGranularities ?? (request.responseFormat === "verbose_json" ? ["segment"] : []);
	for (const granularity of granularities) form.append("timestamp_granularities", granularity);

	const body = await postTranscriptionRequest(model, form, options, response => responseError(response, model));
	const parsed = upstreamResponseSchema(body);
	if (parsed instanceof type.errors) {
		throw new AIError.ProviderResponseError(
			`${model.provider}/${model.id} transcription response is malformed: ${parsed.summary}`,
			{ provider: model.provider, kind: "envelope" },
		);
	}
	const decoded = decodeUsage(model, parsed.usage);
	return {
		text: parsed.text,
		...(typeof parsed.language === "string" && { language: parsed.language }),
		...(parsed.segments !== undefined && { segments: decodeSegments(model, parsed.segments) }),
		...(decoded.seconds !== undefined && { seconds: decoded.seconds }),
		usage: decoded.usage,
	};
}
