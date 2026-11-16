/**
 * Benchmark: First-429 sibling credential rotation vs in-provider 429 retry loop.
 *
 * Compares streamSimple("anthropic-messages") when the active credential returns
 * HTTP 429 `rate_limit_error` and a healthy sibling credential is available:
 * - Before (no sibling fast-path): 11 attempts on the throttled credential
 *   (1 initial + 10PROVIDER_MAX_RETRIES) accumulating 10 backoff waits
 * Run: bun packages/ai/bench/rotate-on-first-429.bench.ts
 */
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { AuthStorage, type StoredAuthCredential } from "../src/auth-storage";
import { streamSimple } from "../src/stream";
import type { Context, FetchImpl, Model } from "../src/types";
const model: Model<"anthropic-messages"> = buildModel({
	id: "claude-sonnet-4-5",
	name: "Claude Sonnet 4.5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 1024,
});

const context: Context = {
	messages: [{ role: "user", content: "ping", timestamp: Date.now() }],
};

function createAnthropicSseOk(): Response {
	const frames = [
		`event: message_start\ndata: ${JSON.stringify({
			type: "message_start",
			message: {
				id: "msg_bench",
				type: "message",
				role: "assistant",
				content: [],
				model: model.id,
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 8, output_tokens: 1 },
			},
		})}\n\n`,
		`event: content_block_start\ndata: ${JSON.stringify({
			type: "content_block_start",
			index: 0,
			content_block: { type: "text", text: "" },
		})}\n\n`,
		`event: content_block_delta\ndata: ${JSON.stringify({
			type: "content_block_delta",
			index: 0,
			delta: { type: "text_delta", text: "pong" },
		})}\n\n`,
		`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
		`event: message_delta\ndata: ${JSON.stringify({
			type: "message_delta",
			delta: { stop_reason: "end_turn", stop_sequence: null },
			usage: { output_tokens: 1 },
		})}\n\n`,
		`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
	].join("");
	return new Response(frames, {
		status: 200,
		headers: { "content-type": "text/event-stream", "request-id": "req_bench_ok" },
	});
}

function createRateLimit429(retryAfterMs = 8_000): Response {
	return new Response('{"type":"error","error":{"type":"rate_limit_error","message":"Rate limit exceeded"}}', {
		status: 429,
		headers: { "retry-after-ms": String(retryAfterMs), "request-id": "req_bench_429" },
	});
}

function createBenchStorage(rows: StoredAuthCredential[]): AuthStorage {
	const currentRows = rows.map(row => ({ ...row }));
	const cache = new Map<string, { value: string; expiresAtSec: number }>();
	return new AuthStorage(
		{
			close() {},
			listAuthCredentials: provider =>
				currentRows.filter(row => provider === undefined || row.provider === provider),
			updateAuthCredential() {},
			async deleteAuthCredential() {
				return false;
			},
			tryDisableAuthCredentialIfMatches: () => false,
			replaceAuthCredentials: async () => currentRows,
			upsertAuthCredential: async () => currentRows,
			async deleteAuthCredentials() {},
			getCache(key) {
				const entry = cache.get(key);
				return entry && entry.expiresAtSec * 1000 > Date.now() ? entry.value : null;
			},
			setCache(key, value, expiresAtSec) {
				if (!value || expiresAtSec <= 0) cache.delete(key);
				else cache.set(key, { value, expiresAtSec });
			},
			cleanExpiredCache() {},
		},
		{
			configValueResolver: async value => value,
		},
	);
}

async function runLegacyInProviderRetries(sessionIndex: number): Promise<{
	attempts: number;
	sleeps: number;
	simulatedWaitMs: number;
	wallMs: number;
}> {
	const storage = createBenchStorage([
		{
			id: 1,
			provider: "anthropic",
			credential: { type: "api_key", key: "sk-ant-api03-cred-a" },
			disabledCause: null,
		},
	]);
	await storage.credentials.reload();
	let attempts = 0;
	let sleeps = 0;
	let simulatedWaitMs = 0;
	const fetchImpl: FetchImpl = Object.assign(
		async () => {
			attempts += 1;
			return createRateLimit429(8_400);
		},
		{ preconnect: globalThis.fetch.preconnect },
	);
	const start = Bun.nanoseconds();
	await streamSimple(model, context, {
		sessionId: `bench-legacy-${sessionIndex}`,
		apiKey: storage.keys.resolver("anthropic", {
			sessionId: `bench-legacy-${sessionIndex}`,
			modelId: model.id,
			baseUrl: model.baseUrl,
		}),
		fetch: fetchImpl,
		providerRetryWait: async delayMs => {
			sleeps += 1;
			simulatedWaitMs += delayMs;
		},
	}).result();
	storage.close();
	return {
		attempts,
		sleeps,
		simulatedWaitMs,
		wallMs: (Bun.nanoseconds() - start) / 1e6,
	};
}

async function runRotateOnFirst429(sessionIndex: number): Promise<{
	attempts: number;
	sleeps: number;
	simulatedWaitMs: number;
	wallMs: number;
}> {
	const storage = createBenchStorage([
		{
			id: 1,
			provider: "anthropic",
			credential: { type: "api_key", key: "sk-ant-api03-cred-a" },
			disabledCause: null,
		},
		{
			id: 2,
			provider: "anthropic",
			credential: { type: "api_key", key: "sk-ant-api03-cred-b" },
			disabledCause: null,
		},
	]);
	await storage.credentials.reload();
	let attempts = 0;
	let sleeps = 0;
	let simulatedWaitMs = 0;
	const fetchImpl: FetchImpl = Object.assign(
		async () => {
			attempts += 1;
			if (attempts === 1) return createRateLimit429(8_400);
			return createAnthropicSseOk();
		},
		{ preconnect: globalThis.fetch.preconnect },
	);
	const start = Bun.nanoseconds();
	const result = await streamSimple(model, context, {
		sessionId: `bench-sibling-${sessionIndex}`,
		apiKey: storage.keys.resolver("anthropic", {
			sessionId: `bench-sibling-${sessionIndex}`,
			modelId: model.id,
			baseUrl: model.baseUrl,
		}),
		fetch: fetchImpl,
		providerRetryWait: async delayMs => {
			sleeps += 1;
			simulatedWaitMs += delayMs;
		},
	}).result();
	if (result.stopReason !== "stop") {
		throw new Error(`Expected sibling rotation to recover, got ${result.stopReason}: ${result.errorMessage}`);
	}
	storage.close();
	return {
		attempts,
		sleeps,
		simulatedWaitMs,
		wallMs: (Bun.nanoseconds() - start) / 1e6,
	};
}

await runLegacyInProviderRetries(0);
await runRotateOnFirst429(0);

const RUNS = 5;
const beforeRuns = [];
const afterRuns = [];
for (let i = 1; i <= RUNS; i++) {
	beforeRuns.push(await runLegacyInProviderRetries(i));
	afterRuns.push(await runRotateOnFirst429(i));
}
beforeRuns.sort((a, b) => a.wallMs - b.wallMs);
afterRuns.sort((a, b) => a.wallMs - b.wallMs);
const beforeMed = beforeRuns[2]!;
const afterMed = afterRuns[2]!;

console.log(`Anthropic 429 recovery x${RUNS} runs (retry-after-ms=8400):`);
console.log(
	`before (no sibling fast-path / single-account retry loop): ${beforeMed.attempts} attempts, ${beforeMed.sleeps} retry sleeps, simulated backoff ${beforeMed.simulatedWaitMs}ms, dispatch median ${beforeMed.wallMs.toFixed(2)}ms`,
);
console.log(
	`after (rotate on first 429 with sibling credential):      ${afterMed.attempts} attempts, ${afterMed.sleeps} retry sleeps, simulated backoff ${afterMed.simulatedWaitMs}ms, dispatch median ${afterMed.wallMs.toFixed(2)}ms`,
);
