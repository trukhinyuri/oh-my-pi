import { describe, expect, test } from "bun:test";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { blockerScenarios, type BlockerContract } from "./helpers/blocker-scenarios";
import { runFaultSession } from "./helpers/blocker-session";
import { FaultInjectingToolDecorator, makeFakeTool } from "./helpers/fault-injecting-tool";

// Explicit exception to the static-import convention: K1 is developed on a sibling branch.
// Do not turn import failures into skips: only an absent module may skip the contract tests.
const blockerPath = new URL("../src/tools/blocker.ts", import.meta.url);
const contract: BlockerContract | undefined = (await Bun.file(blockerPath).exists())
	? await import(blockerPath.href)
	: undefined;

describe("fault injection through an AgentSession turn", () => {
	for (const scenario of blockerScenarios) {
		test(`${scenario.id}: the provider sees every injected failure`, async () => {
			const { toolResults } = await runFaultSession(
				FaultInjectingToolDecorator(makeFakeTool(scenario.toolName), scenario.faults),
				scenario.faults.length,
			);
			expect(toolResults).toHaveLength(scenario.faults.length);
			for (const [index, fault] of scenario.faults.entries()) {
				const result = toolResults[index];
				const text = result.content
					.filter(block => block.type === "text")
					.map(block => block.text)
					.join("\n");
				if (fault.type === "json") {
					expect(JSON.parse(text)).toEqual(fault.body);
				} else {
					expect(result.isError).toBe(true);
					if (fault.type === "http")
						expect(result.details).toMatchObject({ status: fault.status, headers: fault.headers ?? {} });
					if (fault.type === "throw") expect(text).toContain(fault.message);
					if (fault.type === "timeout") expect(text).toMatch(/timed out|timeout/i);
					if (fault.type === "exit") expect(result.details).toMatchObject({ exitCode: fault.exitCode });
				}
			}
		});
	}

	test("after the injected failure, the next call reaches the real delegate", async () => {
		const original = makeFakeTool();
		const decorated = FaultInjectingToolDecorator(original, [{ type: "http", status: 503, text: "Unavailable" }]);
		const result = await runFaultSession(decorated, 2);
		expect(result.toolResults.map(value => value.isError)).toEqual([true, false]);
		expect(result.toolResults[1].content).toEqual([{ type: "text", text: "ok" }]);
		expect(original.executeCalls).toBe(1);
	});

	test("a process killed by signal exposes both exit status and signal", async () => {
		const result = await runFaultSession(
			FaultInjectingToolDecorator(makeFakeTool(), [
				{ type: "exit", exitCode: null, signal: "SIGTERM", text: "Process terminated" },
			]),
		);
		expect(result.toolResults[0]).toMatchObject({ isError: true, details: { exitCode: null, signal: "SIGTERM" } });
	});

	test("a cancelled timeout does not consume a fault or execute the delegate", async () => {
		const original = makeFakeTool();
		const decorated = FaultInjectingToolDecorator(original, [{ type: "timeout", afterMs: 2 }]);
		await expect(decorated.execute("cancelled", {}, AbortSignal.abort(new Error("cancelled")))).rejects.toThrow(
			"cancelled",
		);
		await expect(decorated.execute("timeout", {})).rejects.toMatchObject({ name: "TimeoutError" });
		expect(original.executeCalls).toBe(0);
	});

	test("the harness exposes passive context on the next provider request, outside the error body", async () => {
		const tool = makeFakeTool();
		tool.execute = async (_id, _args, _signal, _update, ctx): Promise<AgentToolResult<unknown>> => {
			ctx?.addAdditionalContext?.("Use the local fixture instead.");
			return { content: [{ type: "text", text: "Unavailable" }], isError: true };
		};
		const result = await runFaultSession(tool);
		expect(result.additionalContext.join("\n")).toContain("Use the local fixture instead.");
		expect(result.toolResults[0].content).toEqual([{ type: "text", text: "Unavailable" }]);
	});
});

describe("K1 blocker contract (activates when src/tools/blocker.ts exists)", () => {
	for (const scenario of blockerScenarios) {
		test.skipIf(!contract)(`${scenario.id}: classify and decide whether to hold the session`, async () => {
			const tool = FaultInjectingToolDecorator(makeFakeTool(scenario.toolName), scenario.faults);
			for (const [index] of scenario.faults.entries()) {
				let result: AgentToolResult<unknown> | undefined;
				let error: unknown;
				try {
					result = await tool.execute(`inspect-${index}`, {});
				} catch (caught) {
					error = caught;
				}
				const blocker = contract!.inspectToolBlocker({
					toolName: tool.name,
					isError: error !== undefined || result?.isError === true,
					text: result?.content
						.filter(block => block.type === "text")
						.map(block => block.text)
						.join("\n"),
					details: result?.details,
					error,
				});
				expect(blocker).toMatchObject({ kind: scenario.expected.kind, scope: scenario.expected.scope });
				const decision = contract!.shouldWaitForBlocker(blocker!, { maxDelayMs: 300_000 });
				expect(decision.wait).toBe(scenario.expected.wait);
				// resetAt is a lower bound; the wake carries up to 1 s of jitter so parallel sessions do not retry together.
				if (scenario.expected.delayMs !== undefined) {
					expect(decision.delayMs).toBeGreaterThanOrEqual(scenario.expected.delayMs);
					expect(decision.delayMs).toBeLessThanOrEqual(scenario.expected.delayMs + 1000);
				}
			}
		});

		test.skipIf(!contract)(`${scenario.id}: structured blocker and passive context survive the session`, async () => {
			const result = await runFaultSession(
				FaultInjectingToolDecorator(makeFakeTool(scenario.toolName), scenario.faults),
			);
			expect(result.toolResults[0].details).toMatchObject({
				blocker: { kind: scenario.expected.kind, scope: scenario.expected.scope },
			});
			expect(result.additionalContext.join("\n")).toContain(scenario.expected.kind);
			expect(result.additionalContext.join("\n")).toContain(scenario.expected.scope);
		});
	}
});
