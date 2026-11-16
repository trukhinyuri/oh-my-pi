import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { printableEvent } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import type { SessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { Text } from "@oh-my-pi/pi-tui";
import { initTheme, theme } from "@oh-my-pi/pi-tui/theme";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: "stop",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: 1,
	};
}

const outcomes = [
	[{ type: "advisor_review", phase: "end", outcome: "clean" }, "Advisor: checked"],
	[{ type: "advisor_review", phase: "end", outcome: "clean", revision: true }, "Advisor: checked after revision"],
	[{ type: "advisor_review", phase: "end", outcome: "continuing" }, "Advisor: concern — revising"],
	[{ type: "advisor_review", phase: "end", outcome: "notes" }, "Advisor: notes below"],
	[
		{ type: "advisor_review", phase: "end", outcome: "unchecked", reason: "reviewer failed" },
		"Advisor: not checked (reviewer failed)",
	],
	[{ type: "advisor_review", phase: "end", outcome: "revised_unchecked" }, "Advisor: revised, not re-checked"],
] as const;

describe("terminal advisor review status", () => {
	let controller: EventController | undefined;
	beforeAll(async () => {
		await initTheme(false);
	});
	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({
			inMemory: true,
			overrides: { "display.smoothStreaming": false, "display.showTokenUsage": false },
		});
	});
	afterEach(() => {
		controller?.dispose();
		controller = undefined;
		resetSettingsForTest();
	});

	it.each(outcomes)("renders a single dim status line: %j", async (event, label) => {
		const ctx = createInteractiveModeContext();
		controller = new EventController(ctx);
		const answer = assistant("The completed answer.");
		await controller.dispatchSessionEvent({ type: "message_start", message: answer });
		await controller.dispatchSessionEvent({ type: "message_end", message: answer });
		const answerBlock = ctx.chatContainer.children.at(-1)!;
		const answerRows = answerBlock.render(120);
		await controller.dispatchSessionEvent({ type: "advisor_review", phase: "start" });
		const status = ctx.chatContainer.children.at(-1)!;
		expect(status).not.toBe(answerBlock);
		expect(status.render(120).map(row => Bun.stripANSI(row).trim())).toEqual(["Advisor reviewing…"]);
		expect(status.render(120)[0]).toContain(theme.fg("dim", "Advisor reviewing…"));
		// Notes can land between start/end. The status stays next to the answer,
		// not after the cards, and updates in place instead of appending a line.
		ctx.chatContainer.addChild(new Text("Advisor note card", 0, 0));
		await controller.dispatchSessionEvent(event);
		expect(ctx.chatContainer.children.at(-2)).toBe(status);
		expect(status.render(120).map(row => Bun.stripANSI(row).trim())).toEqual([label]);
		expect(status.render(120)[0]).toContain(theme.fg("dim", label));
		expect(status.render(20)).toHaveLength(1);
		expect(answerBlock.render(120)).toEqual(answerRows);
		expect(printableEvent(event)).toEqual(event);
	});

	it("marks the revised answer without reusing the original answer's status", async () => {
		const ctx = createInteractiveModeContext();
		controller = new EventController(ctx);
		for (const [text, outcome] of [
			["Original answer", "continuing"],
			["Revised answer", "revised_unchecked"],
		] as const) {
			const answer = assistant(text);
			await controller.dispatchSessionEvent({ type: "message_start", message: answer });
			await controller.dispatchSessionEvent({ type: "message_end", message: answer });
			await controller.dispatchSessionEvent({ type: "advisor_review", phase: "end", outcome });
		}
		const rows = ctx.chatContainer.children.flatMap(child => child.render(120)).map(row => Bun.stripANSI(row).trim());
		expect(rows.filter(row => row.startsWith("Advisor:"))).toEqual([
			"Advisor: concern — revising",
			"Advisor: revised, not re-checked",
		]);
		expect(rows.indexOf("Advisor: concern — revising")).toBeLessThan(
			rows.findIndex(row => row.includes("Revised answer")),
		);
	});

	it.each([false, true])("F3: replay preserves review state and reconnects its final event: ended=%s", async ended => {
		const ctx = createInteractiveModeContext();
		const helpers = new UiHelpers(ctx);
		ctx.addMessageToChat = helpers.addMessageToChat.bind(helpers);
		controller = new EventController(ctx);
		ctx.eventController = controller;
		const message = assistant("Retained answer");
		await controller.handleEvent({ type: "message_start", message });
		await controller.handleEvent({ type: "message_end", message });
		await controller.handleEvent({ type: "advisor_review", phase: "start" });
		if (ended) await controller.handleEvent({ type: "advisor_review", phase: "end", outcome: "clean" });
		ctx.chatContainer.clear();
		helpers.renderSessionContext({ messages: [message] } as SessionContext);
		const rows = () =>
			ctx.chatContainer.children.flatMap(child => child.render(120)).map(row => Bun.stripANSI(row).trim());
		expect(rows()).toContain(ended ? "Advisor: checked" : "Advisor reviewing…");
		if (!ended) await controller.handleEvent({ type: "advisor_review", phase: "end", outcome: "clean" });
		expect(rows().filter(row => row.startsWith("Advisor"))).toEqual(["Advisor: checked"]);
		// A second display rebuild (theme / thinking toggle) preserves the settled result.
		ctx.chatContainer.clear();
		helpers.renderSessionContext({ messages: [message] } as SessionContext);
		expect(rows()).toContain("Advisor: checked");
	});

	it("F3: a new run cannot mutate the previous finalized review", async () => {
		const ctx = createInteractiveModeContext();
		controller = new EventController(ctx);
		const message = assistant("Original answer");
		await controller.handleEvent({ type: "message_start", message });
		await controller.handleEvent({ type: "message_end", message });
		await controller.handleEvent({ type: "advisor_review", phase: "start" });
		await controller.handleEvent({ type: "advisor_review", phase: "end", outcome: "clean" });
		await controller.handleEvent({ type: "agent_end", messages: [message] });
		await controller.handleEvent({ type: "agent_start" });
		await controller.handleEvent({ type: "advisor_review", phase: "start" });
		const rows = ctx.chatContainer.children.flatMap(child => child.render(120)).map(row => Bun.stripANSI(row).trim());
		expect(rows.filter(row => row.startsWith("Advisor"))).toEqual(["Advisor: checked"]);
	});

	it("F3: live and replay status follow trailing tool cards", async () => {
		const ctx = createInteractiveModeContext();
		const helpers = new UiHelpers(ctx);
		ctx.addMessageToChat = helpers.addMessageToChat.bind(helpers);
		controller = new EventController(ctx);
		ctx.eventController = controller;
		const message = assistant("Running the final command");
		message.content.push({ type: "toolCall", id: "last-command", name: "bash", arguments: { command: "true" } });
		message.stopReason = "toolUse";
		await controller.handleEvent({ type: "message_start", message });
		await controller.handleEvent({ type: "message_end", message });
		await controller.handleEvent({
			type: "tool_execution_start",
			toolCallId: "last-command",
			toolName: "bash",
			args: { command: "true" },
		});
		await controller.handleEvent({
			type: "tool_execution_end",
			toolCallId: "last-command",
			toolName: "bash",
			result: { content: [{ type: "text", text: "Completed command" }] },
			isError: false,
		});
		const tool = ctx.chatContainer.children.at(-1)!;
		await controller.handleEvent({ type: "advisor_review", phase: "start" });
		const status = ctx.chatContainer.children.find(child =>
			child.render(120).some(row => row.includes("Advisor reviewing")),
		);
		expect(ctx.chatContainer.children.indexOf(status!)).toBeGreaterThan(ctx.chatContainer.children.indexOf(tool));
		await controller.handleEvent({ type: "advisor_review", phase: "end", outcome: "clean" });
		ctx.chatContainer.clear();
		helpers.renderSessionContext({
			messages: [
				message,
				{
					role: "toolResult",
					toolCallId: "last-command",
					toolName: "bash",
					content: [{ type: "text", text: "Completed command" }],
					isError: false,
					timestamp: 2,
				},
			],
		} as SessionContext);
		expect(
			ctx.chatContainer.children
				.at(-1)!
				.render(120)
				.map(row => Bun.stripANSI(row).trim()),
		).toEqual(["Advisor: checked"]);
	});
});
