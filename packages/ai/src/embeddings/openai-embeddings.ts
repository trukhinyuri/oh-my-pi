import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import { readOpenAIErrorEnvelope } from "../utils/openai-http";
import { EmbeddingApiError, type EmbeddingOptions, postEmbeddingRequest } from "./transport";
import type { EmbeddingRequest, EmbeddingResult } from "./types";

async function responseError(response: Response, model: Model<Api>): Promise<EmbeddingApiError> {
	const { detail, code } = await readOpenAIErrorEnvelope(response);
	return new EmbeddingApiError(
		`${model.provider}/${model.id} embeddings API error (${response.status}): ${detail || response.statusText}`,
		response.status,
		{ headers: response.headers, code },
	);
}

/** Call an OpenAI/OpenRouter-compatible embeddings endpoint. */
export function embedOpenAI(
	model: Model<Api>,
	request: EmbeddingRequest,
	options: EmbeddingOptions,
): Promise<EmbeddingResult> {
	const body = {
		model: model.id,
		input: request.input,
		encoding_format: request.encodingFormat,
		...(request.dimensions !== undefined && { dimensions: request.dimensions }),
		...(request.user !== undefined && { user: request.user }),
	};
	return postEmbeddingRequest(model, body, options, response => responseError(response, model));
}
