import { describe, expect, it } from "bun:test";
import type { AssistantMessage, Message } from "@oh-my-pi/pi-ai";
import { transformMessages, withCredentialRedaction } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { builtinCredentialSecretEntries } from "@oh-my-pi/pi-coding-agent/secrets";
import { obfuscateMessages } from "@oh-my-pi/pi-coding-agent/secrets/message-transform";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";

/**
 * Request preparation reuses the work it did for history the previous request
 * already sent. Each check compares that warm path with a full recompute of
 * the same ~300k-token context, fastest run against fastest run so a load
 * spike on a busy machine does not decide; `bench/request-prep.bench.ts`
 * reports the absolute numbers.
 */

const TARGET_TOKENS = 300_000;
const SAMPLES = 7;

/** About `TARGET_TOKENS` of code-like history at four characters a token. */
function buildHistory(): Message[] {
	const messages: Message[] = [];
	let chars = 0;
	for (let turn = 0; chars < TARGET_TOKENS * 4; turn++) {
		const output = Array.from(
			{ length: 60 },
			(_, row) =>
				`export function handler${turn}_${row}(input: Request): Response { return route(input, "/api/v1/items/${row}"); }\n`,
		).join("");
		const assistant: AssistantMessage = {
			role: "assistant",
			content: [
				{ type: "text", text: `Reading module ${turn} to trace the request path.` },
				{ type: "toolCall", id: `call_${turn}`, name: "read", arguments: { path: `src/module${turn}.ts` } },
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-opus-5-5",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: turn * 3 + 2,
		};
		messages.push({ role: "user", content: `Continue with module ${turn}.`, timestamp: turn * 3 + 1 }, assistant, {
			role: "toolResult",
			toolCallId: `call_${turn}`,
			toolName: "read",
			content: [{ type: "text", text: output }],
			isError: false,
			timestamp: turn * 3 + 3,
		});
		chars += output.length + 80;
	}
	return messages;
}

function time(run: () => unknown): number {
	const start = Bun.nanoseconds();
	run();
	return (Bun.nanoseconds() - start) / 1e6;
}

describe("request preparation at 300k tokens", () => {
	const history = buildHistory();

	it("re-obfuscates sent history in at most half the time of a full scan", () => {
		const entries = builtinCredentialSecretEntries();
		const cold: number[] = [];
		const warm: number[] = [];
		obfuscateMessages(new SecretObfuscator(entries), history);
		for (let sample = 0; sample < SAMPLES; sample++) {
			// A fresh obfuscator holds no retained scans, whatever its retention
			// window (upstream 9f728bd56e keeps scans for several batches).
			const obfuscator = new SecretObfuscator(entries);
			cold.push(time(() => obfuscateMessages(obfuscator, history)));
			warm.push(time(() => obfuscateMessages(obfuscator, history)));
		}

		expect(Math.min(...warm)).toBeLessThanOrEqual(Math.min(...cold) * 0.5);
	});

	it("re-redacts sent history in at most half the time of fresh history", () => {
		const model = getBundledModel("anthropic", "claude-opus-5-5");
		if (!model) throw new Error("Expected bundled claude-opus-5-5");
		const cold: number[] = [];
		const warm: number[] = [];
		withCredentialRedaction(true, () => {
			transformMessages(history, model);
			for (let sample = 0; sample < SAMPLES; sample++) {
				// Fresh objects carry the same text but none of the per-block results.
				const fresh = structuredClone(history);
				cold.push(time(() => transformMessages(fresh, model)));
				warm.push(time(() => transformMessages(history, model)));
			}
		});

		expect(Math.min(...warm)).toBeLessThanOrEqual(Math.min(...cold) * 0.5);
	});
});
