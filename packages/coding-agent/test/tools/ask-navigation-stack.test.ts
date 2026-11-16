import { beforeAll, describe, expect, it, vi } from "bun:test";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type {
	ExtensionFormDialogResult,
	ExtensionUIDialogOptions,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { AskTool } from "@oh-my-pi/pi-coding-agent/tools/ask";
import { HtmlFormDialog } from "@oh-my-pi/pi-tui/html-form/dialog";
import { parseHtmlForm } from "@oh-my-pi/pi-tui/html-form/parse";
import { getThemeByName, initTheme, setThemeInstance } from "@oh-my-pi/pi-tui/theme";

function createSession(): ToolSession {
	return {
		cwd: "/tmp/test-ask-stack",
		hasUI: true,
		canPromptUser: true,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "ask.notify": "off", "speech.enabled": false }),
	};
}

type FormDialog = (
	html: string,
	dialogOptions?: ExtensionUIDialogOptions,
) => Promise<ExtensionFormDialogResult | undefined>;

function createFormContext(formDialog: FormDialog, abort = vi.fn()): AgentToolContext {
	return {
		hasUI: true,
		ui: { formDialog, select: async () => undefined, input: async () => undefined, editor: async () => undefined },
		abort,
	} as unknown as AgentToolContext;
}

/** One radio question named `name`, its options' values as given. */
function radioForm(name: string, question: string, ...values: string[]): string {
	const options = values.map(value => `<label><input type="radio" name="${name}" value="${value}"> ${value}</label>`);
	return `<form><fieldset><legend>${question}</legend>${options.join("")}</fieldset></form>`;
}

function text(result: { content: Array<{ type: string; text?: string }> }): string {
	const first = result.content[0];
	return first?.type === "text" ? (first.text ?? "") : "";
}

beforeAll(async () => {
	await initTheme(false);
	const dark = await getThemeByName("dark");
	if (dark) setThemeInstance(dark);
});

describe("AskTool cross-turn Back/Defer stack & dual operator timer on HTML forms", () => {
	it("passes the stack to the form, pops it on Back, caps it at 32, and accumulates operator time", async () => {
		const tool = new AskTool(createSession());
		const capturedOptions: Array<ExtensionUIDialogOptions | undefined> = [];
		const outcomes: ExtensionFormDialogResult[] = [
			{ data: { db: "postgres" }, operatorElapsedMs: 4_200 },
			{ data: {}, navigation: { kind: "back" }, operatorElapsedMs: 1_800 },
			{ data: { db: "sqlite" }, operatorElapsedMs: 2_500 },
		];
		const context = createFormContext(async (_html, dialogOptions) => {
			capturedOptions.push(dialogOptions);
			return outcomes.shift() ?? { data: { any: "x" } };
		});

		const first = await tool.execute(
			"call-1",
			{ html: radioForm("db", "Which database should we use?", "postgres", "sqlite") },
			undefined,
			undefined,
			context,
		);
		expect(text(first)).toContain('"db": "postgres"');
		expect(capturedOptions[0]).toMatchObject({
			canGoBack: false,
			previousStepLabel: undefined,
			allowDefer: true,
			deferredCount: 0,
			priorOperatorElapsedMs: 0,
		});
		expect(tool.getOperatorElapsedMs()).toBe(4_200);

		const back = await tool.execute(
			"call-2",
			{ html: radioForm("pool", "Connection pooler?", "pgbouncer", "direct") },
			undefined,
			undefined,
			context,
		);
		expect(text(back)).toStartWith(
			'User navigated BACK (← Назад) to revisit the previous question "Which database should we use?" (previous answer: ',
		);
		expect(text(back)).toContain('"db": "postgres"');
		expect(back.details).toEqual({
			answers: [],
			navigation: "back",
			previousQuestion: "Which database should we use?",
			deferredRemaining: 0,
		});
		expect(capturedOptions[1]).toMatchObject({
			canGoBack: true,
			previousStepLabel: "Which database should we use?",
			priorOperatorElapsedMs: 4_200,
		});
		expect(tool.getOperatorElapsedMs()).toBe(6_000);

		// Back popped the only entry: the revisit cannot go back further; operator time keeps accumulating.
		const revisited = await tool.execute(
			"call-3",
			{ html: radioForm("db", "Which database should we use?", "postgres", "sqlite") },
			undefined,
			undefined,
			context,
		);
		expect(text(revisited)).toContain('"db": "sqlite"');
		expect(capturedOptions[2]).toMatchObject({ canGoBack: false, priorOperatorElapsedMs: 6_000 });
		expect(tool.getOperatorElapsedMs()).toBe(8_500);

		for (let i = 0; i < 35; i++) {
			await tool.execute(
				`cap-${i}`,
				{ html: radioForm(`q${i}`, `Question ${i}?`, "a") },
				undefined,
				undefined,
				context,
			);
		}
		const popContext = createFormContext(async () => ({ data: {}, navigation: { kind: "back" } }));
		let lastPoppedQuestion: string | undefined;
		for (let i = 0; i < 32; i++) {
			const popped = await tool.execute(
				`pop-${i}`,
				{ html: radioForm("cur", "Current?", "a") },
				undefined,
				undefined,
				popContext,
			);
			lastPoppedQuestion = popped.details?.previousQuestion;
		}
		// `db` plus 35 more were recorded; the cap keeps the newest 32, so the oldest left is `Question 3?`.
		expect(lastPoppedQuestion).toBe("Question 3?");
		const emptyPop = await tool.execute(
			"pop-empty",
			{ html: radioForm("cur", "Current?", "a") },
			undefined,
			undefined,
			popContext,
		);
		expect(emptyPop.details?.previousQuestion).toBeUndefined();
	});

	it("queues deferred fields without duplicates, reminds on later answers, and drops them once answered", async () => {
		const tool = new AskTool(createSession());
		const seenDeferredCounts: number[] = [];
		const outcomes: Array<(html: string) => ExtensionFormDialogResult> = [
			() => ({ data: {}, navigation: { kind: "defer" }, operatorElapsedMs: 1_000 }),
			() => ({ data: {}, navigation: { kind: "defer", fields: ["cache"] }, operatorElapsedMs: 1_000 }),
			() => ({ data: { region: "eu-central-1" }, operatorElapsedMs: 1_500 }),
			() => ({ data: { "cache-revisited": "redis" }, operatorElapsedMs: 1_500 }),
			() => ({ data: { final: "yes" }, operatorElapsedMs: 1_500 }),
		];
		const context = createFormContext(async (html, dialogOptions) => {
			seenDeferredCounts.push(dialogOptions?.deferredCount ?? -1);
			return outcomes.shift()!(html);
		});
		const cacheForm = radioForm("cache", "Which cache backend?", "redis", "valkey");

		const defer1 = await tool.execute("d-1", { html: cacheForm }, undefined, undefined, context);
		expect(text(defer1)).toBe(
			'User deferred this question ("Which cache backend?") for later (1 deferred in queue). Proceed to the next independent question now, and re-ask all deferred questions before final confirmation.',
		);
		expect(defer1.details).toEqual({
			answers: [],
			navigation: "defer",
			deferredCount: 1,
			deferredQuestions: ["Which cache backend?"],
		});

		// Deferring the same field again replaces its entry.
		const defer2 = await tool.execute("d-2", { html: cacheForm }, undefined, undefined, context);
		expect(defer2.details).toMatchObject({ deferredCount: 1, deferredQuestions: ["Which cache backend?"] });

		const independent = await tool.execute(
			"d-3",
			{ html: radioForm("region", "Primary region?", "eu-central-1", "us-east-1") },
			undefined,
			undefined,
			context,
		);
		expect(text(independent)).toEndWith(
			"\n[Deferred queue: 1 pending — remember to revisit before final step: cache]",
		);

		// Answered under another name but with the same question: the reminder is gone.
		const resolved = await tool.execute(
			"d-4",
			{ html: radioForm("cache-revisited", "Which cache backend?", "redis", "valkey") },
			undefined,
			undefined,
			context,
		);
		expect(text(resolved)).not.toContain("[Deferred queue");

		await tool.execute("d-5", { html: radioForm("final", "Ship now?", "yes") }, undefined, undefined, context);
		expect(seenDeferredCounts).toEqual([0, 1, 1, 1, 0]);
		expect(tool.getOperatorElapsedMs()).toBe(6_500);
	});

	it("drives the real HtmlFormDialog keys (Enter, Alt+D, Alt+←) end-to-end through AskTool", async () => {
		let clock = 50_000;
		const tool = new AskTool(createSession());
		// Enter picks the radio and moves to Submit, Enter submits; Alt+D defers; Alt+← goes back.
		const scriptedInputs = [["\r", "\r"], ["\x1bd"], ["\x1b[1;3D"]];
		const clockDeltas = [3_000, 2_000, 1_000];
		const titles: string[] = [];
		let runIdx = 0;

		const context = createFormContext(async (html, dialogOptions) => {
			const idx = runIdx++;
			const { promise, resolve } = Promise.withResolvers<ExtensionFormDialogResult | undefined>();
			const elapsed = () => ({ operatorElapsedMs: dialog.operatorElapsedMs() });
			const dialog: HtmlFormDialog = new HtmlFormDialog(parseHtmlForm(html), {
				onSubmit: (data, notes) => resolve({ data, ...(notes.length ? { notes } : {}), ...elapsed() }),
				onCancel: () => resolve(undefined),
				onNavigate: (navigation, data) => resolve({ data, navigation, ...elapsed() }),
				canGoBack: dialogOptions?.canGoBack,
				previousStepLabel: dialogOptions?.previousStepLabel,
				allowDefer: dialogOptions?.allowDefer,
				deferredCount: dialogOptions?.deferredCount,
				priorOperatorElapsedMs: dialogOptions?.priorOperatorElapsedMs,
				stageStartedAtMs: dialogOptions?.stageStartedAtMs,
				now: () => clock,
			});
			clock += clockDeltas[idx] ?? 1_000;
			titles.push(dialog.render(100)[0] ?? "");
			for (const key of scriptedInputs[idx] ?? []) dialog.handleInput(key);
			const settled = await promise;
			dialog.dispose();
			return settled;
		});

		const r1 = await tool.execute(
			"e2e-1",
			{ html: radioForm("auth", "Auth mode?", "oidc") },
			undefined,
			undefined,
			context,
		);
		expect(text(r1)).toContain('"auth": "oidc"');

		const r2 = await tool.execute(
			"e2e-2",
			{ html: radioForm("audit", "Audit retention?", "90d") },
			undefined,
			undefined,
			context,
		);
		expect(r2.details).toMatchObject({ navigation: "defer", deferredCount: 1 });

		const r3 = await tool.execute(
			"e2e-3",
			{ html: radioForm("tls", "mTLS policy?", "strict") },
			undefined,
			undefined,
			context,
		);
		expect(r3.details).toEqual({
			answers: [],
			navigation: "back",
			previousQuestion: "Auth mode?",
			deferredRemaining: 1,
		});
		expect(tool.getOperatorElapsedMs()).toBe(6_000);
		// The third form's title carries the operator clock (3 s + 2 s + 1 s so far) and the deferred count.
		expect(titles[2]).toContain("отложено: 1");
		expect(titles[2]).toContain("⏱ твоё 00:06");
	});

	it("keeps Alt+D inside a text field for word deletion instead of deferring", () => {
		const outcomes: string[] = [];
		const dialog = new HtmlFormDialog(
			parseHtmlForm('<form><label>Name <input type="text" name="n"></label></form>'),
			{
				onSubmit: () => outcomes.push("submit"),
				onCancel: () => outcomes.push("cancel"),
				onNavigate: navigation => outcomes.push(navigation.kind),
				allowDefer: true,
				canGoBack: true,
			},
		);
		dialog.handleInput("\x1bd");
		dialog.handleInput("\x1b[1;3D");
		expect(outcomes).toEqual([]);
		// Off the text field (Tab to Submit) the same keys navigate.
		dialog.handleInput("\t");
		dialog.handleInput("\x1bd");
		expect(outcomes).toEqual(["defer"]);
		dialog.dispose();
	});
});
