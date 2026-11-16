import { stripVTControlCharacters } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSettingsHost } from "@oh-my-pi/pi-coding-agent/config/settings-ui";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { PsiScenarioOverlay } from "@oh-my-pi/pi-coding-agent/modes/components/psi-scenario-overlay";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { MAGIC_KEYWORDS, renderPsiNotice } from "@oh-my-pi/pi-coding-agent/modes/magic-keywords";
import { cfgPsiAutoGatherEvsi, cfgPsiEnabled, cfgPsiRollouts } from "@oh-my-pi/pi-coding-agent/psi-mode/settings";
import psiModeActivePrompt from "../src/prompts/system/psi-mode-active.md" with { type: "text" };
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { PSI_MODE_CONTEXT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { formatSessionHistoryMarkdown } from "@oh-my-pi/pi-coding-agent/session/session-history-format";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { BUILTIN_MODE_SLASH_COMMANDS } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-modes";
import { runPsiForesightSimulationSync } from "@oh-my-pi/pi-coding-agent/task/psi-foresight-engine";
import { describeSegment, renderSegment, type SegmentContext } from "@oh-my-pi/pi-tui/status-line";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { prompt, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

describe("Psi (Ψ) Foresight Mode", () => {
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

	async function createTuiHarness(settings: Record<string, unknown> = {}) {
		const dir = TempDir.createSync("@omp-psi-mode-");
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
				// T14 made Multitask start on by default; these tests arm each overlay explicitly.
				"multitask.defaultOnStartup": false,
				"psi.enabled": true,
				"psi.rollouts": 10000,
				"psi.autoGatherEvsi": true,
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
		const mode = new InteractiveMode(session, "test");
		vi.spyOn(mode.statusLine, "watchBranch").mockImplementation(() => {});
		cleanups.push(() => mode.stop());
		await mode.init();
		return { session, provider, mode, dir };
	}

	it("registers psi settings and magic keyword psi with cyan-indigo [185, 260] gradient", async () => {
		await Settings.init({ inMemory: true });
		const isolated = Settings.isolated();
		expect(cfgPsiEnabled.get(isolated)).toBe(true);
		expect(cfgPsiRollouts.get(isolated)).toBe(100000);
		expect(cfgPsiAutoGatherEvsi.get(isolated)).toBe(true);

		const host = createSettingsHost();
		const rolloutsEntry = host.entries.find(e => e.path === "psi.rollouts");
		expect(rolloutsEntry).toBeDefined();
		expect(rolloutsEntry?.condition?.()).toBe(true);

		const psiKeyword = MAGIC_KEYWORDS.find(k => k.id === "psi");
		expect(psiKeyword).toBeDefined();
		expect(psiKeyword?.word).toBe("psi");
		expect(psiKeyword?.hue).toEqual([185, 260]);
		expect(psiKeyword?.requires).toEqual(["task"]);

		const notice = renderPsiNotice({
			tools: ["read", "task", "eval"],
			taskBatch: true,
			scoutAvailable: true,
		});
		expect(notice).toContain("<system-notice>");
		expect(notice).toContain("scout");
		expect(notice).toContain("researcher");
		expect(notice).toContain("insufficient_evidence");
		expect(notice).toContain("credal range, not a confidence interval");
		for (const claim of ["f=0", "95%", "QMC", "CUDA", "Sobol", "EVSI"]) expect(notice).not.toContain(claim);

		const activePromptRendered = prompt.render(psiModeActivePrompt, {
			taskBatch: true,
			isolationEnabled: true,
			scoutAvailable: true,
			evalAvailable: true,
			multitaskEnabled: true,
		});
		expect(activePromptRendered).toContain("<psi-mode>");
		expect(activePromptRendered).toContain("do(X=x)");
		expect(activePromptRendered).toContain("insufficient_evidence");
		expect(activePromptRendered).toContain("Composite Ψ + Multitask Execution");
		for (const claim of ["f=0", "95%", "QMC", "CUDA", "Sobol", "EVSI", "Tornado"]) {
			expect(activePromptRendered).not.toContain(claim);
		}
	});

	it("registers /psi slash command with alias foresight and all 10 subcommands including benchmark", () => {
		const psiCmd = BUILTIN_MODE_SLASH_COMMANDS.find(cmd => cmd.name === "psi");
		expect(psiCmd).toBeDefined();
		expect(psiCmd?.aliases).toEqual(["foresight"]);
		expect(psiCmd?.icon).toBe("psi");
		const subNames = psiCmd?.subcommands?.map(s => s.name) ?? [];
		expect(subNames).toEqual([
			"on",
			"off",
			"status",
			"simulate",
			"whatif",
			"hypothesize",
			"gather",
			"paths",
			"commit",
			"benchmark",
		]);
	});

	it("renders Ψ Psi composably with Plan and Multitask in status-line modeSegment", () => {
		// 1. Standalone Ψ Psi
		const psiOnlyCtx = {
			planMode: null,
			psiMode: { enabled: true },
			multitaskMode: null,
		} as unknown as SegmentContext;
		const psiRendered = renderSegment("mode", psiOnlyCtx).content;
		expect(psiRendered).toContain("Ψ Psi");
		expect(describeSegment("mode", psiOnlyCtx)?.icon).toBe("psi");

		// 2. Plan · Ψ Psi
		const planPsiCtx = {
			planMode: { enabled: true, paused: false },
			psiMode: { enabled: true },
			multitaskMode: null,
		} as unknown as SegmentContext;
		const planPsiRendered = renderSegment("mode", planPsiCtx).content;
		expect(planPsiRendered).toContain("Plan");
		expect(planPsiRendered).toContain("· Ψ Psi");

		// 3. Ψ Psi · ◎ Multitask
		const psiMultitaskCtx = {
			planMode: null,
			psiMode: { enabled: true },
			multitaskMode: { enabled: true },
		} as unknown as SegmentContext;
		// T6: the name, the separator and the Multitask indicator are separately coloured runs now,
		// so the text is compared without styling.
		const psiMultitaskRendered = stripVTControlCharacters(renderSegment("mode", psiMultitaskCtx).content);
		expect(psiMultitaskRendered).toContain("Ψ Psi · ");
		expect(psiMultitaskRendered).toContain("Multitask");

		// 4. Plan · Ψ Psi · ◎ Multitask
		const triadCtx = {
			planMode: { enabled: true, paused: false },
			psiMode: { enabled: true },
			multitaskMode: { enabled: true },
		} as unknown as SegmentContext;
		const triadRendered = stripVTControlCharacters(renderSegment("mode", triadCtx).content);
		expect(triadRendered).toContain("Plan");
		expect(triadRendered).toContain("· Ψ Psi ·");
		expect(triadRendered).toContain("Multitask");
	});

	it("injects PSI_MODE_CONTEXT_MESSAGE_TYPE during turns, steers mid-stream, and strips on exit", async () => {
		const { session, mode } = await createTuiHarness();
		await mode.handlePsiModeCommand("on");
		expect(mode.psiModeEnabled).toBe(true);
		expect(session.getPsiModeState()?.enabled).toBe(true);

		await session.prompt("Evaluate causal risks of migrating auth-service");
		await session.waitForIdle();

		const psiMessages = session.agent.state.messages.filter(
			msg => msg.role === "custom" && msg.customType === PSI_MODE_CONTEXT_MESSAGE_TYPE,
		);
		expect(psiMessages.length).toBeGreaterThan(0);

		// Verify session-history-format expands psi-mode-context when expandPrimaryContext is true
		const markdown = formatSessionHistoryMarkdown(session.agent.state.messages, { expandPrimaryContext: true });
		expect(markdown).toContain('<primary-context kind="psi-mode-context">');

		await mode.handlePsiModeCommand("off");
		expect(mode.psiModeEnabled).toBe(false);
		expect(session.getPsiModeState()).toBeUndefined();
		expect(
			session.agent.state.messages.some(
				msg => msg.role === "custom" && msg.customType === PSI_MODE_CONTEXT_MESSAGE_TYPE,
			),
		).toBe(false);

		// Toggling on mid-stream delivers context via steer
		const steerSpy = vi.spyOn(session, "sendPsiModeContext");
		Object.defineProperty(session, "isStreaming", { value: true, configurable: true });
		try {
			await mode.handlePsiModeCommand("on");
			expect(steerSpy).toHaveBeenCalledWith({ deliverAs: "steer" });
		} finally {
			Object.defineProperty(session, "isStreaming", { value: false, configurable: true });
		}
	});

	it("composes psi with plan, multitask, and goal, and suspends it under vibe", async () => {
		const { session, mode } = await createTuiHarness({ "async.enabled": true, "todo.enabled": true });
		await session.setActiveToolsByName(["read", "bash"]);
		expect(session.getEnabledToolNames()).toEqual(["read", "bash"]);

		// Enter /psi, then /plan, then /multitask (full triad)
		await mode.handlePsiModeCommand("on");
		expect(mode.psiModeEnabled).toBe(true);
		expect(session.getEnabledToolNames()).toContain("task");

		await mode.handlePlanModeCommand();
		expect(mode.planModeEnabled).toBe(true);
		expect(mode.psiModeEnabled).toBe(true);

		await mode.handleMultitaskModeCommand("on");
		expect(mode.planModeEnabled).toBe(true);
		expect(mode.psiModeEnabled).toBe(true);
		expect(mode.multitaskModeEnabled).toBe(true);

		// Leave plan before exercising goal and vibe, which remain incompatible with plan.
		await mode.handlePlanModeCommand(); // pause plan
		await mode.handlePlanModeCommand(); // exit paused plan
		expect(mode.planModeEnabled).toBe(false);
		expect(mode.planModePaused).toBe(false);

		await mode.handleMultitaskModeCommand("off");
		expect(mode.multitaskModeEnabled).toBe(false);
		expect(mode.psiModeEnabled).toBe(true);

		await mode.handleVibeModeCommand();
		expect(mode.vibeModeEnabled).toBe(true);
		expect(mode.psiModeEnabled).toBe(true);
		expect(mode.psiModeSuspended).toBe(true);
		expect(session.getPsiModeState()?.enabled).toBe(false);
		expect(session.getEnabledToolNames()).not.toContain("task");
		expect(session.getEnabledToolNames()).not.toContain("eval");
		expect(session.sessionManager.getModeSetAtLeaf().overlays.psi).toEqual({ suspendedBy: "vibe" });

		await mode.handleVibeModeCommand();
		expect(mode.vibeModeEnabled).toBe(false);
		expect(mode.psiModeSuspended).toBe(false);
		expect(session.getPsiModeState()?.enabled).toBe(true);
		expect(session.getEnabledToolNames()).toContain("task");
		expect(session.getEnabledToolNames()).toContain("eval");
		expect(session.sessionManager.getModeSetAtLeaf().overlays.psi).toEqual({});

		await mode.handleGoalModeCommand("set Ship release");
		expect(mode.goalModeEnabled).toBe(true);
		expect(mode.psiModeEnabled).toBe(true);
		expect(session.getEnabledToolNames()).toContain("goal");
		expect(session.getEnabledToolNames()).toContain("eval");
		expect(session.sessionManager.getModeSetAtLeaf().overlays).toMatchObject({
			psi: {},
			goal: { paused: false, goal: { objective: "Ship release" } },
		});
		vi.spyOn(mode, "showHookConfirm").mockResolvedValue(true);
		await mode.handleGoalModeCommand("drop");
		expect(mode.goalModeEnabled).toBe(false);
		expect(mode.psiModeEnabled).toBe(true);
		expect(session.getEnabledToolNames()).not.toContain("goal");
		expect(session.getEnabledToolNames()).toContain("eval");

		// Exiting /psi restores original ["read", "bash"] toolset
		await mode.handlePsiModeCommand("off");
		expect(mode.psiModeEnabled).toBe(false);
		expect(session.getEnabledToolNames()).toEqual(["read", "bash"]);
	});

	it("handles /psi subcommands: status, simulate, whatif, hypothesize, paths, gather, and commit", async () => {
		const { session, mode } = await createTuiHarness();
		const statusSpy = vi.spyOn(mode, "showStatus");
		const promptSpy = vi.spyOn(session, "prompt").mockResolvedValue(true);

		await mode.handlePsiModeCommand("status");
		expect(statusSpy).toHaveBeenCalledWith(expect.stringContaining("Psi mode: off"));

		await mode.handlePsiModeCommand("simulate Migrate auth-service to zero-downtime canary -> enable rollback");
		expect(mode.psiModeEnabled).toBe(true);
		const report = session.getPsiModeState()?.lastReport;
		expect(report).toBeDefined();
		// Text without sourced inputs: no numbers, only the list of what must be grounded.
		expect(report?.status).toBe("insufficient_evidence");
		expect(report?.outcome).toBeUndefined();
		expect(report?.ungrounded).toEqual(["nodes.c1.p", "nodes.c2.p"]);

		// /psi whatif applies causal intervention do(nodeId=val)
		const targetNodeId = report!.scenario.nodes[0]!.id;
		await mode.handlePsiModeCommand(`whatif do(${targetNodeId}=1)`);
		const afterWhatif = session.getPsiModeState()?.lastReport;
		expect(afterWhatif?.scenario.interventions).toEqual([{ node: targetNodeId, value: 1 }]);

		// /psi hypothesize: an unsourced soft target is itself listed as ungrounded
		await mode.handlePsiModeCommand(`hypothesize ${targetNodeId}=0.85`);
		const afterHyp = session.getPsiModeState()?.lastReport;
		expect(afterHyp?.scenario.soft).toEqual([{ node: targetNodeId, p: { value: 0.85 } }]);
		expect(afterHyp?.status).toBe("insufficient_evidence");

		// /psi paths renders terminal report
		await mode.handlePsiModeCommand("paths");
		expect(statusSpy).toHaveBeenCalledWith(expect.stringContaining("PSI FORESIGHT ENGINE"));

		// /psi gather dispatches positive-NVOI probes or reports grounded status
		await mode.handlePsiModeCommand("gather");
		expect(statusSpy).toHaveBeenCalled();

		// /psi benchmark runs the out-of-sample benchmark and renders the table with fixture provenance
		await mode.handlePsiModeCommand("benchmark");
		expect(statusSpy).toHaveBeenCalledWith(expect.stringContaining("Ψ PSI BENCHMARK"));
		expect(statusSpy).toHaveBeenCalledWith(expect.stringContaining("6_PsiExactEngine"));
		expect(statusSpy).toHaveBeenCalledWith(expect.stringContaining("Fixture provenance: UNCHECKED"));

		// /psi commit writes local://PSI_SCENARIO.md, enables Multitask mode, and dispatches execution
		const committed = await mode.handlePsiModeCommand("commit Prioritize zero-float critical chain");
		expect(committed).toBe(true);
		expect(mode.multitaskModeEnabled).toBe(true);
		expect(promptSpy).toHaveBeenCalled();
	});

	it("drives PsiScenarioOverlay keyboard controls (up/down/j/k, Space, w, g, c c, Esc/q)", () => {
		const initialReport = runPsiForesightSimulationSync(
			"Migrate database cluster p=0.9 source=runbook tag=O -> verify replication lag p=0.8 source=runbook tag=O",
			{ rolloutCount: 10000 },
		);
		expect(initialReport.status).toBe("ok");
		expect(initialReport.scenario.nodes.length).toBe(2);

		let gatherTriggered = 0;
		let commitTriggered = 0;
		let closeTriggered = 0;
		let beliefUpdates = 0;

		const overlay = new PsiScenarioOverlay(initialReport, {
			onUpdateBeliefs: report => {
				beliefUpdates++;
				return report;
			},
			onGather: () => {
				gatherTriggered++;
			},
			onCommit: () => {
				commitTriggered++;
			},
			onClose: () => {
				closeTriggered++;
			},
		});

		expect(overlay.getSelectedNodeIndex()).toBe(0);

		// j / down moves selection down
		overlay.handleInput("j");
		expect(overlay.getSelectedNodeIndex()).toBe(1);

		// k / up moves selection back up
		overlay.handleInput("k");
		expect(overlay.getSelectedNodeIndex()).toBe(0);

		// Space observes the selected node (X=1)
		overlay.handleInput(" ");
		expect(beliefUpdates).toBe(1);
		const firstNodeId = initialReport.scenario.nodes[0]!.id;
		expect(overlay.getReport().scenario.evidence).toEqual([{ node: firstNodeId, value: 1 }]);

		// w applies do(X=1) on the selected node
		overlay.handleInput("w");
		expect(beliefUpdates).toBe(2);
		expect(overlay.getReport().scenario.interventions).toEqual([{ node: firstNodeId, value: 1 }]);

		// Render output contains box chrome, outcome, configurations and makespan sections
		const renderedLines = overlay.render(108);
		const joined = renderedLines.join("\n");
		expect(joined).toContain("Ψ PSI FORESIGHT ENGINE");
		expect(joined).toContain("MOST PROBABLE JOINT CONFIGURATIONS");
		expect(joined).toContain("MAKESPAN");
		expect(joined).not.toContain("f=0");

		// g triggers gather
		overlay.handleInput("g");
		expect(gatherTriggered).toBe(1);

		// Starting execution needs `c` twice; Enter and a single `c` do nothing, another key cancels the armed commit
		overlay.handleInput("\r");
		expect(commitTriggered).toBe(0);
		overlay.handleInput("c");
		expect(commitTriggered).toBe(0);
		expect(overlay.render(108).join("\n")).toContain("Press c again");
		overlay.handleInput("j");
		overlay.handleInput("c");
		expect(commitTriggered).toBe(0);
		overlay.handleInput("c");
		expect(commitTriggered).toBe(1);

		// q and Escape trigger close
		overlay.handleInput("q");
		expect(closeTriggered).toBe(1);
		overlay.handleInput("\x1b");
		expect(closeTriggered).toBe(2);
	});
});
