import { describe, expect, it } from "bun:test";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import type { Api, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { getGroundedSearchProvider } from "@oh-my-pi/pi-coding-agent/web/search/provider";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/providers/base";
import { searchMistral } from "@oh-my-pi/pi-coding-agent/web/search/providers/mistral";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

const API_KEY = "selected-mistral-api-key";

interface MistralTestFixture {
	authStorage: AuthStorage;
	modelRegistry: ModelRegistry;
	model: Model<Api>;
}

function createFixture(provider = "mistral") {
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime(provider, API_KEY);
	const modelRegistry = new ModelRegistry(authStorage, undefined, { ignoreLocalModelConfig: true });
	const model = buildModel({
		id: "mistral-medium-latest",
		name: "Selected Mistral model",
		api: "openai-completions",
		provider,
		baseUrl: "https://mistral-grounding.example.test/v1/",
		headers: { "X-Selected-Route": "catalog-model" },
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 262_144,
		maxTokens: 16_384,
	});
	return { authStorage, modelRegistry, model };
}

function makeParams(fixture: MistralTestFixture, fetch: FetchImpl, query = "Bun latest release"): SearchParams {
	return {
		query,
		systemPrompt: "Use hosted web search and cite sources.",
		authStorage: fixture.authStorage,
		modelRegistry: fixture.modelRegistry,
		model: fixture.model,
		fetch,
	};
}

/** One Conversations response with a search execution, an answer, and tool references. */
function conversationPayload(overrides: Record<string, unknown> = {}) {
	return {
		object: "conversation.response",
		conversation_id: "conv-1",
		outputs: [
			{ object: "entry", type: "tool.execution", name: "web_search", arguments: '{"query":"Bun latest release"}' },
			{
				object: "entry",
				type: "message.output",
				role: "assistant",
				model: "mistral-medium-latest",
				content: [
					{
						type: "tool_reference",
						tool: "web_search",
						title: "Bun Releases",
						url: "https://bun.sh/blog",
						description: "Release notes for Bun.",
						source: "bun.sh",
					},
					{ type: "text", text: "Bun v1.2 launched." },
					{
						type: "tool_reference",
						tool: "web_search",
						title: "Bun Releases",
						url: "https://bun.sh/blog",
						source: "bun.sh",
					},
				],
			},
		],
		usage: {
			prompt_tokens: 120,
			completion_tokens: 35,
			total_tokens: 155,
			connector_tokens: 900,
			connectors: { web_search: 1 },
		},
		...overrides,
	};
}

describe("Mistral Conversations web search", () => {
	it("posts the inline Conversations request and maps answer, sources, and usage", async () => {
		const fixture = createFixture();
		let requestUrl: string | undefined;
		let requestHeaders: Headers | undefined;
		let requestBody: Record<string, unknown> | undefined;
		const fetch: FetchImpl = async (input, init) => {
			requestUrl = String(input);
			requestHeaders = new Headers(init?.headers);
			requestBody = JSON.parse(String(init?.body));
			return Response.json(conversationPayload());
		};

		try {
			const provider = await getGroundedSearchProvider("mistral");
			expect(provider.id).toBe("mistral");
			expect(provider.label).toBe("Mistral");
			const result = await provider.search(makeParams(fixture, fetch, 'site:bun.sh "latest release" -legacy'));

			expect(requestUrl).toBe("https://mistral-grounding.example.test/v1/conversations");
			expect(requestHeaders?.get("authorization")).toBe(`Bearer ${API_KEY}`);
			expect(requestHeaders?.get("x-selected-route")).toBe("catalog-model");
			expect(requestBody).toEqual({
				model: "mistral-medium-latest",
				inputs: [{ role: "user", content: 'site:bun.sh "latest release" -legacy' }],
				tools: [{ type: "web_search" }],
				stream: false,
				instructions: "Use hosted web search and cite sources.",
			});
			expect(result).toEqual({
				provider: "mistral",
				answer: "Bun v1.2 launched.",
				sources: [
					{
						title: "Bun Releases",
						url: "https://bun.sh/blog",
						snippet: "Release notes for Bun.",
						author: "bun.sh",
					},
				],
				usage: { inputTokens: 120, outputTokens: 35, totalTokens: 155, searchRequests: 1 },
				model: "mistral-medium-latest",
			});
		} finally {
			fixture.authStorage.close();
		}
	});

	it("falls back to the public endpoint when the model carries no base URL", async () => {
		const fixture = createFixture();
		let requestUrl: string | undefined;
		const fetch: FetchImpl = async input => {
			requestUrl = String(input);
			return Response.json(conversationPayload());
		};

		try {
			await searchMistral({ ...makeParams(fixture, fetch), model: { ...fixture.model, baseUrl: "" } });
			expect(requestUrl).toBe("https://api.mistral.ai/v1/conversations");
		} finally {
			fixture.authStorage.close();
		}
	});

	it("omits instructions when the system prompt is blank", async () => {
		const fixture = createFixture();
		let requestBody: Record<string, unknown> | undefined;
		const fetch: FetchImpl = async (_input, init) => {
			requestBody = JSON.parse(String(init?.body));
			return Response.json(conversationPayload());
		};

		try {
			await searchMistral({ ...makeParams(fixture, fetch), systemPrompt: "  " });
			expect(requestBody).not.toHaveProperty("instructions");
		} finally {
			fixture.authStorage.close();
		}
	});

	it("caps parsed sources locally without truncating the answer", async () => {
		const fixture = createFixture();
		const references = Array.from({ length: 4 }, (_, index) => ({
			type: "tool_reference",
			tool: "web_search",
			title: `Result ${index + 1}`,
			url: `https://results.example.test/${index + 1}`,
		}));
		const fetch: FetchImpl = async () =>
			Response.json({
				outputs: [
					{
						type: "message.output",
						model: "mistral-medium-latest",
						content: [...references, { type: "text", text: "Four pages were consulted." }],
					},
				],
				usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
			});

		try {
			const result = await searchMistral({ ...makeParams(fixture, fetch), numSearchResults: 2 });
			expect(result.sources.map(source => source.url)).toEqual([
				"https://results.example.test/1",
				"https://results.example.test/2",
			]);
			expect(result.answer).toBe("Four pages were consulted.");
			expect(result.usage).toEqual({ inputTokens: 1, outputTokens: 1, totalTokens: 2 });
		} finally {
			fixture.authStorage.close();
		}
	});

	it("rejects a grounded answer that consulted no page", async () => {
		const fixture = createFixture();
		const fetch: FetchImpl = async () =>
			Response.json({
				outputs: [
					{
						type: "message.output",
						model: "mistral-medium-latest",
						content: [{ type: "text", text: "From weights." }],
					},
				],
				usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
			});

		try {
			await expect(searchMistral(makeParams(fixture, fetch))).rejects.toMatchObject({
				provider: "mistral",
				status: 204,
				message: expect.stringContaining("returned no sources"),
			});
		} finally {
			fixture.authStorage.close();
		}
	});

	it("classifies HTTP failures without forwarding credential-bearing bodies", async () => {
		const fixture = createFixture();
		try {
			for (const [status, message] of [
				[400, "Mistral Conversations API rejected the request (400)"],
				[401, "mistral: 401 unauthorized"],
				[429, "Mistral API rate limit reached (429)"],
			] as const) {
				let error: unknown;
				try {
					await searchMistral(
						makeParams(fixture, async () => new Response(`API key ${API_KEY} was rejected`, { status })),
					);
				} catch (caught) {
					error = caught;
				}
				expect(error).toMatchObject({ provider: "mistral", status, message });
				expect(error instanceof Error ? error.message : String(error)).not.toContain(API_KEY);
			}

			let quota: unknown;
			try {
				await searchMistral(
					makeParams(fixture, async () => new Response('{"message":"quota exceeded"}', { status: 402 })),
				);
			} catch (caught) {
				quota = caught;
			}
			expect(quota).toMatchObject({ provider: "mistral", status: 402, message: "mistral: credits exhausted" });
		} finally {
			fixture.authStorage.close();
		}
	});

	it("rejects an invalid JSON body", async () => {
		const fixture = createFixture();
		try {
			await expect(
				searchMistral(makeParams(fixture, async () => new Response("not json", { status: 200 }))),
			).rejects.toMatchObject({ provider: "mistral", status: 502 });
		} finally {
			fixture.authStorage.close();
		}
	});

	it("reports availability from the selected provider's credentials", async () => {
		const fixture = createFixture();
		try {
			const provider = await getGroundedSearchProvider("mistral");
			expect(await provider.isAvailable(fixture.authStorage, fixture.model)).toBe(true);
			expect(await provider.isAvailable(fixture.authStorage, { ...fixture.model, provider: "openai" })).toBe(false);
			expect(await provider.isAvailable(fixture.authStorage)).toBe(true);
		} finally {
			fixture.authStorage.close();
		}
	});
});
