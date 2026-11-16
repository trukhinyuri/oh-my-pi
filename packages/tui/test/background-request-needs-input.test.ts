import { beforeEach, describe, expect, it } from "bun:test";
import {
	backgroundRequestOfAgent,
	collectBackgroundRequests,
	countBackgroundRequests,
	resetBackgroundRequestTitles,
} from "@oh-my-pi/pi-tui/chat/background-request";

describe("a background request waiting on the user", () => {
	beforeEach(() => resetBackgroundRequestTitles());

	const contract = { jobId: "bg_7", title: "Review the parser", status: "running" as const };

	it("shows as needing input while its relayed prompt is unanswered, and as working again after", () => {
		const waiting = {
			id: "Tan-1",
			status: "running" as const,
			backgroundRequest: contract,
			needsInput: { kind: "approval", summary: "bash: rm build/", since: 1 },
		};
		expect(backgroundRequestOfAgent(waiting)?.status).toBe("needs_input");

		const jobs = { running: [{ id: "bg_7", type: "task", status: "running", agentId: "Tan-1" }], recent: [] };
		const counts = countBackgroundRequests(collectBackgroundRequests({ agents: [waiting], jobs }));
		expect(counts.needsInput).toBe(1);
		expect(counts.working).toBe(0);

		const answered = { ...waiting, needsInput: undefined };
		expect(backgroundRequestOfAgent(answered)?.status).toBe("running");
		const after = countBackgroundRequests(collectBackgroundRequests({ agents: [answered], jobs }));
		expect(after.needsInput).toBe(0);
		expect(after.working).toBe(1);
	});

	it("keeps a settled or killed request's own outcome even if the flag was left set", () => {
		const failed = {
			id: "Tan-2",
			status: "parked" as const,
			backgroundRequest: { jobId: "bg_8", title: "Run the suite", status: "failed" as const, error: "exit 1" },
			needsInput: { kind: "approval", summary: "stale", since: 1 },
		};
		expect(backgroundRequestOfAgent(failed)?.status).toBe("failed");
		const killed = { ...failed, status: "aborted" as const };
		expect(backgroundRequestOfAgent(killed)?.status).toBe("cancelled");
	});
});
