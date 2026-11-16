import { beforeAll, describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { type Component, Container, getKeybindings, setKeybindings, Text } from "@oh-my-pi/pi-tui";
import { KeybindingsManager } from "@oh-my-pi/pi-tui/app-keybindings";
import { AssistantMessageComponent } from "@oh-my-pi/pi-tui/chat/assistant-message";
import { TranscriptContainer } from "@oh-my-pi/pi-tui/chrome/transcript-container";
import { COMPOSER_DEFAULTS, Composer } from "@oh-my-pi/pi-tui/prompt/composer";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { withoutTerminalMultiplexer } from "./helpers/terminal-multiplexer";
import { VirtualRenderScheduler } from "./virtual-render-scheduler";
import { VirtualTerminal } from "./virtual-terminal";

withoutTerminalMultiplexer();

const ROWS = 24;
const COLUMNS = 100;

function reply(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-codex-responses",
		provider: "openai-codex",
		model: "gpt-5.6-sol",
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

class DynamicHud implements Component {
	rows = 0;
	label = "HUD";
	render(): readonly string[] {
		return Array.from({ length: this.rows }, (_, i) => `${this.label} row ${i}`);
	}
}

describe("Composer pinBottom Grok-CLI grade bottom anchoring", () => {
	beforeAll(async () => {
		await initTheme();
		if (!getKeybindings()) {
			setKeybindings(KeybindingsManager.create());
		}
	});

	it("keeps the editor pinned at the exact same bottom Y-index while streaming 0, 1, 2, 5, 10, 18, and 40 lines", async () => {
		const terminal = new VirtualTerminal(COLUMNS, ROWS);
		const scheduler = new VirtualRenderScheduler();
		const composer = new Composer({
			terminal,
			tuiOptions: { renderScheduler: scheduler },
			preferences: { ...COMPOSER_DEFAULTS, quiet: true, pinBottom: true },
		});
		const transcript = new TranscriptContainer();
		const activeQuestionBar = new Container();
		activeQuestionBar.addChild(new Text("┃ 💬 Вопрос: Проверь очередь координатора · 🧭 #1 [P0] · ⚡ RT", 0, 0));
		const editor = new Container();
		editor.addChild(new Text("EDITOR_PROMPT_LINE", 0, 0));

		composer.setRuntimeChildren([transcript, activeQuestionBar, editor], {
			transientChrome: [activeQuestionBar, editor],
		});
		composer.start({ playWelcomeIntro: false });
		await scheduler.settle(terminal);

		const initialPlan = composer.renderFrame({ columns: COLUMNS, rows: ROWS });
		expect(initialPlan.viewport.length).toBe(ROWS);
		const initialEditorIdx = initialPlan.viewport.findIndex(line => line.includes("EDITOR_PROMPT_LINE"));
		expect(initialEditorIdx).toBe(ROWS - 1);
		const initialQuestionIdx = initialPlan.viewport.findIndex(line => line.includes("┃ 💬 Вопрос:"));
		expect(initialQuestionIdx).toBe(ROWS - 2);

		composer.setRunActive(true);
		const message = new AssistantMessageComponent();
		transcript.addChild(message);

		const lineCounts = [1, 2, 5, 10, 18, 40];
		for (const count of lineCounts) {
			const streamedText = Array.from({ length: count }, (_, idx) => `Streamed line ${idx + 1}`).join("\n");
			message.updateContent(reply(streamedText));
			composer.ui.requestRender();
			await scheduler.settle(terminal);

			const plan = composer.renderFrame({ columns: COLUMNS, rows: ROWS });
			expect(plan.viewport.length).toBe(ROWS);
			const editorIdx = plan.viewport.findIndex(line => line.includes("EDITOR_PROMPT_LINE"));
			const questionIdx = plan.viewport.findIndex(line => line.includes("┃ 💬 Вопрос:"));
			expect(editorIdx).toBe(initialEditorIdx);
			expect(questionIdx).toBe(initialQuestionIdx);

			const termView = terminal.getViewport();
			expect(termView.findIndex(line => line.includes("EDITOR_PROMPT_LINE"))).toBe(ROWS - 1);
			expect(termView.findIndex(line => line.includes("┃ 💬 Вопрос:"))).toBe(ROWS - 2);
		}

		message.markTranscriptBlockFinalized();
		composer.setRunActive(false);
		composer.ui.requestRender();
		await scheduler.settle(terminal);

		const settledPlan = composer.renderFrame({ columns: COLUMNS, rows: ROWS });
		expect(settledPlan.viewport.length).toBe(ROWS);
		expect(settledPlan.viewport.findIndex(line => line.includes("EDITOR_PROMPT_LINE"))).toBe(ROWS - 1);
	});

	it("keeps the editor pinned at the bottom without jumping when selfClearingChrome or transientChrome HUDs grow to 3 lines and shrink to 0", async () => {
		const terminal = new VirtualTerminal(COLUMNS, ROWS);
		const scheduler = new VirtualRenderScheduler();
		const composer = new Composer({
			terminal,
			tuiOptions: { renderScheduler: scheduler },
			preferences: { ...COMPOSER_DEFAULTS, quiet: true, pinBottom: true },
		});
		const transcript = new TranscriptContainer();
		const selfClearingHud = new DynamicHud();
		selfClearingHud.label = "SUBAGENT_HUD";
		const transientHud = new DynamicHud();
		transientHud.label = "TRANSIENT_HUD";
		const persistentHud = new DynamicHud();
		persistentHud.label = "STATUS_HUD";
		const editor = new Container();
		editor.addChild(new Text("EDITOR_PROMPT_LINE", 0, 0));

		composer.setRuntimeChildren([transcript, selfClearingHud, persistentHud, transientHud, editor], {
			selfClearingChrome: [selfClearingHud],
			transientChrome: [transientHud, editor],
		});
		composer.start({ playWelcomeIntro: false });
		await scheduler.settle(terminal);

		composer.setRunActive(true);
		const message = new AssistantMessageComponent();
		transcript.addChild(message);
		message.updateContent(reply(Array.from({ length: 8 }, (_, i) => `Active stream row ${i}`).join("\n")));
		composer.ui.requestRender();
		await scheduler.settle(terminal);

		// Grow HUDs to 3 lines each
		selfClearingHud.rows = 3;
		transientHud.rows = 3;
		persistentHud.rows = 3;
		composer.ui.requestRender();
		await scheduler.settle(terminal);

		const expandedPlan = composer.renderFrame({ columns: COLUMNS, rows: ROWS });
		expect(expandedPlan.viewport.length).toBe(ROWS);
		expect(expandedPlan.viewport.findIndex(line => line.includes("EDITOR_PROMPT_LINE"))).toBe(ROWS - 1);
		expect(terminal.getViewport().findIndex(line => line.includes("EDITOR_PROMPT_LINE"))).toBe(ROWS - 1);

		// Shrink HUDs back to 0 lines during active streaming
		selfClearingHud.rows = 0;
		transientHud.rows = 0;
		persistentHud.rows = 0;
		composer.ui.requestRender();
		await scheduler.settle(terminal);

		const contractedPlan = composer.renderFrame({ columns: COLUMNS, rows: ROWS });
		expect(contractedPlan.viewport.length).toBe(ROWS);
		expect(contractedPlan.viewport.findIndex(line => line.includes("EDITOR_PROMPT_LINE"))).toBe(ROWS - 1);
		expect(terminal.getViewport().findIndex(line => line.includes("EDITOR_PROMPT_LINE"))).toBe(ROWS - 1);

		// Also verify after turn settles and idle chrome window elapses
		persistentHud.rows = 3;
		message.markTranscriptBlockFinalized();
		composer.setRunActive(false);
		composer.ui.requestRender();
		await scheduler.advance(terminal, 300);

		persistentHud.rows = 0;
		composer.ui.requestRender();
		await scheduler.settle(terminal);

		const postSettlePlan = composer.renderFrame({ columns: COLUMNS, rows: ROWS });
		expect(postSettlePlan.viewport.length).toBe(ROWS);
		expect(postSettlePlan.viewport.findIndex(line => line.includes("EDITOR_PROMPT_LINE"))).toBe(ROWS - 1);
		expect(terminal.getViewport().findIndex(line => line.includes("EDITOR_PROMPT_LINE"))).toBe(ROWS - 1);
	});
});
