import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import * as AIError from "../error";
import { parseMistralErrorBody } from "../utils/mistral-error";
import { EmbeddingApiError, type EmbeddingOptions, postEmbeddingRequest } from "./transport";
import type { EmbeddingRequest, EmbeddingResult } from "./types";

async function responseError(response: Response, model: Model<Api>): Promise<EmbeddingApiError> {
	const { detail, code } = parseMistralErrorBody(await response.text());
	return new EmbeddingApiError(
		`${model.provider}/${model.id} embeddings API error (${response.status}): ${detail ?? response.statusText}`,
		response.status,
		{ headers: response.headers, code },
	);
}

/**
 * Call Mistral's native `POST /v1/embeddings`
 * (https://docs.mistral.ai/api/endpoint/embeddings, 2026-11-15). Its request
 * schema forbids unknown fields and differs from OpenAI's: `input` is text
 * only (a string or an array of strings, no token-id arrays), the vector size
 * is `output_dimension` instead of `dimensions` (honored only by models that
 * support it), and there is no `user` field.
 */
export async function embedMistral(
	model: Model<Api>,
	request: EmbeddingRequest,
	options: EmbeddingOptions,
): Promise<EmbeddingResult> {
	const items: readonly unknown[] = typeof request.input === "string" ? [request.input] : request.input;
	if (!items.every(item => typeof item === "string")) {
		throw new AIError.ValidationError(
			"mistral-embeddings accepts text input only (a string or an array of strings), not token ids",
		);
	}
	if (request.user !== undefined) throw new AIError.ValidationError("mistral-embeddings does not support user");
	const body = {
		model: model.id,
		input: request.input,
		encoding_format: request.encodingFormat,
		...(request.dimensions !== undefined && { output_dimension: request.dimensions }),
	};
	return postEmbeddingRequest(model, body, options, response => responseError(response, model));
}
