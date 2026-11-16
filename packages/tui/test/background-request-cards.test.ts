import { beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { createBackgroundTanDispatchBlock } from "@oh-my-pi/pi-tui/chat/background-tan-message";
import {
	backgroundRequestTitle,
	collectBackgroundRequests,
	countBackgroundRequests,
	resetBackgroundRequestTitles,
} from "@oh-my-pi/pi-tui/chat/background-request";
import { BACKGROUND_TAN_DISPATCH_MESSAGE_TYPE, type CustomMessage } from "@oh-my-pi/pi-tui/chat/messages";
import { buildAsyncResultBlock } from "@oh-my-pi/pi-tui/chat/transcript-render-helpers";
import { initTheme, theme } from "@oh-my-pi/pi-tui/theme";

type CustomAgentMessage = Extract<AgentMessage, { role: "custom" }>;

const REQUEST = "audit the retry path for double delivery\nand list every caller";
const TITLE = "audit the retry path for double delivery";

function dispatch(details: Record<string, unknown>): CustomMessage<unknown> {
	return {
		role: "custom",
		customType: BACKGROUND_TAN_DISPATCH_MESSAGE_TYPE,
		content: '<system-notice reason="background_task_dispatched">raw</system-notice>',
		display: true,
		details,
		attribution: "user",
		timestamp: 1,
	} as CustomMessage<unknown>;
}

function result(job: Record<string, unknown>): CustomAgentMessage {
	return {
		role: "custom",
		customType: "async-result",
		content: "<system-notice>raw</system-notice>",
		display: true,
		attribution: "agent",
		details: { jobs: [job] },
		timestamp: 2,
	} as CustomAgentMessage;
}

function lines(block: { render(width: number): readonly string[] }, width = 120): string[] {
	return block
		.render(width)
		.map(line => stripVTControlCharacters(line).trimEnd())
		.filter(line => line.trim().length > 0);
}

describe("background request cards", () => {
	beforeAll(async () => {
		await initTheme(false);
	});
	beforeEach(() => {
		resetBackgroundRequestTitles();
	});

	it("names the dispatch a background request by its title, with the job id as a detail", () => {
		const [line] = lines(
			createBackgroundTanDispatchBlock(dispatch({ jobId: "bg_3", work: REQUEST, sessionFile: "/s/Tan-9.jsonl" })),
		);

		expect(line).toContain(`Background request started ${theme.format.dash} ${TITLE}`);
		expect(line).toContain("bg_3");
		expect(line?.toLowerCase()).not.toContain("tangent");
		expect(line).not.toMatch(/\btan\b/i);
		// The title leads; the id trails it as the secondary detail.
		expect(line!.indexOf(TITLE)).toBeLessThan(line!.indexOf("bg_3"));
	});

	it("prefers the contract title over the request text", () => {
		const [line] = lines(
			createBackgroundTanDispatchBlock(
				dispatch({ jobId: "bg_4", title: "/review-pr 4411", work: "x".repeat(300), sessionFile: "/s/Tan-1.jsonl" }),
			),
		);
		expect(line).toContain("/review-pr 4411");
		expect(line).not.toContain("xxxx");
	});

	it("shows a failed request as failed, with its error line, not as completed", () => {
		const rendered = lines(
			buildAsyncResultBlock(
				result({
					jobId: "bg_3",
					type: "task",
					status: "failed",
					agentId: "Tan-9",
					label: `/tan ${REQUEST}`,
					error: "provider returned 529 overloaded\n  at stream",
					durationMs: 4_000,
				}),
			),
		);

		expect(rendered[0]).toContain(`${theme.status.error} Background request failed ${theme.format.dash} ${TITLE}`);
		expect(rendered.join("\n")).toContain("provider returned 529 overloaded");
		expect(rendered.join("\n")).not.toContain("at stream");
		expect(rendered.join("\n")).not.toContain("completed");
		expect(rendered.join("\n")).not.toContain("/tan");
	});

	it("shows a cancelled request as cancelled and a finished one as done, under the dispatch card's title", () => {
		const base = { jobId: "bg_3", type: "task", agentId: "Tan-9", label: `/tan ${REQUEST}` };
		const [cancelled] = lines(buildAsyncResultBlock(result({ ...base, status: "cancelled" })));
		const [done] = lines(buildAsyncResultBlock(result({ ...base, status: "completed" })));
		// A result written before the contract carried a status reads as done.
		const [legacy] = lines(buildAsyncResultBlock(result(base)));

		expect(cancelled).toContain(`${theme.status.aborted} Background request cancelled ${theme.format.dash} ${TITLE}`);
		expect(done).toContain(`${theme.status.success} Background request done ${theme.format.dash} ${TITLE}`);
		expect(legacy).toContain(`Background request done ${theme.format.dash} ${TITLE}`);
	});

	it("keeps the title after the job label is gone: the result card recalls the dispatch card's", () => {
		lines(
			createBackgroundTanDispatchBlock(dispatch({ jobId: "bg_8", work: REQUEST, sessionFile: "/s/Tan-77.jsonl" })),
		);
		const [line] = lines(buildAsyncResultBlock(result({ jobId: "bg_8", type: "task", agentId: "Tan-77" })));
		expect(line).toContain(TITLE);
	});

	it("reports an ordinary job's real outcome too, and leaves its wording alone when it completed", () => {
		const [failed] = lines(buildAsyncResultBlock(result({ jobId: "sh_1", type: "bash", status: "failed" })));
		const [ok] = lines(buildAsyncResultBlock(result({ jobId: "sh_2", type: "bash", status: "completed" })));
		expect(failed).toContain(`${theme.status.error} Background job failed`);
		expect(ok).toContain(`${theme.status.success} Background job completed`);
	});
});

describe("background request model", () => {
	beforeEach(() => {
		resetBackgroundRequestTitles();
	});

	it("derives one title from the contract, the request, or the legacy label", () => {
		expect(backgroundRequestTitle({ title: "Fix flaky test" })).toBe("Fix flaky test");
		expect(backgroundRequestTitle({ label: "/tan  check   the\tlogs\nthen report" })).toBe("check the logs");
		const long = backgroundRequestTitle({ work: "y".repeat(90) });
		expect(long).toHaveLength(60);
		expect(long.endsWith("…")).toBe(true);
	});

	it("counts by state, keeps a settled request only while its result is undelivered, and reads a killed one as cancelled", () => {
		const requests = collectBackgroundRequests({
			agents: [
				{ id: "Tan-1", displayName: "tan", status: "running" },
				{ id: "Tan-2", displayName: "tan", status: "parked" },
				{ id: "Tan-3", displayName: "tan", status: "parked" },
				{ id: "Tan-4", displayName: "tan", status: "aborted" },
				{
					id: "Tan-5",
					displayName: "tan",
					status: "running",
					backgroundRequest: { jobId: "bg_5", title: "Deploy preview", status: "needs_input" },
				},
				{ id: "Reviewer", displayName: "Reviewer", status: "running" },
			],
			jobs: {
				running: [
					{ id: "bg_1", type: "task", status: "running", label: "/tan one", agentId: "Tan-1" },
					{ id: "bg_5", type: "task", status: "running", label: "/tan five", agentId: "Tan-5" },
					{ id: "task_9", type: "task", status: "running", label: "Reviewer", agentId: "Reviewer" },
					{ id: "sh_1", type: "bash", status: "running", label: "sleep 5" },
				],
				recent: [
					{ id: "bg_2", type: "task", status: "failed", label: "/tan two", agentId: "Tan-2" },
					{ id: "bg_3", type: "task", status: "completed", label: "/tan three", agentId: "Tan-3" },
					{ id: "bg_4", type: "task", status: "completed", label: "/tan four", agentId: "Tan-4" },
				],
				delivery: { pendingJobIds: ["bg_2", "bg_4"] },
			},
		});

		expect(requests.map(request => [request.jobId, request.title, request.status, request.unread])).toEqual([
			["bg_1", "one", "running", false],
			["bg_5", "Deploy preview", "needs_input", false],
			["bg_2", "two", "failed", true],
			["bg_4", "four", "cancelled", true],
		]);
		expect(countBackgroundRequests(requests)).toEqual({
			working: 1,
			needsInput: 1,
			done: 0,
			failed: 1,
			cancelled: 1,
			unread: 2,
		});
	});
});
