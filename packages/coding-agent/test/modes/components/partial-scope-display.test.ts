import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildDisplayMessage, visibleUnits } from "@oh-my-pi/pi-coding-agent/modes/controllers/streaming-reveal";
import { SpeakableStream } from "@oh-my-pi/pi-coding-agent/tts/speakable";
import { BlockAccumulator } from "@oh-my-pi/pi-coding-agent/tts/speech-enhancer";
import { Container, type TUI } from "@oh-my-pi/pi-tui";
import { AssistantMessageComponent } from "@oh-my-pi/pi-tui/chat/assistant-message";
import { ChatTranscriptBuilder } from "@oh-my-pi/pi-tui/chat/chat-transcript-builder";
import { chatTranscriptDisplayPreferences } from "@oh-my-pi/pi-tui/chat/display-preferences";
import { stripPartialScopeDirectives } from "@oh-my-pi/pi-tui/chat/partial-scope";
import {
	formatThinkingForDisplay,
	hasDisplayableThinking,
	resetThinkingDisplayCacheForTests,
} from "@oh-my-pi/pi-tui/chat/thinking-display";
import {
	assistantHasVisibleContent,
	assistantHasVisibleProse,
	isSilentCoverageContinuationTurn,
	isSilentPartialScopeTurn,
} from "@oh-my-pi/pi-tui/chat/transcript-render-helpers";
import { UserMessageComponent } from "@oh-my-pi/pi-tui/chat/user-message";
import { TranscriptContainer } from "@oh-my-pi/pi-tui/chrome/transcript-container";
import { initTheme } from "@oh-my-pi/pi-tui/theme";

const W = 80;

function makeAssistantMessage(
	content: AssistantMessage["content"],
	overrides?: Partial<AssistantMessage>,
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "m",
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
		},
		stopReason: "stop",
		timestamp: 100,
		...overrides,
	};
}

function plain(component: { render(width: number): readonly string[] }): string {
	return Bun.stripANSI(component.render(W).join("\n"))
		.split("\n")
		.map(row => row.trim())
		.join("\n")
		.trim();
}

beforeAll(async () => {
	await initTheme(false);
});

beforeEach(async () => {
	resetThinkingDisplayCacheForTests();
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});

afterEach(() => {
	chatTranscriptDisplayPreferences.showTokenUsage = false;
	resetThinkingDisplayCacheForTests();
	resetSettingsForTest();
});

describe("partial-scope display hygiene", () => {
	it("never flashes a leading backtick or retracts rows across single-block and multi-block StreamingReveal", () => {
		const reply = new AssistantMessageComponent();
		const full = "Branch pushed.\n\n`[partial-scope:call_9941032178032374653]` Line 454 is unrelated K8s JSON.";
		const start = "Branch pushed.".length;
		for (let i = start; i <= full.length; i++) {
			reply.updateContent(makeAssistantMessage([{ type: "text", text: full.slice(0, i) }]), { transient: true });
			expect(plain(reply)).toBe("Branch pushed.");
		}
		reply.updateContent(makeAssistantMessage([{ type: "text", text: full }]), { transient: false });
		expect(plain(reply)).toBe("Branch pushed.");

		// Bulleted directive streaming (`- [partial-scope:...]`) must never flash `-` on intermediate prefixes
		const bulletReply = new AssistantMessageComponent();
		const bulletFull = "Branch pushed.\n\n- `[partial-scope:call_1]` Tail omitted.";
		for (let i = "Branch pushed.".length; i <= bulletFull.length; i++) {
			bulletReply.updateContent(makeAssistantMessage([{ type: "text", text: bulletFull.slice(0, i) }]), {
				transient: true,
			});
			expect(plain(bulletReply)).toBe("Branch pushed.");
		}
		bulletReply.updateContent(makeAssistantMessage([{ type: "text", text: bulletFull }]), { transient: false });
		expect(plain(bulletReply)).toBe("Branch pushed.");

		// Multi-block StreamingReveal where block 1 starts as `{ type: "text", text: "" }`
		const multiTarget = makeAssistantMessage([
			{ type: "text", text: "Branch pushed.\n\n`[partial-scope:call_1]` Unrelated tail." },
			{ type: "text", text: "Second block." },
		]);
		const multiComp = new AssistantMessageComponent();
		const total = visibleUnits(multiTarget, false, true);
		let prevRows = 0;
		for (let r = 14; r <= total; r++) {
			const revealed = buildDisplayMessage(multiTarget, r, false, true);
			multiComp.updateContent(revealed, { transient: r < total });
			const rendered = plain(multiComp);
			expect(rendered).not.toContain("partial-scope");
			expect(rendered).not.toContain("`");
			const rows = rendered.split("\n").length;
			expect(rows).toBeGreaterThanOrEqual(prevRows);
			prevRows = rows;
		}
		expect(plain(multiComp)).toBe("Branch pushed.\nSecond block.");
	});

	it("preserves fenced code blocks, 4-space list-indented fences, and 4-space indented code blocks", () => {
		const fenced = "Example:\n```md\n[partial-scope:call_1] shown inside code fence\n```";
		expect(stripPartialScopeDirectives(fenced)).toBe(fenced);

		const listFencedUnindentedBody =
			"1. Example:\n    ```md\n[partial-scope:call_1] inside 4-space list code fence\n    ```";
		expect(stripPartialScopeDirectives(listFencedUnindentedBody)).toBe(listFencedUnindentedBody);

		const ordered10ListFence =
			"10. Example:\n    ```md\n  [partial-scope:call_1] inside 10. list code fence\n    ```";
		expect(stripPartialScopeDirectives(ordered10ListFence)).toBe(ordered10ListFence);

		const indentedCode = "Example:\n\n    [partial-scope:call_1] literal 4-space code";
		expect(stripPartialScopeDirectives(indentedCode)).toBe(indentedCode);

		expect(stripPartialScopeDirectives("- `[partial-scope:call_1]` Bulleted directive.")).toBe("");
	});

	it("preserves trailing brackets and backticks in finalized thinking blocks while holding streaming prefixes", () => {
		expect(formatThinkingForDisplay("Checking array:\n[", false, true).trim()).toBe("Checking array:");
		// Immediate transition from streaming=true to streaming=false on identical text must NOT hit stale cache
		expect(formatThinkingForDisplay("Checking array:\n[", false, false)).toBe("Checking array:\n[");
		expect(formatThinkingForDisplay("Checking code:\n`", false, false)).toBe("Checking code:\n`");
		const loneBracket = formatThinkingForDisplay("[", false, false);
		expect(loneBracket).toBe("[");
		expect(hasDisplayableThinking("[", loneBracket)).toBe(true);
	});

	it("keeps reaction splitting consistent between live streaming and rebuild", () => {
		const liveTranscript = new Container();
		const liveUser = new UserMessageComponent("status?");
		liveTranscript.addChild(liveUser);
		const liveReply = new AssistantMessageComponent();
		liveReply.pickReactionTarget(liveTranscript.children);
		liveTranscript.addChild(liveReply);
		const nonReactionMsg = makeAssistantMessage([
			{ type: "text", text: "[partial-scope:call_1] Tail omitted.\n\n✅ Done." },
		]);
		liveReply.updateContent(nonReactionMsg, { transient: false });

		const rebuiltTranscript = new Container();
		const rebuiltUser = new UserMessageComponent("status?");
		rebuiltTranscript.addChild(rebuiltUser);
		const rebuiltReply = new AssistantMessageComponent(nonReactionMsg);
		rebuiltReply.pickReactionTarget(rebuiltTranscript.children);
		rebuiltTranscript.addChild(rebuiltReply);

		expect(plain(liveReply)).toBe("✅ Done.");
		expect(plain(rebuiltReply)).toBe("✅ Done.");
		expect(Bun.stripANSI(liveUser.render(W)[0]!)).not.toContain("✅");
		expect(Bun.stripANSI(rebuiltUser.render(W)[0]!)).not.toContain("✅");

		const reactMsg = makeAssistantMessage([
			{ type: "text", text: "🚀\n[partial-scope:call_1] Tail omitted.\nShipped." },
		]);
		const rTranscript = new Container();
		const rUser = new UserMessageComponent("ship?");
		rTranscript.addChild(rUser);
		const rReply = new AssistantMessageComponent(reactMsg);
		rReply.pickReactionTarget(rTranscript.children);
		rTranscript.addChild(rReply);
		expect(plain(rReply)).toBe("Shipped.");
		expect(Bun.stripANSI(rUser.render(W)[0]!)).toContain("🚀");
	});

	it("preserves TranscriptContainer append-only scrollback when thinking streams a directive then a fence", () => {
		const container = new TranscriptContainer();
		const comp = new AssistantMessageComponent(undefined, false, undefined, undefined, undefined, true);
		container.addChild(comp);
		const stream = "First paragraph.\n\n[partial-scope:call_1] Unrelated.\n```js\nconst x = 1;\n```";
		for (let i = 1; i <= stream.length; i++) {
			comp.updateContent(makeAssistantMessage([{ type: "thinking", thinking: stream.slice(0, i) }]), {
				transient: i < stream.length,
			});
			container.render(W);
		}
		comp.markTranscriptBlockFinalized();
		const finalOut = Bun.stripANSI(container.render(W).join("\n"));
		expect(finalOut).toContain("First paragraph...");
		expect(finalOut).not.toContain("partial-scope");

		// Multi-paragraph thinking with bulleted directive + fence preserves TranscriptStableRows append-only scrollback
		const container2 = new TranscriptContainer();
		const comp2 = new AssistantMessageComponent(undefined, false, undefined, undefined, undefined, true);
		container2.addChild(comp2);
		const stream2 =
			"First paragraph.\n\nSecond paragraph.\n\n- [partial-scope:call_1] Tail omitted.\n```js\nconst y = 2;\n```";
		for (let i = 1; i <= stream2.length; i++) {
			comp2.updateContent(makeAssistantMessage([{ type: "thinking", thinking: stream2.slice(0, i) }]), {
				transient: i < stream2.length,
			});
			container2.render(W);
		}
		comp2.markTranscriptBlockFinalized();
		const finalOut2 = Bun.stripANSI(container2.render(W).join("\n"));
		expect(finalOut2).toContain("Second paragraph...");
		expect(finalOut2).not.toContain("partial-scope");
	});

	it("swallows [partial-scope:...] lines in SpeakableStream and BlockAccumulator", () => {
		const speakable = new SpeakableStream();
		const chunks: string[] = [];
		const streamText = "Clean spoken summary.\n\n- `[partial-scope:call_1]` Unrelated tail.\n\nFinal spoken line.";
		for (const ch of streamText) {
			chunks.push(...speakable.push(ch));
		}
		chunks.push(...speakable.flush());
		const joined = chunks.join(" ");
		expect(joined).toContain("Clean spoken summary.");
		expect(joined).toContain("Final spoken line.");
		expect(joined.toLowerCase()).not.toContain("partial");
		expect(joined.toLowerCase()).not.toContain("unrelated");

		const acc = new BlockAccumulator();
		const blocks = acc.push(streamText);
		const tail = acc.flush();
		if (tail) blocks.push(tail);
		expect(blocks.join("\n")).not.toContain("partial-scope");
		expect(blocks.join("\n")).toContain("Clean spoken summary.");
	});

	it("scopes silent continuations per episode in ChatTranscriptBuilder so later turns stay visible", () => {
		const malformedWithThinking = makeAssistantMessage([
			{ type: "thinking", thinking: "Checking." },
			{ type: "text", text: "`[partial-scope:partial]`:   " },
		]);
		expect(assistantHasVisibleProse(malformedWithThinking)).toBe(false);
		expect(isSilentPartialScopeTurn(malformedWithThinking)).toBe(false);
		const textOnlyMalformed = makeAssistantMessage([{ type: "text", text: "`[partial-scope:partial]`:   " }]);
		expect(isSilentPartialScopeTurn(textOnlyMalformed)).toBe(true);
		const readResolvedThinkingOnly = makeAssistantMessage([{ type: "thinking", thinking: "Confirmed." }]);
		expect(isSilentCoverageContinuationTurn(readResolvedThinkingOnly, false)).toBe(false);
		expect(isSilentCoverageContinuationTurn(readResolvedThinkingOnly, true)).toBe(true);

		const textOnlyScope = makeAssistantMessage([
			{ type: "text", text: "[partial-scope:call_1] Omitted tail is outside scope." },
		]);
		expect(assistantHasVisibleContent(textOnlyScope)).toBe(false);

		chatTranscriptDisplayPreferences.showTokenUsage = true;
		const builder = new ChatTranscriptBuilder({
			ui: { imageBudget: undefined } as unknown as TUI,
			cwd: "/work",
			hideThinkingBlock: () => false,
			requestRender: () => {},
		});
		builder.rebuild([
			{
				id: "u1",
				parentId: null,
				timestamp: "2026-11-12T05:00:00Z",
				type: "message",
				message: { role: "user", content: "hi", timestamp: 1 },
			},
			{
				id: "a1",
				parentId: null,
				timestamp: "2026-11-12T05:00:01Z",
				type: "message",
				message: makeAssistantMessage([{ type: "text", text: "Step 1." }]),
			},
			{
				id: "c1",
				parentId: null,
				timestamp: "2026-11-12T05:00:02Z",
				type: "custom_message",
				customType: "partial-output-continuation",
				content: "Unresolved partial output",
				display: false,
				attribution: "agent",
			},
			{
				id: "a2",
				parentId: null,
				timestamp: "2026-11-12T05:00:03Z",
				type: "message",
				message: makeAssistantMessage([{ type: "text", text: "[partial-scope:call_1] Unrelated." }]),
			},
			{
				id: "c2",
				parentId: null,
				timestamp: "2026-11-12T05:00:04Z",
				type: "custom_message",
				customType: "session-stop-continuation",
				content: "Now complete Step 2.",
				display: false,
				attribution: "agent",
			},
			{
				id: "a3",
				parentId: null,
				timestamp: "2026-11-12T05:00:05Z",
				type: "message",
				message: makeAssistantMessage([{ type: "thinking", thinking: "Planning Step 2." }]),
			},
		]);
		const assistantChildren = builder.container.children.filter(c => c instanceof AssistantMessageComponent);
		// a1 ("Step 1.") and a3 ("Planning Step 2.") render; only a2 is suppressed
		expect(assistantChildren).toHaveLength(2);
	});
});
