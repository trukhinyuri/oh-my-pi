/**
 * Mistral Web Search Provider
 *
 * Uses Mistral's Conversations API with the built-in `web_search` connector:
 * the model runs the search server-side and answers with `tool_reference`
 * chunks for every page it consulted. No agent is created — an inline
 * `model` plus `tools` is enough, and the org may forbid agent creation.
 */
import { type Api, type AuthStorage, type Model, withAuth } from "@oh-my-pi/pi-ai";
import { asRecord } from "@oh-my-pi/pi-utils";
import { SearchProviderError, type SearchResponse, type SearchSource, type SearchUsage } from "../types";
import { clampNumResults } from "../utils";
import type { SearchParams } from "./base";
import { assertHostedSearchPreset, SearchProvider } from "./base";
import { classifyProviderHttpError, withHardTimeout } from "./utils";

const DEFAULT_BASE_URL = "https://api.mistral.ai/v1";
const DEFAULT_NUM_RESULTS = 10;
const MAX_NUM_RESULTS = 100;
const WEB_SEARCH_TOOL = "web_search";

/**
 * `<baseUrl>/conversations`. The catalog base URL already carries the `/v1`
 * prefix; an unset base URL falls back to the public endpoint.
 */
function conversationsEndpoint(baseUrl: string | undefined): string {
	const base = baseUrl?.trim() ? baseUrl.trim() : DEFAULT_BASE_URL;
	return `${base.replace(/\/+$/, "")}/conversations`;
}

function buildRequestBody(params: SearchParams): Record<string, unknown> {
	const body: Record<string, unknown> = {
		model: params.model.requestModelId ?? params.model.id,
		inputs: [{ role: "user", content: params.query }],
		tools: [{ type: WEB_SEARCH_TOOL }],
		stream: false,
	};
	if (params.systemPrompt.trim()) body.instructions = params.systemPrompt;
	return body;
}

/**
 * Compact HTTP failure. The response body is only used for the shared
 * quota/auth classification; free-form text is never forwarded, because
 * provider error bodies can echo the submitted key.
 */
function httpError(status: number, bodyText: string): SearchProviderError {
	const classified = classifyProviderHttpError("mistral", status, bodyText);
	if (classified) return classified;
	const messages: Record<number, string> = {
		400: "Mistral Conversations API rejected the request (400)",
		402: "Mistral API billing limit reached (402)",
		404: "Mistral Conversations API endpoint or model not found (404)",
		429: "Mistral API rate limit reached (429)",
		500: "Mistral Conversations API failed (500)",
	};
	return new SearchProviderError(
		"mistral",
		messages[status] ?? `Mistral Conversations API request failed (${status})`,
		status,
	);
}

function textField(record: Record<string, unknown>, key: string): string | undefined {
	const value = record[key];
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function readResponse(payload: unknown, modelId: string, resultLimit: number): SearchResponse {
	const response = asRecord(payload);
	if (!response) {
		throw new SearchProviderError("mistral", "Mistral Conversations API returned an invalid response", 502);
	}

	const outputs = Array.isArray(response.outputs)
		? response.outputs.map(asRecord).filter(entry => entry !== null)
		: [];

	const answerParts: string[] = [];
	const sources: SearchSource[] = [];
	const seenUrls = new Set<string>();
	let outputModel: string | undefined;

	for (const entry of outputs) {
		if (entry.type !== "message.output") continue;
		outputModel = textField(entry, "model") ?? outputModel;
		const chunks =
			typeof entry.content === "string"
				? [{ type: "text", text: entry.content }]
				: Array.isArray(entry.content)
					? entry.content.map(asRecord).filter(chunk => chunk !== null)
					: [];
		for (const chunk of chunks) {
			if (chunk.type === "text") {
				const text = textField(chunk, "text");
				if (text) answerParts.push(text);
				continue;
			}
			if (chunk.type !== "tool_reference") continue;
			const url = textField(chunk, "url");
			if (!url || seenUrls.has(url)) continue;
			seenUrls.add(url);
			const snippet = textField(chunk, "description");
			// `source` is an undocumented site label on the chunk; it maps onto
			// the shared `author` slot the same way Kimi's `site_name` does.
			const author = textField(chunk, "source");
			sources.push({
				title: textField(chunk, "title") ?? url,
				url,
				...(snippet ? { snippet } : {}),
				...(author ? { author } : {}),
			});
		}
	}

	// A grounded answer without a single consulted page is the model answering
	// from its weights, not a search result (the 204 convention in `types.ts`).
	if (sources.length === 0) {
		throw new SearchProviderError(
			"mistral",
			"Mistral web search returned no sources; the model answered without consulting web_search",
			204,
		);
	}

	const answer = answerParts.length > 0 ? answerParts.join("\n\n") : undefined;
	const usageRecord = asRecord(response.usage);
	const usage: SearchUsage = {};
	if (typeof usageRecord?.prompt_tokens === "number") usage.inputTokens = usageRecord.prompt_tokens;
	if (typeof usageRecord?.completion_tokens === "number") usage.outputTokens = usageRecord.completion_tokens;
	if (typeof usageRecord?.total_tokens === "number") usage.totalTokens = usageRecord.total_tokens;
	const webSearchRequests = asRecord(usageRecord?.connectors)?.web_search;
	if (typeof webSearchRequests === "number") usage.searchRequests = webSearchRequests;

	return {
		provider: "mistral",
		answer,
		sources: sources.slice(0, resultLimit),
		usage: Object.keys(usage).length > 0 ? usage : undefined,
		model: outputModel ?? modelId,
	};
}

/** Execute hosted web search through the selected Mistral Conversations model. */
export async function searchMistral(params: SearchParams): Promise<SearchResponse> {
	assertHostedSearchPreset(params);
	const resultLimit = clampNumResults(params.numSearchResults ?? params.limit, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS);
	const body = buildRequestBody(params);
	const keyOrResolver = params.modelRegistry.resolver(params.model, params.sessionId);
	return withAuth(
		keyOrResolver,
		async apiKey => {
			const configuredHeaders = await params.modelRegistry.resolveModelHeaders(params.model, params.signal);
			const headers = new Headers(configuredHeaders);
			headers.set("Authorization", `Bearer ${apiKey}`);
			headers.set("Content-Type", "application/json");
			headers.set("Accept", "application/json");
			const response = await (params.fetch ?? fetch)(conversationsEndpoint(params.model.baseUrl), {
				method: "POST",
				headers,
				body: JSON.stringify(body),
				signal: withHardTimeout(params.signal, params.timeoutMs),
			});
			if (!response.ok) throw httpError(response.status, await response.text().catch(() => ""));
			let payload: unknown;
			try {
				payload = await response.json();
			} catch {
				throw new SearchProviderError("mistral", "Mistral Conversations API returned invalid JSON", 502);
			}
			return readResponse(payload, params.model.id, resultLimit);
		},
		{
			signal: params.signal,
			missingKeyMessage: `Mistral API credentials not found for selected provider "${params.model.provider}".`,
		},
	);
}

/** Search provider for Mistral's Conversations `web_search` connector. */
export class MistralProvider extends SearchProvider {
	readonly id = "mistral";
	readonly label = "Mistral";

	isAvailable(authStorage: AuthStorage, model?: Model<Api>): boolean {
		return authStorage.keys.source(model?.provider ?? "mistral") !== undefined;
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchMistral(params);
	}
}
