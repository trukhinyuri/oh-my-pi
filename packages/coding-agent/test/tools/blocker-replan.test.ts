import { describe, expect, it } from "bun:test";
import type { AgentMessage, AgentTool } from "@oh-my-pi/pi-agent-core";
import type { TodoPhase, TodoStatus } from "@oh-my-pi/pi-tui/tools/todo";
import {
	type BatchSibling,
	type BlockerRecord,
	inspectToolBlocker,
	isCriticalPathCall,
	planBlockerResponse,
	planDeliveredBlockers,
	TASK_QUESTION_BUDGET,
	taskQuestionsLeft,
} from "../../src/tools/blocker";

const now = 1_800_000_000_000;
const policy = { maxDelayMs: 300_000, now };
const ask = [{ name: "ask" }] as AgentTool[];

function phase(name: string, ...tasks: Array<[content: string, status: TodoStatus]>): TodoPhase {
	return { name, tasks: tasks.map(([content, status]) => ({ content, status })) };
}

function askCall(id: string, questions: number): AgentMessage {
	// One named field per question, plus an unnamed control that asks nothing.
	const fields = Array.from(
		{ length: questions },
		(_, index) => `<label>Which ${index}? <input type="text" name="q${index}"></label>`,
	);
	const html = `<form><p>Context</p>${fields.join("")}<input type="text"></form>`;
	return {
		role: "assistant",
		content: [{ type: "toolCall", id, name: "ask", arguments: { html } }],
	} as never;
}

function toolResult(toolCallId: string, isError: boolean): AgentMessage {
	return { role: "toolResult", toolCallId, toolName: "ask", content: [], isError, timestamp: now } as never;
}

function user(steering?: boolean): AgentMessage {
	return { role: "user", content: "task", timestamp: now, ...(steering ? { steering } : {}) };
}

function signInRequired(overrides: Partial<BlockerRecord> = {}): BlockerRecord {
	return { ...inspectToolBlocker({ toolName: "fetch", isError: true, details: { status: 401 } })!, ...overrides };
}

describe("critical path of a blocked call", () => {
	const wave = (link: TodoStatus, other: TodoStatus) =>
		phase("Causes found", ["◆ Reproduce the 429 → status line", link], ["Read the retry docs → quote", other]);
	const flat = phase("Fix", ["Patch the parser → test passes", "in_progress"], ["Update docs → diff", "pending"]);
	const later = phase("Build", ["Write the fix → test green", "in_progress"]);

	it.each([
		["the ◆ link is in progress", [wave("in_progress", "pending")], true],
		["work in progress has slack while the ◆ link waits", [wave("pending", "in_progress")], false],
		["nothing is in progress", [wave("pending", "pending")], true],
		["work in a later phase gives a pending ◆ link no slack", [wave("pending", "pending"), later], true],
		["the ◆ link is closed, so the rest of its phase gates the plan", [wave("completed", "in_progress")], true],
		["a flat list marks no ◆ link", [flat], true],
		[
			"only the earliest open phase names the link",
			[
				phase("Ground", ["Measure memory → eval number", "in_progress"]),
				phase("Build", ["◆ Write the fix → test green", "pending"], ["Write docs → diff", "pending"]),
			],
			true,
		],
		[
			"a closed earlier phase passes the focus on",
			[phase("Ground", ["◆ Measure → number", "completed"]), wave("pending", "in_progress")],
			false,
		],
		["no todo item is open", [phase("Ship", ["◆ Release → tag", "completed"], ["Notes → diff", "abandoned"])], true],
		["there is no todo list", [], true],
	] as const)("decides from the plan when the turn waits on the call alone and %s", (_label, phases, critical) => {
		expect(isCriticalPathCall({ phases, siblings: [] })).toBe(critical);
		// Housekeeping calls and calls that already failed leave the turn waiting on this call alone.
		const idle: BatchSibling[] = [{ name: "todo" }, { name: "think", failed: false }, { name: "read", failed: true }];
		expect(isCriticalPathCall({ phases, siblings: idle })).toBe(critical);
	});

	it.each([
		["no todo list", []],
		["a ◆ link in progress", [wave("in_progress", "pending")]],
		["a flat list", [flat]],
	] as const)(
		"leaves the call off the critical path while a sibling still carries work, with %s",
		(_label, phases) => {
			expect(isCriticalPathCall({ phases, siblings: [{ name: "fetch" }] })).toBe(false);
			expect(isCriticalPathCall({ phases, siblings: [{ name: "fetch", failed: false }] })).toBe(false);
			expect(isCriticalPathCall({ phases, siblings: [{ name: "bash", failed: true }, { name: "fetch" }] })).toBe(
				false,
			);
		},
	);

	it("puts the last call of a failing batch on the critical path", () => {
		// The first call to settle still sees its sibling running; the last sees it failed.
		expect(isCriticalPathCall({ phases: [], siblings: [{ name: "bash" }] })).toBe(false);
		expect(isCriticalPathCall({ phases: [], siblings: [{ name: "bash", failed: true }] })).toBe(true);
	});

	it.each(["todo", "think", "retain", "learn"])("does not count a %s call as independent work", name => {
		expect(isCriticalPathCall({ phases: [], siblings: [{ name }] })).toBe(true);
	});
});

describe("question budget of a task", () => {
	it("has no questions without the ask tool", () => {
		expect(taskQuestionsLeft({ messages: [user()] })).toBe(0);
		expect(taskQuestionsLeft({ messages: [user()], tools: [{ name: "read" }] as AgentTool[] })).toBe(0);
		expect(taskQuestionsLeft({ messages: [user()], tools: ask })).toBe(TASK_QUESTION_BUDGET);
	});

	it("counts every question asked since the prompt that opened the run, batched or not", () => {
		const answer = { role: "assistant", content: [{ type: "text", text: "Done." }] } as never;
		const messages = [user(), askCall("old", 3), toolResult("old", false), answer, user(), askCall("a", 1)];
		expect(taskQuestionsLeft({ messages, tools: ask })).toBe(2);
		messages.push(toolResult("a", false), user(true), askCall("b", 2), toolResult("b", false));
		expect(taskQuestionsLeft({ messages, tools: ask })).toBe(0);
		messages.push(askCall("c", 1));
		expect(taskQuestionsLeft({ messages, tools: ask })).toBe(0);
	});

	it("counts an ask recorded before the form tool by its questions, and a form without named fields as one", () => {
		const legacy = {
			role: "assistant",
			content: [{ type: "toolCall", id: "legacy", name: "ask", arguments: { questions: [{}, {}] } }],
		} as never;
		const unnamed = {
			role: "assistant",
			content: [{ type: "toolCall", id: "unnamed", name: "ask", arguments: { html: "<form><p>Hi</p></form>" } }],
		} as never;
		expect(taskQuestionsLeft({ messages: [user(), legacy], tools: ask })).toBe(TASK_QUESTION_BUDGET - 2);
		expect(taskQuestionsLeft({ messages: [user(), unnamed], tools: ask })).toBe(TASK_QUESTION_BUDGET - 1);
	});

	it("keeps the budget across an aside delivered between a tool batch and the next model call", () => {
		// Asides carry no steering flag; their place inside the run keeps them from opening a task.
		const messages = [user(), askCall("a", 1), toolResult("a", false), user(), askCall("b", 1)];
		expect(taskQuestionsLeft({ messages, tools: ask })).toBe(1);
	});

	it("keeps the budget across a steer that lands after the run's last answer", () => {
		const answer = { role: "assistant", content: [{ type: "text", text: "Done." }] } as never;
		const messages = [user(), askCall("a", 2), toolResult("a", false), answer, user(true), askCall("b", 1)];
		expect(taskQuestionsLeft({ messages, tools: ask })).toBe(0);
	});

	it("does not spend the budget on an ask that failed", () => {
		const messages = [user(), askCall("failed", 2), toolResult("failed", true), askCall("ok", 1)];
		expect(taskQuestionsLeft({ messages, tools: ask })).toBe(2);
	});

	it("counts from the start of a session that no typed prompt opened", () => {
		expect(taskQuestionsLeft({ messages: [askCall("a", 2), toolResult("a", false)], tools: ask })).toBe(1);
	});
});

describe("blockers of a background delivery", () => {
	const rateLimited = () =>
		inspectToolBlocker({
			toolName: "bash",
			isError: true,
			details: { status: 429, headers: { "retry-after": "1552" } },
		})!;

	it.each([
		["it is the only job of the delivery", [], true],
		["another job completed cleanly", [{ type: "bash", status: "completed" }], false],
		["another job failed", [{ type: "task", status: "failed" }], true],
		[
			"another job completed with a blocker of its own",
			[{ type: "bash", status: "completed", blocker: rateLimited() }],
			true,
		],
		["another job reports no status", [{ type: "bash" }], true],
	] as const)("puts a blocked job on the critical path when %s", (_label, others, critical) => {
		const quiet = { type: "task", status: "completed" };
		const jobs: Array<{ type?: string; status?: string; blocker?: BlockerRecord }> = [
			{ type: "bash", status: "failed", blocker: rateLimited() },
			...others,
		];
		const planned = planDeliveredBlockers(jobs, { ...policy, phases: [], questionsLeft: 3 });
		expect(planned[0]?.blocker).toMatchObject({
			criticalPath: critical,
			replanTriggered: critical,
			questionsLeft: 3,
		});
		// Jobs without a blocker pass through untouched.
		expect(planDeliveredBlockers([quiet], { ...policy, phases: [], questionsLeft: 3 })[0]).toBe(quiet);
	});
});

describe("re-planning a recorded blocker", () => {
	it("re-plans a critical-path blocker without a short wait and keeps asking the human as a route", () => {
		expect(planBlockerResponse(signInRequired(), { ...policy, criticalPath: true, questionsLeft: 2 })).toMatchObject({
			kind: "auth_required",
			wait: false,
			criticalPath: true,
			replanTriggered: true,
			questionsLeft: 2,
			alternatives: ["authenticated route", "other authorized credential", "ask human"],
		});
	});

	it("turns asking into a final report once no question remains or the call is off the critical path", () => {
		const report = ["authenticated route", "other authorized credential", "report to human in the final answer"];
		expect(planBlockerResponse(signInRequired(), { ...policy, criticalPath: true, questionsLeft: 0 })).toMatchObject({
			replanTriggered: true,
			questionsLeft: 0,
			alternatives: report,
		});
		expect(planBlockerResponse(signInRequired(), { ...policy, criticalPath: false, questionsLeft: 3 })).toMatchObject(
			{
				criticalPath: false,
				replanTriggered: false,
				alternatives: report,
			},
		);
	});

	it("waits on a short critical-path retry instead of re-planning", () => {
		const blocker = inspectToolBlocker({
			toolName: "fetch",
			isError: true,
			details: { status: 429, headers: { "retry-after": "60" } },
		})!;
		const recorded = planBlockerResponse(blocker, { ...policy, criticalPath: true, questionsLeft: 3 });
		expect(recorded).toMatchObject({ wait: true, criticalPath: true, replanTriggered: false });
		expect(recorded.delayMs).toBeGreaterThanOrEqual(60_000);
	});

	it("replaces telemetry a bridge carried from another session", () => {
		const carried = signInRequired({
			wait: true,
			delayMs: 1_500,
			reason: "child decision",
			wakeAfterTurn: true,
			criticalPath: false,
			replanTriggered: false,
			questionsLeft: 0,
		});
		const recorded = planBlockerResponse(carried, { ...policy, criticalPath: true, questionsLeft: 3 });
		expect(recorded).toMatchObject({
			wait: false,
			reason: "Authentication or human action is required",
			criticalPath: true,
			wakeAfterTurn: false,
			replanTriggered: true,
			questionsLeft: 3,
		});
		expect(recorded.delayMs).toBeUndefined();
	});
});
