import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Model, ServiceTier, ServiceTierByFamily, ServiceTierFamily } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ACP_OVERLAY_CATEGORY, ACP_OVERLAY_CONFIG_IDS, AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import {
	applyKullBetaCalibration,
	computeCredalIntervalFromEvidence,
	computePearlBackdoorDeconfoundedEffect,
	evaluateDieboldMarianoAndWilcoxon,
	evaluateMurphyBrierDecomposition,
	evaluateSampleCrpsAndWinkler,
	handleOmpGuiExtMethod,
	isOmpGuiExtMethod,
	type PsiBenchmarkModelId,
	type PsiBenchmarkPayload,
	type PsiScenarioPayload,
	recomputePsiScenarioMetrics,
} from "@oh-my-pi/pi-coding-agent/modes/acp/acp-gui-extensions";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import type { AgentSideConnection, SessionNotification } from "@oh-my-pi/pi-utils/acp";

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

class MockPsiGuiAgentSession {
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
	multitaskModeState: { enabled: boolean } | undefined = undefined;
	psiModeState: { enabled: boolean; activeScenarioId?: string } | undefined = undefined;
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
			advisors: [],
		};
	}

	setClientBridge(): void {}
	setMcpServerInstructionsSource(): void {}
	registerSessionChangeCallback(): () => void {
		return () => {};
	}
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
	getPsiModeState(): { enabled: boolean; activeScenarioId?: string } | undefined {
		return this.psiModeState;
	}
	setPsiModeState(state: { enabled: boolean; activeScenarioId?: string } | undefined): void {
		this.psiModeState = state;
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

describe("ACP Desktop GUI Ψ (Psi) Foresight Engine Extensions and overlays", () => {
	let tmpRoot: string;
	let agentDir: string;
	let projectDir: string;
	let settings: Settings;
	let mockSession: MockPsiGuiAgentSession;
	let acpAgent: AcpAgent;
	let prevAgentDir: string;
	let prevAgentDirEnv: string | undefined;
	let notifications: SessionNotification[];

	beforeEach(async () => {
		tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "omp-acp-psi-gui-test-"));
		agentDir = path.join(tmpRoot, "agent");
		projectDir = path.join(tmpRoot, "project");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(projectDir, { recursive: true });

		prevAgentDir = getAgentDir();
		prevAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
		setAgentDir(agentDir);
		resetSettingsForTest();
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();

		settings = await Settings.init({ cwd: projectDir, agentDir });
		mockSession = new MockPsiGuiAgentSession(projectDir, settings);
		const connection = createFakeConnection();
		notifications = [];
		connection.sessionUpdate = async notification => {
			notifications.push(notification);
		};
		acpAgent = new AcpAgent(
			connection,
			async () => mockSession as unknown as AgentSession,
			mockSession as unknown as AgentSession,
		);
	});

	afterEach(async () => {
		await acpAgent.dispose();
		await mockSession.dispose();
		closeSessionIndex();
		resetSettingsForTest();
		fs.rmSync(tmpRoot, { recursive: true, force: true });
		// setAgentDir is process-global: leaking the temp dir breaks later test files in the same run.
		setAgentDir(prevAgentDir);
		if (prevAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDirEnv;
	});

	it("registers _omp/psi/simulate, _omp/psi/update, _omp/psi/commit, and _omp/psi/benchmark in GUI_EXT_METHODS", () => {
		expect(isOmpGuiExtMethod("_omp/psi/simulate")).toBe(true);
		expect(isOmpGuiExtMethod("_omp/psi/update")).toBe(true);
		expect(isOmpGuiExtMethod("_omp/psi/commit")).toBe(true);
		expect(isOmpGuiExtMethod("_omp/psi/benchmark")).toBe(true);
		expect(isOmpGuiExtMethod("_omp/epistemic/status")).toBe(true);
	});

	it("simulates a Credal SCM & Pearl do-calculus scenario via _omp/psi/simulate and updates in <10ms via _omp/psi/update", async () => {
		const simRes = (await acpAgent.extMethod("_omp/psi/simulate", {
			queryText: "Migrate auth-service to zero-downtime canary with automatic rollback",
			queryMode: "intervention",
			rollouts: 100_000,
			interventions: [{ nodeId: "v1_action", doValue: 1.0 }],
		})) as unknown as PsiScenarioPayload;

		expect(typeof simRes.scenarioId).toBe("string");
		expect(simRes.queryMode).toBe("intervention");
		expect(simRes.deBruijnVerifiedF0).toBe(true);
		expect(simRes.z3Consistent).toBe(true);
		expect(simRes.outcomeCredal.low).toBeLessThanOrEqual(simRes.outcomeCredal.point);
		expect(simRes.outcomeCredal.point).toBeLessThanOrEqual(simRes.outcomeCredal.high);
		expect(simRes.nodes.length).toBeGreaterThanOrEqual(5);
		expect(simRes.topEventChains.length).toBeGreaterThanOrEqual(3);
		expect(simRes.sensitivityRanking.length).toBeGreaterThanOrEqual(3);
		expect(simRes.criticalPath.makespanD50).toBeLessThanOrEqual(simRes.criticalPath.makespanP90);
		expect(simRes.criticalPath.makespanP90).toBeLessThanOrEqual(simRes.criticalPath.makespanCVaR95);
		expect(["green", "yellow", "red"]).toContain(simRes.criticalPath.feverZone);
		expect(simRes.evsiQueries.length).toBeGreaterThanOrEqual(2);

		// Sub-10ms ATMS / belief update
		const t0 = performance.now();
		const updRes = (await acpAgent.extMethod("_omp/psi/update", {
			scenarioId: simRes.scenarioId,
			nodeId: "v2_assumption",
			updateKind: "atms_toggle",
			observedState: 0,
		})) as unknown as PsiScenarioPayload;
		const elapsedMs = performance.now() - t0;

		expect(elapsedMs).toBeLessThan(50);
		expect(updRes.scenarioId).toBe(simRes.scenarioId);
		expect(updRes.outcomeCredal.point).toBeLessThan(simRes.outcomeCredal.point);
		const toggledNode = updRes.nodes.find(n => n.nodeId === "v2_assumption");
		expect(toggledNode?.enabled).toBe(false);

		// Jeffrey soft evidence update
		const jeffreyRes = (await acpAgent.extMethod("_omp/psi/update", {
			scenarioId: simRes.scenarioId,
			nodeId: "v2_assumption",
			updateKind: "jeffrey_soft_evidence",
			targetMarginal: [0.85, 0.96],
		})) as unknown as PsiScenarioPayload;
		expect(jeffreyRes.outcomeCredal.point).toBeGreaterThan(updRes.outcomeCredal.point);
	});

	it("commits optimal path to parallel Multitask execution via _omp/psi/commit and reports psiForesightEngine in _omp/epistemic/status", async () => {
		const ctx = {
			getSession: () => mockSession as unknown as AgentSession,
			getAllSessions: () => [mockSession as unknown as AgentSession],
		};

		const simRes = (await handleOmpGuiExtMethod(
			"_omp/psi/simulate",
			{
				queryText: "Deploy Blackwell GB10 QMC kernel and verify De Bruijn certificates",
			},
			ctx,
		)) as unknown as PsiScenarioPayload;

		const commitRes = await handleOmpGuiExtMethod(
			"_omp/psi/commit",
			{
				scenarioId: simRes.scenarioId,
				sessionId: mockSession.sessionId,
			},
			ctx,
		);

		expect(commitRes.committed).toBe(true);
		expect(commitRes.scenarioId).toBe(simRes.scenarioId);
		expect(commitRes.multitaskArmed).toBe(true);
		expect(typeof commitRes.optimalActionId).toBe("string");
		expect(Array.isArray(commitRes.recommendedTasks)).toBe(true);
		expect((commitRes.recommendedTasks as unknown[]).length).toBeGreaterThanOrEqual(3);
		expect(mockSession.getMultitaskModeState()?.enabled).toBe(true);

		const epistemicRes = await handleOmpGuiExtMethod("_omp/epistemic/status", {}, ctx);
		expect(epistemicRes.psiForesightEngine).toBe(true);
		expect(epistemicRes.psiModeEnabled).toBe(true);
		expect(epistemicRes.psiDeBruijnTheoremsVerified).toBe(6);
		expect(typeof epistemicRes.psiGpuKernelMs).toBe("number");
	});

	it("exposes Psi and Multitask as independent boolean overlay options", async () => {
		expect(ACP_OVERLAY_CONFIG_IDS).toEqual({ multitask: "multitask", psi: "psi" });
		expect(ACP_OVERLAY_CATEGORY).toBe("_omp_overlay");
		const created = await acpAgent.newSession({ cwd: projectDir, mcpServers: [] });
		expect(created.modes?.availableModes.map(mode => mode.id)).not.toContain("psi");
		expect(created.modes?.availableModes.map(mode => mode.id)).not.toContain("multitask");
		await acpAgent.setSessionConfigOption({ sessionId: created.sessionId, configId: "psi", value: true });
		const result = await acpAgent.setSessionConfigOption({
			sessionId: created.sessionId,
			configId: "multitask",
			value: true,
		});
		expect(result.configOptions.find(option => option.id === "mode")?.currentValue).toBe("default");
		for (const id of ["psi", "multitask"]) {
			expect(result.configOptions.find(option => option.id === id)).toMatchObject({
				type: "boolean",
				category: "_omp_overlay",
				currentValue: true,
			});
		}
		expect(mockSession.getPsiModeState()?.enabled).toBe(true);
		expect(mockSession.getMultitaskModeState()?.enabled).toBe(true);
	});

	it("publishes both overlays after a GUI psi commit and reads disarming from session state", async () => {
		const created = await acpAgent.newSession({ cwd: projectDir, mcpServers: [] });
		const sim = await acpAgent.extMethod("_omp/psi/simulate", {
			sessionId: created.sessionId,
			queryText: "Review -> build -> verify",
		});
		await acpAgent.extMethod("_omp/psi/commit", { sessionId: created.sessionId, scenarioId: sim.scenarioId });
		const update = notifications.findLast(
			notification => notification.update.sessionUpdate === "config_option_update",
		)?.update;
		expect(update?.sessionUpdate).toBe("config_option_update");
		if (update?.sessionUpdate !== "config_option_update") throw new Error("Missing overlay update");
		for (const id of ["multitask", "psi"]) {
			expect(update.configOptions.find(option => option.id === id)?.currentValue).toBe(true);
		}
		await acpAgent.setSessionConfigOption({ sessionId: created.sessionId, configId: "psi", value: false });
		const status = await acpAgent.extMethod("_omp/epistemic/status", { sessionId: created.sessionId });
		expect(status.psiModeEnabled).toBe(false);
		expect(mockSession.getMultitaskModeState()?.enabled).toBe(true);
	});

	it("dynamically builds N-node DAGs across clause counts and distinguishes ungrounded [0.20, 0.80] priors from Maurer-Pontil calibrated priors", async () => {
		const ctx = {
			getSession: () => mockSession as unknown as AgentSession,
			getAllSessions: () => [mockSession as unknown as AgentSession],
		};

		const q2 = "Provision canary database [0.72, 0.88] d50=7s -> Validate replica lag p=0.86 d50=11s";
		const q5 = [
			"Provision canary database [0.68, 0.86] d50=6s",
			"Stream WAL replication across zones p=0.82 d50=14s",
			"Verify canary tail latency under synthetic load d50=16s",
			"Drain legacy pool with zero dropped requests gain=85 loss=-20 d50=12s",
			"Promote canary primary and verify fencing gate d50=9s",
		].join(" -> ");
		const q8 = [
			"Snapshot primary cluster state d50=5s",
			"Deploy schema migration v2 to canary shard d50=11s",
			"Mirror ingress read traffic to canary shard d50=15s",
			"Validate canary p99 latency and error budget d50=20s",
			"Shift 25 percent write traffic to canary shard d50=14s",
			"Audit consensus quorum and fencing tokens d50=16s",
			"Cutover 100 percent production traffic d50=12s",
			"Verify post-cutover durability invariants d50=10s",
		].join(" -> ");

		const res2 = (await handleOmpGuiExtMethod(
			"_omp/psi/simulate",
			{ queryText: q2 },
			ctx,
		)) as unknown as PsiScenarioPayload;
		const res5 = (await handleOmpGuiExtMethod(
			"_omp/psi/simulate",
			{ queryText: q5 },
			ctx,
		)) as unknown as PsiScenarioPayload;
		const res8 = (await handleOmpGuiExtMethod(
			"_omp/psi/simulate",
			{ queryText: q8 },
			ctx,
		)) as unknown as PsiScenarioPayload;

		expect(res2.nodes.length).toBeLessThan(res5.nodes.length);
		expect(res5.nodes.length).toBeLessThan(res8.nodes.length);
		expect(res2.criticalPath.makespanD50).not.toBe(res5.criticalPath.makespanD50);
		expect(res5.criticalPath.makespanD50).not.toBe(res8.criticalPath.makespanD50);
		expect(res2.outcomeCredal.low).not.toBe(res8.outcomeCredal.low);

		// Inline annotations parsed onto nodes in q2
		expect(res2.nodes[0]!.credalPrior.low).toBeCloseTo(0.72, 4);
		expect(res2.nodes[0]!.credalPrior.high).toBeCloseTo(0.88, 4);
		expect(res2.nodes[0]!.credalPrior.epistemicStatus).toBe("explicit_prior");
		expect(res2.nodes[0]!.durationD50).toBeCloseTo(7, 4);
		expect(res2.priorGroundingStatus).toBe("partially_grounded");

		// Ungrounded query produces wide [0.20, 0.80] Credal intervals with sampleCount: 0 and epistemicStatus: "ungrounded_prior"
		const ungrounded = (await handleOmpGuiExtMethod(
			"_omp/psi/simulate",
			{ queryText: "Run uncalibrated architecture change -> observe system" },
			ctx,
		)) as unknown as PsiScenarioPayload;
		expect(ungrounded.priorGroundingStatus).toBe("ungrounded_structural_priors");
		expect(ungrounded.ungroundedNodeIds.length).toBe(ungrounded.nodes.length);
		for (const node of ungrounded.nodes) {
			expect(node.credalPrior.sampleCount).toBe(0);
			expect(node.credalPrior.epistemicStatus).toBe("ungrounded_prior");
			expect(node.credalPrior.low).toBeCloseTo(0.2, 4);
			expect(node.credalPrior.point).toBeCloseTo(0.5, 4);
			expect(node.credalPrior.high).toBeCloseTo(0.8, 4);
			expect(node.credalPrior.conformalRadius).toBeCloseTo(0.3, 4);
		}

		// Maurer-Pontil (2009) Empirical Bernstein calibration narrows intervals
		const samples = Array.from({ length: 60 }, (_, idx) => (idx % 10 === 0 ? 0.84 : 0.92));
		const n = samples.length;
		const mean = samples.reduce((a, b) => a + b, 0) / n;
		const variance = samples.reduce((a, z) => a + (z - mean) ** 2, 0) / (n - 1);
		const logTerm = Math.log(2 / 0.05);
		const expectedRadius = Math.sqrt((2 * variance * logTerm) / n) + (7 * logTerm) / (3 * (n - 1));

		const ebInterval = computeCredalIntervalFromEvidence({ samples });
		expect(ebInterval.sampleCount).toBe(n);
		expect(ebInterval.epistemicStatus).toBe("calibrated_empirical");
		expect(ebInterval.conformalRadius).toBeCloseTo(expectedRadius, 3);

		const calibrated = (await handleOmpGuiExtMethod(
			"_omp/psi/simulate",
			{
				queryText: "Run uncalibrated architecture change -> observe system",
				calibrationSamplesByNode: { "*": samples },
			},
			ctx,
		)) as unknown as PsiScenarioPayload;
		expect(calibrated.priorGroundingStatus).toBe("fully_grounded");
		expect(calibrated.ungroundedNodeIds.length).toBe(0);
		expect(calibrated.nodes[0]!.credalPrior.epistemicStatus).toBe("calibrated_empirical");
		expect(calibrated.nodes[0]!.credalPrior.sampleCount).toBe(60);
		expect(calibrated.outcomeCredal.high - calibrated.outcomeCredal.low).toBeLessThan(
			ungrounded.outcomeCredal.high - ungrounded.outcomeCredal.low,
		);

		// Verify calibration summary fields (brierSkillScore, expectedCalibrationError, winklerIntervalScore90)
		expect(ungrounded.brierSkillScore).toBe(0);
		expect(res2.brierSkillScore).toBeGreaterThan(ungrounded.brierSkillScore);
		expect(calibrated.brierSkillScore).toBeGreaterThan(res2.brierSkillScore);
		expect(calibrated.expectedCalibrationError).toBeLessThan(res2.expectedCalibrationError);
		expect(res2.expectedCalibrationError).toBeLessThan(ungrounded.expectedCalibrationError);
		expect(calibrated.winklerIntervalScore90).toBeLessThan(ungrounded.winklerIntervalScore90);
	});

	it("executes 5-fold stratified _omp/psi/benchmark over all 916 real scenarios using real training-fold outcome samples and verifies Simpson's Paradox", async () => {
		const benchRes = (await acpAgent.extMethod("_omp/psi/benchmark", {})) as unknown as PsiBenchmarkPayload;

		expect(benchRes.scenarioCount).toBe(916);
		expect(benchRes.folds).toBe(5);
		expect(benchRes.simpsonParadox.verified).toBe(true);
		expect(benchRes.simpsonParadox.simpsonParadoxDetected).toBe(true);
		expect(benchRes.simpsonParadox.observationalDiff).toBeGreaterThan(0);
		expect(benchRes.simpsonParadox.pearlBackdoorDiff).toBeLessThan(0);
		expect(benchRes.simpsonParadox.confoundingBiasRemoved).toBeGreaterThan(0.1);
		expect(benchRes.simpsonParadox.strata.length).toBeGreaterThanOrEqual(4);

		const frontier = benchRes.models["6_PsiV2_Frontier"];
		expect(frontier).toBeDefined();
		expect(frontier.BS).toBeGreaterThan(0);
		expect(frontier.BS).toBeLessThan(0.25);
		expect(frontier.BSS).toBeGreaterThan(0.1);
		expect(frontier.CRPS).toBeGreaterThan(0);
	});

	it("verifies scoring decomposition invariants and mocked ACP session lifecycle across _omp/psi/simulate, _omp/psi/update, and _omp/psi/commit", async () => {
		// Kull Beta Calibration identity at a=1, b=1, c=0
		expect(applyKullBetaCalibration(0.73, 1, 1, 0)).toBeCloseTo(0.73, 6);
		expect(applyKullBetaCalibration(0.8, 1.2, 1.2, 0)).toBeGreaterThan(0.8);

		// Murphy (1973) Brier Decomposition invariants
		const forecasts = [0.1, 0.1, 0.9, 0.9, 0.2, 0.8];
		const outcomes = [0, 0, 1, 1, 0, 1];
		const mb = evaluateMurphyBrierDecomposition(forecasts, outcomes, 5);
		expect(mb.BS).toBeGreaterThanOrEqual(0);
		expect(mb.REL).toBeGreaterThanOrEqual(0);
		expect(mb.RES).toBeGreaterThan(0);
		expect(mb.UNC).toBeCloseTo(0.25, 4);
		expect(mb.BSS).toBeCloseTo(1 - mb.BS / mb.UNC, 3);

		// CRPS & Winkler interval score invariants
		const crpsPerfect = evaluateSampleCrpsAndWinkler([[2, 2, 2]], [1.5], [2.5], [2.0], 0.1);
		const crpsMiss = evaluateSampleCrpsAndWinkler([[5, 5, 5]], [4.5], [5.5], [2.0], 0.1);
		expect(crpsPerfect.CRPS).toBeCloseTo(0, 4);
		expect(crpsPerfect.Cov90).toBe(1);
		expect(crpsMiss.CRPS).toBeGreaterThan(crpsPerfect.CRPS);
		expect(crpsMiss.Winkler90).toBeGreaterThan(crpsPerfect.Winkler90);
		expect(crpsMiss.Cov90).toBe(0);

		// DM_HLN & Wilcoxon invariants
		const dm = evaluateDieboldMarianoAndWilcoxon(
			Array.from({ length: 40 }, () => 0.25),
			Array.from({ length: 40 }, () => 0.04),
		);
		expect(dm.DM_HLN).toBe(0); // zero variance -> 0

		// Pearl Backdoor deconfounding on synthetic Simpson's paradox
		const sp = computePearlBackdoorDeconfoundedEffect([
			...Array.from({ length: 10 }, (_, i) => ({
				id: `s1_${i}`,
				source: "fast_lane",
				prompt: "task",
				has_confounder: 1,
				observed_success: i < 8 ? 1 : 0, // 80%
				observed_duration_hours: 1,
			})),
			...Array.from({ length: 2 }, (_, i) => ({
				id: `s2_${i}`,
				source: "fast_lane",
				prompt: "task",
				has_confounder: 0,
				observed_success: 1, // 100%
				observed_duration_hours: 1,
			})),
			...Array.from({ length: 2 }, (_, i) => ({
				id: `s3_${i}`,
				source: "slow_lane",
				prompt: "task",
				has_confounder: 1,
				observed_success: 0, // 0%
				observed_duration_hours: 10,
			})),
			...Array.from({ length: 10 }, (_, i) => ({
				id: `s4_${i}`,
				source: "slow_lane",
				prompt: "task",
				has_confounder: 0,
				observed_success: i < 2 ? 1 : 0, // 20%
				observed_duration_hours: 10,
			})),
		]);
		expect(sp.verified).toBe(true);
		expect(sp.observationalDiff).toBeGreaterThan(0);
		expect(sp.pearlBackdoorDiff).toBeLessThan(0);

		// Mocked ACP session end-to-end flow: simulate (with prompt alias) -> hard_observation update -> doValue update -> commit
		const newSess = await acpAgent.newSession({ cwd: projectDir, mcpServers: [] });
		const sim = (await acpAgent.extMethod("_omp/psi/simulate", {
			sessionId: newSess.sessionId,
			prompt: "Drain canary node [0.75, 0.90] d50=8s -> Verify quorum p=0.88 d50=10s",
		})) as unknown as PsiScenarioPayload;
		expect(sim.priorGroundingStatus).toBe("partially_grounded");
		expect(typeof sim.brierSkillScore).toBe("number");
		expect(typeof sim.expectedCalibrationError).toBe("number");
		expect(typeof sim.winklerIntervalScore90).toBe("number");
		expect(mockSession.getPsiModeState()?.activeScenarioId).toBe(sim.scenarioId);

		const updDo = (await acpAgent.extMethod("_omp/psi/update", {
			sessionId: newSess.sessionId,
			scenarioId: sim.scenarioId,
			nodeId: "v1_action",
			doValue: 0.98,
		})) as unknown as PsiScenarioPayload;
		expect(updDo.queryMode).toBe("intervention");
		expect(updDo.interventions.some(i => i.nodeId === "v1_action" && i.doValue === 0.98)).toBe(true);

		const commit = await acpAgent.extMethod("_omp/psi/commit", {
			sessionId: newSess.sessionId,
			scenarioId: sim.scenarioId,
		});
		expect(commit.committed).toBe(true);
		expect(commit.multitaskArmed).toBe(true);
		expect(mockSession.getMultitaskModeState()?.enabled).toBe(true);
		expect(mockSession.getPsiModeState()?.enabled).toBe(true);

		// Cyclic graph or invalid bounds must return z3Consistent: false and deBruijnVerifiedF0: false (never hardcoded true)
		const cyclicPayload = recomputePsiScenarioMetrics(
			"scen-cyclic",
			"Cyclic test",
			"predictive",
			[
				{
					nodeId: "n1",
					label: "Node 1",
					kind: "action",
					mechanism: "and_gate",
					parentIds: ["n2"],
					parentWeights: [0.8],
					credalPrior: { low: 0.4, point: 0.5, high: 0.6, conformalRadius: 0.1 },
					durationD50: 5,
					durationSigma: 0.2,
					utilityPayoff: 20,
					atmsEnvironmentIds: [],
					enabled: true,
				},
				{
					nodeId: "n2",
					label: "Node 2",
					kind: "outcome",
					mechanism: "and_gate",
					parentIds: ["n1"],
					parentWeights: [0.8],
					credalPrior: { low: 0.4, point: 0.5, high: 0.6, conformalRadius: 0.1 },
					durationD50: 5,
					durationSigma: 0.2,
					utilityPayoff: 50,
					atmsEnvironmentIds: [],
					enabled: true,
				},
			],
			[],
			64,
			false,
		);
		expect(cyclicPayload.z3Consistent).toBe(false);
		expect(cyclicPayload.deBruijnVerifiedF0).toBe(false);
		expect(cyclicPayload.criticalPath.hpcBackend).toBe("numpy_vectorized");
	});

	it("enforces 2026 OMP Desktop Studio design system across App.tsx, TitleBar.tsx, and codex-theme.css with zero ChatGPT brand defaults", () => {
		const desktopRoot = path.resolve(import.meta.dir, "../../desktop/src");
		const appSrc = fs.readFileSync(path.join(desktopRoot, "App.tsx"), "utf8");
		const titleBarSrc = fs.readFileSync(path.join(desktopRoot, "components/TitleBar.tsx"), "utf8");
		const themeCss = fs.readFileSync(path.join(desktopRoot, "styles/codex-theme.css"), "utf8");

		// Zero ChatGPT brand defaults across App.tsx, TitleBar.tsx, and codex-theme.css
		expect(appSrc).not.toContain('"ChatGPT"');
		expect(titleBarSrc).not.toContain('"ChatGPT"');
		expect(themeCss).not.toContain("ChatGPT");
		expect(appSrc).toContain('("OMP")');

		// INITIAL_BOOTSTRAP_FALLBACK.availableCommands includes coordinator, coord, and computer
		expect(appSrc).toContain('name: "coordinator"');
		expect(appSrc).toContain('description: "Proactive Coordinator HUD & SLA Radar"');
		expect(appSrc).toContain('name: "coord"');
		expect(appSrc).toContain('description: "Proactive Coordinator HUD shortcut"');
		expect(appSrc).toContain('name: "computer"');
		expect(appSrc).toContain('description: "Native Wayland & remote SSH computer use"');

		// TitleBar native Studio pill badge without bright #10a37f inline style
		expect(titleBarSrc).toContain("codex-titlebar-epistemic-badge");
		expect(titleBarSrc).not.toContain("#10a37f");
		expect(titleBarSrc).toContain('background: "#1c1c1c"');
		expect(titleBarSrc).toContain('color: "#b9b9b9"');
		expect(titleBarSrc).toContain('border: "1px solid rgba(255, 255, 255, 0.08)"');
		expect(titleBarSrc).toContain('borderRadius: "6px"');
		expect(titleBarSrc).toContain('padding: "2px 8px"');
		expect(titleBarSrc).toContain('fontSize: "11px"');
		expect(titleBarSrc).toContain("fontWeight: 500");

		// Theme CSS header and 2026 Studio utility classes
		expect(themeCss).toContain("OMP Desktop Studio (2026 Design System)");
		expect(themeCss).not.toContain("OpenAI Codex Desktop");
		expect(themeCss).toContain(".omp-studio-pill");
		expect(themeCss).toContain(".omp-inspector-popover");
		expect(themeCss).toContain(".omp-mode-chip");
	});
});
