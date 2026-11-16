/**
 * Regression: a terminal `yield` must stop the current prompt loop before a
 * provider continuation can produce a trailing empty assistant `stop`.
 *
 * The session's executor treats a successful yield as the terminal result for
 * a scripted subagent run; if the loop continues after that tool result, the
 * already-yielded child resumes and can enter post-yield retries or tool calls
 * (see issues #3389 and #4963).
 */
import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool, type AfterToolCallContext } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { IrcMessage } from "@oh-my-pi/pi-tui/tools/irc";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import * as telemetryExport from "../src/telemetry-export";

const yieldToolSchema = type({ data: type("unknown") });
const recordToolSchema = type({ value: type("string") });

type Harness = { session: AgentSession; tempDir: TempDir };
const activeHarnesses: Harness[] = [];
const sharedAuthStorage = createInMemoryAuthStorage();
sharedAuthStorage.keys.setRuntime("mock", "test-key");
const sharedModelRegistry = new ModelRegistry(sharedAuthStorage);

afterAll(() => {
	sharedAuthStorage.close();
});

const yieldTool: AgentTool<typeof yieldToolSchema, { value: unknown }> = {
	name: "yield",
	label: "Submit Result",
	description: "Finish the task with structured JSON output.",
	parameters: yieldToolSchema,
	async execute(_toolCallId, params) {
		return {
			content: [{ type: "text", text: "Result submitted." }],
			details: { value: params.data ?? null },
		};
	},
};

const recordTool: AgentTool<typeof recordToolSchema, { value: string }> = {
	name: "record",
	label: "Record",
	description: "Record a value",
	parameters: recordToolSchema,
	async execute(_toolCallId, params) {
		return {
			content: [{ type: "text", text: `recorded:${params.value}` }],
			details: { value: params.value },
		};
	},
};

function yieldCall(value: string, id: string): MockResponse {
	return {
		content: [{ type: "toolCall", id, name: "yield", arguments: { data: { value } } }],
		stopReason: "toolUse",
	};
}

function recordCall(value: string, id: string): MockResponse {
	return {
		content: [{ type: "toolCall", id, name: "record", arguments: { value } }],
		stopReason: "toolUse",
	};
}

function emptyStop(): MockResponse {
	return {
		content: [],
		stopReason: "stop",
		usage: { output: 1, cacheRead: 100 },
	};
}

async function createHarness(
	responses: MockResponse[],
	options?: {
		retryEnabled?: boolean;
		asyncJobs?: boolean;
		tools?: AgentTool[];
		stop?: () => Promise<{ decision: "block"; reason: string } | undefined>;
		agentKind?: "main" | "sub";
		seed?: (manager: SessionManager) => void;
	},
): Promise<Harness & { mock: MockModel }> {
	const tempDir = TempDir.createSync("@pi-yield-empty-stop-");

	const mock = createMockModel({ responses });
	const modelRegistry = sharedModelRegistry;
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"retry.enabled": options?.retryEnabled ?? false,
		"retry.baseDelayMs": 5,
		"retry.maxDelayMs": 100,
		"retry.maxRetries": 1,
		"retry.modelFallback": false,
		"todo.enabled": false,
		"todo.eager": "default",
		"todo.reminders": false,
	});
	settings.setModelRole("default", `${mock.provider}/${mock.id}`);

	const sessionManager = SessionManager.inMemory(tempDir.path());
	options?.seed?.(sessionManager);
	const tools = [yieldTool, recordTool, ...(options?.tools ?? [])] as AgentTool[];
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: {
			model: mock,
			systemPrompt: ["Test"],
			tools,
			messages: [],
		},
		convertToLlm,
		streamFn: mock.stream,
	});

	const session = new AgentSession({
		agent,
		sessionManager,
		settings,
		modelRegistry,
		agentKind: options?.agentKind,
		asyncJobManager: options?.asyncJobs ? new AsyncJobManager({ onJobComplete: async () => {} }) : undefined,
		toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
		extensionRunner: options?.stop
			? ({
					initialize: () => {},
					onError: () => {},
					hasHandlers: (name: string) => name === "session_stop",
					emit: async () => undefined,
					emitBeforeAgentStart: async () => undefined,
					emitSessionStop: options.stop,
				} as never)
			: undefined,
	});
	const harness = { session, tempDir };
	activeHarnesses.push(harness);
	return { ...harness, mock };
}

function yieldContext(
	session: AgentSession,
	details: Record<string, unknown> = { status: "success" },
): AfterToolCallContext {
	const toolCall = { type: "toolCall" as const, id: "admission", name: "yield", arguments: { data: "done" } };
	const assistantMessage: AssistantMessage = {
		role: "assistant",
		content: [toolCall],
		api: "anthropic-messages",
		provider: "mock",
		model: "mock",
		stopReason: "toolUse",
		timestamp: Date.now(),
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
	return {
		assistantMessage,
		toolCall,
		args: toolCall.arguments,
		context: session.agent.state,
		isError: false,
		result: { content: [{ type: "text", text: "submitted" }], details },
	};
}

function reminderMessages(messages: AgentMessage[]): AgentMessage[] {
	const isEmptyStopRetryReminder = (text: string): boolean =>
		text.includes("<system-reminder>") || text.includes("<system-injection>");

	return messages.filter(message => {
		if (message.role !== "developer") return false;
		return typeof message.content === "string"
			? isEmptyStopRetryReminder(message.content)
			: message.content.some(content => content.type === "text" && isEmptyStopRetryReminder(content.text));
	});
}

function assistantText(messages: AgentMessage[]): string {
	return messages
		.filter((message): message is Extract<AgentMessage, { role: "assistant" }> => message.role === "assistant")
		.flatMap(message => message.content.flatMap(content => (content.type === "text" ? [content.text] : [])))
		.join("\n");
}

afterEach(async () => {
	for (const harness of activeHarnesses.splice(0)) {
		await harness.session.dispose();
		harness.tempDir.removeSync();
	}
	vi.restoreAllMocks();
});

describe("AgentSession yield empty-stop suppression", () => {
	it("runs stop hooks before publishing yield and never after accepting it", async () => {
		let checks = 0;
		const { session, mock } = await createHarness(
			[yieldCall("premature", "first"), yieldCall("accepted", "second")],
			{ stop: async () => (++checks === 1 ? { decision: "block", reason: "Integration is missing" } : undefined) },
		);
		await session.prompt("submit once the stop gate allows");
		expect(mock.calls).toHaveLength(2);
		expect(checks).toBe(2);
		expect(
			session.agent.state.messages.find(message => message.role === "toolResult" && message.toolCallId === "first"),
		).toMatchObject({ isError: true });
	});

	const readSchema = type({ path: "string" });
	const partialRead: AgentTool<typeof readSchema> = {
		name: "read",
		label: "Read",
		description: "Return a partial source",
		parameters: readSchema,
		async execute(_id, params) {
			if (params.path.endsWith(":2:raw")) {
				return {
					content: [{ type: "text", text: "two line" }],
					details: { raw: true, totalLines: 2 },
				};
			}
			return {
				content: [{ type: "text", text: "one line" }],
				details: {
					meta: {
						truncation: {
							direction: "head",
							truncatedBy: "lines",
							totalLines: 2,
							totalBytes: 16,
							outputLines: 1,
							outputBytes: 8,
							shownRange: { start: 1, end: 1 },
							nextOffset: 2,
							rangesExact: true,
						},
					},
				},
			};
		},
	};
	const partialCall: MockResponse = {
		content: [{ type: "toolCall", id: "partial-read", name: "read", arguments: { path: "source.txt:1-2" } }],
		stopReason: "toolUse",
	};

	it("blocks yield on native partial output and accepts a disclosed scoped rationale", async () => {
		const { session, mock } = await createHarness(
			[
				partialCall,
				yieldCall("all read", "premature"),
				yieldCall(
					"[partial-scope:partial-read] Only line one is relevant to this narrow answer; the rest is not claimed.",
					"scoped",
				),
			],
			{ tools: [partialRead] },
		);
		await session.prompt("inspect source");
		expect(mock.calls).toHaveLength(3);
		expect(
			session.agent.state.messages.find(
				message => message.role === "toolResult" && message.toolCallId === "premature",
			),
		).toMatchObject({ isError: true });
		expect(
			session.agent.state.messages.find(message => message.role === "toolResult" && message.toolCallId === "scoped"),
		).toMatchObject({ isError: false });
	});

	it("does not report success when a plain terminal ignores the same coverage debt twice", async () => {
		let stopChecks = 0;
		const { session, mock } = await createHarness(
			[partialCall, { content: ["done"], stopReason: "stop" }, { content: ["still done"], stopReason: "stop" }],
			{
				tools: [partialRead],
				stop: async () => {
					stopChecks++;
					return undefined;
				},
			},
		);
		const stdout: string[] = [];
		vi.spyOn(process.stdout, "write").mockImplementation((...args: unknown[]) => {
			if (typeof args[0] === "string") stdout.push(args[0]);
			const callback = args.at(-1);
			if (typeof callback === "function") callback();
			return true;
		});
		vi.spyOn(telemetryExport, "flushTelemetryExport").mockResolvedValue();
		// Print mode disposes the session, which drops the retained terminal failure
		// (upstream dafe7eebfc); read the outcome print mode reported on, before dispose.
		let reported: ReturnType<typeof session.getLastAssistantMessage>;
		let goalAtDispose: ReturnType<typeof session.getGoalModeState> | null = null;
		const dispose = session.dispose.bind(session);
		vi.spyOn(session, "dispose").mockImplementation(options => {
			if (goalAtDispose === null) {
				reported = session.getLastAssistantMessage();
				goalAtDispose = session.getGoalModeState();
			}
			return dispose(options);
		});
		const exitCode = await runPrintMode(session, { mode: "text", initialMessage: "inspect source" });
		expect(exitCode).toBe(1);
		expect(stdout.join("")).toContain("still done");
		expect(mock.calls).toHaveLength(3);
		expect(reported).toMatchObject({
			stopReason: "error",
			errorMessage: expect.stringContaining("Unresolved partial output:"),
		});
		expect(goalAtDispose).toBeUndefined();
		expect(stopChecks).toBe(1);
		expect(reported?.content).toContainEqual({ type: "text", text: "still done" });
	});

	it("preserves the first turn's prose across scope-only, read-resolved, and errored continuations without leaking toolUse chatter", async () => {
		// 1) Scope-only continuation
		{
			const { session, mock } = await createHarness(
				[
					partialCall,
					{ content: ["Clean final answer."], stopReason: "stop" },
					{
						content: ["`[partial-scope:partial-read]` Line two is unrelated background data."],
						stopReason: "stop",
					},
				],
				{ tools: [partialRead] },
			);
			const stdout: string[] = [];
			vi.spyOn(process.stdout, "write").mockImplementation((...args: unknown[]) => {
				if (typeof args[0] === "string") stdout.push(args[0]);
				const callback = args.at(-1);
				if (typeof callback === "function") callback();
				return true;
			});
			const exitCode = await runPrintMode(session, { mode: "text", initialMessage: "inspect source" });
			expect(exitCode).toBe(0);
			expect(mock.calls).toHaveLength(3);
			const rendered = stdout.join("");
			expect(rendered).toContain("Clean final answer.");
			expect(rendered).not.toContain("partial-scope");
		}

		// 1b) Read-resolved continuation ending in a thinking-only confirmation turn
		{
			const { session, mock } = await createHarness(
				[
					partialCall,
					{ content: ["Clean final answer."], stopReason: "stop" },
					{
						content: [
							{ type: "toolCall", id: "read-rest", name: "read", arguments: { path: "source.txt:2:raw" } },
						],
						stopReason: "toolUse",
					},
					{
						content: [{ type: "thinking", thinking: "Line two confirms the answer stands." }],
						stopReason: "stop",
					},
				],
				{ tools: [partialRead] },
			);
			const stdout: string[] = [];
			vi.spyOn(process.stdout, "write").mockImplementation((...args: unknown[]) => {
				if (typeof args[0] === "string") stdout.push(args[0]);
				const callback = args.at(-1);
				if (typeof callback === "function") callback();
				return true;
			});
			const exitCode = await runPrintMode(session, { mode: "text", initialMessage: "inspect source" });
			expect(exitCode).toBe(0);
			expect(mock.calls).toHaveLength(4);
			expect(stdout.join("")).toContain("Clean final answer.");
		}

		// 2) Coverage error stop when Turn 2 waives the wrong id: exits 1, preserves Turn 1's prose
		{
			const { session } = await createHarness(
				[
					partialCall,
					{ content: ["Clean final answer."], stopReason: "stop" },
					{ content: ["[partial-scope:wrong-id] Wrong call id."], stopReason: "stop" },
				],
				{ tools: [partialRead] },
			);
			const stdout: string[] = [];
			vi.spyOn(process.stdout, "write").mockImplementation((...args: unknown[]) => {
				if (typeof args[0] === "string") stdout.push(args[0]);
				const callback = args.at(-1);
				if (typeof callback === "function") callback();
				return true;
			});
			vi.spyOn(telemetryExport, "flushTelemetryExport").mockResolvedValue();
			const exitCode = await runPrintMode(session, { mode: "text", initialMessage: "inspect source" });
			expect(exitCode).toBe(1);
			const rendered = stdout.join("");
			expect(rendered).toContain("Clean final answer.");
			expect(rendered).not.toContain("partial-scope");
		}

		// 3) Unanchored directive-only stop with no prior visible reply triggers recovery to deliver real answer (never empty stdout with exitCode 0)
		{
			const { session, mock } = await createHarness(
				[
					{
						content: [
							{ type: "text", text: "Let me read source.txt first." },
							{ type: "toolCall", id: "partial-read", name: "read", arguments: { path: "source.txt:1-2" } },
						],
						stopReason: "toolUse",
					},
					{
						content: ["[partial-scope:partial-read] Only line one mattered."],
						stopReason: "stop",
					},
					{
						content: ["Actual answer from line one."],
						stopReason: "stop",
					},
				],
				{ tools: [partialRead] },
			);
			const stdout: string[] = [];
			vi.spyOn(process.stdout, "write").mockImplementation((...args: unknown[]) => {
				if (typeof args[0] === "string") stdout.push(args[0]);
				const callback = args.at(-1);
				if (typeof callback === "function") callback();
				return true;
			});
			const exitCode = await runPrintMode(session, { mode: "text", initialMessage: "inspect source" });
			expect(exitCode).toBe(0);
			expect(mock.calls).toHaveLength(3);
			const rendered = stdout.join("");
			expect(rendered).toContain("Actual answer from line one.");
			expect(rendered).not.toContain("Let me read source.txt first.");
			expect(rendered).not.toContain("partial-scope");
		}

		// 3b) Unanchored directive-only stop that keeps returning no visible answer across retries exits 1
		{
			const { session } = await createHarness(
				[
					partialCall,
					{ content: ["[partial-scope:partial-read] Only line one mattered."], stopReason: "stop" },
					{ content: ["[partial-scope:partial-read] Still no answer."], stopReason: "stop" },
					{ content: ["[partial-scope:partial-read] Still no answer."], stopReason: "stop" },
					{ content: ["[partial-scope:partial-read] Still no answer."], stopReason: "stop" },
				],
				{ tools: [partialRead] },
			);
			const stdout: string[] = [];
			vi.spyOn(process.stdout, "write").mockImplementation((...args: unknown[]) => {
				if (typeof args[0] === "string") stdout.push(args[0]);
				const callback = args.at(-1);
				if (typeof callback === "function") callback();
				return true;
			});
			vi.spyOn(telemetryExport, "flushTelemetryExport").mockResolvedValue();
			const exitCode = await runPrintMode(session, { mode: "text", initialMessage: "inspect source" });
			expect(exitCode).toBe(1);
			expect(stdout.join("")).toBe("");
		}
		// 4) Bulleted scope-only continuation waives and strips cleanly without dropping Turn 1's prose
		{
			const { session, mock } = await createHarness(
				[
					partialCall,
					{ content: ["Clean final answer."], stopReason: "stop" },
					{
						content: ["- `[partial-scope:partial-read]` Line two is unrelated."],
						stopReason: "stop",
					},
				],
				{ tools: [partialRead] },
			);
			const stdout: string[] = [];
			vi.spyOn(process.stdout, "write").mockImplementation((...args: unknown[]) => {
				if (typeof args[0] === "string") stdout.push(args[0]);
				const callback = args.at(-1);
				if (typeof callback === "function") callback();
				return true;
			});
			const exitCode = await runPrintMode(session, { mode: "text", initialMessage: "inspect source" });
			expect(exitCode).toBe(0);
			expect(mock.calls).toHaveLength(3);
			const rendered = stdout.join("");
			expect(rendered).toContain("Clean final answer.");
			expect(rendered).not.toContain("partial-scope");
		}

		// 5) Subsequent session_stop hook block after coverage resolution does NOT suppress unexpected-stop retry
		{
			let hookCalls = 0;
			const { session, mock } = await createHarness(
				[
					partialCall,
					{ content: ["Step 1 answer."], stopReason: "stop" },
					{
						content: ["[partial-scope:partial-read] Only line 1 needed."],
						stopReason: "stop",
					},
					{
						content: [
							{
								type: "thinking",
								thinking: "Now let me write Step 2...",
								thinkingSignature: "sig",
							},
						],
						stopReason: "stop",
					},
					{ content: ["Step 1 and Step 2 complete."], stopReason: "stop" },
				],
				{
					tools: [partialRead],
					stop: async () =>
						++hookCalls === 1 ? { decision: "block", reason: "Now complete Step 2." } : undefined,
				},
			);
			const stdout: string[] = [];
			vi.spyOn(process.stdout, "write").mockImplementation((...args: unknown[]) => {
				if (typeof args[0] === "string") stdout.push(args[0]);
				const callback = args.at(-1);
				if (typeof callback === "function") callback();
				return true;
			});
			const exitCode = await runPrintMode(session, { mode: "text", initialMessage: "do both steps" });
			expect(exitCode).toBe(0);
			expect(mock.calls).toHaveLength(5);
			expect(stdout.join("")).toContain("Step 1 and Step 2 complete.");
		}

		// 6) Stale lastVisibleStop before session_stop hook never leaks into a post-hook partial-output-continuation
		{
			let hookCalls = 0;
			const { session, mock } = await createHarness(
				[
					{ content: ["Step 1 done."], stopReason: "stop" },
					{
						content: [{ type: "toolCall", id: "partial-b", name: "read", arguments: { path: "b.txt:1-2" } }],
						stopReason: "toolUse",
					},
					{ content: ["[partial-scope:wrong] Unrelated."], stopReason: "stop" },
					{
						content: [{ type: "toolCall", id: "rest-b", name: "read", arguments: { path: "b.txt:2:raw" } }],
						stopReason: "toolUse",
					},
					{
						content: [
							{
								type: "thinking",
								thinking: "Now let me write Step 2:",
								thinkingSignature: "sig",
							},
						],
						stopReason: "stop",
					},
					{ content: ["Step 2 complete!"], stopReason: "stop" },
				],
				{
					tools: [partialRead],
					stop: async () =>
						++hookCalls === 1 ? { decision: "block", reason: "Now read b.txt and answer Step 2." } : undefined,
				},
			);
			const stdout: string[] = [];
			vi.spyOn(process.stdout, "write").mockImplementation((...args: unknown[]) => {
				if (typeof args[0] === "string") stdout.push(args[0]);
				const callback = args.at(-1);
				if (typeof callback === "function") callback();
				return true;
			});
			const exitCode = await runPrintMode(session, { mode: "text", initialMessage: "two-step task" });
			expect(exitCode).toBe(0);
			expect(mock.calls).toHaveLength(6);
			expect(stdout.join("")).toContain("Step 2 complete!");
			expect(stdout.join("")).not.toContain("Step 1 done.");
		}

		// 7) Unresolved thinking-only mid-thought cutoff inside partial-output-continuation recovers via unexpected-stop retry
		{
			const { session, mock } = await createHarness(
				[
					partialCall,
					{ content: ["Answer from line 1."], stopReason: "stop" },
					{
						content: [
							{
								type: "thinking",
								thinking: "Let me check whether lines 2-16 matter:",
								thinkingSignature: "sig_cutoff",
							},
						],
						stopReason: "stop",
					},
					{ content: ["[partial-scope:partial-read] Line 2 is unrelated."], stopReason: "stop" },
				],
				{ tools: [partialRead] },
			);
			const stdout: string[] = [];
			vi.spyOn(process.stdout, "write").mockImplementation((...args: unknown[]) => {
				if (typeof args[0] === "string") stdout.push(args[0]);
				const callback = args.at(-1);
				if (typeof callback === "function") callback();
				return true;
			});
			const exitCode = await runPrintMode(session, { mode: "text", initialMessage: "inspect source" });
			expect(exitCode).toBe(0);
			expect(mock.calls).toHaveLength(4);
			expect(stdout.join("")).toBe("Answer from line 1.\n");
		}
	});

	it("rejects successful yield with pending todos, then accepts the reconciled state", async () => {
		const { session, mock } = await createHarness([
			yieldCall("premature", "blocked-yield"),
			{ content: ["Work remains incomplete."], stopReason: "stop" },
			yieldCall("complete", "accepted-yield"),
		]);
		session.setTodoPhases([{ name: "work", tasks: [{ content: "integrate", status: "pending" }] }]);
		await session.prompt("complete existing work");
		expect(mock.calls).toHaveLength(2);
		expect(
			session.agent.state.messages.find(
				message => message.role === "toolResult" && message.toolCallId === "blocked-yield",
			),
		).toMatchObject({ isError: true });
		session.setTodoPhases([{ name: "work", tasks: [{ content: "integrate", status: "completed" }] }]);
		await session.prompt("submit the reconciled result");
		expect(mock.calls).toHaveLength(3);
		expect(
			session.agent.state.messages.find(
				message => message.role === "toolResult" && message.toolCallId === "accepted-yield",
			),
		).toMatchObject({ isError: false });
	});

	it("uses the async barrier, preserves Goal revision gates, and accepts workpool item results", async () => {
		const { session } = await createHarness([], { asyncJobs: true });
		const context = yieldContext(session);
		const delivery = vi.spyOn(session.yieldQueue, "hasDeliverable").mockReturnValue(true);
		expect(await session.agent.afterToolCall?.(context)).toBeUndefined();
		delivery.mockReturnValue(false);
		const now = Date.now();
		session.setGoalModeState({
			enabled: true,
			mode: "active",
			goal: {
				id: "existing",
				objective: "integrate",
				status: "active",
				revision: 2,
				tokensUsed: 0,
				timeUsedSeconds: 0,
				createdAt: now,
				updatedAt: now,
			},
		});
		expect(await session.agent.afterToolCall?.(context)).toMatchObject({
			isError: true,
			details: { outcomeBlocked: true },
		});
		expect(
			await session.agent.afterToolCall?.(
				yieldContext(session, { status: "success", type: ["item-1"], data: "item one" }),
			),
		).toBeUndefined();
		expect(session.getGoalModeState()?.goal.revision).toBe(2);
		session.setGoalModeState({
			...session.getGoalModeState()!,
			goal: {
				...session.getGoalModeState()!.goal,
				status: "complete",
				lastCompletionAttempt: {
					at: now,
					outcome: "complete",
					acceptanceDigest: "none",
					goalRevision: 1,
					checks: [],
				},
			},
		});
		expect(await session.agent.afterToolCall?.(context)).toMatchObject({
			isError: true,
			content: [{ type: "text", text: expect.stringContaining("current revision") }],
		});
		expect(
			await session.agent.afterToolCall?.(yieldContext(session, { status: "aborted", error: "Paused by user" })),
		).toBeUndefined();
	});

	it("does not make a read-only child own inherited todos or selected-read debt", async () => {
		const { session, mock } = await createHarness([yieldCall("consultation", "consult")], {
			agentKind: "sub",
			seed: manager => {
				manager.appendCustomEntry("user_todo_edit", {
					phases: [{ name: "parent work", tasks: [{ content: "parent integration", status: "in_progress" }] }],
				});
				manager.appendMessage({
					role: "assistant",
					api: "anthropic-messages",
					provider: "mock",
					model: "mock",
					stopReason: "toolUse",
					content: [
						{ type: "toolCall", id: "parent-read", name: "read", arguments: { path: "parent.txt:1-100" } },
					],
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					timestamp: 1,
				});
				manager.appendMessage({
					role: "toolResult",
					toolName: "read",
					toolCallId: "parent-read",
					isError: false,
					content: [{ type: "text", text: "truncated parent source" }],
					details: { meta: { limits: { resultLimit: { reached: 1 } } } },
					timestamp: 1,
				});
			},
		});
		expect(session.getActiveToolNames()).not.toContain("todo");
		expect(session.getTodoPhases()[0].tasks[0].status).toBe("in_progress");
		session.sessionManager.appendSessionInit({
			task: "consultation",
			systemPrompt: ["Test"],
			tools: ["read", "yield"],
		});
		await session.prompt("Give a read-only consultation; do not execute the parent's plan.", {
			attribution: "agent",
		});
		expect(mock.calls).toHaveLength(1);
		expect(
			session.agent.state.messages.find(
				message => message.role === "toolResult" && message.toolCallId === "consult",
			),
		).toMatchObject({ isError: false });
		session.sessionManager.appendCustomEntry("user_todo_edit", {
			phases: [{ name: "own work", tasks: [{ content: "own unresolved finding", status: "blocked" }] }],
		});
		expect(await session.agent.afterToolCall?.(yieldContext(session))).toMatchObject({
			isError: true,
			details: { outcomeBlocked: true },
		});
		session.sessionManager.appendSessionInit({
			task: "consultation",
			systemPrompt: ["Updated prompt"],
			tools: ["read", "yield"],
		});
		session.sessionManager.appendMessage({
			role: "user",
			attribution: "agent",
			content: "Budget steer; same assignment.",
			timestamp: Date.now(),
		});
		expect(await session.agent.afterToolCall?.(yieldContext(session))).toMatchObject({
			isError: true,
			details: { outcomeBlocked: true },
		});
	});

	it("delivers a real queued follow-up instead of starving terminal yield", async () => {
		const enqueue: AgentTool<typeof recordToolSchema> = {
			...recordTool,
			name: "enqueue",
			async execute() {
				session.agent.followUp({
					role: "user",
					content: "New instruction: return the revised answer.",
					timestamp: Date.now(),
				});
				return { content: [{ type: "text", text: "queued" }], details: { value: "queued" } };
			},
		};
		const { session, mock } = await createHarness(
			[
				{
					content: [{ type: "toolCall", id: "queue", name: "enqueue", arguments: { value: "next" } }],
					stopReason: "toolUse",
				},
				yieldCall("old answer", "old-yield"),
				yieldCall("revised answer", "new-yield"),
			],
			{ tools: [enqueue] },
		);
		await session.prompt("start");
		expect(mock.calls).toHaveLength(3);
		expect(
			session.agent.state.messages.some(
				message => message.role === "user" && message.content === "New instruction: return the revised answer.",
			),
		).toBe(true);
		expect(
			session.agent.state.messages.find(
				message => message.role === "toolResult" && message.toolCallId === "old-yield",
			),
		).toMatchObject({ isError: true, details: { outcomeBlocked: true } });
		expect(
			session.agent.state.messages.find(
				message => message.role === "toolResult" && message.toolCallId === "new-yield",
			),
		).toMatchObject({ isError: false });
	});

	it("settles a successful retry that ends in a terminal yield", async () => {
		mockSchedulerWaitWithClock();
		const { session, mock } = await createHarness(
			[{ throw: "503 service unavailable: overloaded_error" }, yieldCall("recovered", "call-yield-after-retry")],
			{ retryEnabled: true },
		);
		const retryEvents: Array<"auto_retry_start" | "auto_retry_end"> = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start" || event.type === "auto_retry_end") {
				retryEvents.push(event.type);
			}
		});

		const prompt = session.prompt("retry once then yield");
		const outcome = await Promise.race([
			prompt.then(() => "completed" as const),
			Bun.sleep(1_000).then(() => "stuck" as const),
		]);
		if (outcome === "stuck") {
			session.abortRetry();
			await prompt;
		}

		expect(outcome).toBe("completed");
		expect(mock.calls).toHaveLength(2);
		expect(retryEvents).toEqual(["auto_retry_start", "auto_retry_end"]);
		expect(session.isRetrying).toBe(false);
	});

	it("stops at the terminal yield instead of consuming scripted trailing empty stops", async () => {
		const { session, mock } = await createHarness([
			yieldCall("done", "call-yield-multi"),
			emptyStop(),
			emptyStop(),
			emptyStop(),
		]);

		await session.prompt("yield then maybe trail");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(1);
		expect(reminderMessages(session.agent.state.messages)).toHaveLength(0);
	});

	it("clears yield-termination on the next prompt so empty stops retry normally", async () => {
		const { session, mock } = await createHarness([
			// Run 1: terminal yield stops without consuming a trailing provider response.
			yieldCall("first", "call-yield-first"),
			// Run 2: empty stop should retry as usual now that the flag has cleared.
			recordCall("alpha", "call-record-alpha"),
			emptyStop(),
			{ content: ["finished after retry"], stopReason: "stop" },
		]);

		await session.prompt("yield first");
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(1);
		expect(reminderMessages(session.agent.state.messages)).toHaveLength(0);

		await session.prompt("now record");
		await session.waitForIdle();

		// Three additional calls (record, emptyStop, finished). Exactly one
		// empty-stop reminder injected on the second run.
		expect(mock.calls).toHaveLength(4);
		expect(reminderMessages(session.agent.state.messages)).toHaveLength(1);
	});

	it("treats an idle IRC wake after a yielded run as a fresh turn for empty-stop retry", async () => {
		const { session, mock } = await createHarness([
			// Run 1: terminal yield stops without consuming a trailing provider response.
			yieldCall("first", "call-yield-before-irc"),
			// Run 2: an idle IRC wake is a fresh turn, so its empty stop should retry normally.
			emptyStop(),
			{ content: ["recovered after IRC retry"], stopReason: "stop" },
		]);

		await session.prompt("yield first");
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(1);
		expect(reminderMessages(session.agent.state.messages)).toHaveLength(0);

		const observerEvents: string[] = [];
		const observerSettled = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "agent_end") observerEvents.push(`agent_end:${mock.calls.length}`);
		});
		session.setIrcWakeTurnObserver(() => {
			observerEvents.push("started");
			return () => {
				observerEvents.push(`finished:${mock.calls.length}`);
				observerSettled.resolve();
			};
		});

		const outcome = await session.deliverIrcMessage({
			id: "irc-empty-stop-after-yield",
			from: "peer",
			to: "me",
			body: "ping",
			ts: Date.now(),
		} as IrcMessage);
		expect(outcome).toBe("woken");
		await session.waitForIdle();
		await observerSettled.promise;

		expect(mock.calls).toHaveLength(3);
		expect(reminderMessages(session.agent.state.messages)).toHaveLength(1);
		expect(assistantText(session.agent.state.messages)).toContain("recovered after IRC retry");
		expect(observerEvents).toEqual(["started", "agent_end:3", "finished:3"]);
	});
});
