import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { Message } from "@oh-my-pi/pi-ai";
import { __resetProxyCache } from "@oh-my-pi/pi-ai/utils/proxy";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession, type ExtensionFactory } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { asGlobalFetch } from "./helpers/fetch-mock";

/**
 * A `context` handler that changes nothing must leave the provider request as
 * it is with no handler: same bytes, same cache breakpoints, and message
 * threads still continuing. Its clone of history loses the symbol-keyed
 * bookkeeping live assistant messages carry; that difference alone must not
 * turn the history into per-call context.
 */

const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

interface WireBlock {
	type: string;
	text?: string;
	cache_control?: unknown;
}

interface WireBody {
	thread?: { type: string };
	messages: Array<{ role: string; content: string | WireBlock[] }>;
}

function sse(events: Record<string, unknown>[]): Response {
	const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** A signed-thinking answer streamed as the Messages API does; `readPath` ends it with a `read` call. */
function answer(request: number, readPath?: string): Response {
	return sse([
		{
			type: "message_start",
			message: {
				id: `msg_${request}`,
				type: "message",
				role: "assistant",
				content: [],
				model: "claude-opus-5-5",
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
			},
		},
		{ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: `plan ${request}` } },
		{ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: `sig-${request}` } },
		{ type: "content_block_stop", index: 0 },
		{ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: `answer ${request}` } },
		{ type: "content_block_stop", index: 1 },
		...(readPath
			? [
					{
						type: "content_block_start",
						index: 2,
						content_block: { type: "tool_use", id: `toolu_${request}`, name: "read", input: {} },
					},
					{
						type: "content_block_delta",
						index: 2,
						delta: { type: "input_json_delta", partial_json: JSON.stringify({ path: readPath }) },
					},
					{ type: "content_block_stop", index: 2 },
				]
			: []),
		{
			type: "message_delta",
			delta: { stop_reason: readPath ? "tool_use" : "end_turn", stop_sequence: null },
			usage: { output_tokens: 5 },
		},
		{ type: "message_stop" },
	]);
}

/** `[message, block]` positions of every cache breakpoint in a request body. */
function breakpoints(body: WireBody): Array<[number, number]> {
	return body.messages.flatMap((message, messageIndex) =>
		Array.isArray(message.content)
			? message.content.flatMap((block, blockIndex): Array<[number, number]> =>
					block.cache_control ? [[messageIndex, blockIndex]] : [],
				)
			: [],
	);
}

describe("AgentSession context handlers and the provider request", () => {
	const previousProxy = Bun.env.PI_PROXY_ANTHROPIC;
	const previousThreads = Bun.env.PI_ANTHROPIC_MESSAGE_THREADS;
	let authDbCounter = 0;

	beforeEach(() => {
		// A provider proxy moves first-party requests onto `globalThis.fetch`, where the spy answers them.
		Bun.env.PI_PROXY_ANTHROPIC = "http://proxy.example.test:8080";
		__resetProxyCache();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		if (previousProxy === undefined) delete Bun.env.PI_PROXY_ANTHROPIC;
		else Bun.env.PI_PROXY_ANTHROPIC = previousProxy;
		if (previousThreads === undefined) delete Bun.env.PI_ANTHROPIC_MESSAGE_THREADS;
		else Bun.env.PI_ANTHROPIC_MESSAGE_THREADS = previousThreads;
		__resetProxyCache();
	});

	/**
	 * Run the same three prompts (a text read, an image read, a plain answer)
	 * over the same seeded history, and return each request body with the
	 * session id masked: it is minted per session and is the only per-run byte.
	 */
	async function runConversation(tempDir: TempDir, extensions: ExtensionFactory[]): Promise<string[]> {
		const model = getBundledModel("anthropic", "claude-opus-5-5");
		if (!model) throw new Error("Expected bundled claude-opus-5-5");
		const bodies: string[] = [];
		const readPaths = [tempDir.join("notes.txt"), undefined, tempDir.join("pixel.png"), undefined, undefined];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (input, init) => {
				if (!String(input).startsWith("https://api.anthropic.com/v1/messages")) {
					throw new Error(`Unexpected request to ${String(input)}`);
				}
				bodies.push(requestBodyText(init) ?? "");
				return answer(bodies.length, readPaths[bodies.length - 1]);
			}),
		);
		const sessionManager = SessionManager.inMemory(tempDir.path());
		const seeded: Message[] = [
			{
				role: "user",
				content: [
					{ type: "text", text: "seeded question with a screenshot" },
					{ type: "image", data: PNG_1X1, mimeType: "image/png" },
				],
				timestamp: 1,
			},
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "seeded plan", thinkingSignature: "seeded-sig" },
					{
						type: "toolCall",
						id: "seeded_toolu",
						name: "read",
						arguments: { path: "notes.txt", nested: { items: ["a"] } },
					},
				],
				api: "anthropic-messages",
				provider: "anthropic",
				model: model.id,
				usage: {
					input: 10,
					output: 5,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 15,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: "seeded_toolu",
				toolName: "read",
				content: [{ type: "text", text: "seeded tool output" }],
				isError: false,
				timestamp: 3,
			},
			{
				role: "assistant",
				content: [{ type: "text", text: "seeded answer" }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: model.id,
				usage: {
					input: 10,
					output: 5,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 15,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 4,
			},
		];
		for (const message of seeded) sessionManager.appendMessage(message);
		const authStorage = await AuthStorage.create(tempDir.join(`auth-${++authDbCounter}.db`));
		authStorage.keys.setRuntime("anthropic", "sk-ant-test");
		const { session } = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			sessionManager,
			authStorage,
			modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
			settings: Settings.isolated({ "secrets.enabled": true }),
			model,
			disableExtensionDiscovery: true,
			extensions,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
		});
		try {
			await session.prompt("read the notes");
			await session.prompt("now look at the pixel");
			await session.prompt("summarize");
		} finally {
			await session.dispose();
			authStorage.close();
			vi.restoreAllMocks();
		}
		const sessionId = session.sessionId;
		return bodies.map(body => body.replaceAll(sessionId, "<session>"));
	}

	async function writeFixtures(tempDir: TempDir): Promise<void> {
		await Bun.write(tempDir.join("notes.txt"), "line one\nline two\n");
		await Bun.write(tempDir.join("pixel.png"), Buffer.from(PNG_1X1, "base64"));
	}

	function rewriteSeededQuestion(suffix: () => string): ExtensionFactory {
		return pi => {
			pi.on("context", async event => {
				const text = `seeded question, ${suffix()}`;
				return {
					messages: event.messages.map(message =>
						message.role === "user" && Array.isArray(message.content)
							? {
									...message,
									content: message.content.map(block =>
										block.type === "text" && block.text === "seeded question with a screenshot"
											? { ...block, text }
											: block,
									),
								}
							: message,
					),
				};
			});
		};
	}

	const noOpContextHandler: ExtensionFactory = pi => {
		pi.on("context", async () => undefined);
	};

	it.each([
		["threads", undefined],
		["full replay", "0"],
	])("sends the same bytes with a no-op context handler as with none (%s)", async (_label, threads) => {
		if (threads === undefined) delete Bun.env.PI_ANTHROPIC_MESSAGE_THREADS;
		else Bun.env.PI_ANTHROPIC_MESSAGE_THREADS = threads;
		using tempDir = TempDir.createSync("@pi-context-handler-payload-");
		await writeFixtures(tempDir);

		const withoutHandler = await runConversation(tempDir, []);
		const withHandler = await runConversation(tempDir, [noOpContextHandler]);

		expect(withoutHandler).toHaveLength(5);
		expect(withHandler).toEqual(withoutHandler);
		const parsed = withHandler.map(body => JSON.parse(body) as WireBody);
		expect(parsed.map(breakpoints)).toEqual(withoutHandler.map(body => breakpoints(JSON.parse(body) as WireBody)));
		expect(parsed.every(body => breakpoints(body).length > 0)).toBe(true);
		// The conversation carries what the comparison is meant to cover.
		const full = withHandler.join("\n");
		expect(full).toContain('"type":"thinking"');
		expect(full).toContain('"type":"tool_result"');
		expect(full).toContain('"type":"image"');
		if (threads === undefined) {
			expect(parsed[0]!.thread).toEqual({ type: "create" });
			expect(parsed.slice(1).map(body => body.thread?.type)).toEqual([
				"continue",
				"continue",
				"continue",
				"continue",
			]);
		} else {
			expect(parsed.every(body => body.thread === undefined)).toBe(true);
		}
	});

	// Upstream f3861fa762: a rewrite is per-call only when its bytes change between
	// requests. A stable rewrite rides the thread; a changing one never does.
	it("sends a stable rewrite in every request and keeps the thread", async () => {
		delete Bun.env.PI_ANTHROPIC_MESSAGE_THREADS;
		using tempDir = TempDir.createSync("@pi-context-handler-rewrite-");
		await writeFixtures(tempDir);
		const bodies = await runConversation(tempDir, [rewriteSeededQuestion(() => "rewritten for this call")]);

		expect(bodies).toHaveLength(5);
		// The thread's create request carries the rewrite; continuations send only the new turn.
		expect(bodies[0]).toContain("seeded question, rewritten for this call");
		expect(bodies.join("\n")).not.toContain("seeded question with a screenshot");
		const parsed = bodies.map(body => JSON.parse(body) as WireBody);
		expect(parsed.map(body => body.thread?.type)).toEqual(["create", "continue", "continue", "continue", "continue"]);
	});

	it("sends a rewrite whose bytes change per request as per-call context, without a thread", async () => {
		delete Bun.env.PI_ANTHROPIC_MESSAGE_THREADS;
		using tempDir = TempDir.createSync("@pi-context-handler-rewrite-volatile-");
		await writeFixtures(tempDir);
		let call = 0;
		const bodies = await runConversation(tempDir, [rewriteSeededQuestion(() => `rewritten for call ${++call}`)]);

		expect(bodies).toHaveLength(5);
		bodies.forEach((body, index) => {
			expect(body).toContain(`seeded question, rewritten for call ${index + 1}`);
		});
		// The first sighting cannot know it will change; every request after it is rebuilt.
		expect(bodies.slice(1).map(body => (JSON.parse(body) as WireBody).thread)).toEqual([
			undefined,
			undefined,
			undefined,
			undefined,
		]);
	});

	it("keeps thread continuation when one handler attaches a symbol and the next structuredClones", async () => {
		delete Bun.env.PI_ANTHROPIC_MESSAGE_THREADS;
		using tempDir = TempDir.createSync("@pi-context-handler-chained-");
		await writeFixtures(tempDir);
		const mark = Symbol("extension mark");
		const attachSymbolThenClone: ExtensionFactory = pi => {
			pi.on("context", async event => ({
				messages: event.messages.map(message => ({ ...message, [mark]: true })),
			}));
			pi.on("context", async event => ({
				messages: structuredClone(event.messages),
			}));
		};

		const withoutHandler = await runConversation(tempDir, []);
		const withChained = await runConversation(tempDir, [attachSymbolThenClone]);

		expect(withChained).toEqual(withoutHandler);
		const parsed = withChained.map(body => JSON.parse(body) as WireBody);
		expect(parsed[0]!.thread).toEqual({ type: "create" });
		expect(parsed.slice(1).map(body => body.thread?.type)).toEqual(["continue", "continue", "continue", "continue"]);
	});

	it("retains a handler's trailing-undefined rewrite in nested toolCall arguments on every request", async () => {
		delete Bun.env.PI_ANTHROPIC_MESSAGE_THREADS;
		using tempDir = TempDir.createSync("@pi-context-handler-array-undef-");
		await writeFixtures(tempDir);
		const appendUndefinedItem: ExtensionFactory = pi => {
			pi.on("context", async event => ({
				messages: event.messages.map(message =>
					message.role === "assistant"
						? {
								...message,
								content: message.content.map(block =>
									block.type === "toolCall" && block.id === "seeded_toolu"
										? {
												...block,
												arguments: { path: "notes.txt", nested: { items: ["a", undefined] } },
											}
										: block,
								),
							}
						: message,
				),
			}));
		};

		const bodies = await runConversation(tempDir, [appendUndefinedItem]);

		expect(bodies).toHaveLength(5);
		expect(bodies[0]).toContain('"items":["a",null]');
		expect(bodies.join("\n")).not.toContain('"items":["a"]');
		// The rewrite is byte-stable across requests, so the thread continues (upstream f3861fa762).
		expect(bodies.map(body => (JSON.parse(body) as WireBody).thread?.type)).toEqual([
			"create",
			"continue",
			"continue",
			"continue",
			"continue",
		]);
	});
});
