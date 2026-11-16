import { expect, test } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	compact,
	createCompactionSummaryMessage,
	DEFAULT_COMPACTION_SETTINGS,
	defaultConvertToLlm,
	findAnthropicCompactionCut,
	getAnthropicCompactionPayload,
} from "@oh-my-pi/pi-agent-core/compaction";
import { completeSimple, type Context } from "@oh-my-pi/pi-ai";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import {
	DateCwdReminderInjector,
	findDateCwdReminderPrefixCut,
	isDateCwdReminderControl,
} from "@oh-my-pi/pi-coding-agent/session/date-cwd-reminder";
import * as snapcompact from "@oh-my-pi/snapcompact";

const model = buildModel({
	id: "claude-fable-5-1",
	name: "Fable",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 128_000,
});
const systemPrompt = ["unchanged live system"];
const tools = ["read", "write"].map(name => ({
	name,
	description: name,
	parameters: { type: "object", properties: {} },
}));
interface WireBlock {
	type: string;
	text?: string;
	[key: string]: unknown;
}
interface WireMessage {
	role: string;
	content: string | WireBlock[];
	output_config?: { effort: string };
}
interface WireBody {
	messages: WireMessage[];
	system?: unknown;
	tools?: unknown;
}

function normalized(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(normalized);
	if (value === null || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.entries(value)
			.filter(([key]) => key !== "cache_control")
			.map(([key, entry]) => [
				key,
				key === "content" && typeof entry === "string" ? [{ type: "text", text: entry }] : normalized(entry),
			]),
	);
}

function range(body: WireBody, first: string, last: string): WireMessage[] {
	const contains = (message: WireMessage, text: string) =>
		typeof message.content === "string"
			? message.content.includes(text)
			: message.content.some(block => block.text?.includes(text));
	const from = body.messages.findIndex(message => contains(message, first));
	const to = body.messages.findIndex(message => contains(message, last));
	expect(from).toBeGreaterThanOrEqual(0);
	expect(to).toBeGreaterThanOrEqual(from);
	return body.messages.slice(from, to + 1);
}

function streamResponse(events: { type: string; [key: string]: unknown }[]): Response {
	return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "Content-Type": "text/event-stream" },
	});
}

// Every nonempty raw cut: user/assistant heads, inside the tool pair, and
// immediately before/after the reminder anchor. The unsafe tool cut advances.
for (const requestedCut of [1, 2, 3, 4, 5, 6, 7, 8, 9]) {
	test(`transformed-tail wire continuity at raw cut ${requestedCut}, including a second compaction`, async () => {
		const injector = new DateCwdReminderInjector();
		let date = "2026-11-09";
		let cwd = "/project/before";
		let sequence = 0;
		const epoch = Date.now();
		const history: AgentMessage[] = [];
		const contextFor = (messages: AgentMessage[], active: string[]): Context =>
			injector.transform(
				{
					systemPrompt,
					messages: defaultConvertToLlm(messages),
					tools: tools.filter(tool => active.includes(tool.name)),
					inactiveTools: tools.filter(tool => !active.includes(tool.name)),
				},
				date,
				cwd,
			);
		const user = (text: string) =>
			history.push({ role: "user", content: text, attribution: "user", timestamp: epoch + ++sequence });
		async function turn(messages: AgentMessage[], active: string[], reasoning: Effort, text: string, call?: string) {
			let body: WireBody | undefined;
			const reply = await completeSimple(model, contextFor(messages, active), {
				apiKey: "sk-ant-test",
				reasoning,
				fetch: async (_input, init) => {
					body = JSON.parse(requestBodyText(init) ?? "{}");
					const events: { type: string; [key: string]: unknown }[] = [
						{
							type: "message_start",
							message: {
								id: `msg-${sequence}`,
								role: "assistant",
								model: model.id,
								usage: { input_tokens: 5, output_tokens: 0 },
							},
						},
						{ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
						{
							type: "content_block_delta",
							index: 0,
							delta: { type: "thinking_delta", thinking: `reason ${text}` },
						},
						{
							type: "content_block_delta",
							index: 0,
							delta: { type: "signature_delta", signature: `sig-${text}` },
						},
						{ type: "content_block_stop", index: 0 },
						{ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
						{ type: "content_block_delta", index: 1, delta: { type: "text_delta", text } },
						{ type: "content_block_stop", index: 1 },
					];
					if (call)
						events.push(
							{
								type: "content_block_start",
								index: 2,
								content_block: { type: "tool_use", id: call, name: "read", input: {} },
							},
							{ type: "content_block_stop", index: 2 },
						);
					return streamResponse([
						...events,
						{
							type: "message_delta",
							delta: { stop_reason: call ? "tool_use" : "end_turn" },
							usage: { input_tokens: 5, output_tokens: 3 },
						},
						{ type: "message_stop" },
					]);
				},
			});
			expect(reply.stopReason).not.toBe("error");
			if (!body) throw new Error("No serialized live request");
			return { body, reply: { ...reply, timestamp: epoch + ++sequence } };
		}

		user("wire-user-0");
		history.push((await turn(history, ["read"], Effort.High, "wire-assistant-0")).reply);
		user("wire-user-1");
		history.push((await turn(history, ["read"], Effort.High, "wire-call", "toolu_read")).reply);
		history.push({
			role: "toolResult",
			toolCallId: "toolu_read",
			toolName: "read",
			content: [{ type: "text", text: "wire-result" }],
			isError: false,
			timestamp: epoch + ++sequence,
		});
		// The real injector emits a developer control, not a new user turn, on a mid-loop rollover.
		date = "2026-11-10";
		cwd = "/project/after";
		history.push((await turn(history, ["read", "write"], Effort.Low, "wire-after-reminder")).reply);
		user("wire-user-2");
		history.push((await turn(history, ["read"], Effort.Medium, "wire-assistant-2")).reply);
		user("wire-user-3");
		history.push((await turn(history, ["read"], Effort.High, "wire-assistant-3")).reply);
		const live = (await turn(history, ["read"], Effort.High, "wire-not-retained")).body;
		const transformed = contextFor(history, ["read"]);
		expect(transformed.messages.filter(isDateCwdReminderControl)).toHaveLength(1);
		const keptWire = range(live, "wire-user-1", "wire-assistant-3");
		expect(JSON.stringify(keptWire)).toContain("/project/after");
		expect(
			keptWire.filter(
				message =>
					message.role === "system" &&
					(message.output_config || JSON.stringify(message.content).includes("tool_reference")),
			),
		).toHaveLength(4);

		async function compactAndReplay(
			messages: AgentMessage[],
			initialCut: number,
			oracle: WireBody,
			lastText: string,
			label: string,
		) {
			const keptFrom = findAnthropicCompactionCut(messages, initialCut);
			const kept = messages[keptFrom];
			if (!kept || (kept.role !== "user" && kept.role !== "assistant")) throw new Error("Expected a kept turn");
			let headText: string | undefined;
			if (typeof kept.content === "string") headText = kept.content;
			else {
				const textBlock = kept.content.find(block => block.type === "text");
				if (textBlock?.type === "text") headText = textBlock.text;
			}
			if (!headText) throw new Error("Kept head has no identifying text");
			const expectedTail = range(oracle, headText, lastText);
			let builds = 0;
			const requests: WireBody[] = [];
			const result = await compact(
				{
					firstKeptEntryId: `entry-${initialCut}`,
					messagesToSummarize: messages.slice(0, initialCut),
					turnPrefixMessages: [],
					recentMessages: messages.slice(initialCut),
					recentEntryIds: messages.slice(initialCut).map((_, index) => `entry-${initialCut + index}`),
					isSplitTurn: false,
					tokensBefore: 0,
					fileOps: snapcompact.createFileOps(),
					settings: { ...DEFAULT_COMPACTION_SETTINGS, reserveTokens: 1000, keepRecentTokens: 1 },
				},
				model,
				"sk-ant-test",
				undefined,
				undefined,
				{
					oneshotRetry: false,
					thinkingLevel: Effort.High,
					buildProviderContext: async (summarized, retained) => {
						builds++;
						const prefixLength = defaultConvertToLlm(summarized).length;
						const liveContext = contextFor([...summarized, ...retained], ["read"]);
						const cut = findDateCwdReminderPrefixCut(liveContext.messages, prefixLength);
						return {
							...liveContext,
							messages: liveContext.messages.slice(0, cut),
							retainedMessages: liveContext.messages.slice(cut),
						};
					},
					fetch: async (_input, init) => {
						const body: WireBody = JSON.parse(requestBodyText(init) ?? "{}");
						requests.push(body);
						const toolChanges = body.messages.flatMap(message =>
							typeof message.content === "string"
								? []
								: message.content.flatMap(block =>
										block.type === "compaction"
											? ((block.tool_changes as WireBlock[] | undefined) ?? [])
											: block.type === "tool_addition" || block.type === "tool_removal"
												? [block]
												: [],
									),
						);
						return streamResponse([
							{
								type: "message_start",
								message: { id: label, model: model.id, usage: { input_tokens: 8, output_tokens: 0 } },
							},
							{
								type: "content_block_start",
								index: 0,
								content_block: {
									type: "compaction",
									content: `signed ${label}`,
									signature: `sig-${label}`,
									...(toolChanges.length ? { tool_changes: toolChanges } : {}),
								},
							},
							{ type: "content_block_stop", index: 0 },
							{
								type: "message_delta",
								delta: { stop_reason: "compaction" },
								usage: { input_tokens: 8, output_tokens: 4 },
							},
							{ type: "message_stop" },
						]);
					},
				},
			);
			expect(builds).toBe(1);
			expect(requests).toHaveLength(1);
			// Check outside fetch: an assertion is not a retriable transport failure.
			// Prefix plus tail must cover the actual live wire without losing or
			// relocating the reminder and request controls at the boundary.
			expect(normalized(requests[0].messages)).toEqual(
				normalized(oracle.messages.slice(0, oracle.messages.indexOf(expectedTail[0]))),
			);
			expect(result.firstKeptEntryId).toBe(`entry-${keptFrom}`);
			const payload = getAnthropicCompactionPayload(JSON.parse(JSON.stringify(result.preserveData)));
			const after: AgentMessage[] = [
				createCompactionSummaryMessage(result.summary, 0, new Date(epoch + ++sequence).toISOString(), {
					providerPayload: payload,
					historyRewriteAt: kept.timestamp - 1,
				}),
				...messages.slice(keptFrom),
				{ role: "user", content: `wire-new-user-${label}`, attribution: "user", timestamp: epoch + ++sequence },
			];
			const next = await turn(after, ["read"], Effort.High, `wire-new-assistant-${label}`);
			// An assistant kept head is merged into the summary's assistant wire
			// message; remove only the signed block before comparing the exact tail.
			const replayMessages = next.body.messages.flatMap(message => {
				if (typeof message.content === "string" || message.content[0]?.type !== "compaction") return [message];
				const content = message.content.slice(1);
				return content.length ? [{ ...message, content }] : [];
			});
			expect(normalized(range({ ...next.body, messages: replayMessages }, headText, lastText))).toEqual(
				normalized(expectedTail),
			);
			expect(normalized(next.body.tools)).toEqual(normalized(oracle.tools));
			for (const message of messages.slice(keptFrom)) {
				if (message.role !== "assistant") continue;
				for (const block of message.content) {
					if (block.type === "thinking" && block.thinkingSignature) {
						expect(JSON.stringify(next.body.messages)).toContain(block.thinkingSignature);
					}
				}
			}
			return { messages: [...after, next.reply], lastText: `wire-new-assistant-${label}` };
		}

		const first = await compactAndReplay(history, requestedCut, live, "wire-assistant-3", "first");
		const liveAgain = (await turn(first.messages, ["read"], Effort.High, "wire-second-oracle")).body;
		await compactAndReplay(first.messages, 2, liveAgain, first.lastText, "second");
	});
}
