import type { ImageContent } from "@oh-my-pi/pi-ai";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { KeybindingsManager } from "@oh-my-pi/pi-tui/app-keybindings";
import type { ExtensionAskDialogQuestion } from "@oh-my-pi/pi-tui/overlays/ask-dialog";
import { AskDialogComponent } from "@oh-my-pi/pi-tui/overlays/ask-dialog";
import { HookEditorComponent } from "@oh-my-pi/pi-tui/overlays/hook-editor";
import { getThemeByName, setThemeInstance, theme } from "@oh-my-pi/pi-tui/theme";
import {
	type AutocompleteProvider,
	CURSOR_MARKER,
	setKeybindings,
	type TerminalFrameProvider,
	type TUI,
} from "@oh-my-pi/pi-tui";
import type { NativeSurfaceProvider, NativeUiEvent } from "../src/native/node";
import { getSlashCommandTypeIcon } from "../src/theme/tui-adapters";
import { TspHarness } from "./native/tsp-harness";

const DOWN = "\x1b[B";
const UP = "\x1b[A";
const PAGE_DOWN = "\x1b[6~";
const PAGE_UP = "\x1b[5~";
const ENTER = "\n";
const CANCEL = "\x07";
const SPACE = " ";
const TAB = "\t";
const SHIFT_TAB = "\x1b[Z";

let darkTheme = await getThemeByName("dark");

function render(component: AskDialogComponent): string {
	return stripVTControlCharacters(component.render(80).join("\n"));
}

describe("AskDialogComponent", () => {
	beforeAll(async () => {
		darkTheme = await getThemeByName("dark");
		if (!darkTheme) throw new Error("Failed to load dark theme");
	});

	beforeEach(() => {
		setThemeInstance(darkTheme!);
		setKeybindings(KeybindingsManager.inMemory({ "tui.select.cancel": "ctrl+g" }));
	});

	afterEach(() => {
		setKeybindings(KeybindingsManager.inMemory());
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("multi-question footer labels the question-switch keys", () => {
		const questions: ExtensionAskDialogQuestion[] = [
			{ id: "q1", question: "First?", options: [{ label: "A1" }, { label: "A2" }] },
			{ id: "q2", question: "Second?", options: [{ label: "B1" }, { label: "B2" }] },
		];
		const component = new AskDialogComponent(questions, {
			onSubmit: vi.fn(),
			onCancel: vi.fn(),
			onPrompt: vi.fn(),
		});
		const lines = component.render(80).map(line => stripVTControlCharacters(line));
		const footer = lines.find(line => line.includes("select"));
		expect(footer).toContain("⇥/←/→ question · ");
		expect(footer).toContain("cancel");
	});

	it("single-question, single-select: Enter on option submits immediately", () => {
		const onSubmit = vi.fn();
		const onCancel = vi.fn();
		const onPrompt = vi.fn();

		const questions: ExtensionAskDialogQuestion[] = [
			{
				id: "q1",
				question: "Choose one?",
				options: [{ label: "Option A" }, { label: "Option B" }],
			},
		];

		const component = new AskDialogComponent(questions, {
			onSubmit,
			onCancel,
			onPrompt,
		});

		component.handleInput(ENTER);

		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit.mock.calls[0][0]).toEqual({
			kind: "submit",
			results: [
				{
					id: "q1",
					question: "Choose one?",
					options: ["Option A", "Option B"],
					multi: false,
					selectedOptions: ["Option A"],
					customInput: undefined,
					note: undefined,
					timedOut: undefined,
				},
			],
		});
	});

	it("single-question, single-select: Space does not submit the highlighted answer", () => {
		const onSubmit = vi.fn();
		const questions: ExtensionAskDialogQuestion[] = [
			{
				id: "q1",
				question: "Choose one?",
				options: [{ label: "Option A" }, { label: "Option B" }],
			},
		];
		const component = new AskDialogComponent(questions, {
			onSubmit,
			onCancel: vi.fn(),
			onPrompt: vi.fn(),
		});

		component.handleInput(SPACE);
		expect(onSubmit).not.toHaveBeenCalled();

		component.handleInput(ENTER);
		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit.mock.calls[0][0].results[0].selectedOptions).toEqual(["Option A"]);
	});

	it("single-question, single-select: DOWN then Enter selects second option and submits", () => {
		const onSubmit = vi.fn();
		const onCancel = vi.fn();
		const onPrompt = vi.fn();

		const questions: ExtensionAskDialogQuestion[] = [
			{
				id: "q1",
				question: "Choose one?",
				options: [{ label: "Option A" }, { label: "Option B" }],
			},
		];

		const component = new AskDialogComponent(questions, {
			onSubmit,
			onCancel,
			onPrompt,
		});

		component.handleInput(DOWN);
		component.handleInput(ENTER);

		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit.mock.calls[0][0].results[0].selectedOptions).toEqual(["Option B"]);
	});

	it("multi-question, single-select: Enter on option advances tab, does not submit", () => {
		const onSubmit = vi.fn();
		const onCancel = vi.fn();
		const onPrompt = vi.fn();

		const questions: ExtensionAskDialogQuestion[] = [
			{
				id: "q1",
				question: "Q1?",
				options: [{ label: "A1" }, { label: "B1" }],
			},
			{
				id: "q2",
				question: "Q2?",
				options: [{ label: "A2" }, { label: "B2" }],
			},
		];

		const component = new AskDialogComponent(questions, {
			onSubmit,
			onCancel,
			onPrompt,
		});

		// Press Enter on A1 - should advance tab to Q2 (tab 1), not submit
		component.handleInput(ENTER);
		expect(onSubmit).not.toHaveBeenCalled();

		// On Q2: Down to B2 and Enter - should advance tab to Submit (tab 2), not submit
		component.handleInput(DOWN);
		component.handleInput(ENTER);
		expect(onSubmit).not.toHaveBeenCalled();

		// On Submit tab: Enter on Submit row - should submit
		component.handleInput(ENTER);
		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit.mock.calls[0][0].results).toEqual([
			{
				id: "q1",
				question: "Q1?",
				options: ["A1", "B1"],
				multi: false,
				selectedOptions: ["A1"],
				customInput: undefined,
				note: undefined,
				timedOut: undefined,
			},
			{
				id: "q2",
				question: "Q2?",
				options: ["A2", "B2"],
				multi: false,
				selectedOptions: ["B2"],
				customInput: undefined,
				note: undefined,
				timedOut: undefined,
			},
		]);
	});

	it("multi-select: Space toggles options; Enter submits the current selection", () => {
		const onSubmit = vi.fn();
		const onCancel = vi.fn();
		const onPrompt = vi.fn();

		const questions: ExtensionAskDialogQuestion[] = [
			{
				id: "q1",
				question: "Choose multiple?",
				options: [{ label: "Option A" }, { label: "Option B" }],
				multi: true,
			},
		];

		const component = new AskDialogComponent(questions, {
			onSubmit,
			onCancel,
			onPrompt,
		});

		// Space toggles without submitting.
		component.handleInput(SPACE);
		expect(onSubmit).not.toHaveBeenCalled();

		// Space again toggles the same option back off.
		component.handleInput(SPACE);
		expect(onSubmit).not.toHaveBeenCalled();

		// Space once more re-selects it.
		component.handleInput(SPACE);
		expect(onSubmit).not.toHaveBeenCalled();

		// Enter submits the current selection without toggling the focused
		// option (issue #8252).
		component.handleInput(ENTER);

		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit.mock.calls[0][0].results[0].selectedOptions).toEqual(["Option A"]);
	});

	it("multi-select: intrinsic Recommended suffix visibly follows selection state", () => {
		const onSubmit = vi.fn();
		const component = new AskDialogComponent(
			[
				{
					id: "target",
					question: "Choose multiple?",
					options: [{ label: "Generic MLE loop (Recommended)" }, { label: "Amazon-style (LPs)" }],
					multi: true,
				},
			],
			{ onSubmit, onCancel: vi.fn(), onPrompt: vi.fn() },
		);

		component.handleInput(SPACE);
		expect(render(component)).toContain("❯ ☑ Generic MLE loop (Recommended)");

		component.handleInput(SPACE);
		expect(render(component)).toContain("❯ ☐ Generic MLE loop (Recommended)");

		component.handleInput(SPACE);
		component.handleInput(ENTER);
		expect(onSubmit.mock.calls[0][0].results[0].selectedOptions).toEqual(["Generic MLE loop (Recommended)"]);
	});

	it("renders an intrinsic Recommended suffix only once for the recommended option", () => {
		const component = new AskDialogComponent(
			[
				{
					id: "target",
					question: "Choose one?",
					options: [{ label: "Generic MLE loop (Recommended)" }, { label: "Amazon-style (LPs)" }],
					recommended: 0,
				},
			],
			{ onSubmit: vi.fn(), onCancel: vi.fn(), onPrompt: vi.fn() },
		);

		expect(render(component)).toContain("Generic MLE loop (Recommended)");
		expect(render(component)).not.toContain("Generic MLE loop (Recommended) (Recommended)");
	});

	it("tab-state persistence: answer question 0, Tab forward, Tab back, answer still present", () => {
		const onSubmit = vi.fn();
		const onCancel = vi.fn();
		const onPrompt = vi.fn();

		const questions: ExtensionAskDialogQuestion[] = [
			{
				id: "q1",
				question: "Q1?",
				options: [{ label: "A1" }, { label: "B1" }],
			},
			{
				id: "q2",
				question: "Q2?",
				options: [{ label: "A2" }, { label: "B2" }],
			},
		];

		const component = new AskDialogComponent(questions, {
			onSubmit,
			onCancel,
			onPrompt,
		});

		// Enter on A1 selects it and auto-advances to Q2 (tab 1)
		component.handleInput(ENTER);

		// Shift+Tab back to Q1 (tab 0)
		component.handleInput(SHIFT_TAB);

		// Enter again on Q1's currently selected option (which will re-select/keep it and auto-advance to Q2)
		component.handleInput(ENTER);

		// On Q2: select B2 and advance to Submit
		component.handleInput(DOWN);
		component.handleInput(ENTER);

		// On Submit: Enter to submit
		component.handleInput(ENTER);

		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit.mock.calls[0][0].results[0].selectedOptions).toEqual(["A1"]);
		expect(onSubmit.mock.calls[0][0].results[1].selectedOptions).toEqual(["B2"]);
	});

	it("Tab and Shift+Tab switches tabs", () => {
		const onSubmit = vi.fn();
		const questions: ExtensionAskDialogQuestion[] = [
			{
				id: "q1",
				question: "Q1?",
				options: [{ label: "A1" }, { label: "B1" }],
			},
			{
				id: "q2",
				question: "Q2?",
				options: [{ label: "A2" }, { label: "B2" }],
			},
		];

		const component = new AskDialogComponent(questions, {
			onSubmit,
			onCancel: vi.fn(),
			onPrompt: vi.fn(),
		});

		// Tab from Q1 -> Q2
		component.handleInput(TAB);
		// Tab from Q2 -> Submit
		component.handleInput(TAB);
		// Shift+Tab from Submit -> Q2
		component.handleInput(SHIFT_TAB);

		// Down to B2, Enter -> Submit
		component.handleInput(DOWN);
		component.handleInput(ENTER);

		// Enter on Submit
		component.handleInput(ENTER);

		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit.mock.calls[0][0].results[0].selectedOptions).toEqual([]);
		expect(onSubmit.mock.calls[0][0].results[1].selectedOptions).toEqual(["B2"]);
	});

	it("Submit tab shows unanswered warning but Enter still submits", () => {
		const onSubmit = vi.fn();
		const questions: ExtensionAskDialogQuestion[] = [
			{
				id: "q1",
				question: "Q1?",
				options: [{ label: "A1" }, { label: "B1" }],
			},
			{
				id: "q2",
				question: "Q2?",
				options: [{ label: "A2" }, { label: "B2" }],
			},
		];

		const component = new AskDialogComponent(questions, {
			onSubmit,
			onCancel: vi.fn(),
			onPrompt: vi.fn(),
		});

		// Tab to Submit
		component.handleInput(TAB);
		component.handleInput(TAB);

		const output = render(component);
		expect(output.toLowerCase()).toContain("unanswered");

		// Enter on Submit
		component.handleInput(ENTER);

		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit.mock.calls[0][0].results[0].selectedOptions).toEqual([]);
		expect(onSubmit.mock.calls[0][0].results[1].selectedOptions).toEqual([]);
	});

	it("Esc/cancel fires onCancel", () => {
		const onCancel = vi.fn();
		const questions: ExtensionAskDialogQuestion[] = [
			{
				id: "q1",
				question: "Choose one?",
				options: [{ label: "Option A" }],
			},
		];

		const component = new AskDialogComponent(questions, {
			onSubmit: vi.fn(),
			onCancel,
			onPrompt: vi.fn(),
		});

		component.handleInput(CANCEL);
		expect(onCancel).toHaveBeenCalledTimes(1);
	});

	it("n on an option calls onPrompt and stores note with marker", async () => {
		const onPrompt = vi.fn().mockReturnValue(Promise.resolve("My Custom Note"));
		const onSubmit = vi.fn();
		const questions: ExtensionAskDialogQuestion[] = [
			{
				id: "q1",
				question: "Choose one?",
				options: [{ label: "Option A" }],
			},
		];

		const component = new AskDialogComponent(questions, {
			onSubmit,
			onCancel: vi.fn(),
			onPrompt,
		});

		// Highlight is on Option A. Press 'n'.
		component.handleInput("n");

		// Await microtasks so the async #promptForNote runs
		await Promise.resolve();
		await Promise.resolve();

		expect(onPrompt).toHaveBeenCalledTimes(1);
		expect(onPrompt.mock.calls[0][0]).toEqual({ title: "Note for Option A", question: "Choose one?" });

		// Verify note is saved by submitting
		component.handleInput(ENTER);

		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit.mock.calls[0][0].results[0].note).toBe("My Custom Note");
	});

	it("drops note images together with the note when that option is deselected", async () => {
		const image: ImageContent = { type: "image", data: "image-data", mimeType: "image/png" };
		const onSubmit = vi.fn();
		const component = new AskDialogComponent(
			[{ id: "q1", question: "Choose?", multi: true, options: [{ label: "Option A" }] }],
			{
				onSubmit,
				onCancel: vi.fn(),
				onPrompt: vi.fn(),
				onImagePrompt: vi.fn().mockResolvedValue({ text: "[Image #1]", images: [image] }),
			},
		);

		component.handleInput("n");
		await Promise.resolve();
		await Promise.resolve();
		component.handleInput(SPACE);
		component.handleInput(SPACE);
		component.handleInput(TAB);
		component.handleInput(ENTER);

		const submitted = onSubmit.mock.calls[0][0].results[0];
		expect(submitted).toMatchObject({
			note: undefined,
			selectedOptions: [],
		});
		expect(submitted.noteImages).toBeUndefined();
	});

	it("drops note images with a note on Other when no custom answer was given", async () => {
		const image: ImageContent = { type: "image", data: "image-data", mimeType: "image/png" };
		const onSubmit = vi.fn();
		const component = new AskDialogComponent(
			[{ id: "q1", question: "Choose?", multi: true, options: [{ label: "Option A" }] }],
			{
				onSubmit,
				onCancel: vi.fn(),
				onPrompt: vi.fn(),
				onImagePrompt: vi.fn().mockResolvedValue({ text: "[Image #1]", images: [image] }),
			},
		);

		component.handleInput(DOWN); // Other
		component.handleInput("n");
		await Promise.resolve();
		await Promise.resolve();
		component.handleInput(TAB);
		component.handleInput(ENTER);

		const submitted = onSubmit.mock.calls[0][0].results[0];
		expect(submitted.note).toBeUndefined();
		expect(submitted.noteImages).toBeUndefined();
	});

	it("returns note images and supplies them again when re-editing the same row", async () => {
		const image: ImageContent = { type: "image", data: "image-data", mimeType: "image/png" };
		const onImagePrompt = vi
			.fn()
			.mockResolvedValueOnce({ text: "[Image #1]", images: [image] })
			.mockResolvedValueOnce({ text: "Updated [Image #1]", images: [image] });
		const onSubmit = vi.fn();
		const component = new AskDialogComponent([{ id: "q1", question: "Choose?", options: [{ label: "Option A" }] }], {
			onSubmit,
			onCancel: vi.fn(),
			onPrompt: vi.fn(),
			onImagePrompt,
		});

		component.handleInput("n");
		await Promise.resolve();
		await Promise.resolve();
		component.handleInput("n");
		await Promise.resolve();
		await Promise.resolve();
		component.handleInput(ENTER);

		expect(onImagePrompt.mock.calls[1][1]).toEqual({ text: "[Image #1]", images: [image] });
		expect(onSubmit.mock.calls[0][0].results[0]).toMatchObject({
			note: "Updated [Image #1]",
			noteImages: [image],
		});
	});

	describe("Note target", () => {
		const questions: ExtensionAskDialogQuestion[] = [
			{ id: "q1", question: "Q1?", options: [{ label: "Alpha" }, { label: "Beta" }] },
			{ id: "q2", question: "Q2?", options: [{ label: "Gamma" }, { label: "Delta" }] },
			{ id: "q3", question: "Q3?", options: [{ label: "Epsilon" }, { label: "Zeta" }] },
		];
		const action = (act: string): NativeUiEvent => ({ type: "action", key: `actions/${act}`, act, mods: [] });
		const flush = async (): Promise<void> => {
			for (let i = 0; i < 4; i++) await Promise.resolve();
		};
		const click = (component: AskDialogComponent, question: number, option: number): void =>
			component.handleNativeEvent({ type: "activate", key: `q${question}`, item: `option:${option}` });
		const rowMenuNote = (component: AskDialogComponent, question: number, row: string): void =>
			component.handleNativeEvent({ type: "action", key: `q${question}/${row}`, act: "note", mods: [] });

		it("TUI: Enter then `n` annotates the highlighted row of the question shown", async () => {
			const onPrompt = vi.fn().mockResolvedValue("why Gamma");
			const onSubmit = vi.fn();
			const component = new AskDialogComponent(questions, { onSubmit, onCancel: vi.fn(), onPrompt });

			component.handleInput(DOWN);
			component.handleInput(ENTER); // Beta, on to Q2
			component.handleInput("n");
			await flush();
			expect(onPrompt.mock.calls[0][0]).toEqual({ title: "Note for Gamma", question: "Q2?" });

			component.handleInput(ENTER); // Gamma, on to Q3
			component.handleInput(ENTER); // Epsilon, on to Review
			component.handleInput(ENTER); // submit
			const [first, second] = onSubmit.mock.calls[0][0].results;
			expect(first).toMatchObject({ selectedOptions: ["Beta"], note: undefined, noteOption: undefined });
			expect(second).toMatchObject({ selectedOptions: ["Gamma"], note: "why Gamma", noteOption: "Gamma" });
		});

		it("TUI: annotates the middle answer after a cancelled note on the last question and going back (A > B > C)", async () => {
			const onPrompt = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce("why Gamma");
			const onSubmit = vi.fn();
			const component = new AskDialogComponent(questions, { onSubmit, onCancel: vi.fn(), onPrompt });

			component.handleInput(ENTER); // Alpha, on to Q2
			component.handleInput(ENTER); // Gamma, on to Q3
			component.handleInput("n"); // cancelled
			await flush();
			component.handleInput(SHIFT_TAB); // back to Q2
			component.handleInput("n");
			await flush();

			expect(onPrompt.mock.calls[0][0]).toEqual({ title: "Note for Epsilon", question: "Q3?" });
			expect(onPrompt.mock.calls[1][0]).toEqual({ title: "Note for Gamma", question: "Q2?" });

			component.handleInput(TAB); // Q3
			component.handleInput(ENTER); // Epsilon, on to Review
			component.handleInput(ENTER); // submit
			const [first, second, third] = onSubmit.mock.calls[0][0].results;
			expect(first.note).toBeUndefined();
			expect(second).toMatchObject({ selectedOptions: ["Gamma"], note: "why Gamma", noteOption: "Gamma" });
			expect(third).toMatchObject({ selectedOptions: ["Epsilon"], note: undefined });
		});

		it("Tern: the Note button after a click annotates the highlighted row of the question shown", async () => {
			const onPrompt = vi.fn().mockResolvedValue("why Gamma");
			const component = new AskDialogComponent(questions, { onSubmit: vi.fn(), onCancel: vi.fn(), onPrompt });

			click(component, 0, 1); // Beta, on to Q2
			component.handleNativeEvent(action("note"));
			await flush();
			expect(onPrompt.mock.calls[0][0]).toEqual({ title: "Note for Gamma", question: "Q2?" });
		});

		it("Tern: a row's menu Note annotates that row without picking it, and the pick keeps the note", async () => {
			const onPrompt = vi.fn().mockResolvedValue("why Beta");
			const onSubmit = vi.fn();
			const component = new AskDialogComponent(questions, { onSubmit, onCancel: vi.fn(), onPrompt });

			rowMenuNote(component, 0, "option:1");
			await flush();
			expect(onPrompt.mock.calls[0][0]).toEqual({ title: "Note for Beta", question: "Q1?" });
			component.handleNativeEvent(action("submit")); // Next commits the row the menu highlighted
			click(component, 1, 0);
			click(component, 2, 0);
			component.handleNativeEvent(action("submit"));

			const [first, second] = onSubmit.mock.calls[0][0].results;
			expect(first).toMatchObject({ selectedOptions: ["Beta"], note: "why Beta", noteOption: "Beta" });
			expect(second).toMatchObject({ selectedOptions: ["Gamma"], note: undefined });
		});

		it("Tern: a menu Note from a list the dialog has moved past does nothing", async () => {
			const onPrompt = vi.fn().mockResolvedValue("late");
			const component = new AskDialogComponent(questions, { onSubmit: vi.fn(), onCancel: vi.fn(), onPrompt });

			click(component, 0, 1); // Beta, on to Q2
			rowMenuNote(component, 0, "option:0");
			await flush();
			expect(onPrompt).not.toHaveBeenCalled();
		});

		it("Tern: a row's menu Note sent over the wire reaches that row", async () => {
			const onPrompt = vi.fn().mockResolvedValue("why Beta");
			const dialog = new AskDialogComponent(questions, { onSubmit: vi.fn(), onCancel: vi.fn(), onPrompt });
			const provider: TerminalFrameProvider & NativeSurfaceProvider = {
				renderFrame: () => ({ viewport: [] }),
				acknowledgeHistory: () => {},
				describeSurface: () => ({ main: [], dock: [dialog] }),
			};
			const harness = await TspHarness.start(tui => {
				tui.setFrameProvider(provider);
				tui.setFocus(dialog);
			});
			try {
				const beta = harness.find(node => node.k === "item" && node.id.endsWith("/option:1"));
				expect(beta?.p).toMatchObject({ actions: { menu: ["note"] } });
				harness.event({ ev: "action", sf: harness.terminal.surface!, id: beta!.id, act: "note" });
				await flush();
				expect(onPrompt.mock.calls[0][0]).toEqual({ title: "Note for Beta", question: "Q1?" });
				expect(harness.errors).toEqual([]);
			} finally {
				harness.stop();
			}
		});
	});

	it("note prefill is empty when editing a different row after noting another option", async () => {
		const onPrompt = vi.fn();
		const onSubmit = vi.fn();
		const questions: ExtensionAskDialogQuestion[] = [
			{
				id: "q1",
				question: "Choose one?",
				options: [{ label: "Option A" }, { label: "Option B" }],
			},
		];

		const component = new AskDialogComponent(questions, {
			onSubmit,
			onCancel: vi.fn(),
			onPrompt,
		});

		// Cursor starts on Option A. Add a note for A.
		onPrompt.mockReturnValueOnce(Promise.resolve("Note for A"));
		component.handleInput("n");
		await Promise.resolve();
		await Promise.resolve();

		expect(onPrompt).toHaveBeenCalledTimes(1);
		expect(onPrompt.mock.calls[0][0]).toEqual({ title: "Note for Option A", question: "Choose one?" });
		// No prior note → prefill is undefined.
		expect(onPrompt.mock.calls[0][1]).toBeUndefined();

		// Move down to Option B and open its note.
		component.handleInput(DOWN);
		onPrompt.mockReturnValueOnce(Promise.resolve("Note for B"));
		component.handleInput("n");
		await Promise.resolve();
		await Promise.resolve();

		expect(onPrompt).toHaveBeenCalledTimes(2);
		// Prefill for Option B must be undefined — not the note from Option A.
		expect(onPrompt.mock.calls[1][1]).toBeUndefined();

		// Move back up to Option A and re-open its note.
		component.handleInput("\x1b[A"); // UP
		onPrompt.mockReturnValueOnce(Promise.resolve("Updated note"));
		component.handleInput("n");
		await Promise.resolve();
		await Promise.resolve();

		expect(onPrompt).toHaveBeenCalledTimes(3);
		// Note now belongs to Option B, so re-editing Option A starts empty.
		expect(onPrompt.mock.calls[2][1]).toBeUndefined();
	});

	it("note prefill reuses the existing note when re-editing the same row", async () => {
		const onPrompt = vi.fn();
		const questions: ExtensionAskDialogQuestion[] = [
			{
				id: "q1",
				question: "Choose one?",
				options: [{ label: "Option A" }],
			},
		];

		const component = new AskDialogComponent(questions, {
			onSubmit: vi.fn(),
			onCancel: vi.fn(),
			onPrompt,
		});

		// Add a note on Option A.
		onPrompt.mockReturnValueOnce(Promise.resolve("My note"));
		component.handleInput("n");
		await Promise.resolve();
		await Promise.resolve();

		// Re-open the note on the same row (cursor still on Option A).
		onPrompt.mockReturnValueOnce(Promise.resolve("Updated note"));
		component.handleInput("n");
		await Promise.resolve();
		await Promise.resolve();

		expect(onPrompt).toHaveBeenCalledTimes(2);
		// Same row → prefill reuses the existing note.
		expect(onPrompt.mock.calls[1][1]).toBe("My note");
	});

	it("omits a note when a single-select answer changes to a different option", async () => {
		const onPrompt = vi.fn().mockReturnValue(Promise.resolve("Note for A"));
		const onSubmit = vi.fn();
		const questions: ExtensionAskDialogQuestion[] = [
			{
				id: "q1",
				question: "Choose one?",
				options: [{ label: "Option A" }, { label: "Option B" }],
			},
		];

		const component = new AskDialogComponent(questions, {
			onSubmit,
			onCancel: vi.fn(),
			onPrompt,
		});

		component.handleInput("n");
		await Promise.resolve();
		await Promise.resolve();

		component.handleInput(DOWN);
		component.handleInput(ENTER);

		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit.mock.calls[0][0].results[0].selectedOptions).toEqual(["Option B"]);
		expect(onSubmit.mock.calls[0][0].results[0].note).toBeUndefined();
	});

	it("clears the note when a noted multi-select option is toggled off", async () => {
		const onPrompt = vi.fn().mockReturnValue(Promise.resolve("Note for A"));
		const onSubmit = vi.fn();
		const questions: ExtensionAskDialogQuestion[] = [
			{
				id: "q1",
				question: "Choose multiple?",
				options: [{ label: "Option A" }, { label: "Option B" }],
				multi: true,
			},
		];

		const component = new AskDialogComponent(questions, {
			onSubmit,
			onCancel: vi.fn(),
			onPrompt,
		});

		component.handleInput("n");
		await Promise.resolve();
		await Promise.resolve();

		component.handleInput(SPACE);
		component.handleInput(SPACE);
		expect(render(component)).not.toContain("✎ note");

		// Select Option B and confirm from the Submit tab; the cleared note
		// must not resurface.
		component.handleInput(DOWN);
		component.handleInput(SPACE);
		component.handleInput(TAB);
		component.handleInput(ENTER);

		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit.mock.calls[0][0].results[0].selectedOptions).toEqual(["Option B"]);
		expect(onSubmit.mock.calls[0][0].results[0].note).toBeUndefined();
	});

	it("saves multi-select choices and custom input, then advances exactly one question", async () => {
		const onPrompt = vi.fn().mockResolvedValue("custom detail");
		const onSubmit = vi.fn();
		const component = new AskDialogComponent(
			[
				{
					id: "q1",
					question: "Choose multiple?",
					options: [{ label: "Option A" }, { label: "Option B" }],
					multi: true,
				},
				{
					id: "q2",
					question: "Second question?",
					options: [{ label: "Option C" }, { label: "Option D" }],
				},
			],
			{ onSubmit, onCancel: vi.fn(), onPrompt },
		);

		component.handleInput(SPACE);
		component.handleInput(DOWN);
		component.handleInput(SPACE);
		component.handleInput(DOWN);
		component.handleInput(ENTER);
		await Promise.resolve();
		await Promise.resolve();

		expect(onSubmit).not.toHaveBeenCalled();
		expect(render(component)).toContain("Second question?");
		component.handleInput(DOWN);
		component.handleInput(ENTER);
		expect(onSubmit).not.toHaveBeenCalled();
		component.handleInput(ENTER);

		expect(onPrompt).toHaveBeenCalledTimes(1);
		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit.mock.calls[0][0].results).toMatchObject([
			{ id: "q1", selectedOptions: ["Option A", "Option B"], customInput: "custom detail" },
			{ id: "q2", selectedOptions: ["Option D"] },
		]);
	});

	it("reviews a single multi-select custom answer and lets the user go back to edit it", async () => {
		const onPrompt = vi.fn().mockResolvedValueOnce("first draft").mockResolvedValueOnce("revised answer");
		const onSubmit = vi.fn();
		const component = new AskDialogComponent(
			[
				{
					id: "q1",
					question: "Choose multiple?",
					options: [{ label: "Option A" }, { label: "Option B" }],
					multi: true,
				},
			],
			{ onSubmit, onCancel: vi.fn(), onPrompt },
		);

		component.handleInput(SPACE);
		component.handleInput(DOWN);
		component.handleInput(DOWN);
		component.handleInput(ENTER);
		await Promise.resolve();
		await Promise.resolve();
		expect(onSubmit).not.toHaveBeenCalled();

		component.handleInput(SHIFT_TAB);
		component.handleInput(UP);
		component.handleInput(SPACE);
		component.handleInput(DOWN);
		component.handleInput(ENTER);
		await Promise.resolve();
		await Promise.resolve();
		expect(onSubmit).not.toHaveBeenCalled();
		component.handleInput(ENTER);

		expect(onPrompt).toHaveBeenCalledTimes(2);
		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit.mock.calls[0][0].results).toMatchObject([
			{ id: "q1", selectedOptions: ["Option A", "Option B"], customInput: "revised answer" },
		]);
	});

	it("multi-question, multi-select: Enter on a plain option advances, does not submit", () => {
		const onSubmit = vi.fn();
		const onCancel = vi.fn();
		const onPrompt = vi.fn();

		const questions: ExtensionAskDialogQuestion[] = [
			{
				id: "q1",
				question: "Choose multiple?",
				options: [{ label: "Option A" }, { label: "Option B" }],
				multi: true,
			},
			{
				id: "q2",
				question: "Second question?",
				options: [{ label: "Option C" }, { label: "Option D" }],
			},
		];

		const component = new AskDialogComponent(questions, {
			onSubmit,
			onCancel,
			onPrompt,
		});

		// Space toggles Option A; Enter on the plain option row confirms and
		// advances to Q2 instead of submitting the whole dialog (#8265 review).
		component.handleInput(SPACE);
		component.handleInput(ENTER);
		expect(onSubmit).not.toHaveBeenCalled();

		// On Q2: Down to Option D and Enter advances to the Submit tab.
		component.handleInput(DOWN);
		component.handleInput(ENTER);
		expect(onSubmit).not.toHaveBeenCalled();

		// On the Submit tab Enter submits once with both answers.
		component.handleInput(ENTER);
		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit.mock.calls[0][0].results).toEqual([
			{
				id: "q1",
				question: "Choose multiple?",
				options: ["Option A", "Option B"],
				multi: true,
				selectedOptions: ["Option A"],
				customInput: undefined,
				note: undefined,
				timedOut: undefined,
			},
			{
				id: "q2",
				question: "Second question?",
				options: ["Option C", "Option D"],
				multi: false,
				selectedOptions: ["Option D"],
				customInput: undefined,
				note: undefined,
				timedOut: undefined,
			},
		]);
	});

	it("defers a timeout that fires during a pending prompt and honors the resolved custom input", async () => {
		vi.useFakeTimers();
		const deferred = Promise.withResolvers<string | undefined>();
		const onPrompt = vi.fn().mockReturnValue(deferred.promise);
		const onSubmit = vi.fn();
		const onTimeout = vi.fn();
		const questions: ExtensionAskDialogQuestion[] = [
			{
				id: "q1",
				question: "First?",
				options: [{ label: "Option A" }, { label: "Option B" }],
			},
			{
				id: "q2",
				question: "Second?",
				options: [{ label: "Option C" }, { label: "Option D" }],
				recommended: 1,
			},
		];

		const component = new AskDialogComponent(
			questions,
			{ onSubmit, onCancel: vi.fn(), onPrompt },
			{ timeout: 1000, onTimeout },
		);

		// Open the "Other (type your own)" prompt on question 1.
		component.handleInput(DOWN);
		component.handleInput(DOWN);
		component.handleInput(ENTER);
		expect(onPrompt).toHaveBeenCalledTimes(1);

		// Timer expires while the prompt is pending: the timeout must be deferred,
		// not submit the recommended fallback out from under the user.
		vi.advanceTimersByTime(1000);
		expect(onTimeout).not.toHaveBeenCalled();
		expect(onSubmit).not.toHaveBeenCalled();

		// Resolving the prompt honors the typed answer, then runs the deferred
		// timeout handling exactly once.
		deferred.resolve("my answer");
		await Promise.resolve();
		await Promise.resolve();

		expect(onTimeout).toHaveBeenCalledTimes(1);
		expect(onSubmit).toHaveBeenCalledTimes(1);
		const results = onSubmit.mock.calls[0][0].results;
		expect(results[0].customInput).toBe("my answer");
		expect(results[0].selectedOptions).toEqual([]);
		expect(results[0].timedOut).toBeUndefined();
		expect(results[1].selectedOptions).toEqual(["Option D"]);
		expect(results[1].timedOut).toBe(true);
	});

	it("keeps a single-question custom prompt answer when timeout expires while the prompt is pending", async () => {
		vi.useFakeTimers();
		const deferred = Promise.withResolvers<string | undefined>();
		const onPrompt = vi.fn().mockReturnValue(deferred.promise);
		const onSubmit = vi.fn();
		const onTimeout = vi.fn();
		const questions: ExtensionAskDialogQuestion[] = [
			{
				id: "q1",
				question: "Only question?",
				options: [{ label: "Fallback" }],
			},
		];

		const component = new AskDialogComponent(
			questions,
			{ onSubmit, onCancel: vi.fn(), onPrompt },
			{ timeout: 1000, onTimeout },
		);

		component.handleInput(DOWN);
		component.handleInput(ENTER);
		expect(onPrompt).toHaveBeenCalledTimes(1);

		vi.advanceTimersByTime(1000);
		expect(onTimeout).not.toHaveBeenCalled();
		expect(onSubmit).not.toHaveBeenCalled();

		deferred.resolve("my answer");
		await Promise.resolve();
		await Promise.resolve();

		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onTimeout).not.toHaveBeenCalled();
		const result = onSubmit.mock.calls[0][0].results[0];
		expect(result.customInput).toBe("my answer");
		expect(result.selectedOptions).toEqual([]);
		expect(result.timedOut).toBeUndefined();
	});

	it("uses a noted non-recommended option as the timeout fallback", async () => {
		vi.useFakeTimers();
		const onPrompt = vi.fn().mockReturnValue(Promise.resolve("why B"));
		const onSubmit = vi.fn();
		const onTimeout = vi.fn();
		const questions: ExtensionAskDialogQuestion[] = [
			{
				id: "q1",
				question: "Choose one?",
				options: [{ label: "Option A" }, { label: "Option B" }],
				recommended: 0,
			},
		];

		const component = new AskDialogComponent(
			questions,
			{ onSubmit, onCancel: vi.fn(), onPrompt },
			{ timeout: 1000, onTimeout },
		);

		component.handleInput(DOWN);
		component.handleInput("n");
		await Promise.resolve();
		await Promise.resolve();

		vi.advanceTimersByTime(1000);

		expect(onTimeout).toHaveBeenCalledTimes(1);
		expect(onSubmit).toHaveBeenCalledTimes(1);
		const result = onSubmit.mock.calls[0][0].results[0];
		expect(result.selectedOptions).toEqual(["Option B"]);
		expect(result.note).toBe("why B");
		expect(result.timedOut).toBe(true);
	});

	it("preserves a pending note on a non-recommended option when deferred timeout submits", async () => {
		vi.useFakeTimers();
		const deferred = Promise.withResolvers<string | undefined>();
		const onPrompt = vi.fn().mockReturnValue(deferred.promise);
		const onSubmit = vi.fn();
		const onTimeout = vi.fn();
		const questions: ExtensionAskDialogQuestion[] = [
			{
				id: "q1",
				question: "Choose one?",
				options: [{ label: "Option A" }, { label: "Option B" }],
				recommended: 0,
			},
		];

		const component = new AskDialogComponent(
			questions,
			{ onSubmit, onCancel: vi.fn(), onPrompt },
			{ timeout: 1000, onTimeout },
		);

		component.handleInput(DOWN);
		component.handleInput("n");
		expect(onPrompt).toHaveBeenCalledTimes(1);

		vi.advanceTimersByTime(1000);
		expect(onTimeout).not.toHaveBeenCalled();
		expect(onSubmit).not.toHaveBeenCalled();

		deferred.resolve("why B");
		await Promise.resolve();
		await Promise.resolve();

		expect(onTimeout).toHaveBeenCalledTimes(1);
		expect(onSubmit).toHaveBeenCalledTimes(1);
		const result = onSubmit.mock.calls[0][0].results[0];
		expect(result.selectedOptions).toEqual(["Option B"]);
		expect(result.note).toBe("why B");
		expect(result.timedOut).toBe(true);
	});

	it("resets the inactivity countdown on user input after the closed/prompt guard", () => {
		vi.useFakeTimers();
		const onTimeout = vi.fn();
		const onSubmit = vi.fn();
		const questions: ExtensionAskDialogQuestion[] = [
			{
				id: "q1",
				question: "Choose one?",
				options: [{ label: "Option A" }, { label: "Option B" }],
			},
		];

		const component = new AskDialogComponent(
			questions,
			{ onSubmit, onCancel: vi.fn(), onPrompt: vi.fn() },
			{ timeout: 5000, onTimeout },
		);

		// Advance most of the timeout window.
		vi.advanceTimersByTime(4000);
		expect(onTimeout).not.toHaveBeenCalled();

		// User input (DOWN) should reset the countdown.
		component.handleInput(DOWN);

		// Advancing past the *original* deadline must NOT fire the timeout —
		// the reset moved the deadline forward by the interaction.
		vi.advanceTimersByTime(2000);
		expect(onTimeout).not.toHaveBeenCalled();

		// Advancing the remaining time after the reset DOES fire.
		vi.advanceTimersByTime(3000);
		expect(onTimeout).toHaveBeenCalledTimes(1);
	});

	it("hands the custom answer prompt the whole question, unwrapped", async () => {
		const onPrompt = vi.fn().mockReturnValue(Promise.resolve("custom"));
		const longQuestion = "This is a very long\nmulti-line question ".repeat(20);
		const questions: ExtensionAskDialogQuestion[] = [
			{
				id: "q1",
				question: longQuestion,
				options: [{ label: "Option A" }],
			},
		];

		const component = new AskDialogComponent(questions, {
			onSubmit: vi.fn(),
			onCancel: vi.fn(),
			onPrompt,
		});

		// Navigate to "Other" and press Enter to trigger the custom prompt.
		component.handleInput(DOWN);
		component.handleInput(ENTER);
		await Promise.resolve();
		await Promise.resolve();

		expect(onPrompt).toHaveBeenCalledTimes(1);
		// Bounding to the terminal is the prompt's job (HookEditorOptions.question): native hosts show all of it.
		expect(onPrompt.mock.calls[0][0]).toEqual({ title: "Custom answer", question: longQuestion });
	});

	it("scrolls question rows when cursor moves below the viewport", () => {
		const originalRows = Object.getOwnPropertyDescriptor(process.stdout, "rows");
		Object.defineProperty(process.stdout, "rows", { configurable: true, value: 24 });
		try {
			const options = Array.from({ length: 30 }, (_, i) => ({
				label: `Option ${String(i + 1).padStart(2, "0")}`,
			}));
			const questions: ExtensionAskDialogQuestion[] = [{ id: "q1", question: "Pick one?", options }];
			const component = new AskDialogComponent(questions, {
				onSubmit: vi.fn(),
				onCancel: vi.fn(),
				onPrompt: vi.fn(),
			});
			const renderAt = (width: number): string => stripVTControlCharacters(component.render(width).join("\n"));

			const initial = renderAt(60);
			expect(initial).toContain("Option 01");
			expect(initial).not.toContain("Option 30");
			expect(initial).toContain("↓ scroll");

			for (let i = 0; i < 28; i++) component.handleInput(DOWN);
			const scrolled = renderAt(60);
			expect(scrolled).not.toContain("Option 01");
			expect(scrolled).toContain("Option 29");
		} finally {
			if (originalRows) Object.defineProperty(process.stdout, "rows", originalRows);
			else Reflect.deleteProperty(process.stdout, "rows");
		}
	});

	it("multi-select: Enter submits an empty selection instead of dead-ending", () => {
		const onSubmit = vi.fn();
		const questions: ExtensionAskDialogQuestion[] = [
			{
				id: "q1",
				question: "Choose multiple?",
				options: [{ label: "Option A" }, { label: "Option B" }],
				multi: true,
			},
		];

		const component = new AskDialogComponent(questions, {
			onSubmit,
			onCancel: vi.fn(),
			onPrompt: vi.fn(),
		});

		// Enter with nothing selected submits the empty selection rather than
		// toggling or blocking on the Submit tab.
		component.handleInput(ENTER);

		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit.mock.calls[0][0].results[0].selectedOptions).toEqual([]);
	});

	it("renders every option's preview inline, not only the highlighted one", () => {
		const questions: ExtensionAskDialogQuestion[] = [
			{
				id: "q1",
				question: "Pick one?",
				options: [
					{ label: "Alpha", preview: "PREVIEW-ALPHA" },
					{ label: "Bravo", preview: "PREVIEW-BRAVO" },
					{ label: "Charlie" },
				],
			},
		];
		const component = new AskDialogComponent(questions, {
			onSubmit: vi.fn(),
			onCancel: vi.fn(),
			onPrompt: vi.fn(),
		});
		// Cursor defaults to option 0; both previews must be visible without navigating.
		const out = stripVTControlCharacters(component.render(80).join("\n"));
		expect(out).toContain("PREVIEW-ALPHA");
		expect(out).toContain("PREVIEW-BRAVO");
	});

	it("renders inline preview text in the primary text colour", () => {
		const component = new AskDialogComponent(
			[{ id: "q1", question: "Pick one?", options: [{ label: "Alpha", preview: "PREVIEW-BODY" }] }],
			{ onSubmit: vi.fn(), onCancel: vi.fn(), onPrompt: vi.fn() },
		);
		const previewLine = component.render(80).find(line => line.includes("PREVIEW-BODY")) ?? "";
		// The colour opens right before the text and stays open across the row's padding.
		const opening = (color: "text" | "muted") => `${theme.fg(color, "X").split("X")[0]}PREVIEW-BODY`;
		expect(opening("text")).not.toBe(opening("muted"));
		expect(previewLine).toContain(opening("text"));
		expect(previewLine).not.toContain(opening("muted"));
	});

	it("refreshes cached preview styling after theme invalidation", async () => {
		const createComponent = (): AskDialogComponent =>
			new AskDialogComponent(
				[{ id: "q1", question: "Pick one?", options: [{ label: "Alpha", preview: "CACHE-PREVIEW" }] }],
				{ onSubmit: vi.fn(), onCancel: vi.fn(), onPrompt: vi.fn() },
			);
		const previewLine = (component: AskDialogComponent): string =>
			component.render(80).find(line => line.includes("CACHE-PREVIEW")) ?? "";
		const originalTheme = darkTheme;
		if (!originalTheme) throw new Error("Failed to load dark theme");
		const lightTheme = await getThemeByName("light");
		if (!lightTheme) throw new Error("Failed to load light theme");
		const cachedComponent = createComponent();
		const before = previewLine(cachedComponent);
		expect(stripVTControlCharacters(before)).toContain("│ CACHE-PREVIEW");
		try {
			setThemeInstance(lightTheme);
			const stale = previewLine(cachedComponent);
			const fresh = previewLine(createComponent());
			expect(stripVTControlCharacters(stale)).toBe(stripVTControlCharacters(fresh));
			expect(stale).not.toBe(fresh);

			cachedComponent.invalidate();
			expect(previewLine(cachedComponent)).toBe(fresh);
		} finally {
			setThemeInstance(originalTheme);
			cachedComponent.invalidate();
		}
	});

	it("keeps the memoized overflowing render identical to the initial width-adjusted render", () => {
		const originalRows = Object.getOwnPropertyDescriptor(process.stdout, "rows");
		Object.defineProperty(process.stdout, "rows", { configurable: true, value: 24 });
		try {
			const edgeLine = `${"X".repeat(67)}Ω`;
			const filler = Array.from({ length: 30 }, (_, index) => `filler-${index}`).join("\n");
			const component = new AskDialogComponent(
				[
					{
						id: "q1",
						question: "Inspect?",
						options: [{ label: "Alpha", preview: `\`\`\`\n${edgeLine}\n${filler}\n\`\`\`` }],
					},
				],
				{ onSubmit: vi.fn(), onCancel: vi.fn(), onPrompt: vi.fn() },
			);

			const initial = render(component);
			const cached = render(component);
			expect(initial).toContain("Ω");
			expect(cached).toBe(initial);
		} finally {
			if (originalRows) Object.defineProperty(process.stdout, "rows", originalRows);
			else Reflect.deleteProperty(process.stdout, "rows");
		}
	});

	it("pages through an inline preview taller than the question viewport", () => {
		const originalRows = Object.getOwnPropertyDescriptor(process.stdout, "rows");
		Object.defineProperty(process.stdout, "rows", { configurable: true, value: 24 });
		try {
			const previewLines = Array.from({ length: 80 }, (_, index) => {
				if (index === 0) return "PREVIEW-FIRST";
				if (index === 40) return "PREVIEW-MIDDLE";
				if (index === 79) return "PREVIEW-LAST";
				return `preview-line-${index}`;
			});
			const questions: ExtensionAskDialogQuestion[] = [
				{
					id: "q1",
					question: "Inspect the preview?",
					options: [{ label: "Plain" }, { label: "Alpha", preview: `\`\`\`\n${previewLines.join("\n")}\n\`\`\`` }],
				},
			];
			const component = new AskDialogComponent(questions, {
				onSubmit: vi.fn(),
				onCancel: vi.fn(),
				onPrompt: vi.fn(),
			});

			let out = render(component);
			expect(out).toContain("PREVIEW-FIRST");
			expect(out).not.toContain("PREVIEW-MIDDLE");
			expect(out).not.toContain("PREVIEW-LAST");
			expect(out).toContain("↓ scroll");
			component.handleInput(DOWN);
			for (let page = 0; page < 4; page++) component.handleInput(PAGE_DOWN);
			out = render(component);
			expect(out).toContain("PREVIEW-MIDDLE");
			component.handleInput(DOWN);
			out = render(component);
			expect(out).toContain("Other (type your own)");
			expect(out).not.toContain("PREVIEW-MIDDLE");
			component.handleInput(UP);
			out = render(component);
			expect(out).toContain("PREVIEW-FIRST");
			for (let page = 0; page < 10; page++) {
				component.handleInput(PAGE_DOWN);
				out = render(component);
			}
			expect(out).toContain("PREVIEW-LAST");
			expect(out).not.toContain("Other (type your own)");
			component.handleInput(DOWN);
			out = render(component);
			expect(out).toContain("Other (type your own)");
			component.handleInput(UP);
			out = render(component);
			for (let page = 0; page < 10; page++) {
				component.handleInput(PAGE_UP);
				out = render(component);
			}
			expect(out).toContain("PREVIEW-FIRST");
		} finally {
			if (originalRows) Object.defineProperty(process.stdout, "rows", originalRows);
			else Reflect.deleteProperty(process.stdout, "rows");
		}
	});

	it("keeps a selected inline preview visible when its row fits the viewport", () => {
		const originalRows = Object.getOwnPropertyDescriptor(process.stdout, "rows");
		Object.defineProperty(process.stdout, "rows", { configurable: true, value: 24 });
		try {
			const options = [
				...Array.from({ length: 8 }, (_, index) => ({ label: `Plain ${index}` })),
				{ label: "Target", preview: "```\nPREVIEW-SHORT-FIRST\npreview-short-middle\nPREVIEW-SHORT-LAST\n```" },
				...Array.from({ length: 8 }, (_, index) => ({ label: `After ${index}` })),
			];
			const component = new AskDialogComponent([{ id: "q1", question: "Pick one?", options }], {
				onSubmit: vi.fn(),
				onCancel: vi.fn(),
				onPrompt: vi.fn(),
			});

			for (let index = 0; index < 8; index++) component.handleInput(DOWN);
			let out = render(component);
			expect(out).toContain("PREVIEW-SHORT-FIRST");
			expect(out).toContain("PREVIEW-SHORT-LAST");
			expect(out).toMatch(/[↓↑↕] scroll/);
			component.handleInput(PAGE_DOWN);
			out = render(component);
			expect(out).toContain("PREVIEW-SHORT-FIRST");
			expect(out).toContain("PREVIEW-SHORT-LAST");
			expect(out).toMatch(/[↓↑↕] scroll/);
		} finally {
			if (originalRows) Object.defineProperty(process.stdout, "rows", originalRows);
			else Reflect.deleteProperty(process.stdout, "rows");
		}
	});

	it("does not repeat the tab chip in the question line", () => {
		const questions: ExtensionAskDialogQuestion[] = [
			{ id: "q1", question: "First question?", header: "Alpha", options: [{ label: "A" }] },
			{ id: "q2", question: "Second question?", header: "Beta", options: [{ label: "B" }] },
		];
		const component = new AskDialogComponent(questions, {
			onSubmit: vi.fn(),
			onCancel: vi.fn(),
			onPrompt: vi.fn(),
		});
		const output = render(component);
		// Tab bar still shows the chip…
		expect(output).toContain("Alpha");
		// …but the question line is just the question, not "[Alpha] First question?".
		expect(output).toContain("First question?");
		expect(output).not.toContain("[Alpha]");
	});

	it("renders fenced diff questions as blocks separate from prose", () => {
		const component = new AskDialogComponent(
			[
				{
					id: "diff",
					question: "Review this patch:\n```diff\n-old()\n+new()\n```",
					options: [{ label: "Apply" }, { label: "Reject" }],
				},
			],
			{ onSubmit: vi.fn(), onCancel: vi.fn(), onPrompt: vi.fn() },
		);

		const rows = render(component).split("\n");
		const questionRow = rows.findIndex(row => row.includes("Review this patch:"));
		const deletionRow = rows.findIndex(row => row.includes("-old()"));
		const additionRow = rows.findIndex(row => row.includes("+new()"));
		expect(questionRow).toBeGreaterThanOrEqual(0);
		expect(deletionRow).toBeGreaterThanOrEqual(0);
		expect(deletionRow).toBeGreaterThan(questionRow);
		expect(additionRow).toBeGreaterThan(deletionRow);
		expect(rows[deletionRow]).not.toContain("+new()");
	});

	it("bounds in-body question header for long multi-line questions", () => {
		const onSubmit = vi.fn();
		const longQuestion = "This is a very long question ".repeat(30);
		const questions: ExtensionAskDialogQuestion[] = [
			{
				id: "q1",
				question: longQuestion,
				options: [{ label: "Option A" }, { label: "Option B" }],
			},
		];

		const component = new AskDialogComponent(questions, {
			onSubmit,
			onCancel: vi.fn(),
			onPrompt: vi.fn(),
		});

		// The rendered body must not blow out with the full 30-line question.
		// The header is capped to MAX_HEADER_ROWS lines.
		const output = render(component);
		// The question text should appear but be truncated — verify it does
		// not contain the full repeated text (30 copies would be ~870 chars).
		expect(output).toContain("This is a very long question");
		// Count occurrences of the repeated phrase — should be far fewer than 30.
		const matches = output.match(/This is a very long question/g);
		expect(matches?.length ?? 0).toBeLessThan(10);
	});

	it("expands a truncated question header on Ctrl+O and collapses on a second press", () => {
		const longQuestion = "This is a very long question ".repeat(200);
		const component = new AskDialogComponent(
			[
				{
					id: "q1",
					question: longQuestion,
					options: [{ label: "Option A" }, { label: "Option B" }],
				},
			],
			{
				onSubmit: vi.fn(),
				onCancel: vi.fn(),
				onPrompt: vi.fn(),
			},
		);

		const collapsed = render(component);
		const collapsedCount = collapsed.match(/This is a very long question/g)?.length ?? 0;
		expect(collapsedCount).toBeLessThan(10);

		component.handleInput("\x0f");
		const expanded = render(component);
		const expandedCount = expanded.match(/This is a very long question/g)?.length ?? 0;
		expect(expandedCount).toBeGreaterThan(collapsedCount);
		const cap = Math.max(12, Math.floor((process.stdout.rows || 40) * 0.7));
		expect(component.render(80).length).toBeLessThanOrEqual(cap);
		// Wrapping can split a few phrases across lines; require a clearly
		// larger header rather than an exact copy count.
		expect(expandedCount).toBeGreaterThanOrEqual(15);

		component.handleInput("\x0f");
		const recollapsed = render(component);
		expect(recollapsed.match(/This is a very long question/g)?.length ?? 0).toBe(collapsedCount);
	});

	it("does not consume expansion while the submit tab hides the question header", () => {
		const component = new AskDialogComponent(
			[
				{
					id: "q1",
					question: "This is a very long question ".repeat(30),
					options: [{ label: "Option A" }],
					multi: true,
				},
			],
			{ onSubmit: vi.fn(), onCancel: vi.fn(), onPrompt: vi.fn() },
		);
		component.render(80);
		expect(component.toggleQuestionExpansion()).toBe(true);

		component.handleInput(SHIFT_TAB);
		expect(component.toggleQuestionExpansion()).toBe(false);
	});

	it("leaves a short question unchanged and does not advertise expand", () => {
		const component = new AskDialogComponent(
			[{ id: "q1", question: "Choose one?", options: [{ label: "Option A" }] }],
			{ onSubmit: vi.fn(), onCancel: vi.fn(), onPrompt: vi.fn() },
		);
		const before = render(component);
		expect(component.toggleQuestionExpansion()).toBe(false);
		expect(render(component)).toBe(before);
	});
	it("expands truncated option descriptions on Ctrl+O and collapses on a second press", () => {
		const longDescription = "This is a very long description ".repeat(30);
		const component = new AskDialogComponent(
			[
				{
					id: "q1",
					question: "Choose one?",
					options: [{ label: "Option A", description: longDescription }, { label: "Option B" }],
				},
			],
			{ onSubmit: vi.fn(), onCancel: vi.fn(), onPrompt: vi.fn() },
		);

		const collapsed = render(component);
		const collapsedCount = collapsed.match(/This is a very long description/g)?.length ?? 0;
		expect(collapsedCount).toBeLessThan(10);
		expect(component.toggleQuestionExpansion()).toBe(true);

		const expanded = render(component);
		const expandedCount = expanded.match(/This is a very long description/g)?.length ?? 0;
		expect(expandedCount).toBeGreaterThan(collapsedCount);
		expect(expandedCount).toBeGreaterThanOrEqual(10);

		component.handleInput("\x0f");
		const recollapsed = render(component);
		expect(recollapsed.match(/This is a very long description/g)?.length ?? 0).toBe(collapsedCount);
	});

	it("does not advertise expand for short option descriptions", () => {
		const component = new AskDialogComponent(
			[
				{
					id: "q1",
					question: "Choose one?",
					options: [{ label: "Option A", description: "Short description." }],
				},
			],
			{ onSubmit: vi.fn(), onCancel: vi.fn(), onPrompt: vi.fn() },
		);
		const before = render(component);
		expect(component.toggleQuestionExpansion()).toBe(false);
		expect(render(component)).toBe(before);
	});

	it("wraps long option labels onto indented continuation lines instead of truncating", () => {
		const onSubmit = vi.fn();
		const tail = "UNIQUE_TAIL_MARKER_8654";
		const longLabel = `${"This is a deliberately long option label ".repeat(4)}${tail}`;
		const questions: ExtensionAskDialogQuestion[] = [
			{
				id: "q1",
				question: "Pick one?",
				options: [{ label: longLabel }, { label: "Short" }],
			},
		];

		const component = new AskDialogComponent(questions, {
			onSubmit,
			onCancel: vi.fn(),
			onPrompt: vi.fn(),
		});

		const output = render(component);
		// The unique label tail must be present — no ellipsis truncation.
		expect(output).toContain(tail);
		expect(output).not.toContain("…");
		// The first line carries the cursor glyph; continuation lines are
		// indented under the marker so the cursor stays visually anchored.
		const lines = output.split("\n");
		const first = lines.find(line => line.includes("This is a deliberately")) ?? "";
		const continuation = lines.find(line => line.includes("option label") && !line.includes("❯")) ?? "";
		expect(first).toMatch(/│ ❯/);
		expect(continuation).toMatch(/│ {3}/);
	});

	it("does not wrap an option label that fits the dialog content width", () => {
		const component = new AskDialogComponent(
			[{ id: "q1", question: "Pick one?", options: [{ label: "x".repeat(70) }] }],
			{ onSubmit: vi.fn(), onCancel: vi.fn(), onPrompt: vi.fn() },
		);

		const output = render(component);
		expect(output.split("\n").filter(line => line.includes("x"))).toHaveLength(1);
	});

	it("Other editor cancel returns to the option list without submitting", async () => {
		const onPrompt = vi.fn().mockReturnValue(Promise.resolve(undefined));
		const onSubmit = vi.fn();
		const onCancel = vi.fn();
		const questions: ExtensionAskDialogQuestion[] = [
			{
				id: "q1",
				question: "Choose one?",
				options: [{ label: "Option A" }, { label: "Option B" }],
			},
		];

		const component = new AskDialogComponent(questions, {
			onSubmit,
			onCancel,
			onPrompt,
		});

		// Navigate to "Other" and press Enter to open the custom input prompt.
		component.handleInput(DOWN);
		component.handleInput(DOWN);
		component.handleInput(ENTER);
		await Promise.resolve();
		await Promise.resolve();

		// The prompt was cancelled (returns undefined). The dialog must stay
		// open — no submit, no cancel.
		expect(onPrompt).toHaveBeenCalledTimes(1);
		expect(onSubmit).not.toHaveBeenCalled();
		expect(onCancel).not.toHaveBeenCalled();

		// The dialog should still be usable: select Option A and submit.
		component.handleInput("\x1b[A"); // UP to Option B
		component.handleInput("\x1b[A"); // UP to Option A
		component.handleInput(ENTER);

		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit.mock.calls[0][0].results[0].selectedOptions).toEqual(["Option A"]);
	});

	it("keeps a fixed spawn-time height across tabs, clamped to 70% of the terminal", () => {
		const questions: ExtensionAskDialogQuestion[] = [
			{
				id: "q1",
				question: "Pick one?",
				options: [{ label: "Option A" }, { label: "Option B" }],
				multi: true,
			},
		];
		const component = new AskDialogComponent(questions, {
			onSubmit: vi.fn(),
			onCancel: vi.fn(),
			onPrompt: vi.fn(),
		});
		const cap = Math.max(12, Math.floor((process.stdout.rows || 40) * 0.7));
		const questionTab = component.render(80);
		expect(questionTab.length).toBeLessThanOrEqual(cap);

		// The submit tab renders at exactly the same height — the box is
		// sized once from the tallest tab, not per-tab content.
		component.handleInput(TAB);
		const submitTab = component.render(80);
		expect(submitTab.length).toBe(questionTab.length);

		// Toggling an option (which changes the review summary) does not
		// resize the box either.
		component.handleInput(SHIFT_TAB);
		component.handleInput(SPACE);
		expect(component.render(80).length).toBe(questionTab.length);
	});

	describe("in a short split pane", () => {
		const longQuestion = "This is a very long question ".repeat(30);
		const options = Array.from({ length: 12 }, (_, index) => ({
			label: `Option ${index}`,
			description: "Detail ".repeat(30),
		}));
		const single: ExtensionAskDialogQuestion[] = [{ id: "q1", question: longQuestion, options }];
		const tabbed: ExtensionAskDialogQuestion[] = [
			{ id: "q1", question: longQuestion, options },
			{ id: "q2", question: "Second?", options, multi: true },
		];
		function paneDialog(questions: ExtensionAskDialogQuestion[], paneRows: number): AskDialogComponent {
			// The pane's own row count, which `process.stdout.rows` (unset here) does not report.
			const tui = { terminal: { rows: paneRows, columns: 80 }, requestRender: vi.fn() } as unknown as TUI;
			return new AskDialogComponent(
				questions,
				{ onSubmit: vi.fn(), onCancel: vi.fn(), onPrompt: vi.fn() },
				{ tui, undoCountdownMs: 10_000 },
			);
		}

		// Chrome (5) + one title row + one body row is the smallest panel; a tab bar adds a row.
		it.each([
			["a single question", single, [7, 8, 10, 12, 13, 16]],
			["several questions", tabbed, [8, 10, 12, 13, 16]],
		])("never renders %s taller than the pane, collapsed or expanded", (_label, questions, paneSizes) => {
			for (const paneRows of paneSizes) {
				const component = paneDialog(questions, paneRows);
				expect(component.render(80).length).toBeLessThanOrEqual(paneRows);
				component.handleInput("\x0f");
				expect(component.render(80).length).toBeLessThanOrEqual(paneRows);
			}
		});

		it("caps the collapsed title below MAX_HEADER_ROWS so the option list keeps its rows", () => {
			// 13 rows: the panel is 12 tall, 5 of chrome and 5 of body leave 2 for a title that wraps to more.
			const rows = paneDialog(single, 13)
				.render(80)
				.map(line => stripVTControlCharacters(line));
			expect(rows).toHaveLength(12);
			expect(rows.filter(row => row.includes("This is a very long question"))).toHaveLength(2);
			expect(rows.filter(row => row.includes("Option "))).not.toHaveLength(0);
		});

		it("keeps the two-row undo banner inside the pane", () => {
			vi.useFakeTimers();
			// Chrome with the wrapped banner is 6 rows, so 8 is the smallest pane that holds it.
			for (const paneRows of [8, 10, 13]) {
				const component = paneDialog(single, paneRows);
				component.handleInput(ENTER);
				const rows = component.render(80).map(line => stripVTControlCharacters(line));
				expect(rows.filter(row => row.includes("ОТМЕНИТЬ"))).toHaveLength(2);
				expect(rows.length).toBeLessThanOrEqual(paneRows);
			}
		});
	});

	it("clears the custom answer when the Other prompt is submitted empty", async () => {
		const onPrompt = vi.fn();
		const onSubmit = vi.fn();
		const questions: ExtensionAskDialogQuestion[] = [
			{
				id: "q1",
				question: "Choose multiple?",
				options: [{ label: "Option A" }, { label: "Option B" }],
				multi: true,
			},
		];
		const component = new AskDialogComponent(questions, {
			onSubmit,
			onCancel: vi.fn(),
			onPrompt,
		});

		// Set a custom answer via Other.
		onPrompt.mockReturnValueOnce(Promise.resolve("my custom answer"));
		component.handleInput(DOWN); // Option B
		component.handleInput(DOWN); // Other
		component.handleInput(ENTER);
		await Promise.resolve();
		await Promise.resolve();
		expect(render(component)).toContain("my custom answer");

		// Return from review to edit the saved custom answer.
		component.handleInput(SHIFT_TAB);
		onPrompt.mockReturnValueOnce(Promise.resolve(""));
		component.handleInput(ENTER);
		await Promise.resolve();
		await Promise.resolve();
		expect(onSubmit).not.toHaveBeenCalled();
		expect(render(component)).not.toContain("my custom answer");

		// Submitting confirms nothing was kept.
		component.handleInput(TAB);
		component.handleInput(ENTER);
		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit.mock.calls[0][0].results[0].customInput).toBeUndefined();
	});

	it("returns images pasted into the custom answer and supplies them again when it is edited", async () => {
		const image: ImageContent = { type: "image", data: "image-data", mimeType: "image/png" };
		const onImagePrompt = vi
			.fn()
			.mockResolvedValueOnce({ text: "see [Image #1]", images: [image] })
			.mockResolvedValueOnce({ text: "see [Image #1] again", images: [image] });
		const onSubmit = vi.fn();
		const component = new AskDialogComponent(
			[{ id: "q1", question: "Choose multiple?", options: [{ label: "Option A" }], multi: true }],
			{ onSubmit, onCancel: vi.fn(), onPrompt: vi.fn(), onImagePrompt },
		);

		component.handleInput(DOWN); // Other
		component.handleInput(ENTER);
		await Promise.resolve();
		await Promise.resolve();
		component.handleInput(SHIFT_TAB);
		component.handleInput(ENTER);
		await Promise.resolve();
		await Promise.resolve();
		component.handleInput(ENTER);

		expect(onImagePrompt.mock.calls[1][1]).toEqual({ text: "see [Image #1]", images: [image] });
		expect(onSubmit.mock.calls[0][0].results[0]).toMatchObject({
			customInput: "see [Image #1] again",
			customInputImages: [image],
		});
	});

	it("reopens a cancelled Other prompt with its draft, leaving the submitted answer unchanged (#18211)", async () => {
		const onPrompt = vi
			.fn()
			.mockResolvedValueOnce("first")
			.mockResolvedValueOnce({ draft: { text: "first, then more" } })
			.mockResolvedValueOnce({ draft: { text: "  " } })
			.mockResolvedValueOnce(undefined);
		const onSubmit = vi.fn();
		const component = new AskDialogComponent(
			[{ id: "q1", question: "Choose multiple?", options: [{ label: "Option A" }], multi: true }],
			{ onSubmit, onCancel: vi.fn(), onPrompt },
		);
		const openOther = async () => {
			component.handleInput(ENTER);
			await Promise.resolve();
			await Promise.resolve();
		};

		component.handleInput(DOWN); // Other
		await openOther();
		component.handleInput(SHIFT_TAB);
		await openOther(); // cancelled with a draft
		await openOther(); // cancelled after blanking it
		await openOther();

		expect(onPrompt.mock.calls.map(call => call[1])).toEqual([undefined, "first", "first, then more", "first"]);
		// The answered Other row keeps its inline editor, which takes Tab before
		// Enter moves on to the review tab; Enter there submits.
		component.handleInput(TAB);
		component.handleInput(ENTER);
		component.handleInput(ENTER);
		expect(onSubmit.mock.calls[0][0].results[0].customInput).toBe("first");
	});

	it("drops custom-answer images when the custom answer is cleared", async () => {
		const image: ImageContent = { type: "image", data: "image-data", mimeType: "image/png" };
		const onImagePrompt = vi
			.fn()
			.mockResolvedValueOnce({ text: "[Image #1]", images: [image] })
			.mockResolvedValueOnce({ text: "" });
		const onSubmit = vi.fn();
		const component = new AskDialogComponent(
			[{ id: "q1", question: "Choose multiple?", options: [{ label: "Option A" }], multi: true }],
			{ onSubmit, onCancel: vi.fn(), onPrompt: vi.fn(), onImagePrompt },
		);

		component.handleInput(DOWN); // Other
		component.handleInput(ENTER);
		await Promise.resolve();
		await Promise.resolve();
		component.handleInput(SHIFT_TAB);
		component.handleInput(ENTER);
		await Promise.resolve();
		await Promise.resolve();
		component.handleInput(TAB);
		component.handleInput(ENTER);

		const submitted = onSubmit.mock.calls[0][0].results[0];
		expect(submitted.customInput).toBeUndefined();
		expect(submitted.customInputImages).toBeUndefined();
	});

	it("normalizes malformed questions so render and submit do not crash", () => {
		const onSubmit = vi.fn();
		// A question entry that reaches the live dialog without a string
		// `question` field (e.g. via the askDialog extension surface) used to
		// throw `replaceTabs(undefined)` and take down the whole TUI.
		const questions = [{ id: "q1", options: [{ label: "Option A" }] }] as unknown as ExtensionAskDialogQuestion[];

		const component = new AskDialogComponent(questions, {
			onSubmit,
			onCancel: vi.fn(),
			onPrompt: vi.fn(),
		});

		expect(() => render(component)).not.toThrow();

		component.handleInput(ENTER);
		expect(onSubmit).toHaveBeenCalledTimes(1);
		const result = onSubmit.mock.calls[0][0].results[0];
		expect(result.question).toBe("");
		expect(result.selectedOptions).toEqual(["Option A"]);
	});

	it("sanitizes carriage-return runs so degenerate model args render as prose", () => {
		// GLM-via-OpenRouter degeneration: `\r` runs injected between words in
		// JSON string values. CommonMark treats a lone `\r` as a line ending, so
		// an unsanitized description/preview used to splatter one word per row.
		const component = new AskDialogComponent(
			[
				{
					id: "q3a",
					question: "Q3\r\rA\r\r —\r\r Fallback\r\r path\r\r.\r\r What\r\r happens\r\r?",
					header: "Fallback\r\r path",
					options: [
						{
							label: "Abort\r\r \r\r+\r\r log",
							description: "The\r\r worker\r\r pool\r\r sees\r\r nothing\r\r.",
							preview: 'idle\r\r loop\r\r:\r\n\r\r \r\r if\r\r "done"\r\r in\r\r state',
						},
						{ label: "Continue\r\r anyway" },
					],
				},
			],
			{ onSubmit: vi.fn(), onCancel: vi.fn(), onPrompt: vi.fn() },
		);

		const rendered = render(component);
		expect(rendered).not.toContain("\r");
		expect(rendered).toContain("Q3 A  —  Fallback  path .  What  happens ?");
		expect(rendered).toContain("Abort   +  log");
		expect(rendered).toContain("The  worker  pool  sees  nothing .");
		expect(rendered).toContain("idle  loop :");
		expect(rendered).toContain('if  "done"  in  state');
	});

	it("sanitizes carriage returns in question ids used as tab labels", () => {
		const component = new AskDialogComponent(
			[
				{
					id: "q\r\r3a",
					question: "Pick one?",
					options: [{ label: "Alpha" }, { label: "Beta" }],
				},
				{
					id: "q3b",
					question: "Pick another?",
					options: [{ label: "Gamma" }],
				},
			],
			{ onSubmit: vi.fn(), onCancel: vi.fn(), onPrompt: vi.fn() },
		);

		const rendered = render(component);
		expect(rendered).not.toContain("\r");
		expect(rendered).toContain("q 3a");
		expect(rendered).toContain("q3b");
	});

	it("echoes extension-supplied question ids verbatim in results", () => {
		// The id is a caller correlation key: display sanitizes it (tab
		// labels), but submitted results must carry the original value or
		// code indexing the response by request id will miss.
		const onSubmit = vi.fn();
		const component = new AskDialogComponent(
			[{ id: "q\r\r3a", question: "Pick one?", options: [{ label: "Alpha" }, { label: "Beta" }] }],
			{ onSubmit, onCancel: vi.fn(), onPrompt: vi.fn() },
		);

		expect(render(component)).not.toContain("\r");

		component.handleInput(ENTER);
		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit.mock.calls[0][0].results[0].id).toBe("q\r\r3a");
	});

	it("echoes the extension-supplied question verbatim in results", () => {
		// The question text is echoed in results like ids and labels: the
		// guest path returns it verbatim, so the local dialog must too —
		// display sanitizes (title rows), results echo the original.
		const onSubmit = vi.fn();
		const component = new AskDialogComponent(
			[{ id: "q1", question: "Pick\rnow?", options: [{ label: "Alpha" }, { label: "Beta" }] }],
			{ onSubmit, onCancel: vi.fn(), onPrompt: vi.fn() },
		);

		const rendered = render(component);
		expect(rendered).not.toContain("\r");
		expect(rendered).toContain("Pick now?");

		component.handleInput(ENTER);
		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit.mock.calls[0][0].results[0].question).toBe("Pick\rnow?");
	});

	it("disambiguates local rows that sanitize alike, echoing originals", () => {
		// Same display contract as the guest selector: colliding rows take a
		// numeric suffix and sentinel matches never mimic the action row —
		// results still echo the original correlation values.
		const onSubmit = vi.fn();
		const component = new AskDialogComponent(
			[
				{
					id: "q1",
					question: "Pick?",
					options: [{ label: "Retry\rnow" }, { label: "Retry now" }, { label: "Chat\rabout this" }],
				},
			],
			{ onSubmit, onCancel: vi.fn(), onPrompt: vi.fn() },
		);

		const rendered = render(component);
		expect(rendered).not.toContain("\r");
		expect(rendered).toContain("Retry now (2)");
		expect(rendered).toContain("Chat about this (2)");

		component.handleInput(ENTER);
		expect(onSubmit).toHaveBeenCalledTimes(1);
		const result = onSubmit.mock.calls[0][0].results[0];
		expect(result.options).toEqual(["Retry\rnow", "Retry now", "Chat\rabout this"]);
		expect(result.selectedOptions).toEqual(["Retry\rnow"]);
	});

	it("disambiguates rows the recommendation badge collides", () => {
		// Badging happens before disambiguation: a recommended `Retry\rnow`
		// and a literal `Retry now (Recommended)` would otherwise render two
		// identical rows with different result values.
		const component = new AskDialogComponent(
			[
				{
					id: "q1",
					question: "Pick?",
					options: [{ label: "Retry\rnow" }, { label: "Retry now (Recommended)" }],
					recommended: 0,
				},
			],
			{ onSubmit: vi.fn(), onCancel: vi.fn(), onPrompt: vi.fn() },
		);

		const rendered = render(component);
		expect(rendered).not.toContain("\r");
		const rows = rendered.split("\n").filter(line => line.includes("Retry now (Recommended)"));
		expect(rows).toHaveLength(2);
		expect(rows[1]).toContain("Retry now (Recommended) (2)");
	});

	it("renders preattentive selectedBg highlight on selected row, distinct (Recommended) badge, Risk warning, and muted unselected options", () => {
		const component = new AskDialogComponent(
			[
				{
					id: "q1",
					question: "Choose deployment strategy?",
					options: [
						{
							label: "Исход А: Canary rollout",
							description: "Gradual traffic shift. Риск: minimal latency spike",
						},
						{
							label: "Исход Б: Direct cutover",
							description: "Immediate switch. Risk: brief downtime",
						},
					],
					recommended: 0,
				},
			],
			{ onSubmit: vi.fn(), onCancel: vi.fn(), onPrompt: vi.fn() },
		);

		const rawLines = component.render(80);
		const selectedLine =
			rawLines.find(line => stripVTControlCharacters(line).includes("Исход А: Canary rollout")) ?? "";
		const unselectedLine =
			rawLines.find(line => stripVTControlCharacters(line).includes("Исход Б: Direct cutover")) ?? "";
		const descLine = rawLines.find(line => stripVTControlCharacters(line).includes("Риск:")) ?? "";

		expect(stripVTControlCharacters(selectedLine)).toContain("Исход А: Canary rollout (Recommended)");
		// Selected line has selectedBg background and distinct muted (Recommended) badge
		const bgSample = theme.bg("selectedBg", "X").split("X")[0] ?? "";
		expect(bgSample.length).toBeGreaterThan(0);
		expect(selectedLine).toContain(bgSample);
		expect(selectedLine).toContain(theme.fg("muted", " (Recommended)"));
		// Description highlights Риск: in warning color
		expect(descLine).toContain(theme.fg("warning", "Риск:"));
		// Unselected option is rendered in muted foreground
		expect(unselectedLine).toContain(theme.fg("muted", "Исход Б: Direct cutover"));
		expect(unselectedLine).not.toContain(bgSample);
	});

	it("autoInlineOther: allows modeless typing on Other, navigating UP to Option 1 while preserving customInput, and DOWN + Enter to submit", () => {
		const onSubmit = vi.fn();
		const onPrompt = vi.fn();
		const component = new AskDialogComponent(
			[
				{
					id: "q1",
					question: "Choose action?",
					options: [{ label: "Option 1" }, { label: "Option 2" }],
				},
			],
			{ onSubmit, onCancel: vi.fn(), onPrompt },
		);

		// Move down to Other (index 2) — renders inline Editor without duplicate text
		component.handleInput(DOWN);
		component.handleInput(DOWN);
		const initialRender = render(component);
		expect(initialRender).toContain("✎ Other (type your own) [Editor]");
		expect(initialRender).toContain("> ");

		// Type characters inline without opening modal prompt
		for (const ch of "custom-inline-replyX") {
			component.handleInput(ch);
		}
		component.handleInput("\x7f"); // Backspace removes trailing 'X'
		expect(onPrompt).not.toHaveBeenCalled();
		const typedLinesRaw = component.render(80);
		const typedPlain = stripVTControlCharacters(typedLinesRaw.join("\n"));
		expect(typedPlain).toContain("✎ Other (type your own) [Editor · 19 chars]");
		// Typed text MUST appear ONCE (inside the inline Editor), never duplicated on the selectedBg header!
		expect(typedPlain.split("custom-inline-reply").length - 1).toBe(1);
		const otherHeaderRaw =
			typedLinesRaw.find(line => stripVTControlCharacters(line).includes("Other (type your own)")) ?? "";
		expect(otherHeaderRaw).not.toContain("custom-inline-reply");
		expect(otherHeaderRaw).not.toContain(theme.fg("accent", "custom-inline-reply"));

		// Navigate UP to Option 1 (customInput remains preserved and visible once below Other)
		component.handleInput(UP);
		component.handleInput(UP);
		const whileOnOption1 = render(component);
		expect(whileOnOption1).toContain("❯ ○ Option 1");
		expect(whileOnOption1).toContain("Other (type your own) [19 chars]");
		expect(whileOnOption1.split("custom-inline-reply").length - 1).toBe(1);
		// Navigate DOWN back to Other and press Enter to submit inline customInput
		component.handleInput(DOWN);
		component.handleInput(DOWN);
		component.handleInput(ENTER);

		expect(onPrompt).not.toHaveBeenCalled();
		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit.mock.calls[0][0].results[0]).toMatchObject({
			selectedOptions: [],
			customInput: "custom-inline-reply",
		});
	});

	it("tripleEnterConfirm: requires 3 Enter taps (○ ○ ○ -> ● ○ ○ -> ● ● ○ -> ● ● ●) and decays on timeout", () => {
		vi.useFakeTimers();
		const onSubmit = vi.fn();
		const component = new AskDialogComponent(
			[
				{
					id: "q1",
					question: "Confirm outward reply?",
					options: [{ label: "Option A" }, { label: "Option B" }],
				},
			],
			{ onSubmit, onCancel: vi.fn(), onPrompt: vi.fn() },
			{ tripleEnterConfirm: true, confirmDecayMs: 1200 },
		);

		expect(render(component)).toContain("[○ ○ ○]");

		// Enter #1 -> ● ○ ○
		component.handleInput(ENTER);
		expect(onSubmit).not.toHaveBeenCalled();
		expect(render(component)).toContain("Подтверждение: ● ○ ○ (нажми Enter ещё 2 раз)");

		// Enter #2 -> ● ● ○
		component.handleInput(ENTER);
		expect(onSubmit).not.toHaveBeenCalled();
		expect(render(component)).toContain("Подтверждение: ● ● ○ (нажми Enter ещё 1 раз)");

		// Let 1200ms elapse -> decays by 1 back to ● ○ ○
		vi.advanceTimersByTime(1200);
		expect(render(component)).toContain("Подтверждение: ● ○ ○ (нажми Enter ещё 2 раз)");

		// Tap Enter #2 and Enter #3 -> ● ● ● and submits
		component.handleInput(ENTER);
		expect(onSubmit).not.toHaveBeenCalled();
		component.handleInput(ENTER);
		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit.mock.calls[0][0].results[0].selectedOptions).toEqual(["Option A"]);
	});

	it("undoCountdownMs: starts 10s Undo countdown on submit, Esc cancels and restores cursor, Enter flushes immediately", () => {
		vi.useFakeTimers();
		const onSubmit = vi.fn();
		const onCancel = vi.fn();
		const component = new AskDialogComponent(
			[
				{
					id: "q1",
					question: "Send Slack reply?",
					options: [{ label: "Option A" }, { label: "Option B" }],
				},
			],
			{ onSubmit, onCancel, onPrompt: vi.fn() },
			{ undoCountdownMs: 10_000 },
		);

		// Select Option B (index 1) and press Enter
		component.handleInput(DOWN);
		component.handleInput(ENTER);

		// Undo countdown is active; onSubmit has NOT been called yet
		expect(onSubmit).not.toHaveBeenCalled();
		const undoScreen = render(component);
		expect(undoScreen).toContain("⏱ ОТПРАВКА ЧЕРЕЗ 10с [██████████]");
		expect(undoScreen).toContain("Esc / Backspace — ОТМЕНИТЬ и вернуться к выбору");

		// Press Esc during the 10s Undo countdown -> cancels submission and restores exact cursor position
		component.handleInput("\x1b");
		vi.advanceTimersByTime(15_000);
		expect(onSubmit).not.toHaveBeenCalled();
		expect(onCancel).not.toHaveBeenCalled();
		expect(render(component)).toContain("❯ ◉ Option B");

		// Press Enter again to start Undo countdown, then press Enter to flush immediately
		component.handleInput(ENTER);
		expect(onSubmit).not.toHaveBeenCalled();
		component.handleInput(ENTER);
		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit.mock.calls[0][0].results[0].selectedOptions).toEqual(["Option B"]);
	});

	it("recognizes /translate and /tr inline on Other (type your own) with RU -> EN, EN -> RU, and -> <lang> direction badges", () => {
		const onSubmit = vi.fn();
		const component = new AskDialogComponent(
			[
				{
					id: "q1",
					question: "Custom reply?",
					options: [{ label: "Option 1" }],
				},
			],
			{ onSubmit, onCancel: vi.fn(), onPrompt: vi.fn() },
		);

		// Move down to Other (index 1)
		component.handleInput(DOWN);
		for (const ch of "/translate nl Привет") {
			component.handleInput(ch);
		}
		const rendered = render(component);
		expect(rendered).toContain("🌐 Translate [→ nl (RU → NL)]: Привет");

		component.handleInput(ENTER);
		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit.mock.calls[0][0].results[0].customInput).toBe("[🌐 Translate → nl (RU → NL)] Привет");

		// Verify multi-line Other inline input via Shift+Enter (\x1b[13;2u) wraps across multiple lines
		const onSubmitMulti = vi.fn();
		const multiComp = new AskDialogComponent(
			[{ id: "q-ml", question: "Multi-line custom?", options: [{ label: "Opt 1" }] }],
			{ onSubmit: onSubmitMulti, onCancel: vi.fn(), onPrompt: vi.fn() },
		);
		multiComp.handleInput(DOWN);
		multiComp.handleInput("First line");
		multiComp.handleInput("\x1b[13;2u");
		multiComp.handleInput("Second line");
		const mlRendered = render(multiComp);
		expect(mlRendered).toContain("First line");
		expect(mlRendered).toContain("Second line");
		multiComp.handleInput(ENTER);
		expect(onSubmitMulti).toHaveBeenCalledTimes(1);
		expect(onSubmitMulti.mock.calls[0][0].results[0].customInput).toBe("First line\nSecond line");
	});

	it("submits the chosen option unchanged: no fabricated forecast or verification text; Shift+Up/Down and SGR mouse still work", () => {
		const onSubmit = vi.fn();
		const component = new AskDialogComponent(
			[
				{
					id: "coord-q1",
					question: "Approve outbound status reply?",
					options: [{ label: "Option A: Direct status update" }, { label: "Option B: Stage-1 Fast-Ack" }],
				},
			],
			{ onSubmit, onCancel: vi.fn(), onPrompt: vi.fn() },
		);

		// 'c' and 'f' no longer show invented outcome probabilities.
		component.handleInput("c");
		component.handleInput("f");
		const afterKeys = render(component);
		expect(afterKeys).not.toContain("P(Успех)");
		expect(afterKeys).not.toContain("Forecast (");

		component.handleInput("\x1b[1;2B");
		component.handleInput("\x1b[1;2A");
		component.handleInput("\x1b[<65;10;5M");
		expect(render(component)).toContain("❯ ○ Option B: Stage-1 Fast-Ack");
		component.handleInput("\x1b[<64;10;5M");
		expect(render(component)).toContain("❯ ○ Option A: Direct status update");
		component.handleInput("\x1b[<0;10;4M");
		expect(render(component)).toContain("❯ ◉ Option A: Direct status update");

		// Tab must not rewrite the answer or append a verification claim.
		component.handleInput(TAB);
		component.handleInput(ENTER);
		expect(onSubmit).toHaveBeenCalledTimes(1);
		const result = onSubmit.mock.calls[0][0].results[0];
		expect(result.selectedOptions).toEqual(["Option A: Direct status update"]);
		expect(result.customInput ?? "").not.toMatch(/verified|сверено/);
	});

	it("HookEditorComponent supports onReturnToOptions on Shift+Up / Up on line 0 and Tab ghost suggestion acceptance", () => {
		const onSubmit = vi.fn();
		const onCancel = vi.fn();
		const onReturnToOptions = vi.fn();
		const tuiStub = {
			requestRender: vi.fn(),
			terminal: { rows: 40, columns: 100 },
		} as unknown as TUI;

		const hookEditor = new HookEditorComponent(tuiStub, "Custom answer", "initial draft", onSubmit, onCancel, {
			promptStyle: true,
			onReturnToOptions,
			ghostSuggestionProvider: currentText => ({
				probabilityLine: `🎯 Исходы для "${currentText}": P(Успех)=92%`,
				grayGhostLine: `💡 Совет (+12% к успеху → 95% · Tab вставить): ${currentText} - verified live (<60m).`,
				suggestedText: `${currentText} - verified live (<60m).`,
			}),
		});

		const rendered = stripVTControlCharacters(hookEditor.render(100).join("\n"));
		expect(rendered).toContain("🎯 Исходы");
		expect(rendered).toContain("💡 Совет (+12% к успеху → 95% · Tab вставить)");

		// Press Tab -> accepts suggestedText into the editor
		hookEditor.handleInput(TAB);
		const afterTab = stripVTControlCharacters(hookEditor.render(100).join("\n"));
		expect(afterTab).toContain("initial draft - verified live (<60m).");

		// Press Up on line 0 -> invokes onReturnToOptions with current draft and cancels back to options
		hookEditor.handleInput(UP);
		expect(onReturnToOptions).toHaveBeenCalledWith("initial draft - verified live (<60m).");
		expect(onCancel).toHaveBeenCalledTimes(1);
		expect(onSubmit).not.toHaveBeenCalled();
	});

	it("getSlashCommandTypeIcon safely returns undefined for unknown icon keys instead of throwing", () => {
		expect(getSlashCommandTypeIcon("compass")).toBeDefined();
		expect(getSlashCommandTypeIcon("unknown_icon_key" as never)).toBeUndefined();
	});

	it("multi-question Alt+D defers tab 0 with ⏸ chip, jumps to tab 1, and cycles back to tab 0 preserving drafts before Submit", () => {
		const onSubmit = vi.fn();
		const questions: ExtensionAskDialogQuestion[] = [
			{
				id: "q1",
				header: "Storage",
				question: "Database engine?",
				options: [{ label: "Postgres" }, { label: "SQLite" }],
			},
			{ id: "q2", header: "Cache", question: "Cache layer?", options: [{ label: "Redis" }, { label: "Memcached" }] },
		];
		const component = new AskDialogComponent(questions, {
			onSubmit,
			onCancel: vi.fn(),
			onPrompt: vi.fn(),
		});

		// Move down to Other (index 2) on tab 0 and type an inline draft
		component.handleInput(DOWN);
		component.handleInput(DOWN);
		for (const ch of "CockroachDB") component.handleInput(ch);

		// Ctrl+D while actively typing inline on Other must NOT hijack input as Defer
		component.handleInput("\x04");
		expect(render(component)).toContain("Database engine?");

		// Alt+D defers tab 0 -> marks tab 0 with ⏸ and jumps immediately to tab 1
		component.handleInput("\x1bd");
		const onTab1 = render(component);
		expect(onTab1).toContain("⏸ Storage");
		expect(onTab1).toContain("Cache layer?");

		// Answer tab 1 (Redis) -> cycles back to deferred tab 0 instead of skipping to Submit
		component.handleInput(ENTER);
		const backOnTab0 = render(component);
		expect(backOnTab0).toContain("Database engine?");
		expect(backOnTab0).toContain("CockroachDB");

		// Confirm the preserved draft on tab 0 -> clears ⏸ and lands on Submit review tab
		component.handleInput(ENTER);
		const reviewScreen = render(component);
		expect(reviewScreen).not.toContain("⏸ Storage");
		expect(reviewScreen).toContain("Review answers");
		expect(reviewScreen).toContain("CockroachDB");
		expect(reviewScreen).toContain("Redis");

		// Final Enter on Submit sends both answers
		component.handleInput(ENTER);
		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit.mock.calls[0]?.[0].results).toMatchObject([
			{ id: "q1", selectedOptions: [], customInput: "CockroachDB" },
			{ id: "q2", selectedOptions: ["Redis"] },
		]);
		component.dispose();
	});

	it("Alt+Left / Ctrl+B navigates visitHistory in multi-question dialogs and emits back/defer with preserved draft at root", async () => {
		const onNavigateMulti = vi.fn();
		const threeQuestions: ExtensionAskDialogQuestion[] = [
			{ id: "q1", question: "First?", options: [{ label: "A1" }, { label: "A2" }] },
			{ id: "q2", question: "Second?", options: [{ label: "B1" }, { label: "B2" }] },
			{ id: "q3", question: "Third?", options: [{ label: "C1" }, { label: "C2" }] },
		];
		const multi = new AskDialogComponent(
			threeQuestions,
			{
				onSubmit: vi.fn(),
				onNavigate: onNavigateMulti,
				onCancel: vi.fn(),
				onPrompt: vi.fn(),
			},
			{ canGoBack: true, now: () => 5_000 },
		);

		// Tab 0 -> Tab 1 -> Tab 2
		multi.handleInput(TAB);
		multi.handleInput(TAB);
		expect(render(multi)).toContain("Third?");

		// Alt+Left (\x1b[1;3D) steps back to Tab 1; Ctrl+B (\x02) steps back to root Tab 0
		multi.handleInput("\x1b[1;3D");
		expect(render(multi)).toContain("Second?");
		multi.handleInput("\x02");
		expect(render(multi)).toContain("First?");
		expect(onNavigateMulti).not.toHaveBeenCalled();

		// At root Tab 0 with canGoBack: true, Alt+Left emits { kind: "back" }
		multi.handleInput("\x1b[1;3D");
		expect(onNavigateMulti).toHaveBeenCalledTimes(1);
		expect(onNavigateMulti.mock.calls[0]?.[0]).toMatchObject({ kind: "back", draft: undefined });

		// Single-question dialog with note draft before Enter: Alt+Left preserves note in draft
		let clock = 1_000;
		const onNavigateSingle = vi.fn();
		const onPrompt = vi.fn().mockResolvedValue("verify migration order");
		const single = new AskDialogComponent(
			[{ id: "step2", question: "Rollout mode?", options: [{ label: "Canary" }, { label: "Blue/Green" }] }],
			{
				onSubmit: vi.fn(),
				onNavigate: onNavigateSingle,
				onCancel: vi.fn(),
				onPrompt,
			},
			{
				canGoBack: true,
				previousStepLabel: "Database",
				allowDefer: true,
				now: () => clock,
			},
		);

		// Check responsive footer hints across widths >= 96, 72..95, 48..71, and < 48
		const wide96 = stripVTControlCharacters(single.render(100).join("\n"));
		expect(wide96).toContain("Alt+← Назад (Database)");
		expect(wide96).toContain("Alt+D Отложить");
		const std80 = stripVTControlCharacters(single.render(80).join("\n"));
		expect(std80).toContain("Alt+← Назад · Alt+D Отложить");
		const compact56Lines = single.render(56).map(line => stripVTControlCharacters(line));
		expect(compact56Lines.join("\n")).toContain("Alt+← назад · Alt+D отл.");
		for (const line of compact56Lines) expect(line.length).toBeLessThanOrEqual(56);
		const tiny42Lines = single.render(42).map(line => stripVTControlCharacters(line));
		expect(tiny42Lines.join("\n")).not.toContain("Отложить");
		for (const line of tiny42Lines) expect(line.length).toBeLessThanOrEqual(42);

		// Attach a note to Option 0 without pressing Enter, advance clock, then hit Alt+Left
		single.handleInput("n");
		await Promise.resolve();
		await Promise.resolve();
		clock = 3_400;
		single.handleInput("\x1b[1;3D");
		expect(onNavigateSingle).toHaveBeenCalledTimes(1);
		expect(onNavigateSingle.mock.calls[0]?.[0]).toMatchObject({
			kind: "back",
			operatorElapsedMs: 2_400,
			draft: {
				id: "step2",
				question: "Rollout mode?",
				selectedOptions: [],
				note: "verify migration order",
				noteOption: "Canary",
			},
		});

		// Single-question Alt+D emits { kind: "defer", questionId, draft }
		const onDeferSingle = vi.fn();
		const deferrable = new AskDialogComponent(
			[{ id: "defer-q", question: "Pick region?", options: [{ label: "eu-west-1" }] }],
			{
				onSubmit: vi.fn(),
				onNavigate: onDeferSingle,
				onCancel: vi.fn(),
				onPrompt: vi.fn(),
			},
			{ allowDefer: true, now: () => clock },
		);
		deferrable.handleInput(DOWN);
		for (const ch of "us-east-1") deferrable.handleInput(ch);
		clock = 4_900;
		deferrable.handleInput("\x1bd");
		expect(onDeferSingle).toHaveBeenCalledTimes(1);
		expect(onDeferSingle.mock.calls[0]?.[0]).toMatchObject({
			kind: "defer",
			questionId: "defer-q",
			operatorElapsedMs: 1_500,
			draft: {
				id: "defer-q",
				customInput: "us-east-1",
			},
		});
	});

	it("renders dual live elapsed timer (⏱ твоё MM:SS · этап MM:SS), collapses on 44..63 and < 44 cols, and cleans up interval on dispose()", () => {
		vi.useFakeTimers();
		let clock = 100_000;
		const requestRender = vi.fn();
		const tuiStub = {
			requestRender,
			terminal: { rows: 40, columns: 80 },
		} as unknown as TUI;

		const component = new AskDialogComponent(
			[{ id: "q1", question: "Confirm deployment?", options: [{ label: "Proceed" }, { label: "Hold" }] }],
			{ onSubmit: vi.fn(), onCancel: vi.fn(), onPrompt: vi.fn() },
			{
				tui: tuiStub,
				priorOperatorElapsedMs: 10_000,
				stageStartedAtMs: clock - 46_000,
				deferredCount: 2,
				now: () => clock,
			},
		);

		clock += 2_000;
		expect(component.getOperatorElapsedMs()).toBe(12_000);

		// >= 64 cols: full timer + deferred chip in top-right border chrome
		const topWide = stripVTControlCharacters(component.render(80)[0] ?? "");
		expect(topWide).toContain("Ask");
		expect(topWide).toContain("отложено: 2");
		expect(topWide).toContain("⏱ твоё 00:12 · этап 00:48");

		// 44..63 cols: compact timer `⏱ 00:12/00:48`
		const topMid = stripVTControlCharacters(component.render(52)[0] ?? "");
		expect(topMid).toContain("Ask");
		expect(topMid).toContain("⏱ 00:12/00:48");
		expect(topMid).not.toContain("твоё");

		// < 44 cols (e.g. 40 cols): timer hidden so narrow panes never clip the title
		const topNarrow = stripVTControlCharacters(component.render(40)[0] ?? "");
		expect(topNarrow).toContain("Ask");
		expect(topNarrow).not.toContain("⏱");

		// >= 3600s formats as H:MM:SS
		clock += 3_660_000;
		const topHour = stripVTControlCharacters(component.render(80)[0] ?? "");
		expect(topHour).toContain("⏱ твоё 1:01:12 · этап 1:01:48");

		// 1000ms interval ticks once per second while mounted and stops cleanly on dispose()
		requestRender.mockClear();
		vi.advanceTimersByTime(3_000);
		expect(requestRender).toHaveBeenCalledTimes(3);

		component.dispose();
		requestRender.mockClear();
		vi.advanceTimersByTime(5_000);
		expect(requestRender).not.toHaveBeenCalled();
	});

	it("routes 'y', '1', and Space at +50ms on an empty draft, swallows Enter at +50ms without submitting or forwarding, ignores mouse motion under a blocked guard, and arms immediately on Down arrow", () => {
		const now = vi.spyOn(performance, "now").mockReturnValue(1_000);
		try {
			const questions: ExtensionAskDialogQuestion[] = [
				{
					id: "q1",
					question: "Approve action?",
					options: [{ label: "Yes" }, { label: "No" }],
					multi: true,
				},
			];

			for (const key of ["y", "1", SPACE]) {
				now.mockReturnValue(1_000);
				const routed: string[] = [];
				const onSubmit = vi.fn();
				const component = new AskDialogComponent(
					questions,
					{ onSubmit, onCancel: vi.fn(), onPrompt: vi.fn() },
					{
						inputGuard: {
							isBlocked: () => false,
							handleInput: data => routed.push(data),
							hint: "typing edits your prompt",
						},
					},
				);

				now.mockReturnValue(1_050);
				component.handleInput(key);
				expect(routed).toEqual([key]);
				expect(onSubmit).not.toHaveBeenCalled();
				component.dispose();
			}

			// Enter during the 400ms post-mount arming window is swallowed: neither answers the card nor forwards to draft submit.
			now.mockReturnValue(1_000);
			const routedEnter: string[] = [];
			const onSubmitEnter = vi.fn();
			const enterComponent = new AskDialogComponent(
				questions,
				{ onSubmit: onSubmitEnter, onCancel: vi.fn(), onPrompt: vi.fn() },
				{
					inputGuard: {
						isBlocked: () => true,
						handleInput: data => routedEnter.push(data),
						hint: "typing edits your prompt",
					},
				},
			);
			now.mockReturnValue(1_050);
			enterComponent.handleInput(ENTER);
			expect(routedEnter).toEqual([]);
			expect(onSubmitEnter).not.toHaveBeenCalled();
			// SGR mouse motion report (\x1b[<35;40;12M) must NOT release a blocked draft guard.
			now.mockReturnValue(1_600);
			enterComponent.handleInput("\x1b[<35;40;12M");
			enterComponent.handleInput("x");
			expect(routedEnter).toEqual(["x"]);
			expect(onSubmitEnter).not.toHaveBeenCalled();
			enterComponent.dispose();

			// Pressing Down arrow within the 400ms arming window immediately arms the dialog and moves selection.
			now.mockReturnValue(1_000);
			const routedAfterNav: string[] = [];
			const onSubmitArmed = vi.fn();
			const singleQuestion: ExtensionAskDialogQuestion[] = [
				{
					id: "q1",
					question: "Approve action?",
					options: [{ label: "Yes" }, { label: "No" }],
				},
			];
			const armedComponent = new AskDialogComponent(
				singleQuestion,
				{ onSubmit: onSubmitArmed, onCancel: vi.fn(), onPrompt: vi.fn() },
				{
					inputGuard: {
						isBlocked: () => false,
						handleInput: data => routedAfterNav.push(data),
						hint: "typing edits your prompt",
					},
				},
			);

			now.mockReturnValue(1_050);
			armedComponent.handleInput(DOWN);
			armedComponent.handleInput(ENTER);
			expect(routedAfterNav).toEqual([]);
			expect(onSubmitArmed).toHaveBeenCalledTimes(1);
			expect(onSubmitArmed.mock.calls[0]?.[0].results[0]?.selectedOptions).toEqual(["No"]);
			armedComponent.dispose();
		} finally {
			now.mockRestore();
		}
	});

	it("edits at cursor in Other with Left/Right/Home/End/Alt+Left and Up/Down across multi-line Shift+Enter without switching tabs", () => {
		const onSubmit = vi.fn();
		const component = new AskDialogComponent(
			[
				{ id: "q1", question: "First question?", options: [{ label: "Opt A" }] },
				{ id: "q2", question: "Second question?", options: [{ label: "Opt B" }] },
			],
			{ onSubmit, onCancel: vi.fn(), onPrompt: vi.fn() },
			{ autoInlineOther: true },
		);

		// Move down to Other on Q1
		component.handleInput(DOWN);
		expect(component.render(80).join("\n")).toContain(CURSOR_MARKER);

		for (const ch of "alpha gamma") component.handleInput(ch);
		// Alt+Left jumps before "gamma", insert "beta "
		component.handleInput("\x1b[1;3D");
		for (const ch of "beta ") component.handleInput(ch);
		// Still on First question (Alt+Left & Left/Right did NOT switch tabs!)
		expect(render(component)).toContain("First question?");

		// Home -> insert "[" ; End -> insert "]"
		component.handleInput("\x1b[H");
		component.handleInput("[");
		component.handleInput("\x1b[F");
		component.handleInput("]");

		// Shift+Enter creates line 2
		component.handleInput("\x1b[13;2u");
		for (const ch of "line2") component.handleInput(ch);

		// Up moves from line 1 -> line 0 inside Editor (stays on Other!)
		component.handleInput(UP);
		component.handleInput("\x1b[F"); // End of line 0
		component.handleInput("!");
		// Down moves back to line 1 inside Editor, Left + insert
		component.handleInput(DOWN);
		component.handleInput("\x1b[D");
		component.handleInput("-");

		// Up twice: line 1 -> line 0 -> Opt A (draft preserved!), then Down back to Other
		component.handleInput(UP);
		component.handleInput(UP);
		expect(render(component)).toContain("❯ ○ Opt A");
		component.handleInput(DOWN);

		// Enter on Q1 Other advances to Q2; pick Opt B on Q2; Enter on Submit
		component.handleInput(ENTER);
		expect(render(component)).toContain("Second question?");
		component.handleInput(ENTER);
		component.handleInput(ENTER);

		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit.mock.calls[0][0].results[0].customInput).toBe("[alpha beta gamma]!\nline-2");
	});

	it("attaches clipboard images via PasteTarget (attachImage / beginPaste / empty bracketed paste) and returns customInputImages", () => {
		const image: ImageContent = { type: "image", data: "cG5nLWJ5dGVz", mimeType: "image/png" };
		const onSubmit = vi.fn();
		let finishPaste: ((text: string | undefined) => boolean) | undefined;
		const component: AskDialogComponent = new AskDialogComponent(
			[{ id: "q1", question: "Attach screenshot?", options: [{ label: "Skip" }] }],
			{ onSubmit, onCancel: vi.fn(), onPrompt: vi.fn() },
			{
				autoInlineOther: true,
				onPasteImage: () => {
					finishPaste = component.beginPaste();
					return Promise.resolve(true);
				},
			},
		);

		expect(component.acceptsImages).toBe(true);
		// Empty Wayland bracketed paste while even on Option 0 focuses Other and reserves paste delivery
		component.handleInput("\x1b[200~\x1b[201~");
		const marker = component.attachImage(image, { width: 1280, height: 720 });
		expect(marker).toBe("[Image #1, 1280x720]");
		finishPaste?.(marker);
		for (const ch of " see screenshot") component.handleInput(ch);

		const plain = render(component);
		expect(plain).toContain("1 image");
		expect(plain.split("[Image #1, 1280x720]").length - 1).toBe(1);

		component.handleInput(ENTER);
		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit.mock.calls[0][0].results[0]).toMatchObject({
			selectedOptions: [],
			customInput: "[Image #1, 1280x720] see screenshot",
			customInputImages: [image],
		});
	});

	it("opens /skill: and @ autocomplete in Other, completes on Down + Tab/Enter without submitting, and Escape closes popup without cancelling", async () => {
		const onSubmit = vi.fn();
		const onCancel = vi.fn();
		const flush = async () => {
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
		};
		const provider: AutocompleteProvider = {
			async getSuggestions(lines, cursorLine, cursorCol) {
				const before = (lines[cursorLine] ?? "").slice(0, cursorCol);
				const atIdx = before.lastIndexOf("@");
				if (atIdx >= 0) {
					return {
						items: [
							{ value: "@src/first.ts", label: "first.ts" },
							{ value: "@src/second.ts", label: "second.ts" },
						],
						prefix: before.slice(atIdx),
					};
				}
				if (before.startsWith("/") && !before.includes(" ")) {
					return {
						items: [
							{ value: "skill:alpha", label: "skill:alpha", description: "Alpha skill" },
							{ value: "skill:beta", label: "skill:beta", description: "Beta skill" },
						],
						prefix: before,
					};
				}
				return null;
			},
			applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
				const line = lines[cursorLine] ?? "";
				const before = line.slice(0, cursorCol - prefix.length);
				const after = line.slice(cursorCol);
				const inserted = item.value.startsWith("@") ? `${item.value} ` : `/${item.value} `;
				const next = [...lines];
				next[cursorLine] = `${before}${inserted}${after}`;
				return { lines: next, cursorLine, cursorCol: before.length + inserted.length };
			},
		};

		const component = new AskDialogComponent(
			[{ id: "q1", question: "Run skill?", options: [{ label: "Default" }] }],
			{ onSubmit, onCancel, onPrompt: vi.fn() },
			{ autoInlineOther: true, autocompleteProvider: provider },
		);

		component.handleInput(DOWN);
		component.handleInput("/");
		await flush();
		for (const ch of "skill:") component.handleInput(ch);
		await flush();
		expect(render(component)).toContain("skill:alpha");

		// Down selects second item ("skill:beta"), Enter applies completion WITHOUT submitting dialog!
		component.handleInput(DOWN);
		component.handleInput(ENTER);
		expect(onSubmit).not.toHaveBeenCalled();
		expect(render(component)).toContain("/skill:beta ");

		// Trigger @ autocomplete, then press Escape/CANCEL to close popup WITHOUT cancelling AskDialog!
		component.handleInput("@");
		await flush();
		expect(render(component)).toContain("first.ts");
		component.handleInput("\x1b");
		expect(onCancel).not.toHaveBeenCalled();
		expect(render(component)).not.toContain("first.ts");

		// Re-trigger @s, Down + Tab inserts @src/second.ts, then Enter submits dialog
		component.handleInput("s");
		await flush();
		component.handleInput(DOWN);
		component.handleInput(TAB);
		expect(onSubmit).not.toHaveBeenCalled();
		component.handleInput(ENTER);

		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit.mock.calls[0][0].results[0].customInput).toBe("/skill:beta @src/second.ts ");
	});
});
