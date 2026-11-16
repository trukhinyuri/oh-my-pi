/**
 * Benchmark: parallel subagents over a multi-account pool, against a local
 * loopback provider that enforces rate limits (no network, no paid requests).
 *
 * Each "subagent" is its own session making sequential requests. The session
 * picks its credential through AuthStorage (`keys.get(provider, sessionId)`),
 * exactly as a subagent turn does, and calls the loopback server with it.
 *
 * Limits simulated by the server:
 * - per-account: each key serves at most `perAccount` requests at once; more
 *   get HTTP 429 (Anthropic/Codex/Gemini/Kimi subscriptions, Copilot, ...);
 * - per-org: all keys share `orgConcurrency` slots (Mistral: limits are per
 *   organisation and model, so extra keys add no capacity).
 * A 429 is retried on the same key after a fixed back-off, the same for every mode.
 *
 * Modes: `hash` (load balancing off: session-id hash), `least-loaded`
 * (auth.loadBalance) and `least-loaded + AIMD` (each request passes the
 * adaptive per-account / per-provider gate `stream()` applies; a 429 feeds it
 * back). Optional `fan-out N` caps concurrent subagents.
 *
 * Run: bun packages/ai/bench/parallel-accounts.bench.ts [subagents=16] [accounts=8] [only-aimd=0]
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage } from "../src/auth-storage";
import { SqliteAuthCredentialStore } from "../src/auth/sqlite-credential-store";
import { AdaptiveConcurrency } from "../src/utils/adaptive-concurrency";

const SUBAGENTS = Number(process.argv[2] ?? 16);
const ACCOUNTS = Number(process.argv[3] ?? 8);
const REQUESTS_PER_SUBAGENT = 12;
const SERVICE_MS = 40;
const BACKOFF_MS = 120;
const PROVIDER = "bench-parallel";

/** `gateProvider`: the provider id the adaptive gate sees (an organisation-limited one for per-org limits). */
type Scenario = { name: string; perAccount?: number; orgConcurrency?: number; gateProvider?: string };

const scenarios: Scenario[] = [
	{ name: "per-account limit 2", perAccount: 2 },
	{ name: "per-account limit 1", perAccount: 1 },
	{ name: "per-org limit 30 (Mistral-like)", orgConcurrency: 30, gateProvider: "mistral" },
	{ name: "per-org limit 6", orgConcurrency: 6, gateProvider: "mistral" },
	// The same organisation limit behind a provider the gate does not know as organisation-limited.
	{ name: "per-org limit 6, undeclared", orgConcurrency: 6 },
];

function startServer(scenario: Scenario) {
	const inFlight = new Map<string, number>();
	let orgInFlight = 0;
	let throttled = 0;
	const server = Bun.serve({
		port: 0,
		async fetch(request) {
			const key = request.headers.get("authorization") ?? "";
			const current = inFlight.get(key) ?? 0;
			if (
				(scenario.perAccount !== undefined && current >= scenario.perAccount) ||
				(scenario.orgConcurrency !== undefined && orgInFlight >= scenario.orgConcurrency)
			) {
				throttled += 1;
				return new Response("rate_limit_error", { status: 429 });
			}
			inFlight.set(key, current + 1);
			orgInFlight += 1;
			try {
				await Bun.sleep(SERVICE_MS);
				return new Response("ok");
			} finally {
				inFlight.set(key, (inFlight.get(key) ?? 1) - 1);
				orgInFlight -= 1;
			}
		},
	});
	return { server, throttled: () => throttled };
}

async function run(
	scenario: Scenario,
	enabled: boolean,
	fanOut = 0,
	aimd = false,
): Promise<{ wallMs: number; throttled: number; distinct: number }> {
	const gate = aimd ? new AdaptiveConcurrency() : undefined;
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-parallel-bench-"));
	const store = await SqliteAuthCredentialStore.open(path.join(dir, "agent.db"));
	const storage = new AuthStorage(store, {
		usageProviderResolver: () => undefined,
		rankingStrategyResolver: () => undefined,
		loadBalance: { enabled },
	});
	await storage.credentials.set(
		PROVIDER,
		Array.from({ length: ACCOUNTS }, (_, index) => ({ type: "api_key" as const, key: `key-${index}` })),
	);
	const { server, throttled } = startServer(scenario);
	const url = `http://127.0.0.1:${server.port}/v1/chat`;
	const used = new Set<string>();
	const runId = Math.random().toString(36).slice(2);
	// Subagent fan-out ceiling (task.maxConcurrency / capacity-aware cap); 0 = all at once.
	let running = 0;
	const waiting: Array<() => void> = [];
	const acquire = async (): Promise<void> => {
		if (fanOut <= 0 || running < fanOut) {
			running += 1;
			return;
		}
		const { promise, resolve } = Promise.withResolvers<void>();
		waiting.push(resolve);
		await promise;
	};
	const release = (): void => {
		const next = waiting.shift();
		if (next) next();
		else running -= 1;
	};
	const start = Bun.nanoseconds();
	await Promise.all(
		Array.from({ length: SUBAGENTS }, async (_, subagent) => {
			await acquire();
			const sessionId = `subagent-${runId}-${subagent}`;
			for (let turn = 0; turn < REQUESTS_PER_SUBAGENT; turn += 1) {
				for (;;) {
					const key = await storage.keys.get(PROVIDER, sessionId);
					if (!key) throw new Error("no key");
					used.add(key);
					const acquired = gate?.acquire({ provider: scenario.gateProvider ?? PROVIDER, apiKey: key });
					const permit = acquired instanceof Promise ? await acquired : acquired;
					const response = await fetch(url, { method: "POST", headers: { authorization: key } });
					await response.text();
					permit?.release(response.status === 429 ? { kind: "overload" } : { kind: "success" });
					if (response.status !== 429) break;
					await Bun.sleep(BACKOFF_MS);
				}
			}
			release();
		}),
	);
	const wallMs = (Bun.nanoseconds() - start) / 1e6;
	server.stop(true);
	storage.close();
	await fs.rm(dir, { recursive: true, force: true });
	return { wallMs, throttled: throttled(), distinct: used.size };
}

const ROUNDS = 5;
console.log(
	`${SUBAGENTS} parallel subagents × ${REQUESTS_PER_SUBAGENT} requests (${SERVICE_MS} ms each) over ${ACCOUNTS} accounts; median of ${ROUNDS} rounds`,
);
console.log(`ideal wall time (no throttling): ${REQUESTS_PER_SUBAGENT * SERVICE_MS} ms`);
const ONLY_AIMD = process.argv[4] === "1";
for (const scenario of scenarios) {
	const modes: Array<[string, boolean, number, boolean]> = ONLY_AIMD
		? []
		: [
				["hash", false, 0, false],
				["least-loaded (base)", true, 0, false],
			];
	modes.push(["least-loaded + AIMD", true, 0, true]);
	for (const [label, enabled, fanOut, aimd] of modes) {
		const results = [];
		for (let round = 0; round < ROUNDS; round += 1) results.push(await run(scenario, enabled, fanOut, aimd));
		results.sort((left, right) => left.wallMs - right.wallMs);
		const median = results[Math.floor(ROUNDS / 2)]!;
		console.log(
			`${scenario.name.padEnd(32)} ${label.padEnd(26)} wall ${median.wallMs.toFixed(0).padStart(5)} ms  429s ${String(median.throttled).padStart(4)}  accounts used ${median.distinct}/${ACCOUNTS}`,
		);
	}
}
