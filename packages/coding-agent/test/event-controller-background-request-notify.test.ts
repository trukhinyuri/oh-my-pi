/**
 * A background request that settles without starting a parent turn must tell
 * the user itself: nothing else will. One whose delivery starts (or continues)
 * a parent turn is announced by that turn's own end — never twice.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { resetSettingsForTest, Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { cfgCompletionNotify, cfgErrorNotify } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { TERMINAL, type TerminalNotification } from "@oh-my-pi/pi-tui";
import { resetBackgroundRequestTitles } from "@oh-my-pi/pi-tui/chat/background-request";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";

beforeAll(async () => {
	await initTheme(false);
});

beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
	resetBackgroundRequestTitles();
});

afterEach(() => {
	vi.restoreAllMocks();
	resetSettingsForTest();
});

let stamp = 1;

function resultEvent(job: Record<string, unknown>): Extract<AgentSessionEvent, { type: "message_start" }> {
	return {
		type: "message_start",
		message: {
			role: "custom",
			customType: "async-result",
			content: "<system-notice>raw</system-notice>",
			display: true,
			attribution: "agent",
			details: { jobs: [job] },
			timestamp: stamp++,
		},
	} as Extract<AgentSessionEvent, { type: "message_start" }>;
}

function createFixture() {
	const sessionState = { isStreaming: false };
	const ctx = createInteractiveModeContext({
		initialChatRendered: true,
		session: {
			get isStreaming() {
				return sessionState.isStreaming;
			},
		},
	});
	const sent: TerminalNotification[] = [];
	vi.spyOn(TERMINAL, "sendNotification").mockImplementation(message => {
		sent.push(typeof message === "string" ? { body: message } : message);
	});
	return { controller: new EventController(ctx), sessionState, sent };
}

const REQUEST = { jobId: "bg_3", type: "task", agentId: "Tan-9", label: "/tan audit the retry path\nthen report" };

describe("background request notifications", () => {
	it("notifies with the request's title and outcome when its result starts no parent turn", async () => {
		const { controller, sent } = createFixture();

		await controller.handleEvent(resultEvent({ ...REQUEST, status: "completed" }));
		await controller.handleEvent(
			resultEvent({ ...REQUEST, jobId: "bg_4", status: "failed", error: "provider returned 529\n at stream" }),
		);
		await controller.handleEvent(resultEvent({ ...REQUEST, jobId: "bg_5", status: "cancelled" }));

		expect(sent.map(n => [n.title, n.body, n.type])).toEqual([
			["audit the retry path", "Done", "completion"],
			["audit the retry path", "Failed: provider returned 529", "error"],
			["audit the retry path", "Cancelled", "completion"],
		]);
	});

	it("stays silent when the delivery runs inside a parent turn, whose own end notifies", async () => {
		const { controller, sessionState, sent } = createFixture();
		sessionState.isStreaming = true;
		await controller.handleEvent(resultEvent({ ...REQUEST, status: "completed" }));
		expect(sent).toEqual([]);
	});

	it("does not notify for ordinary background jobs, and honours the notify settings", async () => {
		const { controller, sent } = createFixture();
		await controller.handleEvent(resultEvent({ jobId: "sh_1", type: "bash", status: "completed", label: "make" }));
		expect(sent).toEqual([]);

		// T8 (lead's decision): a failed background request follows `completion.notify`, not
		// `error.notify` — the user is not watching background work, so it must not fail silently.
		await controller.handleEvent(resultEvent({ ...REQUEST, jobId: "bg_5", status: "failed" }));
		expect(sent.map(n => n.body)).toEqual(["Failed"]);

		cfgCompletionNotify.set(settings, "off");
		cfgErrorNotify.set(settings, "on");
		await controller.handleEvent(resultEvent({ ...REQUEST, status: "completed" }));
		await controller.handleEvent(resultEvent({ ...REQUEST, jobId: "bg_6", status: "failed" }));
		expect(sent.map(n => n.body)).toEqual(["Failed"]);
	});

	it("announces a request that starts waiting for input, once", () => {
		const { controller, sent } = createFixture();
		const waiting = { jobId: "bg_9", title: "Deploy preview", status: "needs_input" as const, unread: false };
		controller.noteBackgroundRequests([waiting]);
		controller.noteBackgroundRequests([waiting]);
		expect(sent.map(n => [n.title, n.body])).toEqual([["Deploy preview", "Needs input"]]);
	});
});
