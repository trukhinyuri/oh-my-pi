import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import * as AIError from "../error";
import { transcribeMistral } from "./mistral-transcriptions";
import { transcribeOpenAI } from "./openai-transcriptions";
import type { TranscriptionOptions } from "./transport";
import type { TranscriptionRequest, TranscriptionResult } from "./types";

export * from "./mistral-transcriptions";
export * from "./openai-transcriptions";
export * from "./transport";
export * from "./types";

/** Catalog APIs {@link transcribeAudio} serves; dictation and the gateway gate on these. */
export const TRANSCRIPTION_APIS = ["openai-transcriptions", "mistral-transcriptions"] as const;
export type TranscriptionApi = (typeof TRANSCRIPTION_APIS)[number];

/** Whether a catalog API transcribes audio through a cloud transport (local inference is tool-only). */
export function isTranscriptionApi(api: Api): api is TranscriptionApi {
	return (TRANSCRIPTION_APIS as readonly Api[]).includes(api);
}

/** Dispatch an audio transcription through the transport selected by the catalog model. */
export function transcribeAudio(
	model: Model<Api>,
	request: TranscriptionRequest,
	options: TranscriptionOptions,
): Promise<TranscriptionResult> {
	switch (model.api) {
		case "openai-transcriptions":
			return transcribeOpenAI(model, request, options);
		case "mistral-transcriptions":
			return transcribeMistral(model, request, options);
		default:
			throw new AIError.ConfigurationError(`Unsupported transcription API: ${model.api}`);
	}
}
