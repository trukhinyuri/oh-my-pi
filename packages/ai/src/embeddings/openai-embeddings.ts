import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import { EmbeddingApiError, type EmbeddingOptions, postEmbeddingRequest } from "./transport";
import type { EmbeddingRequest, EmbeddingResult } from "./types";

async function responseError(response: Response, model: Model<Api>): Promise<EmbeddingApiError> {
	const text = await response.text();
	let detail = text;
	let code: string | undefined;
	try {
		const parsed: unknown = JSON.parse(text);
		if (parsed && typeof parsed === "object" && "error" in parsed) {
			const error = parsed.error;
			if (error && typeof error === "object") {
				const envelope = error as { message?: unknown; code?: unknown; type?: unknown };
				if (typeof envelope.message === "string") detail = envelope.message;
				if (typeof envelope.code === "string") code = envelope.code;
				else if (typeof envelope.type === "string") code = envelope.type;
			}
		}
	} catch {}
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
