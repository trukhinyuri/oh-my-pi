import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import {
	DynamicDagSchedulerGate,
	recomputeDynamicCriticalChain,
	validateTaskBatchDag,
	type UpstreamDependencyRecord,
} from "@oh-my-pi/pi-coding-agent/task/dag-scheduler";
import * as discovery from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as executor from "@oh-my-pi/pi-coding-agent/task/executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { SingleResult, TaskItem } from "@oh-my-pi/pi-tui/tools/task";

function result(id: string, index = 0): SingleResult {
	return {
		id,
		index,
		agent: "task",
		agentSource: "bundled",
		task: id,
		assignment: id,
		exitCode: 0,
		output: `Result from ${id}`,
		stderr: "",
		truncated: false,
		durationMs: 5,
		tokens: 0,
		requests: 1,
	};
}

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
});
afterEach(() => {
	vi.restoreAllMocks();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

// The real timer is solely a failure watchdog around TaskTool's filesystem-backed
// artifact allocation, which cannot be driven by fake timers. Ordering depends on
// explicit promises; successful runs do not wait for this timer.
async function mustStart(started: Promise<void>): Promise<void> {
	const deadline = Promise.withResolvers<never>();
	const timer = setTimeout(() => deadline.reject(new Error("ready child stayed behind unrelated root")), 2000);
	try {
		await Promise.race([started, deadline.promise]);
	} finally {
		clearTimeout(timer);
	}
}

describe("task launch latency invariants", () => {
	it("starts a sync dependent while its unrelated sibling remains pending, without exceeding the cap", async () => {
		vi.spyOn(discovery, "discoverAgents").mockResolvedValue({
			agents: [
				{
					name: "task",
					description: "test",
					systemPrompt: "test",
					source: "bundled",
				},
			],
			projectAgentsDir: null,
		});
		const slow = Promise.withResolvers<void>();
		const fast = Promise.withResolvers<void>();
		const bothRoots = Promise.withResolvers<void>();
		const childStarted = Promise.withResolvers<void>();
		const order: string[] = [];
		let active = 0;
		let peak = 0;
		let roots = 0;
		let childContext: string | undefined;
		vi.spyOn(executor, "runSubprocess").mockImplementation(async options => {
			const id = options.id!;
			order.push(id);
			active++;
			peak = Math.max(peak, active);
			try {
				if (id === "Slow" || id === "Fast") {
					if (++roots === 2) bothRoots.resolve();
					await (id === "Slow" ? slow.promise : fast.promise);
				} else {
					childContext = options.context;
					childStarted.resolve();
				}
				return result(id, options.index);
			} finally {
				active--;
			}
		});
		const session = {
			cwd: "/tmp",
			hasUI: false,
			settings: Settings.isolated({
				"async.enabled": false,
				"task.batch": true,
				"task.maxConcurrency": 2,
				"task.isolation.enabled": false,
			}),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
		} as unknown as ToolSession;
		const tool = await TaskTool.create(session);
		const run = tool.execute("dependency-ready", {
			context: "independent branches",
			tasks: [
				{ name: "Slow", agent: "task", task: "Slow unrelated root", solutionSpace: "bounded" },
				{ name: "Fast", agent: "task", task: "Fast prerequisite", solutionSpace: "bounded" },
				{ name: "Child", agent: "task", task: "Use fast result", solutionSpace: "bounded", dependsOn: ["Fast"] },
			],
		});
		try {
			await mustStart(bothRoots.promise);
			fast.resolve();
			await mustStart(childStarted.promise);
			expect(order).toHaveLength(3);
			expect(childContext).toContain("Result from Fast");
			expect(childContext).not.toContain("Result from Slow");
			expect(peak).toBeLessThanOrEqual(2);
		} finally {
			fast.resolve();
			slow.resolve();
			await run;
		}
		const payload = await run;
		expect(payload.details?.results.map(item => item.id)).toEqual(["Slow", "Fast", "Child"]);
	});

	it("preserves grant priority and complete state, then refreshes state after settlement", async () => {
		const count = 128;
		const items: TaskItem[] = [
			{ name: "Root", task: "root", solutionSpace: "bounded" },
			...Array.from({ length: count + 1 }, (_, i) => ({
				name: `Child${i}`,
				task: "child",
				solutionSpace: "bounded" as const,
				dependsOn: ["Root"],
			})),
		];
		const plan = validateTaskBatchDag(items);
		if (typeof plan === "string") throw new Error(plan);
		const record: UpstreamDependencyRecord = { name: "Root", agentId: "Root", failed: false, result: result("Root") };
		const settled = new Map([[0, record]]);
		const expected = recomputeDynamicCriticalChain(plan, settled);
		const gate = new DynamicDagSchedulerGate(plan, () => count);
		gate.recordSettled(0, record);
		const order: number[] = [];
		const grants = await Promise.all(
			Array.from({ length: count }, (_, i) =>
				gate.acquire(i + 1).then(grant => {
					order.push(i + 1);
					return grant;
				}),
			),
		);
		expect(order).toEqual(expected.activeCriticalPath.slice(0, count));
		for (const grant of grants) {
			expect(grant).not.toBe("aborted");
			if (grant !== "aborted") expect(grant.state).toEqual(expected);
		}
		const next = gate.acquire(count + 1);
		gate.release(1, { name: "Child0", agentId: "Child0", failed: false, result: result("Child0", 1) });
		const updated = await next;
		if (updated === "aborted") throw new Error("unexpected cancellation");
		expect(updated.state.activeCriticalPath).not.toContain(1);
	});
});
