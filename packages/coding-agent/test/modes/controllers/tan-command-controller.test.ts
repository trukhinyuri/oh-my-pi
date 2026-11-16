import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ImageContent, Model } from "@oh-my-pi/pi-ai";
import type { AsyncJob, AsyncJobRegisterOptions } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import type { EffectiveExtensionRoots } from "@oh-my-pi/pi-coding-agent/capability/types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { PreparedExtension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { resolveLocalRoot } from "@oh-my-pi/pi-coding-agent/internal-urls/local-protocol";
import { TanCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/tan-command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { CreateAgentSessionOptions, CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { TranscriptContainer } from "@oh-my-pi/pi-tui/chrome/transcript-container";

interface CapturedJobRunContext {
	jobId: string;
	signal: AbortSignal;
	reportProgress: (text: string, details?: Record<string, unknown>) => Promise<void>;
}

type CapturedJobRun = (ctx: CapturedJobRunContext) => Promise<string>;

interface SentCustomMessage {
	customType: string;
	content?: unknown;
	details?: unknown;
}

const model = { provider: "anthropic", id: "claude-sonnet-4-5" } as Model;

function assistantText(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 0,
	};
}

interface TanSessionEvent {
	type: string;
	result?: unknown;
	aborted?: boolean;
	message?: AgentMessage;
}

/** Minimal tan clone session stub covering the surface `TanCommandController` drives. */
function createCloneStub(overrides?: {
	prompt?: () => Promise<void>;
	abort?: () => void;
	sessionManager?: { appendSessionInit: (init: unknown) => void };
	lastAssistantText?: string;
	activeToolNames?: string[];
	enabledToolNames?: string[];
	mountedToolNames?: string[];
}) {
	const messages: AgentMessage[] = [];
	const appendMessage = vi.fn((message: AgentMessage) => {
		messages.push(message);
	});
	let listener: ((event: TanSessionEvent) => void) | undefined;
	const clone = {
		agent: { appendMessage, state: { messages } },
		sessionManager: overrides?.sessionManager,
		setTodoPhases: vi.fn(),
		getActiveToolNames: vi.fn(() => overrides?.activeToolNames ?? ["read", "bash"]),
		getEnabledToolNames: vi.fn(() => overrides?.enabledToolNames ?? overrides?.activeToolNames ?? ["read", "bash"]),
		getMountedXdevToolNames: vi.fn(() => overrides?.mountedToolNames ?? []),
		setActiveToolPresentation: vi.fn(async () => {}),
		subscribe: vi.fn((l: (event: TanSessionEvent) => void) => {
			listener = l;
			return () => {
				listener = undefined;
			};
		}),
		prompt: vi.fn(overrides?.prompt ?? (async () => {})),
		waitForIdle: vi.fn(async () => {}),
		hasPendingAsyncWork: vi.fn(() => false),
		settleAsyncWork: vi.fn(async () => {}),
		getLastAssistantMessage: vi.fn(() => assistantText(overrides?.lastAssistantText ?? "done")),
		abort: vi.fn(overrides?.abort ?? (() => {})),
		dispose: vi.fn(async () => {}),
	};
	return {
		clone,
		appendMessage,
		messages,
		get compactionListener() {
			return listener;
		},
	};
}

// The dispatch card is a themed transcript block.
beforeAll(async () => {
	await initTheme(false);
});

/** Harness directories outlive `createContext`, so the `afterEach` below removes them. */
const harnessTempDirs: TempDir[] = [];

function createContext(overrides?: {
	isStreaming?: boolean;
	model?: Model;
	agentId?: string;
	parentPromptCacheKey?: string;
	register?: (run: CapturedJobRun, options?: AsyncJobRegisterOptions) => string;
	/** What the job manager reports for the dispatched job once its run has started. */
	job?: () => Partial<AsyncJob> | undefined;
	activeToolNames?: string[];
	enabledToolNames?: string[];
	preparedExtensions?: unknown;
	effectiveExtensionRoots?: unknown;
	extensionPaths?: unknown;
}) {
	const tempDir = TempDir.createSync("@omp-tan-controller-");
	harnessTempDirs.push(tempDir);
	const parentFile = path.join(tempDir.path(), "parent.jsonl");
	// The clone nests inside the parent's artifact directory, like a subagent.
	const cloneFile = path.join(parentFile.slice(0, -6), "clone.jsonl");
	let capturedRun: CapturedJobRun | undefined;
	let capturedOptions: AsyncJobRegisterOptions | undefined;
	const sequence: string[] = [];
	const register = vi.fn(
		(_type: "bash" | "task", _label: string, run: CapturedJobRun, options?: AsyncJobRegisterOptions): string => {
			sequence.push("register");
			capturedRun = run;
			capturedOptions = options;
			return overrides?.register ? overrides.register(run, options) : "job-123";
		},
	);
	const cancel = vi.fn(() => true);
	const sent: SentCustomMessage[] = [];
	const session = {
		isStreaming: overrides?.isStreaming ?? false,
		isSessionTransitioning: false,
		agent: { promptCacheKey: overrides?.parentPromptCacheKey },
		model: overrides?.model ?? model,
		asyncJobManager: {
			register,
			getRunningJobs: vi.fn(() => []),
			getJob: vi.fn(() => overrides?.job?.()),
			cancel,
		},
		sessionId: "parent-session",
		configuredThinkingLevel: vi.fn(() => undefined),
		systemPrompt: ["system prompt"],
		getActiveToolNames: vi.fn(() => overrides?.activeToolNames ?? ["read", "bash"]),
		getEnabledToolNames: vi.fn(() => overrides?.enabledToolNames ?? overrides?.activeToolNames ?? ["read", "bash"]),
		getMountedXdevToolNames: vi.fn(() => []),
		modelRegistry: { authStorage: { marker: "auth" } },
		preparedExtensions: overrides?.preparedExtensions,
		effectiveExtensionRoots: overrides?.effectiveExtensionRoots,
		extensionPaths: overrides?.extensionPaths,
		getAgentId: vi.fn(() => overrides?.agentId),
		subscribe: vi.fn(() => () => {}),
		sendCustomMessage: vi.fn(async (message: SentCustomMessage) => {
			sequence.push("sendCustomMessage");
			sent.push(message);
		}),
	} as unknown as InteractiveModeContext["session"];
	const parentArtifactsDir = parentFile.slice(0, -6);
	const getArtifactsDir = vi.fn(() => parentArtifactsDir);
	const getSessionId = vi.fn(() => "parent-local-session");
	const sessionManager = {
		getHeader: vi.fn(() => undefined),
		getSessionFile: vi.fn(() => parentFile),
		getCwd: vi.fn(() => tempDir.path()),
		getSessionDir: vi.fn(() => tempDir.path()),
		getArtifactsDir,
		getSessionId,
		getLeafId: vi.fn(() => null),
		getBranch: vi.fn(() => []),
		ensureOnDisk: vi.fn(async () => {}),
		flush: vi.fn(async () => {}),
	} as unknown as InteractiveModeContext["sessionManager"];
	const cloneManager = {
		getSessionFile: vi.fn(() => cloneFile),
		appendCustomEntry: vi.fn(),
	} as unknown as SessionManager;
	const ctx = {
		session,
		sessionManager,
		settings: Settings.isolated({ "task.enableLsp": true }),
		showStatus: vi.fn(),
		showWarning: vi.fn(),
		showError: vi.fn(),
		rebuildChatFromMessages: vi.fn(),
		chatContainer: new TranscriptContainer(),
		ui: { requestRender: vi.fn() },
	} as unknown as InteractiveModeContext;
	return {
		tempDir,
		parentFile,
		parentArtifactsDir,
		cloneFile,
		cloneManager,
		ctx,
		getArtifactsDir,
		getSessionId,
		register,
		cancel,
		sent,
		sequence,
		get capturedRun() {
			return capturedRun;
		},
		get capturedOptions() {
			return capturedOptions;
		},
	};
}

afterEach(() => {
	vi.restoreAllMocks();
	for (const dir of harnessTempDirs.splice(0)) dir[Symbol.dispose]();
});

describe("TanCommandController", () => {
	it("rejects empty work before forking", async () => {
		const harness = createContext();
		const forkSpy = vi.spyOn(SessionManager, "forkFrom").mockResolvedValue(harness.cloneManager);
		const controller = new TanCommandController(harness.ctx);

		expect(await controller.start("   ")).toBe(false);

		expect(forkSpy).not.toHaveBeenCalled();
		expect(harness.ctx.showStatus).toHaveBeenCalledWith(expect.stringContaining("/bg <work>"));
	});

	it("dispatches without disturbing an in-flight turn while streaming", async () => {
		const harness = createContext({ isStreaming: true });
		const forkSpy = vi.spyOn(SessionManager, "forkFrom").mockResolvedValue(harness.cloneManager);
		const controller = new TanCommandController(harness.ctx);

		await controller.start("check something");

		expect(forkSpy).toHaveBeenCalled();
		expect(harness.ctx.showWarning).not.toHaveBeenCalled();
		// T7: the card is painted for the user at dispatch and the note for the model is held
		// (nothing is sent into the live turn); the live chat is left to the streaming renderer.
		expect(harness.ctx.session.sendCustomMessage).not.toHaveBeenCalled();
		expect(harness.ctx.chatContainer.children).toHaveLength(1);
		expect(harness.ctx.rebuildChatFromMessages).not.toHaveBeenCalled();
		expect(harness.ctx.showStatus).toHaveBeenCalledWith("Background request started: check something (job-123)");
	});

	it("forks with breadcrumb suppression, registers under Main, and dispatches after receiving the job id", async () => {
		const harness = createContext();
		const forkSpy = vi.spyOn(SessionManager, "forkFrom").mockResolvedValue(harness.cloneManager);
		const controller = new TanCommandController(harness.ctx);

		expect(await controller.start("write the release note")).toBe(true);

		expect(forkSpy).toHaveBeenCalledWith(
			harness.parentFile,
			harness.tempDir.path(),
			harness.parentFile.slice(0, -6),
			undefined,
			{
				copyArtifacts: false,
				suppressBreadcrumb: true,
				sessionFile: expect.stringMatching(/Tan-.+\.jsonl$/),
				resetInheritedCost: true,
				repairInterruptedTail: true,
			},
		);
		// T7: the job label is the request's short title, the same name every other surface uses.
		expect(harness.register).toHaveBeenCalledWith("task", "write the release note", expect.any(Function), {
			ownerId: MAIN_AGENT_ID,
			agentId: expect.stringMatching(/^Tan-/) as unknown as string,
			request: "write the release note",
		});
		expect(harness.capturedOptions?.ownerId).toBe(MAIN_AGENT_ID);
		expect(harness.sequence).toEqual(["register", "sendCustomMessage"]);
		expect(harness.ctx.session.sendCustomMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				customType: "background-tan-dispatch",
				details: {
					jobId: "job-123",
					title: "write the release note",
					status: "running",
					work: "write the release note",
					sessionFile: expect.stringMatching(/Tan-.+\.jsonl$/),
					agentId: expect.stringMatching(/^Tan-/),
				},
			}),
			{ triggerTurn: false, deliverAs: "nextTurn" },
		);
		expect(harness.ctx.rebuildChatFromMessages).toHaveBeenCalled();
		expect(harness.ctx.showStatus).toHaveBeenCalledWith(
			"Background request started: write the release note (job-123)",
		);
	});

	it("keeps the dispatching session's local:// root after the interactive session switches", async () => {
		const harness = createContext();
		vi.spyOn(SessionManager, "forkFrom").mockResolvedValue(harness.cloneManager);
		const { clone } = createCloneStub({ lastAssistantText: "done" });
		let capturedOptions: CreateAgentSessionOptions | undefined;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			capturedOptions = options;
			return { session: clone } as unknown as CreateAgentSessionResult;
		});
		const controller = new TanCommandController(harness.ctx);

		await controller.start("read local://paste-1.md");
		harness.getArtifactsDir.mockReturnValue(path.join(harness.tempDir.path(), "other-session"));
		harness.getSessionId.mockReturnValue("other-session");
		const capturedRun = harness.capturedRun;
		if (!capturedRun) throw new Error("run function was not captured");
		await capturedRun({ jobId: "job-123", signal: new AbortController().signal, reportProgress: async () => {} });

		const opts = capturedOptions?.localProtocolOptions;
		if (!opts) throw new Error("localProtocolOptions was not passed");
		expect(resolveLocalRoot(opts)).toBe(path.join(harness.parentArtifactsDir, "local"));
		// The local mapping keys off the session-manager id (not `session.sessionId`,
		// still "parent-session"), matching the parent's large-paste / local:// writes.
		expect(opts.getSessionId?.()).toBe("parent-local-session");
	});

	it("keeps the tangent alive until successive descendant results produce the final answer", async () => {
		const harness = createContext();
		vi.spyOn(SessionManager, "forkFrom").mockResolvedValue(harness.cloneManager);
		const { clone } = createCloneStub();
		const firstEntered = Promise.withResolvers<void>();
		const secondEntered = Promise.withResolvers<void>();
		const firstResult = Promise.withResolvers<void>();
		const secondResult = Promise.withResolvers<void>();
		let generation = 0;
		let answer = "preliminary answer";
		clone.hasPendingAsyncWork.mockImplementation(() => generation < 2);
		clone.settleAsyncWork.mockImplementation(async () => {
			if (generation === 0) {
				firstEntered.resolve();
				await firstResult.promise;
				answer = "first descendant result; another descendant is pending";
			} else {
				secondEntered.resolve();
				await secondResult.promise;
				answer = "final answer incorporating both descendant results";
			}
			generation++;
		});
		clone.getLastAssistantMessage.mockImplementation(() => assistantText(answer));
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue({
			session: clone,
		} as unknown as CreateAgentSessionResult);
		await new TanCommandController(harness.ctx).start("integrate descendant results");
		const run = harness.capturedRun;
		if (!run) throw new Error("run function was not captured");
		let returned = false;
		const result = run({
			jobId: "job-123",
			signal: new AbortController().signal,
			reportProgress: async () => {},
		}).then(value => {
			returned = true;
			return value;
		});
		try {
			// Racing the first wait against completion makes the old premature return
			// fail immediately rather than waiting for a test timeout.
			expect(await Promise.race([firstEntered.promise.then(() => "waiting"), result.then(() => "returned")])).toBe(
				"waiting",
			);
			expect(clone.dispose).not.toHaveBeenCalled();
			firstResult.resolve();
			await secondEntered.promise;
			expect(returned).toBe(false);
			expect(clone.dispose).not.toHaveBeenCalled();
			secondResult.resolve();
			expect(await result).toBe("final answer incorporating both descendant results");
			expect(clone.dispose).toHaveBeenCalledTimes(1);
		} finally {
			firstResult.resolve();
			secondResult.resolve();
			await result;
		}
	});

	it("cancels a tangent while descendant settlement is pending and disposes its clone", async () => {
		const harness = createContext();
		vi.spyOn(SessionManager, "forkFrom").mockResolvedValue(harness.cloneManager);
		const { clone } = createCloneStub();
		const settling = Promise.withResolvers<void>();
		const settled = Promise.withResolvers<void>();
		clone.hasPendingAsyncWork.mockReturnValue(true);
		clone.settleAsyncWork.mockImplementation(async () => {
			settling.resolve();
			await settled.promise;
		});
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue({
			session: clone,
		} as unknown as CreateAgentSessionResult);
		await new TanCommandController(harness.ctx).start("wait for a descendant");
		const run = harness.capturedRun;
		if (!run) throw new Error("run function was not captured");
		const abort = new AbortController();
		const result = run({ jobId: "job-123", signal: abort.signal, reportProgress: async () => {} });
		try {
			await settling.promise;
			abort.abort();
			await expect(result).rejects.toThrow();
			expect(clone.abort).toHaveBeenCalledTimes(1);
			expect(clone.dispose).toHaveBeenCalledTimes(1);
			expect(clone.getLastAssistantMessage).not.toHaveBeenCalled();
		} finally {
			clone.hasPendingAsyncWork.mockReturnValue(false);
			settled.resolve();
			await result.catch(() => {});
		}
	});

	it("forwards the parent's prepared extensions and root policy so the tan child rebinds runtime providers", async () => {
		// Regression: the tan clone reuses the parent's shared ModelRegistry. If it
		// is built without the parent's extensions, the SDK's syncExtensionSources
		// prune unregisters extension-provided providers from that shared registry,
		// so the child fails its API-key check ("No API key found for <provider>")
		// and the parent loses the registration too. The child MUST rebind the
		// parent's prepared extensions before that prune runs.
		const preparedExtensions: PreparedExtension[] = [
			{ path: "/ext/provider.ts", resolvedPath: "/ext/provider.ts", factory: null, error: null },
		];
		const effectiveExtensionRoots: EffectiveExtensionRoots = {
			explicit: ["/ext/provider.ts"],
			mode: "explicit-only",
			configured: [],
			configuredLevel: "user",
		};
		const extensionPaths = ["/ext/provider.ts"];
		const harness = createContext({ preparedExtensions, effectiveExtensionRoots, extensionPaths });
		vi.spyOn(SessionManager, "forkFrom").mockResolvedValue(harness.cloneManager);
		const { clone } = createCloneStub({ lastAssistantText: "done" });
		let capturedOptions: CreateAgentSessionOptions | undefined;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			capturedOptions = options;
			return { session: clone } as unknown as CreateAgentSessionResult;
		});
		const controller = new TanCommandController(harness.ctx);

		await controller.start("chase the tangent");
		const capturedRun = harness.capturedRun;
		if (!capturedRun) throw new Error("run function was not captured");
		await capturedRun({ jobId: "job-123", signal: new AbortController().signal, reportProgress: async () => {} });

		expect(capturedOptions?.preloadedPreparedExtensions).toBe(preparedExtensions);
		// Path-list fallback is forwarded (fresh copy) for parent builds without prepared factories.
		expect(capturedOptions?.preloadedExtensionPaths).toEqual(extensionPaths);
		expect(capturedOptions?.extensionRoots?.()).toBe(effectiveExtensionRoots);
		expect(capturedOptions?.disableExtensionDiscovery).toBe(true);
	});

	it("collapses an empty prepared-extensions list to undefined so the child selects the path fallback", async () => {
		// `[]` is truthy: if forwarded verbatim the child would bind an empty
		// factory list and skip the populated path fallback, then prune the shared
		// registry from an empty source set — the exact failure the fix prevents.
		const effectiveExtensionRoots: EffectiveExtensionRoots = {
			explicit: ["/ext/provider.ts"],
			mode: "explicit-only",
			configured: [],
			configuredLevel: "user",
		};
		const extensionPaths = ["/ext/provider.ts"];
		const harness = createContext({ preparedExtensions: [], effectiveExtensionRoots, extensionPaths });
		vi.spyOn(SessionManager, "forkFrom").mockResolvedValue(harness.cloneManager);
		const { clone } = createCloneStub({ lastAssistantText: "done" });
		let capturedOptions: CreateAgentSessionOptions | undefined;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			capturedOptions = options;
			return { session: clone } as unknown as CreateAgentSessionResult;
		});
		const controller = new TanCommandController(harness.ctx);

		await controller.start("chase the tangent");
		const capturedRun = harness.capturedRun;
		if (!capturedRun) throw new Error("run function was not captured");
		await capturedRun({ jobId: "job-123", signal: new AbortController().signal, reportProgress: async () => {} });

		expect(capturedOptions?.preloadedPreparedExtensions).toBeUndefined();
		expect(capturedOptions?.preloadedExtensionPaths).toEqual(extensionPaths);
	});

	it("aborts the cloned agent when the background job signal aborts", async () => {
		const harness = createContext({ agentId: MAIN_AGENT_ID });
		vi.spyOn(SessionManager, "forkFrom").mockResolvedValue(harness.cloneManager);
		const promptStarted = Promise.withResolvers<void>();
		const abortObserved = Promise.withResolvers<void>();
		const { clone } = createCloneStub({
			prompt: async () => {
				promptStarted.resolve();
				await abortObserved.promise;
			},
			abort: () => {
				abortObserved.resolve();
			},
			lastAssistantText: "finished",
		});
		const createAgentSessionSpy = vi
			.spyOn(sdkModule, "createAgentSession")
			.mockResolvedValue({ session: clone } as unknown as CreateAgentSessionResult);
		const controller = new TanCommandController(harness.ctx);
		await controller.start("follow the tangent");
		const capturedRun = harness.capturedRun;
		expect(capturedRun).toBeDefined();
		if (!capturedRun) throw new Error("run function was not captured");
		const abortController = new AbortController();

		const resultPromise = capturedRun({
			jobId: "job-123",
			signal: abortController.signal,
			reportProgress: async () => {},
		});
		await promptStarted.promise;
		abortController.abort();
		const result = await resultPromise;

		expect(result).toBe("finished");
		expect(clone.abort).toHaveBeenCalled();
		expect(clone.dispose).toHaveBeenCalled();
		expect(createAgentSessionSpy.mock.calls[0]?.[0]).toEqual(
			expect.objectContaining({
				providerPromptCacheKey: "parent-session",
				parentTaskPrefix: expect.stringMatching(/^Tan-/) as unknown as string,
				// T7: the registry entry (Agent Hub name) is the request's title.
				agentDisplayName: "follow the tangent",
			}),
		);
	});

	it("publishes the request's title and state on its registry entry, with the error when it fails", async () => {
		const harness = createContext();
		vi.spyOn(SessionManager, "forkFrom").mockResolvedValue(harness.cloneManager);
		const registry = AgentRegistry.global();
		const published: Array<{ id: string; request: unknown }> = [];
		vi.spyOn(registry, "setBackgroundRequest").mockImplementation((id, request) => {
			published.push({ id, request: { ...request } });
			return true;
		});
		const { clone } = createCloneStub();
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue({
			session: clone,
		} as unknown as CreateAgentSessionResult);
		const controller = new TanCommandController(harness.ctx);

		await controller.start("Audit the uploader\nand list every unbounded loop.");
		const run = harness.capturedRun;
		if (!run) throw new Error("run function was not captured");
		await run({ jobId: "job-123", signal: new AbortController().signal, reportProgress: async () => {} });
		clone.prompt.mockRejectedValueOnce(new Error("model quota exhausted"));
		await run({ jobId: "job-124", signal: new AbortController().signal, reportProgress: async () => {} }).catch(
			() => {},
		);

		expect(published.map(entry => entry.request)).toEqual([
			{ jobId: "job-123", title: "Audit the uploader", status: "running" },
			{ jobId: "job-123", title: "Audit the uploader", status: "completed" },
			{ jobId: "job-124", title: "Audit the uploader", status: "running" },
			{ jobId: "job-124", title: "Audit the uploader", status: "failed", error: "model quota exhausted" },
		]);
		expect(new Set(published.map(entry => entry.id)).size).toBe(1);
		expect([...new Set(published.map(entry => entry.id))][0]).toMatch(/^Tan-/);
	});

	it("ends a request whose model call failed as failed, with the provider's error, not as completed", async () => {
		const harness = createContext();
		vi.spyOn(SessionManager, "forkFrom").mockResolvedValue(harness.cloneManager);
		const registry = AgentRegistry.global();
		const published: unknown[] = [];
		vi.spyOn(registry, "setBackgroundRequest").mockImplementation((_id, request) => {
			published.push({ ...request });
			return true;
		});
		const { clone } = createCloneStub();
		// A provider failure does not reject prompt(): the turn ends on an error message without text.
		clone.getLastAssistantMessage.mockImplementation(() => ({
			...assistantText(""),
			content: [],
			stopReason: "error",
			errorMessage: "529 overloaded_error: Overloaded",
		}));
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue({
			session: clone,
		} as unknown as CreateAgentSessionResult);
		await new TanCommandController(harness.ctx).start("follow the tangent");
		const run = harness.capturedRun;
		if (!run) throw new Error("run function was not captured");

		// The job manager records a rejected run as failed, with the rejection's message.
		await expect(
			run({ jobId: "job-123", signal: new AbortController().signal, reportProgress: async () => {} }),
		).rejects.toThrow("529 overloaded_error: Overloaded");

		expect(published).toEqual([
			{ jobId: "job-123", title: "follow the tangent", status: "running" },
			{ jobId: "job-123", title: "follow the tangent", status: "failed", error: "529 overloaded_error: Overloaded" },
		]);
		expect(harness.cancel).not.toHaveBeenCalled();
	});

	it("ends a request stopped by the user as cancelled and reports that outcome to the conversation", async () => {
		// The Agent Hub's kill aborts the clone session, not the job signal: its last message stops as aborted.
		const cancelledJob: Partial<AsyncJob> = {
			id: "job-123",
			type: "task",
			status: "running",
			label: "follow the tangent",
			request: "follow the tangent",
			startTime: 1,
			promise: Promise.resolve(),
		};
		const harness = createContext({ job: () => cancelledJob });
		harness.cancel.mockImplementation(() => {
			cancelledJob.status = "cancelled";
			cancelledJob.resultText = "half of the answer";
			return true;
		});
		vi.spyOn(SessionManager, "forkFrom").mockResolvedValue(harness.cloneManager);
		const { clone } = createCloneStub();
		clone.getLastAssistantMessage.mockImplementation(() => ({
			...assistantText("half of the answer"),
			stopReason: "aborted",
		}));
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue({
			session: clone,
		} as unknown as CreateAgentSessionResult);
		await new TanCommandController(harness.ctx).start("follow the tangent");
		const run = harness.capturedRun;
		if (!run) throw new Error("run function was not captured");
		await run({ jobId: "job-123", signal: new AbortController().signal, reportProgress: async () => {} });
		await Bun.sleep(0);

		expect(harness.cancel).toHaveBeenCalledWith("job-123");
		const sent = harness.sent;
		const result = sent.find(message => message.customType === "async-result");
		expect(result?.details).toMatchObject({
			jobs: [{ jobId: "job-123", title: "follow the tangent", status: "cancelled" }],
		});
		expect(String(result?.content)).toContain("was CANCELLED");
		expect(String(result?.content)).toContain("half of the answer");
		expect(String(result?.content)).not.toContain("has completed");
	});

	it("parents the tan clone to the spawning agent, not to the clone itself", async () => {
		const harness = createContext({ agentId: "FocusedParent" });
		vi.spyOn(SessionManager, "forkFrom").mockResolvedValue(harness.cloneManager);
		const { clone } = createCloneStub();
		const createAgentSessionSpy = vi
			.spyOn(sdkModule, "createAgentSession")
			.mockResolvedValue({ session: clone } as unknown as CreateAgentSessionResult);
		const controller = new TanCommandController(harness.ctx);
		await controller.start("follow the tangent");
		const capturedRun = harness.capturedRun;
		if (!capturedRun) throw new Error("run function was not captured");
		await capturedRun({ jobId: "job-1", signal: new AbortController().signal, reportProgress: async () => {} });

		const opts = createAgentSessionSpy.mock.calls[0]?.[0];
		// The clone's registry parent is the spawning (focused) agent. Its own
		// `Tan-<id>` artifact prefix must never double as the parent link, or the
		// hub would render the tan parented to itself.
		expect(opts?.parentAgentId).toBe("FocusedParent");
		expect(opts?.parentTaskPrefix).toMatch(/^Tan-/);
		expect(opts?.parentTaskPrefix).not.toBe("FocusedParent");
	});

	it("pins the parent's effective cache key when the parent itself carries a pinned promptCacheKey", async () => {
		// A parent that is itself a fork/tan caches under `agent.promptCacheKey`,
		// not its own session id — the clone must read that exact shard.
		const harness = createContext({ parentPromptCacheKey: "grandparent-cache-key" });
		vi.spyOn(SessionManager, "forkFrom").mockResolvedValue(harness.cloneManager);
		const { clone } = createCloneStub();
		const createAgentSessionSpy = vi
			.spyOn(sdkModule, "createAgentSession")
			.mockResolvedValue({ session: clone } as unknown as CreateAgentSessionResult);
		const controller = new TanCommandController(harness.ctx);

		await controller.start("follow the tangent");
		const run = harness.capturedRun;
		if (!run) throw new Error("run function was not captured");
		await run({ jobId: "job-1", signal: new AbortController().signal, reportProgress: async () => {} });

		const opts = createAgentSessionSpy.mock.calls[0]?.[0];
		expect(opts?.providerPromptCacheKey).toBe("grandparent-cache-key");
		expect(opts?.providerSessionId).toMatch(/^parent-session:tan:/);
	});

	it("parks the finished tan in the registry so it stays visible in the Agent Hub", async () => {
		const harness = createContext();
		vi.spyOn(SessionManager, "forkFrom").mockResolvedValue(harness.cloneManager);
		const appendSessionInit = vi.fn();
		const { clone } = createCloneStub({ sessionManager: { appendSessionInit } });
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue({
			session: clone,
		} as unknown as CreateAgentSessionResult);
		const registry = AgentRegistry.global();
		const setStatus = vi.spyOn(registry, "setStatus");
		const detachSession = vi.spyOn(registry, "detachSession");
		const unregister = vi.spyOn(registry, "unregister");
		const controller = new TanCommandController(harness.ctx);

		await controller.start("park me");
		const run = harness.capturedRun;
		if (!run) throw new Error("run function was not captured");
		const result = await run({
			jobId: "job-123",
			signal: new AbortController().signal,
			reportProgress: async () => {},
		});

		expect(result).toBe("done");
		expect(appendSessionInit).toHaveBeenCalledWith({
			systemPrompt: ["system prompt"],
			task: "park me",
			tools: ["read", "bash"],
			mountedTools: [],
		});
		// Parked (not unregistered) before dispose, then the disposed session is nulled
		// out — the hub keeps the ref and reads its transcript from the session file.
		expect(setStatus).toHaveBeenCalledWith(expect.stringMatching(/^Tan-/), "parked");
		expect(detachSession).toHaveBeenCalledWith(expect.stringMatching(/^Tan-/));
		expect(clone.dispose).toHaveBeenCalled();
		expect(unregister).not.toHaveBeenCalled();
	});

	it("copies and persists the full enabled tool set and its xd:// devices", async () => {
		const enabledToolNames = ["eval", "read", "bash", "ast_grep"];
		const harness = createContext({ activeToolNames: ["eval"], enabledToolNames });
		vi.spyOn(SessionManager, "forkFrom").mockResolvedValue(harness.cloneManager);
		const appendSessionInit = vi.fn();
		const { clone } = createCloneStub({
			sessionManager: { appendSessionInit },
			activeToolNames: ["eval"],
			enabledToolNames,
			mountedToolNames: ["ast_grep"],
		});
		const createAgentSessionSpy = vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue({
			session: clone,
		} as unknown as CreateAgentSessionResult);
		const controller = new TanCommandController(harness.ctx);

		await controller.start("preserve bridge tools");
		const run = harness.capturedRun;
		if (!run) throw new Error("run function was not captured");
		await run({ jobId: "job-123", signal: new AbortController().signal, reportProgress: async () => {} });

		expect(createAgentSessionSpy.mock.calls[0]?.[0]?.toolNames).toEqual(enabledToolNames);
		expect(appendSessionInit).toHaveBeenCalledWith(
			expect.objectContaining({ tools: enabledToolNames, mountedTools: ["ast_grep"] }),
		);
	});

	it("restores the request when compaction summarizes an already-dispatched turn", async () => {
		const harness = createContext();
		vi.spyOn(SessionManager, "forkFrom").mockResolvedValue(harness.cloneManager);
		const compacted = Promise.withResolvers<void>();
		const stub = createCloneStub({
			prompt: async () => {
				// The request has been dispatched (agent_start), then the summarizer
				// erases both the fork notice and the request from history, so the
				// controller must append both again in order.
				stub.compactionListener?.({ type: "agent_start" });
				stub.compactionListener?.({ type: "auto_compaction_end", result: {}, aborted: false });
				compacted.resolve();
			},
		});
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue({
			session: stub.clone,
		} as unknown as CreateAgentSessionResult);
		const controller = new TanCommandController(harness.ctx);

		await controller.start("follow the tangent");
		const run = harness.capturedRun;
		if (!run) throw new Error("run function was not captured");
		await run({ jobId: "job-123", signal: new AbortController().signal, reportProgress: async () => {} });
		await compacted.promise;

		// Inherited parent todos are wiped both in-memory and in the persisted
		// session so reloads agree; otherwise todo reminders drag the tan back
		// onto the parent's task.
		expect(stub.clone.setTodoPhases).toHaveBeenCalledWith([]);
		expect(harness.cloneManager.appendCustomEntry).toHaveBeenCalledWith("user_todo_edit", { phases: [] });
		// Initial dispatch places the fork notice before prompt(); after a
		// post-dispatch compaction, the listener restores both messages in order
		// so the notice's "request below" contract holds.
		expect(stub.appendMessage.mock.calls.map(([message]) => message.role)).toEqual([
			"developer",
			"developer",
			"user",
		]);
		expect(stub.appendMessage.mock.calls[2]?.[0]).toEqual(
			expect.objectContaining({
				role: "user",
				content: [{ type: "text", text: "follow the tangent" }],
				attribution: "user",
			}),
		);
		// The compaction listener is released once the tan finishes.
		expect(stub.compactionListener).toBeUndefined();
	});

	it("sends /tan images with the request and replays the admitted, template-expanded request after compaction", async () => {
		const harness = createContext();
		vi.spyOn(SessionManager, "forkFrom").mockResolvedValue(harness.cloneManager);
		const screenshot: ImageContent = { type: "image", data: "cmF3", mimeType: "image/png" };
		const sourceNotice = {
			role: "custom",
			customType: "image-attachment",
			content: "Source path: `/tmp/shot.png`",
			display: false,
			attribution: "user",
			timestamp: 1,
		} as AgentMessage;
		const request: AgentMessage = {
			role: "user",
			content: [
				{ type: "text", text: "Review the block in this screenshot for layout bugs." },
				{ type: "image", data: "bm9ybWFsaXplZA==", mimeType: "image/webp" },
			],
			attribution: "user",
			timestamp: 1,
		};
		const stub = createCloneStub({
			prompt: async () => {
				// The session admits the request as its prompt template expanded it, with
				// the normalized image and hidden source notice; compaction then
				// summarizes all of it away.
				stub.compactionListener?.({ type: "agent_start" });
				stub.messages.push(sourceNotice, request);
				stub.compactionListener?.({ type: "message_end", message: sourceNotice });
				stub.compactionListener?.({ type: "message_end", message: request });
				stub.compactionListener?.({ type: "auto_compaction_start" });
				stub.messages.length = 0;
				stub.compactionListener?.({ type: "auto_compaction_end", result: {}, aborted: false });
			},
		});
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue({
			session: stub.clone,
		} as unknown as CreateAgentSessionResult);
		const controller = new TanCommandController(harness.ctx);

		await controller.start("/review-shot", [screenshot]);
		const run = harness.capturedRun;
		if (!run) throw new Error("run function was not captured");
		await run({ jobId: "job-123", signal: new AbortController().signal, reportProgress: async () => {} });

		expect(stub.clone.prompt).toHaveBeenCalledWith("/review-shot", {
			attribution: "user",
			images: [screenshot],
		});
		expect(stub.appendMessage.mock.calls.slice(1).map(([message]) => message)).toEqual([
			expect.objectContaining({ role: "developer" }),
			{ ...sourceNotice, timestamp: expect.any(Number) },
			{ ...request, timestamp: expect.any(Number) },
		]);
	});

	it("does not duplicate the request when compaction runs before the initial dispatch", async () => {
		const harness = createContext();
		vi.spyOn(SessionManager, "forkFrom").mockResolvedValue(harness.cloneManager);
		const compacted = Promise.withResolvers<void>();
		const stub = createCloneStub({
			prompt: async () => {
				// Pre-prompt compaction on the inherited context fires before the
				// pending request is dispatched (no agent_start yet). The dispatch
				// appends the request itself, so the listener must restore only the
				// notice here — appending the request would send it twice.
				stub.compactionListener?.({ type: "auto_compaction_end", result: {}, aborted: false });
				compacted.resolve();
			},
		});
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue({
			session: stub.clone,
		} as unknown as CreateAgentSessionResult);
		const controller = new TanCommandController(harness.ctx);

		await controller.start("follow the tangent");
		const run = harness.capturedRun;
		if (!run) throw new Error("run function was not captured");
		await run({ jobId: "job-123", signal: new AbortController().signal, reportProgress: async () => {} });
		await compacted.promise;

		// Only the two fork notices are re-appended (dispatch + pre-prompt
		// restore); the request is left for the real dispatch, never duplicated.
		expect(stub.appendMessage.mock.calls.map(([message]) => message.role)).toEqual(["developer", "developer"]);
	});

	it("does not re-append the request when compaction keeps it in context", async () => {
		const harness = createContext();
		vi.spyOn(SessionManager, "forkFrom").mockResolvedValue(harness.cloneManager);
		const compacted = Promise.withResolvers<void>();
		const stub = createCloneStub({
			prompt: async () => {
				// Model the real dispatch appending the request, then a post-dispatch
				// compaction that keeps the recent turn: the request survives in the
				// rebuilt context, so the listener must not append it a second time.
				stub.compactionListener?.({ type: "agent_start" });
				stub.clone.agent.appendMessage({
					role: "user",
					content: [{ type: "text", text: "follow the tangent" }],
					attribution: "user",
					timestamp: Date.now(),
				});
				stub.compactionListener?.({ type: "auto_compaction_end", result: {}, aborted: false });
				compacted.resolve();
			},
		});
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue({
			session: stub.clone,
		} as unknown as CreateAgentSessionResult);
		const controller = new TanCommandController(harness.ctx);

		await controller.start("follow the tangent");
		const run = harness.capturedRun;
		if (!run) throw new Error("run function was not captured");
		await run({ jobId: "job-123", signal: new AbortController().signal, reportProgress: async () => {} });
		await compacted.promise;

		// Only the initial-dispatch fork notice and the dispatched request are
		// appended; the retained request is left in place, not duplicated.
		expect(stub.appendMessage.mock.calls.map(([message]) => message.role)).toEqual(["developer", "user"]);
		const requestCount = stub.messages.filter(
			message =>
				message.role === "user" &&
				Array.isArray(message.content) &&
				message.content.some(part => part.type === "text" && part.text === "follow the tangent"),
		).length;
		expect(requestCount).toBe(1);
	});
});
