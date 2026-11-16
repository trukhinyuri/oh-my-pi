import { describe, expect, it } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { MessageCreateParams } from "@oh-my-pi/pi-ai/providers/anthropic-wire";
import type { Context, FetchImpl, ProviderSessionState } from "@oh-my-pi/pi-ai/types";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { withOfficialAnthropicEndpoint } from "./helpers";

const model = buildModel({
	id: "claude-fable-5",
	name: "Claude Fable 5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 128_000,
});

function answer(): Response {
	const events = [
		{ type: "message_start", message: { id: "msg_ok", usage: { input_tokens: 10, output_tokens: 0 } } },
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "continued" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	];
	return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

function rejected(message: string): Response {
	return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } }), {
		status: 400,
		headers: { "content-type": "application/json" },
	});
}

withOfficialAnthropicEndpoint();

describe("Anthropic compaction/thread wire eligibility", () => {
	it("replays a signed summary verbatim without first sending an incompatible thread", async () => {
		const requests: MessageCreateParams[] = [];
		const betas: string[] = [];
		const fetch: FetchImpl = async (_input, init) => {
			const body = JSON.parse(requestBodyText(init) ?? "{}") as MessageCreateParams;
			requests.push(body);
			betas.push(new Headers(init?.headers).get("anthropic-beta") ?? "");
			return body.thread ? rejected("thread: cannot be combined with a compaction block in messages") : answer();
		};
		const signed = {
			type: "anthropicCompaction" as const,
			provider: "anthropic",
			content: "keep every finding",
			signature: "signed-summary",
			exactTail: true as const,
		};
		const context: Context = {
			messages: [
				{ role: "user", content: "summary", providerPayload: signed, timestamp: 1 },
				{ role: "user", content: "continue from the findings", timestamp: 2 },
			],
		};
		const before = structuredClone(context);
		const reply = await streamAnthropic(model, context, {
			apiKey: "sk-ant-test",
			fetch,
			sessionId: "compacted",
			statefulResponses: true,
			providerSessionState: new Map<string, ProviderSessionState>(),
		}).result();
		expect(reply.stopReason).toBe("stop");
		expect(reply.errorMessage).toBeUndefined();
		expect(requests).toHaveLength(1);
		expect(requests[0].thread).toBeUndefined();
		expect(betas[0]).not.toContain("message-threads-2026-08-12");
		const blocks = requests[0].messages.flatMap(message =>
			typeof message.content === "string" ? [] : message.content,
		);
		expect(blocks).toContainEqual(
			expect.objectContaining({ type: "compaction", content: signed.content, signature: signed.signature }),
		);
		expect(JSON.stringify(requests[0].messages)).toContain("continue from the findings");
		expect(context).toEqual(before);
	});

	it("does not confuse text mentioning compaction with a compaction block", async () => {
		const requests: MessageCreateParams[] = [];
		const fetch: FetchImpl = async (_input, init) => {
			requests.push(JSON.parse(requestBodyText(init) ?? "{}"));
			return answer();
		};
		const reply = await streamAnthropic(
			model,
			{ messages: [{ role: "user", content: '{"type":"compaction"}', timestamp: 1 }] },
			{
				apiKey: "sk-ant-test",
				fetch,
				sessionId: "ordinary",
				statefulResponses: true,
				providerSessionState: new Map<string, ProviderSessionState>(),
			},
		).result();
		expect(reply.stopReason).toBe("stop");
		expect(requests).toHaveLength(1);
		expect(requests[0].thread).toEqual({ type: "create" });
	});

	it("surfaces a provider context overflow without replaying the same body unthreaded", async () => {
		const requests: MessageCreateParams[] = [];
		const fetch: FetchImpl = async (_input, init) => {
			requests.push(JSON.parse(requestBodyText(init) ?? "{}"));
			return rejected("prompt is too long: 1455533 tokens > 1000000 maximum");
		};
		const reply = await streamAnthropic(
			model,
			{ messages: [{ role: "user", content: "history", timestamp: 1 }] },
			{
				apiKey: "sk-ant-test",
				fetch,
				sessionId: "overflow",
				statefulResponses: true,
				providerSessionState: new Map<string, ProviderSessionState>(),
			},
		).result();
		expect(requests).toHaveLength(1);
		expect(reply.stopReason).toBe("error");
		expect(AIError.isContextOverflow(reply)).toBe(true);
	});
});
