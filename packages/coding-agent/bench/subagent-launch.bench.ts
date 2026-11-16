#!/usr/bin/env bun
/**
 * Subagent launch latency: task-tool invocation → first chat dispatch.
 *
 * Builds a parent session from the operator's real agent directory (extensions,
 * hooks, rules, skills, context files, settings) in a throwaway cwd, registers a
 * no-network stub provider for the children, then spawns subagents through the parent's
 * `task` tool. Each child answers its first request with a `yield`, so a run measures
 * the launch path plus one stub turn. Outbound non-loopback requests are refused
 * (title generation, usage probes), and every run asserts the children hit the stub.
 *
 * Per run it reports the executor's `subagent launch timing` phases (read back from
 * this process's log file), the process CPU time (user+sys) the run consumed, and
 * the longest event-loop stall observed while it ran. Repeat runs give medians.
 *
 *   bun packages/coding-agent/bench/subagent-launch.bench.ts [--runs 5] [--agent task]
 *       [--parallel N] [--mcp] [--timing] [--handlers] [--without <file>] [--json]
 *
 * --parallel N      spawn N children at once per run; phases report the slowest child
 * --mcp             also connect the operator's MCP servers in the parent (children reuse them)
 * --timing          print the logger.time span tree of each run (PI_TIMING format)
 * --handlers        total wall time of every extension/hook handler the children ran
 * --without <file>  children skip that extension file (repeatable), e.g. harness-integrity.ts
 * --json            print one JSON summary line instead of the table
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";
import { getAgentDir, getLogPath, logger, TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { createAgentSession, discoverAuthStorage } from "../src/sdk";
import { SessionManager } from "../src/session/session-manager";

const { values: args } = parseArgs({
	options: {
		runs: { type: "string", default: "5" },
		agent: { type: "string", default: "task" },
		mcp: { type: "boolean", default: false },
		timing: { type: "boolean", default: false },
		handlers: { type: "boolean", default: false },
		without: { type: "string", multiple: true, default: [] },
		parallel: { type: "string", default: "1" },
		json: { type: "boolean", default: false },
	},
});
const runs = Math.max(1, Number.parseInt(args.runs ?? "5", 10));
const agentName = args.agent ?? "task";

const PHASES = [
	"queueMs",
	"preRunMs",
	"resolveMs",
	"sessionOpenMs",
	"createSessionMs",
	"readyMs",
	"promptToFirstChatMs",
	"setupToFirstChatMs",
	"invokeToFirstChatMs",
] as const;
type Phase = (typeof PHASES)[number];
type Sample = Record<Phase, number | undefined> & { cpuMs: number; wallMs: number; maxLoopStallMs: number };

const STUB_PROVIDER = "bench-stub";
const STUB_MODEL = "stub";

// No request may leave the machine: title generation, usage probes and any rerouted model call
// fail fast here instead of spending the operator's quota. Blocked hosts are reported at the end.
const blockedHosts = new Map<string, number>();
const realFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
	(input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost" && url.hostname !== "::1") {
			blockedHosts.set(url.hostname, (blockedHosts.get(url.hostname) ?? 0) + 1);
			return Promise.reject(new Error(`subagent-launch bench: network disabled (${url.hostname})`));
		}
		return realFetch(input, init);
	},
	{ preconnect: realFetch.preconnect },
) as typeof fetch;

const tempDir = TempDir.createSync("@omp-subagent-launch-bench-");
const cwd = tempDir.path();
fs.writeFileSync(path.join(cwd, "README.md"), "throwaway workspace for the subagent launch benchmark\n");
const sessionDir = path.join(cwd, ".sessions");

const agentDir = getAgentDir();
const baseSettings = await Settings.init({ cwd, agentDir });
const settings = baseSettings.overlay({
	"task.agentModelOverrides": { [agentName]: `${STUB_PROVIDER}/${STUB_MODEL}` },
	// Blocking spawns: the call returns when the child settles (launch phases are the same as detached).
	"async.enabled": false,
});
const authStorage = await discoverAuthStorage(agentDir, { settings, cwd });
const modelRegistry = new ModelRegistry(authStorage, path.join(agentDir, "models.yml"), { settings });

// The stub answers a child's first request with `yield`; anything else gets plain text.
const stub = createMockModel({
	handler: context =>
		context.tools?.some(tool => tool.name === "yield")
			? { content: [{ type: "toolCall", name: "yield", arguments: { data: { ok: true } } }] }
			: { content: ["ok"] },
});

const parentStart = performance.now();
const { session, extensionsResult } = await createAgentSession({
	cwd,
	agentDir,
	settings,
	modelRegistry,
	hasUI: false,
	enableMCP: args.mcp,
	sessionManager: SessionManager.create(cwd, sessionDir),
});
// Registered after the parent exists and without an extension source id: session creation
// drops runtime providers of inactive extension sources, and a source-tracked provider would
// make every child rebuild the model catalog (a cost operators without provider extensions
// never pay). Children share the parent's registry, so they all see the stub.
modelRegistry.registerProvider(STUB_PROVIDER, {
	api: "bench-stub",
	apiKey: "bench-stub-key",
	baseUrl: "http://127.0.0.1:9",
	streamSimple: (model, context, options) => stub.stream(model, context, options),
	models: [
		{
			id: STUB_MODEL,
			name: "Bench stub",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1_000_000,
			maxTokens: 32_000,
		},
	],
});
const stubModel = modelRegistry.find(STUB_PROVIDER, STUB_MODEL);
if (!stubModel) throw new Error("stub model did not register");
await session.setModelTemporary(stubModel, undefined, { ephemeral: true });
const parentMs = performance.now() - parentStart;
const taskTool = session.getToolByName("task");
if (!taskTool) throw new Error("parent session has no task tool");
// Operator `before_subagent_spawn` handlers may reroute children to paid models; drop them in the
// parent so every child runs on the stub (each run also asserts the stub was called).
for (const extension of extensionsResult.extensions) extension.handlers.delete("before_subagent_spawn");

// --handlers also times the shared registry's availability lookups (children reuse the parent's).
const registryLookups = { calls: 0, ms: 0 };
if (args.handlers) {
	const lookup = modelRegistry.getAvailableForProviders.bind(modelRegistry);
	modelRegistry.getAvailableForProviders = (providers, kind) => {
		const start = performance.now();
		try {
			return lookup(providers, kind);
		} finally {
			registryLookups.calls++;
			registryLookups.ms += performance.now() - start;
		}
	};
}

// --handlers: children rebind the parent's prepared factories, so wrapping each factory's
// `pi.on` here times every handler the children register (wall ms per extension and event).
const handlerTotals = new Map<string, { calls: number; ms: number }>();
// --without <file>: children skip that extension (e.g. to measure the launch without an operator hook).
const without = new Set(args.without ?? []);
if (without.size > 0) {
	for (const prepared of extensionsResult.preparedExtensions ?? []) {
		if (without.has(path.basename(prepared.path))) prepared.factory = () => {};
	}
}
if (args.handlers) {
	for (const prepared of extensionsResult.preparedExtensions ?? []) {
		const factory = prepared.factory;
		if (!factory) continue;
		const label = path.basename(prepared.path);
		prepared.factory = pi =>
			factory(
				new Proxy(pi, {
					get(target, prop, receiver) {
						if (prop !== "on") return Reflect.get(target, prop, receiver);
						return (event: string, handler: (...a: unknown[]) => unknown) =>
							(target.on as (e: string, h: (...a: unknown[]) => unknown) => void)(event, async (...a) => {
								const start = performance.now();
								try {
									return await handler(...a);
								} finally {
									const key = `${event} ${label}`;
									const entry = handlerTotals.get(key) ?? { calls: 0, ms: 0 };
									entry.calls++;
									entry.ms += performance.now() - start;
									handlerTotals.set(key, entry);
								}
							});
					},
				}),
			);
	}
}

const logPath = getLogPath();
const readLaunchTimings = (offset: number): Array<Record<string, unknown>> => {
	let text = "";
	try {
		const fd = fs.openSync(logPath, "r");
		try {
			const size = fs.fstatSync(fd).size;
			const buf = Buffer.alloc(Math.max(0, size - offset));
			fs.readSync(fd, buf, 0, buf.length, offset);
			text = buf.toString("utf8");
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		return [];
	}
	const out: Array<Record<string, unknown>> = [];
	for (const line of text.split("\n")) {
		if (!line.includes("subagent launch timing")) continue;
		try {
			out.push(JSON.parse(line) as Record<string, unknown>);
		} catch {}
	}
	return out;
};
const logSize = (): number => {
	try {
		return fs.statSync(logPath).size;
	} catch {
		return 0;
	}
};

// Each run spawns `--parallel` children at once (default 1). A run's phase values are the
// slowest child's: a parallel batch waits on its last launch.
const parallel = Math.max(1, Number.parseInt(args.parallel ?? "1", 10));
const samples: Sample[] = [];
for (let i = 0; i < runs; i++) {
	// Event-loop stall probe: a 10 ms ticker records the longest gap between ticks.
	let lastTick = performance.now();
	let maxStall = 0;
	const ticker = setInterval(() => {
		const now = performance.now();
		maxStall = Math.max(maxStall, now - lastTick - 10);
		lastTick = now;
	}, 10);
	const offset = logSize();
	if (args.timing) logger.startTiming();
	const stubCallsBefore = stub.calls.length;
	const cpu0 = process.cpuUsage();
	const wall0 = performance.now();
	const results = await Promise.all(
		Array.from({ length: parallel }, (_, k) =>
			taskTool.execute(`bench-${i}-${k}`, {
				agent: agentName,
				name: `Bench${i}x${k}`,
				task: "Reply with yield data {ok:true}.",
			}),
		),
	);
	const wallMs = performance.now() - wall0;
	const cpu = process.cpuUsage(cpu0);
	clearInterval(ticker);
	if (args.timing) {
		logger.printTimings();
		logger.endTiming();
	}
	for (const result of results) {
		const resultText = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		const details = result.details;
		const child =
			details && typeof details === "object" && "results" in details && Array.isArray(details.results)
				? (details.results[0] as SingleResult | undefined)
				: undefined;
		if (result.isError || !child) throw new Error(`run ${i} failed: ${resultText}`);
	}
	if (stub.calls.length < stubCallsBefore + parallel) {
		throw new Error(`run ${i}: a child never called the stub model (log ${logPath}); a router replaced it`);
	}
	// The executor logs the timing lines before the tool returns; the file sink flushes asynchronously.
	let timings: Array<Record<string, unknown>> = [];
	for (let attempt = 0; attempt < 40; attempt++) {
		timings = readLaunchTimings(offset);
		if (timings.length >= parallel) break;
		await Bun.sleep(50);
	}
	const sample = { cpuMs: (cpu.user + cpu.system) / 1000, wallMs, maxLoopStallMs: maxStall } as Sample;
	for (const phase of PHASES) {
		const values = timings.map(t => t[phase]).filter((v): v is number => typeof v === "number");
		sample[phase] = values.length > 0 ? Math.max(...values) : undefined;
	}
	samples.push(sample);
}

const median = (xs: number[]): number | undefined => {
	if (xs.length === 0) return undefined;
	const sorted = [...xs].sort((a, b) => a - b);
	const mid = sorted.length >> 1;
	return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
const keys = [...PHASES, "wallMs", "cpuMs", "maxLoopStallMs"] as const;
const summary: Record<string, number | undefined> = {};
for (const key of keys) {
	const values = samples.map(sample => sample[key]).filter((v): v is number => typeof v === "number");
	summary[key] = median(values);
}

if (args.json) {
	console.log(JSON.stringify({ agent: agentName, runs, mcp: args.mcp, parentMs, median: summary, samples }));
} else {
	console.log(`agent=${agentName} runs=${runs} mcp=${args.mcp} parentCreateMs=${parentMs.toFixed(0)}`);
	console.log(["metric", ...samples.map((_, i) => `run${i}`), "median"].join("\t"));
	for (const key of keys) {
		const row = samples.map(sample => {
			const v = sample[key];
			return v === undefined ? "-" : v.toFixed(0);
		});
		console.log([key, ...row, summary[key]?.toFixed(0) ?? "-"].join("\t"));
	}
}
if (args.handlers) {
	const rows = [...handlerTotals].sort((a, b) => b[1].ms - a[1].ms);
	console.log("\nextension handlers in children (event file: calls, total ms)");
	for (const [key, { calls, ms }] of rows) console.log(`${key}\t${calls}\t${ms.toFixed(0)}`);
	console.log(
		`\nmodel registry availability lookups: ${registryLookups.calls} calls, ${registryLookups.ms.toFixed(0)} ms`,
	);
}
if (blockedHosts.size > 0) {
	console.log(`\nblocked outbound requests: ${[...blockedHosts].map(([host, n]) => `${host}×${n}`).join(", ")}`);
}

await session.dispose();
await authStorage.close();
tempDir[Symbol.dispose]();
process.exit(0);
