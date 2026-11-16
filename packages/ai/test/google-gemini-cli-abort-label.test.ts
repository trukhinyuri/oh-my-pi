import { afterEach, beforeEach, expect, test } from "bun:test";
import { streamGoogleGeminiCli } from "@oh-my-pi/pi-ai/providers/google-gemini-cli";
import type { Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

const ENDPOINT = "https://daily-cloudcode-pa.googleapis.com";
const USER_INTERRUPT = "Interrupted by user";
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

// Pin the client version so the manifest lookup stays off the injected fetch.
const savedAntigravityVersion = process.env.PI_AI_ANTIGRAVITY_VERSION;
beforeEach(() => {
	process.env.PI_AI_ANTIGRAVITY_VERSION = "2.19.1";
});

afterEach(() => {
	if (savedAntigravityVersion === undefined) delete process.env.PI_AI_ANTIGRAVITY_VERSION;
	else process.env.PI_AI_ANTIGRAVITY_VERSION = savedAntigravityVersion;
});

function streamWith(fetchImpl: FetchImpl, signal: AbortSignal) {
	return streamGoogleGeminiCli(antigravityModel, context, {
		apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
		antigravityEndpointMode: "production",
		fetch: fetchImpl,
		signal,
	});
}

test("reports the caller's abort reason when interrupted before the first SSE event", async () => {
	const controller = new AbortController();
	const fetchImpl: FetchImpl = async (_input, init) => {
		const signal = init?.signal;
		const { promise, reject } = Promise.withResolvers<Response>();
		signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
		queueMicrotask(() => controller.abort(USER_INTERRUPT));
		return promise;
	};

	const result = await streamWith(fetchImpl, controller.signal).result();

	expect(result.stopReason).toBe("aborted");
	expect(result.errorMessage).toBe(USER_INTERRUPT);
});

test("reports the caller's abort reason when interrupted after streamed output", async () => {
	const controller = new AbortController();
	const chunk = `data: ${JSON.stringify({
		response: { candidates: [{ content: { parts: [{ text: "partial answer" }] } }] },
	})}\n\n`;
	const fetchImpl: FetchImpl = async (_input, init) => {
		const signal = init?.signal;
		const stall = Promise.withResolvers<void>();
		signal?.addEventListener("abort", () => stall.resolve(), { once: true });
		let sent = false;
		const response = new Response(
			new ReadableStream<Uint8Array>({
				async pull(stream) {
					if (!sent) {
						sent = true;
						stream.enqueue(new TextEncoder().encode(chunk));
						return;
					}
					await stall.promise;
					stream.error(signal?.reason ?? new DOMException("aborted", "AbortError"));
				},
				cancel() {
					stall.resolve();
				},
			}),
			{ status: 200, headers: { "content-type": "text/event-stream" } },
		);
		Object.defineProperty(response, "url", { value: `${ENDPOINT}/v1internal:streamGenerateContent?alt=sse` });
		return response;
	};

	const stream = streamWith(fetchImpl, controller.signal);
	for await (const event of stream) {
		if (event.type === "text_delta") controller.abort(USER_INTERRUPT);
	}
	const result = await stream.result();

	expect(result.stopReason).toBe("aborted");
	expect(result.errorMessage).toBe(USER_INTERRUPT);
	expect(result.content).toContainEqual(expect.objectContaining({ type: "text", text: "partial answer" }));
});
