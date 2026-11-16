/**
 * Anthropic native compaction wire boundaries, through the real provider
 * serializer and stream parser; only HTTP is replaced. The summarized wire
 * must be exactly the live wire up to the first kept turn, request controls
 * included: a control the kept head's request placed at the cut ends the
 * summarized prefix, a tail never begins at a `system` control, summarized
 * effort controls are not re-sent (the next fold runs at the top-level
 * effort), and signed `tool_changes` replay verbatim. The next live request
 * replays the kept turns exactly as live requests sent them, controls inside
 * them included, and restates an effort the summary reset.
 */
import { describe, expect, test } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	type CompactionPreparation,
	type CompactionResult,
	compact,
	createCompactionSummaryMessage,
	DEFAULT_COMPACTION_SETTINGS,
	defaultConvertToLlm,
	getAnthropicCompactionPayload,
} from "@oh-my-pi/pi-agent-core/compaction";
import { type AssistantMessage, type Context, completeSimple, type Usage } from "@oh-my-pi/pi-ai";
import type { AnthropicOutputEffort, AnthropicRequestControls } from "@oh-my-pi/pi-ai/types";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import * as snapcompact from "@oh-my-pi/snapcompact";

const model = buildModel({
	id: "claude-fable-5-1",
	name: "Claude Fable 5.1",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 128_000,
});
const usage: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const SYSTEM = ["unchanged live system"];
const tools: NonNullable<Context["tools"]> = ["read", "write"].map(name => ({
	name,
	description: name,
	parameters: { type: "object", properties: {} },
}));

type WireBlock = { type: string; text?: string; [key: string]: unknown };
interface WireMessage {
	role: string;
	content: string | WireBlock[];
	output_config?: { effort?: string };
}
interface WireBody {
	messages: WireMessage[];
	system?: unknown;
	tools?: { name: string; defer_loading?: boolean }[];
	output_config?: { effort?: string };
}

function controls(index: number, active: string[], effort: AnthropicOutputEffort): AnthropicRequestControls {
	return {
		messageIndex: index,
		tools: { declared: ["read", "write"], deferred: ["write"], active },
		effort: { topLevel: "high", tail: effort },
	};
}

function user(index: number): AgentMessage {
	return { role: "user", attribution: "user", content: `wire-user-${index}`, timestamp: index + 1 };
}

function assistant(index: number, requestControls: AnthropicRequestControls, call?: string): AssistantMessage {
	return {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: `reasoning ${index}`, thinkingSignature: `sig-thinking-${index}` },
			{ type: "text", text: `wire-assistant-${index}` },
			...(call ? [{ type: "toolCall" as const, id: call, name: "read", arguments: { path: "notes" } }] : []),
		],
		timestamp: index + 1,
		provider: model.provider,
		model: model.id,
		api: model.api,
		usage,
		stopReason: call ? "toolUse" : "stop",
		requestControls,
	};
}

/**
 * Live requests recorded a tool addition with a lower effort inside a tool
 * loop (before `a5`), a return to `high` before `u6`, a removal before `a7`,
 * and for the last turn `medium` before `u8` plus an addition before `a9`.
 */
function history(): AgentMessage[] {
	return [
		user(0),
		assistant(1, controls(1, ["read"], "high")),
		user(2),
		assistant(3, controls(3, ["read"], "high"), "read-1"),
		{
			role: "toolResult",
			attribution: "agent",
			toolCallId: "read-1",
			toolName: "read",
			content: [{ type: "text", text: "wire-result-4" }],
			isError: false,
			timestamp: 5,
		},
		assistant(5, controls(5, ["read", "write"], "low")),
		user(6),
		assistant(7, controls(7, ["read"], "high")),
		user(8),
		assistant(9, controls(9, ["read", "write"], "medium")),
	];
}

function preparation(messages: AgentMessage[], keptFrom: number): CompactionPreparation {
	const recentEntryIds = messages.slice(keptFrom).map((_, offset) => `m${keptFrom + offset}`);
	return {
		firstKeptEntryId: recentEntryIds[0],
		messagesToSummarize: messages.slice(0, keptFrom),
		turnPrefixMessages: [],
		recentMessages: messages.slice(keptFrom),
		recentEntryIds,
		isSplitTurn: false,
		tokensBefore: 0,
		fileOps: snapcompact.createFileOps(),
		settings: { ...DEFAULT_COMPACTION_SETTINGS, reserveTokens: 1_000, keepRecentTokens: 1 },
	};
}

function blocks(message: WireMessage): WireBlock[] {
	return typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
}

function wireTexts(body: WireBody): string[] {
	return body.messages.flatMap(message =>
		blocks(message).flatMap(block => (block.type === "text" && block.text?.startsWith("wire-") ? [block.text] : [])),
	);
}

/** Wire equality ignores prompt-cache breakpoints, which each request places at its own end. */
function normalized(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(normalized);
	if (value === null || typeof value !== "object") return value;
	const record = value as Record<string, unknown>;
	const result: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(record)) {
		if (key === "cache_control") continue;
		result[key] =
			key === "content" && typeof entry === "string" ? [{ type: "text", text: entry }] : normalized(entry);
	}
	return result;
}

function leadingBlock(body: WireBody): WireBlock | undefined {
	const first = body.messages[0];
	if (first?.role !== "assistant" || typeof first.content === "string") return undefined;
	return first.content[0]?.type === "compaction" ? first.content[0] : undefined;
}

/** The request's messages without the replayed summary block. */
function summarized(body: WireBody): WireMessage[] {
	if (!leadingBlock(body)) return body.messages;
	const [head, ...rest] = body.messages;
	const content = (head.content as WireBlock[]).slice(1);
	return content.length > 0 ? [{ ...head, content }, ...rest] : rest;
}

function toolControlBlocks(body: WireBody): WireBlock[] {
	return body.messages.flatMap(message =>
		message.role === "system"
			? blocks(message).filter(block => block.type === "tool_addition" || block.type === "tool_removal")
			: [],
	);
}

function efforts(messages: WireMessage[]): string[] {
	return messages.flatMap(message =>
		message.role === "system" && message.output_config?.effort ? [message.output_config.effort] : [],
	);
}

/** Native compaction endpoint: rejects requests over `maxWireTexts` as overflow, answers others with a signed block. */
function nativeTransport(maxWireTexts = Number.POSITIVE_INFINITY) {
	const requests: WireBody[] = [];
	const accepted: WireBody[] = [];
	const responses: WireBlock[] = [];
	const fetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const body: WireBody = JSON.parse(requestBodyText(init) ?? "{}");
		requests.push(body);
		if (wireTexts(body).length > maxWireTexts) {
			return new Response(
				JSON.stringify({
					type: "error",
					error: {
						type: "invalid_request_error",
						message: "prompt is too long: 1100000 tokens > 1000000 maximum",
					},
				}),
				{ status: 400, headers: { "Content-Type": "application/json" } },
			);
		}
		accepted.push(body);
		// Net tool changes of the summarized turns, carried from the replayed block.
		const replayed = leadingBlock(body)?.tool_changes;
		const toolChanges = [...(Array.isArray(replayed) ? replayed : []), ...toolControlBlocks(body)];
		const block: WireBlock = {
			type: "compaction",
			content: `fold ${accepted.length}`,
			signature: `sig-fold-${accepted.length}`,
			...(toolChanges.length > 0 ? { tool_changes: toolChanges } : {}),
		};
		responses.push(block);
		const events = [
			{
				type: "message_start",
				message: { id: `msg-${accepted.length}`, model: model.id, usage: { input_tokens: 8, output_tokens: 0 } },
			},
			{ type: "content_block_start", index: 0, content_block: block },
			{ type: "content_block_stop", index: 0 },
			{ type: "message_delta", delta: { stop_reason: "compaction" }, usage: { input_tokens: 8, output_tokens: 4 } },
			{ type: "message_stop" },
		];
		return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
			headers: { "Content-Type": "text/event-stream" },
		});
	};
	return { requests, accepted, responses, fetch };
}

/** The body a live turn sends for the whole history, captured before any response. */
async function liveRequest(
	messages: AgentMessage[],
	reasoning: Effort = Effort.High,
	target: typeof model = model,
): Promise<WireBody> {
	let body: WireBody | undefined;
	await completeSimple(
		target,
		{ systemPrompt: SYSTEM, messages: defaultConvertToLlm(messages), tools },
		{
			apiKey: "sk-ant-test",
			reasoning,
			fetch: async (_input: string | URL | Request, init?: RequestInit) => {
				body ??= JSON.parse(requestBodyText(init) ?? "{}");
				return new Response(
					JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "captured" } }),
					{
						status: 400,
						headers: { "Content-Type": "application/json" },
					},
				);
			},
		},
	);
	if (!body) throw new Error("live request was not sent");
	return body;
}

/** Live wire messages before the kept head, identified by its text. */
function livePrefix(live: WireBody, keptHeadText: string): WireMessage[] {
	const head = live.messages.findIndex(message => blocks(message).some(block => block.text === keptHeadText));
	expect(head).toBeGreaterThan(0);
	return live.messages.slice(0, head);
}

async function runCompaction(messages: AgentMessage[], keptFrom: number, maxWireTexts?: number) {
	const prep = preparation(messages, keptFrom);
	const before = structuredClone(messages);
	const transport = nativeTransport(maxWireTexts);
	const result = await compact(prep, model, "sk-ant-test", undefined, undefined, {
		oneshotRetry: false,
		thinkingLevel: Effort.High,
		fetch: transport.fetch,
		tools,
		remoteSystemPrompt: SYSTEM,
	});
	expect(messages).toEqual(before);
	return { prep, result, ...transport };
}

/** Committed after every kept turn and before the next user turn. */
const COMMITTED_AT = 50;

/** The live context after the compaction: summary, the kept turns unchanged, then a new user turn. */
function continuation(result: CompactionResult, messages: AgentMessage[], keptFrom: number): AgentMessage[] {
	const providerPayload = getAnthropicCompactionPayload(result.preserveData);
	expect(providerPayload?.signature).toBeDefined();
	const kept = messages.slice(keptFrom);
	return [
		createCompactionSummaryMessage(result.summary, result.tokensBefore, new Date(COMMITTED_AT).toISOString(), {
			providerPayload,
			historyRewriteAt: kept[0].timestamp - 1,
		}),
		...kept,
		{ role: "user", attribution: "user", content: "wire-user-next", timestamp: COMMITTED_AT + 10 },
	];
}

/** Wire messages from the one carrying `fromText` through the one carrying `toText`. */
function wireRange(messages: WireMessage[], fromText: string, toText: string): WireMessage[] {
	const from = messages.findIndex(message => blocks(message).some(block => block.text === fromText));
	const to = messages.findIndex(message => blocks(message).some(block => block.text === toText));
	expect(from).toBeGreaterThanOrEqual(0);
	expect(to).toBeGreaterThanOrEqual(from);
	return messages.slice(from, to + 1);
}

/** The effort the request's response runs at: the last control's, else the top-level one. */
function effortInForce(body: WireBody): string | undefined {
	return efforts(body.messages).at(-1) ?? body.output_config?.effort;
}

/**
 * Tools active for the request's response: the non-deferred declaration, the
 * replayed block's net changes, then every control in order. Each change must
 * flip a tool's state; re-adding an active tool means the request misread it.
 */
function activeTools(body: WireBody): string[] {
	const active = new Set((body.tools ?? []).filter(tool => tool.defer_loading !== true).map(tool => tool.name));
	const replayed = leadingBlock(body)?.tool_changes;
	for (const change of [...(Array.isArray(replayed) ? (replayed as WireBlock[]) : []), ...toolControlBlocks(body)]) {
		const name = String((change.tool as { name?: unknown } | undefined)?.name);
		expect(active.has(name)).toBe(change.type === "tool_removal");
		if (change.type === "tool_addition") active.add(name);
		else active.delete(name);
	}
	return [...active].sort();
}

describe("native compaction request-control boundaries on the wire", () => {
	test("a kept assistant head: its request's effort and tool controls end the summarized prefix", async () => {
		const messages = history();
		const live = await liveRequest(messages);
		const prefix = livePrefix(live, "wire-assistant-9");
		// The oracle carries every recorded control; the kept head's tool control is last.
		expect(efforts(prefix)).toEqual(["low", "high", "medium"]);
		expect(prefix.at(-1)).toMatchObject({ role: "system", content: [{ type: "tool_addition" }] });

		const { prep, result, accepted, requests, responses } = await runCompaction(messages, 9);
		expect(requests).toHaveLength(1);
		expect(normalized(summarized(accepted[0]))).toEqual(normalized(prefix));
		expect(normalized(accepted[0].system)).toEqual(normalized(live.system));
		expect(normalized(accepted[0].tools)).toEqual(normalized(live.tools));
		expect(accepted[0].output_config?.effort).toBe(live.output_config?.effort);
		expect(JSON.stringify(requests)).not.toContain("sig-thinking-9");
		expect(result.firstKeptEntryId).toBe(prep.firstKeptEntryId);
		expect(responses[0].tool_changes).toEqual(toolControlBlocks(accepted[0]));
		expect(result.preserveData?.anthropicCompaction).toMatchObject({
			signature: "sig-fold-1",
			toolChanges: responses[0].tool_changes,
			exactTail: true,
		});
	});

	test("a kept user head: the effort control before it is summarized, the tool control after it stays in the tail", async () => {
		const messages = history();
		const live = await liveRequest(messages);
		const prefix = livePrefix(live, "wire-user-8");
		expect(normalized(prefix.at(-1))).toEqual({ role: "system", content: [], output_config: { effort: "medium" } });

		const { prep, result, accepted, requests } = await runCompaction(messages, 8);
		expect(requests).toHaveLength(1);
		expect(normalized(summarized(accepted[0]))).toEqual(normalized(prefix));
		expect(JSON.stringify(requests)).not.toContain("wire-user-8");
		expect(JSON.stringify(requests)).not.toContain("sig-thinking-9");
		expect(result.firstKeptEntryId).toBe(prep.firstKeptEntryId);
	});

	test("overflow folds cover the live prefix exactly once at valid boundaries", async () => {
		const messages = history();
		const live = await liveRequest(messages);
		const prefix = livePrefix(live, "wire-assistant-9");

		const { prep, result, accepted, responses } = await runCompaction(messages, 9, 2);
		expect(accepted.length).toBeGreaterThan(2);
		// Full coverage: the folds replay the live prefix byte for byte, controls included.
		const folds = accepted.map(summarized);
		expect(normalized(folds.flat())).toEqual(normalized(prefix));
		// Each summarized effort control is sent once; the next fold runs at the top-level effort.
		expect(folds.flatMap(efforts)).toEqual(["low", "high", "medium"]);
		for (const body of accepted) expect(body.output_config?.effort).toBe("high");
		for (let index = 1; index < folds.length; index++) {
			const previous = folds[index - 1].filter(message => message.role !== "system").at(-1);
			const first = folds[index][0];
			// The kept head of every fold is never a mid-conversation system message and alternates roles.
			expect(first.role).not.toBe("system");
			expect(first.role).not.toBe(previous?.role);
			// The previous signed block, `tool_changes` included, replays unmodified.
			expect(normalized(leadingBlock(accepted[index]))).toEqual(normalized(responses[index - 1]));
		}
		// A boundary falls right after an effort control whose turn starts the next fold.
		expect(
			folds.some(
				(fold, index) =>
					index + 1 < folds.length && efforts(fold.slice(-1)).length > 0 && folds[index + 1][0].role === "user",
			),
		).toBe(true);
		// No fold separates a tool call from its result.
		for (const fold of folds) {
			const serialized = JSON.stringify(fold);
			expect(serialized.includes('"tool_use_id":"read-1"')).toBe(serialized.includes('"id":"read-1"'));
		}
		expect(result.firstKeptEntryId).toBe(prep.firstKeptEntryId);
		expect(responses.at(-1)?.tool_changes).toEqual(accepted.flatMap(toolControlBlocks));
		expect(result.preserveData?.anthropicCompaction).toMatchObject({
			signature: `sig-fold-${accepted.length}`,
			toolChanges: responses.at(-1)?.tool_changes,
			exactTail: true,
		});
	});
});

describe("the next live request after a native compaction", () => {
	test("replays the kept turns with the controls live requests sent inside them", async () => {
		const messages = history();
		const live = await liveRequest(messages);
		const liveKept = wireRange(live.messages, "wire-assistant-3", "wire-assistant-9");
		// The oracle's kept turns carry five controls: `low` and an addition before a5, `high`, a removal, `medium`, an addition.
		expect(liveKept.filter(message => message.role === "system")).toHaveLength(5);

		const { result } = await runCompaction(messages, 3);
		const next = await liveRequest(continuation(result, messages, 3));
		expect(leadingBlock(next)).toMatchObject({ type: "compaction", signature: "sig-fold-1" });
		const nextKept = summarized(next);
		// Nothing sits between the block and the first kept turn.
		expect(blocks(nextKept[0]).some(block => block.text === "wire-assistant-3")).toBe(true);
		expect(normalized(wireRange(nextKept, "wire-assistant-3", "wire-assistant-9"))).toEqual(normalized(liveKept));
		expect(normalized(next.tools)).toEqual(normalized(live.tools));
		expect(next.output_config?.effort).toBe(live.output_config?.effort);
		// The new turn runs at the requested effort and with the live tool roster.
		expect(effortInForce(next)).toBe("high");
		expect(activeTools(next)).toEqual(["read", "write"]);
	});

	test("restates an effort the summary reset after the kept turns, never before them", async () => {
		const messages = history();
		// Live requests left `medium` in force for the kept head's turn.
		expect(effortInForce(await liveRequest(messages, Effort.Medium))).toBe("medium");

		const { result } = await runCompaction(messages, 9);
		const next = await liveRequest(continuation(result, messages, 9), Effort.Medium);
		const nextKept = summarized(next);
		expect(blocks(nextKept[0]).some(block => block.text === "wire-assistant-9")).toBe(true);
		// The summarized `medium` control no longer applies: turns after the block run at the top-level
		// effort, so the request restates `medium` after the kept turns.
		expect(next.output_config?.effort).toBe("high");
		expect(effortInForce(next)).toBe("medium");
		const restated = nextKept.findIndex(message => message.role === "system" && message.output_config?.effort);
		expect(restated).toBeGreaterThan(0);
		// The block's `tool_changes` already carry the summarized roster changes.
		expect(activeTools(next)).toEqual(["read", "write"]);
	});
});

describe("retained controls require native block replay", () => {
	for (const mode of ["foreign-provider", "disabled", "unsupported-endpoint", "unsigned"] as const) {
		test(`text replay keeps every active tool available: ${mode}`, async () => {
			const messages = history();
			const { result } = await runCompaction(messages, 9);
			const nextMessages = continuation(result, messages, 9);
			const target =
				mode === "foreign-provider"
					? { ...model, provider: "cloudflare-ai-gateway" }
					: mode === "disabled"
						? { ...model, remoteCompaction: { enabled: false } }
						: mode === "unsupported-endpoint"
							? { ...model, baseUrl: "https://unsupported.example/v1" }
							: model;
			if (mode === "unsigned") {
				const summary = nextMessages[0];
				if (summary.role !== "compactionSummary" || summary.providerPayload?.type !== "anthropicCompaction") {
					throw new Error("Expected the persisted compaction payload");
				}
				delete summary.providerPayload.signature;
			}
			const next = await liveRequest(nextMessages, Effort.High, target);
			expect(leadingBlock(next)).toBeUndefined();
			// Text cannot carry the signed block's roster. The planner must
			// re-enable `write`, rather than trust retainedControls.active.
			expect(activeTools(next)).toEqual(["read", "write"]);
			expect(toolControlBlocks(next)).toEqual([
				{ type: "tool_addition", tool: { type: "tool_reference", name: "write" } },
			]);
		});
	}
});
