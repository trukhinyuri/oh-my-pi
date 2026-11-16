import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Model, ServiceTier, ServiceTierByFamily, ServiceTierFamily } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { isSubcommand, resolveCliArgv } from "@oh-my-pi/pi-coding-agent/cli-commands";
import { resolveGuiLaunchCommand } from "@oh-my-pi/pi-coding-agent/commands/gui";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import {
	handleOmpGuiExtMethod,
	isOmpGuiExtMethod,
	parseRelayProfilesTsv,
} from "@oh-my-pi/pi-coding-agent/modes/acp/acp-gui-extensions";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { setAgentDir } from "@oh-my-pi/pi-utils";
import type { AgentSideConnection, SessionNotification } from "@oh-my-pi/pi-utils/acp";
import { $ } from "bun";

const TEST_MODELS: Model[] = [
	buildModel({
		id: "claude-sonnet-4-20250514",
		name: "Claude Sonnet",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://example.invalid",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8_192,
	}),
];

class MockGuiAgentSession {
	sessionManager: SessionManager;
	sessionId: string;
	agent: { sessionId: string; waitForIdle: () => Promise<void> };
	model: Model | undefined = TEST_MODELS[0];
	thinkingLevel: string | undefined = "high";
	serviceTierByFamily: ServiceTierByFamily = {};
	asyncJobManager = new AsyncJobManager({ onJobComplete: async () => {} });
	advisorEnabled = false;
	isStreaming = false;
	queuedMessageCount = 0;
	systemPrompt = "system";
	extensionRunner = undefined;
	steeredPrompts: Array<{ text: string; options?: unknown }> = [];
	multitaskModeState: { enabled: boolean } | undefined = undefined;
	psiModeState: { enabled: boolean; activeScenarioId?: string } | undefined;
	#settings: Settings;
	#listeners = new Set<(event: AgentSessionEvent) => void>();

	constructor(cwd: string, settings: Settings) {
		this.#settings = settings;
		this.sessionManager = SessionManager.create(cwd);
		this.sessionId = this.sessionManager.getSessionId();
		this.agent = {
			sessionId: this.sessionId,
			waitForIdle: async () => {},
		};
	}

	get settings(): Settings {
		return this.#settings;
	}

	get sessionName(): string {
		return this.sessionManager.getSessionName() ?? `Session ${this.sessionId}`;
	}

	get modelRegistry(): { getApiKey: (model: Model) => Promise<string> } {
		return {
			getApiKey: async () => "test-key",
		};
	}

	getAvailableModels(): Model[] {
		return TEST_MODELS;
	}

	getAvailableEffortSelectors(): ReadonlyArray<string> {
		return ["off", "auto", "low", "medium", "high"];
	}

	getAvailableThinkingLevels(): ReadonlyArray<string> {
		return ["low", "medium", "high"];
	}

	setThinkingLevel(level: string | undefined): void {
		this.thinkingLevel = level;
	}

	setServiceTierFamily(family: ServiceTierFamily, tier: ServiceTier | undefined): void {
		if (tier === undefined) {
			delete this.serviceTierByFamily[family];
		} else {
			this.serviceTierByFamily[family] = tier;
		}
	}

	isAdvisorEnabled(): boolean {
		return this.advisorEnabled;
	}

	isAdvisorActive(): boolean {
		return this.advisorEnabled;
	}

	setAdvisorEnabled(enabled: boolean): boolean {
		this.advisorEnabled = enabled;
		return enabled;
	}

	getAdvisorStats() {
		return {
			configured: this.advisorEnabled,
			active: this.advisorEnabled,
			contextWindow: 200_000,
			contextTokens: 1200,
			tokens: { input: 1000, output: 200, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 1200 },
			cost: 0.015,
			messages: { user: 1, assistant: 1, total: 2 },
			advisors: this.advisorEnabled
				? [
						{
							name: "default",
							status: "active" as const,
							contextWindow: 200_000,
							contextTokens: 1200,
							tokens: { input: 1000, output: 200, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 1200 },
							cost: 0.015,
							messages: { user: 1, assistant: 1, total: 2 },
						},
					]
				: [],
		};
	}

	setClientBridge(): void {}
	setMcpServerInstructionsSource(): void {}
	setPlanProposalHandler(): void {}
	getPlanModeState(): undefined {
		return undefined;
	}
	setPlanModeState(): void {}
	getMultitaskModeState(): { enabled: boolean } | undefined {
		return this.multitaskModeState;
	}
	setMultitaskModeState(state: { enabled: boolean } | undefined): void {
		this.multitaskModeState = state;
	}
	getPsiModeState() {
		return this.psiModeState;
	}
	setPsiModeState(state: { enabled: boolean; activeScenarioId?: string } | undefined) {
		this.psiModeState = state;
	}
	async prompt(text: string, options?: unknown): Promise<boolean> {
		this.steeredPrompts.push({ text, options });
		return true;
	}
	setSlashCommands(): void {}
	async refreshMCPTools(): Promise<void> {}
	async refreshSkillsAndCommands(): Promise<void> {}
	getContextUsage(): undefined {
		return undefined;
	}
	subscribe(listener: (event: AgentSessionEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	}
	subscribeCommandMetadataChanged(): () => void {
		return () => {};
	}
	async dispose(): Promise<void> {
		this.asyncJobManager.dispose();
		await this.sessionManager.close();
	}
}

function createFakeConnection(): AgentSideConnection {
	const abortController = new AbortController();
	const notifications: SessionNotification[] = [];
	return {
		signal: abortController.signal,
		closed: Promise.withResolvers<void>().promise,
		sessionUpdate: async (notification: SessionNotification) => {
			notifications.push(notification);
		},
	} as unknown as AgentSideConnection;
}

describe("ACP GUI Extensions (_omp/*) & CLI gui/desktop command", () => {
	let tmpRoot: string;
	let agentDir: string;
	let projectDir: string;
	let settings: Settings;
	let mockSession: MockGuiAgentSession;
	let acpAgent: AcpAgent;

	beforeEach(async () => {
		tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "omp-acp-gui-test-"));
		agentDir = path.join(tmpRoot, "agent");
		projectDir = path.join(tmpRoot, "project");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(projectDir, { recursive: true });

		setAgentDir(agentDir);
		resetSettingsForTest();
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();

		settings = await Settings.init({ cwd: projectDir, agentDir });
		mockSession = new MockGuiAgentSession(projectDir, settings);
		const connection = createFakeConnection();
		acpAgent = new AcpAgent(
			connection,
			async cwd => new MockGuiAgentSession(cwd, settings) as unknown as AgentSession,
			mockSession as unknown as AgentSession,
		);
	});

	afterEach(async () => {
		await acpAgent.dispose();
		await mockSession.dispose();
		closeSessionIndex();
		resetSettingsForTest();
		fs.rmSync(tmpRoot, { recursive: true, force: true });
	});

	it("registers `gui` and alias `desktop` in CLI commands", () => {
		expect(isSubcommand("gui")).toBe(true);
		expect(isSubcommand("desktop")).toBe(true);
		expect(resolveCliArgv(["gui", projectDir])).toEqual({ argv: ["gui", projectDir] });
		expect(resolveCliArgv(["desktop", "-C", projectDir])).toEqual({ argv: ["desktop", "-C", projectDir] });

		const launch = resolveGuiLaunchCommand({ cwd: projectDir, devtools: true });
		expect(launch.cwd).toBe(path.resolve(projectDir));
		expect(launch.env.OMP_DESKTOP_CWD).toBe(path.resolve(projectDir));
		expect(launch.cmd).toContain("--devtools");
	});

	it("recognizes all 25 _omp/* GUI extension methods", () => {
		const methods = [
			"_omp/sessions/search",
			"_omp/sessions/delete",
			"_omp/sessions/rename",
			"_omp/subagents/list",
			"_omp/subagents/transcript",
			"_omp/subagents/control",
			"_omp/jobs/list",
			"_omp/jobs/output",
			"_omp/jobs/kill",
			"_omp/git/status",
			"_omp/git/diff",
			"_omp/git/stage",
			"_omp/git/commit",
			"_omp/git/branches",
			"_omp/git/worktrees",
			"_omp/skills/list",
			"_omp/skills/get",
			"_omp/skills/save",
			"_omp/plugins/list",
			"_omp/plugins/manage",
			"_omp/settings/get",
			"_omp/settings/set",
			"_omp/approval/setMode",
			"_omp/serviceTier/set",
			"_omp/advisor/status",
			"_omp/memory/query",
			"_omp/automations/list",
			"_omp/automations/save",
			"_omp/relays/list",
			"_omp/agents-md/get",
			"_omp/agents-md/save",
			"_omp/files/list",
			"_omp/epistemic/status",
		];
		for (const method of methods) {
			expect(isOmpGuiExtMethod(method)).toBe(true);
		}
		expect(isOmpGuiExtMethod("_omp/unknown")).toBe(false);
	});

	it("handles _omp/sessions/search, _omp/sessions/rename, and _omp/sessions/delete", async () => {
		await mockSession.sessionManager.ensureOnDisk();
		mockSession.sessionManager.appendMessage({
			role: "user",
			content: "Build the Codex Desktop clone over ACP",
			timestamp: Date.now(),
		});
		await mockSession.sessionManager.setSessionName("Initial Desktop Thread", "user");

		const searchRes = await acpAgent.extMethod("_omp/sessions/search", {
			query: "Codex Desktop",
			cwd: projectDir,
		});
		const results = searchRes.results as Array<{ sessionId: string; title: string; snippet: string }>;
		expect(Array.isArray(results)).toBe(true);
		expect(results.some(r => r.sessionId === mockSession.sessionId)).toBe(true);

		const renameRes = await acpAgent.extMethod("_omp/sessions/rename", {
			sessionId: mockSession.sessionId,
			title: "Renamed Desktop Thread",
		});
		expect(renameRes.success).toBe(true);
		expect(renameRes.title).toBe("Renamed Desktop Thread");

		// This fixture's initial session is not registered as an ACP record.
		// Release its real writer before testing deletion of the stored journal;
		// the storage layer must keep refusing deletion under a live writer.
		await mockSession.sessionManager.close();
		const deleteRes = await acpAgent.extMethod("_omp/sessions/delete", {
			sessionId: mockSession.sessionId,
		});
		expect(deleteRes.success).toBe(true);
	});

	it("handles _omp/subagents/list, _omp/subagents/transcript, and _omp/subagents/control", async () => {
		await mockSession.sessionManager.ensureOnDisk();
		const sessionFile = mockSession.sessionManager.getSessionFile()!;
		const subagentsDir = path.join(sessionFile.slice(0, -6), "subagents");
		fs.mkdirSync(subagentsDir, { recursive: true });
		const subTranscriptPath = path.join(subagentsDir, "ExplorerSubagent.jsonl");
		fs.writeFileSync(
			subTranscriptPath,
			[
				JSON.stringify({ type: "header", id: "ExplorerSubagent", title: "Explorer Subagent" }),
				JSON.stringify({
					type: "message",
					id: "msg-1",
					parentId: null,
					timestamp: new Date().toISOString(),
					message: { role: "user", content: "Explore ACP extensions" },
				}),
			].join("\n") + "\n",
		);

		const registry = AgentRegistry.global();
		registry.register({
			id: "BuilderSubagent",
			displayName: "Builder Subagent",
			kind: "sub",
			parentId: "main",
			session: null,
			sessionFile: subTranscriptPath,
			status: "running",
			activity: "Writing acp-gui-extensions.ts",
		});

		const listRes = await acpAgent.extMethod("_omp/subagents/list", {
			sessionId: mockSession.sessionId,
			sessionFile,
		});
		const subagents = listRes.subagents as Array<{ id: string; status: string }>;
		expect(subagents.some(s => s.id === "BuilderSubagent" && s.status === "running")).toBe(true);
		expect(subagents.some(s => s.id === "ExplorerSubagent" && s.status === "completed")).toBe(true);

		const transcriptRes = await acpAgent.extMethod("_omp/subagents/transcript", {
			subagentId: "ExplorerSubagent",
			sessionFile: subTranscriptPath,
		});
		const entries = transcriptRes.entries as Array<{ [key: string]: unknown }>;
		expect(entries.length).toBe(2);

		const controlRes = await acpAgent.extMethod("_omp/subagents/control", {
			subagentId: "BuilderSubagent",
			action: "kill",
		});
		expect(controlRes.success).toBe(true);
		expect(registry.get("BuilderSubagent")?.status).toBe("aborted");
	});

	it("steers a registered subagent session via _omp/subagents/control action=steer", async () => {
		const subSession = new MockGuiAgentSession(projectDir, settings);
		const registry = AgentRegistry.global();
		registry.register({
			id: "SteerableSubagent",
			displayName: "Steerable Subagent",
			kind: "sub",
			parentId: "main",
			session: subSession as unknown as AgentSession,
			sessionFile: null,
			status: "running",
			activity: "Executing Wave 1",
		});

		const ctx = {
			getSession: () => mockSession as unknown as AgentSession,
			getAllSessions: () => [mockSession as unknown as AgentSession],
		};

		const steerRes = await handleOmpGuiExtMethod(
			"_omp/subagents/control",
			{
				subagentId: "SteerableSubagent",
				action: "steer",
				message: "Focus on edge case X",
			},
			ctx,
		);
		expect(steerRes).toMatchObject({
			success: true,
			id: "SteerableSubagent",
			status: "running",
			steered: true,
		});
		expect(subSession.steeredPrompts).toEqual([
			{
				text: "Focus on edge case X",
				options: { streamingBehavior: "steer" },
			},
		]);
		await subSession.dispose();
	});

	it("reads a live subagent transcript only from a session that exposes the view surface", async () => {
		const registry = AgentRegistry.global();
		const ctx = {
			getSession: () => mockSession as unknown as AgentSession,
			getAllSessions: () => [mockSession as unknown as AgentSession],
		};

		// A main-thread session (local or a RemoteAgentSession mirror) exposes `activeToolExecutionUpdates`;
		// its in-memory entries win over the file on disk.
		const viewSession = Object.assign(new MockGuiAgentSession(projectDir, settings), {
			activeToolExecutionUpdates: (): unknown[] => [],
		});
		viewSession.sessionManager.appendMessage({
			role: "user",
			content: "live entry",
			timestamp: Date.now(),
		});
		registry.register({
			id: "LiveViewSubagent",
			displayName: "Live View Subagent",
			kind: "sub",
			parentId: "main",
			session: viewSession as unknown as AgentSession,
			sessionFile: null,
			status: "running",
		});
		const liveRes = await handleOmpGuiExtMethod("_omp/subagents/transcript", { subagentId: "LiveViewSubagent" }, ctx);
		expect(liveRes.subagentId).toBe("LiveViewSubagent");
		expect(liveRes.messages).toHaveLength(1);

		// A worker's peer handle of a session homed on another thread has no `getEntries`; the handler
		// must fall back to the transcript file instead of calling into the handle.
		const peerTranscript = path.join(projectDir, "PeerSubagent.jsonl");
		fs.writeFileSync(
			peerTranscript,
			`${JSON.stringify({ type: "message", id: "m1", parentId: null, message: { role: "user", content: "on disk" } })}\n`,
		);
		const peerSession = {
			instanceKey: "1:peer",
			sessionManager: { getCwd: () => projectDir, getSessionId: () => "peer", getSessionFile: () => peerTranscript },
			prompt: async () => true,
		};
		registry.register({
			id: "PeerSubagent",
			displayName: "Peer Subagent",
			kind: "sub",
			parentId: "main",
			session: peerSession as unknown as AgentSession,
			sessionFile: peerTranscript,
			status: "running",
		});
		const peerRes = await handleOmpGuiExtMethod("_omp/subagents/transcript", { subagentId: "PeerSubagent" }, ctx);
		expect(peerRes.sessionFile).toBe(peerTranscript);
		expect(peerRes.messages).toEqual([
			{ type: "message", id: "m1", parentId: null, message: { role: "user", content: "on disk" } },
		]);
		await viewSession.dispose();
	});

	it("handles _omp/jobs/list, _omp/jobs/output, and _omp/jobs/kill", async () => {
		const gate = Promise.withResolvers<void>();
		const progressReported = Promise.withResolvers<void>();
		const jobId = mockSession.asyncJobManager.register(
			"bash",
			"sleep 30",
			async ({ signal, reportProgress }) => {
				await reportProgress("Line 1\nLine 2\nLine 3");
				progressReported.resolve();
				const waitAbort = Promise.withResolvers<void>();
				signal.addEventListener("abort", () => waitAbort.resolve(), { once: true });
				await Promise.race([gate.promise, waitAbort.promise]);
				return "Finished";
			},
			{ id: "bg_test_1" },
		);

		await progressReported.promise;

		const listRes = await acpAgent.extMethod("_omp/jobs/list", {});
		const jobs = listRes.jobs as Array<{ id: string; status: string; command: string }>;
		expect(jobs.some(j => j.id === jobId && j.status === "running")).toBe(true);

		const outRes = await acpAgent.extMethod("_omp/jobs/output", {
			jobId,
			tailLines: 2,
		});
		expect(outRes.output).toBe("Line 2\nLine 3");
		expect(outRes.truncated).toBe(true);

		const killRes = await acpAgent.extMethod("_omp/jobs/kill", { jobId });
		expect(killRes.success).toBe(true);
	});

	it("handles _omp/git/status, diff, stage, commit, branches, and worktrees", async () => {
		await $`git init -b main`.cwd(projectDir).quiet();
		await $`git config user.name "Test User"`.cwd(projectDir).quiet();
		await $`git config user.email "test@example.com"`.cwd(projectDir).quiet();

		const fileA = path.join(projectDir, "hello.txt");
		fs.writeFileSync(fileA, "line 1\n");

		const status1 = await acpAgent.extMethod("_omp/git/status", { cwd: projectDir });
		expect(status1.isDirty).toBe(true);
		expect(status1.untrackedCount).toBe(1);

		const stageRes = await acpAgent.extMethod("_omp/git/stage", {
			cwd: projectDir,
			paths: ["hello.txt"],
			action: "stage",
		});
		expect(stageRes.success).toBe(true);
		expect(stageRes.stagedCount).toBe(1);

		const commitRes = await acpAgent.extMethod("_omp/git/commit", {
			cwd: projectDir,
			message: "Initial commit",
		});
		expect(commitRes.success).toBe(true);
		expect(typeof commitRes.sha).toBe("string");

		fs.writeFileSync(fileA, "line 1\nline 2\n");
		const diffRes = await acpAgent.extMethod("_omp/git/diff", { cwd: projectDir });
		expect(typeof diffRes.rawDiff).toBe("string");
		expect((diffRes.rawDiff as string).includes("+line 2")).toBe(true);
		const diffFiles = diffRes.files as Array<{ path: string; oldText: string; newText: string }>;
		expect(diffFiles.length).toBe(1);
		expect(diffFiles[0].oldText).toBe("line 1\n");
		expect(diffFiles[0].newText).toBe("line 1\nline 2\n");

		const branchRes = await acpAgent.extMethod("_omp/git/branches", {
			cwd: projectDir,
			action: "create",
			branch: "feat/gui-test",
		});
		expect(branchRes.current).toBe("feat/gui-test");
		expect(branchRes.branches as string[]).toContain("main");
		expect(branchRes.branches as string[]).toContain("feat/gui-test");

		const wtPath = path.join(tmpRoot, "wt-secondary");
		const wtCreateRes = await acpAgent.extMethod("_omp/git/worktrees", {
			cwd: projectDir,
			action: "create",
			branch: "wt-branch",
			worktreePath: wtPath,
		});
		const worktrees = wtCreateRes.worktrees as Array<{ path: string; branch: string }>;
		expect(worktrees.length).toBeGreaterThanOrEqual(2);

		const filesRes = await acpAgent.extMethod("_omp/files/list", {
			cwd: projectDir,
			query: "hello",
		});
		expect(filesRes.files as string[]).toContain("hello.txt");
	});

	it("handles _omp/skills/list, get, and save", async () => {
		const skillContent =
			"---\nname: gui-test-skill\ndescription: Test skill for GUI\n---\n# Instructions\nDo work.\n";
		const saveRes = await acpAgent.extMethod("_omp/skills/save", {
			name: "gui-test-skill",
			content: skillContent,
			cwd: projectDir,
		});
		expect(saveRes.success).toBe(true);

		const getRes = await acpAgent.extMethod("_omp/skills/get", {
			name: "gui-test-skill",
			cwd: projectDir,
		});
		expect(getRes.content).toBe(skillContent);

		const listRes = await acpAgent.extMethod("_omp/skills/list", { cwd: projectDir });
		const skills = listRes.skills as Array<{ name: string; description: string; enabled: boolean }>;
		expect(skills.some(s => s.name === "gui-test-skill" && s.enabled)).toBe(true);
	});

	it("handles _omp/plugins/list and manage", async () => {
		const listRes = await acpAgent.extMethod("_omp/plugins/list", { cwd: projectDir });
		expect(Array.isArray(listRes.plugins)).toBe(true);

		const manageRes = await acpAgent.extMethod("_omp/plugins/manage", {
			id: "skill:gui-test-skill",
			enabled: false,
			cwd: projectDir,
		});
		expect(manageRes.success).toBe(true);
		expect(manageRes.enabled).toBe(false);
	});

	it("handles _omp/settings/get, _omp/settings/set, _omp/approval/setMode, and _omp/serviceTier/set", async () => {
		const approvalRes = await acpAgent.extMethod("_omp/approval/setMode", {
			mode: "always-ask",
		});
		expect(approvalRes.mode).toBe("always-ask");

		const tierRes = await acpAgent.extMethod("_omp/serviceTier/set", {
			serviceTier: "fast",
		});
		expect(tierRes.serviceTier).toBe("fast");

		const setRes = await acpAgent.extMethod("_omp/settings/set", {
			thinkingLevel: "medium",
			approvalMode: "auto",
		});
		expect(setRes.success).toBe(true);
		expect(setRes.approvalMode).toBe("auto");
		expect(setRes.thinkingLevel).toBe("medium");

		const getRes = await acpAgent.extMethod("_omp/settings/get", {});
		expect(getRes.approvalMode).toBe("auto");
		expect(getRes.serviceTier).toBe("fast");
		expect(Array.isArray(getRes.descriptors)).toBe(true);
	});

	it("handles _omp/advisor/status and _omp/memory/query", async () => {
		mockSession.sessionManager.appendCustomMessageEntry("advisor", "Check edge cases in error handling", true, {
			notes: [
				{
					severity: "concern",
					title: "Error handling",
					body: "Check edge cases in error handling",
				},
			],
		});

		const advisorRes = await acpAgent.extMethod("_omp/advisor/status", {
			enabled: true,
		});
		expect(advisorRes.enabled).toBe(true);
		const cards = advisorRes.cards as Array<{ severity: string; title: string; message: string }>;
		expect(cards.length).toBe(1);
		expect(cards[0].severity).toBe("concern");

		const memDir = path.join(agentDir, "memory");
		fs.mkdirSync(memDir, { recursive: true });
		fs.writeFileSync(path.join(memDir, "memory_summary.md"), "Remember to use Promise.withResolvers in omp.");

		const memRes = await acpAgent.extMethod("_omp/memory/query", {
			query: "withResolvers",
			cwd: projectDir,
		});
		const memories = memRes.memories as Array<{ content: string; source: string }>;
		expect(memories.length).toBeGreaterThanOrEqual(1);
		expect(memories[0].content).toContain("withResolvers");
	});

	it("handles _omp/automations/list, _omp/automations/save, _omp/relays/list, and _omp/agents-md/get & save", async () => {
		const saveAuto = await acpAgent.extMethod("_omp/automations/save", {
			id: "daily-triage",
			name: "Daily Triage",
			schedule: "0 8 * * 1-5",
			cwd: projectDir,
			model: "anthropic/claude-sonnet-4-20250514",
			effort: "high",
			prompt: "Run daily triage",
			enabled: true,
		});
		expect(saveAuto.success).toBe(true);

		const listAuto = await acpAgent.extMethod("_omp/automations/list", { includeSystemd: false });
		const automations = listAuto.automations as Array<{ id: string; name: string }>;
		expect(automations.some(a => a.id === "daily-triage" && a.name === "Daily Triage")).toBe(true);

		const tsvFile = path.join(tmpRoot, "profiles.tsv");
		fs.writeFileSync(
			tsvFile,
			"# email\tchrome_profile_dir\trelay_port\nalice@example.com\tDefault\t10000\nbob@example.org\tProfile 2\t20000\n",
		);
		const parsedTsv = parseRelayProfilesTsv(fs.readFileSync(tsvFile, "utf8"));
		expect(parsedTsv.length).toBe(2);

		const relaysRes = await acpAgent.extMethod("_omp/relays/list", { filePath: tsvFile });
		const relays = relaysRes.relays as Array<{ email: string; profileDir: string; port: number }>;
		expect(relays.map(r => [r.email, r.profileDir, r.port])).toEqual([
			["alice@example.com", "Default", 10000],
			["bob@example.org", "Profile 2", 20000],
		]);
		expect(relaysRes.filePath).toBe(tsvFile);

		const saveAgentsMd = await acpAgent.extMethod("_omp/agents-md/save", {
			cwd: projectDir,
			globalContent: "# Global Instructions\n",
			projectContent: "# Project Instructions\n",
		});
		expect(saveAgentsMd.success).toBe(true);
		expect(saveAgentsMd.globalContent).toBe("# Global Instructions\n");
		expect(saveAgentsMd.projectContent).toBe("# Project Instructions\n");
	});

	it("handles _omp/epistemic/status with zeroGenerationMandate, scalableRsi, isolateVerifierContext, and archive counts", async () => {
		const archiveDir = path.join(agentDir, "state", "dgm-archive");
		fs.mkdirSync(archiveDir, { recursive: true });
		const archiveFile = path.join(archiveDir, "scalable-rsi-archive.json");
		fs.writeFileSync(
			archiveFile,
			JSON.stringify(
				{
					schemaVersion: 1,
					baselinePotential: 0.72,
					entries: [
						{ id: "rsi-gen-1", paretoFront: true },
						{ id: "rsi-gen-2", paretoFront: false },
						{ id: "rsi-gen-3", paretoFront: true },
					],
					advisorCritiques: [{ advisorName: "epistemic-verifier", severity: "concern", note: "Verify bounds" }],
				},
				null,
				2,
			),
		);

		const ctx = {
			getSession: () => mockSession as unknown as AgentSession,
			getAllSessions: () => [mockSession as unknown as AgentSession],
		};

		const res = await handleOmpGuiExtMethod("_omp/epistemic/status", {}, ctx);
		expect(res.zeroGenerationMandate).toBe(true);
		expect(res.scalableRsi).toBe(true);
		expect(res.isolateVerifierContext).toBe(true);
		expect(res.recursivePromptCompiler).toBe(true);
		expect(res.recursiveStepGate).toBe(true);
		expect(typeof res.hpcAccelerator).toBe("string");
		expect(res.archivePath).toBe(archiveFile);
		expect(res.archiveEntries).toBe(3);
		expect(res.paretoCount).toBe(2);
		expect(res.critiqueCount).toBe(1);

		const extRes = await acpAgent.extMethod("_omp/epistemic/status", {});
		expect(extRes.zeroGenerationMandate).toBe(true);
		expect(extRes.scalableRsi).toBe(true);
		expect(extRes.isolateVerifierContext).toBe(true);
		expect(extRes.archiveEntries).toBe(3);
		expect(extRes.paretoCount).toBe(2);
		expect(extRes.critiqueCount).toBe(1);
	});
});
