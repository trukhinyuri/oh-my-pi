import * as path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { InteractiveMode, shouldEnterMultitaskModeOnStartup } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import {
	cfgMultitaskAutoIsolate,
	cfgMultitaskDefaultOnStartup,
	cfgMultitaskEnabled,
	cfgMultitaskEnterWhileBusy,
	cfgMultitaskMaxBackgroundRequests,
} from "@oh-my-pi/pi-coding-agent/multitask-mode/settings";
import multitaskModeActivePrompt from "../src/prompts/system/multitask-mode-active.md" with { type: "text" };
import systemPromptTemplate from "../src/prompts/system/system-prompt.md" with { type: "text" };
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { MULTITASK_MODE_CONTEXT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	clearHarnessFetchedContentRegistry,
	evaluateConformalAndBernsteinBound,
	registerHarnessFetchedContent,
	TaskTool,
	verifyObservedFactCertificate,
} from "@oh-my-pi/pi-coding-agent/task";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import * as isolationRunner from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import {
	MAX_RSI_RELAXED_DAG_WAVES,
	MAX_TASK_DAG_WAVES,
	resolveAdaptiveMaxDagWaves,
	validateTaskBatchDag,
} from "@oh-my-pi/pi-coding-agent/task/dag-scheduler";
import {
	cfgTaskRecursivePromptCompiler,
	cfgTaskRecursiveStepGate,
	cfgTaskScalableRsi,
} from "@oh-my-pi/pi-coding-agent/task/settings";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { describeSegment, renderSegment, type SegmentContext } from "@oh-my-pi/pi-tui/status-line";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import type { SingleResult, TaskParams } from "@oh-my-pi/pi-tui/tools/task";
import { prompt, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

describe("Multitask Mode", () => {
	let registry: ModelRegistry;
	const cleanups: Array<() => Promise<void> | void> = [];

	beforeAll(() => {
		initTheme();
		registry = new ModelRegistry(createInMemoryAuthStorage());
		registry.authStorage.keys.setRuntime("openai", "test-key");
	});

	beforeEach(() => {
		resetSettingsForTest();
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		vi.spyOn(process.stdout, "write").mockReturnValue(true);
		vi.spyOn(process.stdin, "resume").mockReturnValue(process.stdin);
		vi.spyOn(process.stdin, "pause").mockReturnValue(process.stdin);
		vi.spyOn(process.stdin, "setEncoding").mockReturnValue(process.stdin);
		if (typeof process.stdin.setRawMode === "function") {
			vi.spyOn(process.stdin, "setRawMode").mockReturnValue(process.stdin);
		}
	});

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
		vi.restoreAllMocks();
		resetSettingsForTest();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
	});

	afterAll(() => registry.authStorage.close());

	/** A session with no interactive UI around it: what print mode, RPC and ACP run. */
	async function createSessionHarness(settings: Record<string, unknown> = {}) {
		const dir = TempDir.createSync("@omp-multitask-mode-");
		cleanups.push(() => dir.removeSync());
		await Settings.init({ inMemory: true, cwd: dir.path() });
		const { session } = await createAgentSession({
			cwd: dir.path(),
			agentDir: dir.path(),
			modelRegistry: registry,
			model: getBundledModel("openai", "gpt-4o-mini"),
			sessionManager: SessionManager.create(dir.path(), dir.path()),
			settings: Settings.isolated({
				"plan.enabled": true,
				"multitask.enabled": true,
				// T14 made Multitask start on by default; these tests drive each transition explicitly.
				"multitask.defaultOnStartup": false,
				"goal.enabled": true,
				"goal.continuationModes": [],
				"compaction.enabled": false,
				...settings,
			}),
			disableExtensionDiscovery: true,
			extensions: [],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			rules: [],
			enableMCP: false,
			enableLsp: false,
			cacheWarming: false,
			workspaceTree: { rootPath: dir.path(), rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
		});
		cleanups.push(() => session.dispose());
		const provider = createMockModel({ handler: () => ({ content: ["done"] }) });
		session.agent.streamFn = provider.stream;
		return { session, provider, dir };
	}

	async function createTuiHarness(settings: Record<string, unknown> = {}) {
		const { session, provider, dir } = await createSessionHarness(settings);
		const mode = new InteractiveMode(session, "test");
		vi.spyOn(mode.statusLine, "watchBranch").mockImplementation(() => {});
		cleanups.push(() => mode.stop());
		await mode.init();
		return { session, provider, mode, dir };
	}

	it("toggles multitask mode, augments tools (task, wait, todo), restores original toolset on exit, and reconciles across session switch", async () => {
		const { session, mode } = await createTuiHarness({ "async.enabled": true, "todo.enabled": true });
		await session.setActiveToolsByName(["read", "bash"]);
		expect(session.getEnabledToolNames()).toEqual(["read", "bash"]);

		await mode.handleMultitaskModeCommand();
		expect(mode.multitaskModeEnabled).toBe(true);
		expect(session.getMultitaskModeState()).toEqual({ enabled: true });
		expect(session.getEnabledToolNames()).toEqual(["read", "bash", "task", "wait", "todo"]);

		await session.sessionManager.ensureOnDisk();
		const multitaskSessionFile = session.sessionFile!;
		const entries = session.sessionManager.getEntries();
		expect(
			entries.some(
				entry =>
					entry.type === "mode_change" &&
					entry.mode === "multitask" &&
					Array.isArray(entry.data?.previousTools) &&
					entry.data.previousTools.includes("read"),
			),
		).toBe(true);

		// Switching to a fresh session clears multitask mode and restores the pre-multitask toolset
		await session.newSession();
		expect(mode.multitaskModeEnabled).toBe(false);
		expect(session.getMultitaskModeState()).toBeUndefined();
		expect(session.getEnabledToolNames()).toEqual(["read", "bash"]);

		// Switching back to the multitask session reconciles multitask mode and its persisted previousTools
		await session.switchSession(multitaskSessionFile);
		expect(mode.multitaskModeEnabled).toBe(true);
		expect(session.getMultitaskModeState()).toEqual({ enabled: true });
		expect(session.getEnabledToolNames()).toEqual(["read", "bash", "task", "wait", "todo"]);

		// Exiting multitask mode restores the original ["read", "bash"] toolset
		await mode.handleMultitaskModeCommand();
		expect(mode.multitaskModeEnabled).toBe(false);
		expect(session.getMultitaskModeState()).toBeUndefined();
		expect(session.getEnabledToolNames()).toEqual(["read", "bash"]);
	});

	it("supports shouldEnterMultitaskModeOnStartup when multitask.defaultOnStartup is enabled alongside plan.defaultOnStartup", () => {
		const emptySessionManager = {
			buildSessionContext: () => ({
				messages: [],
				thinkingLevel: "off" as const,
				models: {},
				injectedTtsrRules: [],
				modes: { base: { id: "none" as const }, overlays: {} },
			}),
			getEntries: () => [],
		};
		expect(
			shouldEnterMultitaskModeOnStartup(
				emptySessionManager,
				Settings.isolated({ "multitask.enabled": true, "multitask.defaultOnStartup": true }),
			),
		).toBe(true);
		expect(
			shouldEnterMultitaskModeOnStartup(
				emptySessionManager,
				Settings.isolated({
					"plan.enabled": true,
					"plan.defaultOnStartup": true,
					"multitask.enabled": true,
					"multitask.defaultOnStartup": true,
				}),
			),
		).toBe(true);
	});

	it("injects MULTITASK_MODE_CONTEXT_MESSAGE_TYPE during turns, steers when toggled mid-stream, and strips it on exit", async () => {
		const { session, mode } = await createTuiHarness();
		await mode.handleMultitaskModeCommand("on");
		expect(mode.multitaskModeEnabled).toBe(true);

		await session.prompt("Coordinate two tasks in parallel");
		await session.waitForIdle();

		expect(
			session.agent.state.messages.some(
				msg => msg.role === "custom" && msg.customType === MULTITASK_MODE_CONTEXT_MESSAGE_TYPE,
			),
		).toBe(true);

		// Exiting multitask mode strips MULTITASK_MODE_CONTEXT_MESSAGE_TYPE from agent history
		await mode.handleMultitaskModeCommand("off");
		expect(mode.multitaskModeEnabled).toBe(false);
		expect(
			session.agent.state.messages.some(
				msg => msg.role === "custom" && msg.customType === MULTITASK_MODE_CONTEXT_MESSAGE_TYPE,
			),
		).toBe(false);

		// Toggling on mid-stream delivers context via steer
		const steerSpy = vi.spyOn(session, "sendMultitaskModeContext");
		Object.defineProperty(session, "isStreaming", { value: true, configurable: true });
		try {
			await mode.handleMultitaskModeCommand("on");
			expect(steerSpy).toHaveBeenCalledWith({ deliverAs: "steer" });
		} finally {
			Object.defineProperty(session, "isStreaming", { value: false, configurable: true });
		}
	});

	it("handles /multitask on, off, status, <prompt>, and build from an active plan", async () => {
		const { session, mode } = await createTuiHarness();
		const statusSpy = vi.spyOn(mode, "showStatus");

		await mode.handleMultitaskModeCommand("status");
		expect(mode.multitaskModeEnabled).toBe(false);
		expect(session.getMultitaskModeState()?.enabled).not.toBe(true);
		expect(statusSpy).toHaveBeenCalled();

		await mode.handleMultitaskModeCommand("on");
		expect(mode.multitaskModeEnabled).toBe(true);
		statusSpy.mockClear();
		await mode.handleMultitaskModeCommand("status");
		expect(session.getMultitaskModeState()?.enabled).toBe(true);
		expect(statusSpy).toHaveBeenCalled();

		await mode.handleMultitaskModeCommand("off");
		expect(mode.multitaskModeEnabled).toBe(false);

		// /multitask <prompt> enables multitask mode and dispatches the prompt to the pending input waiter
		const nextInput = mode.getUserInput();
		const submitted = await mode.handleMultitaskModeCommand("Refactor modules A and B concurrently");
		expect(submitted).toBe(true);
		expect(mode.multitaskModeEnabled).toBe(true);
		expect(await nextInput).toMatchObject({ text: "Refactor modules A and B concurrently" });
		await mode.handleMultitaskModeCommand("off");

		// When a `multitask` file command exists (e.g., ~/.omp/agent/commands/multitask.md),
		// handleMultitaskModeCommand (invoked by both /multitask and /mt) renders its template
		session.setSlashCommands([
			{
				name: "multitask",
				description: "Run in background",
				content: "/multitask request: $ARGUMENTS\nRun in ONE task batch.",
				source: "user",
			},
		]);
		const nextTemplateInput = mode.getUserInput();
		const submittedTemplate = await mode.handleMultitaskModeCommand("тест, ответь ок");
		expect(submittedTemplate).toBe(true);
		expect(mode.multitaskModeEnabled).toBe(true);
		expect(await nextTemplateInput).toMatchObject({
			text: "/multitask request: тест, ответь ок\nRun in ONE task batch.",
		});
		session.setSlashCommands([]);
		await mode.handleMultitaskModeCommand("off");

		// Enter plan mode, write a plan file, and transition to parallel execution via /multitask build
		await mode.handlePlanModeCommand();
		expect(mode.planModeEnabled).toBe(true);
		const planUrl = mode.planModePlanFilePath!;
		const planDiskPath = resolveLocalUrlToPath(planUrl, {
			getArtifactsDir: () => session.sessionManager.getArtifactsDir(),
			getSessionId: () => session.sessionManager.getSessionId(),
		});
		await Bun.write(planDiskPath, "# Parallel Build Plan\n1. Update module A\n2. Update module B\n");

		const promptSpy = vi.spyOn(session, "prompt");
		const built = await mode.handleMultitaskModeCommand("build Focus on clean interfaces");
		expect(built).toBe(true);
		expect(mode.planModeEnabled).toBe(false);
		expect(mode.multitaskModeEnabled).toBe(true);
		expect(promptSpy).toHaveBeenCalledTimes(1);
		const dispatchedPrompt = promptSpy.mock.calls[0]?.[0] ?? "";
		expect(dispatchedPrompt).toContain("<multitask-plan-execution>");
		expect(dispatchedPrompt).toContain("# Parallel Build Plan");
		expect(dispatchedPrompt).toContain("Focus on clean interfaces");
	});

	it("auto-isolates 2+ parallel mutating task workers in Multitask Mode while keeping scout/explore non-isolated", async () => {
		const agents: AgentDefinition[] = [
			{
				name: "task",
				description: "General-purpose mutating worker",
				systemPrompt: "You are a task worker.",
				source: "bundled",
			},
			{
				name: "scout",
				description: "Read-only scout",
				systemPrompt: "You are a scout.",
				source: "bundled",
			},
		];
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents,
			projectAgentsDir: null,
		});

		const makeSingleResult = (id: string, isolated?: boolean): SingleResult => ({
			index: 0,
			id,
			agent: "task",
			agentSource: "bundled",
			task: "work",
			assignment: "work",
			exitCode: 0,
			output: "ok",
			stderr: "",
			truncated: false,
			durationMs: 5,
			tokens: 0,
			requests: 1,
			isolated,
		});

		vi.spyOn(isolationRunner, "prepareIsolationContext").mockResolvedValue({ repoRoot: "/tmp" });
		vi.spyOn(isolationRunner, "mergeIsolatedChanges").mockResolvedValue({
			summary: "",
			changesApplied: true,
			hadAnyChanges: false,
			mergedBranchForNestedPatches: false,
		});
		const isolatedSpy = vi
			.spyOn(isolationRunner, "runIsolatedSubprocess")
			.mockImplementation(async opts => makeSingleResult(opts.agentId, true));
		const nonIsolatedSpy = vi
			.spyOn(executorModule, "runSubprocess")
			.mockImplementation(async opts => makeSingleResult(opts.id ?? "sub", false));

		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		cleanups.push(async () => {
			await manager.dispose({ timeoutMs: 1000 });
		});

		const toolSession = {
			cwd: "/tmp",
			hasUI: false,
			settings: Settings.isolated({
				"async.enabled": false,
				"task.batch": true,
				"task.isolation.enabled": true,
				"multitask.autoIsolate": true,
			}),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getMultitaskModeState: () => ({ enabled: true }),
			getPlanModeState: () => undefined,
			asyncJobManager: manager,
		} as unknown as ToolSession;

		const tool = await TaskTool.create(toolSession);
		await tool.execute("tc-parallel", {
			context: "Parallel refactor",
			tasks: [
				{ name: "BuilderA", agent: "task", task: "Edit file A", solutionSpace: " Direct." },
				{ name: "BuilderB", agent: "task", task: "Edit file B", solutionSpace: " Direct." },
				{ name: "ScoutC", agent: "scout", task: "Inspect file C", solutionSpace: " Direct." },
			],
		} as TaskParams);

		expect(isolatedSpy).toHaveBeenCalledTimes(2);
		expect(nonIsolatedSpy).toHaveBeenCalledTimes(1);
	});

	it("injects standalone multitask magic keyword notice when task tool is active", async () => {
		const { session } = await createTuiHarness();
		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);

		await session.prompt("please multitask this refactor across modules");

		const promptMessages = promptSpy.mock.calls[0]?.[0] as unknown as Array<{ customType?: string }> | undefined;
		expect(promptMessages?.map(message => message.customType).filter(Boolean)).toContain("multitask-notice");
	});

	it("sends one copy of a magic-keyword notice per live context, even for keywords sharing a notice or resent prompts", async () => {
		const { session } = await createTuiHarness();
		const noticesInContext = () =>
			session.agent.state.messages.filter(
				msg =>
					msg.role === "custom" &&
					(msg.customType === "multitask-notice" || msg.customType === "orchestrate-notice"),
			);

		// `multitask` and `orchestrate` render the same notice: one copy, not two.
		await session.prompt("please multitask and orchestrate this refactor");
		await session.waitForIdle();
		expect(noticesInContext()).toHaveLength(1);

		// Resending prompts that mention the keyword (the recorded case: 4 sends -> 4 identical 4,047-char copies).
		for (const text of [
			"look at the multitask implementation in cursor",
			"compare coordinator and multitask and other features",
			"one more multitask note",
		]) {
			await session.prompt(text);
			await session.waitForIdle();
		}
		expect(noticesInContext()).toHaveLength(1);
	});

	it("sends the multitask-mode contract once per live context and re-sends it after mode re-entry", async () => {
		const { session, mode } = await createTuiHarness();
		await mode.handleMultitaskModeCommand("on");
		const contractMessages = () =>
			session.agent.state.messages.filter(
				msg =>
					msg.role === "custom" &&
					msg.customType === MULTITASK_MODE_CONTEXT_MESSAGE_TYPE &&
					typeof msg.content === "string" &&
					msg.content.includes("<multitask-mode>"),
			);

		for (const text of ["Coordinate two tasks in parallel", "Now a third task", "And a fourth"]) {
			await session.prompt(text);
			await session.waitForIdle();
		}
		expect(contractMessages()).toHaveLength(1);

		await mode.handleMultitaskModeCommand("off");
		expect(contractMessages()).toHaveLength(0);
		await mode.handleMultitaskModeCommand("on");
		await session.prompt("Back in multitask mode");
		await session.waitForIdle();
		expect(contractMessages()).toHaveLength(1);
	});

	it("registers default values for cfgMultitaskEnabled, cfgMultitaskDefaultOnStartup, and cfgMultitaskAutoIsolate", () => {
		const defaults = Settings.isolated();
		expect(cfgMultitaskEnabled.get(defaults)).toBe(true);
		// T14: Multitask is on by default at the start of a new session.
		expect(cfgMultitaskDefaultOnStartup.get(defaults)).toBe(true);
		// T1/T5: Enter reaches the session the user is talking to unless they opt into the earlier behaviour.
		expect(cfgMultitaskEnterWhileBusy.get(defaults)).toBe("steer");
		expect(cfgMultitaskMaxBackgroundRequests.get(defaults)).toBe(8);
		expect(cfgMultitaskAutoIsolate.get(defaults)).toBe(true);
		expect(cfgTaskRecursivePromptCompiler.get(defaults)).toBe(true);
		expect(cfgTaskRecursiveStepGate.get(defaults)).toBe(true);
		expect(cfgTaskScalableRsi.get(defaults)).toBe(true);

		const overridden = Settings.isolated({
			"multitask.enabled": false,
			"multitask.defaultOnStartup": true,
			"multitask.autoIsolate": false,
		});
		expect(cfgMultitaskEnabled.get(overridden)).toBe(false);
		expect(cfgMultitaskDefaultOnStartup.get(overridden)).toBe(true);
		expect(cfgMultitaskAutoIsolate.get(overridden)).toBe(false);
	});

	it("renders multitask-mode-active.md with scientific multi-agent laws and Handlebars option flags", () => {
		const fullRendered = prompt.render(multitaskModeActivePrompt, {
			taskBatch: true,
			evalAvailable: true,
			scoutAvailable: true,
			isolationEnabled: true,
			waitAvailable: true,
			todoAvailable: true,
		});
		expect(fullRendered).toContain("# Sizing & SAS → MAS Gate");
		expect(fullRendered).toContain("$s \\to 1$");
		expect(fullRendered).toContain(
			"`tasks[]` batch ($b \\le 4\\text{--}8$ workers, DAG depth $d \\le 3$ via `dependsOn`",
		);
		expect(fullRendered).toContain("or `eval` `workpool()`/`agent()` for 3+ homogeneous items");
		expect(fullRendered).toContain("Blackboard & Context Hygiene (`O(1)` Handoff)");
		expect(fullRendered).toContain("`local://<path>`");
		expect(fullRendered).toContain('`outputSchema` with `schemaMode: "strict"`');
		expect(fullRendered).toContain("Recursive Semantic Block & Step-Recursion Engine (RSBE)");
		expect(fullRendered).toContain("Delta EV_rec(B, d) > 0");
		expect(fullRendered).toContain("Scalable RSI (`RSBE-RSI`)");
		expect(fullRendered).toContain("$\\mathcal{I}_{\\text{hard}}$");
		expect(fullRendered).toContain("$\\Delta \\Phi \\ge \\varepsilon_{\\min}$");
		expect(fullRendered).toContain("Context-Isolated Cross-Family Verification & Constructive Repair");
		expect(fullRendered).toContain("constructive repair rather than blind rejection");
		expect(fullRendered).toContain("`scout`/`explore` for read-only discovery");
		expect(fullRendered).toContain("Worktree isolation:");
		expect(fullRendered).toContain("set `isolated: true`");
		expect(fullRendered).toContain("or call `wait` when blocked");
		expect(fullRendered).toContain("Track multi-phase execution with `todo`");

		const minimalRendered = prompt.render(multitaskModeActivePrompt, {
			taskBatch: false,
			evalAvailable: false,
			scoutAvailable: false,
			isolationEnabled: false,
			waitAvailable: false,
			todoAvailable: false,
		});
		expect(minimalRendered).toContain(
			"dispatch ($b \\le 4\\text{--}8$ workers, DAG depth $d \\le 3$ via `dependsOn`",
		);
		expect(minimalRendered).not.toContain("`tasks[]` batch");
		expect(minimalRendered).not.toContain("`workpool()`");
		expect(minimalRendered).not.toContain("`scout`/`explore` for read-only discovery");
		expect(minimalRendered).toContain("Conflict prevention:");
		expect(minimalRendered).not.toContain("Worktree isolation:");
		expect(minimalRendered).not.toContain("or call `wait` when blocked");
		expect(minimalRendered).not.toContain("Track multi-phase execution with `todo`");
	});

	it("executes tasks[] with dependsOn in topological DAG waves and forwards upstream outputs", async () => {
		const agents: AgentDefinition[] = [
			{
				name: "scout",
				description: "Read-only scout",
				systemPrompt: "You are a scout.",
				source: "bundled",
			},
			{
				name: "task",
				description: "General worker",
				systemPrompt: "You are a worker.",
				source: "bundled",
			},
		];
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents,
			projectAgentsDir: null,
		});

		const executionOrder: string[] = [];
		const receivedContexts = new Map<string, string | undefined>();
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async opts => {
			const id = opts.id ?? "sub";
			executionOrder.push(id);
			receivedContexts.set(id, opts.context);
			return {
				index: 0,
				id,
				agent: opts.agent.name,
				agentSource: "bundled",
				task: opts.task,
				assignment: opts.task,
				exitCode: 0,
				output: `Output from ${id}`,
				stderr: "",
				truncated: false,
				durationMs: 5,
				tokens: 0,
				requests: 1,
			};
		});

		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		cleanups.push(async () => {
			await manager.dispose({ timeoutMs: 1000 });
		});

		const toolSession = {
			cwd: "/tmp",
			hasUI: false,
			settings: Settings.isolated({
				"async.enabled": true,
				"task.batch": true,
			}),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getMultitaskModeState: () => ({ enabled: true }),
			getPlanModeState: () => undefined,
			asyncJobManager: manager,
		} as unknown as ToolSession;

		const tool = await TaskTool.create(toolSession);
		const result = await tool.execute("tc-dag", {
			context: "Shared DAG goal",
			tasks: [
				{
					name: "ImplWave",
					agent: "task",
					task: "Implement after scouts",
					solutionSpace: " Direct.",
					dependsOn: ["ScoutA", "ScoutB"],
				},
				{ name: "ScoutA", agent: "scout", task: "Inspect module A", solutionSpace: " Direct." },
				{ name: "ScoutB", agent: "scout", task: "Inspect module B", solutionSpace: " Direct." },
			],
		} as TaskParams);
		await manager.waitForAll();

		expect(result.isError).toBeUndefined();
		expect(executionOrder.slice(0, 2).toSorted()).toEqual(["ScoutA", "ScoutB"]);
		expect(executionOrder[2]).toBe("ImplWave");
		const implContext = receivedContexts.get("ImplWave") ?? "";
		expect(implContext).toContain("# Upstream Dependency Outputs");
		expect(implContext).toContain("Output from ScoutA");
		expect(implContext).toContain("Output from ScoutB");
	});

	it("injects <recursive-semantic-blocks> into multitask mode context for multi-block recursive prompts while keeping atomic prompts unbloated, and supports /multitask blocks", async () => {
		const { session, mode } = await createTuiHarness({
			"task.recursivePromptCompiler": true,
			"task.scalableRsi": true,
		});
		await mode.handleMultitaskModeCommand("on");

		// Atomic prompt (<= 6 clauses) -> no <recursive-semantic-blocks> bloat
		await session.prompt("Fix the typo in README.md");
		await session.waitForIdle();
		const atomicContextMessages = session.agent.state.messages.filter(
			msg => msg.role === "custom" && msg.customType === MULTITASK_MODE_CONTEXT_MESSAGE_TYPE,
		);
		expect(atomicContextMessages.length).toBeGreaterThan(0);
		const lastAtomic = atomicContextMessages.at(-1);
		const latestAtomicContent = String(lastAtomic && "content" in lastAtomic ? lastAtomic.content : "");
		expect(latestAtomicContent).not.toContain("<recursive-semantic-blocks>");

		// Multi-block recursive prompt (> 6 clauses across distinct files/sub-blocks) -> injects <recursive-semantic-blocks>
		const complexPrompt = [
			"Assume workspace root is packages/coding-agent.",
			"Do not modify packages/tui or unrelated packages.",
			"1. In src/task/recursive-prompt-compiler.ts, implement recursive EV gating and Tarjan SCC condensation.",
			"2. In src/session/agent-session.ts, wire #buildMultitaskModeMessage to append compiled semantic blocks.",
			"3. In src/modes/interactive-mode.ts, add /multitask blocks subcommand handler.",
			"4. In src/slash-commands/builtin-modes.ts, register the blocks subcommand.",
			"5. In test/multitask-mode.test.ts, add unit tests for atomic and multi-block prompts.",
			"6. Verify bun test test/multitask-mode.test.ts passes with zero errors.",
			"7. Return a structured JSON summary of all modified files.",
		].join("\n");

		await session.prompt(complexPrompt);
		await session.waitForIdle();
		const complexContextMessages = session.agent.state.messages.filter(
			msg => msg.role === "custom" && msg.customType === MULTITASK_MODE_CONTEXT_MESSAGE_TYPE,
		);
		const lastComplex = complexContextMessages.at(-1);
		const latestComplexContent = String(lastComplex && "content" in lastComplex ? lastComplex.content : "");
		expect(latestComplexContent).toContain("<recursive-semantic-blocks>");
		// No heuristic Φ/P_SA pseudo-metrics, and no policy line while no RSI outcome has been measured.
		for (const fakeMetric of ["[Scalable RSI:", "Φ=", "P_SA", "bits", "VOC=", "recorded turns"]) {
			expect(latestComplexContent).not.toContain(fakeMetric);
		}
		expect(latestComplexContent).toContain("# Semantic Block Specification [ROOT]");
		expect(latestComplexContent).toContain("Q.E.D.");

		// /multitask blocks <prompt> compiles and displays the specification via showStatus
		const statusSpy = vi.spyOn(mode, "showStatus");
		const consumedEmpty = await mode.handleMultitaskModeCommand("blocks");
		expect(consumedEmpty).toBe(false);
		expect(statusSpy).toHaveBeenLastCalledWith("Usage: /multitask blocks <prompt>");

		const consumedBlocks = await mode.handleMultitaskModeCommand(`blocks ${complexPrompt}`);
		expect(consumedBlocks).toBe(false);
		expect(statusSpy).toHaveBeenLastCalledWith(expect.stringContaining("# Semantic Block Specification [ROOT]"));

		// /multitask rsi <prompt> runs Scalable RSI and displays the convergence report via showStatus
		const consumedEmptyRsi = await mode.handleMultitaskModeCommand("rsi");
		expect(consumedEmptyRsi).toBe(false);
		expect(statusSpy).toHaveBeenLastCalledWith("Usage: /multitask rsi <prompt>");

		const consumedRsi = await mode.handleMultitaskModeCommand(`rsi ${complexPrompt}`);
		expect(consumedRsi).toBe(false);
		expect(statusSpy).toHaveBeenLastCalledWith(expect.stringContaining("Scalable Recursive Self-Improvement"));
		const directRsi = session.runScalableRsi(complexPrompt);
		expect(directRsi.hardInvariants.allHold).toBe(true);
		expect(directRsi.finalPotential).toBeGreaterThanOrEqual(directRsi.initialPotential);
	});

	it("relaxes maxWaves via resolveAdaptiveMaxDagWaves on valid acyclic 6-wave DAGs when scalableRsiEnabled is true while rejecting cycles and enforcing 4 waves when false", () => {
		const sixWaveItems = [
			{ name: "Wave1", agent: "scout", task: "Step 1" },
			{ name: "Wave2", agent: "task", task: "Step 2", dependsOn: ["Wave1"] },
			{ name: "Wave3", agent: "task", task: "Step 3", dependsOn: ["Wave2"] },
			{ name: "Wave4", agent: "task", task: "Step 4", dependsOn: ["Wave3"] },
			{ name: "Wave5", agent: "task", task: "Step 5", dependsOn: ["Wave4"] },
			{ name: "Wave6", agent: "task", task: "Step 6", dependsOn: ["Wave5"] },
		];

		expect(resolveAdaptiveMaxDagWaves(sixWaveItems, false)).toBe(MAX_TASK_DAG_WAVES);
		expect(typeof validateTaskBatchDag(sixWaveItems, resolveAdaptiveMaxDagWaves(sixWaveItems, false))).toBe("string");

		const relaxedCap = resolveAdaptiveMaxDagWaves(sixWaveItems, true);
		expect(relaxedCap).toBe(6);
		expect(relaxedCap).toBeLessThanOrEqual(MAX_RSI_RELAXED_DAG_WAVES);
		const validPlan = validateTaskBatchDag(sixWaveItems, relaxedCap);
		expect(typeof validPlan).toBe("object");
		if (typeof validPlan !== "string") {
			expect(validPlan.waves.length).toBe(6);
		}

		const cyclicItems = [
			{ name: "A", agent: "task", task: "Task A", dependsOn: ["F"] },
			{ name: "B", agent: "task", task: "Task B", dependsOn: ["A"] },
			{ name: "C", agent: "task", task: "Task C", dependsOn: ["B"] },
			{ name: "D", agent: "task", task: "Task D", dependsOn: ["C"] },
			{ name: "E", agent: "task", task: "Task E", dependsOn: ["D"] },
			{ name: "F", agent: "task", task: "Task F", dependsOn: ["E"] },
		];
		expect(resolveAdaptiveMaxDagWaves(cyclicItems, true)).toBe(MAX_TASK_DAG_WAVES);
		expect(validateTaskBatchDag(cyclicItems, resolveAdaptiveMaxDagWaves(cyclicItems, true))).toContain(
			"Circular `dependsOn` dependency",
		);
	});

	it("enforces system-prompt math/logic mandate, re-exports PCEK registry/bounds, and verifies subagent step provenance and inline [sympy: ...] / [smt2: ...] assertions", async () => {
		expect(systemPromptTemplate).toContain(
			"- Math, logic & proofs: NEVER use text generation to guess calculations, ratios, inequalities, or formal proofs; ALWAYS execute Python (sympy, z3, mpmath, numpy, pint) or deterministic verifiers and report the machine-verified result.",
		);
		expect(typeof clearHarnessFetchedContentRegistry).toBe("function");
		expect(typeof evaluateConformalAndBernsteinBound).toBe("function");
		expect(typeof registerHarnessFetchedContent).toBe("function");

		clearHarnessFetchedContentRegistry();
		const steered: Array<{ text: string; options: unknown }> = [];
		let steerReady = Promise.withResolvers<void>();
		let listener: ((event: unknown) => void) | undefined;
		const fakeSession = {
			subscribe: (fn: (event: unknown) => void) => {
				listener = fn;
				return () => {
					listener = undefined;
				};
			},
			sendUserMessage: async (text: string, options?: unknown) => {
				steered.push({ text, options });
				steerReady.resolve();
			},
			abort: async () => {},
			isAdvisorActive: () => false,
			state: { messages: [] },
		};

		const monitor = executorModule.createSubagentRunMonitor({
			index: 0,
			id: "SubagentPcekMonitorTest",
			agent: {
				name: "worker",
				description: "Test worker",
				systemPrompt: "You are a worker.",
				source: "bundled",
			},
			task: "Verify algebraic equivalence and SMT invariant.",
			assignment: "Given existing equations. Verify algebraic equivalence and SMT invariant.",
			settings: Settings.isolated(),
			softRequestBudget: 10,
			softRequestBudgetNotice: true,
			maxRuntimeMs: 0,
			completionProbe: false,
		});
		monitor.setActiveSession(fakeSession as never);
		monitor.attach(fakeSession as never);

		// Step 1: valid ratio and valid inline [sympy: ...] -> registers step provenance and does NOT steer
		listener?.({
			type: "message_end",
			message: {
				role: "assistant",
				content: [
					{
						type: "text",
						text: "Step 1 verified 4 of 8 (50%) and [sympy: (x + 1)**2 == x**2 + 2*x + 1] and [smt2: (declare-const x Int) (assert (> x 0)) (assert (< x 0))]",
					},
				],
			},
		});
		await Promise.resolve();
		expect(steered.length).toBe(0);

		// Verify `agent://SubagentPcekMonitorTest/step/1` was registered in HARNESS_FETCHED_CONTENT_REGISTRY
		const stepFact = verifyObservedFactCertificate({
			kind: "observed_fact",
			claimId: "subagent_step_1",
			claimText: "Step 1 verified 4 of 8",
			sourceKind: "external_primary",
			sourceUri: "agent://SubagentPcekMonitorTest/step/1",
			locator: "lines 1-1",
			verbatimExcerpt: "Step 1 verified 4 of 8 (50%)",
			requireContentVerification: true,
		});
		expect(stepFact.valid).toBe(true);
		expect(stepFact.verificationTier).toBe("content_verified");

		// Step 2: invalid inline [sympy: x + x == 3*x] -> triggers async non-blocking M2 steer checkpoint!
		steerReady = Promise.withResolvers<void>();
		listener?.({
			type: "message_end",
			message: {
				role: "assistant",
				content: [
					{
						type: "text",
						text: "Claiming invalid algebraic step [sympy: x + x == 3*x]",
					},
				],
			},
		});
		await steerReady.promise;
		expect(steered.length).toBe(1);
		expect(steered[0]?.text).toContain("PCEK sympy verification failed");
		monitor.finish();

		// Also verify invalid inline [smt2: ...] triggers async M2 steer checkpoint
		const steeredSmt: Array<{ text: string; options: unknown }> = [];
		const smtSteerReady = Promise.withResolvers<void>();
		let listenerSmt: ((event: unknown) => void) | undefined;
		const fakeSessionSmt = {
			subscribe: (fn: (event: unknown) => void) => {
				listenerSmt = fn;
				return () => {
					listenerSmt = undefined;
				};
			},
			sendUserMessage: async (text: string, options?: unknown) => {
				steeredSmt.push({ text, options });
				smtSteerReady.resolve();
			},
			abort: async () => {},
			isAdvisorActive: () => false,
			state: { messages: [] },
		};
		const monitorSmt = executorModule.createSubagentRunMonitor({
			index: 0,
			id: "SubagentSmtMonitorTest",
			agent: {
				name: "worker",
				description: "Test worker",
				systemPrompt: "You are a worker.",
				source: "bundled",
			},
			task: "Verify SMT invariant.",
			assignment: "Given existing equations. Verify SMT invariant.",
			settings: Settings.isolated(),
			softRequestBudget: 10,
			softRequestBudgetNotice: true,
			maxRuntimeMs: 0,
			completionProbe: false,
		});
		monitorSmt.setActiveSession(fakeSessionSmt as never);
		monitorSmt.attach(fakeSessionSmt as never);
		listenerSmt?.({
			type: "message_end",
			message: {
				role: "assistant",
				content: [
					{
						type: "text",
						text: "Claiming satisfiable negation as proved theorem [smt2: (declare-const x Int) (assert (> x 0))]",
					},
				],
			},
		});
		await smtSteerReady.promise;
		expect(steeredSmt.length).toBe(1);
		expect(steeredSmt[0]?.text).toContain("PCEK SMT-LIB2 verification failed");
		monitorSmt.finish();
	});

	it("coexists orthogonally with /plan in both entry orders while preserving Plan mode read-only tool guard", async () => {
		const { session, mode } = await createTuiHarness({ "async.enabled": true, "todo.enabled": true });
		await session.setActiveToolsByName(["read", "bash"]);

		// Order 1: Enter /multitask first, then /plan
		await mode.handleMultitaskModeCommand();
		expect(mode.multitaskModeEnabled).toBe(true);
		expect(session.getMultitaskModeState()).toEqual({ enabled: true });
		expect(session.getEnabledToolNames()).toEqual(["read", "bash", "task", "wait", "todo"]);

		await mode.handlePlanModeCommand();
		expect(mode.planModeEnabled).toBe(true);
		expect(mode.multitaskModeEnabled).toBe(true);
		expect(session.getPlanModeState()?.enabled).toBe(true);
		expect(session.getMultitaskModeState()).toEqual({ enabled: true });
		expect(session.getEnabledToolNames()).toContain("write");

		// Exit /plan (pauses then disables) while keeping /multitask active
		await mode.handlePlanModeCommand();
		expect(mode.planModeEnabled).toBe(false);
		expect(mode.planModePaused).toBe(true);
		expect(mode.multitaskModeEnabled).toBe(true);
		expect(session.getEnabledToolNames()).toEqual(["read", "bash", "task", "wait", "todo"]);
		await mode.handlePlanModeCommand();
		expect(mode.planModePaused).toBe(false);

		await mode.handleMultitaskModeCommand("off");
		expect(mode.multitaskModeEnabled).toBe(false);
		expect(session.getEnabledToolNames()).toEqual(["read", "bash"]);

		// Order 2: Enter /plan first, then /multitask while in /plan
		await mode.handlePlanModeCommand();
		expect(mode.planModeEnabled).toBe(true);
		const planToolsBeforeMultitask = session.getEnabledToolNames();
		expect(planToolsBeforeMultitask).not.toContain("task");

		await mode.handleMultitaskModeCommand();
		expect(mode.planModeEnabled).toBe(true);
		expect(mode.multitaskModeEnabled).toBe(true);
		expect(session.getPlanModeState()?.enabled).toBe(true);
		expect(session.getMultitaskModeState()).toEqual({ enabled: true });
		// Plan mode's restricted tool list is not overridden while planModeEnabled is true
		expect(session.getEnabledToolNames()).toEqual(planToolsBeforeMultitask);

		// Exiting /plan restores the multitask-augmented toolset since multitaskModeEnabled is true
		await mode.handlePlanModeCommand();
		expect(mode.planModeEnabled).toBe(false);
		expect(mode.multitaskModeEnabled).toBe(true);
		expect(session.getEnabledToolNames()).toEqual(["read", "bash", "task", "wait", "todo"]);

		// Exiting /multitask restores the original pre-plan ["read", "bash"] toolset
		await mode.handleMultitaskModeCommand("off");
		expect(mode.multitaskModeEnabled).toBe(false);
		expect(session.getEnabledToolNames()).toEqual(["read", "bash"]);
	});

	it("lets /goal compose with multitask and releases each overlay's tools independently", async () => {
		const { session, mode } = await createTuiHarness({ "async.enabled": true, "todo.enabled": true });
		await session.setActiveToolsByName(["read", "bash"]);
		await mode.handleMultitaskModeCommand("on");
		expect(session.getEnabledToolNames()).toEqual(["read", "bash", "task", "wait", "todo"]);

		await mode.handleGoalModeCommand("set Ship the importer");
		expect(mode.goalModeEnabled).toBe(true);
		expect(mode.multitaskModeEnabled).toBe(true);
		expect(session.getEnabledToolNames()).toEqual(["read", "bash", "task", "wait", "todo", "goal"]);

		await mode.sessionModes.set({ mode: "goal", action: "drop" });
		expect(mode.goalModeEnabled).toBe(false);
		expect(mode.multitaskModeEnabled).toBe(true);
		expect(session.getEnabledToolNames()).toEqual(["read", "bash", "task", "wait", "todo"]);

		await mode.handleMultitaskModeCommand("off");
		expect(session.getEnabledToolNames()).toEqual(["read", "bash"]);
	});

	it("keeps psi's eval tool when multitask enters and removes it only when psi exits", async () => {
		const { session, mode } = await createTuiHarness({
			"async.enabled": true,
			"todo.enabled": true,
			"psi.enabled": true,
		});
		await session.setActiveToolsByName(["read"]);

		await mode.handlePsiModeCommand("on");
		expect(mode.psiModeEnabled).toBe(true);
		expect(session.getEnabledToolNames()).toContain("eval");

		await mode.handleMultitaskModeCommand("on");
		expect(mode.multitaskModeEnabled).toBe(true);
		expect(session.getEnabledToolNames()).toContain("eval");

		await mode.handlePsiModeCommand("off");
		expect(mode.psiModeEnabled).toBe(false);
		expect(session.getEnabledToolNames()).toEqual(["read", "task", "wait", "todo"]);

		await mode.handleMultitaskModeCommand("off");
		expect(session.getEnabledToolNames()).toEqual(["read"]);
	});

	it("suspends the startup multitask overlay under /vibe, strips its context, and resumes it when vibe exits", async () => {
		const { session, mode } = await createTuiHarness({
			"async.enabled": true,
			"todo.enabled": true,
			"multitask.defaultOnStartup": true,
		});
		const hasMultitaskContext = () =>
			session.agent.state.messages.some(
				msg => msg.role === "custom" && msg.customType === MULTITASK_MODE_CONTEXT_MESSAGE_TYPE,
			);
		expect(mode.multitaskModeEnabled).toBe(true);
		await session.prompt("Coordinate two tasks in parallel");
		await session.waitForIdle();
		expect(hasMultitaskContext()).toBe(true);

		await mode.handleVibeModeCommand();
		expect(mode.vibeModeEnabled).toBe(true);
		expect(mode.multitaskModeEnabled).toBe(true);
		expect(mode.multitaskModeSuspended).toBe(true);
		expect(session.getMultitaskModeState()).toEqual({ enabled: false });
		expect(session.getEnabledToolNames()).not.toContain("task");
		expect(hasMultitaskContext()).toBe(false);

		await mode.handleVibeModeCommand();
		expect(mode.vibeModeEnabled).toBe(false);
		expect(mode.multitaskModeSuspended).toBe(false);
		expect(session.getMultitaskModeState()).toEqual({ enabled: true });
		expect(session.getEnabledToolNames()).toContain("task");
	});

	it("refuses an explicit /multitask on while vibe is active", async () => {
		const { mode } = await createTuiHarness();
		const warning = vi.spyOn(mode, "showWarning");
		await mode.handleVibeModeCommand();
		expect(mode.vibeModeEnabled).toBe(true);

		await mode.handleMultitaskModeCommand("on");
		expect(warning).toHaveBeenCalledWith("Exit vibe mode first.");
		expect(mode.multitaskModeEnabled).toBe(false);
	});

	it("restores plan together with multitask and psi when the session is resumed", async () => {
		const { session, mode } = await createTuiHarness({
			"async.enabled": true,
			"todo.enabled": true,
			"psi.enabled": true,
		});
		await session.setActiveToolsByName(["read", "bash"]);
		await mode.sessionModes.set({ mode: "plan", action: "enter" });
		await mode.sessionModes.set({ mode: "multitask", action: "enter" });
		await mode.sessionModes.set({ mode: "psi", action: "enter" });
		await session.sessionManager.ensureOnDisk();
		const planSessionFile = session.sessionFile!;

		await session.newSession();
		expect(mode.planModeEnabled).toBe(false);
		expect(mode.multitaskModeEnabled).toBe(false);
		expect(mode.psiModeEnabled).toBe(false);
		expect(session.getEnabledToolNames()).toEqual(["read", "bash"]);

		await session.switchSession(planSessionFile);
		expect(mode.planModeEnabled).toBe(true);
		expect(mode.multitaskModeEnabled).toBe(true);
		expect(mode.psiModeEnabled).toBe(true);

		await mode.sessionModes.set({ mode: "plan", action: "exit" });
		expect(session.getEnabledToolNames()).toEqual(expect.arrayContaining(["read", "bash", "task"]));
	});

	it("does not arm Multitask or send its contract in a session without the interactive UI, whatever the startup default (print, RPC, ACP)", async () => {
		const { session, provider } = await createSessionHarness({ "multitask.defaultOnStartup": true });
		await session.prompt("Summarize the README.");
		expect(session.getMultitaskModeState()?.enabled).not.toBe(true);
		const sent = JSON.stringify(provider.calls.at(-1)?.context.messages ?? []);
		expect(sent).toContain("Summarize the README.");
		expect(sent).not.toContain("<multitask-mode>");
		expect(sent).not.toContain("COORDINATOR");
		expect(
			session.messages.some(message => message.role === "custom" && message.customType === "multitask-mode-context"),
		).toBe(false);
	});

	it("starts a new session in Multitask by default and reports the real Enter behaviour, limit and keys in /multitask status (T14, T15)", async () => {
		const { mode, session } = await createTuiHarness({ "multitask.defaultOnStartup": true });
		expect(mode.multitaskModeEnabled).toBe(true);
		const statusSpy = vi.spyOn(mode, "showStatus");
		await mode.handleMultitaskModeCommand("status");
		const steerStatus = String(statusSpy.mock.calls.at(-1)?.[0]);
		expect(steerStatus).toContain("sends the message to this session");
		expect(steerStatus).toContain("0 of 8 running");
		expect(steerStatus).toContain("(/bg)");
		expect(steerStatus).toContain("take back");
		cfgMultitaskEnterWhileBusy.override(session.settings, "background");
		await mode.handleMultitaskModeCommand("status");
		expect(String(statusSpy.mock.calls.at(-1)?.[0])).toContain("starts a separate background request");
	});

	it("keeps a failed background request in the status-line summary after its result was delivered, until the user's next message", async () => {
		const { mode } = await createTuiHarness();
		const registry = AgentRegistry.global();
		registry.register({
			id: "Tan-7",
			displayName: "Audit the uploader",
			kind: "sub",
			session: null,
			status: "parked",
		});
		registry.setBackgroundRequest?.("Tan-7", {
			jobId: "bg_7",
			title: "Audit the uploader",
			status: "failed",
			error: "model quota exhausted",
		});
		const shown = vi.spyOn(mode.statusLine, "setBackgroundRequests");
		const failedShown = () =>
			(shown.mock.calls.at(-1)?.[0] ?? []).filter(view => view.status === "failed").map(view => view.title);

		// The job row is gone (its result was delivered), yet the failure is still summarized.
		mode.syncRunningSubagentBadge();
		expect(failedShown()).toEqual(["Audit the uploader"]);
		mode.syncRunningSubagentBadge();
		expect(failedShown()).toEqual(["Audit the uploader"]);

		mode.recordLocalSubmission("I saw it, carry on.");
		expect(failedShown()).toEqual([]);
		mode.syncRunningSubagentBadge();
		expect(failedShown()).toEqual([]);
	});

	it("asks before /new or a session switch cancels a running background request, naming it, and keeps the session on No (T13)", async () => {
		const { mode, session, dir } = await createTuiHarness();
		const manager = session.asyncJobManager!;
		const release = Promise.withResolvers<string>();
		const jobId = manager.register("task", "Audit the uploader", () => release.promise, {
			ownerId: session.getAgentId() ?? "Main",
			request: "Audit the uploader and list every unbounded loop.",
		});
		const confirm = vi.spyOn(mode, "showHookConfirm").mockResolvedValue(false);
		const sessionId = session.sessionManager.getSessionId();

		await mode.handleNewCommand();
		expect(confirm.mock.calls[0]?.[0]).toContain("1 background request is still running");
		expect(confirm.mock.calls[0]?.[1]).toContain(`"Audit the uploader" (${jobId})`);
		// Refused: same session, and the request was not cancelled.
		expect(session.sessionManager.getSessionId()).toBe(sessionId);
		expect(manager.getJob(jobId)?.status).toBe("running");

		// Switching to another session asks the same question before anything is touched.
		await mode.handleResumeSession(path.join(dir.path(), "another-session.jsonl"));
		expect(confirm.mock.calls[1]?.[0]).toContain("Switch session: 1 background request is still running");
		expect(session.sessionManager.getSessionId()).toBe(sessionId);
		expect(manager.getJob(jobId)?.status).toBe("running");
		confirm.mockResolvedValue(true);

		await mode.handleNewCommand();
		expect(session.sessionManager.getSessionId()).not.toBe(sessionId);
		expect(manager.getJob(jobId)?.status ?? "cancelled").toBe("cancelled");
		release.resolve("late");
	});

	it("asks for the work when /multitask fork has none and starts nothing without an answer (T15)", async () => {
		const { mode } = await createTuiHarness();
		const fork = vi.spyOn(mode, "handleTanCommand").mockResolvedValue(true);
		const ask = vi
			.spyOn(mode, "showHookInput")
			.mockResolvedValueOnce(undefined)
			.mockResolvedValueOnce("Audit the uploader");
		expect(await mode.handleMultitaskModeCommand("fork")).toBe(false);
		expect(fork).not.toHaveBeenCalled();
		await mode.handleMultitaskModeCommand("fork");
		expect(ask).toHaveBeenCalledTimes(2);
		expect(fork).toHaveBeenCalledWith("Audit the uploader", undefined);
		await mode.handleMultitaskModeCommand("fork --force Audit the uploader");
		expect(fork).toHaveBeenLastCalledWith("Audit the uploader", undefined, { force: true });
	});

	it("blocks /multitask fork under plan even when multitask is already on, and allows it under goal", async () => {
		const { mode } = await createTuiHarness();
		const fork = vi.spyOn(mode, "handleTanCommand").mockResolvedValue(true);
		await mode.handleMultitaskModeCommand("on");
		await mode.sessionModes.set({ mode: "plan", action: "enter" });
		await mode.handleMultitaskModeCommand("fork Work");
		expect(fork).not.toHaveBeenCalled();

		await mode.sessionModes.set({ mode: "plan", action: "exit" });
		await mode.handleGoalModeCommand("set Ship the importer");
		await mode.handleMultitaskModeCommand("fork Work");
		expect(fork).toHaveBeenCalledWith("Work", undefined);
	});

	it("renders both Plan and Multitask in status-line modeSegment when both modes are active", () => {
		const ctx = {
			planMode: { enabled: true, paused: false },
			multitaskMode: { enabled: true },
		} as unknown as SegmentContext;

		const rendered = renderSegment("mode", ctx);
		expect(rendered.visible).toBe(true);
		expect(rendered.content).toContain("Plan");
		expect(rendered.content).toContain("Multitask");

		const described = describeSegment("mode", ctx);
		expect(described).not.toBeNull();
		const describedText = described?.spans.map(s => s.t).join("") ?? "";
		expect(describedText).toContain("Plan");
		expect(describedText).toContain("Multitask");
	});

	it("populates dagSummary and per-result waveIndex / isCritical on TaskToolDetails for a multi-wave dependsOn batch", async () => {
		const agents: AgentDefinition[] = [
			{
				name: "scout",
				description: "Read-only scout",
				systemPrompt: "You are a scout.",
				source: "bundled",
			},
			{
				name: "task",
				description: "General worker",
				systemPrompt: "You are a worker.",
				source: "bundled",
			},
		];
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents,
			projectAgentsDir: null,
		});

		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async opts => {
			const id = opts.id ?? "sub";
			return {
				index: 0,
				id,
				agent: opts.agent.name,
				agentSource: "bundled",
				task: opts.task,
				assignment: opts.task,
				exitCode: 0,
				output: `Completed ${id}`,
				stderr: "",
				truncated: false,
				durationMs: 10,
				tokens: 0,
				requests: 1,
			};
		});

		const toolSession = {
			cwd: "/tmp",
			hasUI: false,
			settings: Settings.isolated({
				"async.enabled": false,
				"task.batch": true,
			}),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getMultitaskModeState: () => ({ enabled: true }),
			getPlanModeState: () => undefined,
		} as unknown as ToolSession;

		const tool = await TaskTool.create(toolSession);
		const result = await tool.execute("tc-dag-telemetry", {
			context: "Multi-wave DAG telemetry test",
			tasks: [
				{ name: "ScoutWave1", agent: "scout", task: "Inspect codebase", solutionSpace: " Direct." },
				{
					name: "BuildWave2",
					agent: "task",
					task: "Implement feature",
					solutionSpace: " Direct.",
					dependsOn: ["ScoutWave1"],
				},
			],
		} as TaskParams);

		expect(result.isError).toBeUndefined();
		expect(result.details?.dagSummary).toBeDefined();
		expect(result.details?.dagSummary?.totalWaves).toBe(2);
		expect(result.details?.dagSummary?.criticalPathNames).toEqual(["ScoutWave1", "BuildWave2"]);
		expect(result.details?.dagSummary?.feverZone).toBe("green");
		expect(result.details?.results).toHaveLength(2);
		expect(result.details?.results[0]?.waveIndex).toBe(0);
		expect(result.details?.results[0]?.totalWaves).toBe(2);
		expect(result.details?.results[0]?.isCritical).toBe(true);
		expect(result.details?.results[1]?.waveIndex).toBe(1);
		expect(result.details?.results[1]?.totalWaves).toBe(2);
		expect(result.details?.results[1]?.isCritical).toBe(true);
		expect(result.details?.results[1]?.dependsOn).toEqual(["ScoutWave1"]);
	});
});
