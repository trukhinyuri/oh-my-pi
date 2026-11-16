/**
 * Benchmark: per-request local overhead around a model call.
 *
 * Drives a real `createAgentSession` over a seeded history of 100k / 300k / 600k
 * tokens against `anthropic/claude-opus-5-5`, answered by a mocked Messages API
 * (no network), with `secrets.enabled` on. Each prompt runs one `read` tool call
 * and one final answer, so every prompt yields:
 *
 *   - pre-request: tool result `message_end` → the next request's `fetch`
 *     (context transform, convertToLlm, secret obfuscation, provider-context
 *     transforms, request build and serialization);
 *   - post-stream: SSE body end → assistant `message_end` (two per prompt).
 *
 * Each size runs twice: with no extension, and with one extension whose
 * `context` handler returns nothing (user extensions register such handlers;
 * any one of them switches `emitContext` onto its clone path).
 *
 * Run: `env -i PATH="$PATH" HOME="$(mktemp -d)" bun packages/coding-agent/bench/request-prep.bench.ts`
 * (a clean env keeps host secrets out of the obfuscator, so runs compare).
 * Env: `REQ_PREP_SIZES` (comma-separated token targets, default 100000,300000,600000),
 *      `REQ_PREP_TURNS` (prompts per configuration, default 10).
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { __resetProxyCache } from "@oh-my-pi/pi-ai/utils/proxy";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { createAgentSession } from "../src/sdk";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";

const SIZES = (Bun.env.REQ_PREP_SIZES ?? "100000,300000,600000").split(",").map(Number);
const TURNS = Number(Bun.env.REQ_PREP_TURNS ?? 10);
const MODEL = getBundledModel("anthropic", "claude-opus-5-5");
if (!MODEL) throw new Error("Expected bundled anthropic/claude-opus-5-5");

// Route first-party Anthropic requests through `globalThis.fetch` (the mock below).
Bun.env.PI_PROXY_ANTHROPIC = "http://proxy.example.test:8080";
__resetProxyCache();

const WORDS =
	"const let function return import export from async await if else for while switch case break type interface class extends implements new this value result error message context token stream request response session agent tool path file line index count map set get push slice join split trim filter reduce".split(
		" ",
	);
const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

/** Deterministic code-like prose of about `chars` characters (LCG seeded per call site). */
function prose(state: { seed: number }, chars: number): string {
	const out: string[] = [];
	let length = 0;
	while (length < chars) {
		state.seed = (state.seed * 1103515245 + 12345) & 0x7fffffff;
		const word = WORDS[state.seed % WORDS.length];
		out.push(state.seed % 13 === 0 ? `${word}\n` : word);
		length += word.length + 1;
	}
	return out.join(" ");
}

/**
 * Append user / assistant (thinking + text + tool call) / tool result turns until
 * the history holds ~`targetTokens` (4 chars per token). Every 97th tool result
 * carries an image. Returns the estimated token count.
 */
function seedHistory(sessionManager: SessionManager, targetTokens: number): number {
	const state = { seed: 12345 };
	const start = Date.now() - 86_400_000;
	let chars = 0;
	for (let turn = 0; chars / 4 < targetTokens; turn++) {
		const timestamp = start + turn * 1000;
		if (turn % 10 === 0) {
			const content = prose(state, 300);
			sessionManager.appendMessage({ role: "user", content, timestamp });
			chars += content.length;
		}
		const thinking = prose(state, 600);
		const text = prose(state, 400);
		const toolCallId = `toolu_seed_${turn}`;
		const assistant: AssistantMessage = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking, thinkingSignature: `sig_${turn}` },
				{ type: "text", text },
				{ type: "toolCall", id: toolCallId, name: "read", arguments: { path: `src/file_${turn}.ts` } },
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: MODEL.id,
			usage: {
				input: Math.round(chars / 4),
				output: 200,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: Math.round(chars / 4) + 200,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: timestamp + 1,
		};
		sessionManager.appendMessage(assistant);
		const body = prose(state, 3000 + (state.seed % 4000));
		const toolResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId,
			toolName: "read",
			content:
				turn % 97 === 0
					? [
							{ type: "text", text: body },
							{ type: "image", data: PNG_1X1, mimeType: "image/png" },
						]
					: [{ type: "text", text: body }],
			isError: false,
			timestamp: timestamp + 2,
		};
		sessionManager.appendMessage(toolResult);
		chars += thinking.length + text.length + body.length;
	}
	return Math.round(chars / 4);
}

/** One streamed Messages API answer; `readPath` ends it with a `read` call. `onEnd` fires when the body is drained. */
function answer(turn: number, contextTokens: number, readPath: string | undefined, onEnd: () => void): Response {
	const events: Record<string, unknown>[] = [
		{
			type: "message_start",
			message: {
				id: `msg_${turn}`,
				type: "message",
				role: "assistant",
				content: [],
				model: MODEL!.id,
				stop_reason: null,
				stop_sequence: null,
				usage: {
					input_tokens: 10,
					output_tokens: 0,
					cache_read_input_tokens: contextTokens,
					cache_creation_input_tokens: 0,
				},
			},
		},
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `answer ${turn}` } },
		{ type: "content_block_stop", index: 0 },
	];
	if (readPath) {
		events.push(
			{
				type: "content_block_start",
				index: 1,
				content_block: { type: "tool_use", id: `toolu_live_${turn}`, name: "read", input: {} },
			},
			{
				type: "content_block_delta",
				index: 1,
				delta: { type: "input_json_delta", partial_json: JSON.stringify({ path: readPath }) },
			},
			{ type: "content_block_stop", index: 1 },
		);
	}
	events.push(
		{
			type: "message_delta",
			delta: { stop_reason: readPath ? "tool_use" : "end_turn", stop_sequence: null },
			usage: { output_tokens: 5 },
		},
		{ type: "message_stop" },
	);
	const encoder = new TextEncoder();
	const chunks = events.map(event => encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`));
	let next = 0;
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			if (next < chunks.length) {
				controller.enqueue(chunks[next++]);
				return;
			}
			onEnd();
			controller.close();
		},
	});
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

interface RunResult {
	tokens: number;
	pre: number[];
	post: number[];
	bodyBytes: number[];
}

async function run(targetTokens: number, contextHandler: boolean): Promise<RunResult> {
	using tempDir = TempDir.createSync("@pi-request-prep-bench-");
	const readPath = tempDir.join("notes.txt");
	await Bun.write(readPath, "notes\n");
	const sessionManager = SessionManager.create(tempDir.path(), tempDir.join("sessions"));
	const tokens = seedHistory(sessionManager, targetTokens);

	const fetchAt: number[] = [];
	const bodyEnd: number[] = [];
	const toolResultEnd: number[] = [];
	const assistantEnd: number[] = [];
	const bodyBytes: number[] = [];
	const realFetch = globalThis.fetch;
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			if (!url.startsWith("https://api.anthropic.com/v1/messages")) throw new Error(`Unexpected request to ${url}`);
			fetchAt.push(performance.now());
			bodyBytes.push(Buffer.byteLength(requestBodyText(init) ?? ""));
			const request = fetchAt.length;
			return answer(request, tokens, request % 2 === 1 ? readPath : undefined, () =>
				bodyEnd.push(performance.now()),
			);
		},
		{ preconnect: realFetch.preconnect },
	);

	const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
	authStorage.keys.setRuntime("anthropic", "sk-ant-bench");
	const { session } = await createAgentSession({
		cwd: tempDir.path(),
		agentDir: tempDir.path(),
		sessionManager,
		authStorage,
		modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
		settings: Settings.isolated({ "secrets.enabled": true }),
		model: MODEL,
		disableExtensionDiscovery: true,
		extensions: contextHandler ? [pi => pi.on("context", async () => undefined)] : [],
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
	});
	session.subscribe((event: { type: string; message?: AgentMessage }) => {
		if (event.type !== "message_end") return;
		if (event.message?.role === "toolResult") toolResultEnd.push(performance.now());
		else if (event.message?.role === "assistant") assistantEnd.push(performance.now());
	});
	try {
		for (let turn = 0; turn < TURNS; turn++) await session.prompt(`continue ${turn}`);
	} finally {
		await session.dispose();
		authStorage.close();
		globalThis.fetch = realFetch;
	}
	// Request 2t+1 (0-based) follows the tool result of prompt t.
	const pre = toolResultEnd.map((end, turn) => fetchAt[2 * turn + 1] - end);
	const post = bodyEnd.map((end, request) => assistantEnd[request] - end);
	return { tokens, pre, post, bodyBytes };
}

function median(samples: number[]): number {
	const sorted = [...samples].sort((a, b) => a - b);
	return sorted[sorted.length >> 1];
}

console.log(`\nBenchmark: request-prep (turns=${TURNS}, sizes=${SIZES.join("/")})\n`);
console.log("  tokens   context handler   pre-request p50   post-stream p50   last body bytes");
for (const size of SIZES) {
	for (const contextHandler of [false, true]) {
		// A discarded first prompt warms module-level caches; samples skip it.
		const result = await run(size, contextHandler);
		Bun.gc(true);
		const pre = median(result.pre.slice(1));
		const post = median(result.post.slice(2));
		const label = contextHandler ? "no-op" : "none";
		console.log(
			`  ${String(result.tokens).padStart(7)}   ${label.padEnd(15)}   ${pre.toFixed(1).padStart(12)} ms   ${post.toFixed(1).padStart(12)} ms   ${String(result.bodyBytes.at(-1)).padStart(15)}`,
		);
		console.log(`METRIC pre_request_ms_${size}_${label}=${pre.toFixed(2)}`);
		console.log(`METRIC post_stream_ms_${size}_${label}=${post.toFixed(2)}`);
	}
}
process.exit(0);
