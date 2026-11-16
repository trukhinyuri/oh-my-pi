import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { cfgPlanEnabled } from "@oh-my-pi/pi-coding-agent/plan-mode/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { enforcePlanModeWrite } from "@oh-my-pi/pi-coding-agent/tools/plan-mode-guard";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { getConfigRootDir, setAgentDir } from "@oh-my-pi/pi-utils";
import type { AgentSideConnection, PromptRequest, SessionConfigOption } from "@oh-my-pi/pi-utils/acp";

const cleanupRoots: string[] = [];
const auths: AuthStorage[] = [];
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const fallbackAgentDir = path.join(getConfigRootDir(), "agent");

afterEach(async () => {
	if (originalAgentDir) setAgentDir(originalAgentDir);
	else {
		setAgentDir(fallbackAgentDir);
		delete process.env.PI_CODING_AGENT_DIR;
	}
	resetSettingsForTest();
	closeSessionIndex();
	for (const auth of auths.splice(0)) auth.close();
	for (const root of cleanupRoots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
if (!bundled) throw new Error("bundled anthropic/claude-sonnet-4-5 is required for journal restore");

function mutateTool(calls: { n: number }): AgentTool {
	return {
		name: "mutate",
		label: "mutate",
		description: "Mutating probe. Persistence tests fail if a refused prompt executes it.",
		parameters: type({}),
		async execute() {
			calls.n += 1;
			return { content: [{ type: "text", text: "mutated" }] };
		},
	};
}

async function makeSession(cwd: string, calls: { n: number }): Promise<AgentSession> {
	const auth = await AuthStorage.create(path.join(cwd, `auth-${calls.n}-${Date.now()}.db`));
	auths.push(auth);
	auth.keys.setRuntime("anthropic", "test-key");
	const provider = createMockModel({
		id: bundled!.id,
		provider: bundled!.provider,
		responses: [{ content: ["ok"] }],
	});
	const tool = mutateTool(calls);
	const manager = SessionManager.create(cwd);
	manager.appendModelChange(`${bundled!.provider}/${bundled!.id}`);
	const agent = new Agent({
		initialState: { model: bundled, systemPrompt: ["Test"], tools: [tool], messages: [] },
		convertToLlm,
		streamFn: provider.stream,
	});
	return new AgentSession({
		agent,
		sessionManager: manager,
		modelRegistry: new ModelRegistry(auth),
		memoryEnabled: false,
		settings: Settings.instance,
		toolRegistry: new Map([[tool.name, tool]]),
	});
}

function connection(): AgentSideConnection {
	return {
		sessionUpdate: async () => {},
		extNotification: async () => {},
		signal: new AbortController().signal,
		closed: Promise.withResolvers<void>().promise,
	} as unknown as AgentSideConnection;
}

function optionValue(options: SessionConfigOption[] | null | undefined, id: string): unknown {
	return options?.find(option => option.id === id)?.currentValue;
}

function planSession(session: AgentSession): ToolSession {
	return {
		cwd: session.sessionManager.getCwd(),
		settings: session.settings,
		sessionManager: session.sessionManager,
		hasUI: false,
		getSessionSpawns: () => "",
		getPlanModeState: () => session.getPlanModeState(),
		getSessionFile: () => session.sessionFile ?? null,
		getSessionId: () => session.sessionId,
		getArtifactsDir: () => session.sessionManager.getArtifactsDir(),
	};
}

async function openAgent(cwd: string, sessions: AgentSession[], calls: { n: number }): Promise<AcpAgent> {
	// newSession consumes the factory session, not a constructor initialSession.
	return new AcpAgent(connection(), async () => {
		const session = await makeSession(cwd, calls);
		sessions.push(session);
		return session;
	});
}

async function reopen(cwd: string, sessionId: string, previous: AgentSession[], calls: { n: number }) {
	const sessions: AgentSession[] = [];
	const agent = await openAgent(cwd, sessions, calls);
	const loaded = await agent.loadSession({ sessionId, cwd, mcpServers: [] });
	const session = sessions.at(-1);
	if (!session) throw new Error("reopen did not create a session");
	expect(previous.includes(session)).toBe(false);
	expect(session.sessionId).toBe(sessionId);
	return {
		agent,
		session,
		configOptions: loaded.configOptions,
		modes: loaded.modes,
		currentModeId: loaded.modes?.currentModeId ?? "",
		modeDescription: loaded.modes?.availableModes.find(mode => mode.id === "default")?.description ?? "",
	};
}

const activeGoal = {
	id: "goal-1",
	objective: "ship the fix",
	status: "active" as const,
	tokensUsed: 0,
	timeUsedSeconds: 0,
	createdAt: 1,
	updatedAt: 1,
};

describe("ACP mode persistence across close and reopen", () => {
	async function setup(): Promise<{ cwd: string; agent: AcpAgent; sessions: AgentSession[]; calls: { n: number } }> {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-acp-mode-persistence-"));
		cleanupRoots.push(root);
		const agentDir = path.join(root, "agent");
		const cwd = path.join(root, "cwd");
		await fs.mkdir(agentDir, { recursive: true });
		await fs.mkdir(cwd, { recursive: true });
		setAgentDir(agentDir);
		await Settings.init({ agentDir, inMemory: true });
		const calls = { n: 0 };
		const sessions: AgentSession[] = [];
		return { cwd, agent: await openAgent(cwd, sessions, calls), sessions, calls };
	}

	it("restores enabled and explicitly disabled overlays from the session file", async () => {
		const { cwd, agent, sessions, calls } = await setup();
		const created = await agent.newSession({ cwd, mcpServers: [] });
		const sessionId = created.sessionId;
		expect(sessions.at(-1)?.sessionId).toBe(sessionId);
		expect(optionValue(created.configOptions, "multitask")).toBe(false);

		await agent.setSessionConfigOption({ sessionId, configId: "multitask", value: true });
		await agent.setSessionConfigOption({ sessionId, configId: "psi", value: true });
		expect(sessions.at(-1)?.getMultitaskModeState()?.enabled).toBe(true);
		expect(sessions.at(-1)?.sessionManager.getModeSetAtLeaf().overlays.multitask).toEqual({});

		await agent.closeSession({ sessionId });
		await agent.dispose();
		const restored = await reopen(cwd, sessionId, sessions, calls);
		expect(optionValue(restored.configOptions, "multitask")).toBe(true);
		expect(optionValue(restored.configOptions, "psi")).toBe(true);
		expect(restored.session.getMultitaskModeState()?.enabled).toBe(true);
		expect(restored.session.getPsiModeState()?.enabled).toBe(true);

		await restored.agent.setSessionConfigOption({ sessionId, configId: "multitask", value: false });
		await restored.agent.closeSession({ sessionId });
		await restored.agent.dispose();
		const disabled = await reopen(cwd, sessionId, [restored.session], calls);
		expect(optionValue(disabled.configOptions, "multitask")).toBe(false);
		expect(optionValue(disabled.configOptions, "psi")).toBe(true);
		expect(disabled.session.getMultitaskModeState()?.enabled).not.toBe(true);
		expect(disabled.session.sessionManager.getModeSetAtLeaf().overlays.multitask).toBeUndefined();
		await disabled.agent.dispose();
	});

	it("restores the real Plan write gate and does not treat paused Plan as Default", async () => {
		const { cwd, agent, sessions, calls } = await setup();
		const created = await agent.newSession({ cwd, mcpServers: [] });
		const sessionId = created.sessionId;
		await agent.setSessionMode({ sessionId, modeId: "plan" });
		await expect(enforcePlanModeWrite(planSession(sessions.at(-1)!), "src/main.ts")).rejects.toThrow(/read-only/);

		await agent.closeSession({ sessionId });
		await agent.dispose();
		const restored = await reopen(cwd, sessionId, sessions, calls);
		expect(restored.currentModeId).toBe("plan");
		expect(restored.session.getPlanModeState()?.enabled).toBe(true);
		await expect(enforcePlanModeWrite(planSession(restored.session), "src/main.ts")).rejects.toThrow(/read-only/);

		restored.session.sessionManager.appendModeSetPatch({
			base: { id: "plan", paused: true, planFilePath: "local://PLAN.md" },
		});
		await restored.session.sessionManager.flush();
		await restored.agent.closeSession({ sessionId });
		await restored.agent.dispose();
		const paused = await reopen(cwd, sessionId, [restored.session], calls);
		expect(paused.currentModeId).toBe("plan");
		expect(paused.session.getPlanModeState()?.enabled).not.toBe(true);
		expect(paused.modes?.availableModes.find(mode => mode.id === "plan")?.name).toMatch(/paused/i);
		expect(paused.session.sessionManager.getModeSetAtLeaf().base).toEqual({
			id: "plan",
			paused: true,
			planFilePath: "local://PLAN.md",
		});
		await expect(enforcePlanModeWrite(planSession(paused.session), "src/main.ts")).resolves.toBeUndefined();
		await expect(
			paused.agent.unstable_forkSession({
				sessionId,
				cwd,
				mcpServers: [],
				_meta: { ompIndependent: true },
			}),
		).rejects.toThrow(/Plan|Vibe/);
		await paused.agent.setSessionMode({ sessionId, modeId: "plan" });
		expect(paused.session.getPlanModeState()?.enabled).toBe(true);
		await expect(enforcePlanModeWrite(planSession(paused.session), "src/main.ts")).rejects.toThrow(/read-only/);
		await paused.agent.dispose();
	});

	it("keeps an independent fork's Goal removal after close and a new process load", async () => {
		const { cwd, agent, sessions, calls } = await setup();
		const created = await agent.newSession({ cwd, mcpServers: [] });
		const parent = sessions.at(-1)!;
		expect(parent.sessionId).toBe(created.sessionId);
		parent.sessionManager.appendModeSetPatch({ overlays: { goal: { paused: false, goal: activeGoal } } });
		await parent.sessionManager.flush();
		await agent.setSessionConfigOption({ sessionId: created.sessionId, configId: "multitask", value: true });
		const fork = await agent.unstable_forkSession({
			sessionId: created.sessionId,
			cwd,
			mcpServers: [],
			_meta: { ompIndependent: true },
		});
		const child = sessions.find(session => session.sessionId === fork.sessionId);
		if (!child) throw new Error("fork handle is not a factory-created child");
		expect(child).not.toBe(parent);
		expect(child.getGoalModeState()).toBeUndefined();
		expect(child.sessionManager.getModeSetAtLeaf().overlays.goal).toBeUndefined();
		expect(parent.sessionManager.getModeSetAtLeaf().overlays.goal).toBeDefined();

		await agent.closeSession({ sessionId: fork.sessionId });
		await agent.dispose();
		const reloaded = await reopen(cwd, fork.sessionId, sessions, calls);
		expect(optionValue(reloaded.configOptions, "multitask")).toBe(true);
		expect(reloaded.session.getMultitaskModeState()?.enabled).toBe(true);
		expect(reloaded.session.getGoalModeState()).toBeUndefined();
		expect(reloaded.session.sessionManager.getModeSetAtLeaf().overlays.goal).toBeUndefined();
		await reloaded.agent.dispose();
	});

	it("does not turn a disabled Plan into Default, and refuses its prompt until Default is chosen", async () => {
		const { cwd, agent, sessions, calls } = await setup();
		const created = await agent.newSession({ cwd, mcpServers: [] });
		sessions.at(-1)!.sessionManager.appendModeSetPatch({
			base: { id: "plan", paused: false, planFilePath: "local://PLAN.md" },
		});
		await sessions.at(-1)!.sessionManager.flush();
		await agent.closeSession({ sessionId: created.sessionId });
		await agent.dispose();
		cfgPlanEnabled.set(Settings.instance, false);

		const restored = await reopen(cwd, created.sessionId, sessions, calls);
		expect(restored.currentModeId).toBe("plan");
		expect(restored.session.sessionManager.getModeSetAtLeaf().base.id).toBe("plan");
		await expect(enforcePlanModeWrite(planSession(restored.session), "src/main.ts")).rejects.toThrow(/read-only/);
		await expect(
			restored.agent.prompt({
				sessionId: created.sessionId,
				prompt: [{ type: "text", text: "mutate the tree" }],
			} as PromptRequest),
		).rejects.toThrow(/Plan is disabled/);
		expect(calls.n).toBe(0);
		expect(restored.session.sessionManager.getModeSetAtLeaf().base.id).toBe("plan");

		await restored.agent.setSessionMode({ sessionId: created.sessionId, modeId: "default" });
		expect(restored.session.sessionManager.getModeSetAtLeaf().base).toEqual({ id: "none" });
		const admitted = await restored.agent.prompt({
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "now allowed" }],
		} as PromptRequest);
		expect(admitted.stopReason).toBe("end_turn");
		expect(calls.n).toBe(0);
		await restored.agent.dispose();
	});

	it("refuses a persisted Goal prompt and clears that slot only on an explicit Default choice", async () => {
		const { cwd, agent, sessions, calls } = await setup();
		const created = await agent.newSession({ cwd, mcpServers: [] });
		sessions.at(-1)!.sessionManager.appendModeSetPatch({
			overlays: { goal: { paused: false, goal: activeGoal } },
		});
		await sessions.at(-1)!.sessionManager.flush();
		await agent.closeSession({ sessionId: created.sessionId });
		await agent.dispose();

		const restored = await reopen(cwd, created.sessionId, sessions, calls);
		expect(restored.session.getGoalModeState()?.enabled).not.toBe(true);
		expect(restored.session.sessionManager.getModeSetAtLeaf().overlays.goal?.goal.objective).toBe("ship the fix");
		expect(restored.modeDescription).toContain("Persisted Goal");
		await expect(
			restored.agent.prompt({
				sessionId: created.sessionId,
				prompt: [{ type: "text", text: "mutate the tree" }],
			} as PromptRequest),
		).rejects.toThrow(/Goal/);
		expect(calls.n).toBe(0);
		expect(restored.session.sessionManager.getModeSetAtLeaf().overlays.goal?.goal.objective).toBe("ship the fix");

		await restored.agent.setSessionMode({ sessionId: created.sessionId, modeId: "default" });
		expect(restored.session.sessionManager.getModeSetAtLeaf().overlays.goal).toBeUndefined();
		const admitted = await restored.agent.prompt({
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "now allowed" }],
		} as PromptRequest);
		expect(admitted.stopReason).toBe("end_turn");
		expect(calls.n).toBe(0);
		await restored.agent.dispose();
	});

	it("refuses a persisted Vibe prompt without rewriting it to Default", async () => {
		const { cwd, agent, sessions, calls } = await setup();
		const created = await agent.newSession({ cwd, mcpServers: [] });
		sessions.at(-1)!.sessionManager.appendModeSetPatch({ base: { id: "vibe" } });
		await sessions.at(-1)!.sessionManager.flush();
		await agent.closeSession({ sessionId: created.sessionId });
		await agent.dispose();

		const restored = await reopen(cwd, created.sessionId, sessions, calls);
		expect(restored.session.sessionManager.getModeSetAtLeaf().base).toEqual({ id: "vibe" });
		await expect(
			restored.agent.prompt({
				sessionId: created.sessionId,
				prompt: [{ type: "text", text: "mutate the tree" }],
			} as PromptRequest),
		).rejects.toThrow(/Vibe/);
		expect(calls.n).toBe(0);
		expect(restored.session.sessionManager.getModeSetAtLeaf().base).toEqual({ id: "vibe" });
		await restored.agent.dispose();
	});
});
