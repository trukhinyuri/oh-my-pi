import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import * as AIError from "../error";
import { embedMistral } from "./mistral-embeddings";
import { embedOpenAI } from "./openai-embeddings";
import type { EmbeddingOptions } from "./transport";
import type { EmbeddingRequest, EmbeddingResult } from "./types";

export * from "./mistral-embeddings";
export * from "./openai-embeddings";
export * from "./transport";
export * from "./types";

/** Catalog APIs {@link embed} serves; the auth gateway gates `/v1/embeddings` on these. */
export const EMBEDDING_APIS = ["openai-embeddings", "mistral-embeddings"] as const;
export type EmbeddingApi = (typeof EMBEDDING_APIS)[number];

/** Whether a catalog API computes embeddings through a cloud transport. */
export function isEmbeddingApi(api: Api): api is EmbeddingApi {
	return (EMBEDDING_APIS as readonly Api[]).includes(api);
}

/** Dispatch an embedding request through the transport selected by the catalog model. */
export function embed(
	model: Model<Api>,
	request: EmbeddingRequest,
	options: EmbeddingOptions,
): Promise<EmbeddingResult> {
	switch (model.api) {
		case "openai-embeddings":
			return embedOpenAI(model, request, options);
		case "mistral-embeddings":
			return embedMistral(model, request, options);
		default:
			throw new AIError.ConfigurationError(`Unsupported embeddings API: ${model.api}`);
	}
}
