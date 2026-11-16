import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { streamGoogleGeminiCli } from "@oh-my-pi/pi-ai/providers/google-gemini-cli";
import type { AssistantMessageEvent, Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

const ENDPOINT = "https://daily-cloudcode-pa.googleapis.com";
const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 1 }] };
const antigravityModel: Model<"google-gemini-cli"> = buildModel({
	id: "gemini-3-flash",
	name: "Gemini 3 Flash (Antigravity)",
	api: "google-gemini-cli",
	provider: "google-antigravity",
	baseUrl: ENDPOINT,
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 32_000,
});

// Verbatim text Cloud Code Assist streamed in place of an answer, after thinking and
// with no finish reason (recorded 2026-11-12).
const FILTER_NOTICE =
	"This request was blocked by Gemini's filters. They can occasionally trigger by mistake on safe coding, security, or biology-related queries. Please try rephrasing your prompt. You can [send feedback](https://aistudio.google.com/docs/troubleshooting#file-bug) or read more about [our policies here](https://policies.google.com/terms/generative-ai/use-policy).";

// Pin the client version so the manifest lookup stays off the injected fetch.
const savedAntigravityVersion = process.env.PI_AI_ANTIGRAVITY_VERSION;
beforeEach(() => {
	process.env.PI_AI_ANTIGRAVITY_VERSION = "2.19.1";
});

afterEach(() => {
	if (savedAntigravityVersion === undefined) delete process.env.PI_AI_ANTIGRAVITY_VERSION;
	else process.env.PI_AI_ANTIGRAVITY_VERSION = savedAntigravityVersion;
});

type Part = { text: string; thought?: boolean };
type ResponseChunk = { candidates: Array<{ content: { role: string; parts: Part[] }; finishReason?: string }> };

function chunk(parts: Part[], finishReason?: string): ResponseChunk {
	return { candidates: [{ content: { role: "model", parts }, ...(finishReason ? { finishReason } : {}) }] };
}

async function run(chunks: ResponseChunk[]) {
	let requests = 0;
	const fetchImpl: FetchImpl = async () => {
		requests += 1;
		const body = chunks.map(response => `data: ${JSON.stringify({ response })}\n\n`).join("");
		const response = new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
		Object.defineProperty(response, "url", { value: `${ENDPOINT}/v1internal:streamGenerateContent?alt=sse` });
		return response;
	};
	const stream = streamGoogleGeminiCli(antigravityModel, context, {
		apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
		antigravityEndpointMode: "auto",
		fetch: fetchImpl,
	});
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	return { result: await stream.result(), events, requests };
}

const streamedText = (events: AssistantMessageEvent[]) =>
	events.flatMap(event => (event.type === "text_delta" ? [event.delta] : [])).join("");

describe("Cloud Code Assist output-filter notice", () => {
	test("ends the turn as an output-filter refusal and never streams or keeps the notice", async () => {
		const { result, events, requests } = await run([
			chunk([{ text: "Planning the helper.", thought: true }]),
			chunk([{ text: FILTER_NOTICE.slice(0, 20) }]),
			chunk([{ text: FILTER_NOTICE.slice(20) }]),
		]);

		expect(requests).toBe(1);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe("Refusal (output_filter): This request was blocked by Gemini's filters.");
		expect(result.stopDetails).toEqual({ type: "refusal", category: "output_filter", explanation: FILTER_NOTICE });
		expect(AIError.isOutputFilterRefusal(result)).toBe(true);
		expect(result.content.map(block => block.type)).toEqual(["thinking"]);
		expect(streamedText(events)).toBe("");
	});

	test("refuses the notice after leading whitespace even when a finish reason arrives", async () => {
		const { result, events } = await run([chunk([{ text: `\n${FILTER_NOTICE}` }], "STOP")]);

		expect(AIError.isOutputFilterRefusal(result)).toBe(true);
		expect(result.content).toEqual([]);
		expect(streamedText(events)).toBe("");
	});

	test("releases held text that only starts like the notice, in stream order", async () => {
		const { result, events } = await run([
			chunk([{ text: "This request" }]),
			chunk([{ text: "Checking the result.", thought: true }]),
			chunk([{ text: " was handled: all checks passed." }], "STOP"),
		]);

		expect(result.stopReason).toBe("stop");
		expect(result.stopDetails).toBeUndefined();
		expect(result.content).toEqual([
			expect.objectContaining({ type: "text", text: "This request" }),
			expect.objectContaining({ type: "thinking", thinking: "Checking the result." }),
			expect.objectContaining({ type: "text", text: " was handled: all checks passed." }),
		]);
		expect(streamedText(events)).toBe("This request was handled: all checks passed.");
	});
});
