/**
 * One user message invoking several skills (`/skill:a /skill:b /skill:c …`) and bare `/<skill>`
 * aliases: every registered skill loads into one user-attributed message, on the interactive
 * steer path, the RPC path, and the session resolver shared by RPC and ACP.
 */
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import * as path from "node:path";
import type { ImageContent, TextContent } from "@oh-my-pi/pi-ai";
import {
	buildSkillPromptMessage,
	renderSkillPromptMessage,
	type Skill,
} from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { tryRunRpcSkillCommand } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import {
	buildSkillCommandPrompt,
	invokeSkillCommandFromText,
	isKnownSkillCommand,
	resolveSessionSkillInvocation,
} from "@oh-my-pi/pi-coding-agent/modes/skill-command";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { SKILL_PROMPT_MESSAGE_TYPE, type SkillPromptDetails } from "@oh-my-pi/pi-coding-agent/session/messages";
import { TempDir } from "@oh-my-pi/pi-utils";

type PromptCustomMessage = Mock<
	(
		message: { customType?: string; content?: string | (TextContent | ImageContent)[]; details: SkillPromptDetails },
		options?: { streamingBehavior?: "steer" | "followUp"; queueChipText?: string },
	) => Promise<boolean>
>;

async function writeSkill(dir: string, name: string, body: string): Promise<Skill> {
	const skillDir = path.join(dir, name);
	const filePath = path.join(skillDir, "SKILL.md");
	await Bun.write(filePath, `---\nname: ${name}\ndescription: ${name}\n---\n${body}\n`);
	return { name, description: name, filePath, baseDir: skillDir, source: "test" };
}

function textOf(content: string | (TextContent | ImageContent)[] | undefined): string {
	if (typeof content === "string") return content;
	return (content ?? []).map(block => (block.type === "text" ? block.text : "")).join("\n");
}

function createContext(opts: { skills: Skill[]; isStreaming: boolean; commands?: string[]; bareSlashAlias?: boolean }) {
	let editorText = "";
	const editor = {
		setText(text: string) {
			editorText = text;
		},
		setCollapsedText(text: string) {
			editorText = text;
		},
		getText: () => editorText,
		getExpandedText: () => editorText,
		clearDraft(historyText?: string) {
			if (historyText !== undefined) this.addToHistory(historyText);
			editorText = "";
		},
		addToHistory: vi.fn(),
		pendingImages: [] as ImageContent[],
		pendingImageLinks: [] as (string | undefined)[],
		onSubmit: undefined as ((text: string) => Promise<void>) | undefined,
	};
	const promptCustomMessage: PromptCustomMessage = vi.fn(async () => true);
	const prompt = vi.fn(async () => true);
	const showWarning = vi.fn();
	const showError = vi.fn();
	const commands = new Set(opts.commands ?? []);
	const ctx = {
		editor,
		ui: { requestRender: vi.fn() },
		skillCommands: new Map(opts.skills.map(skill => [`skill:${skill.name}`, skill])),
		fileSlashCommands: new Set<string>(),
		isKnownSlashCommand: (text: string) => commands.has(text.slice(1).split(/\s/, 1)[0]),
		session: {
			isStreaming: opts.isStreaming,
			isCompacting: false,
			isBashRunning: false,
			isEvalRunning: false,
			customCommands: [],
			slashCommands: [],
			promptTemplates: [],
			skillsSettings: { enableSkillCommands: true, bareSlashAlias: opts.bareSlashAlias },
			prompt,
			buildUserSkillPrompt: buildSkillPromptMessage,
			promptCustomMessage,
		},
		get viewSession() {
			return (this as typeof ctx).session;
		},
		showError,
		showWarning,
		updatePendingMessagesDisplay: vi.fn(),
		isBashMode: false,
		isPythonMode: false,
		loopModeEnabled: false,
		compactionQueuedMessages: [],
		locallySubmittedUserSignatures: new Set<string>(),
		withLocalSubmission: async (_text: string, fn: () => unknown) => fn(),
		queueCompactionMessage: vi.fn(),
		optimisticSkillMessagePending: false,
		renderOptimisticSkillMessage: vi.fn(),
		clearOptimisticSkillMessage: vi.fn(),
		sessionManager: { getSessionId: () => "session", getLeafId: () => null },
	} as unknown as InteractiveModeContext;
	return { ctx, editor, promptCustomMessage, prompt, showWarning, showError };
}

describe("multi-skill /skill: invocation", () => {
	let tempDir: TempDir;
	let skills: Skill[];

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-skill-multi-");
		skills = [
			await writeSkill(tempDir.path(), "alpha", "Alpha body: plan first."),
			await writeSkill(tempDir.path(), "beta", "Beta body: verify with tests.\nSecond beta line."),
			await writeSkill(tempDir.path(), "gamma", "Gamma body: report briefly."),
		];
	});

	afterEach(() => {
		tempDir.removeSync();
		vi.restoreAllMocks();
	});

	it("steers one message with all three stacked skill bodies while streaming", async () => {
		const { ctx, editor, promptCustomMessage, prompt, showWarning } = createContext({ skills, isStreaming: true });
		const controller = new InputController(ctx);
		controller.setupEditorSubmitHandler();

		const text = "/skill:alpha /skill:beta /skill:gamma fix the parser";
		editor.setText(text);
		await editor.onSubmit?.(text);

		expect(prompt).not.toHaveBeenCalled();
		expect(promptCustomMessage).toHaveBeenCalledTimes(1);
		const [message, options] = promptCustomMessage.mock.calls[0]!;
		expect(options).toEqual({ streamingBehavior: "steer", queueChipText: text });
		expect(message.customType).toBe(SKILL_PROMPT_MESSAGE_TYPE);
		const content = textOf(message.content);
		expect(content).toContain('[IMPORTANT: User invoked the "alpha" skill');
		expect(content).toContain("Alpha body: plan first.");
		expect(content).toContain('[IMPORTANT: User also invoked the "beta" skill');
		expect(content).toContain("Beta body: verify with tests.");
		expect(content).toContain('[IMPORTANT: User also invoked the "gamma" skill');
		expect(content).toContain("Gamma body: report briefly.");
		expect(content).toContain(`[Skill directory: ${skills[2]!.baseDir}]`);
		// The user's request rides on the first skill once, without the other tokens in it.
		expect(content.match(/^User: /gm)).toHaveLength(1);
		expect(content).toContain("User: fix the parser");
		expect(content).not.toContain("User: /skill:");
		expect(content.indexOf("Alpha body")).toBeLessThan(content.indexOf("Beta body"));
		expect(content.indexOf("Beta body")).toBeLessThan(content.indexOf("Gamma body"));
		expect(message.details).toMatchObject({
			name: "alpha",
			path: skills[0]!.filePath,
			args: "fix the parser",
			prompt: text,
			lineCount: 1,
			additional: [
				{ name: "beta", path: skills[1]!.filePath, lineCount: 2 },
				{ name: "gamma", path: skills[2]!.filePath, lineCount: 1 },
			],
		});
		expect(showWarning).not.toHaveBeenCalled();
	});

	it("loads all six explicitly invoked skills into one message, none dropped", async () => {
		for (const name of ["delta", "epsilon", "zeta"]) {
			skills.push(await writeSkill(tempDir.path(), name, `${name} body.`));
		}
		const { ctx, showWarning } = createContext({ skills, isStreaming: false });
		const text = "/skill:alpha /skill:beta /skill:gamma /skill:delta /skill:epsilon /skill:zeta go";
		const built = await buildSkillCommandPrompt(ctx, text, "steer");

		const content = textOf(built?.message.content);
		for (const body of ["Alpha body", "Beta body", "Gamma body", "delta body.", "epsilon body.", "zeta body."]) {
			expect(content).toContain(body);
		}
		expect(built?.message.details.name).toBe("alpha");
		expect(built?.message.details.additional?.map(skill => skill.name)).toEqual([
			"beta",
			"gamma",
			"delta",
			"epsilon",
			"zeta",
		]);
		expect(content).toContain("User: go");
		expect(content).not.toContain("User: /skill:");
		expect(built?.unknown).toEqual([]);
		expect(showWarning).not.toHaveBeenCalled();
	});

	it("keeps a single-skill message free of additional details", async () => {
		const { ctx } = createContext({ skills, isStreaming: false });
		const built = await buildSkillCommandPrompt(ctx, "/skill:alpha go", "steer");
		expect(built?.message.details.additional).toBeUndefined();
		expect(textOf(built?.message.content)).not.toContain("also invoked");
	});

	it("loads the registered skills and warns about unknown tokens left in the text", async () => {
		const { ctx, promptCustomMessage, showWarning } = createContext({ skills, isStreaming: false });
		const dispatched = await invokeSkillCommandFromText(ctx, "/skill:alpha /skill:beta /skill:nope go", "steer");

		expect(dispatched).toBe(true);
		const [message] = promptCustomMessage.mock.calls[0]!;
		expect(message.details.additional?.map(skill => skill.name)).toEqual(["beta"]);
		expect(textOf(message.content)).toContain("User: /skill:nope go");
		expect(showWarning).toHaveBeenCalledWith("Unknown skill: nope");
	});

	it("expands a bare /<skill> alias on the steer path", async () => {
		const { ctx, editor, promptCustomMessage, prompt } = createContext({ skills, isStreaming: true });
		const controller = new InputController(ctx);
		controller.setupEditorSubmitHandler();

		editor.setText("/beta focus on auth");
		await editor.onSubmit?.("/beta focus on auth");

		expect(prompt).not.toHaveBeenCalled();
		const [message, options] = promptCustomMessage.mock.calls[0]!;
		expect(options?.queueChipText).toBe("/beta focus on auth");
		expect(message.details).toMatchObject({
			name: "beta",
			args: "focus on auth",
			prompt: "/skill:beta focus on auth",
		});
	});

	it("lets a slash command win over a skill alias of the same name", () => {
		const { ctx } = createContext({ skills, isStreaming: false, commands: ["beta"] });
		expect(isKnownSkillCommand(ctx, "/beta focus")).toBe(false);
		expect(isKnownSkillCommand(ctx, "/skill:beta focus")).toBe(true);
	});

	it("keeps bare names literal when skills.bareSlashAlias is off", () => {
		const { ctx } = createContext({ skills, isStreaming: false, bareSlashAlias: false });
		expect(isKnownSkillCommand(ctx, "/beta focus")).toBe(false);
		expect(isKnownSkillCommand(ctx, "/skill:beta /gamma")).toBe(true);
	});

	it("loads every stacked skill and warns when a queued draft is replayed after compaction", async () => {
		const { ctx, promptCustomMessage, showWarning } = createContext({ skills, isStreaming: false });
		const sent = Promise.withResolvers<void>();
		promptCustomMessage.mockImplementation(async () => {
			sent.resolve();
			return true;
		});
		Object.assign(ctx, {
			compactionQueuedMessages: [{ text: "/skill:alpha /skill:gamma /skill:nope go", mode: "steer" }],
			recordLocalSubmission: vi.fn(() => vi.fn()),
		});
		Object.assign(ctx.session, { dropQueuedMessages: vi.fn(), steer: vi.fn(), followUp: vi.fn() });

		await new UiHelpers(ctx).flushCompactionQueue({ willRetry: false });
		await sent.promise;

		const [message] = promptCustomMessage.mock.calls[0]!;
		expect(message.details.additional?.map(skill => skill.name)).toEqual(["gamma"]);
		expect(textOf(message.content)).toContain("User: /skill:nope go");
		expect(showWarning).toHaveBeenCalledWith("Unknown skill: nope");
	});
});

describe("session skill invocation (RPC and ACP)", () => {
	let tempDir: TempDir;
	let skills: Skill[];

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-skill-multi-rpc-");
		skills = [
			await writeSkill(tempDir.path(), "alpha", "Alpha body."),
			await writeSkill(tempDir.path(), "beta", "Beta body."),
			await writeSkill(tempDir.path(), "model", "A skill shadowed by the /model builtin."),
		];
	});

	afterEach(() => {
		tempDir.removeSync();
	});

	it("dispatches every stacked skill through tryRunRpcSkillCommand as one message", async () => {
		let sent: { content?: unknown; details?: SkillPromptDetails } | undefined;
		const handled = await tryRunRpcSkillCommand(
			{
				buildUserSkillPrompt: buildSkillPromptMessage,
				renderUserSkillPrompt: renderSkillPromptMessage,
				skillsSettings: { enableSkillCommands: true },
				skills,
				async promptCustomMessage(message: typeof sent) {
					sent = message;
					return true;
				},
			} as unknown as Parameters<typeof tryRunRpcSkillCommand>[0],
			"/skill:alpha /skill:beta review",
		);

		expect(handled).toEqual({ agentInvoked: true });
		expect(sent?.content).toContain("Alpha body.");
		expect(sent?.content).toContain('User also invoked the "beta" skill');
		expect(sent?.details?.additional?.map(skill => skill.name)).toEqual(["beta"]);
	});

	it("resolves bare aliases but never over a builtin, extension, custom or file command", () => {
		const base = { skills, skillsSettings: { enableSkillCommands: true } };
		expect(resolveSessionSkillInvocation(base, "/alpha go")?.skills.map(skill => skill.name)).toEqual(["alpha"]);
		expect(resolveSessionSkillInvocation(base, "/model x")).toBeUndefined();
		expect(
			resolveSessionSkillInvocation(
				{ ...base, extensionRunner: { getCommand: name => (name === "alpha" ? ({} as never) : undefined) } },
				"/alpha go",
			),
		).toBeUndefined();
		expect(
			resolveSessionSkillInvocation(
				{ ...base, customCommands: [{ command: { name: "alpha" } as never }] },
				"/alpha go",
			),
		).toBeUndefined();
		expect(
			resolveSessionSkillInvocation({ ...base, slashCommands: [{ name: "alpha" }] }, "/alpha go"),
		).toBeUndefined();
		expect(
			resolveSessionSkillInvocation({ ...base, promptTemplates: [{ name: "alpha" }] }, "/alpha go"),
		).toBeUndefined();
		expect(
			resolveSessionSkillInvocation(
				{ skills, skillsSettings: { enableSkillCommands: true, bareSlashAlias: false } },
				"/alpha go",
			),
		).toBeUndefined();
		expect(
			resolveSessionSkillInvocation({ skills, skillsSettings: { enableSkillCommands: false } }, "/skill:alpha"),
		).toBeUndefined();
	});
});
