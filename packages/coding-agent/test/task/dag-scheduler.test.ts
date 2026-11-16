import { afterEach, describe, expect, it, vi } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	resetSettingsForTest,
	Settings,
	YURI_LOSSLESS_DEFAULT_SETTINGS,
} from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgSkillsFullDescriptions } from "@oh-my-pi/pi-coding-agent/extensibility/settings";
import { cfgMnemopiRecallPreviewChars } from "@oh-my-pi/pi-coding-agent/mnemopi/settings";
import { cfgWebSearchSnippetMaxChars } from "@oh-my-pi/pi-coding-agent/session/settings";
import { cfgSpotlightExperimentEnabled } from "@oh-my-pi/pi-coding-agent/spotlight/settings";
import {
	cfgTaskUpstreamDependencyMaxChars,
	cfgTaskUpstreamOutputMaxChars,
} from "@oh-my-pi/pi-coding-agent/task/settings";
import {
	cfgReadDefaultLimit,
	cfgReadSummarizeEnabled,
	cfgToolsArtifactMaxBytes,
	cfgToolsOutputMaxColumns,
} from "@oh-my-pi/pi-coding-agent/tools/settings";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import {
	appendUpstreamDependencyContext,
	contractMarkovianUpstreamText,
	estimateTaskMedianWeight,
	evaluateUpstreamDependencies,
	MAX_TASK_DAG_WAVES,
	parseDependencySpec,
	recomputeDynamicCriticalChain,
	type UpstreamDependencyRecord,
	validateTaskBatchDag,
} from "@oh-my-pi/pi-coding-agent/task/dag-scheduler";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import * as isolationRunner from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { AgentProgress, SingleResult, TaskItem, TaskParams } from "@oh-my-pi/pi-tui/tools/task";

function makeSingleResult(id: string, overrides: Partial<SingleResult> = {}): SingleResult {
	return {
		index: 0,
		id,
		agent: "task",
		agentSource: "bundled",
		task: "do work",
		assignment: "do work",
		exitCode: 0,
		output: `Result from ${id}`,
		stderr: "",
		truncated: false,
		durationMs: 5,
		tokens: 10,
		requests: 1,
		...overrides,
	};
}

function runningProgress(id: string, index: number, agent: string): AgentProgress {
	return {
		index,
		id,
		agent,
		agentSource: "bundled",
		status: "running",
		task: id,
		recentTools: [],
		recentOutput: [],
		toolCount: 0,
		requests: 0,
		tokens: 0,
		cost: 0,
		durationMs: 0,
	};
}

/**
 * Failure watchdog around an explicit barrier: ordering always depends on the awaited promise and
 * successful runs never wait for this timer. TaskTool's filesystem-backed artifact allocation cannot
 * be driven by fake timers, so a stalled barrier needs a real deadline to fail instead of hanging.
 */
async function within<T>(promise: Promise<T>, label: string, timeoutMs = 2000): Promise<T> {
	const deadline = Promise.withResolvers<never>();
	const timer = setTimeout(() => deadline.reject(new Error(`timed out waiting for ${label}`)), timeoutMs);
	try {
		return await Promise.race([promise, deadline.promise]);
	} finally {
		clearTimeout(timer);
	}
}

// Every spy (runSubprocess, discoverAgents, ...) must be restored after each test in
// every describe: a leftover runSubprocess mock answers for later test files in the run.
afterEach(() => {
	vi.restoreAllMocks();
});

describe("validateTaskBatchDag", () => {
	it("returns a single-wave no-op plan when no items declare dependsOn", () => {
		const items: TaskItem[] = [
			{ name: "ScoutA", agent: "scout", task: "Inspect A", solutionSpace: "bounded" },
			{ name: "ScoutB", agent: "scout", task: "Inspect B", solutionSpace: "bounded" },
		];
		const plan = validateTaskBatchDag(items);
		expect(typeof plan).toBe("object");
		if (typeof plan !== "string") {
			expect(plan.hasDependencies).toBe(false);
			expect(plan.waves).toEqual([[0, 1]]);
			expect(plan.depsByIndex).toEqual([[], []]);
			expect(plan.waveByIndex).toEqual([0, 0]);
		}
	});

	it("partitions valid 2-wave and 3-wave DAGs with case-insensitive name matching and deduplication", () => {
		const items: TaskItem[] = [
			{ name: "ScoutA", agent: "scout", task: "Map A", solutionSpace: "bounded" },
			{ name: "ScoutB", agent: "scout", task: "Map B", solutionSpace: "bounded" },
			{
				name: "BuilderC",
				agent: "task",
				task: "Implement C",
				solutionSpace: "bounded",
				dependsOn: ["scouta", "SCOUTB", "ScoutA"],
			},
			{
				name: "VerifierD",
				agent: "verifier",
				task: "Verify C",
				solutionSpace: "bounded",
				dependsOn: ["builderc"],
			},
		];
		const plan = validateTaskBatchDag(items);
		expect(typeof plan).toBe("object");
		if (typeof plan !== "string") {
			expect(plan.hasDependencies).toBe(true);
			expect(plan.waves).toEqual([[0, 1], [2], [3]]);
			expect(plan.depsByIndex).toEqual([[], [], [0, 1], [2]]);
			expect(plan.waveByIndex).toEqual([0, 0, 1, 2]);
		}
	});

	it("rejects empty or unknown dependency names", () => {
		const emptyDep = validateTaskBatchDag([
			{ name: "ScoutA", task: "Map A", solutionSpace: "bounded" },
			{ name: "BuilderB", task: "Build B", solutionSpace: "bounded", dependsOn: ["  "] },
		]);
		expect(typeof emptyDep).toBe("string");
		expect(emptyDep).toContain("empty entry in `dependsOn`");

		const unknownDep = validateTaskBatchDag([
			{ name: "ScoutA", task: "Map A", solutionSpace: "bounded" },
			{ name: "BuilderB", task: "Build B", solutionSpace: "bounded", dependsOn: ["NonExistent"] },
		]);
		expect(typeof unknownDep).toBe("string");
		expect(unknownDep).toContain("dependsOn unknown task `NonExistent`");
	});

	it("rejects self-dependencies and circular dependency cycles", () => {
		const selfDep = validateTaskBatchDag([
			{ name: "ScoutA", task: "Map A", solutionSpace: "bounded", dependsOn: ["ScoutA"] },
		]);
		expect(typeof selfDep).toBe("string");
		expect(selfDep).toContain("cannot depend on itself in `dependsOn`");

		const cyclic = validateTaskBatchDag([
			{ name: "TaskA", task: "A", solutionSpace: "bounded", dependsOn: ["TaskC"] },
			{ name: "TaskB", task: "B", solutionSpace: "bounded", dependsOn: ["TaskA"] },
			{ name: "TaskC", task: "C", solutionSpace: "bounded", dependsOn: ["TaskB"] },
		]);
		expect(typeof cyclic).toBe("string");
		expect(cyclic).toContain("Circular `dependsOn` dependency detected");
	});

	it("rejects DAGs exceeding MAX_TASK_DAG_WAVES (4 waves)", () => {
		const fiveWaves: TaskItem[] = [
			{ name: "W1", task: "1", solutionSpace: "bounded" },
			{ name: "W2", task: "2", solutionSpace: "bounded", dependsOn: ["W1"] },
			{ name: "W3", task: "3", solutionSpace: "bounded", dependsOn: ["W2"] },
			{ name: "W4", task: "4", solutionSpace: "bounded", dependsOn: ["W3"] },
			{ name: "W5", task: "5", solutionSpace: "bounded", dependsOn: ["W4"] },
		];
		const fourWavePlan = validateTaskBatchDag(fiveWaves.slice(0, 4));
		expect(typeof fourWavePlan).toBe("object");

		const fiveWavePlan = validateTaskBatchDag(fiveWaves);
		expect(typeof fiveWavePlan).toBe("string");
		expect(fiveWavePlan).toContain(`exceeds maximum supported wave depth (${MAX_TASK_DAG_WAVES})`);
	});
});

describe("appendUpstreamDependencyContext", () => {
	it("formats structured JSON output and agent:// + artifact pointers", () => {
		const upstream: UpstreamDependencyRecord[] = [
			{
				name: "ScoutAuth",
				agentId: "ScoutAuth",
				failed: false,
				result: makeSingleResult("ScoutAuth", {
					outputPath: "/tmp/artifacts/ScoutAuth.md",
					structuredOutput: {
						source: "caller",
						mode: "strict",
						status: "valid",
						data: { files: ["src/auth.ts"], line: 42 },
					},
				}),
			},
		];
		const context = appendUpstreamDependencyContext("Shared goal context", upstream, "task");
		expect(context).toContain("Shared goal context");
		expect(context).toContain("# Upstream Dependency Outputs");
		expect(context).toContain("- **ScoutAuth** (`agent://ScoutAuth`, artifact: `/tmp/artifacts/ScoutAuth.md`):");
		expect(context).toContain(
			'{"source":"caller","mode":"strict","status":"valid","data":{"files":["src/auth.ts"],"line":42}}',
		);
	});

	it("truncates oversized plain-text upstream outputs", () => {
		const longOutput = "x".repeat(2500);
		const upstream: UpstreamDependencyRecord[] = [
			{
				name: "VerboseScout",
				agentId: "VerboseScout",
				failed: false,
				result: makeSingleResult("VerboseScout", { output: longOutput }),
			},
		];
		const context = appendUpstreamDependencyContext("Base", upstream, "task");
		expect(context).toContain("… [truncated]");
		expect(context).toContain("Read agent://VerboseScout for the full output before relying on it.");
		const unlimited = appendUpstreamDependencyContext("Base", upstream, "task", undefined, {
			output: 0,
			dependency: 0,
		});
		expect(unlimited).toContain(longOutput);
		expect(unlimited).not.toContain("[truncated]");
		const stable = appendUpstreamDependencyContext(
			"Base",
			[{ ...upstream[0]!, continuation: "artifact://1" }],
			"task",
		);
		expect(stable).toContain("Read artifact://1 for the full output");
		expect(context.length).toBeLessThan(2200);
	});

	it("applies lossless fork defaults on a live root Settings instance with no artificial truncation", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-lossless-fork-defaults-"));
		const prevNodeEnv = process.env.NODE_ENV;
		const prevBunEnv = process.env.BUN_ENV;
		try {
			delete process.env.NODE_ENV;
			delete process.env.BUN_ENV;
			resetSettingsForTest();
			const liveSettings = await Settings.init({ cwd: dir, agentDir: dir });
			expect(cfgSpotlightExperimentEnabled.get(liveSettings)).toBe(false);
			expect(cfgSkillsFullDescriptions.get(liveSettings)).toBe(true);
			expect(cfgToolsOutputMaxColumns.get(liveSettings)).toBe(0);
			expect(cfgToolsArtifactMaxBytes.get(liveSettings)).toBe(0);
			expect(cfgReadDefaultLimit.get(liveSettings)).toBe(4000);
			expect(cfgReadSummarizeEnabled.get(liveSettings)).toBe(false);
			expect(cfgWebSearchSnippetMaxChars.get(liveSettings)).toBe(0);
			expect(cfgMnemopiRecallPreviewChars.get(liveSettings)).toBe(0);
			expect(cfgTaskUpstreamOutputMaxChars.get(liveSettings)).toBe(0);
			expect(cfgTaskUpstreamDependencyMaxChars.get(liveSettings)).toBe(0);
			expect(YURI_LOSSLESS_DEFAULT_SETTINGS.tools).toMatchObject({ outputMaxColumns: 0, artifactMaxBytes: 0 });

			const longOutput = `${"lossless-line-".repeat(400)}FINAL_MARKER`;
			const upstream: UpstreamDependencyRecord[] = [
				{
					name: "VerboseScout",
					agentId: "VerboseScout",
					failed: false,
					result: makeSingleResult("VerboseScout", { output: longOutput }),
				},
			];
			const rendered = appendUpstreamDependencyContext("Base", upstream, "task", undefined, {
				output: cfgTaskUpstreamOutputMaxChars.get(liveSettings),
				dependency: cfgTaskUpstreamDependencyMaxChars.get(liveSettings),
			});
			expect(rendered).toContain(longOutput);
			expect(rendered).not.toContain("[truncated]");
		} finally {
			resetSettingsForTest();
			if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
			else process.env.NODE_ENV = prevNodeEnv;
			if (prevBunEnv === undefined) delete process.env.BUN_ENV;
			else process.env.BUN_ENV = prevBunEnv;
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("strips <thinking> blocks and self-verdict banners when target agent is a verification subagent", () => {
		const upstream: UpstreamDependencyRecord[] = [
			{
				name: "BuilderA",
				agentId: "BuilderA",
				failed: false,
				result: makeSingleResult("BuilderA", {
					output: "<thinking>secret reasoning trace</thinking>\nVerdict: PASS\nImplemented dag-scheduler.ts.",
				}),
			},
		];
		const forTask = appendUpstreamDependencyContext("Goal", upstream, "task");
		expect(forTask).toContain("<thinking>secret reasoning trace</thinking>");

		const forVerifier = appendUpstreamDependencyContext("Goal", upstream, "verifier");
		expect(forVerifier).not.toContain("<thinking>");
		expect(forVerifier).not.toContain("secret reasoning trace");
		expect(forVerifier).not.toContain("Verdict: PASS");
		expect(forVerifier).toContain("Implemented dag-scheduler.ts.");
	});
});

describe("TaskTool DAG Wave Execution & AutoIsolate Speculation", () => {
	const agents: AgentDefinition[] = [
		{
			name: "task",
			description: "General-purpose worker",
			systemPrompt: "You are a task worker.",
			source: "bundled",
		},
		{
			name: "scout",
			description: "Read-only scout",
			systemPrompt: "You are a scout.",
			source: "bundled",
		},
		{
			name: "verifier",
			description: "Verification specialist",
			systemPrompt: "You are a verifier.",
			source: "bundled",
		},
	];

	it("executes sync DAG waves in topological order, injects upstream outputs, and skips dependents on failure", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents,
			projectAgentsDir: null,
		});

		const executionOrder: string[] = [];
		const receivedPrompts = new Map<string, string>();
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async opts => {
			const id = opts.id ?? "unknown";
			executionOrder.push(id);
			receivedPrompts.set(id, opts.context ?? opts.task);
			if (id === "FailingScout") {
				return makeSingleResult(id, { exitCode: 1, error: "Scout failed to locate target" });
			}
			return makeSingleResult(id, { output: `Completed ${id} findings` });
		});

		const session = {
			cwd: "/tmp",
			hasUI: false,
			settings: Settings.isolated({
				"async.enabled": false,
				"task.batch": true,
				"task.isolation.enabled": false,
			}),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
		} as unknown as ToolSession;

		const tool = await TaskTool.create(session);
		const result = await tool.execute("tc-dag-sync", {
			context: "Base batch contract",
			tasks: [
				{ name: "ScoutOk", agent: "scout", task: "Find module A", solutionSpace: "bounded" },
				{ name: "FailingScout", agent: "scout", task: "Find module B", solutionSpace: "bounded" },
				{
					name: "BuilderAfterOk",
					agent: "task",
					task: "Update module A",
					solutionSpace: "bounded",
					dependsOn: ["ScoutOk"],
				},
				{
					name: "BuilderAfterFail",
					agent: "task",
					task: "Update module B",
					solutionSpace: "bounded",
					dependsOn: ["FailingScout"],
				},
			],
		} as TaskParams);

		expect(executionOrder).toContain("ScoutOk");
		expect(executionOrder).toContain("FailingScout");
		expect(executionOrder).toContain("BuilderAfterOk");
		expect(executionOrder).not.toContain("BuilderAfterFail");
		expect(executionOrder.indexOf("ScoutOk")).toBeLessThan(executionOrder.indexOf("BuilderAfterOk"));
		expect(receivedPrompts.get("BuilderAfterOk")).toContain("# Upstream Dependency Outputs");
		expect(receivedPrompts.get("BuilderAfterOk")).toContain("Completed ScoutOk findings");

		const text = result.content.find(part => part.type === "text")?.text ?? "";
		expect(text).toContain("Task BuilderAfterFail skipped: upstream dependency FailingScout failed.");
		expect(result.isError).toBe(true);
	});

	it("executes async background jobs across DAG waves without holding semaphore permits while waiting", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents,
			projectAgentsDir: null,
		});

		const executionOrder: string[] = [];
		const receivedPrompts = new Map<string, string>();
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async opts => {
			const id = opts.id ?? "unknown";
			executionOrder.push(id);
			receivedPrompts.set(id, opts.context ?? opts.task);
			await Promise.resolve();
			return makeSingleResult(id, { output: `<thinking>hidden</thinking>Output from ${id}` });
		});

		const deliveries: Array<{ jobId: string; text: string }> = [];
		const manager = new AsyncJobManager({
			onJobComplete: (jobId, text) => {
				deliveries.push({ jobId, text });
			},
		});

		try {
			const session = {
				cwd: "/tmp",
				hasUI: false,
				settings: Settings.isolated({
					"async.enabled": true,
					"task.batch": true,
					"task.maxConcurrency": 1,
					"task.isolation.enabled": false,
				}),
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				asyncJobManager: manager,
			} as unknown as ToolSession;

			const tool = await TaskTool.create(session);
			// Even though VerifierWave2 is listed first in tasks[] and maxConcurrency is 1,
			// it must wait for BuilderWave1 without holding the single semaphore permit!
			await tool.execute("tc-dag-async", {
				context: "Async DAG contract",
				tasks: [
					{
						name: "VerifierWave2",
						agent: "verifier",
						task: "Verify the build",
						solutionSpace: "bounded",
						dependsOn: ["BuilderWave1"],
					},
					{
						name: "BuilderWave1",
						agent: "task",
						task: "Build the feature",
						solutionSpace: "bounded",
					},
				],
			} as TaskParams);

			await manager.waitForAll();
			expect(executionOrder).toEqual(["BuilderWave1", "VerifierWave2"]);
			expect(receivedPrompts.get("VerifierWave2")).toContain("# Upstream Dependency Outputs");
			expect(receivedPrompts.get("VerifierWave2")).toContain("Output from BuilderWave1");
			expect(receivedPrompts.get("VerifierWave2")).not.toContain("<thinking>");
		} finally {
			await manager.dispose({ timeoutMs: 1000 });
		}
	});

	it("defers speculative launch for un-isolated mutating tasks when multitask.autoIsolate is active so they auto-isolate cleanly in dispatch", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents,
			projectAgentsDir: null,
		});
		vi.spyOn(isolationRunner, "prepareIsolationContext").mockResolvedValue({ repoRoot: "/tmp" });
		vi.spyOn(isolationRunner, "mergeIsolatedChanges").mockResolvedValue({
			summary: "",
			changesApplied: true,
			hadAnyChanges: false,
			mergedBranchForNestedPatches: false,
		});
		const isolatedSpy = vi
			.spyOn(isolationRunner, "runIsolatedSubprocess")
			.mockImplementation(async opts => makeSingleResult(opts.agentId, { isolated: true }));
		const nonIsolatedSpy = vi
			.spyOn(executorModule, "runSubprocess")
			.mockImplementation(async opts => makeSingleResult(opts.id ?? "sub", { isolated: false }));

		const session = {
			cwd: "/tmp",
			hasUI: false,
			settings: Settings.isolated({
				"async.enabled": false,
				"task.batch": true,
				"task.speculativeLaunch": true,
				"task.isolation.enabled": true,
				"multitask.autoIsolate": true,
			}),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getMultitaskModeState: () => ({ enabled: true }),
			getPlanModeState: () => undefined,
		} as unknown as ToolSession;

		const tool = await TaskTool.create(session);
		const streamSession = await tool.speculation?.stream?.open({
			parentToolCallId: "tc-spec-auto-isolate",
			coordinator: {
				authorizeLaunch: async () => true,
				registerOperation: () => ({ commit: () => {}, abort: () => {} }),
			} as never,
		} as never);
		expect(streamSession).toBeDefined();

		const callArgs: TaskParams = {
			context: "Parallel build",
			tasks: [
				{ name: "MutatingA", agent: "task", task: "Edit A", solutionSpace: "bounded" },
				{ name: "MutatingB", agent: "task", task: "Edit B", solutionSpace: "bounded" },
			],
		};
		streamSession!.update(
			{ id: "tc-spec-auto-isolate", name: "task", arguments: callArgs } as never,
			JSON.stringify(callArgs),
		);
		streamSession!.finalize({
			toolCall: { id: "tc-spec-auto-isolate", name: "task", arguments: callArgs },
			args: callArgs as Record<string, unknown>,
		} as never);

		// Neither mutating task should have launched non-isolated during streaming
		expect(nonIsolatedSpy).toHaveBeenCalledTimes(0);

		await tool.execute("tc-spec-auto-isolate", callArgs);
		expect(isolatedSpy).toHaveBeenCalledTimes(2);
		expect(nonIsolatedSpy).toHaveBeenCalledTimes(0);
	});

	/**
	 * `task.maxConcurrency: 1`. `Speculative` starts while the call streams and holds the only spawn
	 * permit until its barrier opens. `Critical` (the critical chain) outranks it for the only DAG slot
	 * but cannot start until that permit frees. Every child blocks on its own `finish` barrier or the
	 * cancellation of its run.
	 */
	async function startSpeculativeDag(toolCallId: string, controller: AbortController) {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents,
			projectAgentsDir: null,
		});
		const tasks: TaskItem[] = [
			{ name: "Speculative", agent: "scout", task: "Root started while streaming", solutionSpace: "bounded" },
			{
				name: "SpeculativeChild",
				agent: "scout",
				task: "Use the speculative root",
				solutionSpace: "bounded",
				dependsOn: ["Speculative"],
			},
			{ name: "Critical", agent: "task", task: "Critical root", solutionSpace: "bounded" },
			{
				name: "CriticalChild",
				agent: "task",
				task: "Use the critical root",
				solutionSpace: "bounded",
				dependsOn: ["Critical"],
			},
		];
		// Premise: both roots compete in wave 0 and the critical root ranks first for the only DAG slot.
		const plan = validateTaskBatchDag(tasks);
		if (typeof plan === "string") throw new Error(plan);
		expect(plan.waveByIndex[0]).toBe(plan.waveByIndex[2]);
		const ranking = recomputeDynamicCriticalChain(plan, new Map()).activeCriticalPath;
		expect(ranking.indexOf(2)).toBeLessThan(ranking.indexOf(0));

		const events: string[] = [];
		const contexts = new Map<string, string | undefined>();
		const started = new Map<string, PromiseWithResolvers<AbortSignal | undefined>>();
		const finish = new Map<string, PromiseWithResolvers<void>>();
		for (const task of tasks) {
			started.set(task.name!, Promise.withResolvers<AbortSignal | undefined>());
			finish.set(task.name!, Promise.withResolvers<void>());
		}
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async opts => {
			const id = opts.id ?? "unknown";
			events.push(`start:${id}`);
			contexts.set(id, opts.context);
			opts.onProgress?.(runningProgress(id, opts.index, opts.agent.name));
			started.get(id)?.resolve(opts.signal);
			const cancelled = Promise.withResolvers<"aborted">();
			if (opts.signal?.aborted) cancelled.resolve("aborted");
			opts.signal?.addEventListener("abort", () => cancelled.resolve("aborted"), { once: true });
			const outcome = await Promise.race([
				(finish.get(id)?.promise ?? Promise.resolve()).then(() => "done" as const),
				cancelled.promise,
			]);
			events.push(`${outcome}:${id}`);
			return outcome === "done"
				? makeSingleResult(id, { index: opts.index, agent: opts.agent.name, output: `Output from ${id}` })
				: makeSingleResult(id, { index: opts.index, exitCode: 1, aborted: true, error: "cancelled" });
		});

		const session = {
			cwd: "/tmp",
			hasUI: false,
			settings: Settings.isolated({
				"async.enabled": false,
				"task.batch": true,
				"task.speculativeLaunch": true,
				"task.maxConcurrency": 1,
				"task.isolation.enabled": false,
			}),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
		} as unknown as ToolSession;
		const tool = await TaskTool.create(session);
		const streamSession = await tool.speculation?.stream?.open({
			parentToolCallId: toolCallId,
			coordinator: {
				authorizeLaunch: async () => ({ allowed: true }),
				registerOperation: () => ({ commit: () => {}, abort: () => {} }),
			} as never,
		} as never);
		if (!streamSession) throw new Error("speculative launch is unavailable");
		// Only the leading root launches while streaming: the dependent item halts speculation.
		const callArgs: TaskParams = { context: "Speculative DAG contract", tasks };
		streamSession.update({ id: toolCallId, name: "task", arguments: callArgs } as never, JSON.stringify(callArgs));
		streamSession.finalize({
			toolCall: { id: toolCallId, name: "task", arguments: callArgs },
			args: callArgs as Record<string, unknown>,
		} as never);
		await within(started.get("Speculative")!.promise, "the speculative root to start while streaming");

		const liveSpeculative = Promise.withResolvers<void>();
		const run = tool.execute(toolCallId, callArgs, controller.signal, update => {
			const live = update.details?.progress?.some(
				progress => progress.id === "Speculative" && progress.status === "running",
			);
			if (!live) return;
			events.push("live:Speculative");
			liveSpeculative.resolve();
		});
		let settled = false;
		void run.then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);
		const cleanup = async () => {
			controller.abort(new Error("test cleanup"));
			for (const barrier of finish.values()) barrier.resolve();
			await within(run, "the DAG call to unwind").catch(() => undefined);
		};
		return {
			run,
			events,
			contexts,
			started,
			finish,
			liveSpeculative: liveSpeculative.promise,
			isSettled: () => settled,
			cleanup,
		};
	}

	it("streams live progress from an adopted speculative root while the critical root waits for its spawn permit", async () => {
		const dag = await startSpeculativeDag("tc-spec-dag-live", new AbortController());
		try {
			await within(dag.liveSpeculative, "live progress from the adopted speculative root");
			// The speculative root still runs; the critical root has not started and the call is pending.
			expect(dag.events.filter(event => event.startsWith("start:"))).toEqual(["start:Speculative"]);
			expect(dag.isSettled()).toBe(false);

			dag.finish.get("Speculative")!.resolve();
			await within(dag.started.get("Critical")!.promise, "the critical root to take the freed spawn permit");
			dag.finish.get("Critical")!.resolve();
			dag.finish.get("SpeculativeChild")!.resolve();
			dag.finish.get("CriticalChild")!.resolve();
			const result = await within(dag.run, "the DAG call to settle");

			expect(result.isError).toBeFalsy();
			expect(result.details?.results.map(item => item.id)).toEqual([
				"Speculative",
				"SpeculativeChild",
				"Critical",
				"CriticalChild",
			]);
			// Delivered while running, not replayed at completion; the adopted run never relaunched.
			expect(dag.events.indexOf("live:Speculative")).toBeLessThan(dag.events.indexOf("done:Speculative"));
			expect(dag.events.filter(event => event === "start:Speculative")).toHaveLength(1);
			expect(dag.contexts.get("SpeculativeChild")).toContain("Output from Speculative");
			expect(dag.contexts.get("CriticalChild")).toContain("Output from Critical");
		} finally {
			await dag.cleanup();
		}
	}, 20_000);

	it("cancels a live adopted speculative root and settles the critical root still waiting for its spawn permit", async () => {
		const controller = new AbortController();
		const dag = await startSpeculativeDag("tc-spec-dag-cancel", controller);
		try {
			await within(dag.liveSpeculative, "live progress from the adopted speculative root");
			const speculativeSignal = await dag.started.get("Speculative")!.promise;
			expect(speculativeSignal?.aborted).toBe(false);

			controller.abort(new Error("user cancelled the task call"));
			const result = await within(dag.run, "the cancelled DAG call to settle");

			expect(speculativeSignal?.aborted).toBe(true);
			expect(dag.events).toContain("aborted:Speculative");
			expect(dag.events.filter(event => event.startsWith("start:"))).toEqual(["start:Speculative"]);
			const text = result.content.find(part => part.type === "text")?.text ?? "";
			expect(text).toContain("Task Critical: cancelled before start.");
			expect(text).toContain("Task SpeculativeChild: cancelled before start.");
			expect(text).toContain("Task CriticalChild: cancelled before start.");
		} finally {
			await dag.cleanup();
		}
	}, 20_000);

	it("routes a mixed blocking+async DAG batch through synchronous wave execution and honors dependsOn", async () => {
		const mixedAgents: AgentDefinition[] = [
			{
				name: "scout-blocking",
				description: "Blocking scout",
				systemPrompt: "You are a blocking scout.",
				source: "bundled",
				blocking: true,
			},
			{
				name: "task",
				description: "Async worker",
				systemPrompt: "You are a worker.",
				source: "bundled",
			},
		];
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: mixedAgents,
			projectAgentsDir: null,
		});

		const order: string[] = [];
		const receivedContexts = new Map<string, string | undefined>();
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async opts => {
			const id = opts.id ?? "sub";
			order.push(id);
			receivedContexts.set(id, opts.context);
			return makeSingleResult(id, { agent: opts.agent.name, output: `Output from ${id}` });
		});

		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		try {
			const session = {
				cwd: "/tmp",
				hasUI: false,
				settings: Settings.isolated({
					"async.enabled": true,
					"task.batch": true,
				}),
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				getMultitaskModeState: () => ({ enabled: true }),
				getPlanModeState: () => undefined,
				asyncJobManager: manager,
			} as unknown as ToolSession;

			const tool = await TaskTool.create(session);
			const res = await tool.execute("tc-mixed-dag", {
				context: "Mixed blocking DAG",
				tasks: [
					{
						name: "AsyncBuilder",
						agent: "task",
						task: "Build after blocking scout",
						solutionSpace: "bounded",
						dependsOn: ["BlockingScout"],
					},
					{
						name: "BlockingScout",
						agent: "scout-blocking",
						task: "Gather facts synchronously",
						solutionSpace: "bounded",
					},
				],
			});

			expect(res.isError).toBeUndefined();
			expect(order).toEqual(["BlockingScout", "AsyncBuilder"]);
			expect(receivedContexts.get("AsyncBuilder")).toContain("# Upstream Dependency Outputs");
			expect(receivedContexts.get("AsyncBuilder")).toContain("Output from BlockingScout");
		} finally {
			await manager.dispose({ timeoutMs: 1000 });
		}
	});

	it("prioritizes Critical-Chain root task ahead of high-float leaf task under maxConcurrency: 1", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents,
			projectAgentsDir: null,
		});

		const executionOrder: string[] = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async opts => {
			const id = opts.id ?? "unknown";
			executionOrder.push(id);
			await Promise.resolve();
			return makeSingleResult(id, { output: `Completed ${id}` });
		});

		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		try {
			const session = {
				cwd: "/tmp",
				hasUI: false,
				settings: Settings.isolated({
					"async.enabled": true,
					"task.batch": true,
					"task.maxConcurrency": 1,
					"task.isolation.enabled": false,
				}),
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				asyncJobManager: manager,
			} as unknown as ToolSession;

			const tool = await TaskTool.create(session);
			await tool.execute("tc-cc-priority", {
				context: "Critical-Chain priority dispatch contract",
				tasks: [
					{
						name: "NonCriticalLeaf",
						agent: "scout",
						task: "Inspect secondary docs",
						solutionSpace: "bounded",
					},
					{
						name: "CriticalRoot",
						agent: "task",
						task: "Build core module",
						solutionSpace: "open",
					},
					{
						name: "CriticalChild",
						agent: "verifier",
						task: "Verify core module",
						solutionSpace: "bounded",
						dependsOn: ["CriticalRoot"],
					},
				],
			} as TaskParams);

			await manager.waitForAll();
			expect(executionOrder[0]).toBe("CriticalRoot");
			expect(executionOrder).toContain("NonCriticalLeaf");
			expect(executionOrder).toContain("CriticalChild");
			expect(executionOrder.indexOf("CriticalRoot")).toBeLessThan(executionOrder.indexOf("CriticalChild"));
		} finally {
			await manager.dispose({ timeoutMs: 1000 });
		}
	});

	it("supports Set-Based OR dependencies (?ProbeA, ?ProbeB) with TDAG pruning when one probe fails and skips when all fail", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents,
			projectAgentsDir: null,
		});

		const executionOrder: string[] = [];
		const receivedPrompts = new Map<string, string>();
		let failBothProbes = false;
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async opts => {
			const id = opts.id ?? "unknown";
			executionOrder.push(id);
			receivedPrompts.set(id, opts.context ?? opts.task);
			if (id.startsWith("ProbeA") || (failBothProbes && id.startsWith("ProbeB"))) {
				return makeSingleResult(id, { exitCode: 1, error: `${id} hypothesis refuted` });
			}
			return makeSingleResult(id, { output: `${id} verified root cause` });
		});

		const session = {
			cwd: "/tmp",
			hasUI: false,
			settings: Settings.isolated({
				"async.enabled": false,
				"task.batch": true,
				"task.isolation.enabled": false,
			}),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
		} as unknown as ToolSession;

		const tool = await TaskTool.create(session);
		await tool.execute("tc-sbce-one-succeeds", {
			context: "Set-Based root cause investigation",
			tasks: [
				{ name: "ProbeA", agent: "scout", task: "Test hypothesis A", solutionSpace: "bounded" },
				{ name: "ProbeB", agent: "scout", task: "Test hypothesis B", solutionSpace: "bounded" },
				{
					name: "Synthesizer",
					agent: "task",
					task: "Apply winning fix",
					solutionSpace: "bounded",
					dependsOn: ["?ProbeA", "?ProbeB"],
				},
			],
		} as TaskParams);

		expect(executionOrder).toContain("Synthesizer");
		const synthPrompt = receivedPrompts.get("Synthesizer") ?? "";
		expect(synthPrompt).toContain("# Upstream Dependency Outputs");
		expect(synthPrompt).toContain("ProbeB verified root cause");
		expect(synthPrompt).toContain("# TDAG Adaptation & Set-Based Pruning");
		expect(synthPrompt).toContain("ProbeA");
		expect(synthPrompt).toContain("ProbeA hypothesis refuted");

		// Now fail BOTH probes and verify Synthesizer is skipped
		executionOrder.length = 0;
		receivedPrompts.clear();
		failBothProbes = true;

		const bothFailResult = await tool.execute("tc-sbce-both-fail", {
			context: "Set-Based root cause investigation",
			tasks: [
				{ name: "ProbeA", agent: "scout", task: "Test hypothesis A", solutionSpace: "bounded" },
				{ name: "ProbeB", agent: "scout", task: "Test hypothesis B", solutionSpace: "bounded" },
				{
					name: "Synthesizer",
					agent: "task",
					task: "Apply winning fix",
					solutionSpace: "bounded",
					dependsOn: ["?ProbeA", "?ProbeB"],
				},
			],
		} as TaskParams);

		expect(executionOrder).not.toContain("Synthesizer");
		const bothFailText = bothFailResult.content.find(part => part.type === "text")?.text ?? "";
		expect(bothFailText).toContain("all Set-Based OR dependencies failed");
		expect(bothFailResult.isError).toBe(true);
	});

	it("applies AoT Markovian state contraction across 3 waves without duplicating Wave 1 upstream blocks in Wave 3", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents,
			projectAgentsDir: null,
		});

		const receivedPrompts = new Map<string, string>();
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async opts => {
			const id = opts.id ?? "unknown";
			const ctx = opts.context ?? "";
			receivedPrompts.set(id, ctx);
			if (id === "Wave1Scout") {
				return makeSingleResult(id, { output: "Wave1 atomic finding: entry point is src/index.ts" });
			}
			if (id === "Wave2Builder") {
				// Simulate an agent whose raw output accidentally echoes its own received upstream block
				return makeSingleResult(id, {
					output: `Wave2 atomic synthesis: patched src/index.ts\n\n${ctx}`,
				});
			}
			return makeSingleResult(id, { output: "Wave3 verification passed" });
		});

		const session = {
			cwd: "/tmp",
			hasUI: false,
			settings: Settings.isolated({
				"async.enabled": false,
				"task.batch": true,
				"task.isolation.enabled": false,
			}),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
		} as unknown as ToolSession;

		const tool = await TaskTool.create(session);
		await tool.execute("tc-markov-3waves", {
			context: "Base 3-wave contract",
			tasks: [
				{ name: "Wave1Scout", agent: "scout", task: "Locate target", solutionSpace: "bounded" },
				{
					name: "Wave2Builder",
					agent: "task",
					task: "Patch target",
					solutionSpace: "bounded",
					dependsOn: ["Wave1Scout"],
				},
				{
					name: "Wave3Verifier",
					agent: "verifier",
					task: "Verify patch",
					solutionSpace: "bounded",
					dependsOn: ["Wave2Builder"],
				},
			],
		} as TaskParams);

		const wave3Prompt = receivedPrompts.get("Wave3Verifier") ?? "";
		expect(wave3Prompt).toContain("Wave2 atomic synthesis: patched src/index.ts");
		expect(wave3Prompt).not.toContain("Wave1 atomic finding: entry point is src/index.ts");
		const upstreamHeadingCount = (wave3Prompt.match(/# Upstream Dependency Outputs/g) ?? []).length;
		expect(upstreamHeadingCount).toBe(1);
	});
});

describe("DCC-SBCE Critical-Chain, Fever Chart & AoT Contraction Primitives", () => {
	it("computes Critical-Chain schedule, zero/positive float, RSEM project/feeding buffers, and priorityOrder on an asymmetric DAG", () => {
		const items: TaskItem[] = [
			{ name: "QuickScout", agent: "scout", effort: "lo", task: "Fast scan", solutionSpace: "bounded" },
			{ name: "CoreRoot", agent: "task", effort: "hi", task: "Design core", solutionSpace: "open" },
			{
				name: "CoreBuilder",
				agent: "task",
				effort: "hi",
				isolated: true,
				task: "Implement core",
				solutionSpace: "open",
				dependsOn: ["CoreRoot"],
			},
			{
				name: "FinalVerifier",
				agent: "verifier",
				task: "Verify integration",
				solutionSpace: "bounded",
				dependsOn: ["QuickScout", "CoreBuilder"],
			},
		];

		const plan = validateTaskBatchDag(items);
		expect(typeof plan).toBe("object");
		if (typeof plan === "string") return;

		const [w0, w1, w2, w3] = plan.weights;
		expect(w0).toBe(estimateTaskMedianWeight(items[0]!));
		expect(w1).toBe(estimateTaskMedianWeight(items[1]!));
		expect(w2).toBe(estimateTaskMedianWeight(items[2]!));
		expect(w3).toBe(estimateTaskMedianWeight(items[3]!));
		expect(w1! + w2!).toBeGreaterThan(w0!);

		// Forward pass
		expect(plan.earliestStart).toEqual([0, 0, w1!, w1! + w2!]);
		expect(plan.earliestFinish).toEqual([w0!, w1!, w1! + w2!, w1! + w2! + w3!]);
		expect(plan.criticalPathLength).toBeCloseTo(w1! + w2! + w3!, 5);

		// Backward pass & float
		expect(plan.latestFinish[0]).toBeCloseTo(w1! + w2!, 5);
		expect(plan.latestStart[0]).toBeCloseTo(w1! + w2! - w0!, 5);
		expect(plan.totalFloat[0]).toBeCloseTo(w1! + w2! - w0!, 5);
		expect(plan.totalFloat[0]).toBeGreaterThan(0);
		expect(plan.totalFloat[1]).toBe(0);
		expect(plan.totalFloat[2]).toBe(0);
		expect(plan.totalFloat[3]).toBe(0);

		// Critical chain identification & RSEM buffers
		expect(plan.isCritical).toEqual([false, true, true, true]);
		expect(plan.criticalChainIndices).toEqual([1, 2, 3]);
		expect(plan.projectBuffer).toBeCloseTo(Math.sqrt(w1! ** 2 + w2! ** 2 + w3! ** 2), 4);
		expect(plan.feedingBuffers[0]).toBe(0);
		expect(plan.feedingBuffers[1]).toBe(0);
		expect(plan.feedingBuffers[2]).toBe(0);
		expect(plan.feedingBuffers[3]).toBeCloseTo(w0!, 4);

		// Priority order puts Critical-Chain root (index 1) ahead of feeding task (index 0) in Wave 0
		expect(plan.priorityOrder).toEqual([1, 0, 2, 3]);
	});

	it("parses Set-Based OR dependency specs (?Name, or:Name, any:Name) and evaluates upstream records", () => {
		expect(parseDependencySpec("?ProbeA")).toEqual({ name: "ProbeA", optional: true });
		expect(parseDependencySpec("or:ProbeB")).toEqual({ name: "ProbeB", optional: true });
		expect(parseDependencySpec("ANY:ProbeC")).toEqual({ name: "ProbeC", optional: true });
		expect(parseDependencySpec("RequiredDep")).toEqual({ name: "RequiredDep", optional: false });

		const oneOk = evaluateUpstreamDependencies("Synth", [
			{ name: "ProbeA", agentId: "ProbeA", failed: true, errorText: "failed A", optional: true },
			{ name: "ProbeB", agentId: "ProbeB", failed: false, result: makeSingleResult("ProbeB"), optional: true },
		]);
		expect(oneOk.skipReason).toBeUndefined();
		expect(oneOk.activeRecords.map(r => r.name)).toEqual(["ProbeB"]);
		expect(oneOk.prunedOptionalRecords.map(r => r.name)).toEqual(["ProbeA"]);
	});

	it("contracts nested upstream dependency and telemetry sections via contractMarkovianUpstreamText", () => {
		const raw = [
			"Wave 2 summary: completed auth migration.",
			"",
			"# Upstream Dependency Outputs",
			"- **Wave1Scout** (`agent://Wave1Scout`): old wave 1 payload",
			"",
			"# Critical-Chain & Wave Telemetry",
			"- Wave 2/3 · Role: CRITICAL-CHAIN (float=0)",
		].join("\n");

		const contracted = contractMarkovianUpstreamText(raw);
		expect(contracted).toBe("Wave 2 summary: completed auth migration.");
	});

	it("recomputes Dynamic Critical-Chain remaining path weights and transitions Fever Chart from green to yellow/red", () => {
		const items: TaskItem[] = [
			{ name: "ProbeA", agent: "scout", task: "Probe A", solutionSpace: "bounded" },
			{ name: "RootCC", agent: "task", task: "Core step 1", solutionSpace: "open" },
			{
				name: "MidCC",
				agent: "task",
				task: "Core step 2",
				solutionSpace: "open",
				dependsOn: ["?ProbeA", "RootCC"],
			},
			{
				name: "SinkCC",
				agent: "verifier",
				task: "Verify step",
				solutionSpace: "bounded",
				dependsOn: ["MidCC"],
			},
		];
		const plan = validateTaskBatchDag(items);
		expect(typeof plan).toBe("object");
		if (typeof plan === "string") return;

		const settled = new Map<number, UpstreamDependencyRecord>();
		const initial = recomputeDynamicCriticalChain(plan, settled);
		expect(initial.feverZone).toBe("green");
		expect(initial.criticalChainProgress).toBe(0);
		expect(initial.activeCriticalPath[0]).toBe(1);

		// Settle RootCC cleanly -> progress advances, feverZone stays green, MidCC becomes head of activeCriticalPath
		settled.set(1, {
			name: "RootCC",
			agentId: "RootCC",
			failed: false,
			result: makeSingleResult("RootCC"),
		});
		const afterRoot = recomputeDynamicCriticalChain(plan, settled);
		expect(afterRoot.feverZone).toBe("green");
		expect(afterRoot.criticalChainProgress).toBeGreaterThan(0);
		expect(afterRoot.remainingWeightByIndex[1]).toBe(0);
		expect(afterRoot.activeCriticalPath[0]).toBe(2);

		// Settle optional ProbeA with failure and MidCC with high-request friction -> buffer consumption rises into yellow/red
		settled.set(0, {
			name: "ProbeA",
			agentId: "ProbeA",
			failed: true,
			optional: true,
			errorText: "ProbeA timed out",
		});
		settled.set(2, {
			name: "MidCC",
			agentId: "MidCC",
			failed: true,
			errorText: "MidCC failed",
		});
		const stressed = recomputeDynamicCriticalChain(plan, settled);
		expect(stressed.bufferConsumptionRatio).toBeGreaterThan(0.33);
		expect(["yellow", "red"]).toContain(stressed.feverZone);
		// Because required dependency MidCC (index 2) failed, SinkCC (index 3) is unreachable
		expect(stressed.remainingWeightByIndex[3]).toBe(0);
		expect(stressed.activeCriticalPath).not.toContain(3);
	});

	it("supports dependsOnMode: 'any' for Set-Based OR joins without requiring ? prefixes", () => {
		const items: TaskItem[] = [
			{ name: "ApproachA", agent: "scout", task: "Try A", solutionSpace: "bounded" },
			{ name: "ApproachB", agent: "scout", task: "Try B", solutionSpace: "bounded" },
			{
				name: "JoinWinner",
				agent: "task",
				task: "Synthesize winning approach",
				solutionSpace: "bounded",
				dependsOn: ["ApproachA", "ApproachB"],
				dependsOnMode: "any",
			},
		];
		const plan = validateTaskBatchDag(items);
		expect(typeof plan).toBe("object");
		if (typeof plan === "string") return;
		expect(plan.depsByIndex[2]).toEqual([0, 1]);
		expect(plan.optionalDepsByIndex[2]).toEqual([0, 1]);
	});

	it("dynamically jumps Critical Chain on time overrun (durationMs > d50Ms + float), re-orders Wave 1 dispatch, auto-surges effort, and emits parent RED alert", async () => {
		const agents: AgentDefinition[] = [
			{
				name: "task",
				description: "Worker",
				systemPrompt: "Worker",
				source: "bundled",
			},
			{
				name: "scout",
				description: "Scout",
				systemPrompt: "Scout",
				source: "bundled",
			},
		];
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents,
			projectAgentsDir: null,
		});

		const executionOrder: string[] = [];
		const receivedPrompts = new Map<string, string>();
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async opts => {
			const id = opts.id ?? "unknown";
			executionOrder.push(id);
			receivedPrompts.set(id, opts.context ?? opts.task);
			if (id === "FeedRoot") {
				// Planned d50 = 15_000ms (w=1.0), float = 15_000ms -> actual 67_500ms (+52_500ms overrun!)
				return makeSingleResult(id, { durationMs: 67_500, output: "FeedRoot slow completion" });
			}
			if (id === "CoreRoot") {
				// Planned d50 = 30_000ms (w=2.0), float = 0 -> finishes fast in 12_000ms
				return makeSingleResult(id, { durationMs: 12_000, output: "CoreRoot fast completion" });
			}
			return makeSingleResult(id, { durationMs: 900, output: `${id} done` });
		});

		const session = {
			cwd: "/tmp",
			hasUI: false,
			settings: Settings.isolated({
				"async.enabled": false,
				"task.batch": true,
				"task.maxConcurrency": 1,
				"task.isolation.enabled": false,
			}),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
		} as unknown as ToolSession;

		const tool = await TaskTool.create(session);
		// At t=0:
		// - Branch Core: CoreRoot (w=2.0) -> CoreStep2 (w=2.0) => total 4.0 (Critical Chain, float=0)
		// - Branch Feed: FeedRoot (w=1.0) -> FeedStep2 (w=2.0) => total 3.0 (Feeding, float=1.0)
		// Static priorityOrder in Wave 1 is [CoreStep2, FeedStep2].
		// After Wave 0 settles, FeedRoot took 4500ms (4.5w) while CoreRoot took 800ms (0.8w).
		// Feed branch total becomes 4.5 + 2.0 = 6.5 > Core branch 0.8 + 2.0 = 2.8!
		// Critical Chain JUMPS to FeedStep2, so Wave 1 dispatches FeedStep2 BEFORE CoreStep2!
		const result = await tool.execute("tc-cc-jump", {
			context: "Dynamic CC jumping test",
			tasks: [
				{ name: "FeedRoot", agent: "scout", task: "Feed step 1", solutionSpace: "bounded" },
				{ name: "CoreRoot", agent: "task", task: "Core step 1", solutionSpace: "open" },
				{
					name: "CoreStep2",
					agent: "task",
					task: "Core step 2",
					solutionSpace: "open",
					dependsOn: ["CoreRoot"],
				},
				{
					name: "FeedStep2",
					agent: "task",
					task: "Feed step 2",
					solutionSpace: "open",
					dependsOn: ["FeedRoot"],
				},
			],
		} as TaskParams);

		// Wave 0 runs CoreRoot first (initial critical chain), then FeedRoot.
		// Wave 1 dynamically jumps to FeedStep2 FIRST, before CoreStep2!
		expect(executionOrder).toEqual(["CoreRoot", "FeedRoot", "FeedStep2", "CoreStep2"]);

		// FeedStep2 receives jumped critical-chain telemetry and auto-surge notice
		const feedStep2Prompt = receivedPrompts.get("FeedStep2") ?? "";
		expect(feedStep2Prompt).toContain("CRITICAL-CHAIN (JUMPED, liveFloat=0)");
		expect(feedStep2Prompt).toContain("SURGED: effort=hi");

		// Parent receives explicit Fever Alert with time-based overrun and OR-probe recommendation
		const outText = result.content.find(part => part.type === "text")?.text ?? "";
		expect(outText).toContain("[Critical-Chain Fever Alert: RED");
		expect(outText).toContain("over d50");
		expect(outText).toContain('dependsOnMode: "any"');
	});

	it("dynamically re-orders waiting async jobs via DynamicDagSchedulerGate when a feeding branch overruns d50 under maxConcurrency: 1", async () => {
		const agents: AgentDefinition[] = [
			{
				name: "task",
				description: "Worker",
				systemPrompt: "Worker",
				source: "bundled",
			},
			{
				name: "scout",
				description: "Scout",
				systemPrompt: "Scout",
				source: "bundled",
			},
		];
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents,
			projectAgentsDir: null,
		});

		const executionOrder: string[] = [];
		const receivedPrompts = new Map<string, string>();
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async opts => {
			const id = opts.id ?? "unknown";
			executionOrder.push(id);
			receivedPrompts.set(id, opts.context ?? opts.task);
			await Promise.resolve();
			if (id === "AsyncFeedRoot") {
				return makeSingleResult(id, { durationMs: 67_500, output: "AsyncFeedRoot overrun" });
			}
			if (id === "AsyncCoreRoot") {
				return makeSingleResult(id, { durationMs: 12_000, output: "AsyncCoreRoot fast" });
			}
			return makeSingleResult(id, { durationMs: 900, output: `${id} done` });
		});

		const deliveries: Array<{ jobId: string; text: string }> = [];
		const manager = new AsyncJobManager({
			onJobComplete: (jobId, text) => {
				deliveries.push({ jobId, text });
			},
		});

		try {
			const session = {
				cwd: "/tmp",
				hasUI: false,
				settings: Settings.isolated({
					"async.enabled": true,
					"task.batch": true,
					"task.maxConcurrency": 1,
					"task.isolation.enabled": false,
				}),
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				asyncJobManager: manager,
			} as unknown as ToolSession;

			const tool = await TaskTool.create(session);
			await tool.execute("tc-async-cc-jump", {
				context: "Async dynamic CC jumping",
				tasks: [
					{ name: "AsyncFeedRoot", agent: "scout", task: "Feed 1", solutionSpace: "bounded" },
					{ name: "AsyncCoreRoot", agent: "task", task: "Core 1", solutionSpace: "open" },
					{
						name: "AsyncCoreStep2",
						agent: "task",
						task: "Core 2",
						solutionSpace: "open",
						dependsOn: ["AsyncCoreRoot"],
					},
					{
						name: "AsyncFeedStep2",
						agent: "task",
						task: "Feed 2",
						solutionSpace: "open",
						dependsOn: ["AsyncFeedRoot"],
					},
				],
			} as TaskParams);

			await manager.waitForAll();
			expect(executionOrder).toEqual(["AsyncCoreRoot", "AsyncFeedRoot", "AsyncFeedStep2", "AsyncCoreStep2"]);
			expect(receivedPrompts.get("AsyncFeedStep2") ?? "").toContain("CRITICAL-CHAIN (JUMPED, liveFloat=0)");
			expect(receivedPrompts.get("AsyncFeedStep2") ?? "").toContain("SURGED: effort=hi");
			const lastDelivery = deliveries.at(-1)?.text ?? "";
			expect(lastDelivery).toContain("[Critical-Chain Fever Alert: RED");
		} finally {
			await manager.dispose({ timeoutMs: 1000 });
		}
	});
});
