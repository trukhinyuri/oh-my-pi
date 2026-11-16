import { afterEach, describe, expect, test, vi } from "bun:test";
import { type AgentMessage, Tokenizer } from "@oh-my-pi/pi-agent-core";
import {
	compact,
	defaultConvertToLlm,
	DEFAULT_COMPACTION_SETTINGS,
	NativeCompactionError,
	prepareCompaction,
	promptBudgetTokens,
	requestAnthropicNativeCompaction,
	type CompactionPreparation,
	type SessionEntry,
} from "@oh-my-pi/pi-agent-core/compaction";
import {
	completeSimple,
	type AssistantMessage,
	type Context,
	type Model,
	type SimpleStreamOptions,
	type Tool,
	type Usage,
} from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import * as snapcompact from "@oh-my-pi/snapcompact";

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
const usage: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistant(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "answer" }],
		timestamp: 2,
		provider: model.provider,
		model: model.id,
		api: model.api,
		usage,
		stopReason: "stop",
		...overrides,
	};
}

function summary(signature = "signed-result"): AssistantMessage {
	return assistant({
		content: [],
		stopDetails: { type: "compaction" },
		providerPayload: {
			type: "anthropicCompaction",
			provider: model.provider,
			content: "retained findings",
			signature,
		},
	});
}

function preparation(text = "history", pairs = 8): CompactionPreparation {
	const messages: AgentMessage[] = Array.from({ length: pairs }, (_, index) => [
		{ role: "user" as const, attribution: "user" as const, content: `${index}: ${text}`, timestamp: index * 2 + 1 },
		assistant({ timestamp: index * 2 + 2, content: [{ type: "text", text: `answer ${index}` }] }),
	]).flat();
	return {
		firstKeptEntryId: `m${messages.length - 1}`,
		messagesToSummarize: messages.slice(0, -1),
		turnPrefixMessages: [],
		recentMessages: messages.slice(-1),
		recentEntryIds: [`m${messages.length - 1}`],
		isSplitTurn: false,
		tokensBefore: 0,
		fileOps: snapcompact.createFileOps(),
		settings: { ...DEFAULT_COMPACTION_SETTINGS, reserveTokens: 1_000, keepRecentTokens: 1 },
	};
}

function allMessages(prep: CompactionPreparation): AgentMessage[] {
	return [...prep.messagesToSummarize, ...prep.turnPrefixMessages, ...prep.recentMessages];
}

function unfoldedMessages(context: Context): AgentMessage[] {
	return context.messages.filter(
		message => !("providerPayload" in message && message.providerPayload?.type === "anthropicCompaction"),
	) as AgentMessage[];
}

/** A PNG header declaring `width`x`height`, padded to `bytes`: a screenshot's payload without its pixels. */
function pngBase64(width: number, height: number, bytes: number): string {
	const png = Buffer.alloc(bytes);
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);
	png.writeUInt32BE(13, 8);
	png.write("IHDR", 12, "latin1");
	png.writeUInt32BE(width, 16);
	png.writeUInt32BE(height, 20);
	png[24] = 8;
	png[25] = 6;
	return png.toString("base64");
}

const wireModel = buildModel({
	id: "claude-fable-5-1",
	name: "Claude Fable 5.1",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
	input: ["text"],
	cost: model.cost,
	contextWindow: model.contextWindow,
	maxTokens: model.maxTokens,
});

interface NativeWireRequest {
	messages: Array<{
		role: string;
		content: string | Array<{ type: string; text?: string; [key: string]: unknown }>;
		output_config?: { effort?: string };
	}>;
	tools?: Array<{ name: string; defer_loading?: boolean }>;
	output_config?: { effort?: string };
	system?: unknown;
}

function wireTexts(body: NativeWireRequest): string[] {
	return body.messages
		.flatMap(message =>
			typeof message.content === "string"
				? [message.content]
				: message.content.flatMap(block => (block.type === "text" && block.text ? [block.text] : [])),
		)
		.filter(text => text.startsWith("wire-"));
}

function wireControls(body: NativeWireRequest): NativeWireRequest["messages"] {
	return body.messages.filter(
		message =>
			message.role === "system" &&
			(message.output_config?.effort !== undefined ||
				(Array.isArray(message.content) &&
					message.content.some(block => block.type === "tool_addition" || block.type === "tool_removal"))),
	);
}

function wirePreparation(changed = false, pairs = 3): CompactionPreparation {
	const prep = preparation("", pairs);
	const messages = allMessages(prep);
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index];
		if (message.role === "user") message.content = `wire-user-${index}`;
		if (message.role !== "assistant") continue;
		message.model = wireModel.id;
		message.content = [
			{ type: "thinking", thinking: `signed reasoning ${index}`, thinkingSignature: `sig-thinking-${index}` },
			{ type: "text", text: `wire-assistant-${index}` },
		];
		message.requestControls = {
			messageIndex: index,
			tools:
				changed && index >= 3
					? { declared: ["read", "write"], deferred: ["write"], active: ["read", "write"] }
					: { declared: ["read"], deferred: [], active: ["read"] },
			effort: { topLevel: "high", tail: changed && index >= 3 ? "medium" : "high" },
		};
	}
	return prep;
}

const wireTools: NonNullable<Context["tools"]> = ["read", "write", "newly_added"].map(name => ({
	name,
	description: name,
	parameters: { type: "object", properties: {} },
}));

/** Run the real provider serializer/parser; only the HTTP transport is replaced. */
function boundedWireTransport() {
	const requests: NativeWireRequest[] = [];
	const accepted: NativeWireRequest[] = [];
	const fetchMock = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const body: NativeWireRequest = JSON.parse(requestBodyText(init) ?? "{}");
		requests.push(body);
		if (wireTexts(body).length > 2) {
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
		const events = [
			{
				type: "message_start",
				message: {
					id: `msg-${accepted.length}`,
					model: wireModel.id,
					usage: { input_tokens: 8, output_tokens: 0 },
				},
			},
			{
				type: "content_block_start",
				index: 0,
				content_block: {
					type: "compaction",
					content: `fold ${accepted.length}`,
					signature: `sig-fold-${accepted.length}`,
				},
			},
			{ type: "content_block_stop", index: 0 },
			{ type: "message_delta", delta: { stop_reason: "compaction" }, usage: { input_tokens: 8, output_tokens: 4 } },
			{ type: "message_stop" },
		];
		return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
			headers: { "Content-Type": "text/event-stream" },
		});
	};
	return { requests, accepted, fetch: fetchMock };
}

describe("native compaction folded wire controls", () => {
	test("keeps the original effort and deferred tools when the last fold has no assistant record", async () => {
		const prep = wirePreparation();
		const before = structuredClone(allMessages(prep));
		const wire = boundedWireTransport();
		let preparations = 0;
		const result = await compact(prep, wireModel, "sk-ant-test", undefined, undefined, {
			oneshotRetry: false,
			thinkingLevel: Effort.Low,
			fetch: wire.fetch,
			buildProviderContext: async (messages, retained) => {
				preparations++;
				return {
					systemPrompt: ["unchanged live system"],
					messages: defaultConvertToLlm(messages),
					retainedMessages: defaultConvertToLlm(retained),
					tools: wireTools,
				};
			},
		});
		expect(preparations).toBe(1);
		expect(wire.accepted.length).toBeGreaterThan(1);
		expect(wireTexts(wire.accepted.at(-1)!)).toEqual(["wire-user-4"]);
		expect(wire.accepted.at(-1)!.messages.filter(message => message.role === "assistant")).toEqual([
			{ role: "assistant", content: [expect.objectContaining({ type: "compaction", signature: "sig-fold-2" })] },
		]);
		for (const body of wire.requests) {
			expect(body.output_config?.effort).toBe("high");
			expect(body.tools).toEqual(wire.requests[0].tools);
			expect(body.system).toEqual(wire.requests[0].system);
			expect(body.tools?.find(tool => tool.name === "newly_added")?.defer_loading).toBe(true);
			expect(body.tools?.find(tool => tool.name === "write")?.defer_loading).toBe(true);
		}
		expect(wire.accepted.flatMap(wireTexts)).toEqual([
			"wire-user-0",
			"wire-assistant-1",
			"wire-user-2",
			"wire-assistant-3",
			"wire-user-4",
		]);
		expect(result.firstKeptEntryId).toBe(prep.firstKeptEntryId);
		expect(allMessages(prep)).toEqual(before);
		expect(JSON.stringify(wire.requests)).not.toContain("sig-thinking-5");
	});

	test("materializes historic tool and effort changes once before assistant indices shift", async () => {
		const prep = wirePreparation(true, 5);
		const before = structuredClone(allMessages(prep));
		const wire = boundedWireTransport();
		await compact(prep, wireModel, "sk-ant-test", undefined, undefined, {
			oneshotRetry: false,
			thinkingLevel: Effort.Low,
			fetch: wire.fetch,
			tools: wireTools,
			remoteSystemPrompt: ["unchanged live system"],
		});
		const originalControls = wireControls(wire.requests[0]);
		expect(JSON.stringify(originalControls)).toContain("tool_addition");
		expect(JSON.stringify(originalControls)).toContain('"effort":"medium"');
		expect(wire.accepted.flatMap(wireControls)).toEqual(originalControls);
		for (const body of wire.requests) {
			expect(body.tools).toEqual(wire.requests[0].tools);
			expect(body.output_config?.effort).toBe("high");
		}
		expect(wire.accepted.flatMap(wireTexts)).toEqual([
			"wire-user-0",
			"wire-assistant-1",
			"wire-user-2",
			"wire-assistant-3",
			"wire-user-4",
			"wire-assistant-5",
			"wire-user-6",
			"wire-assistant-7",
			"wire-user-8",
		]);
		expect(allMessages(prep)).toEqual(before);
	});

	for (const pairs of [1, 3]) {
		test(`does not dispatch or commit after cancellation following ${pairs === 1 ? "the final" : "an intermediate"} real completion`, async () => {
			const prep = wirePreparation(false, pairs);
			const before = structuredClone(allMessages(prep));
			const controller = new AbortController();
			const reason = new Error("cancel after completed native chunk");
			const wire = boundedWireTransport();
			let dispatchedAfterAbort = 0;
			const failure = await compact(prep, wireModel, "sk-ant-test", undefined, controller.signal, {
				oneshotRetry: false,
				thinkingLevel: Effort.High,
				tools: wireTools,
				fetch: wire.fetch,
				completeImpl: async (requestModel, context, options) => {
					if (controller.signal.aborted) dispatchedAfterAbort++;
					const response = await completeSimple(requestModel, context, options);
					if (response.stopDetails?.type === "compaction") controller.abort(reason);
					return response;
				},
			}).catch((error: unknown) => error);
			expect(failure).toBe(reason);
			expect(wire.accepted).toHaveLength(1);
			expect(dispatchedAfterAbort).toBe(0);
			expect(allMessages(prep)).toEqual(before);
		});
	}

	for (const beforePreparation of [true, false]) {
		test(`honors cancellation ${beforePreparation ? "before" : "during"} asynchronous context preparation`, async () => {
			const controller = new AbortController();
			const reason = new Error("cancel context preparation");
			let prepared = 0;
			let dispatched = 0;
			if (beforePreparation) controller.abort(reason);
			const failure = await compact(preparation(), model, "sk-ant-test", undefined, controller.signal, {
				oneshotRetry: false,
				buildProviderContext: async (messages, retained) => {
					prepared++;
					controller.abort(reason);
					return { messages: defaultConvertToLlm(messages), retainedMessages: defaultConvertToLlm(retained) };
				},
				completeImpl: async () => {
					dispatched++;
					return summary();
				},
			}).catch((error: unknown) => error);
			expect(failure).toBe(reason);
			expect(prepared).toBe(beforePreparation ? 0 : 1);
			expect(dispatched).toBe(0);
		});
	}
});

describe("bounded Anthropic native compaction", () => {
	test("folds all original history after provider overflow without repeating rejected bodies or changing controls", async () => {
		const prep = preparation();
		const original = allMessages(prep);
		const before = structuredClone(original);
		const requests: Context[] = [];
		const accepted: Context[] = [];
		const controls: SimpleStreamOptions[] = [];
		const result = await compact(prep, model, "sk-ant-test", "Keep the decision and alternatives", undefined, {
			oneshotRetry: false,
			thinkingLevel: Effort.High,
			remoteSystemPrompt: ["unchanged system"],
			completeImpl: async (_model, context, options) => {
				expect(_model as unknown).toBe(model);
				requests.push(context);
				controls.push(options);
				if (context.messages.length > 4)
					return assistant({
						stopReason: "error",
						errorStatus: 400,
						errorMessage: "prompt is too long: 1455533 tokens > 1000000 maximum",
					});
				if (accepted.length > 0) {
					expect(context.messages[0]).toMatchObject({
						providerPayload: { type: "anthropicCompaction", signature: `signed-${accepted.length}` },
					});
				}
				accepted.push(context);
				return summary(`signed-${accepted.length}`);
			},
		});
		expect(requests.length).toBeGreaterThan(1);
		expect(new Set(requests.map(request => JSON.stringify(request.messages))).size).toBe(requests.length);
		expect(accepted.length).toBeGreaterThan(1);
		expect(result.firstKeptEntryId).toBe(prep.firstKeptEntryId);
		const covered = accepted.flatMap(unfoldedMessages);
		expect(covered).toEqual(prep.messagesToSummarize);
		expect([...covered, ...prep.recentMessages]).toEqual(before);
		expect(allMessages(prep)).toEqual(before);
		expect(result.preserveData?.anthropicCompaction).toMatchObject({
			signature: `signed-${accepted.length}`,
			exactTail: true,
		});
		for (const request of requests) expect(request.systemPrompt).toEqual(["unchanged system"]);
		for (const options of controls) {
			expect(options.reasoning).toBe(Effort.High);
			expect(options.anthropicCompaction?.instructions).toContain("Keep the decision and alternatives");
		}
	});

	test("preflights an obviously oversized transformed prefix before issuing a native request", async () => {
		const smallModel: Model<"anthropic-messages"> = { ...model, contextWindow: 20_000 };
		const prep = preparation("work ".repeat(10_000));
		const requests: Context[] = [];
		const result = await compact(prep, smallModel, "sk-ant-test", undefined, undefined, {
			oneshotRetry: false,
			completeImpl: async (_model, context) => {
				requests.push(context);
				return summary();
			},
		});
		expect(requests.length).toBeGreaterThan(1);
		for (const request of requests)
			expect(unfoldedMessages(request).length).toBeLessThan(prep.messagesToSummarize.length);
		expect(result.firstKeptEntryId).toBe(prep.firstKeptEntryId);
		expect(requests.flatMap(unfoldedMessages)).toEqual(prep.messagesToSummarize);
	});

	test("does not separate a tool call from its result at an overflow recovery boundary", async () => {
		const prep = preparation();
		const source = allMessages(prep);
		const call = assistant({
			timestamp: 2,
			stopReason: "toolUse",
			content: [{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "notes" } }],
		});
		const toolResult: AgentMessage = {
			role: "toolResult",
			attribution: "agent",
			toolCallId: "read-1",
			toolName: "read",
			content: [{ type: "text", text: "notes" }],
			isError: false,
			timestamp: 3,
		};
		source.splice(1, 2, call, toolResult);
		prep.messagesToSummarize = source.slice(0, -1);
		const requests: Context[] = [];
		const accepted: Context[] = [];
		const result = await compact(prep, model, "sk-ant-test", undefined, undefined, {
			oneshotRetry: false,
			completeImpl: async (_model, context) => {
				requests.push(context);
				if (context.messages.length > 4) throw new AIError.ProviderHttpError("prompt is too long", 400);
				accepted.push(context);
				return summary();
			},
		});
		for (const request of requests) {
			const carriesCall = request.messages.some(
				message =>
					message.role === "assistant" &&
					message.content.some(block => block.type === "toolCall" && block.id === "read-1"),
			);
			const carriesResult = request.messages.some(
				message => message.role === "toolResult" && message.toolCallId === "read-1",
			);
			expect(carriesCall).toBe(carriesResult);
		}
		expect(result.firstKeptEntryId).toBe(prep.firstKeptEntryId);
		expect([...accepted.flatMap(unfoldedMessages), ...prep.recentMessages]).toEqual(source);
	});

	test("fails without network or content loss when a single message cannot fit", async () => {
		const prep = preparation("work ".repeat(100_000), 1);
		const original = structuredClone(allMessages(prep));
		let calls = 0;
		const failure = compact(prep, { ...model, contextWindow: 20_000 }, "sk-ant-test", undefined, undefined, {
			oneshotRetry: false,
			completeImpl: async () => {
				calls++;
				return summary();
			},
		});
		await expect(failure).rejects.toBeInstanceOf(NativeCompactionError);
		await expect(failure).rejects.toThrow("prompt is too long");
		expect(calls).toBe(0);
		expect(allMessages(prep)).toEqual(original);
	});

	test("does not shrink or retry an unrelated invalid payload", async () => {
		let calls = 0;
		const failure = compact(preparation(), model, "sk-ant-test", undefined, undefined, {
			oneshotRetry: false,
			completeImpl: async () => {
				calls++;
				throw new AIError.ProviderHttpError("unsupported parameter", 400);
			},
		});
		await expect(failure).rejects.toThrow("unsupported parameter");
		expect(calls).toBe(1);
	});

	test("a caller abort after overflow stops before another request", async () => {
		const controller = new AbortController();
		let calls = 0;
		await expect(
			compact(preparation(), model, "sk-ant-test", undefined, controller.signal, {
				oneshotRetry: false,
				completeImpl: async () => {
					calls++;
					controller.abort();
					throw new AIError.ProviderHttpError("prompt is too long", 400);
				},
			}),
		).rejects.toThrow();
		expect(calls).toBe(1);
	});

	test("a journal preparation finishes the whole fold before returning its unchanged keep boundary", async () => {
		const source = allMessages(preparation());
		const entries: SessionEntry[] = source.map((message, index) => ({
			type: "message",
			id: `m${index}`,
			parentId: index ? `m${index - 1}` : null,
			timestamp: new Date(message.timestamp).toISOString(),
			message,
		}));
		const prep = prepareCompaction(entries, { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 }, model)!;
		expect(prep).toBeDefined();
		const accepted: Context[] = [];
		const result = await compact(prep, model, "sk-ant-test", undefined, undefined, {
			oneshotRetry: false,
			completeImpl: async (_model, context) => {
				if (context.messages.length > 4) throw new AIError.ProviderHttpError("prompt is too long", 400);
				accepted.push(context);
				return summary();
			},
		});
		expect(result.firstKeptEntryId).toBe(prep.firstKeptEntryId);
		expect(accepted.flatMap(unfoldedMessages)).toEqual([...prep.messagesToSummarize, ...prep.turnPrefixMessages]);
		expect(entries.map(entry => entry.id)).toEqual(source.map((_, index) => `m${index}`));
	});

	test("normal compaction instructions do not grow with transcript size (historical validation)", async () => {
		const instructions: string[] = [];
		for (const text of ["short", "history ".repeat(10_000)]) {
			await compact(preparation(text, 1), model, "sk-ant-test", undefined, undefined, {
				oneshotRetry: false,
				completeImpl: async (_model, _context, options) => {
					instructions.push(options.anthropicCompaction?.instructions ?? "");
					return summary();
				},
			});
		}
		expect(instructions[0]).toBe(instructions[1]);
		expect(instructions[0].length).toBeGreaterThan(0);
		expect(instructions[0].length).toBeLessThanOrEqual(16_384);
	});

	test("shrinks after an HTTP-success context-window stop during summarization", async () => {
		const prep = preparation();
		const accepted: Context[] = [];
		let rejected = 0;
		const result = await compact(prep, model, "sk-ant-test", undefined, undefined, {
			oneshotRetry: false,
			completeImpl: async (_model, context) => {
				if (context.messages.length > 4) {
					rejected++;
					return assistant({ content: [], stopReason: "length", stopDetails: { type: "context_window" } });
				}
				accepted.push(context);
				return summary();
			},
		});
		expect(rejected).toBeGreaterThan(0);
		expect(result.firstKeptEntryId).toBe(prep.firstKeptEntryId);
		expect(accepted.flatMap(unfoldedMessages)).toEqual(prep.messagesToSummarize);
	});

	test("counts host-transformed fixed overhead, not only the small stored transcript", async () => {
		const prep = preparation();
		let calls = 0;
		const failure = compact(prep, { ...model, contextWindow: 20_000 }, "sk-ant-test", undefined, undefined, {
			oneshotRetry: false,
			buildProviderContext: async (summarized, retained) => ({
				systemPrompt: ["required live instructions ".repeat(50_000)],
				messages: summarized as Context["messages"],
				retainedMessages: defaultConvertToLlm(retained),
			}),
			completeImpl: async () => {
				calls++;
				return summary();
			},
		});
		await expect(failure).rejects.toBeInstanceOf(NativeCompactionError);
		await expect(failure).rejects.toThrow("prompt is too long");
		expect(calls).toBe(0);
	});
});

describe("native compaction local input estimate", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	test("counts tool declarations and images as the request bills them, not their in-memory bytes", async () => {
		const window = 200_000;
		const prep = preparation();
		// A megabyte of screenshot is a megabyte of base64, but a 1024x768 image on the bill.
		const screenshot = pngBase64(1024, 768, 900_000);
		prep.messagesToSummarize[0] = {
			role: "user",
			attribution: "user",
			content: [
				{ type: "text", text: "what is on this screen?" },
				{ type: "image", data: screenshot, mimeType: "image/png" },
			],
			timestamp: 1,
		};
		// The agent loop spreads the live tool object into the request, so its
		// execution state rides along; the wire declares name, description and schema.
		const executionState = {
			session: { transcript: "state ".repeat(200_000) },
			runner: { extensions: ["loaded ".repeat(20_000)] },
		};
		const liveTool: Tool = {
			name: "read",
			description: "Reads a file",
			parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
			...executionState,
		};
		expect(JSON.stringify(liveTool).length).toBeGreaterThan(window * 4);
		expect(screenshot.length).toBeGreaterThan(window * 4);
		const requests: Context[] = [];
		const result = await compact(prep, { ...model, contextWindow: window }, "sk-ant-test", undefined, undefined, {
			oneshotRetry: false,
			buildProviderContext: async (summarized, retained) => ({
				systemPrompt: ["live system prompt"],
				messages: defaultConvertToLlm(summarized),
				retainedMessages: defaultConvertToLlm(retained),
				tools: [liveTool],
			}),
			completeImpl: async (_model, context) => {
				requests.push(context);
				return summary();
			},
		});
		// One request carrying the whole prefix: nothing was over budget.
		expect(requests).toHaveLength(1);
		expect(requests[0]?.messages).toHaveLength(prep.messagesToSummarize.length);
		expect(result.firstKeptEntryId).toBe(prep.firstKeptEntryId);
	});

	test("folds a prefix whose estimate exceeds the input budget instead of failing", async () => {
		// Eight 3k-token turns against a 20k window: the whole prefix cannot go
		// in one request, any half of it can.
		const prep = preparation("work ".repeat(2_400), 8);
		const small = { ...model, contextWindow: 20_000 };
		const budget = promptBudgetTokens(small.contextWindow, prep.settings);
		const tokenizer = new Tokenizer(small);
		expect(tokenizer.countMessages(prep.messagesToSummarize)).toBeGreaterThan(budget);
		const accepted: Context[] = [];
		const result = await compact(prep, small, "sk-ant-test", undefined, undefined, {
			oneshotRetry: false,
			completeImpl: async (_model, context) => {
				accepted.push(context);
				return summary();
			},
		});
		expect(accepted.length).toBeGreaterThan(1);
		for (const context of accepted) {
			expect(tokenizer.countMessages(context.messages as AgentMessage[])).toBeLessThanOrEqual(budget);
		}
		// Every summarized message went out exactly once, in order, and the keep boundary did not move.
		expect(accepted.flatMap(unfoldedMessages)).toEqual(prep.messagesToSummarize);
		expect(result.firstKeptEntryId).toBe(prep.firstKeptEntryId);
	});

	test("keeps the event loop turning while it estimates a long transcript", async () => {
		const prep = preparation("history", 40);
		// Each message costs 5 ms to tokenize: one pass over the 79-message
		// prefix pins the thread for ~400 ms.
		const countMessage = Tokenizer.prototype.countMessage;
		vi.spyOn(Tokenizer.prototype, "countMessage").mockImplementation(function (this: Tokenizer, message, options) {
			const until = performance.now() + 5;
			while (performance.now() < until);
			return countMessage.call(this, message, options);
		});
		let lastTick = performance.now();
		let longestStall = 0;
		const tick = () => {
			const now = performance.now();
			longestStall = Math.max(longestStall, now - lastTick);
			lastTick = now;
		};
		const timer = setInterval(tick, 1);
		let requests = 0;
		try {
			await compact(prep, model, "sk-ant-test", undefined, undefined, {
				oneshotRetry: false,
				completeImpl: async () => {
					requests++;
					return summary();
				},
			});
			// A stall that lasted until the request left no tick to record it.
			tick();
		} finally {
			clearInterval(timer);
		}
		expect(requests).toBe(1);
		// A redraw waits for one slice plus one message, not for the transcript.
		expect(longestStall).toBeLessThan(100);
	});
});

describe("native compaction error evidence", () => {
	for (const flag of [
		AIError.Flag.ContextOverflow,
		AIError.Flag.UsageLimit,
		AIError.Flag.ContentBlocked,
		AIError.Flag.Timeout,
	]) {
		test(`preserves classified flag ${flag} when the display message is opaque`, async () => {
			const failure = await requestAnthropicNativeCompaction(
				model,
				"sk-ant-test",
				{
					context: { messages: [{ role: "user", content: "history", timestamp: 1 }] },
					instructions: "Summarize",
					maxTokens: 1_024,
				},
				undefined,
				{
					telemetry: undefined,
					completeImpl: async () =>
						assistant({
							stopReason: "error",
							errorStatus: 400,
							errorMessage: "request failed",
							errorId: AIError.create(flag),
						}),
				},
			).catch((error: unknown) => error);
			expect(failure).toBeInstanceOf(AIError.ProviderHttpError);
			expect(AIError.status(failure)).toBe(400);
			expect(AIError.is(AIError.classify(failure), flag)).toBe(true);
		});
	}
});
