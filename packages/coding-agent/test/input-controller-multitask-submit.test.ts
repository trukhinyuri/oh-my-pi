import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Context, ImageContent } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModelOptions } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { unwrapModelPresetRegistry } from "@oh-my-pi/pi-coding-agent/config/model-preset-execution";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { LoadedCustomCommand } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/types";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { BeforeAgentStartEvent, Extension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { TanCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/tan-command-controller";
import { handleOmpGuiExtMethod, type AcpGuiExtContext } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-gui-extensions";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import type { CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm, SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { loadSessionFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import { TempDir } from "@oh-my-pi/pi-utils";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import type { Goal } from "@oh-my-pi/pi-tui/tools/goal";
import type { AgentSideConnection, RequestPermissionRequest, SessionNotification } from "@oh-my-pi/pi-utils/acp";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";

const image: ImageContent = {
	type: "image",
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jh7cAAAAASUVORK5CYII=",
};
// The dispatch card is a themed transcript block.
beforeAll(async () => {
	await initTheme(false);
});

const cleanups: Array<() => Promise<void>> = [];
/** `multitask.enterWhileBusy` of the next fixture; "steer" is the product default (T1). */
let enterWhileBusy: "steer" | "background" = "steer";
afterEach(async () => {
	vi.restoreAllMocks();
	enterWhileBusy = "steer";
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface SessionFixtureOptions {
	manager?: SessionManager;
	cwd?: string;
	responses?: MockModelOptions["responses"];
	tools?: AgentTool[];
	customCommands?: LoadedCustomCommand[];
	beforeStart?: (event: BeforeAgentStartEvent) => Promise<void> | void;
	extensionCommands?: Array<{ name: string; handler: (args: string) => Promise<void> | void }>;
	settings?: Record<string, unknown>;
}

function preparationExtension(options: {
	beforeStart?: (event: BeforeAgentStartEvent) => Promise<void> | void;
	extensionCommands?: Array<{ name: string; handler: (args: string) => Promise<void> | void }>;
}): Extension {
	return {
		path: "transfer-test",
		resolvedPath: "transfer-test",
		handlers: options.beforeStart
			? new Map([
					[
						"before_agent_start",
						[async (...args: unknown[]) => options.beforeStart!(args[0] as BeforeAgentStartEvent)],
					],
				])
			: new Map(),
		tools: new Map(),
		assistantThinkingRenderers: [],
		assistantTextRenderers: [],
		linkSchemes: [],
		fileWriteFallbackHandlers: [],
		fileDeleteFallbackHandlers: [],
		messageRenderers: new Map(),
		transcriptPresenters: [],
		composerShapes: new Map(),
		commands: new Map(
			(options.extensionCommands ?? []).map(cmd => [
				cmd.name,
				{
					name: cmd.name,
					description: "Test extension command.",
					handler: async (args: string) => cmd.handler(args),
				},
			]),
		),
		flags: new Map(),
		shortcuts: new Map(),
	};
}

/** Real queues, persisted fork journals and turn pipeline; only model transport/job scheduling are controlled. */
async function fixture(options?: SessionFixtureOptions) {
	const dir = TempDir.createSync("@omp-multitask-submit-");
	const auth = await AuthStorage.create(path.join(dir.path(), "auth.db"));
	auth.keys.setRuntime("anthropic", "test-key");
	const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
	const provider = createMockModel({
		id: model.id,
		provider: model.provider,
		responses: options?.responses ?? [{ content: ["Completed separate request."] }],
	});
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"retry.enabled": false,
		"todo.enabled": false,
		"multitask.enterWhileBusy": enterWhileBusy,
		...options?.settings,
	});
	const jobs = new AsyncJobManager({ onJobComplete: async () => {} });
	const register = vi.spyOn(jobs, "register").mockReturnValue("background-request");
	const manager =
		options?.manager ??
		(await SessionManager.inMemory(options?.cwd ?? dir.path()).persistCopy({
			sessionDir: dir.path(),
			suppressBreadcrumb: true,
		}));
	const agent = new Agent({
		initialState: { model, systemPrompt: ["Test"], tools: options?.tools ?? [], messages: [] },
		convertToLlm,
		streamFn: provider.stream,
	});
	const modelRegistry = new ModelRegistry(auth);
	const extensionRunner =
		options?.beforeStart || (options?.extensionCommands && options.extensionCommands.length > 0)
			? new ExtensionRunner(
					[
						preparationExtension({
							beforeStart: options.beforeStart,
							extensionCommands: options.extensionCommands,
						}),
					],
					new ExtensionRuntime(),
					manager.getCwd(),
					manager,
					modelRegistry,
				)
			: undefined;
	const session = new AgentSession({
		agent,
		sessionManager: manager,
		modelRegistry,
		extensionRunner,
		memoryEnabled: false,
		settings,
		asyncJobManager: jobs,
		toolRegistry: new Map(options?.tools?.map(tool => [tool.name, tool])),
		customCommands: options?.customCommands,
	});
	const abort = vi.spyOn(session, "abort");
	cleanups.push(async () => {
		agent.state.isStreaming = false;
		await session.dispose();
		await jobs.dispose();
		await manager.close();
		auth.close();
		dir.removeSync();
	});
	return { dir, auth, settings, jobs, register, manager, agent, session, abort };
}

function inputHarness(f: { session: AgentSession; settings: Settings; manager: SessionManager }) {
	let draft = "";
	const history: string[] = [];
	const editor = {
		pendingImages: [] as ImageContent[],
		pendingImageLinks: [] as (string | undefined)[],
		imageLinks: undefined as (string | undefined)[] | undefined,
		getText: () => draft,
		getExpandedText: () => draft,
		setText: (text: string) => {
			draft = text;
		},
		insertText: (text: string) => {
			draft += text;
		},
		setCollapsedText: (text: string) => {
			draft = text;
		},
		addToHistory: (text: string) => {
			history.push(text);
		},
		clearDraft(text?: string) {
			if (text !== undefined) history.push(text);
			draft = "";
			this.pendingImages = [];
			this.pendingImageLinks = [];
			this.imageLinks = undefined;
		},
		onSubmit: undefined as ((text: string) => Promise<void>) | undefined,
	};
	const ctx = createInteractiveModeContext({
		session: f.session,
		sessionManager: f.manager,
		settings: f.settings,
		editor: editor as unknown as InteractiveModeContext["editor"],
		multitaskModeEnabled: true,
		multitaskModeSuspended: false,
		planModeEnabled: false,
		planModePaused: false,
		vibeModeEnabled: false,
		skillCommands: new Map(),
		fileSlashCommands: new Set(),
		isKnownSlashCommand: () => false,
		withLocalSubmission: async (_text, run) => run(),
		flushPendingBashComponents: () => {},
	});
	ctx.editor = editor as unknown as InteractiveModeContext["editor"];
	const controller = new InputController(ctx);
	const tan = new TanCommandController(ctx);
	ctx.handleTanCommand = (work, images, options) => tan.start(work, images, options);
	ctx.handleQueueCommand = (text, detached) => controller.handleQueueCommand(text, detached);
	controller.setupEditorSubmitHandler();
	const submit = async (text: string, images: ImageContent[] = []) => {
		editor.pendingImages.push(...images);
		editor.pendingImageLinks.push(...images.map(() => "local://original.png"));
		// Enter resets the text synchronously, but leaves attachments for onSubmit.
		editor.setText("");
		await editor.onSubmit!(text);
	};
	return { ctx, controller, tan, editor, history, submit };
}

function user(text: string, attribution: "user" | "agent" = "user"): Extract<AgentMessage, { role: "user" }> {
	return { role: "user", content: text, attribution, timestamp: 1 };
}

function preparedGroup(): AgentMessage[] {
	return [
		{
			role: "custom",
			customType: "image-attachment",
			content: "Original attachment source.",
			attribution: "user",
			display: false,
			timestamp: 1,
		},
		{
			role: "custom",
			customType: SKILL_PROMPT_MESSAGE_TYPE,
			content: [{ type: "text", text: "Expanded skill body: preserve this, not /skill:chip." }, image],
			attribution: "user",
			display: true,
			details: { __queueChipText: "/skill:chip args" },
			timestamp: 1,
		},
	];
}

async function queueFixture(
	customCommands?: LoadedCustomCommand[],
	options?: { source?: SessionFixtureOptions; child?: SessionFixtureOptions },
) {
	const source = await fixture({ ...options?.source, customCommands });
	source.session.setMultitaskModeState({ enabled: true });
	const childManager = await SessionManager.forkFrom(
		source.manager.getSessionFile()!,
		source.dir.path(),
		source.dir.path(),
		undefined,
		{ suppressBreadcrumb: true, copyArtifacts: false },
	);
	const child = await fixture({ ...options?.child, manager: childManager, customCommands });
	const completed = Promise.withResolvers<Record<string, unknown>>();
	const context: AcpGuiExtContext = {
		getSession: id => (id === "source" ? source.session : id === "child" ? child.session : undefined),
		getAllSessions: () => [source.session, child.session],
		notifyQueuedRequestComplete: async params => {
			completed.resolve(params);
		},
		runPreparedQueuedPrompt: async (_id, messages) => {
			await child.session.promptPreparedQueuedMessage(messages);
			return { stopReason: "end_turn" };
		},
	};
	const call = (method: string, params: Record<string, unknown>) =>
		handleOmpGuiExtMethod(
			`_omp/queue/${method}`,
			{
				sessionId: "source",
				...(method === "take" ? { transferId: params.transferId ?? Bun.randomUUIDv7() } : {}),
				...params,
			},
			context,
		);
	return { source, child, context, call, completed };
}

/** A scripted non-interruptible tool: it runs until `until` settles, like any real foreground work. */
function workTool(
	name: string,
	options: { concurrency?: "shared" | "exclusive"; until?: Promise<void> } = {},
): AgentTool {
	return {
		name,
		label: name,
		description: `Scripted ${name}`,
		parameters: type({}),
		concurrency: options.concurrency,
		execute: async () => {
			await options.until;
			return { content: [{ type: "text", text: `${name} finished` }] };
		},
	};
}

type ToolEvent = readonly ["tool_execution_start" | "tool_execution_end", string];

/**
 * A real running parent turn whose tool batch is a real `wait` on an owned
 * background job followed by `companions`. Resolves once every `awaited` tool
 * event fired; the turn's next model request resolves `next`.
 */
async function waitingParent(companions: AgentTool[], awaited: readonly ToolEvent[]) {
	const waitJobs = new AsyncJobManager({ onJobComplete: async () => {} });
	const job = Promise.withResolvers<string>();
	const wait = new WaitTool({
		cwd: process.cwd(),
		settings: Settings.isolated({ "launch.enabled": false }),
		asyncJobManager: waitJobs,
		getAgentId: () => "Main",
	} as unknown as ToolSession);
	const next = Promise.withResolvers<Context>();
	const f = await fixture({
		tools: [wait as unknown as AgentTool, ...companions],
		responses: [
			{
				content: [
					{ type: "toolCall", id: "wait-1", name: "wait", arguments: {} },
					...companions.map(tool => ({
						type: "toolCall" as const,
						id: `${tool.name}-1`,
						name: tool.name,
						arguments: {},
					})),
				],
			},
			context => {
				next.resolve(context);
				return { content: ["Answered."] };
			},
		],
	});
	cleanups.push(async () => {
		job.resolve("job output");
		await waitJobs.dispose();
	});
	const h = inputHarness(f);
	const batchReady = Promise.withResolvers<void>();
	const outstanding = new Set(awaited.map(([type, toolName]) => `${type}:${toolName}`));
	f.session.subscribe(event => {
		if (event.type !== "tool_execution_start" && event.type !== "tool_execution_end") return;
		outstanding.delete(`${event.type}:${event.toolName}`);
		if (outstanding.size === 0) batchReady.resolve();
	});
	waitJobs.register("bash", "sleep until the rate limit resets", () => job.promise, { ownerId: "Main" });
	const run = f.session.prompt("Wait for the background job.");
	await batchReady.promise;
	return { f, h, waitJobs, job, next, run };
}

/**
 * A real running parent turn whose tool batch is `tools`, in order. Resolves once every `awaited`
 * tool event fired; the turn's next model request resolves `next`.
 */
async function workingParent(tools: AgentTool[], awaited: readonly ToolEvent[]) {
	const next = Promise.withResolvers<Context>();
	const f = await fixture({
		tools,
		responses: [
			{
				content: tools.map(tool => ({
					type: "toolCall" as const,
					id: `${tool.name}-1`,
					name: tool.name,
					arguments: {},
				})),
			},
			context => {
				next.resolve(context);
				return { content: ["Answered."] };
			},
		],
	});
	const h = inputHarness(f);
	const batchReady = Promise.withResolvers<void>();
	const outstanding = new Set(awaited.map(([type, toolName]) => `${type}:${toolName}`));
	f.session.subscribe(event => {
		if (event.type !== "tool_execution_start" && event.type !== "tool_execution_end") return;
		outstanding.delete(`${event.type}:${event.toolName}`);
		if (outstanding.size === 0) batchReady.resolve();
	});
	const run = f.session.prompt("Run the build, then deploy.");
	await batchReady.promise;
	return { f, h, next, run };
}

function toolResultText(session: AgentSession, toolCallId: string): string {
	const result = session.messages.find(message => message.role === "toolResult" && message.toolCallId === toolCallId);
	return JSON.stringify(result);
}

describe("Multitask Enter reaches the same session (T1, T2, T5)", () => {
	it("queues the message for the running session and neither aborts nor skips a running or a not-yet-started tool call", async () => {
		const release = Promise.withResolvers<void>();
		// `build` is running; `deploy` is exclusive, so it has not started while `build` runs.
		const p = await workingParent(
			[
				workTool("build", { concurrency: "shared", until: release.promise }),
				workTool("deploy", { concurrency: "exclusive" }),
			],
			[["tool_execution_start", "build"]],
		);
		cleanups.push(async () => release.resolve());
		await p.h.submit("Use the staging cluster instead.");
		expect(p.f.register).not.toHaveBeenCalled();
		expect(p.f.session.getQueuedMessages().steering).toEqual(["Use the staging cluster instead."]);
		release.resolve();
		const context = await p.next.promise;
		await p.run;
		// Both calls ran to their own result: nothing was aborted and nothing was skipped.
		expect(toolResultText(p.f.session, "build-1")).toContain("build finished");
		expect(toolResultText(p.f.session, "deploy-1")).toContain("deploy finished");
		expect(toolResultText(p.f.session, "deploy-1")).not.toContain("Skipped");
		// The message was read at the batch boundary by the same session.
		const roles = context.messages.map(message => message.role);
		const delivered = context.messages.findLastIndex(
			message => message.role === "user" && JSON.stringify(message.content).includes("staging cluster"),
		);
		expect(delivered).toBeGreaterThan(roles.lastIndexOf("toolResult"));
		expect(p.f.abort).not.toHaveBeenCalled();
	});

	const sameSessionInputs: Array<{ kind: string; text: string; images?: ImageContent[]; skill?: boolean }> = [
		{ kind: "a correction", text: "Count In Review as done here." },
		{ kind: "a bare continue nudge", text: "продолжи" },
		{ kind: "a keyword-only message", text: "multitask" },
		{ kind: "an image-only message", text: "[Image #1]", images: [image] },
		{ kind: "a skill command", text: "/skill:inspect check this", skill: true },
	];
	for (const input of sameSessionInputs) {
		it(`sends ${input.kind} to the running session instead of starting a separate one`, async () => {
			const f = await fixture();
			const h = inputHarness(f);
			if (input.skill) {
				const filePath = path.join(f.dir.path(), "skill.md");
				await Bun.write(filePath, "---\nname: inspect\ndescription: test\n---\nInspect the actual subsystem.\n");
				h.ctx.skillCommands.set("skill:inspect", {
					name: "inspect",
					description: "test",
					filePath,
					baseDir: f.dir.path(),
					source: "test",
				});
			}
			f.agent.state.isStreaming = true;
			await h.submit(input.text, input.images);
			expect(f.register).not.toHaveBeenCalled();
			const queued = f.agent.peekSteeringQueue();
			expect(queued).toHaveLength(1);
			if (input.skill) expect(JSON.stringify(queued[0])).toContain("Inspect the actual subsystem.");
			else if (input.images) expect(JSON.stringify(queued[0])).toContain('"type":"image"');
			else expect(JSON.stringify(queued[0])).toContain(input.text);
			expect(f.abort).not.toHaveBeenCalled();
		});
	}

	for (const mode of ["steer", "background"] as const) {
		it(`steers a message injected by an extension or host into the running session and never forks it (enterWhileBusy: ${mode})`, async () => {
			// What `pi.sendUserMessage` and a protocol host use: the session API, not the composer.
			enterWhileBusy = mode;
			const f = await fixture();
			inputHarness(f);
			f.session.setMultitaskModeState({ enabled: true });
			f.agent.state.isStreaming = true;
			await f.session.sendUserMessage("Stop waves 1-3.", { deliverAs: "steer" });
			expect(f.register).not.toHaveBeenCalled();
			expect(f.session.getQueuedMessages().steering).toEqual(["Stop waves 1-3."]);
			expect(f.abort).not.toHaveBeenCalled();
		});
	}

	it("takes a queued, not-yet-read message back into the editor with the dequeue action (T11)", async () => {
		const f = await fixture();
		const h = inputHarness(f);
		f.agent.state.isStreaming = true;
		await h.submit("Sent to the wrong session.");
		expect(f.session.getQueuedMessages().steering).toEqual(["Sent to the wrong session."]);
		h.controller.handleDequeue();
		expect(f.session.getQueuedMessages().steering).toEqual([]);
		expect(f.agent.peekSteeringQueue()).toEqual([]);
		expect(h.editor.getText()).toBe("Sent to the wrong session.");
	});

	it("gives text typed while an ask dialog is open to that dialog as its answer, not to a new request (T10)", async () => {
		const f = await fixture();
		const h = inputHarness(f);
		f.agent.state.isStreaming = true;
		const answers: string[] = [];
		h.ctx.answerOpenAskDialog = text => {
			answers.push(text);
			return true;
		};
		await h.submit("да, я просто нажать не успел");
		expect(answers).toEqual(["да, я просто нажать не успел"]);
		expect(f.register).not.toHaveBeenCalled();
		expect(f.agent.peekSteeringQueue()).toEqual([]);
		// A dialog that already settled declines: the text is an ordinary message again.
		h.ctx.answerOpenAskDialog = () => false;
		await h.submit("Next message.");
		expect(f.session.getQueuedMessages().steering).toEqual(["Next message."]);
	});
});

describe("Explicit background requests (T5, T7, T12)", () => {
	it("the background key starts the draft as a background request named by one short title and acknowledges it at once", async () => {
		const f = await fixture();
		const h = inputHarness(f);
		const sent = vi.spyOn(f.session, "sendCustomMessage");
		h.editor.setText("Audit the retry policy of the uploader\nand list every unbounded loop you find in it.");
		await h.controller.handleBackgroundRequestKey();
		expect(f.register).toHaveBeenCalledTimes(1);
		const [, label, , options] = f.register.mock.calls[0]!;
		expect(label).toBe("Audit the retry policy of the uploader");
		expect(options).toMatchObject({ request: expect.stringContaining("unbounded loop") });
		// Idle: the acknowledgement is in the transcript before anything else is typed.
		const dispatch = f.session.messages.find(
			message => message.role === "custom" && message.customType === "background-tan-dispatch",
		);
		expect(dispatch).toMatchObject({
			details: { jobId: "background-request", title: "Audit the retry policy of the uploader", status: "running" },
		});
		expect(JSON.stringify(dispatch)).toContain('Background request \\"Audit the retry policy of the uploader\\"');
		expect(sent.mock.calls[0]![1]).toMatchObject({ deliverAs: "nextTurn" });
		expect(h.editor.getText()).toBe("");
		expect(f.agent.peekSteeringQueue()).toEqual([]);
	});

	it("paints the dispatch card at once during a running turn, costs no model request, leaves `wait` alone, and gives the note to the model once with the next message", async () => {
		const waitJobs = new AsyncJobManager({ onJobComplete: async () => {} });
		const job = Promise.withResolvers<string>();
		const wait = new WaitTool({
			cwd: process.cwd(),
			settings: Settings.isolated({ "launch.enabled": false }),
			asyncJobManager: waitJobs,
			getAgentId: () => "Main",
		} as unknown as ToolSession);
		// Every model request after the first (which asks for the wait) records what it was given.
		const contexts: Context[] = [];
		const answer = (text: string) => (context: Context) => {
			contexts.push(context);
			return { content: [text] };
		};
		const f = await fixture({
			tools: [wait as unknown as AgentTool],
			responses: [
				{ content: [{ type: "toolCall", id: "wait-1", name: "wait", arguments: {} }] },
				answer("Waited."),
				answer("Read it."),
			],
		});
		cleanups.push(async () => {
			job.resolve("job output");
			await waitJobs.dispose();
		});
		const h = inputHarness(f);
		const waiting = Promise.withResolvers<void>();
		f.session.subscribe(event => {
			if (event.type === "tool_execution_start" && event.toolName === "wait") waiting.resolve();
		});
		waitJobs.register("bash", "sleep until the rate limit resets", () => job.promise, { ownerId: "Main" });
		const run = f.session.prompt("Wait for the background job.");
		await waiting.promise;
		const cardsBefore = h.ctx.chatContainer.children.length;
		const noteCount = (messages: readonly unknown[]) =>
			messages.filter(message => JSON.stringify(message).includes("Check the flaky test.")).length;

		h.editor.setText("Check the flaky test.");
		await h.controller.handleBackgroundRequestKey();

		// The user sees the card now; the model has been given nothing and nothing is queued for it.
		expect(f.register).toHaveBeenCalledTimes(1);
		expect(h.ctx.chatContainer.children.length).toBe(cardsBefore + 1);
		expect(noteCount(f.session.messages)).toBe(0);
		expect(f.agent.peekSteeringQueue()).toEqual([]);
		// Longer than the loop's steering poll: a queued note would have ended the wait by now.
		await Bun.sleep(600);
		expect(f.session.messages.some(message => message.role === "toolResult")).toBe(false);

		job.resolve("job output");
		await run;
		expect(
			f.session.messages.find(message => message.role === "toolResult" && message.toolCallId === "wait-1"),
		).not.toMatchObject({ details: { interrupted: true } });
		// The turn's own next request did not carry the note; the turn's end put it in the transcript.
		expect(noteCount(contexts[0]!.messages)).toBe(0);
		await Bun.sleep(0);
		expect(noteCount(f.session.messages)).toBe(1);

		await f.session.prompt("What is running?");
		expect(noteCount(contexts[1]!.messages)).toBe(1);
		// Two user prompts made three model requests; the dispatch made none.
		expect(contexts).toHaveLength(2);
		expect(h.ctx.chatContainer.children.length).toBe(cardsBefore + 1);
	});

	it("queues the held note ahead of a message the user sends while the turn still runs, and shows its card once", async () => {
		const f = await fixture();
		const h = inputHarness(f);
		f.agent.state.isStreaming = true;
		h.editor.setText("Check the flaky test.");
		await h.controller.handleBackgroundRequestKey();
		expect(f.agent.peekSteeringQueue()).toEqual([]);
		const card = h.ctx.liveDispatchCards?.get("background-request");
		expect(card && h.ctx.chatContainer.children.includes(card)).toBe(true);

		await h.tan.flushDispatchNotes("user-message");
		const queued = f.agent.peekSteeringQueue();
		expect(queued).toHaveLength(1);
		expect(queued[0]).toMatchObject({
			customType: "background-tan-dispatch",
			details: { title: "Check the flaky test." },
		});

		// The transcript renderer meets the delivered note: the card painted at dispatch is that card.
		const helpers = new UiHelpers(h.ctx);
		const shown = h.ctx.chatContainer.children.length;
		helpers.addMessageToChat(queued[0]!);
		expect(h.ctx.chatContainer.children.length).toBe(shown);
		// A later replay of the transcript has no painted card to reuse and draws it.
		helpers.addMessageToChat(queued[0]!);
		expect(h.ctx.chatContainer.children.length).toBe(shown + 1);
	});

	it("names a skill request by the command as typed, not by its expanded body", async () => {
		const f = await fixture();
		const h = inputHarness(f);
		const filePath = path.join(f.dir.path(), "skill.md");
		await Bun.write(filePath, "---\nname: inspect\ndescription: test\n---\nInspect the actual subsystem.\n");
		h.ctx.skillCommands.set("skill:inspect", {
			name: "inspect",
			description: "test",
			filePath,
			baseDir: f.dir.path(),
			source: "test",
		});
		h.editor.setText("/skill:inspect uploader");
		await h.controller.handleBackgroundRequestKey();
		const [, label, , options] = f.register.mock.calls[0]!;
		expect(label).toBe("/skill:inspect uploader");
		expect(options?.request).toContain("Inspect the actual subsystem.");
	});

	it("keeps the key's new-line meaning where no background request can start", async () => {
		const f = await fixture();
		const h = inputHarness(f);
		h.ctx.multitaskModeEnabled = false;
		h.editor.setText("first line");
		await h.controller.handleBackgroundRequestKey();
		expect(h.editor.getText()).toBe("first line\n");
		expect(f.register).not.toHaveBeenCalled();
	});

	it("refuses an identical request that is still running, restores the draft, and starts it when forced", async () => {
		const f = await fixture();
		const h = inputHarness(f);
		vi.spyOn(f.jobs, "getRunningJobs").mockReturnValue([
			{ id: "bg_1", label: "Check the flaky test.", request: "Check the flaky test.", status: "running" },
		] as never);
		h.editor.setText("Check the flaky test.");
		await h.controller.handleBackgroundRequestKey();
		expect(f.register).not.toHaveBeenCalled();
		expect(h.editor.getText()).toBe("Check the flaky test.");
		expect(h.ctx.showError).toHaveBeenCalledWith(expect.stringContaining("still running"));
		expect(h.ctx.showError).toHaveBeenCalledWith(expect.stringContaining("--force"));
		expect(await h.ctx.handleTanCommand("Check the flaky test.", undefined, { force: true })).toBe(true);
		expect(f.register).toHaveBeenCalledTimes(1);
	});

	it("refuses a request over multitask.maxBackgroundRequests with a message naming the running ones and restores the draft", async () => {
		const f = await fixture({ settings: { "multitask.maxBackgroundRequests": 2 } });
		const h = inputHarness(f);
		vi.spyOn(f.jobs, "getRunningJobs").mockReturnValue([
			{ id: "bg_1", label: "First", request: "First", status: "running" },
			{ id: "bg_2", label: "Second", request: "Second", status: "running" },
			// Not a background request: other background jobs never count against the limit.
			{ id: "bash_1", label: "sleep 100", status: "running" },
		] as never);
		h.editor.setText("Third request.");
		await h.controller.handleBackgroundRequestKey();
		expect(f.register).not.toHaveBeenCalled();
		expect(h.editor.getText()).toBe("Third request.");
		expect(h.ctx.showError).toHaveBeenCalledWith(expect.stringContaining("2 of 2"));
		expect(h.ctx.showError).toHaveBeenCalledWith(expect.stringContaining('"First"'));
		expect(h.ctx.showError).toHaveBeenCalledWith(expect.stringContaining("multitask.maxBackgroundRequests"));
	});
});

describe('Multitask Enter with multitask.enterWhileBusy: "background" (the earlier default, T5/A3)', () => {
	beforeEach(() => {
		enterWhileBusy = "background";
	});

	it("forks a real journal without steering, aborting or replacing the running parent", async () => {
		const f = await fixture();
		const h = inputHarness(f);
		const parentMessage = user("Keep executing the parent task.");
		f.agent.appendMessage(parentMessage);
		f.manager.appendMessage(parentMessage);
		f.agent.state.isStreaming = true;
		const before = [...f.session.messages];
		await h.submit("Investigate an independent issue.");
		expect(f.register).toHaveBeenCalledTimes(1);
		const agentId = f.register.mock.calls[0]![3]!.agentId!;
		const clonePath = path.join(f.manager.getSessionFile()!.slice(0, -6), `${agentId}.jsonl`);
		const clone = await loadSessionFile(clonePath);
		expect(clone.entries.find(entry => entry.type === "session")).toMatchObject({
			parentSession: f.manager.getSessionId(),
		});
		expect(clone.entries.some(entry => entry.type === "message" && entry.message.role === "user")).toBe(true);
		expect(f.session.messages).toEqual(before);
		expect(f.agent.peekSteeringQueue()).toEqual([]);
		expect(f.agent.peekFollowUpQueue()).toEqual([]);
		expect(f.agent.state.isStreaming).toBe(true);
		expect(f.abort).not.toHaveBeenCalled();
		expect(h.editor.getText()).toBe("");
		expect(h.history).toContain("Investigate an independent issue.");
	});

	for (const mode of ["off", "plan", "paused-plan", "suspended", "approval"] as const) {
		it(`keeps parent steering and never forks in ${mode}`, async () => {
			const f = await fixture();
			const h = inputHarness(f);
			f.agent.state.isStreaming = true;
			if (mode === "off") h.ctx.multitaskModeEnabled = false;
			if (mode === "plan") h.ctx.planModeEnabled = true;
			if (mode === "paused-plan") h.ctx.planModePaused = true;
			if (mode === "suspended") h.ctx.multitaskModeSuspended = true;
			if (mode === "approval") h.ctx.approvalOwnsComposer = true;
			await h.submit("Amend this turn.");
			expect(f.register).not.toHaveBeenCalled();
			expect(f.session.getQueuedMessages().steering).toEqual(["Amend this turn."]);
			expect(f.abort).not.toHaveBeenCalled();
		});
	}

	for (const finished of [[], [workTool("read")]]) {
		it(`steers a parent blocked only in \`wait\` instead of forking the request away${finished.length > 0 ? " (a finished call shares the batch)" : ""}`, async () => {
			// A call that already finished stays in the batch: its result is only
			// flushed after the earlier `wait`, yet the parent is merely waiting.
			const p = await waitingParent(finished, [
				["tool_execution_start", "wait"],
				...finished.map(tool => ["tool_execution_end", tool.name] as const),
			]);
			await p.h.submit("Is the task stuck?");
			expect(p.f.register).not.toHaveBeenCalled();
			const context = await p.next.promise;
			await p.run;
			expect(
				p.f.session.messages.find(message => message.role === "toolResult" && message.toolCallId === "wait-1"),
			).toMatchObject({ details: { interrupted: true } });
			expect(
				context.messages.some(
					message => message.role === "user" && JSON.stringify(message.content).includes("Is the task stuck?"),
				),
			).toBe(true);
			// Only the wait ended: the background job it watched keeps running.
			expect(p.waitJobs.getRunningJobs({ ownerId: "Main" })).toHaveLength(1);
			expect(p.f.abort).not.toHaveBeenCalled();
		});
	}

	for (const concurrency of ["shared", "exclusive"] as const) {
		it(`still forks while the waiting batch holds ${concurrency === "shared" ? "running" : "not-yet-started"} work steering cannot cut short`, async () => {
			const release = Promise.withResolvers<void>();
			const p = await waitingParent(
				[workTool("build", { concurrency, until: release.promise })],
				// An exclusive call starts only after `wait` finishes, so only `wait` has started.
				concurrency === "shared"
					? [
							["tool_execution_start", "wait"],
							["tool_execution_start", "build"],
						]
					: [["tool_execution_start", "wait"]],
			);
			// Runs before the fixture teardown even when an assertion fails, so the batch can end.
			cleanups.push(async () => release.resolve());
			await p.h.submit("Check an unrelated issue.");
			expect(p.f.register).toHaveBeenCalledTimes(1);
			expect(p.f.session.getQueuedMessages().steering).toEqual([]);
			p.job.resolve("job output");
			release.resolve();
			await p.next.promise;
			await p.run;
			// The wait ended on its job, not on the forked request.
			const waitResult = p.f.session.messages.find(
				message => message.role === "toolResult" && message.toolCallId === "wait-1",
			);
			expect(waitResult).not.toMatchObject({ details: { interrupted: true } });
			expect(JSON.stringify(waitResult)).toContain("sleep until the rate limit resets");
			expect(p.f.abort).not.toHaveBeenCalled();
		});
	}

	it("idle Enter remains an ordinary parent prompt", async () => {
		const f = await fixture();
		const h = inputHarness(f);
		await h.submit("First request.");
		expect(f.register).not.toHaveBeenCalled();
		expect(
			f.session.messages.some(
				message => message.role === "user" && JSON.stringify(message.content).includes("First request."),
			),
		).toBe(true);
	});

	it("expands the actual skill file and forwards attachments through the existing fork lifecycle", async () => {
		const f = await fixture();
		const h = inputHarness(f);
		const filePath = path.join(f.dir.path(), "skill.md");
		await Bun.write(filePath, "---\nname: inspect\ndescription: test\n---\nInspect the actual subsystem.\n");
		const skill: Skill = { name: "inspect", description: "test", filePath, baseDir: f.dir.path(), source: "test" };
		h.ctx.skillCommands.set("skill:inspect", skill);
		f.agent.state.isStreaming = true;
		const tan = vi.spyOn(h.ctx, "handleTanCommand");
		await h.submit("/skill:inspect check this [Image #1]", [image]);
		expect(f.register).toHaveBeenCalledTimes(1);
		expect(tan.mock.calls[0]![0]).toContain("Inspect the actual subsystem.");
		expect(tan.mock.calls[0]![0]).toContain("check this [Image #1]");
		expect(tan.mock.calls[0]![1]).toEqual([image]);
		expect(h.editor.pendingImages).toEqual([]);
		expect(f.agent.peekSteeringQueue()).toEqual([]);
	});

	it("image-only requests launch with their image payload", async () => {
		const f = await fixture();
		const h = inputHarness(f);
		f.agent.state.isStreaming = true;
		const tan = vi.spyOn(h.ctx, "handleTanCommand");
		// Real image-only Enter has a chip-expanded marker, but no prose.
		await h.submit("[Image #1]", [image]);
		expect(f.register).toHaveBeenCalledTimes(1);
		expect(tan.mock.calls[0]![1]).toEqual([image]);
	});

	it("does not revive an image whose last chip was deleted before empty Enter", async () => {
		const f = await fixture();
		const h = inputHarness(f);
		f.agent.state.isStreaming = true;
		await h.submit("", [image]);
		expect(f.register).not.toHaveBeenCalled();
		expect(h.editor.pendingImages).toEqual([]);
		expect(f.abort).not.toHaveBeenCalled();
	});

	it("merges the failed request with newer text and attachments exactly once", async () => {
		const f = await fixture();
		const h = inputHarness(f);
		f.agent.state.isStreaming = true;
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(f.manager, "flush").mockImplementationOnce(async () => {
			entered.resolve();
			await release.promise;
			throw new Error("persist failed");
		});
		const pending = h.submit("Old request [Image #1]", [image]);
		await entered.promise;
		const newer = { ...image, data: "newer-image" };
		h.editor.pendingImages.push(newer);
		h.editor.pendingImageLinks.push("local://newer.png");
		h.editor.setText("New draft [Image #1]");
		release.resolve();
		await pending;
		expect(h.editor.getText()).toBe("Old request [Image #2]\n\nNew draft [Image #1]");
		expect(h.editor.pendingImages).toEqual([newer, image]);
		expect(h.editor.pendingImageLinks).toEqual(["local://newer.png", "local://original.png"]);
		expect(h.ctx.showError).toHaveBeenCalledWith("persist failed");
		expect(f.register).not.toHaveBeenCalled();
		expect(f.agent.peekSteeringQueue()).toEqual([]);
	});

	it("a refused fork restores the full draft instead of falling back to steering", async () => {
		const f = await fixture();
		const h = inputHarness(f);
		f.agent.state.isStreaming = true;
		f.register.mockImplementationOnce(() => {
			throw new Error("job quota exhausted");
		});
		await h.submit("Do not lose this [Image #1]", [image]);
		expect(h.editor.getText()).toBe("Do not lose this [Image #1]");
		expect(h.editor.pendingImages).toEqual([image]);
		expect(h.ctx.showError).toHaveBeenCalled();
		expect(f.agent.peekSteeringQueue()).toEqual([]);
	});

	it("a failed breadcrumb does not restore a duplicate of an already registered child", async () => {
		const f = await fixture();
		const h = inputHarness(f);
		f.agent.state.isStreaming = true;
		vi.spyOn(f.session, "sendCustomMessage").mockRejectedValueOnce(new Error("breadcrumb persistence failed"));
		await h.submit("Exactly one independent request.");
		// T7: during a running turn the note is held and saved later; that save failing is
		// logged, and still must not hand the request back as a draft.
		await h.tan.flushDispatchNotes("turn-end");
		expect(f.register).toHaveBeenCalledTimes(1);
		expect(h.editor.getText()).toBe("");
		expect(h.ctx.showError).not.toHaveBeenCalled();
		const childRequests: AgentMessage[] = [];
		vi.spyOn(sdk, "createAgentSession").mockImplementationOnce(async options => {
			const clone = await fixture({ manager: options?.sessionManager });
			clone.session.subscribe(event => {
				if (event.type === "message_end" && event.message.role === "user") childRequests.push(event.message);
			});
			return { session: clone.session } as CreateAgentSessionResult;
		});
		const run = f.register.mock.calls[0]![2];
		await run({
			jobId: "background-request",
			signal: new AbortController().signal,
			reportProgress: async () => {},
			markRunning: () => {},
		});
		expect(f.register).toHaveBeenCalledTimes(1);
		expect(
			childRequests.filter(
				message =>
					message.role === "user" && JSON.stringify(message.content).includes("Exactly one independent request."),
			),
		).toHaveLength(1);
		expect(f.abort).not.toHaveBeenCalled();
	});

	it("explicit steer, /queue, shorthand and follow-up keep distinct real queue semantics", async () => {
		const f = await fixture();
		const h = inputHarness(f);
		f.agent.state.isStreaming = true;
		await h.controller.handleSteerCommand("Explicit parent correction.");
		await h.submit("/queue Later request.");
		await h.submit("=> Another later request.");
		h.editor.setText("Follow-up key request.");
		await h.controller.handleFollowUp();
		expect(f.session.getQueuedMessages().steering).toEqual(["Explicit parent correction."]);
		expect(f.session.getQueuedMessages().followUp).toEqual([
			"Later request.",
			"Another later request.",
			"Follow-up key request.",
		]);
		expect(f.register).not.toHaveBeenCalled();
		expect(f.abort).not.toHaveBeenCalled();
	});

	it("keeps namespaced custom command side effects local and executes them once", async () => {
		let executions = 0;
		const command = sideEffectCommand(() => {
			executions++;
			return undefined;
		});
		const f = await fixture({ customCommands: [command] });
		const h = inputHarness(f);
		f.agent.state.isStreaming = true;
		await h.submit("/probe:command original input");
		expect(executions).toBe(1);
		expect(f.register).not.toHaveBeenCalled();
		expect(f.agent.peekSteeringQueue()).toEqual([]);
	});

	it("executes local extension commands once when idle and streaming without user bubbles, steering, or model calls", async () => {
		const calls: string[] = [];
		const f = await fixture({
			extensionCommands: [
				{
					name: "id",
					handler: args => {
						calls.push(args);
					},
				},
			],
		});
		const h = inputHarness(f);
		const onInputCallback = vi.fn();
		const startPendingSubmission = vi.spyOn(h.ctx, "startPendingSubmission");
		const streamSpy = vi.spyOn(f.agent, "streamFn");
		h.ctx.onInputCallback = onInputCallback;

		await h.submit("/id idle-arg", [image]);
		f.agent.state.isStreaming = true;
		await h.submit("/id streaming-arg", [image]);

		expect(calls).toEqual(["idle-arg", "streaming-arg"]);
		expect(h.history).toEqual(["/id idle-arg", "/id streaming-arg"]);
		expect(h.editor.pendingImages).toEqual([]);
		expect(h.editor.pendingImageLinks).toEqual([]);
		expect(onInputCallback).not.toHaveBeenCalled();
		expect(startPendingSubmission).not.toHaveBeenCalled();
		expect(f.session.messages).toEqual([]);
		expect(f.agent.peekSteeringQueue()).toEqual([]);
		expect(f.register).not.toHaveBeenCalled();
		expect(streamSpy).not.toHaveBeenCalled();
	});

	it("restores text and images when deferred input preprocessing rejects", async () => {
		const f = await fixture();
		const h = inputHarness(f);
		f.agent.state.isStreaming = true;
		f.session.setDeferredExtensionLoader(async () => {});
		// Fault-inject the public load boundary with a real pending loader;
		// this Bun version does not support spying on getter descriptors.
		vi.spyOn(f.session, "loadDeferredExtensions").mockRejectedValueOnce(new Error("extension startup failed"));
		await h.submit("Still unsent [Image #1]", [image]);
		expect(h.editor.getText()).toBe("Still unsent [Image #1]");
		expect(h.editor.pendingImages).toEqual([image]);
		expect(h.ctx.showError).toHaveBeenCalledWith("extension startup failed");
		expect(f.register).not.toHaveBeenCalled();
	});

	it("local shell input still runs locally rather than becoming a model task", async () => {
		const f = await fixture();
		const h = inputHarness(f);
		f.agent.state.isStreaming = true;
		const bash = vi.fn(async () => {});
		h.ctx.handleBashCommand = bash;
		await h.submit("! printf hello");
		expect(bash).toHaveBeenCalledWith("printf hello", false);
		expect(f.register).not.toHaveBeenCalled();
	});
});

function sideEffectCommand(execute: () => string | undefined): LoadedCustomCommand {
	return {
		path: "/test/local-command.ts",
		resolvedPath: "/test/local-command.ts",
		source: "project",
		command: { name: "probe:command", description: "Count local execution.", execute },
	};
}

describe("Queued request claims", () => {
	it("dispatches already-expanded custom input without replaying its side effect", async () => {
		let executions = 0;
		const command = sideEffectCommand(() => {
			executions++;
			return "/probe:command expanded input";
		});
		const h = await queueFixture([command]);
		h.source.agent.state.isStreaming = true;
		await h.source.session.prompt("/probe:command original input", { streamingBehavior: "followUp" });
		expect(executions).toBe(1);
		const claim = await h.call("take", { text: "/probe:command original input" });
		expect(claim.taken).toBe(true);
		expect(await h.call("dispatch", { token: claim.token, childSessionId: "child" })).toMatchObject({
			accepted: true,
		});
		await h.completed.promise;
		expect(executions).toBe(1);
		expect(
			h.child.session.messages.some(
				message =>
					message.role === "user" && JSON.stringify(message.content).includes("/probe:command expanded input"),
			),
		).toBe(true);
	});

	it("takes only the selected user group, restoring exact prepared objects in original order", async () => {
		const h = await queueFixture();
		const group = preparedGroup();
		const before = user("before");
		const agentMessage = user("agent handoff", "agent");
		const after = user("after");
		h.source.agent.replaceQueue("followUp", [before, agentMessage, ...group, after]);
		expect(await h.call("take", { text: "agent handoff" })).toMatchObject({ taken: false });
		const claim = await h.call("take", { text: "/skill:chip args" });
		expect(claim.taken).toBe(true);
		expect(h.source.agent.peekFollowUpQueue()).toEqual([before, agentMessage, after]);
		const newer = user("newer");
		h.source.agent.followUp(newer);
		expect(await h.call("restore", { token: claim.token })).toMatchObject({ restored: true });
		const restored = h.source.agent.peekFollowUpQueue();
		expect(restored).toEqual([before, agentMessage, ...group, after, newer]);
		expect(restored[2]).toBe(group[0]);
		expect(restored[3]).toBe(group[1]);
		await h.call("restore", { token: claim.token });
		expect(h.source.agent.peekFollowUpQueue()).toHaveLength(6);
	});

	it("fails closed for Plan, paused Plan and suspended overlays without removing input", async () => {
		for (const base of [{ id: "plan", paused: false }, { id: "plan", paused: true }, { id: "vibe" }] as const) {
			const h = await queueFixture();
			h.source.manager.appendModeSetPatch({ base });
			h.source.agent.followUp(user("queued"));
			await expect(h.call("take", { text: "queued" })).rejects.toThrow();
			expect(h.source.session.getQueuedMessages().followUp).toEqual(["queued"]);
		}
	});

	it("restores on real model-preflight rejection and never runs prepared slash commands twice", async () => {
		const h = await queueFixture();
		const group = preparedGroup();
		h.source.agent.replaceQueue("followUp", group);
		const claim = await h.call("take", { text: "/skill:chip args" });
		vi.spyOn(unwrapModelPresetRegistry(h.child.session.modelRegistry), "getApiKey").mockRejectedValueOnce(
			new Error("preflight rejected"),
		);
		const result = await h.call("dispatch", { token: claim.token, childSessionId: "child" });
		expect(result.accepted).toBe(false);
		expect(h.source.agent.peekFollowUpQueue()[0]).toBe(group[0]);
		expect(h.source.agent.peekFollowUpQueue()[1]).toBe(group[1]);
		expect(h.child.session.messages).toEqual([]);
	});

	it("runs real child turn once with images/companions and makes token retries idempotent", async () => {
		const h = await queueFixture();
		const group = preparedGroup();
		h.source.agent.state.isStreaming = true;
		h.source.agent.replaceQueue("followUp", group);
		const claim = await h.call("take", { text: "/skill:chip args" });
		const run = vi.spyOn(h.context, "runPreparedQueuedPrompt");
		const result = await h.call("dispatch", { token: claim.token, childSessionId: "child" });
		expect(result).toMatchObject({ accepted: true, sessionId: "child" });
		expect(await h.completed.promise).toMatchObject({ stopReason: "end_turn" });
		expect(await h.call("dispatch", { token: claim.token, childSessionId: "child" })).toEqual(result);
		expect(run).toHaveBeenCalledTimes(1);
		expect(h.source.agent.peekFollowUpQueue()).toEqual([]);
		expect(h.source.agent.state.isStreaming).toBe(true);
		expect(h.source.abort).not.toHaveBeenCalled();
		expect(h.child.session.messages).toContainEqual(group[0]);
		expect(h.child.session.messages).toContainEqual(group[1]);
		expect(await h.call("restore", { token: claim.token })).toMatchObject({ restored: false });
	});

	it("rejects a token from another source or targeting the parent instead of its fork", async () => {
		const h = await queueFixture();
		h.source.agent.followUp(user("queued"));
		const claim = await h.call("take", { text: "queued" });
		await expect(
			h.call("dispatch", { token: claim.token, sessionId: "child", childSessionId: "source" }),
		).rejects.toThrow("does not belong");
		await expect(h.call("dispatch", { token: claim.token, childSessionId: "source" })).rejects.toThrow("separate");
		await h.call("restore", { token: claim.token });
		expect(h.source.session.getQueuedMessages().followUp).toEqual(["queued"]);
	});
});

async function acpFixture(options?: {
	responses?: MockModelOptions["responses"];
	tools?: AgentTool[];
	sourceResponses?: MockModelOptions["responses"];
	sourceTools?: AgentTool[];
}) {
	const source = await fixture({ responses: options?.sourceResponses, tools: options?.sourceTools });
	const created: AgentSession[] = [];
	const updates: SessionNotification[] = [];
	const permissions: RequestPermissionRequest[] = [];
	const controller = new AbortController();
	const completed = Promise.withResolvers<Record<string, unknown>>();
	const connection = {
		sessionUpdate: async (notification: SessionNotification) => {
			updates.push(notification);
		},
		extNotification: async (method: string, params: Record<string, unknown>) => {
			if (method === "_omp/queue/completed") completed.resolve(params);
		},
		requestPermissionWithCancel: (request: RequestPermissionRequest) => {
			permissions.push(request);
			return {
				promise: Promise.resolve({ outcome: { outcome: "selected", optionId: "reject_once" } }),
				cancel: () => {},
			};
		},
		signal: controller.signal,
		closed: Promise.withResolvers<void>().promise,
	} as unknown as AgentSideConnection;
	let parentIssued = false;
	const acp = new AcpAgent(
		connection,
		async cwd => {
			if (!parentIssued) {
				parentIssued = true;
				expect(path.resolve(cwd)).toBe(path.resolve(source.manager.getCwd()));
				return source.session;
			}
			const child = await fixture({ ...options, cwd });
			created.push(child.session);
			return child.session;
		},
		source.session,
	);
	const parent = await acp.newSession({ cwd: source.dir.path(), mcpServers: [] });
	// The constructor's initialSession is not consumed by newSession.
	// Assert that this protocol handle belongs to the actual factory parent.
	expect(parent.sessionId).toBe(source.session.sessionId);
	source.session.setMultitaskModeState({ enabled: true });
	const fork = await acp.unstable_forkSession({ sessionId: parent.sessionId, cwd: source.dir.path(), mcpServers: [] });
	const child = created.find(session => session.sessionId === fork.sessionId);
	if (!child) throw new Error("Fork handle does not identify a factory-created child session.");
	expect(child).not.toBe(source.session);
	cleanups.push(async () => {
		await acp.closeSession({ sessionId: fork.sessionId });
		await acp.closeSession({ sessionId: parent.sessionId });
		controller.abort();
	});
	const call = (method: string, params: Record<string, unknown>) =>
		acp.extMethod(`_omp/queue/${method}`, {
			sessionId: parent.sessionId,
			...(method === "take" ? { transferId: params.transferId ?? Bun.randomUUIDv7() } : {}),
			...params,
		});
	return { source, child, created, acp, parent, fork, call, updates, permissions, completed };
}

describe("Prepared queue dispatch ACP ownership", () => {
	it("forwards child transcript/completion and never invokes parent abort", async () => {
		const h = await acpFixture();
		h.source.agent.state.isStreaming = true;
		h.source.agent.followUp(user("An independent queued request."));
		const claim = await h.call("take", { text: "An independent queued request." });
		const result = await h.call("dispatch", { token: claim.token, childSessionId: h.fork.sessionId });
		expect(result).toMatchObject({ accepted: true, sessionId: h.fork.sessionId });
		expect(await h.completed.promise).toMatchObject({ stopReason: "end_turn", sessionId: h.fork.sessionId });
		expect(
			h.updates.some(
				update => update.sessionId === h.fork.sessionId && update.update.sessionUpdate === "agent_message_chunk",
			),
		).toBe(true);
		expect(
			h.updates.some(
				update => update.sessionId === h.parent.sessionId && update.update.sessionUpdate === "agent_message_chunk",
			),
		).toBe(false);
		expect(h.source.abort).not.toHaveBeenCalled();
		expect(h.source.agent.state.isStreaming).toBe(true);
	});

	it("child cancellation cannot restore started work or cancel the parent", async () => {
		const started = Promise.withResolvers<void>();
		const h = await acpFixture({
			responses: [
				async (_context, options) => {
					started.resolve();
					if (!options?.signal?.aborted) {
						const cancelled = Promise.withResolvers<void>();
						options?.signal?.addEventListener("abort", () => cancelled.resolve(), { once: true });
						await cancelled.promise;
					}
					return { content: ["Cancelled child."] };
				},
			],
		});
		h.source.agent.state.isStreaming = true;
		h.source.agent.followUp(user("Cancelable queued request."));
		const claim = await h.call("take", { text: "Cancelable queued request." });
		const pending = h.call("dispatch", { token: claim.token, childSessionId: h.fork.sessionId });
		await started.promise;
		expect(await h.call("restore", { token: claim.token })).toMatchObject({ restored: false });
		await h.acp.cancel({ sessionId: h.fork.sessionId });
		expect(await pending).toMatchObject({ accepted: true });
		expect(await h.completed.promise).toMatchObject({ stopReason: "cancelled", sessionId: h.fork.sessionId });
		expect(h.source.abort).not.toHaveBeenCalled();
		expect(h.source.agent.state.isStreaming).toBe(true);
		expect(h.source.agent.peekFollowUpQueue()).toEqual([]);
	});

	it("permission requests belong to the child and rejection never executes its tool", async () => {
		let executed = false;
		const tool: AgentTool = {
			name: "delete",
			label: "delete",
			description: "Permission probe; never deletes files.",
			parameters: type({ path: "string" }),
			async execute() {
				executed = true;
				return { content: [{ type: "text", text: "unexpected execution" }] };
			},
		};
		const h = await acpFixture({
			tools: [tool],
			responses: [
				{
					content: [
						{ type: "toolCall", id: "permission-probe", name: "delete", arguments: { path: "/not-a-real-file" } },
					],
				},
				{ content: ["Permission was rejected."] },
			],
		});
		h.source.agent.state.isStreaming = true;
		h.source.agent.followUp(user("Check the child permission gate."));
		const claim = await h.call("take", { text: "Check the child permission gate." });
		const result = await h.call("dispatch", { token: claim.token, childSessionId: h.fork.sessionId });
		expect(result.accepted).toBe(true);
		await h.completed.promise;
		expect(h.permissions).toHaveLength(1);
		expect(h.permissions[0]!.sessionId).toBe(h.fork.sessionId);
		expect(executed).toBe(false);
		expect(h.source.abort).not.toHaveBeenCalled();
	});
});

describe("Active Multitask snapshot forks", () => {
	it("pairs the parent's pending tool result and never executes the parent tool in the child", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let invocations = 0;
		const tool: AgentTool = {
			name: "external_probe",
			label: "external_probe",
			description: "Count an external-like operation without any external effect.",
			parameters: type({}),
			async execute(_id, _params, signal) {
				invocations++;
				entered.resolve();
				const aborted = Promise.withResolvers<void>();
				signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
				await Promise.race([release.promise, aborted.promise]);
				return { content: [{ type: "text", text: "Parent operation completed." }] };
			},
		};
		const h = await acpFixture({
			sourceTools: [tool],
			tools: [tool],
			sourceResponses: [
				{ content: [{ type: "toolCall", id: "parent-operation", name: "external_probe", arguments: {} }] },
				{ content: ["Parent task complete."] },
			],
		});
		const parentTurn = h.acp.prompt({
			sessionId: h.parent.sessionId,
			prompt: [{ type: "text", text: "Start parent operation." }],
		});
		await entered.promise;
		const goal: Goal = {
			id: "parent-goal",
			objective: "Parent-owned goal.",
			status: "active",
			tokensUsed: 0,
			timeUsedSeconds: 0,
			createdAt: 1,
			updatedAt: 1,
		};
		h.source.session.setGoalModeState({ enabled: true, mode: "active", goal });
		h.source.manager.appendModeSetPatch({ overlays: { goal: { paused: false, goal } } });
		try {
			const fork = await h.acp.unstable_forkSession({
				sessionId: h.parent.sessionId,
				cwd: h.source.dir.path(),
				mcpServers: [],
			});
			const child = h.created.at(-1)!;
			try {
				const result = child.messages.find(
					message => message.role === "toolResult" && message.toolCallId === "parent-operation",
				);
				expect(result).toBeDefined();
				expect(JSON.stringify(result)).toContain("outcome is unknown");
				expect(child.getGoalModeState()).toBeUndefined();
				expect(child.sessionManager.getModeSetAtLeaf().overlays.goal).toBeUndefined();
				const response = await h.acp.prompt({
					sessionId: fork.sessionId,
					prompt: [{ type: "text", text: "Execute only this independent request." }],
				});
				expect(response.stopReason).toBe("end_turn");
				expect(invocations).toBe(1);
				expect(h.source.abort).not.toHaveBeenCalled();
				expect(h.source.session.isStreaming).toBe(true);
				expect(
					h.source.session.messages.some(
						message => message.role === "toolResult" && message.toolCallId === "parent-operation",
					),
				).toBe(false);
			} finally {
				await h.acp.closeSession({ sessionId: fork.sessionId });
			}
		} finally {
			h.source.session.setGoalModeState(undefined);
			release.resolve();
			await parentTurn;
		}
		expect(invocations).toBe(1);
	});

	for (const base of [{ id: "plan", paused: false }, { id: "plan", paused: true }, { id: "vibe" }] as const) {
		it(`refuses a running ${base.id}${"paused" in base && base.paused ? " paused" : ""} snapshot without source cancellation`, async () => {
			const h = await acpFixture();
			h.source.agent.state.isStreaming = true;
			h.source.manager.appendModeSetPatch({ base });
			await expect(
				h.acp.unstable_forkSession({ sessionId: h.parent.sessionId, cwd: h.source.dir.path(), mcpServers: [] }),
			).rejects.toThrow("outside Plan or Vibe");
			expect(h.source.abort).not.toHaveBeenCalled();
			expect(h.source.agent.state.isStreaming).toBe(true);
		});
	}
});

describe("Queue transfer ownership regressions", () => {
	it("recovers a lost take acknowledgement using the caller identity without taking the next duplicate", async () => {
		const h = await queueFixture();
		const first = user("duplicate text");
		const second = user("duplicate text");
		h.source.agent.replaceQueue("followUp", [first, second]);
		const transferId = "lost-take-ack";
		// The first response is deliberately discarded, as after a client timeout.
		await h.call("take", { text: "duplicate text", transferId });
		const recovered = await h.call("take", { text: "duplicate text", transferId });
		expect(recovered).toMatchObject({ taken: true, token: transferId });
		expect(h.source.agent.peekFollowUpQueue()).toEqual([second]);
		await expect(h.call("take", { text: "different text", transferId })).rejects.toThrow("different queued text");
		expect(await h.call("restore", { transferId })).toMatchObject({ restored: true });
		expect(h.source.agent.peekFollowUpQueue()).toEqual([first, second]);
		expect(await h.call("take", { text: "duplicate text", transferId })).toMatchObject({
			taken: false,
			restored: true,
		});
		expect(h.source.agent.peekFollowUpQueue()[0]).toBe(first);
	});

	it("fences a delayed take when restore arrives first", async () => {
		const h = await queueFixture();
		const queued = user("not yet taken");
		h.source.agent.followUp(queued);
		const transferId = "restore-before-take";
		expect(await h.call("restore", { transferId })).toMatchObject({ restored: true });
		expect(await h.call("take", { text: "not yet taken", transferId })).toMatchObject({
			taken: false,
			restored: true,
		});
		expect(h.source.agent.peekFollowUpQueue()).toEqual([queued]);
		await expect(h.call("dispatch", { transferId, childSessionId: "child" })).resolves.toMatchObject({
			accepted: false,
		});
	});

	it("refuses transfer after the parent claimed a request and entered its preparation hook", async () => {
		const providerEntered = Promise.withResolvers<void>();
		const finishInitial = Promise.withResolvers<void>();
		const hookEntered = Promise.withResolvers<void>();
		const finishHook = Promise.withResolvers<void>();
		let hookEffects = 0;
		const h = await queueFixture(undefined, {
			source: {
				responses: [
					async () => {
						providerEntered.resolve();
						await finishInitial.promise;
						return { content: ["initial done"] };
					},
					{ content: ["claimed request done"] },
				],
				beforeStart: async event => {
					if (event.prompt !== "claimed request") return;
					hookEffects++;
					hookEntered.resolve();
					await finishHook.promise;
				},
			},
		});
		const running = h.source.session.prompt("initial request");
		try {
			await providerEntered.promise;
			await h.source.session.followUp("claimed request");
			finishInitial.resolve();
			await hookEntered.promise;
			expect(h.source.agent.hasClaimedQueuedMessages("followUp")).toBe(true);
			expect(await h.call("take", { text: "claimed request", transferId: "claimed-transfer" })).toMatchObject({
				taken: false,
				busy: true,
			});
			expect(hookEffects).toBe(1);
			expect(h.child.session.messages).toEqual([]);
		} finally {
			finishInitial.resolve();
			finishHook.resolve();
			await running;
		}
		expect(hookEffects).toBe(1);
		expect(
			h.source.session.messages.filter(
				message => message.role === "user" && JSON.stringify(message.content).includes("claimed request"),
			),
		).toHaveLength(1);
	});

	it("restores a failed transfer without cancelling an unrelated claimed preparation", async () => {
		const providerEntered = Promise.withResolvers<void>();
		const finishInitial = Promise.withResolvers<void>();
		const hookEntered = Promise.withResolvers<void>();
		const finishHook = Promise.withResolvers<void>();
		let unrelatedEffects = 0;
		let restoredEffects = 0;
		const h = await queueFixture(undefined, {
			source: {
				responses: [
					async () => {
						providerEntered.resolve();
						await finishInitial.promise;
						return { content: ["initial done"] };
					},
					{ content: ["unrelated done"] },
					{ content: ["restored done"] },
				],
				beforeStart: async event => {
					if (event.prompt === "restore original") restoredEffects++;
					if (event.prompt !== "unrelated request") return;
					unrelatedEffects++;
					hookEntered.resolve();
					await finishHook.promise;
				},
			},
		});
		const original = user("restore original");
		h.source.agent.followUp(original);
		const claim = await h.call("take", { text: "restore original", transferId: "restore-with-other-claim" });
		const running = h.source.session.prompt("initial request");
		try {
			await providerEntered.promise;
			await h.source.session.followUp("unrelated request");
			finishInitial.resolve();
			await hookEntered.promise;
			expect(await h.call("restore", { token: claim.token })).toMatchObject({ restored: true });
			expect(h.source.agent.hasClaimedQueuedMessages("followUp")).toBe(true);
			expect(h.source.agent.peekFollowUpQueue().at(-1)).toBe(original);
			expect(unrelatedEffects).toBe(1);
		} finally {
			finishInitial.resolve();
			finishHook.resolve();
			await running;
		}
		expect(unrelatedEffects).toBe(1);
		expect(restoredEffects).toBe(1);
	});

	it("passes preserved normalized images to the child hook with normal-prompt argument parity", async () => {
		let normalImages: ImageContent[] | undefined;
		let transferredImages: ImageContent[] | undefined;
		const normal = await fixture({
			beforeStart: event => {
				normalImages = event.images;
			},
		});
		await normal.session.prompt("image request", { images: [image] });
		const h = await queueFixture(undefined, {
			child: {
				beforeStart: event => {
					transferredImages = event.images;
				},
			},
		});
		h.source.agent.state.isStreaming = true;
		await h.source.session.followUp("image request", [image]);
		const queued = h.source.agent.peekFollowUpQueue().find(message => message.role === "user");
		if (queued?.role !== "user" || !Array.isArray(queued.content))
			throw new Error("Expected a normalized queued image.");
		const preserved = queued.content.find(part => part.type === "image");
		const claim = await h.call("take", { text: "image request", transferId: "image-hook-parity" });
		expect(await h.call("dispatch", { token: claim.token, childSessionId: "child" })).toMatchObject({
			accepted: true,
		});
		await h.completed.promise;
		expect(transferredImages).toEqual(normalImages);
		expect(transferredImages?.[0]).toBe(preserved);
	});
});

describe("ACP fatal outcome and idle independent forks", () => {
	it("preserves fatal provider failure metadata on ordinary child prompts", async () => {
		const h = await acpFixture({
			responses: [{ stopReason: "error", errorMessage: "fatal provider failure", content: [] }],
		});
		const result = await h.acp.prompt({
			sessionId: h.fork.sessionId,
			prompt: [{ type: "text", text: "independent request" }],
		});
		expect(result._meta).toMatchObject({ ompError: "fatal provider failure", ompStopReason: "error" });
		expect(h.source.abort).not.toHaveBeenCalled();
	});

	it("reports fatal provider failure through the admitted queue child's completion notification", async () => {
		const h = await acpFixture({
			responses: [{ stopReason: "error", errorMessage: "queued provider failure", content: [] }],
		});
		h.source.agent.state.isStreaming = true;
		h.source.agent.followUp(user("failing transferred request"));
		const claim = await h.call("take", { text: "failing transferred request", transferId: "fatal-transfer" });
		expect(await h.call("dispatch", { token: claim.token, childSessionId: h.fork.sessionId })).toMatchObject({
			accepted: true,
		});
		expect(await h.completed.promise).toMatchObject({
			error: "queued provider failure",
			fatal: true,
			sessionId: h.fork.sessionId,
		});
		expect(await h.call("restore", { token: claim.token })).toMatchObject({ restored: false });
		expect(h.source.agent.peekFollowUpQueue()).toEqual([]);
	});

	it("removes idle independent fork Goal ownership durably, including reopened snapshots", async () => {
		const h = await acpFixture();
		const goal: Goal = {
			id: "idle-parent-goal",
			objective: "Only the parent owns this.",
			status: "active",
			tokensUsed: 0,
			timeUsedSeconds: 0,
			createdAt: 1,
			updatedAt: 1,
		};
		h.source.session.setGoalModeState({ enabled: true, mode: "active", goal });
		h.source.manager.appendModeSetPatch({ overlays: { goal: { paused: false, goal } } });
		const fork = await h.acp.unstable_forkSession({
			sessionId: h.parent.sessionId,
			cwd: h.source.dir.path(),
			mcpServers: [],
			_meta: { ompIndependent: true },
		});
		const child = h.created.at(-1)!;
		const file = child.sessionFile!;
		expect(child.getGoalModeState()).toBeUndefined();
		expect(child.sessionManager.getModeSetAtLeaf().overlays.goal).toBeUndefined();
		expect(child.isStreaming).toBe(false);
		await h.acp.closeSession({ sessionId: fork.sessionId });
		const reopened = await SessionManager.open(file, undefined, undefined, {
			initialCwd: h.source.dir.path(),
			suppressBreadcrumb: true,
		});
		cleanups.push(() => reopened.close());
		expect(reopened.getModeSetAtLeaf().overlays.goal).toBeUndefined();
		expect(h.source.session.getGoalModeState()?.goal.id).toBe(goal.id);
		expect(h.source.abort).not.toHaveBeenCalled();
		h.source.session.setGoalModeState(undefined);
	});
});
