/**
 * Print mode starts the background model-catalog refresh once its first model
 * response arrives. The refresh merges and caches the catalog on the main
 * thread; started right after session creation, it ran ahead of the first
 * request and delayed it. A model change the refresh brings must still reach
 * the requests that follow, and a short run must not exit before the refresh
 * has written the model cache.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { type Args, parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import type { CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import {
	AgentSession,
	type AgentSessionEvent,
	type AgentSessionEventListener,
} from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { logger, postmortem, TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const tempDirs: TempDir[] = [];
const sessions: AgentSession[] = [];
const authStorages: AuthStorage[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const session of sessions.splice(0)) await session.dispose();
	for (const storage of authStorages.splice(0)) storage.close();
	await Promise.all(tempDirs.splice(0).map(dir => dir.remove()));
});

function silenceOutput(): void {
	vi.spyOn(process.stdout, "write").mockImplementation((...args: unknown[]) => {
		const callback = args[args.length - 1];
		if (typeof callback === "function") (callback as (error?: Error | null) => void)(null);
		return true;
	});
	vi.spyOn(process.stderr, "write").mockImplementation(() => true);
}

function printArgs(argv: string[], sessionDir: string): Args {
	const parsed = parseArgs(argv);
	parsed.noExtensions = true;
	parsed.noSkills = true;
	parsed.noRules = true;
	parsed.noTools = true;
	parsed.noLsp = true;
	parsed.sessionDir = sessionDir;
	return parsed;
}

type Emit = (event: AgentSessionEvent) => void;

/** The provider events of a one-request turn whose reply streams at once. */
function streamReply(emit: Emit, reply: AssistantMessage): void {
	emit({ type: "message_start", message: reply });
	emit({
		type: "message_update",
		message: reply,
		assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "done", partial: reply },
	});
	emit({ type: "message_end", message: reply });
}

/**
 * Run `omp --print hello` through `runRootCommand` on a stub session. `prompt`
 * plays the turn; `onDispose` runs when print mode disposes the session at the
 * end of the run.
 */
async function runPrintCommand(options: {
	prompt: (emit: Emit, reply: AssistantMessage) => Promise<void>;
	onDispose?: () => void;
}): Promise<void> {
	const dir = TempDir.createSync("@pi-print-refresh-");
	tempDirs.push(dir);
	const authStorage = await AuthStorage.create(":memory:");
	authStorages.push(authStorage);
	const manager = SessionManager.create(dir.path(), `${dir.path()}/sessions`);
	const listeners = new Set<AgentSessionEventListener>();
	const emit: Emit = event => {
		for (const listener of listeners) listener(event);
	};
	const reply = createAssistantMessage("done");
	const session = {
		extensionRunner: undefined,
		model: { provider: "anthropic", id: "test-model" },
		settings: Settings.isolated(),
		sessionManager: manager,
		subscribe: (listener: AgentSessionEventListener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		addDisposer: () => {},
		getAllToolNames: () => [],
		validateRetryFallbackChains: () => {},
		getLastAssistantMessage: () => reply,
		disableStopTimeTodoReminders: () => {},
		prepareForHeadlessAdvisorDrain: () => {},
		waitForIdle: async () => {},
		setTextOutputCommitted: () => {},
		waitForAdvisorCatchup: async () => true,
		// main.ts installs the scoped-model refresher on every session (upstream 45d99cff93).
		setScopedModelsRefresher: () => {},
		prompt: () => options.prompt(emit, reply),
		dispose: async () => {
			options.onDispose?.();
			await manager.close();
		},
	} as unknown as AgentSession;
	silenceOutput();
	try {
		await runRootCommand(printArgs(["--print", "hello"], dir.path()), ["--print", "hello"], {
			discoverAuthStorage: async () => authStorage,
			settings: Settings.isolated({ "marketplace.autoUpdate": "off" }),
			createAgentSession: async () => ({ session }) as unknown as CreateAgentSessionResult,
		});
	} finally {
		logger.endTiming();
		await manager.close().catch(() => undefined);
	}
}

describe("print mode model-catalog refresh", () => {
	it("starts once the first response streams, not before the first request", async () => {
		// Only when print mode starts the refresh is under test, not what it does.
		const refresh = vi.spyOn(ModelRegistry.prototype, "refresh").mockResolvedValue(undefined);
		vi.spyOn(postmortem, "quit").mockImplementation(async () => {});
		const refreshesSeen: Record<string, number> = {};
		await runPrintCommand({
			prompt: async (emit, reply) => {
				// The provider sends the first request here.
				refreshesSeen.request = refresh.mock.calls.length;
				// A provider can start the assistant message while it still compresses
				// the request body, so the message start alone is not enough.
				emit({ type: "message_start", message: reply });
				await Bun.sleep(0);
				refreshesSeen.messageStart = refresh.mock.calls.length;
				emit({
					type: "message_update",
					message: reply,
					assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "done", partial: reply },
				});
				await Bun.sleep(0);
				refreshesSeen.firstDelta = refresh.mock.calls.length;
				emit({ type: "message_end", message: reply });
			},
		});
		expect(refreshesSeen).toEqual({ request: 0, messageStart: 0, firstDelta: 1 });
		expect(refresh).toHaveBeenCalledTimes(1);
	}, 15_000);

	it("holds the exit until the refresh has written the model cache", async () => {
		// A one-request run with an instant reply ends before the refresh it started:
		// here the refresh settles only after print mode has disposed the session.
		const runEnded = Promise.withResolvers<void>();
		let refreshSettled = false;
		vi.spyOn(ModelRegistry.prototype, "refresh").mockImplementation(async () => {
			await runEnded.promise;
			await Bun.sleep(200);
			refreshSettled = true;
		});
		let settledAtExit: boolean | undefined;
		vi.spyOn(postmortem, "quit").mockImplementation(async () => {
			settledAtExit = refreshSettled;
		});
		await runPrintCommand({
			prompt: async (emit, reply) => streamReply(emit, reply),
			onDispose: () => runEnded.resolve(),
		});
		expect(settledAtExit).toBe(true);
	}, 15_000);

	it("exits without the refresh when it stalls", async () => {
		// A discovery request that never answers must not hold a finished run.
		const stalled = Promise.withResolvers<void>();
		vi.spyOn(ModelRegistry.prototype, "refresh").mockImplementation(() => stalled.promise);
		const quit = vi.spyOn(postmortem, "quit").mockImplementation(async () => {});
		try {
			await runPrintCommand({ prompt: async (emit, reply) => streamReply(emit, reply) });
			expect(quit).toHaveBeenCalledWith(0);
		} finally {
			stalled.resolve();
		}
	}, 15_000);

	it("applies a model change it brings to the requests after it settles", async () => {
		const dir = TempDir.createSync("@pi-print-refresh-");
		tempDirs.push(dir);
		const authStorage = createInMemoryAuthStorage();
		authStorages.push(authStorage);
		authStorage.keys.setRuntime("ollama-cloud", "ollama-cloud-test-key");
		const tieredModel = (contextWindow: number): Model<"ollama-chat"> =>
			buildModel({
				id: "deepseek-v4-tiered",
				name: "DeepSeek V4 Tiered",
				api: "ollama-chat",
				provider: "ollama-cloud",
				baseUrl: "https://ollama.com",
				reasoning: true,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow,
				maxTokens: 32_000,
			});
		// Discovery caps the selector the session started on (the #10488 class). Only an
		// authenticated writer publishes a cache row the reader's account may adopt: legacy
		// unscoped rows are quarantined, so seed the credential-bound namespace through a
		// real discovery for the same key.
		const cacheDbPath = path.join(dir.path(), "models.db");
		const writerAuth = await AuthStorage.create(":memory:");
		try {
			writerAuth.keys.setRuntime("ollama-cloud", "ollama-cloud-test-key");
			const writer = new ModelRegistry(writerAuth, path.join(dir.path(), "models.json"), {
				cacheDbPath,
				fetch: async (input, init) => {
					const url = new URL(input instanceof Request ? input.url : String(input));
					if (url.href === "https://catalog.stencil.so/models.json.zstd") return Response.json({});
					if (url.origin === "https://ollama.com" && url.pathname === "/api/tags")
						return Response.json({ models: [{ model: "deepseek-v4-tiered", name: "DeepSeek V4 Tiered" }] });
					if (url.origin === "https://ollama.com" && url.pathname === "/api/show") {
						expect(JSON.parse(String(init?.body))).toEqual({ model: "deepseek-v4-tiered" });
						return Response.json({
							capabilities: ["thinking"],
							model_info: { "deepseek.context_length": 400_000 },
						});
					}
					throw new Error(`Unexpected fixture URL: ${url.href}`);
				},
			});
			await writer.refreshProvider("ollama-cloud", "online");
			expect(writer.find("ollama-cloud", "deepseek-v4-tiered")?.contextWindow).toBe(400_000);
		} finally {
			writerAuth.close();
		}
		const registry = new ModelRegistry(authStorage, path.join(dir.path(), "models.json"), { cacheDbPath });
		let refreshSettled = false;
		void registry.awaitInitialBackgroundRefresh().then(() => {
			refreshSettled = true;
		});
		let requests = 0;
		const windowsAfterRefresh: (number | null)[] = [];
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: { model: tieredModel(1_050_000), systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: model => {
				requests++;
				if (refreshSettled) windowsAfterRefresh.push(model.contextWindow);
				const first = requests === 1;
				const stream = new AssistantMessageEventStream();
				const reply = createAssistantMessage("ok");
				queueMicrotask(async () => {
					stream.push({ type: "start", partial: reply });
					stream.push({ type: "text_delta", contentIndex: 0, delta: "ok", partial: reply });
					// A real response streams on for seconds; the refresh settles meanwhile.
					if (first) await registry.awaitInitialBackgroundRefresh(AbortSignal.timeout(5_000));
					stream.push({ type: "done", reason: "stop", message: reply });
				});
				return stream;
			},
		});
		const session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: registry,
			rebindModelAfterDiscovery: true,
		});
		sessions.push(session);
		silenceOutput();

		const exitCode = await runPrintMode(session, {
			mode: "text",
			initialMessage: "first",
			messages: ["second"],
			startDeferredStartupWork: () => registry.refreshInBackground("offline"),
		});

		expect(exitCode).toBe(0);
		// Every request sent after the refresh settled carries the refreshed window.
		expect([...new Set(windowsAfterRefresh)]).toEqual([400_000]);
	}, 15_000);
});
