import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { configureCredentialRedaction, transformMessages } from "@oh-my-pi/pi-ai/providers/transform-messages";
import type { AssistantMessage, Message } from "@oh-my-pi/pi-ai/types";
import { assistantMessage, testModel, toolResultMessage } from "./helpers/uai2";

const model = testModel("openai-responses", "openai", "gpt-test", {
	baseUrl: "https://api.openai.com/v1",
	reasoning: false,
});
const openaiTurn = (content: AssistantMessage["content"]) =>
	assistantMessage(content, { api: "openai-responses", provider: "openai", model: "gpt-test" });
const user = (content: string): Message => ({ role: "user", content, timestamp: 0 });

beforeAll(() => configureCredentialRedaction(true));
afterAll(() => configureCredentialRedaction(false));

describe("transformMessages credential redaction", () => {
	it("passes real tokens through untouched when redaction is off", () => {
		configureCredentialRedaction(false);
		try {
			const content = "Token: ghp_AbCd1234EfGh5678IjKl9012MnOp3456QrSt";
			expect(transformMessages([user(content)], model)[0]).toMatchObject({ content });
		} finally {
			configureCredentialRedaction(true);
		}
	});

	it("redacts tokens in user text, assistant text, tool-call arguments and tool results", () => {
		const transformed = transformMessages(
			[
				user("Token: gho_************************************"),
				openaiTurn([
					{ type: "text", text: "I found this key: sk-proj-************************************" },
					{
						type: "toolCall",
						id: "call_x",
						name: "bash",
						arguments: { command: "echo gho_************************************" },
					},
				]),
				toolResultMessage("call_x", "Token is ghp_************************************ inside output", {
					toolName: "bash",
				}),
			],
			model,
		);

		expect(transformed).toMatchObject([
			{ role: "user", content: "Token: [github_token_redacted]" },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "I found this key: [openai_token_redacted]" },
					{ type: "toolCall", arguments: { command: "echo [github_token_redacted]" } },
				],
			},
			{ role: "toolResult", content: [{ type: "text", text: "Token is [github_token_redacted] inside output" }] },
		]);
	});

	it("drops an Anthropic thinking signature when redacting its signed content", () => {
		const claude = testModel("anthropic-messages", "anthropic", "claude-test", {
			baseUrl: "https://api.anthropic.com",
		});
		const transformed = transformMessages(
			[
				assistantMessage(
					[
						{
							type: "thinking",
							thinking: "Use sk-ABCdef1234567890ABCdef1234567890ABCdef1234567890ABCdef123456.",
							thinkingSignature: "signed-thinking-bytes",
						},
					],
					{ model: "claude-test", stopReason: "stop" },
				),
			],
			claude,
		);
		expect(transformed[0]).toMatchObject({ role: "assistant", content: [] });
	});

	it("drops a tool thought signature after redacting its arguments", () => {
		const transformed = transformMessages(
			[
				openaiTurn([
					{
						type: "toolCall",
						id: "call_signed",
						name: "run",
						arguments: { token: "sk-ABCdef1234567890ABCdef1234567890ABCdef1234567890ABCdef123456" },
						thoughtSignature: "signed-tool-arguments",
					},
				]),
			],
			model,
		);
		const block = (transformed[0] as AssistantMessage).content[0];
		expect(block).toMatchObject({ type: "toolCall", arguments: { token: "[openai_token_redacted]" } });
		expect(block.type === "toolCall" && block.thoughtSignature).toBeFalsy();
	});

	it("preserves credential-shaped prose that is not a plausible live token", () => {
		const content = "The example key is sk-abcdefghijklmnopqrstuvwxyz.";
		expect(transformMessages([user(content)], model)[0]).toMatchObject({ content });
	});
});

describe("transformMessages redaction across requests", () => {
	// Built at runtime so the fixture is token-shaped only where the test needs it.
	const token = `ghp_${"Ab3".repeat(12)}`;

	const history = (): Message[] => [
		{ role: "user", content: `Token: ${token}`, timestamp: 1 },
		{
			role: "assistant",
			content: [
				{ type: "text", text: "running it" },
				{ type: "toolCall", id: "call_x", name: "bash", arguments: { command: "env" } },
			],
			api: "openai-responses",
			provider: "openai",
			model: "gpt-test",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 2,
		},
		{
			role: "toolResult",
			toolCallId: "call_x",
			toolName: "bash",
			content: [{ type: "text", text: "clean output" }],
			isError: false,
			timestamp: 3,
		},
	];

	it("redacts reused history exactly as fresh history", () => {
		const reused = history();
		const first = transformMessages(reused, model);
		const second = transformMessages(reused, model);

		expect(second).toEqual(first);
		expect(second).toEqual(transformMessages(history(), model));
		expect(second[0]).toMatchObject({ role: "user", content: "Token: [github_token_redacted]" });
	});

	it("redacts again after a message or block text changes in place", () => {
		const messages = history();
		transformMessages(messages, model);
		const userMessage = messages[0];
		const resultMessage = messages[2];
		if (userMessage.role !== "user" || resultMessage.role !== "toolResult") throw new Error("Unexpected fixture");
		const resultBlock = resultMessage.content[0];
		if (resultBlock.type !== "text") throw new Error("Unexpected fixture");
		userMessage.content = "Token: none";
		resultBlock.text = `leaked ${token}`;

		const transformed = transformMessages(messages, model);

		expect(transformed[0]).toMatchObject({ role: "user", content: "Token: none" });
		expect(transformed[2]).toMatchObject({
			role: "toolResult",
			content: [{ type: "text", text: "leaked [github_token_redacted]" }],
		});
	});
});
