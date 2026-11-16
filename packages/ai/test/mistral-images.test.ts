import { describe, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { ProviderHttpError, ValidationError } from "../src/error";
import { generateMistralImage } from "../src/images/mistral-images";
import type { FetchImpl } from "../src/types";

const API_KEY = "sk-mistral-test-key-0123456789";
const IMAGE_BYTES = Buffer.from("mistral image bytes");
const IMAGE_URL = "https://mistralaiblackforestprod.blob.core.windows.net/images/pruna/1/image.jpg?sig=abc";

function imageModel() {
	return buildModel({
		id: "mistral-medium-latest-image",
		name: "Mistral Image Generation",
		api: "mistral-image-generation",
		provider: "mistral",
		baseUrl: "https://api.mistral.ai/v1",
		kind: "image",
		requestModelId: "mistral-medium-latest",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: null,
		maxTokens: null,
		supportsTools: false,
	} satisfies ModelSpec<"mistral-image-generation">);
}

/** The live `chat.multi_completion` shape: an assistant tool call plus the tool turn carrying the URL. */
function multiCompletion(messages?: unknown[]) {
	return {
		object: "chat.multi_completion",
		usage: { request_count: 2 },
		choices: [
			{
				messages: messages ?? [
					{
						role: "assistant",
						tool_calls: [
							{
								id: "ePeOu9L13",
								type: "function",
								function: { name: "generate_image", arguments: '{"prompt": "a cat"}' },
								metadata: { tool_type: "image", integration_id: "integration-1", locale: { language: "en" } },
							},
						],
					},
					{ role: "tool", tool_call_id: "ePeOu9L13", content: JSON.stringify({ url: IMAGE_URL }) },
				],
			},
		],
	};
}

interface Recorded {
	url: string;
	init: RequestInit | undefined;
}

function stubFetch(respond: (url: string, init: RequestInit | undefined) => Response): {
	fetch: FetchImpl;
	calls: Recorded[];
} {
	const calls: Recorded[] = [];
	const fetch: FetchImpl = async (input, init) => {
		const url = String(input);
		calls.push({ url, init });
		return respond(url, init);
	};
	return { fetch, calls };
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function imageResponse(): Response {
	return new Response(IMAGE_BYTES, { status: 200, headers: { "content-type": "image/jpeg" } });
}

describe("mistral image generation", () => {
	test("posts the image_generation tool and returns the fetched image bytes", async () => {
		const { fetch, calls } = stubFetch(url =>
			url === IMAGE_URL ? imageResponse() : jsonResponse(multiCompletion()),
		);

		const result = await generateMistralImage(imageModel(), { prompt: "a cat" }, { apiKey: API_KEY, fetch });

		expect(calls).toHaveLength(2);
		expect(calls[0]?.url).toBe("https://api.mistral.ai/v1/chat/completions");
		expect(calls[0]?.init?.method).toBe("POST");
		expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
			model: "mistral-medium-latest",
			messages: [{ role: "user", content: "a cat" }],
			tools: [{ type: "image_generation" }],
		});
		const headers = calls[0]?.init?.headers as Record<string, string>;
		expect(headers.Authorization).toBe(`Bearer ${API_KEY}`);
		expect(headers["Content-Type"]).toBe("application/json");

		// The blob URL is pre-signed: the download carries no credential.
		expect(calls[1]?.url).toBe(IMAGE_URL);
		expect(calls[1]?.init?.headers).toBeUndefined();

		expect(result.images).toEqual([{ data: IMAGE_BYTES.toString("base64"), mimeType: "image/jpeg" }]);
		expect(result.usage).toMatchObject({ input: 0, output: 0, totalTokens: 0 });
	});

	test("strips the media type parameters of the download content type", async () => {
		const { fetch } = stubFetch(url =>
			url === IMAGE_URL
				? new Response(IMAGE_BYTES, { status: 200, headers: { "content-type": "image/png; charset=binary" } })
				: jsonResponse(multiCompletion()),
		);

		const result = await generateMistralImage(imageModel(), { prompt: "a cat" }, { apiKey: API_KEY, fetch });

		expect(result.images[0]?.mimeType).toBe("image/png");
	});

	test("rejects a response that carries no generate_image tool call", async () => {
		const { fetch, calls } = stubFetch(() =>
			jsonResponse(
				multiCompletion([
					{ role: "assistant", content: "I cannot draw that." },
					{ role: "tool", tool_call_id: "other", content: JSON.stringify({ url: IMAGE_URL }) },
				]),
			),
		);

		const error = await generateMistralImage(imageModel(), { prompt: "a cat" }, { apiKey: API_KEY, fetch }).catch(
			caught => caught,
		);

		expect(error).toBeInstanceOf(ValidationError);
		expect(error.message).toContain("no generate_image tool call");
		expect(calls).toHaveLength(1);
	});

	test("rejects a generate_image result that carries no url", async () => {
		const { fetch, calls } = stubFetch(() =>
			jsonResponse(
				multiCompletion([
					{
						role: "assistant",
						tool_calls: [
							{ id: "call-1", type: "function", function: { name: "generate_image", arguments: "{}" } },
						],
					},
					{ role: "tool", tool_call_id: "call-1", content: JSON.stringify({ status: "failed" }) },
				]),
			),
		);

		const error = await generateMistralImage(imageModel(), { prompt: "a cat" }, { apiKey: API_KEY, fetch }).catch(
			caught => caught,
		);

		expect(error).toBeInstanceOf(ValidationError);
		expect(error.message).toContain("carried no image url");
		expect(calls).toHaveLength(1);
	});

	test("rejects a response without choice messages", async () => {
		const { fetch } = stubFetch(() => jsonResponse({ object: "chat.multi_completion", choices: [{ message: {} }] }));

		const error = await generateMistralImage(imageModel(), { prompt: "a cat" }, { apiKey: API_KEY, fetch }).catch(
			caught => caught,
		);

		expect(error).toBeInstanceOf(ValidationError);
		expect(error.message).toContain("returned no choice messages");
	});

	test("classifies an HTTP failure as a provider error with the provider message only", async () => {
		const providerBody = {
			error: { message: "Invalid model: mistral-medium-latest", type: "invalid_request_error" },
		};
		const { fetch } = stubFetch(() => jsonResponse(providerBody, 422));

		const error = await generateMistralImage(imageModel(), { prompt: "a cat" }, { apiKey: API_KEY, fetch }).catch(
			caught => caught,
		);

		expect(error).toBeInstanceOf(ProviderHttpError);
		expect(error.status).toBe(422);
		expect(error.message).toContain("Invalid model: mistral-medium-latest");
		expect(error.message).not.toContain("invalid_request_error");
	});

	test("never forwards the raw response body or the API key into an error message", async () => {
		const rawBody = `upstream exploded while echoing Authorization: Bearer ${API_KEY}`;
		const { fetch } = stubFetch(
			() => new Response(rawBody, { status: 500, headers: { "content-type": "text/html" } }),
		);

		const error = await generateMistralImage(imageModel(), { prompt: "a cat" }, { apiKey: API_KEY, fetch }).catch(
			caught => caught,
		);

		expect(error).toBeInstanceOf(ProviderHttpError);
		expect(error.status).toBe(500);
		expect(error.message).not.toContain(API_KEY);
		expect(error.message).not.toContain("upstream exploded");
		expect(error.message).toContain("mistral/mistral-medium-latest-image image request failed (500)");
	});

	test("classifies a failed image download by status without echoing the blob url body", async () => {
		const { fetch } = stubFetch(url =>
			url === IMAGE_URL ? new Response("Signature expired", { status: 403 }) : jsonResponse(multiCompletion()),
		);

		const error = await generateMistralImage(imageModel(), { prompt: "a cat" }, { apiKey: API_KEY, fetch }).catch(
			caught => caught,
		);

		expect(error).toBeInstanceOf(ProviderHttpError);
		expect(error.status).toBe(403);
		expect(error.message).toBe("Mistral image download failed (403)");
	});

	test("rejects a download whose content type is not an image", async () => {
		const { fetch } = stubFetch(url =>
			url === IMAGE_URL
				? new Response("<html>nope</html>", { status: 200, headers: { "content-type": "text/html" } })
				: jsonResponse(multiCompletion()),
		);

		const error = await generateMistralImage(imageModel(), { prompt: "a cat" }, { apiKey: API_KEY, fetch }).catch(
			caught => caught,
		);

		expect(error.message).toContain("unsupported content type: text/html");
	});

	test("sniffs the image type when the blob answers application/octet-stream", async () => {
		// Verified live 2026-11-15: the signed blob URL declares application/octet-stream.
		const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("payload")]);
		const { fetch } = stubFetch(url =>
			url === IMAGE_URL
				? new Response(jpeg, { status: 200, headers: { "content-type": "application/octet-stream" } })
				: jsonResponse(multiCompletion()),
		);

		const result = await generateMistralImage(imageModel(), { prompt: "a cat" }, { apiKey: API_KEY, fetch });

		expect(result.images[0]?.mimeType).toBe("image/jpeg");
		expect(result.images[0]?.data).toBe(jpeg.toString("base64"));
	});

	test("ignores aspectRatio and imageSize instead of failing the call", async () => {
		const { fetch, calls } = stubFetch(url =>
			url === IMAGE_URL ? imageResponse() : jsonResponse(multiCompletion()),
		);

		const result = await generateMistralImage(
			imageModel(),
			{ prompt: "a cat", aspectRatio: "16:9", imageSize: "1024x1024" },
			{ apiKey: API_KEY, fetch },
		);

		expect(result.images).toHaveLength(1);
		const body = JSON.parse(String(calls[0]?.init?.body)) as Record<string, unknown>;
		expect(body).not.toHaveProperty("aspect_ratio");
		expect(body).not.toHaveProperty("image_size");
	});

	test("runs one tool turn per requested image", async () => {
		const { fetch, calls } = stubFetch(url =>
			url === IMAGE_URL ? imageResponse() : jsonResponse(multiCompletion()),
		);

		const result = await generateMistralImage(
			imageModel(),
			{ prompt: "a cat", count: 2 },
			{ apiKey: API_KEY, fetch },
		);

		expect(result.images).toHaveLength(2);
		expect(calls.filter(call => call.url === IMAGE_URL)).toHaveLength(2);
		expect(calls.filter(call => call.url.endsWith("/chat/completions"))).toHaveLength(2);
	});

	test("rejects request fields the image_generation tool cannot carry", async () => {
		const { fetch, calls } = stubFetch(() => jsonResponse(multiCompletion()));
		const options = { apiKey: API_KEY, fetch };

		await expect(
			generateMistralImage(
				imageModel(),
				{ prompt: "a cat", inputImages: [{ data: IMAGE_BYTES.toString("base64"), mimeType: "image/png" }] },
				options,
			),
		).rejects.toThrow(ValidationError);
		expect(calls).toHaveLength(0);
	});
});
