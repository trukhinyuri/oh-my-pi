import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import { type } from "@oh-my-pi/omptype";
import * as AIError from "../error";
import { postSpeechRequest } from "./transport";
import type { SpeechFormat, SpeechOptions, SpeechRequest, SpeechResult } from "./types";

/** `SpeechOutputFormat` values Mistral accepts; it has no AAC. */
export const MISTRAL_SPEECH_FORMATS = ["mp3", "wav", "pcm", "flac", "opus"] as const satisfies readonly SpeechFormat[];

const speechResponseSchema = type({ audio_data: "string" });

/**
 * Call Mistral's native `POST /v1/audio/speech`
 * (https://docs.mistral.ai/api/endpoint/audio/speech, 2026-11-15).
 *
 * The voice is mandatory: with neither `voice_id` nor `ref_audio` the service
 * answers 400 "Either ref_audio or voice must be provided". Pass an explicit
 * voice id returned by `GET /v2/audio/voices?type=preset`, or an already saved
 * workspace voice; this runner never selects or clones a voice. Language,
 * speed, sample rate, bit rate and style instructions are not supported.
 * A non-streamed response is JSON `{ "audio_data": "<base64>" }`, not raw audio bytes.
 */
export async function synthesizeMistralSpeech(
	model: Model<Api>,
	request: SpeechRequest,
	options: SpeechOptions,
): Promise<SpeechResult> {
	if (request.voice === undefined || request.voice.trim().length === 0) {
		throw new AIError.ValidationError(
			"mistral-speech requires an explicit voice id from GET /v2/audio/voices?type=preset or an already saved workspace voice",
		);
	}
	if (!(MISTRAL_SPEECH_FORMATS as readonly SpeechFormat[]).includes(request.format)) {
		throw new AIError.ValidationError(
			`mistral-speech does not support ${request.format} output; use ${MISTRAL_SPEECH_FORMATS.join(", ")}`,
		);
	}
	if (request.language !== undefined) {
		throw new AIError.ValidationError("mistral-speech does not support language; the voice sets the accent");
	}
	if (request.speed !== undefined) throw new AIError.ValidationError("mistral-speech does not support speed");
	if (request.instructions !== undefined) {
		throw new AIError.ValidationError("mistral-speech does not support instructions");
	}
	if (request.sampleRate !== undefined)
		throw new AIError.ValidationError("mistral-speech does not support sampleRate");
	if (request.bitRate !== undefined) throw new AIError.ValidationError("mistral-speech does not support bitRate");

	const label = `${model.provider}/${model.id}`;
	const payload: Record<string, unknown> = {
		model: model.id,
		input: request.text,
		voice_id: request.voice,
		response_format: request.format,
	};
	return postSpeechRequest(model, "/audio/speech", payload, request.format, options, async response => {
		const malformed = (detail: string, cause?: unknown) =>
			new AIError.ProviderResponseError(`${label} speech response ${detail}`, {
				provider: model.provider,
				kind: "envelope",
				cause,
			});
		let body: unknown;
		try {
			body = await response.json();
		} catch (error) {
			throw malformed("is not JSON", error);
		}
		const parsed = speechResponseSchema(body);
		if (parsed instanceof type.errors) throw malformed(`is malformed: ${parsed.summary}`);
		let audio: Uint8Array;
		try {
			audio = Uint8Array.fromBase64(parsed.audio_data);
		} catch (error) {
			throw malformed("has invalid base64 audio_data", error);
		}
		if (audio.byteLength === 0) throw malformed("has empty audio_data");
		return audio;
	});
}
