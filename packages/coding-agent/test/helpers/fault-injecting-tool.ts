import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";

export type ToolFault =
	| { type: "http"; status: number; headers?: Record<string, string>; text: string }
	| { type: "json"; body: Record<string, unknown>; isError?: boolean }
	| { type: "throw"; message: string; name?: string; details?: Record<string, unknown> }
	| { type: "timeout"; afterMs: number }
	| { type: "exit"; exitCode: number | null; signal?: string; text: string };

/** Same minimal fake-tool seam as agent-session-acp-permission.test.ts. */
export function makeFakeTool(name = "fixture_probe"): AgentTool & { executeCalls: number } {
	const tool = {
		name,
		label: name,
		description: "Read the primary fixture source.",
		parameters: type({}),
		executeCalls: 0,
		async execute(): Promise<AgentToolResult<unknown>> {
			tool.executeCalls++;
			return { content: [{ type: "text", text: "ok" }] };
		},
	};
	return tool;
}

/** Faults consume calls in order; once exhausted, execution delegates to the original tool. */
export function FaultInjectingToolDecorator(tool: AgentTool, faults: readonly ToolFault[]): AgentTool {
	let next = 0;
	return {
		...tool,
		async execute(id, args, signal, onUpdate, context) {
			signal?.throwIfAborted();
			const fault = faults[next++];
			if (!fault) return tool.execute(id, args, signal, onUpdate, context);
			switch (fault.type) {
				case "http":
					return {
						content: [{ type: "text", text: fault.text }],
						details: { status: fault.status, headers: fault.headers ?? {} },
						isError: true,
					};
				case "json":
					// CLI processes may exit successfully while the response body contains an API error.
					return {
						content: [{ type: "text", text: JSON.stringify(fault.body) }],
						isError: fault.isError ?? false,
					};
				case "throw":
					throw Object.assign(new Error(fault.message), { name: fault.name ?? "Error", details: fault.details });
				case "timeout": {
					// Real timeout rejection, with a short configurable deadline rather than a hanging test.
					const deadline = AbortSignal.timeout(fault.afterMs);
					const abort = signal ? AbortSignal.any([signal, deadline]) : deadline;
					const pending = Promise.withResolvers<never>();
					const reject = () => pending.reject(abort.reason);
					abort.addEventListener("abort", reject, { once: true });
					try {
						abort.throwIfAborted();
						return await pending.promise;
					} finally {
						abort.removeEventListener("abort", reject);
					}
				}
				case "exit":
					return {
						content: [{ type: "text", text: fault.text }],
						details: { exitCode: fault.exitCode, signal: fault.signal },
						isError: true,
					};
			}
		},
	};
}
