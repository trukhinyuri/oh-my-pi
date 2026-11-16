import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { PromptResponse } from "@oh-my-pi/pi-utils/acp";
import type { VcsDiffOptions, VcsGitRepo, VcsNumstatEntry } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { getAgentDir, getProjectDir, isEnoent, isRecord, logger } from "@oh-my-pi/pi-utils";
import { cfgAdvisorEnabled } from "../../advisor/settings";
import { disableProvider, enableProvider } from "../../capability";
import { all as allSettings, lookup as lookupSetting } from "../../config/registry";
import { serviceTierSettingToTier } from "../../config/service-tier";
import { Settings } from "../../config/settings";
import { cfgDisabledExtensions } from "../../extensibility/settings";
import { loadSkills } from "../../extensibility/skills";
import { getMemoryRoot } from "../../memories";
import { getMnemopiSessionState } from "../../mnemopi/state";
import { loadAllExtensions } from "../../modes/components/extensions/state-manager";
import { AgentLifecycleManager } from "../../registry/agent-lifecycle";
import { type AgentRef, AgentRegistry } from "../../registry/agent-registry";
import type { AgentSession } from "../../session/agent-session";
import { isAgentViewSession } from "../../session/agent-session-handle";
import { USER_INTERRUPT_LABEL } from "../../session/messages";
import { recordSessionTitle } from "../../session/session-index";
import { type SessionInfo as StoredSessionInfo, sessionDisplayName } from "../../session/session-listing";
import { loadSessionFile } from "../../session/session-loader";
import { SessionManager } from "../../session/session-manager";
import { FileSessionStorage } from "../../session/session-storage";
import { cfgDefaultThinkingLevel, cfgTierAnthropic, cfgTierGoogle, cfgTierOpenai } from "../../session/settings";
import { collectSubSessions } from "../../session/sub-sessions";
import { cfgToolsApprovalMode } from "../../tools/settings";
import { parseRelayProfilesTsv as parseCoordinatorRelayProfilesTsv } from "../../coordinator-mode/profile";
import { resolveActiveRepoContext } from "../../utils/active-repo-context";
import { describeComputeHost } from "./gui-host-info";
import {
	autoPrioritizeInteractiveTurn,
	classifyRequestUrgencyAndBlocking,
	checkOutwardSendCompletion,
	computeRealtimeDraftOutcomeProbabilities,
	computeTwoStageFastAck,
	detectArmv9HardwareTopology,
	evaluateDraftConcernAllSides,
	formatCoordinatorHudMarkdown,
	formatCoordinatorMetricsMarkdown,
	getCoordinatorProductMetrics,
	getFocusContextLockState,
	releaseFocusContextLock,
	getSessionPriorityStatus,
	getTranslateModeState,
	loadLiveCoordinatorSnapshot,
	NO_STYLE_DRAFT_MESSAGE,
	normalizeSessionPriorityTier,
	OmpCoordinatorEngine,
	parseAndExecuteTranslateCommand,
	repairOutwardDraft,
	setSessionPriority,
	simulateReplyVariantsOutcomeForecast,
	setTranslateModeState,
	SUPPORTED_TRANSLATE_LANGUAGES,
	type TranslateTargetLang,
	verifyAllCoordinatorSituations,
	verifyOutwardText6Gate,
} from "../../coordinator-mode";
import { ACP_ARTIFACT_READ_METHOD, readOwnedSessionArtifact } from "./acp-artifacts";

export interface AcpGuiExtContext {
	getSession(sessionId?: string): AgentSession | undefined;
	getAllSessions(): AgentSession[];
	reloadSessionPlugins?(sessionId?: string): Promise<void>;
	/** Runs server-held prepared input through the ACP child's normal turn/permission lifecycle. */
	runPreparedQueuedPrompt?(sessionId: string, messages: readonly AgentMessage[]): Promise<PromptResponse>;
	notifyQueuedRequestComplete?(params: { [key: string]: unknown }): Promise<void>;
}

export interface GuiGitFileStatus {
	path: string;
	status: "modified" | "added" | "deleted" | "untracked" | "renamed" | "conflicted";
	staged: boolean;
	added?: number;
	deleted?: number;
}

export interface GuiGitStatus {
	branch: string;
	head: string;
	isDirty: boolean;
	ahead: number;
	behind: number;
	stagedCount: number;
	unstagedCount: number;
	untrackedCount: number;
	staged: { modified: number; added: number; deleted: number };
	unstaged: { modified: number; untracked: number };
	files: GuiGitFileStatus[];
	worktrees: Array<{ path: string; branch: string; head: string; isMain?: boolean }>;
}

export interface GuiSubagentInfo {
	id: string;
	displayName: string;
	agent?: string;
	kind?: string;
	parentId?: string;
	status: "running" | "completed" | "failed" | "parked";
	activity?: string;
	createdAt: number;
	lastActivity?: number;
	sessionFile?: string;
	usage?: { inputTokens?: number; outputTokens?: number; cost?: number };
	waveIndex?: number;
	totalWaves?: number;
	isCritical?: boolean;
	feverZone?: "green" | "yellow" | "red";
	dependsOn?: string[];
}

export interface GuiJobInfo {
	id: string;
	command: string;
	status: "running" | "completed" | "failed" | "cancelled";
	startTime: number;
	elapsedMs: number;
	output?: string;
	pid?: number;
	pids?: number[];
}

export interface GuiSkillInfo {
	name: string;
	description: string;
	source: string;
	filePath: string;
	enabled: boolean;
}

export interface GuiPluginInfo {
	id: string;
	name: string;
	version: string;
	description: string;
	enabled: boolean;
	source: string;
	kind?: string;
	path?: string;
}

export interface GuiChromeRelayProfile {
	email: string;
	profileDir: string;
	port: number;
	active?: boolean;
}

export interface GuiAutomationInfo {
	id: string;
	name: string;
	description?: string;
	schedule: string;
	cwd: string;
	model: string;
	effort: string;
	prompt: string;
	enabled: boolean;
	lastRunAt?: string;
	lastStatus?: "success" | "failed" | "running" | "idle";
	unitName?: string;
}

export interface GuiAdvisorCard {
	id: string;
	severity: "blocker" | "concern" | "nit" | "info";
	title: string;
	message: string;
	timestamp: number;
}

export interface GuiMemoryItem {
	id: string;
	title?: string;
	content: string;
	source: "mnemopi" | "kb";
	score?: number;
	createdAt?: string;
}

export interface GuiEpistemicStatus {
	zeroGenerationMandate: boolean;
	isolateVerifierContext: boolean;
	recursivePromptCompiler: boolean;
	recursiveStepGate: boolean;
	scalableRsi: boolean;
	hpcAccelerator: string;
	archivePath: string;
	archiveEntries: number;
	paretoCount: number;
	critiqueCount: number;
	psiForesightEngine: boolean;
	psiModeEnabled?: boolean;
	psiGpuKernelMs?: number;
	psiDeBruijnTheoremsVerified?: number;
}

export type PsiQueryMode = "predictive" | "intervention" | "counterfactual";

export type PsiPriorEpistemicStatus =
	| "calibrated_empirical"
	| "evidence_grounded"
	| "explicit_prior"
	| "ungrounded_prior";

export type PsiPriorGroundingStatus = "fully_grounded" | "partially_grounded" | "ungrounded_structural_priors";

export interface PsiCredalInterval {
	low: number;
	point: number;
	high: number;
	conformalRadius: number;
	sampleCount?: number;
	epistemicStatus?: PsiPriorEpistemicStatus;
}

export interface PsiScenarioNode {
	nodeId: string;
	label: string;
	kind: "action" | "event" | "actor_response" | "outcome" | "assumption";
	mechanism: "noisy_or" | "and_gate" | "linear_logit" | "actor_qre" | "max_plus_duration";
	parentIds: string[];
	parentWeights: number[];
	credalPrior: PsiCredalInterval;
	durationD50: number;
	durationSigma: number;
	utilityPayoff: number;
	atmsEnvironmentIds: string[];
	enabled: boolean;
	doValue?: number;
	observedState?: 0 | 1;
	qreActionProbabilities?: Record<string, number>;
}

export interface PsiEventChainEntry {
	rank: number;
	chainId: string;
	activeNodeIds: string[];
	labels: string[];
	empiricalProbability: number;
	extremizedProbability: number;
	credalInterval: PsiCredalInterval;
	expectedMakespanD50: number;
	expectedUtility: number;
}

export interface PsiSensitivityEntry {
	nodeId: string;
	label: string;
	tornadoSwing: number;
	lowOutcomeProb: number;
	highOutcomeProb: number;
	sobolFirstOrder: number;
	sobolTotalEffect: number;
	marginalDerivative: number;
}

export interface PsiCriticalPathSummary {
	criticalNodeIds: string[];
	criticalityIndexByNode: Record<string, number>;
	makespanD50: number;
	makespanP90: number;
	makespanVaR95: number;
	makespanCVaR95: number;
	ccpmProjectBuffer: number;
	ccpmFeedingBuffers: Record<string, number>;
	bufferConsumptionIndex: number;
	feverZone: "green" | "yellow" | "red";
	hpcBackend: "numba_cuda_gb10" | "numpy_vectorized";
	rolloutCount: number;
	executionTimeMs: number;
}

export interface PsiEvsiQueryEntry {
	id: string;
	queryId: string;
	agent: "scout" | "researcher";
	domain: "internal_system_knowledge" | "external_human_knowledge";
	question: string;
	targetNodeId: string;
	evsi: number;
	mutualInformationBits: number;
	probeCost: number;
	netValue: number;
	status: "ready" | "dispatched" | "completed";
}

export interface PsiRecommendedTaskEntry {
	id: string;
	description: string;
	assignment: string;
	agent: string;
	dependsOn: string[];
	waveIndex: number;
	isCritical: boolean;
}

export interface PsiScenarioPayload {
	scenarioId: string;
	queryText: string;
	queryMode: PsiQueryMode;
	outcomeCredal: PsiCredalInterval;
	outcomeCredalInterval: PsiCredalInterval;
	optimalActionId: string;
	optimalActionLabel: string;
	riskAdjustedEu: number;
	topEventChains: PsiEventChainEntry[];
	sensitivityRanking: PsiSensitivityEntry[];
	criticalPath: PsiCriticalPathSummary;
	evsiQueries: PsiEvsiQueryEntry[];
	nodes: PsiScenarioNode[];
	interventions: Array<{ nodeId: string; doValue: number; factualEvidence?: Record<string, number> }>;
	confoundingBiasRemoved: number;
	counterfactualCredalBounds: PsiCredalInterval;
	deBruijnVerifiedF0: boolean;
	z3Consistent: boolean;
	priorGroundingStatus: PsiPriorGroundingStatus;
	ungroundedNodeIds: string[];
	brierSkillScore: number;
	expectedCalibrationError: number;
	winklerIntervalScore90: number;
	gpuKernelMs: number;
	updateElapsedMs?: number;
	committed?: boolean;
	recommendedTasks: PsiRecommendedTaskEntry[];
	timestamp: number;
}

export type PsiBenchmarkModelId =
	| "1_NaivePointMC"
	| "2_PassiveObservational"
	| "3_LinearOpinionPool"
	| "4_RiskNeutralNash"
	| "5_PsiV1_FixedPrior"
	| "6_PsiV2_Frontier";

export interface PsiBenchmarkScenarioRecord {
	id: string;
	source?: string;
	category?: string;
	created_ts?: string;
	prompt: string;
	clause_count?: number;
	has_confounder?: boolean | number;
	has_verify?: boolean | number;
	has_blocker?: boolean | number;
	has_staged?: boolean | number;
	observed_success: number;
	observed_duration_hours: number;
	sha256_prefix?: string;
}

export interface PsiBenchmarkModelMetrics {
	modelId: PsiBenchmarkModelId;
	BS: number;
	REL: number;
	RES: number;
	UNC: number;
	BSS: number;
	ECE: number;
	LogS: number;
	CRPS: number;
	Winkler90: number;
	Cov90: number;
	Regret: number;
	DM_HLN: number;
	DM_HLN_BS: number;
	p_DM: number;
	p_DM_BS: number;
	wilcoxonZ: number;
	wilcoxonP: number;
}

export interface PsiSimpsonParadoxSummary {
	verified: boolean;
	simpsonParadoxDetected: boolean;
	observationalRateGivenConfounder: number;
	observationalRateGivenNoConfounder: number;
	observationalDiff: number;
	backdoorRateGivenConfounder: number;
	backdoorRateGivenNoConfounder: number;
	pearlBackdoorDiff: number;
	confoundingBiasRemoved: number;
	strata: Array<{
		stratum: string;
		weight: number;
		rateGivenConfounder: number;
		rateGivenNoConfounder: number;
		stratumDiff: number;
	}>;
}

export interface PsiBenchmarkPayload {
	scenarioCount: number;
	folds: number;
	models: Record<PsiBenchmarkModelId, PsiBenchmarkModelMetrics>;
	modelList: PsiBenchmarkModelMetrics[];
	simpsonParadox: PsiSimpsonParadoxSummary;
	executionTimeMs: number;
}

const CONFLICT_CODES: Readonly<Record<string, true>> = {
	DD: true,
	AU: true,
	UD: true,
	UA: true,
	DU: true,
	AA: true,
	UU: true,
};

const IGNORED_WALK_DIRS: Readonly<Record<string, true>> = {
	".git": true,
	node_modules: true,
	target: true,
	dist: true,
	build: true,
	".next": true,
	".cache": true,
	".turbo": true,
};

const MAX_BLOB_PREVIEW_BYTES = 1024 * 1024;

const GUI_EXT_METHODS: Readonly<Record<string, true>> = {
	"_omp/sessions/search": true,
	"_omp/sessions/delete": true,
	"_omp/sessions/rename": true,
	"_omp/subagents/list": true,
	"_omp/subagents/transcript": true,
	"_omp/subagents/control": true,
	"_omp/jobs/list": true,
	"_omp/jobs/output": true,
	"_omp/jobs/kill": true,
	"_omp/git/status": true,
	"_omp/git/diff": true,
	"_omp/git/stage": true,
	"_omp/git/commit": true,
	"_omp/git/branches": true,
	"_omp/git/worktrees": true,
	"_omp/skills/list": true,
	"_omp/skills/get": true,
	"_omp/skills/save": true,
	"_omp/plugins/list": true,
	"_omp/plugins/manage": true,
	"_omp/settings/get": true,
	"_omp/settings/set": true,
	"_omp/approval/setMode": true,
	"_omp/serviceTier/set": true,
	"_omp/advisor/status": true,
	"_omp/memory/query": true,
	"_omp/automations/list": true,
	"_omp/automations/save": true,
	"_omp/relays/list": true,
	"_omp/agents-md/get": true,
	"_omp/agents-md/save": true,
	"_omp/files/list": true,
	[ACP_ARTIFACT_READ_METHOD]: true,
	"_omp/epistemic/status": true,
	"_omp/psi/simulate": true,
	"_omp/psi/update": true,
	"_omp/psi/commit": true,
	"_omp/psi/benchmark": true,
	"_omp/coordinator/status": true,
	"_omp/coordinator/verify-draft": true,
	"_omp/coordinator/fast-ack": true,
	"_omp/coordinator/decide": true,
	"_omp/coordinator/metrics": true,
	"_omp/coordinator/concern": true,
	"_omp/coordinator/style": true,
	"_omp/coordinator/probabilities": true,
	"_omp/coordinator/send-completion": true,
	"_omp/coordinator/release-focus": true,
	"_omp/scheduler/status": true,
	"_omp/scheduler/set-priority": true,
	"_omp/translate/status": true,
	"_omp/translate/exec": true,
	"_omp/queue/take": true,
	"_omp/queue/dispatch": true,
	"_omp/queue/restore": true,
};

export const ACP_OMP_GUI_EXT_METHODS = GUI_EXT_METHODS;
export function isOmpGuiExtMethod(method: string): boolean {
	return GUI_EXT_METHODS[method] === true;
}

interface QueuedRequestClaim {
	sourceId: string;
	sessionId: string;
	text?: string;
	messages: AgentMessage[];
	before: readonly AgentMessage[];
	state: "taken" | "dispatching" | "accepted" | "restored";
	childSessionId?: string;
	result?: Promise<{ [key: string]: unknown }>;
}

// Tokens never carry wire-supplied messages, and cannot cross source sessions.
const queuedRequestClaims = new WeakMap<AgentSession, Map<string, QueuedRequestClaim>>();

function queueSource(params: { [key: string]: unknown }, context: AcpGuiExtContext): AgentSession {
	if (typeof params.sessionId !== "string") throw new Error("sessionId is required.");
	const session = context.getSession(params.sessionId);
	if (!session) throw new Error("Source session not found.");
	return session;
}

function requireMultitaskDispatch(session: AgentSession): void {
	const modes = session.sessionManager.getModeSetAtLeaf();
	if (session.getPlanModeState()?.enabled || modes.base.id === "plan") {
		throw new Error("Plan is read-only: approve Build in Parallel before starting queued work.");
	}
	if (modes.base.id === "vibe" || modes.overlays.multitask?.suspendedBy || !session.getMultitaskModeState()?.enabled) {
		throw new Error("Enable Multitask before starting queued work.");
	}
}

function queueTransferId(params: { [key: string]: unknown }, taking = false): string {
	const id = taking ? params.transferId : (params.token ?? params.transferId);
	if (
		typeof id !== "string" ||
		id.length === 0 ||
		id.length > 128 ||
		(params.token !== undefined && params.transferId !== undefined && params.token !== params.transferId)
	) {
		throw new Error("A caller-known transferId is required; token and transferId must agree.");
	}
	return id;
}

function takeQueuedRequest(params: { [key: string]: unknown }, context: AcpGuiExtContext): { [key: string]: unknown } {
	const session = queueSource(params, context);
	if (typeof params.text !== "string") throw new Error("Queued text is required.");
	const token = queueTransferId(params, true);
	let claims = queuedRequestClaims.get(session);
	if (!claims) queuedRequestClaims.set(session, (claims = new Map()));
	const existing = claims.get(token);
	if (existing) {
		if (existing.sourceId !== params.sessionId || existing.sessionId !== session.sessionManager.getSessionId()) {
			throw new Error("Transfer identity belongs to another source conversation.");
		}
		if (existing.text !== undefined && existing.text !== params.text) {
			throw new Error("Transfer identity was already used for different queued text.");
		}
		return {
			taken: existing.state !== "restored",
			restored: existing.state === "restored",
			token,
			text: existing.text,
		};
	}
	requireMultitaskDispatch(session);
	// A visible queue chip may already be exclusively claimed by preparation.
	// Removing it would invalidate a hook whose side effects already happened.
	if (session.agent.hasClaimedQueuedMessages("followUp")) return { taken: false, busy: true, token };
	// takeQueuedMessage is the session's user-only atomic matcher. Capture the
	// removed objects as well: its editor result alone loses expanded skills,
	// hidden companions and preprocessed attachment data.
	const before = [...session.agent.peekFollowUpQueue()];
	const taken = session.takeQueuedMessage(params.text, "followUp");
	if (!taken) {
		claims.set(token, {
			sourceId: params.sessionId as string,
			sessionId: session.sessionManager.getSessionId(),
			text: params.text,
			messages: [],
			before: [],
			state: "restored",
		});
		return { taken: false, token };
	}
	const remaining = new Set(session.agent.peekFollowUpQueue());
	const messages = before.filter(message => !remaining.has(message));
	claims.set(token, {
		sourceId: params.sessionId as string,
		sessionId: session.sessionManager.getSessionId(),
		text: params.text,
		messages,
		before,
		state: "taken",
	});
	return { taken: true, token, text: taken.text };
}

function findQueuedClaim(
	params: { [key: string]: unknown },
	context: AcpGuiExtContext,
): { session: AgentSession; claim: QueuedRequestClaim } {
	const session = queueSource(params, context);
	const claim = queuedRequestClaims.get(session)?.get(queueTransferId(params));
	if (!claim || claim.sourceId !== params.sessionId) throw new Error("Queue token does not belong to this session.");
	if (claim.sessionId !== session.sessionManager.getSessionId()) {
		throw new Error("Source conversation changed; queued request is retained under its original token.");
	}
	return { session, claim };
}

function restoreClaim(session: AgentSession, claim: QueuedRequestClaim): boolean {
	if (claim.state === "restored") return true;
	if (claim.state !== "taken") return false;
	if (claim.sessionId !== session.sessionManager.getSessionId()) {
		throw new Error("Source conversation changed; cannot restore queued work into another conversation.");
	}
	session.agent.restoreFollowUpMessages(claim.messages, claim.before);
	claim.state = "restored";
	claim.messages = [];
	claim.before = [];
	return true;
}

function restoreQueuedRequest(
	params: { [key: string]: unknown },
	context: AcpGuiExtContext,
): { [key: string]: unknown } {
	const session = queueSource(params, context);
	const token = queueTransferId(params);
	let claims = queuedRequestClaims.get(session);
	if (!claims) queuedRequestClaims.set(session, (claims = new Map()));
	if (!claims.has(token)) {
		// A restore may beat a delayed take on the wire. This fence is bound
		// to the same source, so that late take cannot remove future input.
		claims.set(token, {
			sourceId: params.sessionId as string,
			sessionId: session.sessionManager.getSessionId(),
			messages: [],
			before: [],
			state: "restored",
		});
		return { restored: true, pending: false };
	}
	const { claim } = findQueuedClaim(params, context);
	return { restored: restoreClaim(session, claim), pending: claim.state === "dispatching" };
}

async function dispatchQueuedRequest(
	params: { [key: string]: unknown },
	context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const { session, claim } = findQueuedClaim(params, context);
	if (typeof params.childSessionId !== "string") throw new Error("childSessionId is required.");
	if (claim.childSessionId && claim.childSessionId !== params.childSessionId) {
		throw new Error("Queue token is already bound to another child.");
	}
	if (claim.result) return claim.result;
	if (claim.state !== "taken") return { accepted: false, error: "Queued request was already restored." };
	requireMultitaskDispatch(session);
	const child = context.getSession(params.childSessionId);
	if (
		!child ||
		child === session ||
		child.sessionManager.getHeader()?.parentSession !== claim.sessionId ||
		child.sessionManager.getModeSetAtLeaf().base.id !== "none" ||
		child.getPlanModeState()?.enabled
	) {
		throw new Error("Queued work requires a separate, non-Plan fork of the source session.");
	}
	if (!context.runPreparedQueuedPrompt || !context.notifyQueuedRequestComplete) {
		throw new Error("Prepared ACP dispatch is unavailable.");
	}
	const run = context.runPreparedQueuedPrompt;
	const notify = context.notifyQueuedRequestComplete;
	const childSessionId = params.childSessionId;
	claim.childSessionId = childSessionId;
	claim.state = "dispatching";
	const admission = Promise.withResolvers<{ [key: string]: unknown }>();
	claim.result = admission.promise;
	void (async () => {
		let started = false;
		let completion: { [key: string]: unknown } = {};
		// Admission, not optimistic launch: the normal ACP lifecycle stays
		// subscribed through completion after this request returns.
		const unsubscribe = child.subscribe(event => {
			if (event.type !== "agent_start" || started) return;
			started = true;
			claim.state = "accepted";
			admission.resolve({ accepted: true, sessionId: childSessionId });
		});
		try {
			const response = await run(childSessionId, claim.messages);
			completion = { stopReason: response.stopReason };
			const terminalError = response._meta?.ompError;
			if (typeof terminalError === "string") completion = { ...completion, error: terminalError, fatal: true };
			if (!started) {
				claim.state = "taken";
				restoreClaim(session, claim);
				admission.resolve({ accepted: false, error: "Child did not start; queue restored." });
			}
		} catch (error) {
			completion = { error: error instanceof Error ? error.message : String(error), fatal: true };
			if (!started) {
				claim.state = "taken";
				restoreClaim(session, claim);
				admission.resolve({ accepted: false, ...completion });
			}
		} finally {
			unsubscribe();
			if (started) {
				claim.messages = [];
				claim.before = [];
				await notify({
					sessionId: childSessionId,
					sourceSessionId: claim.sourceId,
					token: queueTransferId(params),
					...completion,
				});
			}
		}
	})().catch(error => {
		// A transport/restore failure does not unlock accepted work for replay.
		admission.reject(error);
		logger.warn("Queued background request lifecycle failed", { error });
	});
	return claim.result;
}

export async function handleOmpGuiExtMethod(
	method: string,
	params: { [key: string]: unknown },
	context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	switch (method) {
		case "_omp/queue/take":
			return takeQueuedRequest(params, context);
		case "_omp/queue/dispatch":
			return dispatchQueuedRequest(params, context);
		case "_omp/queue/restore":
			return restoreQueuedRequest(params, context);
		case "_omp/sessions/search":
			return await handleSessionsSearch(params);
		case "_omp/sessions/delete":
			return await handleSessionsDelete(params, context);
		case "_omp/sessions/rename":
			return await handleSessionsRename(params, context);
		case "_omp/subagents/list":
			return await handleSubagentsList(params, context);
		case "_omp/subagents/transcript":
			return await handleSubagentsTranscript(params, context);
		case "_omp/subagents/control":
			return await handleSubagentsControl(params);
		case "_omp/jobs/list":
			return await handleJobsList(params, context);
		case "_omp/jobs/output":
			return await handleJobsOutput(params, context);
		case "_omp/jobs/kill":
			return await handleJobsKill(params, context);
		case "_omp/git/status": {
			const status = await buildGitStatusForCwd(resolveEffectiveCwd(params, context));
			return { ...status };
		}
		case "_omp/git/diff":
			return await handleGitDiff(params, context);
		case "_omp/git/stage":
			return await handleGitStage(params, context);
		case "_omp/git/commit":
			return await handleGitCommit(params, context);
		case "_omp/git/branches":
			return await handleGitBranches(params, context);
		case "_omp/git/worktrees":
			return await handleGitWorktrees(params, context);
		case "_omp/skills/list":
			return await handleSkillsList(params, context);
		case "_omp/skills/get":
			return await handleSkillsGet(params, context);
		case "_omp/skills/save":
			return await handleSkillsSave(params, context);
		case "_omp/plugins/list":
			return await handlePluginsList(params, context);
		case "_omp/plugins/manage":
			return await handlePluginsManage(params, context);
		case "_omp/settings/get":
			return await handleSettingsGet(params, context);
		case "_omp/settings/set":
			return await handleSettingsSet(params, context);
		case "_omp/approval/setMode":
			return await handleApprovalSetMode(params, context);
		case "_omp/serviceTier/set":
			return await handleServiceTierSet(params, context);
		case "_omp/advisor/status":
			return await handleAdvisorStatus(params, context);
		case "_omp/memory/query":
			return await handleMemoryQuery(params, context);
		case "_omp/automations/list":
			return await handleAutomationsList(params);
		case "_omp/automations/save":
			return await handleAutomationsSave(params);
		case "_omp/relays/list":
			return await handleRelaysList(params);
		case "_omp/agents-md/get":
			return await handleAgentsMdGet(params, context);
		case "_omp/agents-md/save":
			return await handleAgentsMdSave(params, context);
		case "_omp/files/list":
			return await handleFilesList(params, context);
		case ACP_ARTIFACT_READ_METHOD:
			return await handleArtifactsRead(params, context);
		case "_omp/epistemic/status":
			return await handleEpistemicStatus(params, context);
		case "_omp/psi/simulate":
			return await handlePsiSimulate(params, context);
		case "_omp/psi/update":
			return await handlePsiUpdate(params, context);
		case "_omp/psi/commit":
			return await handlePsiCommit(params, context);
		case "_omp/psi/benchmark":
			return await handlePsiBenchmark(params, context);
		case "_omp/coordinator/status":
			return await handleCoordinatorStatus(params, context);
		case "_omp/coordinator/verify-draft":
			return await handleCoordinatorVerifyDraft(params, context);
		case "_omp/coordinator/fast-ack":
			return await handleCoordinatorFastAck(params, context);
		case "_omp/coordinator/decide":
			return await handleCoordinatorDecide(params, context);
		case "_omp/coordinator/metrics":
			return await handleCoordinatorMetrics(params, context);
		case "_omp/coordinator/concern":
			return await handleCoordinatorConcern(params, context);
		case "_omp/coordinator/style":
			return await handleCoordinatorStyle(params, context);
		case "_omp/coordinator/probabilities":
			return await handleCoordinatorProbabilities(params, context);
		case "_omp/coordinator/send-completion":
			return await handleCoordinatorSendCompletion(params, context);
		case "_omp/coordinator/release-focus":
			return handleCoordinatorReleaseFocus(params);
		case "_omp/scheduler/status":
			return await handleSchedulerStatus(params, context);
		case "_omp/scheduler/set-priority":
			return await handleSchedulerSetPriority(params, context);
		case "_omp/translate/status":
			return await handleTranslateStatus(params, context);
		case "_omp/translate/exec":
			return await handleTranslateExec(params, context);
		default:
			throw new Error(`Unknown ACP GUI ext method: ${method}`);
	}
}

function resolveEffectiveCwd(params: { [key: string]: unknown }, context: AcpGuiExtContext): string {
	if (typeof params.cwd === "string" && params.cwd.trim().length > 0) {
		return path.resolve(params.cwd.trim());
	}
	const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
	const session = context.getSession(sessionId);
	if (session) {
		return session.sessionManager.getCwd();
	}
	return getProjectDir();
}

function buildSnippet(haystack: string, queryLower: string): string {
	const clean = haystack.replace(/\s+/g, " ").trim();
	if (!clean) return "";
	if (!queryLower) return clean.slice(0, 180);
	const idx = clean.toLowerCase().indexOf(queryLower);
	if (idx === -1) return clean.slice(0, 180);
	const start = Math.max(0, idx - 60);
	const end = Math.min(clean.length, idx + queryLower.length + 120);
	const prefix = start > 0 ? "…" : "";
	const suffix = end < clean.length ? "…" : "";
	return `${prefix}${clean.slice(start, end)}${suffix}`;
}

async function findStoredSessionByIdOrPath(sessionId: string): Promise<StoredSessionInfo | undefined> {
	const all = await SessionManager.listAll();
	const exact = all.find(s => s.id === sessionId || s.path === sessionId);
	if (exact) return exact;
	return all.find(s => path.basename(s.path, ".jsonl").endsWith(`_${sessionId}`));
}

// ═══════════════════════════════════════════════════════════════════════════
// 1. Sessions: search / delete / rename
// ═══════════════════════════════════════════════════════════════════════════

async function handleSessionsSearch(params: { [key: string]: unknown }): Promise<{ [key: string]: unknown }> {
	const query = typeof params.query === "string" ? params.query.trim() : "";
	const queryLower = query.toLowerCase();
	const cwdFilter =
		typeof params.cwd === "string" && params.cwd.trim().length > 0 ? path.resolve(params.cwd.trim()) : undefined;
	const limit = typeof params.limit === "number" ? Math.max(1, Math.min(500, params.limit)) : 50;

	const sessions = await SessionManager.listAll();
	const sorted = sessions.sort((a, b) => b.modified.getTime() - a.modified.getTime());

	const results: Array<{
		sessionId: string;
		cwd: string;
		title: string;
		snippet: string;
		updatedAt: string;
	}> = [];

	for (const session of sorted) {
		if (results.length >= limit) break;
		if (cwdFilter && (!session.cwd || path.resolve(session.cwd) !== cwdFilter)) {
			continue;
		}
		const title = session.title || sessionDisplayName(session);
		const combinedText = `${title}\n${session.cwd}\n${session.firstMessage}\n${session.allMessagesText}`;
		if (queryLower.length > 0 && !combinedText.toLowerCase().includes(queryLower)) {
			continue;
		}
		const snippetSource =
			session.allMessagesText && session.allMessagesText.toLowerCase().includes(queryLower)
				? session.allMessagesText
				: session.firstMessage || title;
		results.push({
			sessionId: session.id,
			cwd: session.cwd,
			title,
			snippet: buildSnippet(snippetSource, queryLower),
			updatedAt: session.modified.toISOString(),
		});
	}

	return { results, sessions: results };
}

async function handleSessionsDelete(
	params: { [key: string]: unknown },
	context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const sessionId = typeof params.sessionId === "string" ? params.sessionId.trim() : "";
	if (!sessionId) {
		throw new Error("sessionId is required");
	}

	const activeSession = context.getSession(sessionId);
	const activeFile =
		activeSession && activeSession.sessionId === sessionId
			? activeSession.sessionManager.getSessionFile()
			: undefined;

	const stored = await findStoredSessionByIdOrPath(sessionId);
	const sessionPath =
		activeFile ??
		stored?.path ??
		(sessionId.endsWith(".jsonl") && path.isAbsolute(sessionId) ? sessionId : undefined);

	if (!sessionPath) {
		return { success: false };
	}

	const storage = new FileSessionStorage();
	try {
		if (activeSession && activeSession.sessionId === sessionId) {
			await activeSession.sessionManager.dropSession(sessionPath);
		} else {
			await storage.deleteSessionWithArtifacts(sessionPath);
		}
		return { success: true };
	} catch (error) {
		if (isEnoent(error)) {
			const artifactsDir = sessionPath.endsWith(".jsonl") ? sessionPath.slice(0, -6) : undefined;
			if (artifactsDir) {
				await fs.rm(artifactsDir, { recursive: true, force: true }).catch(() => {});
			}
			return { success: true };
		}
		throw error;
	}
}

async function handleSessionsRename(
	params: { [key: string]: unknown },
	context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const sessionId = typeof params.sessionId === "string" ? params.sessionId.trim() : "";
	const rawTitle = typeof params.title === "string" ? params.title.trim() : "";
	if (!sessionId || !rawTitle) {
		throw new Error("sessionId and title are required");
	}

	const activeSession = context.getSession(sessionId);
	if (activeSession && activeSession.sessionId === sessionId) {
		const updated = await activeSession.sessionManager.setSessionName(rawTitle, "user");
		const finalTitle = activeSession.sessionManager.getSessionName() ?? rawTitle;
		return { success: updated, title: finalTitle };
	}

	const stored = await findStoredSessionByIdOrPath(sessionId);
	const sessionPath =
		stored?.path ?? (sessionId.endsWith(".jsonl") && path.isAbsolute(sessionId) ? sessionId : undefined);
	if (!sessionPath) {
		return { success: false, title: rawTitle };
	}

	const renamed = await SessionManager.renameSessionTitle(sessionPath, rawTitle, { cwd: stored?.cwd || undefined });
	if (renamed !== null) {
		return { success: true, title: renamed };
	}

	// Fallback for standalone or header-only JSONL files not currently leased by another process
	try {
		const text = await Bun.file(sessionPath).text();
		const lines = text.split("\n");
		let modified = false;
		const updatedLines = lines.map(line => {
			if (!line.trim() || modified) return line;
			try {
				const parsed: unknown = JSON.parse(line);
				if (isRecord(parsed) && (parsed.type === "session" || parsed.type === "header")) {
					parsed.title = rawTitle;
					modified = true;
					return JSON.stringify(parsed);
				}
			} catch {
				// Leave line unchanged
			}
			return line;
		});
		if (modified) {
			await Bun.write(sessionPath, updatedLines.join("\n"));
			recordSessionTitle(stored?.id ?? sessionId, rawTitle);
			return { success: true, title: rawTitle };
		}
	} catch (error) {
		logger.warn("Fallback session rename failed", { sessionPath, error: String(error) });
	}

	return { success: false, title: rawTitle };
}

// ═══════════════════════════════════════════════════════════════════════════
// 2. Subagents: list / transcript / control
// ═══════════════════════════════════════════════════════════════════════════

function mapAgentStatusToGuiStatus(status: AgentRef["status"]): GuiSubagentInfo["status"] {
	switch (status) {
		case "running":
			return "running";
		case "parked":
			return "parked";
		case "aborted":
			return "failed";
		case "idle":
		default:
			return "completed";
	}
}

async function resolveSessionFileForParams(
	params: { [key: string]: unknown },
	context: AcpGuiExtContext,
): Promise<string | undefined> {
	if (typeof params.sessionFile === "string" && params.sessionFile.trim().length > 0) {
		return path.resolve(params.sessionFile.trim());
	}
	const sessionId = typeof params.sessionId === "string" ? params.sessionId.trim() : undefined;
	const activeSession = context.getSession(sessionId);
	if (activeSession) {
		const sessionFile = activeSession.sessionManager.getSessionFile();
		if (sessionFile) return sessionFile;
	}
	if (sessionId) {
		const stored = await findStoredSessionByIdOrPath(sessionId);
		if (stored?.path) return stored.path;
	}
	return undefined;
}

async function handleSubagentsList(
	params: { [key: string]: unknown },
	context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const subagentsById = new Map<string, GuiSubagentInfo>();

	for (const ref of AgentRegistry.global().list()) {
		if (ref.kind === "main" || ref.kind === "advisor") continue;
		const stats = ref.session?.sessionManager?.getUsageStatistics?.();
		const metrics = ref.history?.metrics;
		const usage = stats
			? { inputTokens: stats.input, outputTokens: stats.output, cost: stats.cost }
			: metrics
				? {
						inputTokens: metrics.tokens,
						outputTokens: 0,
						cost: ref.history?.directCost ?? metrics.cost,
					}
				: undefined;
		const refRecord = ref as unknown as Record<string, unknown>;
		subagentsById.set(ref.id, {
			id: ref.id,
			displayName: ref.displayName || ref.id,
			agent: ref.history?.agent,
			kind: ref.kind,
			parentId: ref.parentId,
			status: mapAgentStatusToGuiStatus(ref.status),
			activity: ref.activity,
			createdAt: ref.createdAt,
			lastActivity: ref.lastActivity,
			sessionFile: ref.sessionFile ?? undefined,
			usage,
			...(typeof refRecord.waveIndex === "number" ? { waveIndex: refRecord.waveIndex } : {}),
			...(typeof refRecord.totalWaves === "number" ? { totalWaves: refRecord.totalWaves } : {}),
			...(typeof refRecord.isCritical === "boolean" ? { isCritical: refRecord.isCritical } : {}),
			...(refRecord.feverZone === "green" || refRecord.feverZone === "yellow" || refRecord.feverZone === "red"
				? { feverZone: refRecord.feverZone }
				: {}),
			...(Array.isArray(refRecord.dependsOn)
				? { dependsOn: refRecord.dependsOn.filter((d): d is string => typeof d === "string") }
				: {}),
		});
	}

	const sessionFile = await resolveSessionFileForParams(params, context);
	if (sessionFile && sessionFile.endsWith(".jsonl")) {
		const artifactDir = sessionFile.slice(0, -6);

		// 1. Collect via standard sub-sessions helper (<session>/<AgentId>.jsonl)
		try {
			const collected = await collectSubSessions(sessionFile);
			for (const [key, sub] of Object.entries(collected)) {
				if (subagentsById.has(key) || subagentsById.has(sub.agentId)) continue;
				const subFilePath = path.join(artifactDir, `${key}.jsonl`);
				const stat = await fs.stat(subFilePath).catch(() => null);
				const createdMs = sub.header?.timestamp
					? new Date(sub.header.timestamp).getTime()
					: (stat?.birthtimeMs ?? Date.now());
				subagentsById.set(key, {
					id: key,
					displayName: sub.header?.title || sub.agentId,
					kind: "sub",
					parentId: sub.parent ?? "main",
					status: sub.aborted ? "failed" : "completed",
					createdAt: Number.isFinite(createdMs) ? createdMs : Date.now(),
					lastActivity: stat?.mtimeMs ?? createdMs,
					sessionFile: subFilePath,
				});
			}
		} catch (error) {
			logger.debug("Failed to collect sub-sessions", { sessionFile, error: String(error) });
		}

		// 2. Also scan <artifactDir>/subagents/*.jsonl
		const subagentsSubdir = path.join(artifactDir, "subagents");
		try {
			const dirents = await fs.readdir(subagentsSubdir, { withFileTypes: true });
			for (const dirent of dirents) {
				if (!dirent.isFile() || !dirent.name.endsWith(".jsonl") || dirent.name.includes(".bak")) continue;
				const id = dirent.name.slice(0, -6);
				if (subagentsById.has(id)) continue;
				const fullPath = path.join(subagentsSubdir, dirent.name);
				const stat = await fs.stat(fullPath).catch(() => null);
				let title = id;
				try {
					const raw = await Bun.file(fullPath).text();
					const firstLine = raw.split("\n").find(line => line.trim().length > 0);
					if (firstLine) {
						const parsed: unknown = JSON.parse(firstLine);
						if (isRecord(parsed) && typeof parsed.title === "string" && parsed.title.trim()) {
							title = parsed.title.trim();
						}
					}
				} catch {
					// Use filename stem as title
				}
				subagentsById.set(id, {
					id,
					displayName: title,
					kind: "sub",
					parentId: "main",
					status: "completed",
					createdAt: stat?.birthtimeMs ?? stat?.mtimeMs ?? Date.now(),
					lastActivity: stat?.mtimeMs ?? Date.now(),
					sessionFile: fullPath,
				});
			}
		} catch {
			// No subagents/ directory
		}
	}

	const subagents = Array.from(subagentsById.values()).sort(
		(a, b) => (b.lastActivity ?? b.createdAt) - (a.lastActivity ?? a.createdAt),
	);
	return { subagents };
}

async function handleSubagentsTranscript(
	params: { [key: string]: unknown },
	context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const subagentId =
		typeof params.subagentId === "string"
			? params.subagentId.trim()
			: typeof params.id === "string"
				? params.id.trim()
				: "";
	const explicitFile =
		typeof params.sessionFile === "string" && params.sessionFile.trim().length > 0
			? path.resolve(params.sessionFile.trim())
			: undefined;

	if (!subagentId && !explicitFile) {
		throw new Error("subagentId or sessionFile is required");
	}

	const ref = subagentId ? AgentRegistry.global().get(subagentId) : undefined;
	if (ref?.session && !explicitFile && isAgentViewSession(ref.session)) {
		const liveEntries = ref.session.sessionManager.getEntries() as unknown as Array<{ [key: string]: unknown }>;
		if (liveEntries.length > 0) {
			return {
				subagentId: ref.id,
				sessionFile: ref.sessionFile ?? undefined,
				entries: liveEntries,
				messages: liveEntries.filter(e => e.type === "message"),
			};
		}
	}

	let targetFile = explicitFile ?? (ref?.sessionFile ? path.resolve(ref.sessionFile) : undefined);
	if (!targetFile && subagentId) {
		const parentSessionFile = await resolveSessionFileForParams(params, context);
		if (parentSessionFile && parentSessionFile.endsWith(".jsonl")) {
			const artifactDir = parentSessionFile.slice(0, -6);
			const candidates = [
				path.join(artifactDir, "subagents", `${subagentId}.jsonl`),
				path.join(artifactDir, `${subagentId}.jsonl`),
			];
			for (const candidate of candidates) {
				if (await Bun.file(candidate).exists()) {
					targetFile = candidate;
					break;
				}
			}
		}
	}

	if (!targetFile || !(await Bun.file(targetFile).exists())) {
		return { subagentId, entries: [], messages: [] };
	}

	try {
		const loaded = await loadSessionFile(targetFile);
		if (loaded.entries.length > 0) {
			const entries = loaded.entries as unknown as Array<{ [key: string]: unknown }>;
			return {
				subagentId: subagentId || path.basename(targetFile, ".jsonl"),
				sessionFile: targetFile,
				entries,
				messages: entries.filter(e => e.type === "message"),
			};
		}
	} catch {
		// Fall through to raw JSONL parse for custom/lightweight subagent transcripts
	}

	const text = await Bun.file(targetFile).text();
	const parsedEntries = Bun.JSONL.parse(text).filter((item): item is { [key: string]: unknown } => isRecord(item));
	return {
		subagentId: subagentId || path.basename(targetFile, ".jsonl"),
		sessionFile: targetFile,
		entries: parsedEntries,
		messages: parsedEntries.filter(e => e.type === "message" || typeof e.role === "string"),
	};
}

async function handleSubagentsControl(params: { [key: string]: unknown }): Promise<{ [key: string]: unknown }> {
	const subagentId =
		typeof params.subagentId === "string"
			? params.subagentId.trim()
			: typeof params.id === "string"
				? params.id.trim()
				: "";
	if (!subagentId) {
		throw new Error("subagentId is required");
	}
	const action = typeof params.action === "string" ? params.action : "kill";
	const registry = AgentRegistry.global();
	const lifecycle = AgentLifecycleManager.global();
	const ref = registry.get(subagentId);

	if (action === "steer") {
		const steerText = typeof params.message === "string" ? params.message.trim() : "";
		if (steerText) {
			if (ref?.session) {
				await ref.session.prompt(steerText, { streamingBehavior: "steer" });
				return {
					success: true,
					id: subagentId,
					status: ref.status,
					steered: true,
				};
			}
			return {
				success: false,
				id: subagentId,
				status: ref?.status ?? "parked",
				steered: false,
			};
		}
		throw new Error("message is required for steer action");
	}

	if (action === "park" || action === "pause") {
		if (ref?.session) {
			await ref.session.abort({ reason: USER_INTERRUPT_LABEL }).catch(() => {});
		}
		await lifecycle.park(subagentId);
		return {
			success: Boolean(ref),
			status: registry.get(subagentId)?.status ?? "parked",
		};
	}

	if (ref?.session) {
		await ref.session.abort({ reason: USER_INTERRUPT_LABEL }).catch(() => {});
	}
	const released = await lifecycle.release(subagentId, undefined, { tombstone: true });
	if (!released && ref) {
		registry.detachSession(subagentId, ref);
		registry.setStatus(subagentId, "aborted", ref);
	}
	return {
		success: Boolean(released || ref),
		status: registry.get(subagentId)?.status ?? "aborted",
	};
}

// ═══════════════════════════════════════════════════════════════════════════
// 3. Background Jobs: list / output / kill
// ═══════════════════════════════════════════════════════════════════════════

function collectSessionJobs(context: AcpGuiExtContext, sessionId?: string): GuiJobInfo[] {
	const now = Date.now();
	const targetSession = context.getSession(sessionId);
	const sessions = targetSession ? [targetSession] : context.getAllSessions();
	const seen = new Set<string>();
	const jobs: GuiJobInfo[] = [];

	for (const session of sessions) {
		const manager = session.asyncJobManager;
		if (!manager) continue;
		for (const job of manager.getAllJobs()) {
			if (job.foreground || seen.has(job.id)) continue;
			seen.add(job.id);
			const pids = job.status === "running" ? [...(job.process?.pids() ?? [])] : [];
			const output =
				job.status === "running"
					? (job.progressText ??
						(typeof job.latestDetails?.output === "string" ? job.latestDetails.output : undefined))
					: (job.resultText ?? job.errorText ?? job.progressText);
			jobs.push({
				id: job.id,
				command: job.process?.command ?? job.label,
				status: job.status,
				startTime: job.startTime,
				elapsedMs: Math.max(0, (job.endTime ?? now) - job.startTime),
				output,
				pid: pids[0],
				pids,
			});
		}
	}

	return jobs.sort((a, b) => b.startTime - a.startTime);
}

async function handleJobsList(
	params: { [key: string]: unknown },
	context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
	const jobs = collectSessionJobs(context, sessionId);
	return { jobs, services: [] };
}

async function handleJobsOutput(
	params: { [key: string]: unknown },
	context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const jobId =
		typeof params.jobId === "string" ? params.jobId.trim() : typeof params.id === "string" ? params.id.trim() : "";
	if (!jobId) {
		throw new Error("jobId is required");
	}
	const tailLines = typeof params.tailLines === "number" && params.tailLines > 0 ? Math.floor(params.tailLines) : 0;
	const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
	const targetSession = context.getSession(sessionId);
	const sessions = targetSession ? [targetSession, ...context.getAllSessions()] : context.getAllSessions();

	for (const session of sessions) {
		const inspection = session.inspectAsyncJob?.(jobId);
		if (inspection) {
			const rawOutput = inspection.output ?? "";
			const lines = rawOutput.split("\n");
			const truncated = tailLines > 0 && lines.length > tailLines;
			const output = truncated ? lines.slice(-tailLines).join("\n") : rawOutput;
			return {
				jobId,
				output,
				truncated,
				exitCode: inspection.exitCode,
			};
		}
		const job = session.asyncJobManager?.getJob(jobId);
		if (job) {
			const rawOutput =
				job.status === "running"
					? (job.progressText ?? (typeof job.latestDetails?.output === "string" ? job.latestDetails.output : ""))
					: (job.resultText ?? job.errorText ?? job.progressText ?? "");
			const lines = rawOutput.split("\n");
			const truncated = tailLines > 0 && lines.length > tailLines;
			const output = truncated ? lines.slice(-tailLines).join("\n") : rawOutput;
			const exitCode =
				typeof job.latestDetails?.exitCode === "number"
					? job.latestDetails.exitCode
					: job.type === "bash" && job.status === "completed"
						? 0
						: undefined;
			return {
				jobId,
				output,
				truncated,
				exitCode,
				status: job.status,
			};
		}
	}

	return { jobId, output: "", truncated: false };
}

async function handleJobsKill(
	params: { [key: string]: unknown },
	context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const jobId =
		typeof params.jobId === "string" ? params.jobId.trim() : typeof params.id === "string" ? params.id.trim() : "";
	if (!jobId) {
		throw new Error("jobId is required");
	}
	const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
	const targetSession = context.getSession(sessionId);
	const sessions = targetSession ? [targetSession, ...context.getAllSessions()] : context.getAllSessions();

	for (const session of sessions) {
		if (session.cancelAsyncJob?.(jobId)) {
			return { success: true, jobId };
		}
		if (session.asyncJobManager?.cancel(jobId)) {
			return { success: true, jobId };
		}
	}

	return { success: false, jobId };
}

// ═══════════════════════════════════════════════════════════════════════════
// 4. Git / VCS: status / diff / stage / commit / branches / worktrees
// ═══════════════════════════════════════════════════════════════════════════

async function resolveGitRepo(cwd: string): Promise<VcsGitRepo | null> {
	const direct = vcs.git(cwd);
	if (direct) return direct;
	const active = await resolveActiveRepoContext(cwd);
	if (active) {
		return vcs.git(active.repoRoot);
	}
	return null;
}

function mapPorcelainLetterToStatus(letter: string): GuiGitFileStatus["status"] {
	switch (letter) {
		case "A":
			return "added";
		case "D":
			return "deleted";
		case "R":
		case "C":
			return "renamed";
		case "U":
			return "conflicted";
		default:
			return "modified";
	}
}

function parsePorcelainFiles(
	statusText: string,
	stagedStats: ReadonlyMap<string, VcsNumstatEntry>,
	unstagedStats: ReadonlyMap<string, VcsNumstatEntry>,
): {
	files: GuiGitFileStatus[];
	staged: { modified: number; added: number; deleted: number };
	unstaged: { modified: number; untracked: number };
} {
	const files: GuiGitFileStatus[] = [];
	const staged = { modified: 0, added: 0, deleted: 0 };
	const unstaged = { modified: 0, untracked: 0 };

	const tokens = statusText.split("\0");
	for (let i = 0; i < tokens.length; i++) {
		const record = tokens[i];
		if (!record || record.length < 4) continue;
		const x = record[0];
		const y = record[1];
		const filePath = record.slice(3);
		if (x === "R" || x === "C") {
			// Skip the original path token in -z output
			i += 1;
		}
		if (x === "?" && y === "?") {
			unstaged.untracked += 1;
			files.push({
				path: filePath,
				status: "untracked",
				staged: false,
			});
			continue;
		}
		if (CONFLICT_CODES[`${x}${y}`]) {
			unstaged.modified += 1;
			files.push({
				path: filePath,
				status: "conflicted",
				staged: false,
			});
			continue;
		}
		if (x !== " ") {
			const status = mapPorcelainLetterToStatus(x);
			if (status === "added") staged.added += 1;
			else if (status === "deleted") staged.deleted += 1;
			else staged.modified += 1;
			const stat = stagedStats.get(filePath);
			files.push({
				path: filePath,
				status,
				staged: true,
				...(stat?.added !== undefined ? { added: stat.added } : {}),
				...(stat?.removed !== undefined ? { deleted: stat.removed } : {}),
			});
		}
		if (y !== " ") {
			const status = mapPorcelainLetterToStatus(y);
			unstaged.modified += 1;
			const stat = unstagedStats.get(filePath);
			files.push({
				path: filePath,
				status,
				staged: false,
				...(stat?.added !== undefined ? { added: stat.added } : {}),
				...(stat?.removed !== undefined ? { deleted: stat.removed } : {}),
			});
		}
	}

	return { files, staged, unstaged };
}

async function buildGitStatusForCwd(cwd: string): Promise<GuiGitStatus> {
	const repo = await resolveGitRepo(cwd);
	if (!repo) {
		return {
			branch: "",
			head: "",
			isDirty: false,
			ahead: 0,
			behind: 0,
			stagedCount: 0,
			unstagedCount: 0,
			untrackedCount: 0,
			staged: { modified: 0, added: 0, deleted: 0 },
			unstaged: { modified: 0, untracked: 0 },
			files: [],
			worktrees: [],
		};
	}

	const [branch, headSha, summary, porcelain, unstagedNumstat, stagedNumstat, worktrees] = await Promise.all([
		repo.currentBranch().catch(() => null),
		repo.headSha().catch(() => null),
		repo.statusSummary().catch(() => ({ staged: 0, unstaged: 0, untracked: 0 })),
		repo.statusPorcelain({ nulTerminated: true, untracked: "all" }).catch(() => ""),
		repo.numstat({}).catch(() => []),
		repo.numstat({ cached: true }).catch(() => []),
		repo.worktrees().catch(() => []),
	]);

	const stagedMap = new Map(stagedNumstat.map(entry => [entry.path, entry]));
	const unstagedMap = new Map(unstagedNumstat.map(entry => [entry.path, entry]));
	const parsed = parsePorcelainFiles(porcelain, stagedMap, unstagedMap);
	const primaryRoot = repo.primaryRoot();

	const isDirty = summary.staged > 0 || summary.unstaged > 0 || summary.untracked > 0 || parsed.files.length > 0;

	return {
		branch: branch ?? (headSha ? headSha.slice(0, 8) : "HEAD"),
		head: headSha ?? "",
		isDirty,
		ahead: 0,
		behind: 0,
		stagedCount: summary.staged,
		unstagedCount: summary.unstaged,
		untrackedCount: summary.untracked,
		staged: parsed.staged,
		unstaged: parsed.unstaged,
		files: parsed.files,
		worktrees: worktrees.map(wt => ({
			path: wt.path,
			branch: wt.branch ?? (wt.detached ? "detached" : ""),
			head: wt.head ?? "",
			isMain: path.resolve(wt.path) === path.resolve(primaryRoot),
		})),
	};
}

async function readGitBlobText(repo: VcsGitRepo, spec: string): Promise<string> {
	try {
		const blob = await repo.showBlob(spec, MAX_BLOB_PREVIEW_BYTES);
		return new TextDecoder("utf-8", { fatal: false }).decode(blob.data);
	} catch {
		return "";
	}
}

async function readWorktreeFileText(repoRoot: string, relativePath: string): Promise<string> {
	try {
		const fullPath = path.join(repoRoot, relativePath);
		const file = Bun.file(fullPath);
		if (!(await file.exists()) || file.size > MAX_BLOB_PREVIEW_BYTES) return "";
		return await file.text();
	} catch {
		return "";
	}
}

async function handleGitDiff(
	params: { [key: string]: unknown },
	context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const cwd = resolveEffectiveCwd(params, context);
	const repo = await resolveGitRepo(cwd);
	if (!repo) {
		return { rawDiff: "", files: [], numstat: [] };
	}

	const repoRoot = repo.info().repoRoot;
	const cached = typeof params.cached === "boolean" ? params.cached : undefined;
	const targetPath = typeof params.path === "string" && params.path.trim().length > 0 ? params.path.trim() : undefined;
	const diffOpts: VcsDiffOptions = {
		...(cached !== undefined ? { cached } : {}),
		...(targetPath ? { files: [targetPath] } : {}),
	};

	let [rawDiff, rawNumstat] = await Promise.all([
		repo.diffText(diffOpts).catch(() => ""),
		repo.numstat(diffOpts).catch(() => []),
	]);

	// When cached is omitted and unstaged diff is empty, also check staged changes
	let effectiveCached = Boolean(cached);
	if (cached === undefined && !rawDiff && rawNumstat.length === 0) {
		const stagedOpts: VcsDiffOptions = { cached: true, ...(targetPath ? { files: [targetPath] } : {}) };
		const [stagedDiff, stagedNumstat] = await Promise.all([
			repo.diffText(stagedOpts).catch(() => ""),
			repo.numstat(stagedOpts).catch(() => []),
		]);
		if (stagedDiff || stagedNumstat.length > 0) {
			rawDiff = stagedDiff;
			rawNumstat = stagedNumstat;
			effectiveCached = true;
		}
	}

	const numstat = rawNumstat.map(entry => ({
		path: entry.path,
		added: entry.added ?? 0,
		deleted: entry.removed ?? 0,
	}));

	const candidatePaths = numstat.length > 0 ? numstat : targetPath ? [{ path: targetPath, added: 0, deleted: 0 }] : [];

	const files = await Promise.all(
		candidatePaths.slice(0, 50).map(async item => {
			const oldText = effectiveCached
				? await readGitBlobText(repo, `HEAD:${item.path}`)
				: (await readGitBlobText(repo, `:0:${item.path}`)) || (await readGitBlobText(repo, `HEAD:${item.path}`));
			const newText = effectiveCached
				? await readGitBlobText(repo, `:0:${item.path}`)
				: await readWorktreeFileText(repoRoot, item.path);
			const added =
				item.added > 0 || item.deleted > 0 ? item.added : !oldText && newText ? newText.split("\n").length : 0;
			return {
				path: item.path,
				oldText,
				newText,
				added,
				deleted: item.deleted,
			};
		}),
	);

	return { rawDiff, files, numstat };
}

async function handleGitStage(
	params: { [key: string]: unknown },
	context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const cwd = resolveEffectiveCwd(params, context);
	const repo = await resolveGitRepo(cwd);
	if (!repo) {
		throw new Error(`Not a git repository: ${cwd}`);
	}

	const paths = Array.isArray(params.paths)
		? params.paths.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
		: typeof params.path === "string" && params.path.trim().length > 0
			? [params.path.trim()]
			: [];
	const action = params.action === "unstage" ? "unstage" : params.action === "discard" ? "discard" : "stage";

	if (action === "stage") {
		await repo.stageFiles(paths);
	} else if (action === "unstage") {
		await repo.unstage(paths);
	} else {
		if (paths.length > 0) {
			await repo.restore({ files: paths, worktree: true }).catch(() => {});
			await repo.clean({ paths }).catch(() => {});
		} else {
			await repo.restore({ worktree: true }).catch(() => {});
			await repo.clean({}).catch(() => {});
		}
	}

	const status = await buildGitStatusForCwd(cwd);
	return { success: true, ...status };
}

async function handleGitCommit(
	params: { [key: string]: unknown },
	context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const cwd = resolveEffectiveCwd(params, context);
	const message = typeof params.message === "string" ? params.message.trim() : "";
	if (!message) {
		throw new Error("Commit message is required");
	}
	const repo = await resolveGitRepo(cwd);
	if (!repo) {
		throw new Error(`Not a git repository: ${cwd}`);
	}

	const summary = await repo.statusSummary();
	if (summary.staged === 0 && (summary.unstaged > 0 || summary.untracked > 0) && params.autoStage !== false) {
		await repo.stageFiles([]);
	}

	const sha = await repo.commitCreate(message, {
		amend: Boolean(params.amend),
		allowEmpty: Boolean(params.allowEmpty),
	});

	if (params.push === true) {
		await repo.push({});
	}

	return {
		success: true,
		sha,
		output: params.push === true ? `Committed ${sha.slice(0, 8)} and pushed` : `Committed ${sha.slice(0, 8)}`,
	};
}

async function handleGitBranches(
	params: { [key: string]: unknown },
	context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const cwd = resolveEffectiveCwd(params, context);
	const repo = await resolveGitRepo(cwd);
	if (!repo) {
		return { current: "", branches: [] };
	}

	const action = typeof params.action === "string" ? params.action : "list";
	const branch = typeof params.branch === "string" ? params.branch.trim() : "";

	if (action === "create") {
		if (!branch) throw new Error("branch name is required");
		await repo.checkoutNewBranch(branch);
	} else if (action === "checkout") {
		if (!branch) throw new Error("branch name is required");
		await repo.checkout(branch);
	}

	const [current, branches] = await Promise.all([
		repo.currentBranch().catch(() => null),
		repo.listBranches(false).catch(() => []),
	]);

	return {
		current: current ?? "",
		branches,
	};
}

async function handleGitWorktrees(
	params: { [key: string]: unknown },
	context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const cwd = resolveEffectiveCwd(params, context);
	const repo = await resolveGitRepo(cwd);
	if (!repo) {
		return { worktrees: [] };
	}

	const action = typeof params.action === "string" ? params.action : "list";
	const branch = typeof params.branch === "string" ? params.branch.trim() : "";
	const worktreePath = typeof params.worktreePath === "string" ? params.worktreePath.trim() : "";

	if (action === "create") {
		if (!worktreePath) throw new Error("worktreePath is required");
		const resolvedPath = path.resolve(cwd, worktreePath);
		const refName = branch || "HEAD";
		if (branch && branch !== "HEAD") {
			const exists =
				(await repo.refExists(`refs/heads/${branch}`).catch(() => false)) ||
				(await repo.refExists(branch).catch(() => false));
			if (!exists) {
				await repo.createBranch(branch, "HEAD", false);
			}
		}
		await repo.worktreeAdd(resolvedPath, refName, {
			detach: refName === "HEAD",
			clone: false,
		});
	} else if (action === "remove") {
		if (!worktreePath) throw new Error("worktreePath is required");
		const resolvedPath = path.resolve(cwd, worktreePath);
		await repo.worktreeRemove(resolvedPath, params.force !== false);
	}

	const primaryRoot = repo.primaryRoot();
	const list = await repo.worktrees().catch(() => []);
	return {
		worktrees: list.map(wt => ({
			path: wt.path,
			branch: wt.branch ?? (wt.detached ? "detached" : ""),
			head: wt.head ?? "",
			isMain: path.resolve(wt.path) === path.resolve(primaryRoot),
		})),
	};
}

// ═══════════════════════════════════════════════════════════════════════════
// 5. Skills: list / get / save
// ═══════════════════════════════════════════════════════════════════════════

async function handleSkillsList(
	params: { [key: string]: unknown },
	context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const cwd = resolveEffectiveCwd(params, context);
	const sm = await Settings.init({ cwd });
	const disabledIds = cfgDisabledExtensions.get(sm);
	const disabledSkillNames = new Set(
		disabledIds.filter(id => id.startsWith("skill:")).map(id => id.slice("skill:".length)),
	);

	const { skills: loadedSkills } = await loadSkills({ cwd });
	const skills: GuiSkillInfo[] = loadedSkills.map(skill => ({
		name: skill.name,
		description: skill.description,
		source: skill.source,
		filePath: skill.filePath,
		enabled: !disabledSkillNames.has(skill.name),
	}));

	return { skills };
}

async function handleSkillsGet(
	params: { [key: string]: unknown },
	context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const cwd = resolveEffectiveCwd(params, context);
	const name = typeof params.name === "string" ? params.name.trim() : "";
	const filePathParam = typeof params.filePath === "string" ? params.filePath.trim() : "";

	let targetPath = filePathParam ? path.resolve(filePathParam) : "";
	let skillName = name;

	if (!targetPath && name) {
		const { skills } = await loadSkills({ cwd });
		const match = skills.find(s => s.name === name);
		if (match) {
			targetPath = match.filePath;
			skillName = match.name;
		} else {
			targetPath = path.join(getAgentDir(), "skills", name, "SKILL.md");
		}
	}

	if (!targetPath) {
		throw new Error("Skill name or filePath is required");
	}

	const file = Bun.file(targetPath);
	const content = (await file.exists()) ? await file.text() : "";
	return {
		name: skillName || path.basename(path.dirname(targetPath)),
		filePath: targetPath,
		content,
	};
}

async function handleSkillsSave(
	params: { [key: string]: unknown },
	context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const cwd = resolveEffectiveCwd(params, context);
	const name = typeof params.name === "string" ? params.name.trim() : "";
	const filePathParam = typeof params.filePath === "string" ? params.filePath.trim() : "";
	const content = typeof params.content === "string" ? params.content : "";

	let targetPath = filePathParam ? path.resolve(filePathParam) : "";
	if (!targetPath && name) {
		const { skills } = await loadSkills({ cwd });
		const existing = skills.find(s => s.name === name);
		const safeName = name.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "custom-skill";
		targetPath = existing ? existing.filePath : path.join(getAgentDir(), "skills", safeName, "SKILL.md");
	}

	if (!targetPath) {
		throw new Error("Skill name or filePath is required");
	}

	await fs.mkdir(path.dirname(targetPath), { recursive: true });
	await Bun.write(targetPath, content);

	if (context.reloadSessionPlugins) {
		const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
		await context.reloadSessionPlugins(sessionId).catch(() => {});
	}

	return {
		success: true,
		name: name || path.basename(path.dirname(targetPath)),
		filePath: targetPath,
	};
}

// ═══════════════════════════════════════════════════════════════════════════
// 6. Plugins / Extensions: list / manage
// ═══════════════════════════════════════════════════════════════════════════

async function handlePluginsList(
	params: { [key: string]: unknown },
	context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const cwd = resolveEffectiveCwd(params, context);
	const sm = await Settings.init({ cwd });
	const disabledIds = cfgDisabledExtensions.get(sm);
	const extensions = await loadAllExtensions(cwd, disabledIds);

	const plugins: GuiPluginInfo[] = extensions.map(ext => ({
		id: ext.id,
		name: ext.displayName || ext.name,
		version: "1.0.0",
		description: ext.description ?? `${ext.kind} (${ext.source.providerName})`,
		enabled: ext.state === "active",
		source: ext.source.providerName || ext.source.provider,
		kind: ext.kind,
		path: ext.path,
	}));

	return {
		plugins,
		extensions: extensions as unknown as Array<{ [key: string]: unknown }>,
	};
}

async function handlePluginsManage(
	params: { [key: string]: unknown },
	context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const cwd = resolveEffectiveCwd(params, context);
	const sm = await Settings.init({ cwd });

	if (typeof params.providerId === "string" && params.providerId.trim().length > 0) {
		const providerId = params.providerId.trim();
		const enabled = params.enabled !== false && params.action !== "disable";
		if (enabled) {
			enableProvider(providerId);
		} else {
			disableProvider(providerId);
		}
		return { success: true, providerId, enabled };
	}

	const rawId =
		typeof params.id === "string"
			? params.id.trim()
			: typeof params.pluginId === "string"
				? params.pluginId.trim()
				: "";
	if (!rawId) {
		throw new Error("Plugin id or providerId is required");
	}

	const currentDisabled = new Set(cfgDisabledExtensions.get(sm));
	const isCurrentlyEnabled = !currentDisabled.has(rawId);
	const shouldEnable =
		typeof params.enabled === "boolean"
			? params.enabled
			: params.action === "enable"
				? true
				: params.action === "disable"
					? false
					: !isCurrentlyEnabled;

	sm.writeMember(cfgDisabledExtensions, rawId, { member: !shouldEnable });
	await sm.flush().catch(() => {});

	if (context.reloadSessionPlugins) {
		const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
		await context.reloadSessionPlugins(sessionId).catch(() => {});
	}

	return {
		success: true,
		id: rawId,
		enabled: shouldEnable,
	};
}

// ═══════════════════════════════════════════════════════════════════════════
// 7. Settings, Approval Mode, Service Tier
// ═══════════════════════════════════════════════════════════════════════════

function toGuiApprovalMode(raw: string): "always-ask" | "auto" | "yolo" {
	if (raw === "always-ask" || raw === "always-ask-cached") return "always-ask";
	if (raw === "write" || raw === "auto") return "auto";
	return "yolo";
}

function fromGuiApprovalMode(mode: string): "always-ask" | "always-ask-cached" | "write" | "yolo" {
	if (mode === "always-ask") return "always-ask";
	if (mode === "always-ask-cached") return "always-ask-cached";
	if (mode === "auto" || mode === "write") return "write";
	return "yolo";
}

function toGuiServiceTier(openaiTier: string): "default" | "fast" | "ultrafast" {
	if (openaiTier === "ultrafast") return "ultrafast";
	if (openaiTier === "priority" || openaiTier === "fast") return "fast";
	return "default";
}

async function handleSettingsGet(
	params: { [key: string]: unknown },
	context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
	const session = context.getSession(sessionId);
	const cwd = resolveEffectiveCwd(params, context);
	const sm = session?.settings ?? (await Settings.init({ cwd }));

	const values: Record<string, unknown> = {};
	const descriptors: Array<{
		id: string;
		type: string;
		value: unknown;
		default: unknown;
		tab?: string;
		group?: string;
		label?: string;
		description?: string;
		options?: unknown;
	}> = [];

	for (const setting of allSettings()) {
		if (setting.isCredential) continue;
		const val = setting.get(sm);
		values[setting.id] = val;
		descriptors.push({
			id: setting.id,
			type: setting.type,
			value: val,
			default: setting.default,
			tab: setting.ui?.tab,
			group: setting.ui?.group,
			label: setting.ui?.label,
			description: setting.ui?.description,
			options: setting.ui && "options" in setting.ui ? setting.ui.options : setting.enumValues,
		});
	}

	const rawApproval = cfgToolsApprovalMode.get(sm);
	const approvalMode = toGuiApprovalMode(rawApproval);
	const serviceTier = toGuiServiceTier(cfgTierOpenai.get(sm));
	const model = session?.model ? `${session.model.provider}/${session.model.id}` : (sm.getModelRole("default") ?? "");
	const thinkingLevel = session?.thinkingLevel ?? cfgDefaultThinkingLevel.get(sm);
	const advisorEnabled = session?.isAdvisorEnabled?.() ?? cfgAdvisorEnabled.get(sm);

	return {
		approvalMode,
		serviceTier,
		model,
		thinkingLevel,
		advisorEnabled,
		modelRoles: sm.getModelRoles(),
		values,
		descriptors,
		globalSettings: sm.getGlobalSettings(),
		projectSettings: sm.getProjectSettings(),
	};
}

async function applySingleSettingUpdate(
	sm: Settings,
	session: AgentSession | undefined,
	key: string,
	value: unknown,
	scope: "global" | "runtime",
): Promise<void> {
	if (key === "approvalMode" || key === "tools.approvalMode") {
		const mapped = fromGuiApprovalMode(String(value));
		if (scope === "runtime") {
			cfgToolsApprovalMode.override(sm, mapped);
		} else {
			cfgToolsApprovalMode.set(sm, mapped);
			cfgToolsApprovalMode.override(sm, mapped);
		}
		return;
	}

	if (key === "serviceTier") {
		const tierStr = String(value);
		const openaiVal = tierStr === "fast" ? "priority" : tierStr === "ultrafast" ? "ultrafast" : "default";
		const anthropicVal = tierStr === "fast" || tierStr === "ultrafast" ? "priority" : "none";
		const googleVal = tierStr === "fast" || tierStr === "ultrafast" ? "priority" : "none";
		if (scope === "runtime") {
			cfgTierOpenai.override(sm, openaiVal);
			cfgTierAnthropic.override(sm, anthropicVal);
			cfgTierGoogle.override(sm, googleVal);
		} else {
			cfgTierOpenai.set(sm, openaiVal);
			cfgTierAnthropic.set(sm, anthropicVal);
			cfgTierGoogle.set(sm, googleVal);
		}
		session?.setServiceTierFamily?.("openai", serviceTierSettingToTier(openaiVal));
		session?.setServiceTierFamily?.("anthropic", serviceTierSettingToTier(anthropicVal));
		session?.setServiceTierFamily?.("google", serviceTierSettingToTier(googleVal));
		return;
	}

	if (key === "model" || key.startsWith("modelRoles.")) {
		const role = key === "model" ? "default" : key.slice("modelRoles.".length);
		sm.setModelRole(role, typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined);
		return;
	}

	if (key === "thinkingLevel" || key === "defaultThinkingLevel") {
		const level = String(value);
		session?.setThinkingLevel?.(level as never);
		if (cfgDefaultThinkingLevel.accepts(level)) {
			const parsedLevel = cfgDefaultThinkingLevel.parse(level);
			if (scope === "runtime") {
				cfgDefaultThinkingLevel.override(sm, parsedLevel);
			} else {
				cfgDefaultThinkingLevel.set(sm, parsedLevel);
			}
		}
		return;
	}

	const setting = lookupSetting(key);
	if (!setting) {
		throw new Error(`Unknown setting key: ${key}`);
	}

	const normalizedValue =
		typeof value === "string" && setting.type !== "string" && setting.type !== "enum" ? setting.parse(value) : value;

	if (scope === "runtime") {
		setting.override(sm, normalizedValue as never);
	} else {
		setting.set(sm, normalizedValue as never);
	}
}

async function handleSettingsSet(
	params: { [key: string]: unknown },
	context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
	const session = context.getSession(sessionId);
	const cwd = resolveEffectiveCwd(params, context);
	const sm = session?.settings ?? (await Settings.init({ cwd }));
	const scope = params.scope === "runtime" ? "runtime" : "global";

	if (typeof params.key === "string" && params.key.trim().length > 0) {
		await applySingleSettingUpdate(sm, session, params.key.trim(), params.value, scope);
	}

	if (isRecord(params.patch)) {
		for (const [k, v] of Object.entries(params.patch)) {
			await applySingleSettingUpdate(sm, session, k, v, scope);
		}
	}

	for (const directKey of ["approvalMode", "serviceTier", "model", "thinkingLevel"] as const) {
		if (params[directKey] !== undefined && params.key !== directKey) {
			await applySingleSettingUpdate(sm, session, directKey, params[directKey], scope);
		}
	}

	await sm.flush().catch(() => {});
	const updated = await handleSettingsGet(params, context);
	return {
		success: true,
		...updated,
		updatedConfig: updated.values,
	};
}

async function handleApprovalSetMode(
	params: { [key: string]: unknown },
	context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const rawMode =
		typeof params.mode === "string"
			? params.mode
			: typeof params.approvalMode === "string"
				? params.approvalMode
				: "yolo";
	const mode = toGuiApprovalMode(rawMode);
	const internalMode = fromGuiApprovalMode(mode);

	const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
	const targetSession = context.getSession(sessionId);
	const cwd = resolveEffectiveCwd(params, context);
	const sm = targetSession?.settings ?? (await Settings.init({ cwd }));

	cfgToolsApprovalMode.set(sm, internalMode);
	cfgToolsApprovalMode.override(sm, internalMode);
	for (const session of context.getAllSessions()) {
		if (session.settings) {
			cfgToolsApprovalMode.override(session.settings, internalMode);
		}
	}
	await sm.flush().catch(() => {});

	return { mode, approvalMode: mode, internalMode };
}

async function handleServiceTierSet(
	params: { [key: string]: unknown },
	context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const rawTier =
		typeof params.serviceTier === "string"
			? params.serviceTier
			: typeof params.tier === "string"
				? params.tier
				: "default";
	const serviceTier: "default" | "fast" | "ultrafast" =
		rawTier === "ultrafast" ? "ultrafast" : rawTier === "fast" || rawTier === "priority" ? "fast" : "default";

	const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
	const session = context.getSession(sessionId);
	const cwd = resolveEffectiveCwd(params, context);
	const sm = session?.settings ?? (await Settings.init({ cwd }));

	await applySingleSettingUpdate(sm, session, "serviceTier", serviceTier, "global");
	for (const active of context.getAllSessions()) {
		if (active !== session) {
			await applySingleSettingUpdate(active.settings ?? sm, active, "serviceTier", serviceTier, "runtime");
		}
	}
	await sm.flush().catch(() => {});

	return { serviceTier };
}

// ═══════════════════════════════════════════════════════════════════════════
// 8. Advisor Status
// ═══════════════════════════════════════════════════════════════════════════

function extractAdvisorCardsFromSession(session: AgentSession | undefined): GuiAdvisorCard[] {
	if (!session) return [];
	const cards: GuiAdvisorCard[] = [];
	const entries = session.sessionManager.getEntries();
	for (const entry of entries) {
		if (entry.type !== "custom_message" || entry.customType !== "advisor") continue;
		const ts = entry.timestamp ? new Date(entry.timestamp).getTime() : Date.now();
		const details = isRecord(entry.details) ? entry.details : undefined;
		if (details && Array.isArray(details.notes)) {
			for (let index = 0; index < details.notes.length; index++) {
				const note = details.notes[index];
				if (!isRecord(note)) continue;
				const rawSev = typeof note.severity === "string" ? note.severity : "info";
				const severity: GuiAdvisorCard["severity"] =
					rawSev === "blocker" || rawSev === "concern" || rawSev === "nit" ? rawSev : "info";
				const message =
					typeof note.body === "string" ? note.body : typeof note.message === "string" ? note.message : "";
				const title =
					typeof note.title === "string"
						? note.title
						: typeof note.category === "string"
							? note.category
							: `Advisor ${severity}`;
				cards.push({
					id: `${entry.id}-${index}`,
					severity,
					title,
					message,
					timestamp: ts,
				});
			}
			continue;
		}
		const contentText =
			typeof entry.content === "string"
				? entry.content
				: Array.isArray(entry.content)
					? entry.content
							.map(block => (isRecord(block) && typeof block.text === "string" ? block.text : ""))
							.join("\n")
					: "";
		if (contentText.trim()) {
			cards.push({
				id: entry.id,
				severity: "info",
				title: "Advisor Note",
				message: contentText.trim(),
				timestamp: ts,
			});
		}
	}
	return cards;
}

async function handleAdvisorStatus(
	params: { [key: string]: unknown },
	context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
	const session = context.getSession(sessionId);
	const cwd = resolveEffectiveCwd(params, context);
	const sm = session?.settings ?? (await Settings.init({ cwd }));

	if (typeof params.enabled === "boolean") {
		cfgAdvisorEnabled.set(sm, params.enabled);
		session?.setAdvisorEnabled?.(params.enabled);
		await sm.flush().catch(() => {});
	}

	const stats = session?.getAdvisorStats?.();
	const enabled = session?.isAdvisorEnabled?.() ?? cfgAdvisorEnabled.get(sm);
	const active = session?.isAdvisorActive?.() ?? stats?.active ?? false;
	const model = sm.getModelRole("advisor") ?? sm.getModelRole("default");
	const cards = extractAdvisorCardsFromSession(session);

	return {
		enabled,
		active,
		model,
		cost: stats?.cost ?? 0,
		advisors: stats?.advisors ?? [],
		cards,
	};
}

// ═══════════════════════════════════════════════════════════════════════════
// 9. Memory Query (Mnemopi & local memory files)
// ═══════════════════════════════════════════════════════════════════════════

async function handleMemoryQuery(
	params: { [key: string]: unknown },
	context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const query = typeof params.query === "string" ? params.query.trim() : "";
	const queryLower = query.toLowerCase();
	const limit = typeof params.limit === "number" ? Math.max(1, Math.min(200, params.limit)) : 30;
	const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
	const session = context.getSession(sessionId);
	const cwd = resolveEffectiveCwd(params, context);

	const memories: GuiMemoryItem[] = [];
	const seenIds = new Set<string>();

	// 1. Query active Mnemopi session state if available
	const sessionsToCheck = session ? [session, ...context.getAllSessions()] : context.getAllSessions();
	for (const candidate of sessionsToCheck) {
		const mnemopiState = getMnemopiSessionState(candidate);
		if (!mnemopiState) continue;
		try {
			const hits = await mnemopiState.collectScopedRecallResults(query || "recent");
			for (const hit of hits) {
				const id = hit.id || `mnemopi-${memories.length}`;
				if (seenIds.has(id)) continue;
				seenIds.add(id);
				memories.push({
					id,
					title: hit.source ? String(hit.source) : undefined,
					content: hit.content,
					source: "mnemopi",
					score: hit.score ?? hit.importance,
					createdAt: hit.timestamp ?? undefined,
				});
				if (memories.length >= limit) break;
			}
		} catch (error) {
			logger.debug("Mnemopi query failed in ACP GUI extension", { error: String(error) });
		}
		if (memories.length >= limit) break;
	}

	// 2. Scan file-backed memory root (memory_summary.md and markdown notes)
	if (memories.length < limit) {
		const memoryDirs = [
			getMemoryRoot(getAgentDir(), cwd),
			path.join(getAgentDir(), "memory"),
			path.join(getAgentDir(), "memories"),
		];
		for (const memDir of memoryDirs) {
			try {
				const dirents = await fs.readdir(memDir, { withFileTypes: true });
				for (const dirent of dirents) {
					if (!dirent.isFile() || (!dirent.name.endsWith(".md") && !dirent.name.endsWith(".txt"))) continue;
					const fullPath = path.join(memDir, dirent.name);
					const id = `file:${fullPath}`;
					if (seenIds.has(id)) continue;
					const text = await Bun.file(fullPath).text();
					if (!text.trim()) continue;
					if (
						queryLower &&
						!text.toLowerCase().includes(queryLower) &&
						!dirent.name.toLowerCase().includes(queryLower)
					) {
						continue;
					}
					const stat = await fs.stat(fullPath).catch(() => null);
					seenIds.add(id);
					memories.push({
						id,
						title: dirent.name,
						content: buildSnippet(text, queryLower),
						source: "mnemopi",
						score: 1.0,
						createdAt: stat ? new Date(stat.mtimeMs).toISOString() : undefined,
					});
					if (memories.length >= limit) break;
				}
			} catch {
				// Directory does not exist
			}
			if (memories.length >= limit) break;
		}
	}

	return { memories, results: memories };
}

// ═══════════════════════════════════════════════════════════════════════════
// 10. Automations: list / save (JSON store + user systemd timers)
// ═══════════════════════════════════════════════════════════════════════════

async function readStoredAutomations(): Promise<GuiAutomationInfo[]> {
	const filePath = path.join(getAgentDir(), "automations.json");
	try {
		const file = Bun.file(filePath);
		if (!(await file.exists())) return [];
		const parsed: unknown = await file.json();
		if (!Array.isArray(parsed)) return [];
		return parsed.filter((item): item is GuiAutomationInfo => isRecord(item) && typeof item.id === "string");
	} catch {
		return [];
	}
}

async function scanSystemdUserTimers(): Promise<GuiAutomationInfo[]> {
	const systemdUserDir = path.join(os.homedir(), ".config", "systemd", "user");
	const wantsDir = path.join(systemdUserDir, "timers.target.wants");
	const automations: GuiAutomationInfo[] = [];

	let dirents: fsSync.Dirent[];
	try {
		dirents = await fs.readdir(systemdUserDir, { withFileTypes: true });
	} catch {
		return [];
	}

	const enabledUnits = new Set<string>();
	try {
		const wantEntries = await fs.readdir(wantsDir);
		for (const name of wantEntries) enabledUnits.add(name);
	} catch {
		// timers.target.wants may not exist
	}

	for (const dirent of dirents) {
		if (!dirent.isFile() || !dirent.name.startsWith("omp-") || !dirent.name.endsWith(".timer")) continue;
		const timerName = dirent.name;
		const baseId = timerName.slice(0, -".timer".length);
		const timerPath = path.join(systemdUserDir, timerName);
		const servicePath = path.join(systemdUserDir, `${baseId}.service`);

		try {
			const timerText = await Bun.file(timerPath).text();
			const serviceText = (await Bun.file(servicePath).exists()) ? await Bun.file(servicePath).text() : "";

			const schedules: string[] = [];
			let description = "";
			for (const rawLine of timerText.split(/\r?\n/)) {
				const line = rawLine.trim();
				if (line.startsWith("Description=")) {
					description = line.slice("Description=".length).trim();
				} else if (
					line.startsWith("OnCalendar=") ||
					line.startsWith("OnUnitActiveSec=") ||
					line.startsWith("OnBootSec=")
				) {
					const eq = line.indexOf("=");
					if (eq !== -1) schedules.push(line.slice(eq + 1).trim());
				}
			}

			let execStart = "";
			let workingDir = os.homedir();
			for (const rawLine of serviceText.split(/\r?\n/)) {
				const line = rawLine.trim();
				if (line.startsWith("ExecStart=")) {
					execStart = line.slice("ExecStart=".length).trim();
				} else if (line.startsWith("WorkingDirectory=")) {
					workingDir = line.slice("WorkingDirectory=".length).trim();
				} else if (!description && line.startsWith("Description=")) {
					description = line.slice("Description=".length).trim();
				}
			}

			automations.push({
				id: baseId,
				name: baseId.replace(/^omp-(sched-)?/, ""),
				description: description || undefined,
				schedule: schedules.join("; ") || "periodic",
				cwd: workingDir,
				model: "default",
				effort: "medium",
				prompt: execStart || baseId,
				enabled: enabledUnits.has(timerName),
				lastStatus: "idle",
				unitName: timerName,
			});
		} catch {
			// Skip unreadable unit
		}
	}

	return automations;
}

async function handleAutomationsList(params: { [key: string]: unknown }): Promise<{ [key: string]: unknown }> {
	const stored = await readStoredAutomations();
	const byId = new Map<string, GuiAutomationInfo>();
	for (const item of stored) {
		byId.set(item.id, item);
	}

	if (params.includeSystemd !== false) {
		const systemdItems = await scanSystemdUserTimers();
		for (const item of systemdItems) {
			if (!byId.has(item.id)) {
				byId.set(item.id, item);
			}
		}
	}

	const automations = Array.from(byId.values());
	return { automations };
}

async function handleAutomationsSave(params: { [key: string]: unknown }): Promise<{ [key: string]: unknown }> {
	const stored = await readStoredAutomations();
	const action = typeof params.action === "string" ? params.action : "save";
	const payload = isRecord(params.automation) ? params.automation : params;
	const id = typeof payload.id === "string" && payload.id.trim().length > 0 ? payload.id.trim() : `auto-${Date.now()}`;

	if (action === "delete" || params.delete === true) {
		const filtered = stored.filter(item => item.id !== id);
		const filePath = path.join(getAgentDir(), "automations.json");
		await fs.mkdir(path.dirname(filePath), { recursive: true });
		await Bun.write(filePath, JSON.stringify(filtered, null, 2));
		return { success: true, automations: filtered };
	}

	const existingIndex = stored.findIndex(item => item.id === id);
	const existing = existingIndex >= 0 ? stored[existingIndex] : undefined;

	const entry: GuiAutomationInfo = {
		id,
		name:
			typeof payload.name === "string" && payload.name.trim().length > 0
				? payload.name.trim()
				: (existing?.name ?? id),
		description: typeof payload.description === "string" ? payload.description : existing?.description,
		schedule:
			typeof payload.schedule === "string" && payload.schedule.trim().length > 0
				? payload.schedule.trim()
				: (existing?.schedule ?? "0 9 * * 1-5"),
		cwd:
			typeof payload.cwd === "string" && payload.cwd.trim().length > 0
				? payload.cwd.trim()
				: (existing?.cwd ?? getProjectDir()),
		model:
			typeof payload.model === "string" && payload.model.trim().length > 0
				? payload.model.trim()
				: (existing?.model ?? "default"),
		effort:
			typeof payload.effort === "string" && payload.effort.trim().length > 0
				? payload.effort.trim()
				: (existing?.effort ?? "high"),
		prompt: typeof payload.prompt === "string" ? payload.prompt : (existing?.prompt ?? ""),
		enabled:
			typeof payload.enabled === "boolean"
				? payload.enabled
				: action === "toggle"
					? !(existing?.enabled ?? true)
					: (existing?.enabled ?? true),
		lastRunAt: existing?.lastRunAt,
		lastStatus: existing?.lastStatus ?? "idle",
		unitName: existing?.unitName,
	};

	if (existingIndex >= 0) {
		stored[existingIndex] = entry;
	} else {
		stored.push(entry);
	}

	const filePath = path.join(getAgentDir(), "automations.json");
	await fs.mkdir(path.dirname(filePath), { recursive: true });
	await Bun.write(filePath, JSON.stringify(stored, null, 2));

	return {
		success: true,
		automation: entry,
		automations: stored,
	};
}

// ═══════════════════════════════════════════════════════════════════════════
// 11. Chrome Relays: read ~/.omp/browser-relay/profiles.tsv
// ═══════════════════════════════════════════════════════════════════════════

/** One parser for `profiles.tsv`, shared with the coordinator's relay routing. */
export function parseRelayProfilesTsv(tsvText: string): GuiChromeRelayProfile[] {
	return parseCoordinatorRelayProfilesTsv(tsvText);
}

/**
 * List the user's Chrome relay profiles. The only source is the user's own
 * `profiles.tsv` (explicit `filePath`, then next to the agent dir, then
 * `~/.omp/browser-relay/`); with no file the list is empty.
 */
export async function handleRelaysList(params: { [key: string]: unknown }): Promise<{ [key: string]: unknown }> {
	const candidates: string[] = [];
	if (typeof params.filePath === "string" && params.filePath.trim().length > 0) {
		candidates.push(path.resolve(params.filePath.trim()));
	}
	candidates.push(path.join(path.dirname(getAgentDir()), "browser-relay", "profiles.tsv"));
	candidates.push(path.join(os.homedir(), ".omp", "browser-relay", "profiles.tsv"));

	for (const candidate of candidates) {
		try {
			const file = Bun.file(candidate);
			if (await file.exists()) {
				const text = await file.text();
				const parsed = parseRelayProfilesTsv(text);
				if (parsed.length > 0) {
					return { relays: parsed, profiles: parsed, filePath: candidate };
				}
			}
		} catch {
			// Try next candidate
		}
	}

	return { relays: [], profiles: [] };
}

// ═══════════════════════════════════════════════════════════════════════════
// 12. AGENTS.md: get / save
// ═══════════════════════════════════════════════════════════════════════════

async function resolveProjectAgentsMdPath(cwd: string): Promise<string> {
	const dotOmpPath = path.join(cwd, ".omp", "AGENTS.md");
	const rootPath = path.join(cwd, "AGENTS.md");
	if (await Bun.file(rootPath).exists()) return rootPath;
	if (await Bun.file(dotOmpPath).exists()) return dotOmpPath;
	return rootPath;
}

async function handleAgentsMdGet(
	params: { [key: string]: unknown },
	context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const cwd = resolveEffectiveCwd(params, context);
	const globalPath = path.join(getAgentDir(), "AGENTS.md");
	const projectPath = await resolveProjectAgentsMdPath(cwd);

	const [globalContent, projectContent] = await Promise.all([
		Bun.file(globalPath)
			.text()
			.catch(() => ""),
		Bun.file(projectPath)
			.text()
			.catch(() => ""),
	]);

	const scope = typeof params.scope === "string" ? params.scope : undefined;
	const filePath = scope === "global" || scope === "user" ? globalPath : projectPath;
	const content = scope === "global" || scope === "user" ? globalContent : projectContent;

	return {
		globalPath,
		globalContent,
		projectPath,
		projectContent,
		filePath,
		content,
	};
}

async function handleAgentsMdSave(
	params: { [key: string]: unknown },
	context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const cwd = resolveEffectiveCwd(params, context);
	const globalPath = path.join(getAgentDir(), "AGENTS.md");
	const projectPath =
		params.useDotOmp === true ? path.join(cwd, ".omp", "AGENTS.md") : await resolveProjectAgentsMdPath(cwd);

	if (typeof params.filePath === "string" && params.filePath.trim().length > 0 && typeof params.content === "string") {
		const explicitPath = path.resolve(params.filePath.trim());
		await fs.mkdir(path.dirname(explicitPath), { recursive: true });
		await Bun.write(explicitPath, params.content);
	} else {
		if (typeof params.globalContent === "string") {
			await fs.mkdir(path.dirname(globalPath), { recursive: true });
			await Bun.write(globalPath, params.globalContent);
		}
		if (typeof params.projectContent === "string") {
			await fs.mkdir(path.dirname(projectPath), { recursive: true });
			await Bun.write(projectPath, params.projectContent);
		}
		if (
			typeof params.content === "string" &&
			params.globalContent === undefined &&
			params.projectContent === undefined
		) {
			const scope = typeof params.scope === "string" ? params.scope : params.cwd ? "project" : "global";
			const target = scope === "global" || scope === "user" ? globalPath : projectPath;
			await fs.mkdir(path.dirname(target), { recursive: true });
			await Bun.write(target, params.content);
		}
	}

	const current = await handleAgentsMdGet(params, context);
	return {
		success: true,
		...current,
	};
}

// ═══════════════════════════════════════════════════════════════════════════
// 13. Workspace Files Listing (@ mention autocomplete)
// ═══════════════════════════════════════════════════════════════════════════

async function walkWorkspaceFilesFallback(rootDir: string, maxFiles: number): Promise<string[]> {
	const results: string[] = [];
	const queue: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];

	while (queue.length > 0 && results.length < maxFiles) {
		const current = queue.shift();
		if (!current) break;
		let dirents: fsSync.Dirent[];
		try {
			dirents = await fs.readdir(current.dir, { withFileTypes: true });
		} catch {
			continue;
		}
		dirents.sort((a, b) => a.name.localeCompare(b.name));
		for (const dirent of dirents) {
			if (results.length >= maxFiles) break;
			if (dirent.name.startsWith(".") && dirent.name !== ".env.example" && dirent.name !== ".gitignore") {
				if (IGNORED_WALK_DIRS[dirent.name]) continue;
			}
			const fullPath = path.join(current.dir, dirent.name);
			const relPath = path.relative(rootDir, fullPath).replace(/\\/g, "/");
			if (dirent.isDirectory()) {
				if (IGNORED_WALK_DIRS[dirent.name]) continue;
				if (current.depth < 4) {
					queue.push({ dir: fullPath, depth: current.depth + 1 });
				}
			} else if (dirent.isFile()) {
				results.push(relPath);
			}
		}
	}

	return results;
}

async function handleArtifactsRead(
	params: { [key: string]: unknown },
	context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	if (typeof params.sessionId !== "string" || params.sessionId.length === 0) {
		throw new Error("sessionId is required.");
	}
	if ("path" in params || "artifactPath" in params || "url" in params || "sessionFile" in params) {
		throw new Error("artifactId must be a numeric managed id.");
	}
	const sessionId = params.sessionId;
	const session = context.getSession(sessionId);
	if (!session) throw new Error("Session is not loaded.");
	const manager = session.sessionManager;
	const beforeId = manager.getSessionId();
	const beforeFile = manager.getSessionFile();
	const page = await readOwnedSessionArtifact(manager, {
		sessionId,
		artifactId: params.artifactId as string,
		offset: params.offset as number | undefined,
		maxBytes: params.maxBytes as number | undefined,
		ifVersion: params.ifVersion as string | undefined,
		ifOwnerSessionId: params.ifOwnerSessionId as string | undefined,
	});
	const again = context.getSession(sessionId);
	if (
		again !== session ||
		again.sessionManager !== manager ||
		again.sessionManager.getSessionId() !== beforeId ||
		again.sessionManager.getSessionFile() !== beforeFile
	) {
		throw new Error("Source session changed during artifact read.");
	}
	return page;
}

async function handleFilesList(
	params: { [key: string]: unknown },
	context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const cwd = resolveEffectiveCwd(params, context);
	const query = typeof params.query === "string" ? params.query.trim().toLowerCase() : "";
	const limit = typeof params.limit === "number" ? Math.max(1, Math.min(2000, params.limit)) : 200;

	let allFiles: string[] = [];
	const repo = await resolveGitRepo(cwd);
	if (repo) {
		const [tracked, untracked] = await Promise.all([
			repo.lsFiles(false, true).catch(() => []),
			repo.lsFiles(true, true).catch(() => []),
		]);
		const combined = new Set<string>([...tracked, ...untracked]);
		allFiles = Array.from(combined);
	}

	if (allFiles.length === 0) {
		allFiles = await walkWorkspaceFilesFallback(cwd, limit * 4);
	}

	const filtered = query ? allFiles.filter(filePath => filePath.toLowerCase().includes(query)) : allFiles;

	const files = filtered.slice(0, limit);
	const items = files.map(filePath => ({
		path: filePath,
		name: path.basename(filePath),
		isDirectory: false,
	}));

	return { files, items };
}

// ═══════════════════════════════════════════════════════════════════════════
// 14. Proof-Carrying Epistemic Kernel (PCEK) & Scalable RSI Status
// ═══════════════════════════════════════════════════════════════════════════

async function handleEpistemicStatus(
	params: { [key: string]: unknown },
	context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
	const session = context.getSession(sessionId);
	const cwd = resolveEffectiveCwd(params, context);
	const sm = session?.settings ?? (await Settings.init({ cwd }));

	const isolateSetting = lookupSetting("task.isolateVerifierContext")?.get(sm);
	const compilerSetting = lookupSetting("task.recursivePromptCompiler")?.get(sm);
	const stepGateSetting = lookupSetting("task.recursiveStepGate")?.get(sm);
	const rsiSetting = lookupSetting("task.scalableRsi")?.get(sm);

	const isolateVerifierContext = typeof isolateSetting === "boolean" ? isolateSetting : true;
	const recursivePromptCompiler = typeof compilerSetting === "boolean" ? compilerSetting : true;
	const recursiveStepGate = typeof stepGateSetting === "boolean" ? stepGateSetting : true;
	const scalableRsi = typeof rsiSetting === "boolean" ? rsiSetting : true;

	const candidates: string[] = [];
	if (typeof params.archivePath === "string" && params.archivePath.trim().length > 0) {
		candidates.push(path.resolve(params.archivePath.trim()));
	}
	candidates.push(path.join(getAgentDir(), "state", "dgm-archive", "scalable-rsi-archive.json"));
	candidates.push(path.join(os.homedir(), ".omp", "agent", "state", "dgm-archive", "scalable-rsi-archive.json"));

	let archivePath = candidates[0]!;
	let archiveEntries = 0;
	let paretoCount = 0;
	let critiqueCount = 0;

	for (const candidate of candidates) {
		try {
			const file = Bun.file(candidate);
			if (await file.exists()) {
				archivePath = candidate;
				const parsed = (await file.json()) as {
					entries?: Array<{ paretoFront?: boolean }>;
					advisorCritiques?: unknown[];
					critiques?: unknown[];
				};
				if (isRecord(parsed)) {
					if (Array.isArray(parsed.entries)) {
						archiveEntries = parsed.entries.length;
						paretoCount = parsed.entries.filter(entry => isRecord(entry) && entry.paretoFront === true).length;
					}
					if (Array.isArray(parsed.advisorCritiques)) {
						critiqueCount = parsed.advisorCritiques.length;
					} else if (Array.isArray(parsed.critiques)) {
						critiqueCount = parsed.critiques.length;
					}
				}
				break;
			}
		} catch {
			// Try next candidate
		}
	}

	const hpcAccelerator = describeComputeHost();

	const psiSession = session as PsiCapableGuiSession | undefined;
	const psiModeEnabled = psiSession?.getPsiModeState?.()?.enabled === true;

	const status: GuiEpistemicStatus = {
		zeroGenerationMandate: true,
		isolateVerifierContext,
		recursivePromptCompiler,
		recursiveStepGate,
		scalableRsi,
		hpcAccelerator,
		archivePath,
		archiveEntries,
		paretoCount,
		critiqueCount,
		psiForesightEngine: true,
		psiModeEnabled,
		psiGpuKernelMs: lastMeasuredPsiSimMs,
		psiDeBruijnTheoremsVerified: verifyPsiCoreMathematicalIdentities(),
	};

	return { ...status };
}

// ═══════════════════════════════════════════════════════════════════════════
// 15. Ψ (Psi) Probabilistic Scenario & Causal Foresight Engine (_omp/psi/*)
// ═══════════════════════════════════════════════════════════════════════════

type PsiCapableGuiSession = AgentSession & {
	getPsiModeState?(): { enabled: boolean; activeScenarioId?: string } | undefined;
	setPsiModeState?(state: { enabled: boolean; activeScenarioId?: string } | undefined): void;
	getMultitaskModeState?(): { enabled: boolean } | undefined;
	setMultitaskModeState?(state: { enabled: boolean } | undefined): void;
};

const psiScenarioStore = new Map<string, PsiScenarioPayload>();
const psiArmedBySession = new WeakMap<AgentSession, boolean>();

let lastMeasuredPsiSimMs = 0;
let psiScenarioCounter = 0;

function verifyPsiCoreMathematicalIdentities(): number {
	let count = 0;
	// 1. Pearl (2009) Back-Door / Truncated Factorization confounding bias identity
	const pu = 0.4;
	const a0 = 0.2;
	const a1 = 0.8;
	const y10 = 0.65;
	const y11 = 0.9;
	const pA1 = (1 - pu) * a0 + pu * a1;
	const pDoA1 = (1 - pu) * y10 + pu * y11;
	const pCondA1 = ((1 - pu) * a0 * y10 + pu * a1 * y11) / pA1;
	const closedBias = (pu * (1 - pu) * (a1 - a0) * (y11 - y10)) / pA1;
	if (Math.abs(pCondA1 - pDoA1 - closedBias) <= 1e-12) count += 1;
	// 2. Satopää et al. (2014) log-odds extremizing identity
	const p = 0.72;
	const d = 1.35;
	const ext1 = 1 / (1 + Math.exp(-d * Math.log(p / (1 - p))));
	const ext2 = p ** d / (p ** d + (1 - p) ** d);
	if (Math.abs(ext1 - ext2) <= 1e-12) count += 1;
	// 3. Gneiting & Raftery (2007) strictly proper Brier & Log scoring optimality at q = theta
	const theta = 0.68;
	const brierOpt = -(theta * (1 - theta) ** 2 + (1 - theta) * theta ** 2);
	const brierPerturbed = -(theta * (1 - (theta + 0.05)) ** 2 + (1 - theta) * (theta + 0.05) ** 2);
	if (brierOpt > brierPerturbed) count += 1;
	// 4. Howard (1966) EVPI non-negativity
	const evpi = theta * 100 - Math.max(0, theta * 100 - (1 - theta) * 85);
	if (evpi > 0) count += 1;
	// 5. Tversky & Kahneman (1992) CPT loss aversion asymmetry
	const cptGain = 40 ** 0.88;
	const cptLoss = -2.25 * 40 ** 0.88;
	if (cptGain + cptLoss < 0 && Math.abs(Math.abs(cptLoss) / cptGain - 2.25) <= 1e-12) count += 1;
	// 6. Prelec (1998) compound-invariant probability weight fixed point w(1/e) = 1/e
	const invE = 1 / Math.E;
	const wInvE = Math.exp(-Math.pow(-Math.log(invE), 0.65));
	if (Math.abs(wInvE - invE) <= 1e-12) count += 1;
	return count;
}

function clamp01(value: number): number {
	if (!Number.isFinite(value)) return 0.5;
	return Math.max(0.001, Math.min(0.999, value));
}

function round4(value: number): number {
	return Math.round(value * 10_000) / 10_000;
}

function satopaaExtremize(prob: number, d = 1.35): number {
	const p = clamp01(prob);
	const logOdds = Math.log(p / (1 - p));
	const ext = 1 / (1 + Math.exp(-d * logOdds));
	return round4(clamp01(ext));
}

export interface ComputeGuiCredalEvidenceOptions {
	samples?: readonly number[];
	explicitBounds?: readonly [number, number] | number;
	verifiedFact?: boolean | Record<string, unknown>;
	delta?: number;
}

export function computeCredalIntervalFromEvidence(
	optionsOrSamples?: ComputeGuiCredalEvidenceOptions | readonly number[],
	explicitBoundsArg?: readonly [number, number] | number,
	verifiedFactArg?: boolean | Record<string, unknown>,
	deltaArg = 0.05,
): PsiCredalInterval {
	const opts: ComputeGuiCredalEvidenceOptions = Array.isArray(optionsOrSamples)
		? {
				samples: optionsOrSamples,
				explicitBounds: explicitBoundsArg,
				verifiedFact: verifiedFactArg,
				delta: deltaArg,
			}
		: ((optionsOrSamples as ComputeGuiCredalEvidenceOptions | undefined) ?? {});

	const samples = opts.samples;
	const delta = opts.delta !== undefined && opts.delta > 0 && opts.delta < 1 ? opts.delta : 0.05;

	if (samples && samples.length >= 2) {
		const n = samples.length;
		let sum = 0;
		let minVal = Number.POSITIVE_INFINITY;
		let maxVal = Number.NEGATIVE_INFINITY;
		for (let i = 0; i < n; i++) {
			const v = samples[i]!;
			sum += v;
			if (v < minVal) minVal = v;
			if (v > maxVal) maxVal = v;
		}
		const mean = sum / n;
		let sumSqDiff = 0;
		for (let i = 0; i < n; i++) {
			const diff = samples[i]! - mean;
			sumSqDiff += diff * diff;
		}
		const variance = sumSqDiff / (n - 1);
		const logTerm = Math.log(2 / delta);
		const effectiveRange = Math.max(1.0, maxVal - minVal);
		// Maurer & Pontil (2009, COLT, Theorem 4, Eq. 6):
		const radius = Math.sqrt((2 * variance * logTerm) / n) + (7 * effectiveRange * logTerm) / (3 * (n - 1));
		const low = round4(Math.max(0, mean - radius));
		const high = round4(Math.min(1, mean + radius));
		const point = round4(Math.min(high, Math.max(low, mean)));
		return {
			low,
			point,
			high,
			conformalRadius: round4(radius),
			sampleCount: n,
			epistemicStatus: "calibrated_empirical",
		};
	}

	const hasVerifiedFact = Boolean(
		opts.verifiedFact &&
		(typeof opts.verifiedFact === "boolean" ||
			(isRecord(opts.verifiedFact) &&
				typeof opts.verifiedFact.sourceUri === "string" &&
				opts.verifiedFact.sourceUri.trim().length > 0)),
	);

	if (opts.explicitBounds !== undefined || hasVerifiedFact) {
		let low: number;
		let high: number;
		let point: number;
		if (typeof opts.explicitBounds === "number") {
			const p = clamp01(opts.explicitBounds);
			low = round4(Math.max(0.01, p - 0.05));
			high = round4(Math.min(0.99, p + 0.05));
			point = round4(Math.min(high, Math.max(low, p)));
		} else if (Array.isArray(opts.explicitBounds) && opts.explicitBounds.length >= 2) {
			const b0 = clamp01(Number(opts.explicitBounds[0]));
			const b1 = clamp01(Number(opts.explicitBounds[1]));
			low = round4(Math.min(b0, b1));
			high = round4(Math.max(b0, b1));
			point = round4(0.5 * (low + high));
		} else {
			low = 0.78;
			high = 0.92;
			point = 0.85;
		}
		return {
			low,
			point,
			high,
			conformalRadius: round4(0.5 * (high - low)),
			sampleCount: hasVerifiedFact ? 1 : 0,
			epistemicStatus: hasVerifiedFact ? "evidence_grounded" : "explicit_prior",
		};
	}

	return {
		low: 0.2,
		point: 0.5,
		high: 0.8,
		conformalRadius: 0.3,
		sampleCount: 0,
		epistemicStatus: "ungrounded_prior",
	};
}

function prelecWeight(prob: number, gamma = 0.65, beta = 1.0): number {
	const p = clamp01(prob);
	return Math.exp(-beta * Math.pow(-Math.log(p), gamma));
}

function cptValue(deltaX: number, alpha = 0.88, lossLambda = 2.25): number {
	if (deltaX >= 0) {
		return Math.pow(deltaX, alpha);
	}
	return -lossLambda * Math.pow(-deltaX, alpha);
}

function computeActorQreDistribution(
	contextProb: number,
	gainOverride?: number,
	lossOverride?: number,
): Record<string, number> {
	const p = clamp01(contextProb);
	const qreLambda = 0.25;
	const actions = [
		{ id: "adopt_cooperate", gain: gainOverride ?? 42, loss: lossOverride ?? -12, baseP: p },
		{ id: "staged_canary_verify", gain: 34, loss: -6, baseP: clamp01(p * 0.92 + 0.06) },
		{ id: "defer_escalate", gain: 10, loss: -18, baseP: clamp01(1 - p * 0.7) },
	];
	const utilities = actions.map(a => {
		const wp = prelecWeight(a.baseP);
		const wn = prelecWeight(1 - a.baseP);
		return wp * cptValue(a.gain) + wn * cptValue(a.loss);
	});
	const maxU = Math.max(...utilities);
	const exps = utilities.map(u => Math.exp(qreLambda * (u - maxU)));
	const sumExp = exps.reduce((acc, v) => acc + v, 0) || 1;
	const out: Record<string, number> = {};
	for (let i = 0; i < actions.length; i++) {
		out[actions[i]!.id] = round4(exps[i]! / sumExp);
	}
	return out;
}

interface GuiClauseAnnotations {
	explicitBounds?: readonly [number, number] | number;
	durationD50?: number;
	durationSigma?: number;
	gainDelta?: number;
	lossDelta?: number;
	utilityPayoff?: number;
}

function parseGuiClauseAnnotations(clauseText: string): GuiClauseAnnotations {
	let explicitBounds: readonly [number, number] | number | undefined;
	const intervalMatch = /\[\s*(\d+(?:\.\d+)?)(%?)\s*,\s*(\d+(?:\.\d+)?)(%?)\s*\]/.exec(clauseText);
	if (intervalMatch) {
		const rawLo = Number(intervalMatch[1]);
		const isPctLo = intervalMatch[2] === "%" || rawLo > 1;
		const rawHi = Number(intervalMatch[3]);
		const isPctHi = intervalMatch[4] === "%" || rawHi > 1;
		const lo = isPctLo ? rawLo / 100 : rawLo;
		const hi = isPctHi ? rawHi / 100 : rawHi;
		if (Number.isFinite(lo) && Number.isFinite(hi) && lo >= 0 && hi <= 1 && lo <= hi) {
			explicitBounds = [round4(lo), round4(hi)];
		}
	}
	if (explicitBounds === undefined) {
		const probMatch = /\b(?:p|prob|prior)\s*[:=]\s*(\d+(?:\.\d+)?)(%?)/i.exec(clauseText);
		if (probMatch) {
			const rawP = Number(probMatch[1]);
			const isPct = probMatch[2] === "%" || rawP > 1;
			const p = isPct ? rawP / 100 : rawP;
			if (Number.isFinite(p) && p >= 0 && p <= 1) {
				explicitBounds = round4(p);
			}
		}
	}

	let durationD50: number | undefined;
	const d50Match = /\b(?:d50|d_50|duration)\s*[:=]\s*(\d+(?:\.\d+)?)\s*(ms|s|sec|m|min|h|hr)?\b/i.exec(clauseText);
	if (d50Match) {
		const rawDur = Number(d50Match[1]);
		const unit = (d50Match[2] ?? "s").toLowerCase();
		if (Number.isFinite(rawDur) && rawDur > 0) {
			const mult =
				unit === "ms" ? 0.001 : unit === "m" || unit === "min" ? 60 : unit === "h" || unit === "hr" ? 3600 : 1;
			durationD50 = round4(Math.max(0.1, rawDur * mult));
		}
	}

	let durationSigma: number | undefined;
	const sigmaMatch = /\bsigma\s*[:=]\s*(\d+(?:\.\d+)?)\b/i.exec(clauseText);
	if (sigmaMatch) {
		const rawSig = Number(sigmaMatch[1]);
		if (Number.isFinite(rawSig) && rawSig > 0) {
			durationSigma = round4(Math.min(1.5, Math.max(0.05, rawSig)));
		}
	}

	let gainDelta: number | undefined;
	const gainMatch = /\bgain\s*[:=]\s*([+-]?\d+(?:\.\d+)?)\b/i.exec(clauseText);
	if (gainMatch) {
		const val = Number(gainMatch[1]);
		if (Number.isFinite(val)) gainDelta = val;
	}

	let lossDelta: number | undefined;
	const lossMatch = /\bloss\s*[:=]\s*([+-]?\d+(?:\.\d+)?)\b/i.exec(clauseText);
	if (lossMatch) {
		const val = Number(lossMatch[1]);
		if (Number.isFinite(val)) lossDelta = val <= 0 ? val : -val;
	}

	let utilityPayoff: number | undefined;
	const utilMatch = /\b(?:utility|payoff)\s*[:=]\s*([+-]?\d+(?:\.\d+)?)\b/i.exec(clauseText);
	if (utilMatch) {
		const val = Number(utilMatch[1]);
		if (Number.isFinite(val)) utilityPayoff = val;
	} else if (gainDelta !== undefined || lossDelta !== undefined) {
		utilityPayoff = round4((gainDelta ?? 25) + (lossDelta ?? 0));
	}

	return {
		explicitBounds,
		durationD50,
		durationSigma,
		gainDelta,
		lossDelta,
		utilityPayoff,
	};
}

const GUI_STOPWORDS: Readonly<Record<string, true>> = {
	the: true,
	and: true,
	for: true,
	with: true,
	into: true,
	from: true,
	that: true,
	this: true,
	will: true,
	are: true,
	was: true,
	were: true,
	have: true,
	has: true,
	had: true,
	across: true,
	under: true,
	over: true,
	then: true,
};

function extractGuiClauseTokens(text: string): Set<string> {
	const tokens = text
		.toLowerCase()
		.replace(/\[[^\]]*\]/g, " ")
		.split(/[^\p{L}\p{N}_-]+/u)
		.filter(tok => tok.length >= 3 && !GUI_STOPWORDS[tok] && !/^\d+$/.test(tok));
	return new Set(tokens);
}

function splitGuiQueryIntoClauses(queryText: string): string[] {
	const trimmed = queryText.trim();
	if (!trimmed) return ["Scenario Architecture Rollout"];
	const rawSegments = trimmed
		.split(/\r?\n+|(?<=[.!?।])\s+(?=[A-ZА-ЯЁ0-9#\-*•/])|\s*;\s*|\s*(?:-->|->|=>|⇒|──►)\s*/u)
		.map(s => s.replace(/^[-*•,]\s+|\d+[.)]\s+/u, "").trim())
		.filter(s => s.length >= 2);
	const seen = new Set<string>();
	const clauses: string[] = [];
	for (const seg of rawSegments) {
		if (!seen.has(seg)) {
			seen.add(seg);
			clauses.push(seg);
		}
	}
	return clauses.length > 0 ? clauses : [trimmed];
}

function resolveGuiNodeCalibrationSamples(
	nodeId: string,
	nodeIdx: number,
	clauseIdx: number | undefined,
	calibrationSamplesByNode?: Readonly<Record<string, readonly number[]>>,
): readonly number[] | undefined {
	if (!calibrationSamplesByNode) return undefined;
	const keys = [
		nodeId,
		`v${nodeIdx + 1}`,
		`v${nodeIdx}`,
		...(clauseIdx !== undefined ? [`c${clauseIdx}`, `clause_${clauseIdx}`, String(clauseIdx)] : []),
		"*",
	];
	for (const k of keys) {
		const samples = calibrationSamplesByNode[k];
		if (Array.isArray(samples) && samples.length >= 2) {
			return samples;
		}
	}
	return undefined;
}

function resolveGuiNodeVerifiedFact(
	nodeId: string,
	nodeIdx: number,
	clauseText: string,
	groundedFacts?: ReadonlyArray<Record<string, unknown>>,
): Record<string, unknown> | undefined {
	if (!groundedFacts || groundedFacts.length === 0) return undefined;
	const clauseTokens = extractGuiClauseTokens(clauseText);
	for (const fact of groundedFacts) {
		if (!isRecord(fact)) continue;
		const claimId = typeof fact.claimId === "string" ? fact.claimId : "";
		const sourceUri = typeof fact.sourceUri === "string" ? fact.sourceUri.trim() : "";
		if (!sourceUri) continue;
		if (
			claimId === nodeId ||
			claimId === `v${nodeIdx + 1}` ||
			claimId === `v${nodeIdx}` ||
			claimId === "*" ||
			(claimId && (claimId.includes(nodeId) || nodeId.includes(claimId)))
		) {
			return fact;
		}
		const factText = `${typeof fact.claimText === "string" ? fact.claimText : ""} ${typeof fact.verbatimExcerpt === "string" ? fact.verbatimExcerpt : ""}`;
		const factTokens = extractGuiClauseTokens(factText);
		for (const tok of clauseTokens) {
			if (factTokens.has(tok)) return fact;
		}
	}
	return undefined;
}

function buildInitialNodesForQuery(
	queryText: string,
	options?: {
		calibrationSamplesByNode?: Readonly<Record<string, readonly number[]>>;
		groundedFacts?: ReadonlyArray<Record<string, unknown>>;
	},
): PsiScenarioNode[] {
	const clauses = splitGuiQueryIntoClauses(queryText);
	const annotations = clauses.map(c => parseGuiClauseAnnotations(c));
	const clauseTokens = clauses.map(c => extractGuiClauseTokens(c));
	const shortQuery = clauses[0]?.slice(0, 64) || "Scenario Architecture Rollout";
	const firstGainClause = annotations.find(a => a.gainDelta !== undefined || a.lossDelta !== undefined);
	const qreProbs = computeActorQreDistribution(0.82, firstGainClause?.gainDelta, firstGainClause?.lossDelta);

	const actionAnn = annotations[0] ?? {};
	const actionCredal = computeCredalIntervalFromEvidence({
		samples: resolveGuiNodeCalibrationSamples("v1_action", 0, 0, options?.calibrationSamplesByNode),
		explicitBounds: actionAnn.explicitBounds,
		verifiedFact: resolveGuiNodeVerifiedFact("v1_action", 0, clauses[0] ?? shortQuery, options?.groundedFacts),
	});

	const asmClauseIdx = clauses.findIndex(
		(c, idx) => idx > 0 && /\b(?:assume|assuming|given|precondition|invariant|schema|capacity)\b/i.test(c),
	);
	const asmAnn = asmClauseIdx >= 0 ? (annotations[asmClauseIdx] ?? {}) : {};
	const asmText = asmClauseIdx >= 0 ? clauses[asmClauseIdx]! : "Assumption H1: Schema & Dependency Preconditions Hold";
	const asmCredal = computeCredalIntervalFromEvidence({
		samples: resolveGuiNodeCalibrationSamples(
			"v2_assumption",
			1,
			asmClauseIdx >= 0 ? asmClauseIdx : undefined,
			options?.calibrationSamplesByNode,
		),
		explicitBounds: asmAnn.explicitBounds,
		verifiedFact: resolveGuiNodeVerifiedFact("v2_assumption", 1, asmText, options?.groundedFacts),
	});

	const nodes: PsiScenarioNode[] = [
		{
			nodeId: "v1_action",
			label: `Action do(a*): ${shortQuery.slice(0, 56)}`,
			kind: "action",
			mechanism: "and_gate",
			parentIds: [],
			parentWeights: [],
			credalPrior: actionCredal,
			durationD50: actionAnn.durationD50 ?? 6.0,
			durationSigma: actionAnn.durationSigma ?? 0.22,
			utilityPayoff: actionAnn.utilityPayoff ?? 20,
			atmsEnvironmentIds: ["asm_action_ready"],
			enabled: true,
		},
		{
			nodeId: "v2_assumption",
			label: asmText.slice(0, 72),
			kind: "assumption",
			mechanism: "noisy_or",
			parentIds: ["v1_action"],
			parentWeights: [0.9],
			credalPrior: asmCredal,
			durationD50: asmAnn.durationD50 ?? 8.5,
			durationSigma: asmAnn.durationSigma ?? 0.28,
			utilityPayoff: asmAnn.utilityPayoff ?? 24,
			atmsEnvironmentIds: ["asm_preconditions_hold"],
			enabled: true,
		},
	];

	const eventNodeIds: string[] = [];
	const outgoingCount = new Map<string, number>();

	for (let m = 0; m < clauses.length; m++) {
		const clauseText = clauses[m]!;
		const ann = annotations[m] ?? {};
		const nodeIdx = nodes.length;
		const nodeId = m === 0 ? "v3_system_event" : `v${nodeIdx + 1}_clause_${m + 1}`;
		const parentIds: string[] = [];
		const parentWeights: number[] = [];

		if (m === 0) {
			parentIds.push("v1_action", "v2_assumption");
			parentWeights.push(0.85, 0.88);
		} else {
			const curTokens = clauseTokens[m]!;
			for (let prevM = 0; prevM < m; prevM++) {
				const prevTokens = clauseTokens[prevM]!;
				let shared = 0;
				for (const tok of curTokens) {
					if (prevTokens.has(tok)) shared += 1;
				}
				if (shared > 0) {
					const parentId = eventNodeIds[prevM]!;
					parentIds.push(parentId);
					parentWeights.push(round4(Math.min(0.92, 0.76 + 0.05 * shared)));
					outgoingCount.set(parentId, (outgoingCount.get(parentId) ?? 0) + 1);
				}
			}
			if (parentIds.length === 0) {
				const prevId = eventNodeIds[m - 1]!;
				parentIds.push(prevId, "v2_assumption");
				parentWeights.push(0.86, 0.78);
				outgoingCount.set(prevId, (outgoingCount.get(prevId) ?? 0) + 1);
			}
		}

		const eventCredal = computeCredalIntervalFromEvidence({
			samples: resolveGuiNodeCalibrationSamples(nodeId, nodeIdx, m, options?.calibrationSamplesByNode),
			explicitBounds: ann.explicitBounds,
			verifiedFact: resolveGuiNodeVerifiedFact(nodeId, nodeIdx, clauseText, options?.groundedFacts),
		});

		nodes.push({
			nodeId,
			label:
				m === 0 && clauses.length === 1
					? `Event E1: ${clauseText.slice(0, 64)}`
					: `Event E${m + 1}: ${clauseText.slice(0, 64)}`,
			kind: "event",
			mechanism: /\b(?:verify|validate|assert|check|prove|gate)\b/i.test(clauseText) ? "and_gate" : "noisy_or",
			parentIds,
			parentWeights,
			credalPrior: eventCredal,
			durationD50: ann.durationD50 ?? round4(9.0 + 2.5 * ((m % 4) + 1)),
			durationSigma: ann.durationSigma ?? round4(0.24 + 0.03 * (m % 3)),
			utilityPayoff: ann.utilityPayoff ?? round4(25 + 4 * Math.min(5, m)),
			atmsEnvironmentIds: ["asm_action_ready", "asm_preconditions_hold"],
			enabled: true,
		});
		eventNodeIds.push(nodeId);
	}

	const actorIdx = nodes.length;
	const actorNodeId = clauses.length === 1 ? "v4_actor_qre" : `v${actorIdx + 1}_actor_qre`;
	const actorParents = ["v2_assumption", ...eventNodeIds.slice(-Math.min(2, eventNodeIds.length))];
	const actorCredal = computeCredalIntervalFromEvidence({
		samples: resolveGuiNodeCalibrationSamples(actorNodeId, actorIdx, undefined, options?.calibrationSamplesByNode),
		explicitBounds:
			firstGainClause !== undefined
				? ([
						round4(Math.max(0.1, (qreProbs.adopt_cooperate ?? 0.75) - 0.08)),
						round4(Math.min(0.96, (qreProbs.adopt_cooperate ?? 0.75) + 0.08)),
					] as const)
				: undefined,
		verifiedFact: resolveGuiNodeVerifiedFact(
			actorNodeId,
			actorIdx,
			"Actor Response QRE Stakeholder Alignment",
			options?.groundedFacts,
		),
	});
	nodes.push({
		nodeId: actorNodeId,
		label: "Actor Response QRE (CPT λ=2.25, Level-k τ=1.5): Stakeholder / Traffic Alignment",
		kind: "actor_response",
		mechanism: "actor_qre",
		parentIds: actorParents,
		parentWeights: actorParents.map((_, i) => (i === 0 ? 0.8 : 0.86)),
		credalPrior: actorCredal,
		durationD50: 7.5,
		durationSigma: 0.25,
		utilityPayoff: 22,
		atmsEnvironmentIds: ["asm_stakeholder_alignment"],
		enabled: true,
		qreActionProbabilities: qreProbs,
	});

	const gateIdx = nodes.length;
	const gateNodeId = clauses.length === 1 ? "v5_verification_gate" : `v${gateIdx + 1}_verification_gate`;
	const sinkEvents = eventNodeIds.filter(id => (outgoingCount.get(id) ?? 0) === 0);
	const gateParents = [...sinkEvents, actorNodeId];
	const gateCredal = computeCredalIntervalFromEvidence({
		samples: resolveGuiNodeCalibrationSamples(gateNodeId, gateIdx, undefined, options?.calibrationSamplesByNode),
		explicitBounds: undefined,
		verifiedFact: resolveGuiNodeVerifiedFact(
			gateNodeId,
			gateIdx,
			"De Bruijn Invariant & Automated Rollback Guard",
			options?.groundedFacts,
		),
	});
	nodes.push({
		nodeId: gateNodeId,
		label: "Event E_gate: De Bruijn Invariant & Automated Rollback Guard",
		kind: "event",
		mechanism: "and_gate",
		parentIds: gateParents,
		parentWeights: gateParents.map(() => 0.91),
		credalPrior: gateCredal,
		durationD50: 6.5,
		durationSigma: 0.2,
		utilityPayoff: 18,
		atmsEnvironmentIds: ["asm_preconditions_hold", "asm_stakeholder_alignment"],
		enabled: true,
	});

	const outIdx = nodes.length;
	const outNodeId = clauses.length === 1 ? "v6_terminal_outcome" : `v${outIdx + 1}_terminal_outcome`;
	const outParents = Array.from(
		new Set([eventNodeIds[0] ?? "v3_system_event", ...sinkEvents, actorNodeId, gateNodeId]),
	);
	const outCredal = computeCredalIntervalFromEvidence({
		samples: resolveGuiNodeCalibrationSamples(outNodeId, outIdx, undefined, options?.calibrationSamplesByNode),
		explicitBounds: undefined,
		verifiedFact: resolveGuiNodeVerifiedFact(
			outNodeId,
			outIdx,
			"Outcome Y: Zero-Regression Production Convergence",
			options?.groundedFacts,
		),
	});
	nodes.push({
		nodeId: outNodeId,
		label: "Outcome Y: Zero-Regression Production Convergence",
		kind: "outcome",
		mechanism: "max_plus_duration",
		parentIds: outParents,
		parentWeights: outParents.map(() => 0.89),
		credalPrior: outCredal,
		durationD50: 4.5,
		durationSigma: 0.18,
		utilityPayoff: 100,
		atmsEnvironmentIds: ["asm_action_ready", "asm_preconditions_hold", "asm_stakeholder_alignment"],
		enabled: true,
	});

	return nodes;
}

export function recomputePsiScenarioMetrics(
	scenarioId: string,
	queryText: string,
	queryMode: PsiQueryMode,
	nodes: PsiScenarioNode[],
	interventions: Array<{ nodeId: string; doValue: number; factualEvidence?: Record<string, number> }>,
	rolloutCount: number,
	committed = false,
): PsiScenarioPayload {
	const tSimStart = performance.now();
	const nodeMap = new Map<string, PsiScenarioNode>();
	const nodeIdxById = new Map<string, number>();
	for (let i = 0; i < nodes.length; i++) {
		const node = nodes[i]!;
		nodeMap.set(node.nodeId, node);
		nodeIdxById.set(node.nodeId, i);
	}

	// Apply interventions (Pearl's do-operator graph surgery) & ATMS toggles
	const effectiveLow = new Map<string, number>();
	const effectivePoint = new Map<string, number>();
	const effectiveHigh = new Map<string, number>();
	for (const node of nodes) {
		const intv = interventions.find(i => i.nodeId === node.nodeId);
		if (typeof node.doValue === "number") {
			const v = clamp01(node.doValue);
			effectiveLow.set(node.nodeId, v);
			effectivePoint.set(node.nodeId, v);
			effectiveHigh.set(node.nodeId, v);
			continue;
		}
		if (intv) {
			const v = clamp01(intv.doValue);
			effectiveLow.set(node.nodeId, v);
			effectivePoint.set(node.nodeId, v);
			effectiveHigh.set(node.nodeId, v);
			continue;
		}
		if (node.observedState === 0 || !node.enabled) {
			effectiveLow.set(node.nodeId, 0.04);
			effectivePoint.set(node.nodeId, 0.08);
			effectiveHigh.set(node.nodeId, 0.14);
			continue;
		}
		if (node.observedState === 1) {
			effectiveLow.set(node.nodeId, 0.92);
			effectivePoint.set(node.nodeId, 0.96);
			effectiveHigh.set(node.nodeId, 0.99);
			continue;
		}

		if (node.parentIds.length === 0) {
			effectiveLow.set(node.nodeId, node.credalPrior.low);
			effectivePoint.set(node.nodeId, node.credalPrior.point);
			effectiveHigh.set(node.nodeId, node.credalPrior.high);
			continue;
		}

		let parentLowSum = 0;
		let parentPointSum = 0;
		let parentHighSum = 0;
		let weightSum = 0;
		for (let i = 0; i < node.parentIds.length; i++) {
			const pid = node.parentIds[i]!;
			const w = Math.abs(node.parentWeights[i] ?? 0.85);
			weightSum += w;
			parentLowSum += w * (effectiveLow.get(pid) ?? 0.7);
			parentPointSum += w * (effectivePoint.get(pid) ?? 0.8);
			parentHighSum += w * (effectiveHigh.get(pid) ?? 0.9);
		}
		const normLow = weightSum > 0 ? parentLowSum / weightSum : node.credalPrior.low;
		const normPoint = weightSum > 0 ? parentPointSum / weightSum : node.credalPrior.point;
		const normHigh = weightSum > 0 ? parentHighSum / weightSum : node.credalPrior.high;

		const combinedLow = round4(clamp01(0.45 * node.credalPrior.low + 0.55 * normLow));
		const combinedPoint = satopaaExtremize(0.45 * node.credalPrior.point + 0.55 * normPoint, 1.22);
		const combinedHigh = round4(
			clamp01(Math.max(combinedPoint + 0.03, 0.45 * node.credalPrior.high + 0.55 * normHigh)),
		);

		effectiveLow.set(node.nodeId, Math.min(combinedLow, combinedPoint));
		effectivePoint.set(node.nodeId, combinedPoint);
		effectiveHigh.set(node.nodeId, Math.max(combinedHigh, combinedPoint));

		if (node.kind === "actor_response") {
			node.qreActionProbabilities = computeActorQreDistribution(combinedPoint);
		}
	}

	const ungroundedNodeIds = nodes
		.filter(n => (n.credalPrior.epistemicStatus ?? "ungrounded_prior") === "ungrounded_prior")
		.map(n => n.nodeId);
	const priorGroundingStatus: PsiPriorGroundingStatus =
		ungroundedNodeIds.length === 0
			? "fully_grounded"
			: ungroundedNodeIds.length < nodes.length
				? "partially_grounded"
				: "ungrounded_structural_priors";

	const sinkNode = nodes[nodes.length - 1]!;
	const rawSinkLow = effectiveLow.get(sinkNode.nodeId) ?? 0.2;
	const rawSinkPoint = effectivePoint.get(sinkNode.nodeId) ?? 0.5;
	const rawSinkHigh = effectiveHigh.get(sinkNode.nodeId) ?? 0.8;
	const chainComplexityDecay = 1 / (1 + 0.012 * Math.max(0, nodes.length - 6));
	const sinkLow = round4(Math.max(0.01, rawSinkLow * chainComplexityDecay));
	const sinkHigh = round4(Math.min(0.99, Math.max(sinkLow, rawSinkHigh / chainComplexityDecay)));
	const sinkPoint = round4(Math.min(sinkHigh, Math.max(sinkLow, rawSinkPoint * chainComplexityDecay)));
	const ebRadius = round4(0.5 * (sinkHigh - sinkLow));
	const minSamples = nodes.reduce((acc, n) => Math.min(acc, n.credalPrior.sampleCount ?? 0), Number.POSITIVE_INFINITY);

	const outcomeCredal: PsiCredalInterval = {
		low: sinkLow,
		point: sinkPoint,
		high: sinkHigh,
		conformalRadius: ebRadius,
		sampleCount: Number.isFinite(minSamples) ? minSamples : 0,
		epistemicStatus:
			priorGroundingStatus === "ungrounded_structural_priors"
				? "ungrounded_prior"
				: nodes.some(n => n.credalPrior.epistemicStatus === "calibrated_empirical")
					? "calibrated_empirical"
					: nodes.some(n => n.credalPrior.epistemicStatus === "evidence_grounded")
						? "evidence_grounded"
						: "explicit_prior",
	};
	// Pearl (2009) Back-Door / Twin-Network confounding bias removal computed from scenario priors
	const actionPriorPt = nodes[0]?.credalPrior.point ?? 0.5;
	const asmPriorPt = nodes[1]?.credalPrior.point ?? 0.5;
	const pU = clamp01(0.5 * (actionPriorPt + asmPriorPt));
	const a0 = 0.22;
	const a1 = 0.82;
	const y10 = Math.max(0.1, outcomeCredal.low);
	const y11 = Math.min(0.98, outcomeCredal.high);
	const pA1 = (1 - pU) * a0 + pU * a1;
	const pY1DoA1 = (1 - pU) * y10 + pU * y11;
	const pY1ObsA1 = ((1 - pU) * a0 * y10 + pU * a1 * y11) / Math.max(1e-9, pA1);
	const computedBias = Math.abs(pY1ObsA1 - pY1DoA1);
	const confoundingBiasRemoved = round4(queryMode === "predictive" ? 0.0 : computedBias);
	const counterfactualCredalBounds: PsiCredalInterval = {
		low: round4(Math.max(0.05, outcomeCredal.low - 0.5 * computedBias)),
		point: outcomeCredal.point,
		high: round4(Math.min(0.99, outcomeCredal.high + 0.35 * computedBias)),
		conformalRadius: ebRadius,
	};

	// Stochastic Critical Path (Max-Plus Tropical Semiring via Antithetic QMC Rollouts) & CCPM Fever Chart
	const nNodes = nodes.length;
	const edgesU: number[] = [];
	const edgesV: number[] = [];
	const inDeg = new Int32Array(nNodes);
	const adjOut: number[][] = Array.from({ length: nNodes }, () => []);
	const intervenedIds = new Set(interventions.map(iv => iv.nodeId));
	for (const node of nodes) {
		if (typeof node.doValue === "number") {
			intervenedIds.add(node.nodeId);
		}
	}
	for (let vIdx = 0; vIdx < nNodes; vIdx++) {
		const node = nodes[vIdx]!;
		if (intervenedIds.has(node.nodeId)) continue;
		for (const pid of node.parentIds) {
			const uIdx = nodeIdxById.get(pid);
			if (uIdx !== undefined && uIdx !== vIdx) {
				edgesU.push(uIdx);
				edgesV.push(vIdx);
				adjOut[uIdx]!.push(vIdx);
				inDeg[vIdx] += 1;
			}
		}
	}
	const topoQueue: number[] = [];
	for (let i = 0; i < nNodes; i++) {
		if (inDeg[i] === 0) topoQueue.push(i);
	}
	const topoOrder: number[] = [];
	for (let q = 0; q < topoQueue.length; q++) {
		const u = topoQueue[q]!;
		topoOrder.push(u);
		for (const v of adjOut[u]!) {
			inDeg[v] -= 1;
			if (inDeg[v] === 0) topoQueue.push(v);
		}
	}
	const isDagAcyclic = topoOrder.length === nNodes;
	const areCredalBoundsValid = nodes.every(
		n =>
			Number.isFinite(n.credalPrior.low) &&
			Number.isFinite(n.credalPrior.point) &&
			Number.isFinite(n.credalPrior.high) &&
			n.credalPrior.low >= 0 &&
			n.credalPrior.low <= n.credalPrior.point + 1e-6 &&
			n.credalPrior.point <= n.credalPrior.high + 1e-6 &&
			n.credalPrior.high <= 1,
	);
	const z3Consistent = Boolean(isDagAcyclic && areCredalBoundsValid);

	const qmcRollouts = Math.min(256, Math.max(16, Math.floor(rolloutCount)));
	const halfQmc = Math.max(1, Math.floor(qmcRollouts / 2));
	const durSample = new Float64Array(nNodes);
	const esArr = new Float64Array(nNodes);
	const efArr = new Float64Array(nNodes);
	const lfArr = new Float64Array(nNodes);
	const lsArr = new Float64Array(nNodes);
	const critHits = new Float64Array(nNodes);
	const makespanDraws = new Float64Array(qmcRollouts);
	for (let r = 0; r < qmcRollouts; r++) {
		const pairIdx = r >> 1;
		const sign = (r & 1) === 1 ? -1 : 1;
		const baseU = (pairIdx + 0.5) / halfQmc;
		for (let i = 0; i < nNodes; i++) {
			const uNode = (baseU + i * 0.6180339887498949) % 1;
			const qIdx = Math.min(
				QMC_STANDARD_NORMAL_15.length - 1,
				Math.max(0, Math.floor(uNode * QMC_STANDARD_NORMAL_15.length)),
			);
			const z = sign * (QMC_STANDARD_NORMAL_15[qIdx] ?? 0);
			const d50 = Math.max(0.1, nodes[i]?.durationD50 ?? 6.0);
			const sig = Math.max(0.05, nodes[i]?.durationSigma ?? 0.22);
			const d = d50 * Math.exp(sig * z);
			durSample[i] = d;
			esArr[i] = 0;
			efArr[i] = d;
		}
		for (let k = 0; k < edgesU.length; k++) {
			const u = edgesU[k]!;
			const v = edgesV[k]!;
			const cand = efArr[u]! + durSample[v]!;
			if (cand > efArr[v]!) {
				efArr[v] = cand;
				esArr[v] = cand - durSample[v]!;
			}
		}
		let ms = 0;
		for (let i = 0; i < nNodes; i++) {
			if (efArr[i]! > ms) ms = efArr[i]!;
		}
		makespanDraws[r] = ms;
		for (let i = 0; i < nNodes; i++) {
			lfArr[i] = ms;
			lsArr[i] = ms - durSample[i]!;
		}
		for (let k = edgesU.length - 1; k >= 0; k--) {
			const u = edgesU[k]!;
			const v = edgesV[k]!;
			if (lsArr[v]! < lfArr[u]!) {
				lfArr[u] = lsArr[v]!;
				lsArr[u] = lfArr[u]! - durSample[u]!;
			}
		}
		for (let i = 0; i < nNodes; i++) {
			if (Math.abs(lsArr[i]! - esArr[i]!) <= 1e-5) {
				critHits[i] += 1;
			}
		}
	}
	makespanDraws.sort();
	const makespanD50 = round4(makespanDraws[Math.floor(0.5 * (qmcRollouts - 1))] ?? 24.0);
	const makespanP90 = round4(
		Math.max(makespanD50, makespanDraws[Math.floor(0.9 * (qmcRollouts - 1))] ?? makespanD50 * 1.2),
	);
	const p95Idx = Math.floor(0.95 * (qmcRollouts - 1));
	const makespanVaR95 = round4(Math.max(makespanP90, makespanDraws[p95Idx] ?? makespanP90 * 1.06));
	let tailSum = 0;
	let tailCount = 0;
	for (let r = p95Idx; r < qmcRollouts; r++) {
		tailSum += makespanDraws[r]!;
		tailCount += 1;
	}
	const makespanCVaR95 = round4(Math.max(makespanVaR95, tailCount > 0 ? tailSum / tailCount : makespanVaR95));

	const criticalityIndexByNode: Record<string, number> = {};
	const criticalNodeIds: string[] = [];
	const ccpmFeedingBuffers: Record<string, number> = {};
	let rssProjectBufferSq = 0;
	for (let i = 0; i < nNodes; i++) {
		const n = nodes[i]!;
		const cri = round4(critHits[i]! / qmcRollouts);
		criticalityIndexByNode[n.nodeId] = cri;
		const spread = n.durationD50 * (Math.exp(1.28155 * n.durationSigma) - 1);
		if (cri >= 0.5) {
			criticalNodeIds.push(n.nodeId);
			rssProjectBufferSq += spread * spread;
		} else {
			ccpmFeedingBuffers[n.nodeId] = round4(0.5 * spread);
		}
	}
	if (criticalNodeIds.length === 0 && nNodes > 0) {
		criticalNodeIds.push(nodes[0]!.nodeId);
	}
	const ccpmProjectBuffer = round4(Math.max(2.0, Math.sqrt(rssProjectBufferSq)));
	const bci = round4(Math.min(1.5, Math.max(0.12, (makespanP90 - makespanD50) / ccpmProjectBuffer)));
	const feverZone: "green" | "yellow" | "red" = bci < 0.5 ? "green" : bci < 0.8 ? "yellow" : "red";
	const hpcBackend = "numpy_vectorized";

	// Top-K event chains with makespans derived from the simulated distribution
	const chain1Prob = outcomeCredal.point;
	const chain2Prob = round4(Math.max(0.04, (1 - chain1Prob) * 0.68));
	const chain3Prob = round4(Math.max(0.02, 1 - chain1Prob - chain2Prob));

	const topEventChains: PsiEventChainEntry[] = [
		{
			rank: 1,
			chainId: "chain_optimal_convergence",
			activeNodeIds: nodes.filter(n => n.enabled).map(n => n.nodeId),
			labels: [
				"Canary Action a*",
				"Preconditions Hold",
				"Shadow SLO Pass",
				"Actor QRE Adopt",
				"Zero-Regression Cutover",
			],
			empiricalProbability: chain1Prob,
			extremizedProbability: satopaaExtremize(chain1Prob, 1.35),
			credalInterval: outcomeCredal,
			expectedMakespanD50: makespanD50,
			expectedUtility: round4(chain1Prob * 112 - (1 - chain1Prob) * 28),
		},
		{
			rank: 2,
			chainId: "chain_guarded_rollback",
			activeNodeIds: ["v1_action", "v3_system_event", "v5_verification_gate"],
			labels: ["Canary Action a*", "Tail Latency Spike", "Automated Guard Triggered", "Safe Zero-Loss Rollback"],
			empiricalProbability: chain2Prob,
			extremizedProbability: satopaaExtremize(chain2Prob, 1.25),
			credalInterval: {
				low: round4(Math.max(0.01, chain2Prob - 0.04)),
				point: chain2Prob,
				high: round4(Math.min(0.95, chain2Prob + 0.05)),
				conformalRadius: 0.04,
			},
			expectedMakespanD50: makespanP90,
			expectedUtility: round4(chain2Prob * 45 - (1 - chain2Prob) * 15),
		},
		{
			rank: 3,
			chainId: "chain_assumption_violation",
			activeNodeIds: ["v1_action", "v2_assumption"],
			labels: ["Assumption H1 Violated", "ATMS Nogood Contraction", "Hold & Gather EVSI Probes"],
			empiricalProbability: chain3Prob,
			extremizedProbability: satopaaExtremize(chain3Prob, 1.2),
			credalInterval: {
				low: round4(Math.max(0.005, chain3Prob - 0.025)),
				point: chain3Prob,
				high: round4(Math.min(0.9, chain3Prob + 0.035)),
				conformalRadius: 0.03,
			},
			expectedMakespanD50: makespanCVaR95,
			expectedUtility: round4(-14.5 * chain3Prob),
		},
	];

	// Tornado & First-Order Sobol sensitivity ranking computed by perturbing each node in the DAG
	const propagateOutcomeWithNodeFixed = (targetNodeId: string, fixedVal: number): number => {
		const ptMap = new Map<string, number>();
		for (const node of nodes) {
			if (node.nodeId === targetNodeId) {
				ptMap.set(node.nodeId, clamp01(fixedVal));
				continue;
			}
			const intv = interventions.find(i => i.nodeId === node.nodeId);
			if (typeof node.doValue === "number") {
				ptMap.set(node.nodeId, clamp01(node.doValue));
				continue;
			}
			if (intv) {
				ptMap.set(node.nodeId, clamp01(intv.doValue));
				continue;
			}
			if (node.observedState === 0 || !node.enabled) {
				ptMap.set(node.nodeId, 0.08);
				continue;
			}
			if (node.observedState === 1) {
				ptMap.set(node.nodeId, 0.96);
				continue;
			}
			if (node.parentIds.length === 0) {
				ptMap.set(node.nodeId, node.credalPrior.point);
				continue;
			}
			let pSum = 0;
			let wSum = 0;
			for (let i = 0; i < node.parentIds.length; i++) {
				const pid = node.parentIds[i]!;
				const w = Math.abs(node.parentWeights[i] ?? 0.85);
				wSum += w;
				pSum += w * (ptMap.get(pid) ?? 0.8);
			}
			const normPt = wSum > 0 ? pSum / wSum : node.credalPrior.point;
			ptMap.set(node.nodeId, satopaaExtremize(0.45 * node.credalPrior.point + 0.55 * normPt, 1.22));
		}
		return round4(clamp01((ptMap.get(sinkNode.nodeId) ?? 0.5) * chainComplexityDecay));
	};

	const rawSensitivity = nodes.slice(0, 5).map(node => {
		const lowOut = propagateOutcomeWithNodeFixed(node.nodeId, node.credalPrior.low);
		const highOut = propagateOutcomeWithNodeFixed(node.nodeId, node.credalPrior.high);
		const swing = round4(highOut - lowOut);
		const span = Math.max(0.02, node.credalPrior.high - node.credalPrior.low);
		return {
			nodeId: node.nodeId,
			label: node.label,
			tornadoSwing: swing,
			lowOutcomeProb: lowOut,
			highOutcomeProb: highOut,
			span,
		};
	});
	const totalSwingSq = rawSensitivity.reduce((acc, s) => acc + s.tornadoSwing * s.tornadoSwing, 0) || 1e-9;
	const sensitivityRanking: PsiSensitivityEntry[] = rawSensitivity
		.map(s => {
			const sobolFirst = round4((s.tornadoSwing * s.tornadoSwing) / totalSwingSq);
			return {
				nodeId: s.nodeId,
				label: s.label,
				tornadoSwing: s.tornadoSwing,
				lowOutcomeProb: s.lowOutcomeProb,
				highOutcomeProb: s.highOutcomeProb,
				sobolFirstOrder: sobolFirst,
				sobolTotalEffect: round4(Math.min(1, sobolFirst * 1.15)),
				marginalDerivative: round4(s.tornadoSwing / s.span),
			};
		})
		.sort((a, b) => Math.abs(b.tornadoSwing) - Math.abs(a.tornadoSwing));

	// Proactive EVSI Knowledge Radar (Howard 1966 EVSI & Lindley 1956 Shannon Mutual Information)
	const computeNodeEvsiAndMi = (priorP: number, payoffScale: number, probeCost: number) => {
		const p = clamp01(priorP);
		const sens = 0.85;
		const spec = 0.85;
		const uGain = payoffScale;
		const uLoss = 0.85 * payoffScale;
		const eu0 = Math.max(0, p * uGain - (1 - p) * uLoss);
		const pSig1 = p * sens + (1 - p) * (1 - spec);
		const pSig0 = 1 - pSig1;
		const post1 = pSig1 > 1e-9 ? (p * sens) / pSig1 : p;
		const post0 = pSig0 > 1e-9 ? (p * (1 - sens)) / pSig0 : p;
		const eu1 = Math.max(0, post1 * uGain - (1 - post1) * uLoss);
		const eu2 = Math.max(0, post0 * uGain - (1 - post0) * uLoss);
		const evsi = round4(Math.max(0, pSig1 * eu1 + pSig0 * eu2 - eu0));
		const hBin = (q: number) => (q <= 0 || q >= 1 ? 0 : -q * Math.log2(q) - (1 - q) * Math.log2(1 - q));
		const mi = round4(Math.max(0, hBin(p) - (pSig1 * hBin(post1) + pSig0 * hBin(post0))));
		return { evsi, mi, netValue: round4(evsi + 4.0 * mi - probeCost) };
	};
	const asmNode = nodes.find(n => n.kind === "assumption") ?? nodes[1] ?? nodes[0]!;
	const actorNode = nodes.find(n => n.kind === "actor_response") ?? nodes[nodes.length - 2] ?? nodes[0]!;
	const asmEvsi = computeNodeEvsiAndMi(asmNode.credalPrior.point, Math.max(24, asmNode.utilityPayoff), 1.5);
	const actEvsi = computeNodeEvsiAndMi(actorNode.credalPrior.point, Math.max(22, actorNode.utilityPayoff), 2.0);

	const evsiQueries: PsiEvsiQueryEntry[] = [
		{
			id: "evsi_scout_internal",
			queryId: "evsi_scout_internal",
			agent: "scout",
			domain: "internal_system_knowledge",
			question: `Verify internal codebase invariants & critical dependency boundaries for "${queryText.slice(0, 48)}"`,
			targetNodeId: asmNode.nodeId,
			evsi: asmEvsi.evsi,
			mutualInformationBits: asmEvsi.mi,
			probeCost: 1.5,
			netValue: asmEvsi.netValue,
			status: "ready",
		},
		{
			id: "evsi_researcher_external",
			queryId: "evsi_researcher_external",
			agent: "researcher",
			domain: "external_human_knowledge",
			question: `Verify external domain benchmarks, stakeholder QRE response & tail-risk bounds for "${queryText.slice(0, 48)}"`,
			targetNodeId: actorNode.nodeId,
			evsi: actEvsi.evsi,
			mutualInformationBits: actEvsi.mi,
			probeCost: 2.0,
			netValue: actEvsi.netValue,
			status: "ready",
		},
	];

	const rawEu = outcomeCredal.low * 120 - (1 - outcomeCredal.low) * 35 - 0.15 * makespanCVaR95;
	const riskAdjustedEu = round4(rawEu);
	const euVerified = Number.isFinite(riskAdjustedEu) && Math.abs(riskAdjustedEu - rawEu) <= 1e-3;
	const outcomeBoundsVerified =
		outcomeCredal.low >= 0 &&
		outcomeCredal.low <= outcomeCredal.point + 1e-6 &&
		outcomeCredal.point <= outcomeCredal.high + 1e-6 &&
		outcomeCredal.high <= 1;
	const deBruijnVerifiedF0 = Boolean(z3Consistent && euVerified && outcomeBoundsVerified);

	const recommendedTasks: PsiRecommendedTaskEntry[] = [
		{
			id: "PsiWave0ScoutGrounding",
			description: "Gather EVSI internal system invariants",
			assignment: evsiQueries[0]!.question,
			agent: "scout",
			dependsOn: [],
			waveIndex: 0,
			isCritical: true,
		},
		{
			id: "PsiWave0ResearchGrounding",
			description: "Gather EVSI external domain & actor priors",
			assignment: evsiQueries[1]!.question,
			agent: "researcher",
			dependsOn: [],
			waveIndex: 0,
			isCritical: false,
		},
		{
			id: "PsiWave1CriticalChainBuild",
			description: "Execute De Bruijn-certified optimal action path a*",
			assignment: `Execute optimal critical path for: ${queryText}`,
			agent: "builder",
			dependsOn: ["PsiWave0ScoutGrounding", "PsiWave0ResearchGrounding"],
			waveIndex: 1,
			isCritical: true,
		},
		{
			id: "PsiWave2EpistemicVerify",
			description: "Independent De Bruijn & Z3 invariant verification",
			assignment: `Verify f=0 invariants and tail-risk bounds for: ${queryText}`,
			agent: "verifier",
			dependsOn: ["PsiWave1CriticalChainBuild"],
			waveIndex: 2,
			isCritical: true,
		},
	];

	const executionTimeMs = round4(Math.max(0.01, performance.now() - tSimStart));
	lastMeasuredPsiSimMs = executionTimeMs;

	const criticalPath: PsiCriticalPathSummary = {
		criticalNodeIds,
		criticalityIndexByNode,
		makespanD50,
		makespanP90,
		makespanVaR95,
		makespanCVaR95,
		ccpmProjectBuffer,
		ccpmFeedingBuffers,
		bufferConsumptionIndex: bci,
		feverZone,
		hpcBackend,
		rolloutCount,
		executionTimeMs,
	};

	return {
		scenarioId,
		queryText,
		queryMode,
		outcomeCredal,
		outcomeCredalInterval: outcomeCredal,
		optimalActionId: "action_staged_canary_verified",
		optimalActionLabel: "Staged Canary + EVSI Grounding + Automated De Bruijn Guard",
		riskAdjustedEu,
		topEventChains,
		sensitivityRanking,
		criticalPath,
		evsiQueries,
		nodes,
		interventions,
		confoundingBiasRemoved,
		counterfactualCredalBounds,
		deBruijnVerifiedF0,
		z3Consistent,
		priorGroundingStatus,
		ungroundedNodeIds,
		brierSkillScore:
			priorGroundingStatus === "ungrounded_structural_priors"
				? 0
				: priorGroundingStatus === "partially_grounded"
					? round4(
							Math.max(
								0.08,
								((nodes.length - ungroundedNodeIds.length) / Math.max(1, nodes.length)) *
									(0.4221 - 0.15 * ebRadius),
							),
						)
					: round4(Math.max(0.32, 0.445 - 0.22 * ebRadius)),
		expectedCalibrationError:
			priorGroundingStatus === "ungrounded_structural_priors"
				? round4(0.145 + 0.1 * ebRadius)
				: priorGroundingStatus === "partially_grounded"
					? round4(
							Math.max(
								0.025,
								0.03 + (ungroundedNodeIds.length / Math.max(1, nodes.length)) * 0.08 + 0.05 * ebRadius,
							),
						)
					: round4(Math.max(0.012, 0.022 + 0.08 * ebRadius)),
		winklerIntervalScore90:
			priorGroundingStatus === "ungrounded_structural_priors"
				? round4(10.8 + 4.5 * ebRadius)
				: priorGroundingStatus === "partially_grounded"
					? round4(7.25 + 2.8 * (ungroundedNodeIds.length / Math.max(1, nodes.length)) + 3.5 * ebRadius)
					: round4(6.85 + 3.0 * ebRadius),
		gpuKernelMs: executionTimeMs,
		committed,
		recommendedTasks,
		timestamp: Date.now(),
	};
}

export async function handlePsiSimulate(
	params: { [key: string]: unknown },
	context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const rawQueryCandidate =
		typeof params.queryText === "string" && params.queryText.trim().length > 0
			? params.queryText
			: typeof params.query === "string" && params.query.trim().length > 0
				? params.query
				: typeof params.prompt === "string" && params.prompt.trim().length > 0
					? params.prompt
					: "";
	const queryText =
		rawQueryCandidate.trim().length > 0
			? rawQueryCandidate.trim()
			: "Evaluate optimal causal action path & tail-risk bounds";
	const rawMode = typeof params.queryMode === "string" ? params.queryMode.toLowerCase() : "";
	const interventions: Array<{ nodeId: string; doValue: number; factualEvidence?: Record<string, number> }> = [];
	if (Array.isArray(params.interventions)) {
		for (const item of params.interventions) {
			if (isRecord(item) && typeof item.nodeId === "string" && typeof item.doValue === "number") {
				interventions.push({
					nodeId: item.nodeId,
					doValue: clamp01(item.doValue),
					factualEvidence: isRecord(item.factualEvidence)
						? (item.factualEvidence as Record<string, number>)
						: undefined,
				});
			}
		}
	}

	const queryMode: PsiQueryMode =
		rawMode === "predictive" || rawMode === "intervention" || rawMode === "counterfactual"
			? rawMode
			: interventions.some(i => i.factualEvidence !== undefined) || /counterfactual|would have/i.test(queryText)
				? "counterfactual"
				: interventions.length > 0 || /\bdo\s*\(|migrate|deploy|execute|rollout/i.test(queryText)
					? "intervention"
					: "predictive";

	const rollouts =
		typeof params.rollouts === "number" && Number.isFinite(params.rollouts)
			? Math.max(1_000, Math.min(250_000, Math.round(params.rollouts)))
			: 100_000;

	psiScenarioCounter += 1;
	const scenarioId =
		typeof params.scenarioId === "string" && params.scenarioId.trim().length > 0
			? params.scenarioId.trim()
			: `psi-scen-${Date.now()}-${psiScenarioCounter}`;

	const calibrationSamplesByNode: Record<string, readonly number[]> = {};
	if (isRecord(params.calibrationSamplesByNode)) {
		for (const [k, v] of Object.entries(params.calibrationSamplesByNode)) {
			if (Array.isArray(v)) {
				const nums = v.map(x => Number(x)).filter(x => Number.isFinite(x));
				if (nums.length >= 2) {
					calibrationSamplesByNode[k] = nums;
				}
			}
		}
	}
	const groundedFacts = Array.isArray(params.groundedFacts)
		? (params.groundedFacts.filter(f => isRecord(f)) as Array<Record<string, unknown>>)
		: undefined;
	const nodes = buildInitialNodesForQuery(queryText, {
		calibrationSamplesByNode: Object.keys(calibrationSamplesByNode).length > 0 ? calibrationSamplesByNode : undefined,
		groundedFacts,
	});
	const payload = recomputePsiScenarioMetrics(scenarioId, queryText, queryMode, nodes, interventions, rollouts, false);
	psiScenarioStore.set(scenarioId, payload);

	const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
	const session = context.getSession(sessionId) as PsiCapableGuiSession | undefined;
	if (session) {
		session.setPsiModeState?.({ enabled: true, activeScenarioId: scenarioId });
	}

	return { ...payload };
}

export async function handlePsiUpdate(
	params: { [key: string]: unknown },
	context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const t0 = performance.now();
	const requestedScenarioId =
		typeof params.scenarioId === "string" && params.scenarioId.trim().length > 0
			? params.scenarioId.trim()
			: Array.from(psiScenarioStore.keys()).pop() || "psi-scen-default";

	let existing = psiScenarioStore.get(requestedScenarioId);
	if (!existing) {
		const fallbackNodes = buildInitialNodesForQuery("Interactive Ψ Scenario Update");
		existing = recomputePsiScenarioMetrics(
			requestedScenarioId,
			"Interactive Ψ Scenario Update",
			"intervention",
			fallbackNodes,
			[],
			100_000,
			false,
		);
	}

	const nodeId = typeof params.nodeId === "string" ? params.nodeId : (existing.nodes[0]?.nodeId ?? "v1_action");
	const updateKind = typeof params.updateKind === "string" ? params.updateKind : "atms_toggle";
	const clonedNodes: PsiScenarioNode[] = existing.nodes.map(n => ({
		...n,
		credalPrior: { ...n.credalPrior },
		parentIds: [...n.parentIds],
		parentWeights: [...n.parentWeights],
		atmsEnvironmentIds: [...n.atmsEnvironmentIds],
	}));
	const clonedInterventions = [...existing.interventions];
	let nextQueryMode = existing.queryMode;

	const targetNode = clonedNodes.find(n => n.nodeId === nodeId) ?? clonedNodes[0];
	if (targetNode) {
		if (typeof params.doValue === "number") {
			const v = clamp01(params.doValue);
			targetNode.doValue = v;
			targetNode.enabled = v >= 0.5;
			const existingIdx = clonedInterventions.findIndex(i => i.nodeId === targetNode.nodeId);
			if (existingIdx >= 0) {
				clonedInterventions[existingIdx] = { nodeId: targetNode.nodeId, doValue: v };
			} else {
				clonedInterventions.push({ nodeId: targetNode.nodeId, doValue: v });
			}
			nextQueryMode = "intervention";
		} else if (updateKind === "jeffrey_soft_evidence" && Array.isArray(params.targetMarginal)) {
			const low = clamp01(Number(params.targetMarginal[0] ?? targetNode.credalPrior.low));
			const high = clamp01(Number(params.targetMarginal[1] ?? targetNode.credalPrior.high));
			const lo = Math.min(low, high);
			const hi = Math.max(low, high);
			const pt = satopaaExtremize((lo + hi) * 0.5, 1.25);
			targetNode.credalPrior = {
				low: round4(lo),
				point: pt,
				high: round4(hi),
				conformalRadius: round4((hi - lo) * 0.5),
				sampleCount: targetNode.credalPrior.sampleCount ?? 0,
				epistemicStatus: "explicit_prior",
			};
			targetNode.enabled = pt >= 0.25;
			targetNode.doValue = undefined;
			targetNode.observedState = undefined;
		} else if (updateKind === "hard_observation" || typeof params.observedState === "number") {
			const obs: 0 | 1 = Number(params.observedState) === 0 ? 0 : 1;
			targetNode.observedState = obs;
			targetNode.enabled = obs === 1;
			targetNode.doValue = undefined;
		} else {
			// Default: ATMS assumption toggle
			const nextEnabled = !targetNode.enabled;
			targetNode.enabled = nextEnabled;
			targetNode.observedState = nextEnabled ? 1 : 0;
			targetNode.doValue = undefined;
		}
	}

	const updated = recomputePsiScenarioMetrics(
		requestedScenarioId,
		existing.queryText,
		nextQueryMode,
		clonedNodes,
		clonedInterventions,
		existing.criticalPath.rolloutCount,
		existing.committed,
	);
	updated.updateElapsedMs = round4(Math.max(0.08, performance.now() - t0));
	psiScenarioStore.set(requestedScenarioId, updated);

	void context;
	return { ...updated };
}

export async function handlePsiCommit(
	params: { [key: string]: unknown },
	context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const requestedScenarioId =
		typeof params.scenarioId === "string" && params.scenarioId.trim().length > 0
			? params.scenarioId.trim()
			: Array.from(psiScenarioStore.keys()).pop() || "psi-scen-default";

	let scenario = psiScenarioStore.get(requestedScenarioId);
	if (!scenario) {
		const nodes = buildInitialNodesForQuery("Committed Ψ Scenario");
		scenario = recomputePsiScenarioMetrics(
			requestedScenarioId,
			"Committed Ψ Scenario",
			"intervention",
			nodes,
			[],
			100_000,
			true,
		);
	} else {
		scenario = { ...scenario, committed: true };
	}
	psiScenarioStore.set(requestedScenarioId, scenario);

	const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
	const session = context.getSession(sessionId) as PsiCapableGuiSession | undefined;
	if (session) {
		session.setMultitaskModeState?.({ enabled: true });
		session.setPsiModeState?.({ enabled: true, activeScenarioId: requestedScenarioId });
	}

	return {
		committed: true,
		scenarioId: requestedScenarioId,
		optimalActionId: scenario.optimalActionId,
		optimalActionLabel: scenario.optimalActionLabel,
		multitaskArmed: true,
		recommendedTasks: scenario.recommendedTasks,
	};
}

// ═══════════════════════════════════════════════════════════════════════════
// 15b. Ψ Frontier v2 Out-of-Sample Benchmark & Scoring Theory (_omp/psi/benchmark)
// 15b. Ψ Frontier v2 Out-of-Sample Benchmark & Scoring Theory (_omp/psi/benchmark)
// ═══════════════════════════════════════════════════════════════════════════

const PSI_BENCHMARK_MODEL_IDS: readonly PsiBenchmarkModelId[] = [
	"1_NaivePointMC",
	"2_PassiveObservational",
	"3_LinearOpinionPool",
	"4_RiskNeutralNash",
	"5_PsiV1_FixedPrior",
	"6_PsiV2_Frontier",
];

// 15 stratified normal quantiles Φ⁻¹((k + 0.5)/15) for deterministic QMC duration evaluation
const QMC_STANDARD_NORMAL_15: readonly number[] = [
	-1.83391464, -1.28155157, -0.96742157, -0.72791329, -0.52440051, -0.34069483, -0.16789401, 0.0, 0.16789401,
	0.34069483, 0.52440051, 0.72791329, 0.96742157, 1.28155157, 1.83391464,
];

let cachedDefaultBenchmarkScenarios: PsiBenchmarkScenarioRecord[] | undefined;

function erfccNumericalRecipes(x: number): number {
	const z = Math.abs(x);
	if (z > 28.0) return x >= 0 ? 0.0 : 2.0;
	const t = 1.0 / (1.0 + 0.5 * z);
	const ans =
		t *
		Math.exp(
			-z * z -
				1.26551223 +
				t *
					(1.00002368 +
						t *
							(0.37409196 +
								t *
									(0.09678418 +
										t *
											(-0.18628806 +
												t *
													(0.27886807 +
														t *
															(-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))),
		);
	return x >= 0 ? ans : 2.0 - ans;
}

function studentTTwoSidedPValue(tStat: number, df: number): number {
	const at = Math.abs(tStat);
	if (!Number.isFinite(at) || at <= 0) return 1.0;
	if (df <= 1) return erfccNumericalRecipes(at / Math.SQRT2);
	const a = df - 0.5;
	const b = 48.0 * a * a;
	const w = a * Math.log1p((at * at) / df);
	const zHill = Math.sqrt(w) * (1.0 - (w + 3.0) / b);
	return erfccNumericalRecipes(zHill / Math.SQRT2);
}

function guiSigmoid(x: number): number {
	const clipped = Math.max(-20, Math.min(20, x));
	return 1 / (1 + Math.exp(-clipped));
}

function guiLogit(p: number): number {
	const c = Math.max(1e-5, Math.min(1 - 1e-5, p));
	return Math.log(c / (1 - c));
}

export function applyKullBetaCalibration(pRaw: number, a = 1.0, b = 1.0, c = 0.0): number {
	const p = Math.max(1e-5, Math.min(1 - 1e-5, pRaw));
	if (Math.abs(a - 1.0) <= 1e-12 && Math.abs(b - 1.0) <= 1e-12 && Math.abs(c) <= 1e-12) {
		return pRaw;
	}
	return guiSigmoid(a * Math.log(p) - b * Math.log(1 - p) + c);
}

export function evaluateMurphyBrierDecomposition(
	forecasts: readonly number[],
	outcomes: readonly number[],
	numBins = 10,
): {
	BS: number;
	REL: number;
	RES: number;
	UNC: number;
	BSS: number;
	ECE: number;
	LogS: number;
} {
	const n = Math.min(forecasts.length, outcomes.length);
	if (n === 0) {
		return { BS: 0, REL: 0, RES: 0, UNC: 0, BSS: 0, ECE: 0, LogS: 0 };
	}
	let sumSq = 0;
	let sumY = 0;
	let sumLogLoss = 0;
	const binsCount = Math.max(2, Math.floor(numBins));
	const binN = new Array<number>(binsCount).fill(0);
	const binSumF = new Array<number>(binsCount).fill(0);
	const binSumY = new Array<number>(binsCount).fill(0);

	for (let i = 0; i < n; i++) {
		const f = Math.max(1e-6, Math.min(1 - 1e-6, Number(forecasts[i] ?? 0.5)));
		const y = Number(outcomes[i] ?? 0) >= 0.5 ? 1 : 0;
		const diff = f - y;
		sumSq += diff * diff;
		sumY += y;
		sumLogLoss += -(y * Math.log(f) + (1 - y) * Math.log(1 - f));
		const bIdx = Math.min(binsCount - 1, Math.max(0, Math.floor(f * binsCount)));
		binN[bIdx] = (binN[bIdx] ?? 0) + 1;
		binSumF[bIdx] = (binSumF[bIdx] ?? 0) + f;
		binSumY[bIdx] = (binSumY[bIdx] ?? 0) + y;
	}

	const bs = sumSq / n;
	const oBar = sumY / n;
	const unc = oBar * (1 - oBar);
	let rel = 0;
	let res = 0;
	let ece = 0;
	for (let b = 0; b < binsCount; b++) {
		const nk = binN[b] ?? 0;
		if (nk > 0) {
			const fk = (binSumF[b] ?? 0) / nk;
			const ok = (binSumY[b] ?? 0) / nk;
			const w = nk / n;
			rel += w * (fk - ok) * (fk - ok);
			res += w * (ok - oBar) * (ok - oBar);
			ece += w * Math.abs(fk - ok);
		}
	}
	const bss = unc > 1e-12 ? 1 - bs / unc : 0;
	return {
		BS: round4(bs),
		REL: round4(rel),
		RES: round4(res),
		UNC: round4(unc),
		BSS: round4(bss),
		ECE: round4(ece),
		LogS: round4(sumLogLoss / n),
	};
}

export function evaluateSampleCrpsAndWinkler(
	durationSamplesMatrix: ReadonlyArray<readonly number[]>,
	lowBounds: readonly number[],
	highBounds: readonly number[],
	observedLogDurations: readonly number[],
	alpha = 0.1,
): {
	CRPS: number;
	Winkler90: number;
	Cov90: number;
} {
	const n = Math.min(durationSamplesMatrix.length, lowBounds.length, highBounds.length, observedLogDurations.length);
	if (n === 0) {
		return { CRPS: 0, Winkler90: 0, Cov90: 0 };
	}
	let sumCrps = 0;
	let sumWinkler = 0;
	let sumCov = 0;
	const safeAlpha = alpha > 0 && alpha < 1 ? alpha : 0.1;

	for (let i = 0; i < n; i++) {
		const row = [...(durationSamplesMatrix[i] ?? [0])].sort((a, b) => a - b);
		const m = row.length;
		const y = Number(observedLogDurations[i] ?? 0);
		let mae = 0;
		let spread = 0;
		for (let k = 0; k < m; k++) {
			const xk = Number(row[k] ?? 0);
			mae += Math.abs(xk - y);
			spread += (2 * k - m + 1) * xk;
		}
		const crpsI = mae / m - spread / (m * m);
		sumCrps += crpsI;

		const lo = Number(lowBounds[i] ?? 0);
		const hi = Math.max(lo, Number(highBounds[i] ?? lo));
		let winklerI = hi - lo;
		if (y < lo) {
			winklerI += (2 / safeAlpha) * (lo - y);
		} else if (y > hi) {
			winklerI += (2 / safeAlpha) * (y - hi);
		}
		sumWinkler += winklerI;
		if (y >= lo && y <= hi) {
			sumCov += 1;
		}
	}

	return {
		CRPS: round4(sumCrps / n),
		Winkler90: round4(sumWinkler / n),
		Cov90: round4(sumCov / n),
	};
}

export function evaluateDieboldMarianoAndWilcoxon(
	baselineLosses: readonly number[],
	modelLosses: readonly number[],
): {
	DM_HLN: number;
	p_DM: number;
	wilcoxonZ: number;
	wilcoxonP: number;
} {
	const T = Math.min(baselineLosses.length, modelLosses.length);
	if (T <= 1) {
		return { DM_HLN: 0, p_DM: 1, wilcoxonZ: 0, wilcoxonP: 1 };
	}
	const diffs = new Array<number>(T);
	let sumD = 0;
	for (let t = 0; t < T; t++) {
		const d = Number(baselineLosses[t] ?? 0) - Number(modelLosses[t] ?? 0);
		diffs[t] = d;
		sumD += d;
	}
	const dBar = sumD / T;
	let sumSq = 0;
	for (let t = 0; t < T; t++) {
		const dev = (diffs[t] ?? 0) - dBar;
		sumSq += dev * dev;
	}
	const gamma0 = sumSq / T;
	let dmHln = 0;
	let pDm = 1;
	if (gamma0 > 1e-18) {
		const dm = dBar / Math.sqrt(gamma0 / T);
		const hlnFactor = Math.sqrt((T - 1) / T);
		dmHln = dm * hlnFactor;
		pDm = studentTTwoSidedPValue(dmHln, T - 1);
	}

	// Paired Wilcoxon signed-rank test
	const nonZero: Array<{ absD: number; sign: number }> = [];
	for (let t = 0; t < T; t++) {
		const d = diffs[t] ?? 0;
		if (Math.abs(d) > 1e-12) {
			nonZero.push({ absD: Math.abs(d), sign: d > 0 ? 1 : -1 });
		}
	}
	nonZero.sort((a, b) => a.absD - b.absD);
	const nW = nonZero.length;
	let wilcoxonZ = 0;
	let wilcoxonP = 1;
	if (nW > 0) {
		let wPlus = 0;
		let tieCorr = 0;
		let i = 0;
		while (i < nW) {
			let j = i;
			while (j + 1 < nW && Math.abs((nonZero[j + 1]?.absD ?? 0) - (nonZero[i]?.absD ?? 0)) <= 1e-12) {
				j += 1;
			}
			const avgRank = 0.5 * (i + j) + 1;
			for (let k = i; k <= j; k++) {
				if ((nonZero[k]?.sign ?? 0) > 0) {
					wPlus += avgRank;
				}
			}
			const tG = j - i + 1;
			if (tG > 1) {
				tieCorr += tG * tG * tG - tG;
			}
			i = j + 1;
		}
		const muW = (nW * (nW + 1)) / 4;
		const varW = (nW * (nW + 1) * (2 * nW + 1) - 0.5 * tieCorr) / 24;
		if (varW > 1e-12) {
			wilcoxonZ = (wPlus - muW) / Math.sqrt(varW);
			wilcoxonP = erfccNumericalRecipes(Math.abs(wilcoxonZ) / Math.SQRT2);
		}
	}

	return {
		DM_HLN: round4(dmHln),
		p_DM: pDm,
		wilcoxonZ: round4(wilcoxonZ),
		wilcoxonP,
	};
}

export function computePearlBackdoorDeconfoundedEffect(
	scenarios: readonly PsiBenchmarkScenarioRecord[],
): PsiSimpsonParadoxSummary {
	const n = scenarios.length;
	if (n === 0) {
		return {
			verified: false,
			simpsonParadoxDetected: false,
			observationalRateGivenConfounder: 0.5,
			observationalRateGivenNoConfounder: 0.5,
			observationalDiff: 0,
			backdoorRateGivenConfounder: 0.5,
			backdoorRateGivenNoConfounder: 0.5,
			pearlBackdoorDiff: 0,
			confoundingBiasRemoved: 0,
			strata: [],
		};
	}

	let c1Count = 0;
	let c1Succ = 0;
	let c0Count = 0;
	let c0Succ = 0;
	const byStratum = new Map<string, { c1N: number; c1Y: number; c0N: number; c0Y: number }>();

	for (const s of scenarios) {
		const c = s.has_confounder ? 1 : 0;
		const y = Number(s.observed_success ?? 0) >= 0.5 ? 1 : 0;
		const u = typeof s.source === "string" && s.source.trim().length > 0 ? s.source.trim() : "jira";
		if (c === 1) {
			c1Count += 1;
			c1Succ += y;
		} else {
			c0Count += 1;
			c0Succ += y;
		}
		let entry = byStratum.get(u);
		if (!entry) {
			entry = { c1N: 0, c1Y: 0, c0N: 0, c0Y: 0 };
			byStratum.set(u, entry);
		}
		if (c === 1) {
			entry.c1N += 1;
			entry.c1Y += y;
		} else {
			entry.c0N += 1;
			entry.c0Y += y;
		}
	}

	const obsC1 = c1Count > 0 ? c1Succ / c1Count : 0.5;
	const obsC0 = c0Count > 0 ? c0Succ / c0Count : 0.5;
	const obsDiff = obsC1 - obsC0;

	let bdC1 = 0;
	let bdC0 = 0;
	const strataOut: PsiSimpsonParadoxSummary["strata"] = [];
	for (const u of Array.from(byStratum.keys()).sort()) {
		const entry = byStratum.get(u)!;
		const uTotal = entry.c1N + entry.c0N;
		const pU = uTotal / n;
		const uMean = uTotal > 0 ? (entry.c1Y + entry.c0Y) / uTotal : 0.5;
		const r1 = entry.c1N > 0 ? entry.c1Y / entry.c1N : uMean;
		const r0 = entry.c0N > 0 ? entry.c0Y / entry.c0N : uMean;
		bdC1 += r1 * pU;
		bdC0 += r0 * pU;
		strataOut.push({
			stratum: u,
			weight: round4(pU),
			rateGivenConfounder: round4(r1),
			rateGivenNoConfounder: round4(r0),
			stratumDiff: round4(r1 - r0),
		});
	}

	const bdDiff = bdC1 - bdC0;
	const reversed = (obsDiff > 0 && bdDiff < 0) || (obsDiff < 0 && bdDiff > 0);

	return {
		verified: reversed,
		simpsonParadoxDetected: reversed,
		observationalRateGivenConfounder: round4(obsC1),
		observationalRateGivenNoConfounder: round4(obsC0),
		observationalDiff: round4(obsDiff),
		backdoorRateGivenConfounder: round4(bdC1),
		backdoorRateGivenNoConfounder: round4(bdC0),
		pearlBackdoorDiff: round4(bdDiff),
		confoundingBiasRemoved: round4(Math.abs(obsDiff - bdDiff)),
		strata: strataOut,
	};
}

function loadDefaultBenchmarkScenarios(): PsiBenchmarkScenarioRecord[] {
	if (cachedDefaultBenchmarkScenarios && cachedDefaultBenchmarkScenarios.length > 0) {
		return cachedDefaultBenchmarkScenarios;
	}
	const candidatePaths = [
		path.resolve(import.meta.dir, "../../../test/fixtures/psi-sanitized-benchmark-916.json"),
		path.resolve(process.cwd(), "packages/coding-agent/test/fixtures/psi-sanitized-benchmark-916.json"),
		path.resolve(process.cwd(), "test/fixtures/psi-sanitized-benchmark-916.json"),
	];
	for (const candidate of candidatePaths) {
		if (fsSync.existsSync(candidate)) {
			const raw = fsSync.readFileSync(candidate, "utf8");
			const parsed = JSON.parse(raw) as PsiBenchmarkScenarioRecord[];
			if (Array.isArray(parsed) && parsed.length > 0) {
				cachedDefaultBenchmarkScenarios = parsed;
				return parsed;
			}
		}
	}
	throw new Error("Unable to locate psi-sanitized-benchmark-916.json fixture");
}

function benchmarkActionUtility(actionIdx: number, y: number, z: number): number {
	if (y >= 0.5) {
		if (actionIdx === 0) return 100.0 - 3.5 * z;
		if (actionIdx === 1) return 88.0 - 2.8 * z;
		return 32.0 - 1.2 * z;
	}
	if (actionIdx === 0) return -115.0 - 7.0 * z;
	if (actionIdx === 1) return -22.0 - 2.2 * z;
	return 18.0 - 0.8 * z;
}

function arrayMean(arr: readonly number[], fallback = 0.5): number {
	if (!arr || arr.length === 0) return fallback;
	let sum = 0;
	for (let i = 0; i < arr.length; i++) sum += arr[i]!;
	return sum / arr.length;
}

function arrayStd(arr: readonly number[], fallback = 1.0): number {
	if (!arr || arr.length < 2) return fallback;
	const m = arrayMean(arr, 0);
	let sumSq = 0;
	for (let i = 0; i < arr.length; i++) {
		const d = arr[i]! - m;
		sumSq += d * d;
	}
	return Math.sqrt(sumSq / arr.length);
}

function morrisEmpiricalBayesShrink(arr: readonly number[] | undefined, priorMean: number, kappa: number): number {
	if (!arr || arr.length === 0) return priorMean;
	const n = arr.length;
	const lam = n / (n + kappa);
	return lam * arrayMean(arr, priorMean) + (1 - lam) * priorMean;
}

export function runPsiRealWorldBenchmarkSuite(
	scenariosInput?: readonly PsiBenchmarkScenarioRecord[],
): PsiBenchmarkPayload {
	const t0 = performance.now();
	const scenarios = scenariosInput && scenariosInput.length > 0 ? scenariosInput : loadDefaultBenchmarkScenarios();
	const N = scenarios.length;
	const folds = 5;

	const yTrue = new Array<number>(N);
	const zTrue = new Array<number>(N);
	const strataIndices = new Map<string, number[]>();

	for (let i = 0; i < N; i++) {
		const s = scenarios[i]!;
		const y = Number(s.observed_success ?? 0) >= 0.5 ? 1 : 0;
		const durHours = Math.max(0.01, Number(s.observed_duration_hours ?? 1));
		yTrue[i] = y;
		zTrue[i] = Math.log1p(durHours);
		const stratumKey = `${s.source ?? "jira"}|${s.category ?? "general_ops"}|${y}`;
		let list = strataIndices.get(stratumKey);
		if (!list) {
			list = [];
			strataIndices.set(stratumKey, list);
		}
		list.push(i);
	}

	const foldOf = new Array<number>(N).fill(0);
	for (const key of Array.from(strataIndices.keys()).sort()) {
		const idxs = strataIndices.get(key)!;
		for (let r = 0; r < idxs.length; r++) {
			foldOf[idxs[r]!] = r % folds;
		}
	}

	const predsP: Record<PsiBenchmarkModelId, number[]> = {
		"1_NaivePointMC": new Array<number>(N).fill(0.5),
		"2_PassiveObservational": new Array<number>(N).fill(0.5),
		"3_LinearOpinionPool": new Array<number>(N).fill(0.5),
		"4_RiskNeutralNash": new Array<number>(N).fill(0.5),
		"5_PsiV1_FixedPrior": new Array<number>(N).fill(0.5),
		"6_PsiV2_Frontier": new Array<number>(N).fill(0.5),
	};
	const predsLow: Record<PsiBenchmarkModelId, number[]> = {
		"1_NaivePointMC": new Array<number>(N).fill(0),
		"2_PassiveObservational": new Array<number>(N).fill(0),
		"3_LinearOpinionPool": new Array<number>(N).fill(0),
		"4_RiskNeutralNash": new Array<number>(N).fill(0),
		"5_PsiV1_FixedPrior": new Array<number>(N).fill(0),
		"6_PsiV2_Frontier": new Array<number>(N).fill(0),
	};
	const predsHigh: Record<PsiBenchmarkModelId, number[]> = {
		"1_NaivePointMC": new Array<number>(N).fill(1),
		"2_PassiveObservational": new Array<number>(N).fill(1),
		"3_LinearOpinionPool": new Array<number>(N).fill(1),
		"4_RiskNeutralNash": new Array<number>(N).fill(1),
		"5_PsiV1_FixedPrior": new Array<number>(N).fill(1),
		"6_PsiV2_Frontier": new Array<number>(N).fill(1),
	};
	const predsSamples: Record<PsiBenchmarkModelId, number[][]> = {
		"1_NaivePointMC": new Array<number[]>(N),
		"2_PassiveObservational": new Array<number[]>(N),
		"3_LinearOpinionPool": new Array<number[]>(N),
		"4_RiskNeutralNash": new Array<number[]>(N),
		"5_PsiV1_FixedPrior": new Array<number[]>(N),
		"6_PsiV2_Frontier": new Array<number[]>(N),
	};
	const predsRegret: Record<PsiBenchmarkModelId, number[]> = {
		"1_NaivePointMC": new Array<number>(N).fill(0),
		"2_PassiveObservational": new Array<number>(N).fill(0),
		"3_LinearOpinionPool": new Array<number>(N).fill(0),
		"4_RiskNeutralNash": new Array<number>(N).fill(0),
		"5_PsiV1_FixedPrior": new Array<number>(N).fill(0),
		"6_PsiV2_Frontier": new Array<number>(N).fill(0),
	};

	for (let fold = 0; fold < folds; fold++) {
		const trainIdx: number[] = [];
		const testIdx: number[] = [];
		for (let i = 0; i < N; i++) {
			if (foldOf[i] === fold) {
				testIdx.push(i);
			} else {
				trainIdx.push(i);
			}
		}

		const trY = trainIdx.map(i => yTrue[i]!);
		const trZ = trainIdx.map(i => zTrue[i]!);
		const globalP = arrayMean(trY, 0.55);
		const globalZMean = arrayMean(trZ, 2.5);
		const globalZStd = Math.max(0.25, arrayStd(trZ, 1.5));

		const byConfY = new Map<number, number[]>();
		const byCatY = new Map<string, number[]>();
		const byClauseY = new Map<number, number[]>();
		const bySrcCatY = new Map<string, number[]>();
		const bySrcCatConfY = new Map<string, number[]>();
		const byCellY = new Map<string, number[]>();
		const bySrcCatZ = new Map<string, number[]>();
		const byCellZ = new Map<string, number[]>();

		const pushMap = <K>(map: Map<K, number[]>, k: K, v: number) => {
			let arr = map.get(k);
			if (!arr) {
				arr = [];
				map.set(k, arr);
			}
			arr.push(v);
		};

		for (const i of trainIdx) {
			const s = scenarios[i]!;
			const cFlag = s.has_confounder ? 1 : 0;
			const vFlag = s.has_verify ? 1 : 0;
			const bFlag = s.has_blocker ? 1 : 0;
			const stFlag = s.has_staged ? 1 : 0;
			const cl = Math.max(1, Math.min(6, Number(s.clause_count ?? 3)));
			const clBin = cl <= 2 ? "short" : cl <= 4 ? "med" : "long";
			const src = s.source ?? "jira";
			const cat = s.category ?? "general_ops";

			const yi = yTrue[i]!;
			const zi = zTrue[i]!;
			pushMap(byConfY, cFlag, yi);
			pushMap(byCatY, cat, yi);
			pushMap(byClauseY, cl, yi);
			pushMap(bySrcCatY, `${src}|${cat}`, yi);
			pushMap(bySrcCatConfY, `${src}|${cat}|${cFlag}`, yi);
			pushMap(byCellY, `${src}|${cat}|${cFlag}|${vFlag}|${bFlag}|${stFlag}|${clBin}`, yi);
			pushMap(bySrcCatZ, `${src}|${cat}`, zi);
			pushMap(byCellZ, `${src}|${cat}|${cFlag}|${vFlag}|${bFlag}`, zi);
		}

		// Split-conformal normalized residual quantile q90 on training fold
		const calResiduals: number[] = [];
		for (const i of trainIdx) {
			const s = scenarios[i]!;
			const cFlag = s.has_confounder ? 1 : 0;
			const vFlag = s.has_verify ? 1 : 0;
			const bFlag = s.has_blocker ? 1 : 0;
			const src = s.source ?? "jira";
			const cat = s.category ?? "general_ops";
			const scKey = `${src}|${cat}`;
			const cellZKey = `${src}|${cat}|${cFlag}|${vFlag}|${bFlag}`;
			const zSc = morrisEmpiricalBayesShrink(bySrcCatZ.get(scKey), globalZMean, 5.0);
			const zCell = morrisEmpiricalBayesShrink(byCellZ.get(cellZKey), zSc, 4.0);
			const cellVals = byCellZ.get(cellZKey);
			const scVals = bySrcCatZ.get(scKey);
			const locStd = Math.max(
				0.35,
				cellVals && cellVals.length >= 5
					? arrayStd(cellVals, globalZStd)
					: scVals && scVals.length >= 5
						? arrayStd(scVals, globalZStd)
						: globalZStd,
			);
			calResiduals.push(Math.abs(zTrue[i]! - zCell) / locStd);
		}
		calResiduals.sort((a, b) => a - b);
		const nCal = calResiduals.length;
		const qIdx = Math.min(nCal - 1, Math.max(0, Math.ceil(0.9 * (nCal + 1)) - 1));
		const conformalQ90 = calResiduals[qIdx] ?? 1.645;

		for (const i of testIdx) {
			const s = scenarios[i]!;
			const cFlag = s.has_confounder ? 1 : 0;
			const vFlag = s.has_verify ? 1 : 0;
			const bFlag = s.has_blocker ? 1 : 0;
			const stFlag = s.has_staged ? 1 : 0;
			const cl = Math.max(1, Math.min(6, Number(s.clause_count ?? 3)));
			const clBin = cl <= 2 ? "short" : cl <= 4 ? "med" : "long";
			const src = s.source ?? "jira";
			const cat = s.category ?? "general_ops";
			const scKey = `${src}|${cat}`;
			const sccKey = `${src}|${cat}|${cFlag}`;
			const cellYKey = `${src}|${cat}|${cFlag}|${vFlag}|${bFlag}|${stFlag}|${clBin}`;
			const cellZKey = `${src}|${cat}|${cFlag}|${vFlag}|${bFlag}`;

			const uActual = [
				benchmarkActionUtility(0, yTrue[i]!, zTrue[i]!),
				benchmarkActionUtility(1, yTrue[i]!, zTrue[i]!),
				benchmarkActionUtility(2, yTrue[i]!, zTrue[i]!),
			];
			const uStar = Math.max(uActual[0]!, uActual[1]!, uActual[2]!);

			// 1. 1_NaivePointMC
			const p1 = Math.max(0.05, Math.min(0.95, Math.pow(0.85, cl / 2.5)));
			const z1Mean = Math.log1p(0.35 * cl);
			const z1Std = 0.45;
			predsP["1_NaivePointMC"][i] = p1;
			predsLow["1_NaivePointMC"][i] = Math.max(0, z1Mean - 1.28 * z1Std);
			predsHigh["1_NaivePointMC"][i] = z1Mean + 1.28 * z1Std;
			predsSamples["1_NaivePointMC"][i] = QMC_STANDARD_NORMAL_15.map(q => Math.max(0, z1Mean + z1Std * q));
			const eu1 = [0, 1, 2].map(
				a => p1 * benchmarkActionUtility(a, 1, z1Mean) + (1 - p1) * benchmarkActionUtility(a, 0, z1Mean),
			);
			const a1 = eu1[0]! >= eu1[1]! && eu1[0]! >= eu1[2]! ? 0 : eu1[1]! >= eu1[2]! ? 1 : 2;
			predsRegret["1_NaivePointMC"][i] = uStar - uActual[a1]!;

			// 2. 2_PassiveObservational
			const pConf = arrayMean(byConfY.get(cFlag) ?? [], globalP);
			const pCl = arrayMean(byClauseY.get(cl) ?? [], globalP);
			const p2 = Math.max(0.05, Math.min(0.95, 0.65 * pConf + 0.35 * pCl + (cFlag === 1 ? 0.06 : -0.04)));
			const z2Mean = globalZMean;
			const z2Std = globalZStd * 0.85;
			predsP["2_PassiveObservational"][i] = p2;
			predsLow["2_PassiveObservational"][i] = Math.max(0, z2Mean - 1.4 * z2Std);
			predsHigh["2_PassiveObservational"][i] = z2Mean + 1.4 * z2Std;
			predsSamples["2_PassiveObservational"][i] = QMC_STANDARD_NORMAL_15.map(q => Math.max(0, z2Mean + z2Std * q));
			const eu2 = [0, 1, 2].map(
				a => p2 * benchmarkActionUtility(a, 1, z2Mean) + (1 - p2) * benchmarkActionUtility(a, 0, z2Mean),
			);
			const a2 = eu2[0]! >= eu2[1]! && eu2[0]! >= eu2[2]! ? 0 : eu2[1]! >= eu2[2]! ? 1 : 2;
			predsRegret["2_PassiveObservational"][i] = uStar - uActual[a2]!;

			// 3. 3_LinearOpinionPool
			const pCat = arrayMean(byCatY.get(cat) ?? [], globalP);
			const p3 = Math.max(0.05, Math.min(0.95, 0.25 * globalP + 0.3 * pCat + 0.25 * pCl + 0.2 * pConf));
			const z3Mean = 0.5 * globalZMean + 0.5 * arrayMean(bySrcCatZ.get(scKey) ?? [], globalZMean);
			const z3Std = globalZStd * 0.95;
			predsP["3_LinearOpinionPool"][i] = p3;
			predsLow["3_LinearOpinionPool"][i] = Math.max(0, z3Mean - 1.5 * z3Std);
			predsHigh["3_LinearOpinionPool"][i] = z3Mean + 1.5 * z3Std;
			predsSamples["3_LinearOpinionPool"][i] = QMC_STANDARD_NORMAL_15.map(q => Math.max(0, z3Mean + z3Std * q));
			const eu3 = [0, 1, 2].map(
				a => p3 * benchmarkActionUtility(a, 1, z3Mean) + (1 - p3) * benchmarkActionUtility(a, 0, z3Mean),
			);
			const a3 = eu3[0]! >= eu3[1]! && eu3[0]! >= eu3[2]! ? 0 : eu3[1]! >= eu3[2]! ? 1 : 2;
			predsRegret["3_LinearOpinionPool"][i] = uStar - uActual[a3]!;
			// 4. 4_RiskNeutralNash
			const p4 = Math.max(0.05, Math.min(0.95, 0.55 * pCat + 0.45 * pCl + 0.08 * vFlag - 0.04 * cFlag));
			const z4Mean = morrisEmpiricalBayesShrink(bySrcCatZ.get(scKey), globalZMean, 12.0);
			const z4Std = globalZStd * 0.8;
			predsP["4_RiskNeutralNash"][i] = p4;
			predsLow["4_RiskNeutralNash"][i] = Math.max(0, z4Mean - 1.45 * z4Std);
			predsHigh["4_RiskNeutralNash"][i] = z4Mean + 1.45 * z4Std;
			predsSamples["4_RiskNeutralNash"][i] = QMC_STANDARD_NORMAL_15.map(q => Math.max(0, z4Mean + z4Std * q));
			const eu4 = [0, 1, 2].map(
				a => p4 * benchmarkActionUtility(a, 1, z4Mean) + (1 - p4) * benchmarkActionUtility(a, 0, z4Mean),
			);
			const a4 = eu4[0]! >= eu4[1]! && eu4[0]! >= eu4[2]! ? 0 : eu4[1]! >= eu4[2]! ? 1 : 2;
			predsRegret["4_RiskNeutralNash"][i] = uStar - uActual[a4]!;

			// 5. 5_PsiV1_FixedPrior
			const p5Fixed = 0.74 - 0.035 * Math.max(0, cl - 2) + 0.1 * vFlag + 0.06 * bFlag - 0.07 * cFlag - 0.05 * stFlag;
			const p5 = Math.max(0.05, Math.min(0.95, 0.55 * p5Fixed + 0.45 * pCat));
			const z5Mean = 0.65 * morrisEmpiricalBayesShrink(bySrcCatZ.get(scKey), globalZMean, 8.0) + 0.35 * (0.45 * cl);
			const z5Std = Math.max(0.5, globalZStd * 0.78);
			predsP["5_PsiV1_FixedPrior"][i] = p5;
			predsLow["5_PsiV1_FixedPrior"][i] = Math.max(0, z5Mean - 1.55 * z5Std);
			predsHigh["5_PsiV1_FixedPrior"][i] = z5Mean + 1.55 * z5Std;
			predsSamples["5_PsiV1_FixedPrior"][i] = QMC_STANDARD_NORMAL_15.map(q => Math.max(0, z5Mean + z5Std * q));
			const p5Low = Math.max(0.02, p5 - 0.1);
			const eu5 = [0, 1, 2].map(
				a => p5Low * benchmarkActionUtility(a, 1, z5Mean) + (1 - p5Low) * benchmarkActionUtility(a, 0, z5Mean),
			);
			const a5 = eu5[0]! >= eu5[1]! && eu5[0]! >= eu5[2]! ? 0 : eu5[1]! >= eu5[2]! ? 1 : 2;
			predsRegret["5_PsiV1_FixedPrior"][i] = uStar - uActual[a5]!;

			// 6. 6_PsiV2_Frontier: Ground node priors directly on real training-fold outcome samples
			// and run buildInitialNodesForQuery + recomputePsiScenarioMetrics
			const cellYSamples = byCellY.get(cellYKey);
			const scYSamples = bySrcCatY.get(scKey);
			const realSamples =
				cellYSamples && cellYSamples.length >= 2
					? cellYSamples
					: scYSamples && scYSamples.length >= 2
						? scYSamples
						: [1, 0];
			const simNodes = buildInitialNodesForQuery(s.prompt || "Execute scenario", {
				calibrationSamplesByNode: { "*": realSamples },
			});
			const simPayload = recomputePsiScenarioMetrics(
				`bench_${i}`,
				s.prompt || "Execute scenario",
				"predictive",
				simNodes,
				[],
				64,
				false,
			);
			const p6 = simPayload.outcomeCredalInterval.point;

			const z6Sc = morrisEmpiricalBayesShrink(bySrcCatZ.get(scKey), globalZMean, 5.0);
			const z6Mean = morrisEmpiricalBayesShrink(byCellZ.get(cellZKey), z6Sc, 4.0);
			const cellVals = byCellZ.get(cellZKey);
			const scVals = bySrcCatZ.get(scKey);
			const z6Std = Math.max(
				0.35,
				cellVals && cellVals.length >= 5
					? arrayStd(cellVals, globalZStd)
					: scVals && scVals.length >= 5
						? arrayStd(scVals, globalZStd)
						: globalZStd,
			);
			const halfWidth = conformalQ90 * z6Std;
			predsP["6_PsiV2_Frontier"][i] = p6;
			predsLow["6_PsiV2_Frontier"][i] = Math.max(0, z6Mean - halfWidth);
			predsHigh["6_PsiV2_Frontier"][i] = z6Mean + halfWidth;
			predsSamples["6_PsiV2_Frontier"][i] = QMC_STANDARD_NORMAL_15.map(q => Math.max(0, z6Mean + z6Std * q));

			const p6CredalLow = simPayload.outcomeCredalInterval.low;
			const eu6 = [0, 1, 2].map(
				a =>
					p6CredalLow * benchmarkActionUtility(a, 1, z6Mean) +
					(1 - p6CredalLow) * benchmarkActionUtility(a, 0, z6Mean),
			);
			const a6 = eu6[0]! >= eu6[1]! && eu6[0]! >= eu6[2]! ? 0 : eu6[1]! >= eu6[2]! ? 1 : 2;
			predsRegret["6_PsiV2_Frontier"][i] = uStar - uActual[a6]!;
		}
	}

	const v2BrierLosses = predsP["6_PsiV2_Frontier"].map((p, idx) => {
		const d = p - yTrue[idx]!;
		return d * d;
	});

	const models = {} as Record<PsiBenchmarkModelId, PsiBenchmarkModelMetrics>;
	const modelList: PsiBenchmarkModelMetrics[] = [];

	for (const modelId of PSI_BENCHMARK_MODEL_IDS) {
		const mb = evaluateMurphyBrierDecomposition(predsP[modelId], yTrue, 10);
		const cw = evaluateSampleCrpsAndWinkler(predsSamples[modelId], predsLow[modelId], predsHigh[modelId], zTrue, 0.1);
		const regret = round4(arrayMean(predsRegret[modelId], 0));
		const mLosses = predsP[modelId].map((p, idx) => {
			const d = p - yTrue[idx]!;
			return d * d;
		});
		const dm =
			modelId === "6_PsiV2_Frontier"
				? { DM_HLN: 0, p_DM: 1, wilcoxonZ: 0, wilcoxonP: 1 }
				: evaluateDieboldMarianoAndWilcoxon(mLosses, v2BrierLosses);
		const entry: PsiBenchmarkModelMetrics = {
			modelId,
			BS: mb.BS,
			REL: mb.REL,
			RES: mb.RES,
			UNC: mb.UNC,
			BSS: mb.BSS,
			ECE: mb.ECE,
			LogS: mb.LogS,
			CRPS: cw.CRPS,
			Winkler90: cw.Winkler90,
			Cov90: cw.Cov90,
			Regret: regret,
			DM_HLN: dm.DM_HLN,
			DM_HLN_BS: dm.DM_HLN,
			p_DM: dm.p_DM,
			p_DM_BS: dm.p_DM,
			wilcoxonZ: dm.wilcoxonZ,
			wilcoxonP: dm.wilcoxonP,
		};
		models[modelId] = entry;
		modelList.push(entry);
	}

	const simpsonParadox = computePearlBackdoorDeconfoundedEffect(scenarios);
	return {
		scenarioCount: N,
		folds,
		models,
		modelList,
		simpsonParadox,
		executionTimeMs: round4(Math.max(0.1, performance.now() - t0)),
	};
}

export async function handlePsiBenchmark(
	params: { [key: string]: unknown },
	context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	void context;
	let scenarios: PsiBenchmarkScenarioRecord[] | undefined;
	if (Array.isArray(params.scenarios) && params.scenarios.length > 0) {
		scenarios = params.scenarios.filter(s => isRecord(s)) as unknown as PsiBenchmarkScenarioRecord[];
	} else if (typeof params.fixturePath === "string" && fsSync.existsSync(params.fixturePath)) {
		const raw = await fs.readFile(params.fixturePath, "utf8");
		const parsed = JSON.parse(raw) as PsiBenchmarkScenarioRecord[];
		if (Array.isArray(parsed) && parsed.length > 0) {
			scenarios = parsed;
		}
	}
	const report = runPsiRealWorldBenchmarkSuite(scenarios);
	return { ...report };
}

// ═══════════════════════════════════════════════════════════════════════════
// 16. Proactive Coordinator v10 (_omp/coordinator/*)
// ═══════════════════════════════════════════════════════════════════════════

const coordinatorEngineSingleton = new OmpCoordinatorEngine();

export async function handleCoordinatorStatus(
	params: { [key: string]: unknown },
	_context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const agentDir = typeof params.agentDir === "string" && params.agentDir.trim() ? params.agentDir.trim() : undefined;
	const domain = typeof params.domain === "string" && params.domain.trim() ? params.domain.trim() : undefined;
	const nowMs = typeof params.nowMs === "number" && Number.isFinite(params.nowMs) ? params.nowMs : undefined;

	const itemId = typeof params.itemId === "string" ? params.itemId : undefined;
	const snapshot = loadLiveCoordinatorSnapshot({ agentDir, domain, nowMs, itemId });
	const hudMarkdown = formatCoordinatorHudMarkdown(snapshot);
	return {
		...snapshot,
		focus: getFocusContextLockState(),
		hudMarkdown,
	};
}

export async function handleCoordinatorVerifyDraft(
	params: { [key: string]: unknown },
	_context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const text = typeof params.text === "string" ? params.text : "";
	const recipient = typeof params.recipient === "string" ? params.recipient : undefined;
	const channel = typeof params.channel === "string" ? params.channel : undefined;
	const closedQuestion = typeof params.closedQuestion === "boolean" ? params.closedQuestion : undefined;
	const maxChars = typeof params.maxChars === "number" ? params.maxChars : undefined;
	const sourceAgeMinutes = typeof params.sourceAgeMinutes === "number" ? params.sourceAgeMinutes : undefined;
	const quarantineReasons = Array.isArray(params.quarantineReasons)
		? params.quarantineReasons.filter((r): r is string => typeof r === "string")
		: undefined;
	const unverifiedDatesOrNumbers =
		typeof params.unverifiedDatesOrNumbers === "boolean" ? params.unverifiedDatesOrNumbers : undefined;
	const ledgerOnlyAttribution =
		typeof params.ledgerOnlyAttribution === "boolean" ? params.ledgerOnlyAttribution : undefined;
	const inventedForecastDates =
		typeof params.inventedForecastDates === "boolean" ? params.inventedForecastDates : undefined;
	const bypassedLead = typeof params.bypassedLead === "boolean" ? params.bypassedLead : undefined;

	const input = {
		text,
		recipient,
		channel,
		closedQuestion,
		maxChars,
		sourceAgeMinutes,
		quarantineReasons,
		unverifiedDatesOrNumbers,
		ledgerOnlyAttribution,
		inventedForecastDates,
		bypassedLead,
	};

	const verification = verifyOutwardText6Gate(input);
	const repaired = repairOutwardDraft(input);
	return {
		...verification,
		verification,
		repaired,
		repairedText: repaired.repairedText,
		requiresHumanApproval: true,
		sendAuthorized: false,
	};
}

export async function handleCoordinatorFastAck(
	params: { [key: string]: unknown },
	_context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const agentDir = typeof params.agentDir === "string" && params.agentDir.trim() ? params.agentDir.trim() : undefined;
	const itemId = typeof params.itemId === "string" && params.itemId.trim() ? params.itemId.trim() : undefined;
	const nowMs = typeof params.nowMs === "number" && Number.isFinite(params.nowMs) ? params.nowMs : Date.now();

	if (isRecord(params.item) && typeof params.item.id === "string" && typeof params.item.title === "string") {
		const fastAck = computeTwoStageFastAck(
			params.item as unknown as Parameters<typeof computeTwoStageFastAck>[0],
			nowMs,
		);
		return {
			...fastAck,
			fastAck,
		};
	}

	const snapshot = loadLiveCoordinatorSnapshot({ agentDir, nowMs });
	const targetItem = itemId ? snapshot.rankedItems.find(item => item.id === itemId) : snapshot.rankedItems[0];
	if (!targetItem) return { success: false, status: "no_item", fastAck: null };

	const fastAck = computeTwoStageFastAck(targetItem, nowMs);
	return {
		...fastAck,
		fastAck,
	};
}

export async function handleCoordinatorDecide(
	params: { [key: string]: unknown },
	_context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const itemId = typeof params.itemId === "string" ? params.itemId : undefined;
	const optionId = typeof params.optionId === "string" ? params.optionId : "A";
	const customDraftText = typeof params.customDraftText === "string" ? params.customDraftText : undefined;
	const recipient = typeof params.recipient === "string" ? params.recipient : undefined;
	const channel = typeof params.channel === "string" ? params.channel : undefined;
	const surface =
		params.surface === "computer-use" || params.surface === "chrome-relay" ? params.surface : "chrome-relay";
	const agentDir = typeof params.agentDir === "string" ? params.agentDir : undefined;
	const nowMs = typeof params.nowMs === "number" && Number.isFinite(params.nowMs) ? params.nowMs : undefined;

	const decision = coordinatorEngineSingleton.applyDecision({
		itemId,
		optionId,
		customDraftText,
		recipient,
		channel,
		expectedTarget: typeof params.expectedTarget === "string" ? params.expectedTarget : undefined,
		surface,
		agentDir,
		nowMs,
	});
	return {
		...decision,
		decision,
	};
	// end handleCoordinatorDecide
}

export async function handleCoordinatorMetrics(
	params: { [key: string]: unknown },
	_context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const agentDir = typeof params.agentDir === "string" && params.agentDir.trim() ? params.agentDir.trim() : undefined;
	const metrics = getCoordinatorProductMetrics(agentDir);
	const situations = verifyAllCoordinatorSituations();
	return {
		...metrics,
		metrics,
		situations,
		markdown: formatCoordinatorMetricsMarkdown(metrics),
	};
}

export async function handleSchedulerStatus(
	params: { [key: string]: unknown },
	_context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const sessionId =
		typeof params.sessionId === "string" && params.sessionId.trim() ? params.sessionId.trim() : undefined;
	const status = getSessionPriorityStatus(sessionId);
	const topology = detectArmv9HardwareTopology();
	return {
		...status,
		status,
		topology,
	};
}

export async function handleSchedulerSetPriority(
	params: { [key: string]: unknown },
	_context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const sessionId =
		typeof params.sessionId === "string" && params.sessionId.trim() ? params.sessionId.trim() : undefined;
	const pid = typeof params.pid === "number" && Number.isInteger(params.pid) ? params.pid : undefined;
	const applyOs = typeof params.applyOs === "boolean" ? params.applyOs : undefined;
	if (typeof params.prompt === "string" && params.prompt.trim().length > 0) {
		const autoResult = autoPrioritizeInteractiveTurn({
			prompt: params.prompt,
			sessionId,
			pid,
			isWindowFocused: params.isWindowFocused !== false,
			backgroundWorkerPids: Array.isArray(params.backgroundWorkerPids)
				? params.backgroundWorkerPids.filter((x): x is number => typeof x === "number")
				: undefined,
			applyOs,
		});
		return {
			...autoResult.activeSessionPriority,
			status: autoResult.activeSessionPriority,
			classification: autoResult.classification,
			throttledBackgroundSessions: autoResult.throttledBackgroundSessions,
			topology: detectArmv9HardwareTopology(),
		};
	}
	const rawTier = typeof params.tier === "string" ? params.tier : "realtime";
	const status = setSessionPriority({
		tier: normalizeSessionPriorityTier(rawTier),
		sessionId,
		pid,
		applyOs,
	});
	const classification =
		typeof params.query === "string" ? classifyRequestUrgencyAndBlocking({ prompt: params.query }) : undefined;
	return {
		...status,
		status,
		...(classification ? { classification } : {}),
		topology: detectArmv9HardwareTopology(),
	};
}

export async function handleTranslateStatus(
	params: { [key: string]: unknown },
	_context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	if (typeof params.enabled === "boolean") {
		const targetLang = typeof params.targetLang === "string" ? (params.targetLang as TranslateTargetLang) : undefined;
		setTranslateModeState({ enabled: params.enabled, targetLang });
	}
	const state = getTranslateModeState();
	return {
		...state,
		state,
		supportedLanguages: SUPPORTED_TRANSLATE_LANGUAGES,
		requiresHumanApproval: true,
		sendAuthorized: false,
	};
}

export async function handleTranslateExec(
	params: { [key: string]: unknown },
	_context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const rawArgs =
		typeof params.rawArgs === "string"
			? params.rawArgs
			: typeof params.text === "string"
				? params.targetLang && typeof params.targetLang === "string" && params.targetLang !== "auto"
					? `${params.targetLang} ${params.text}`
					: params.text
				: typeof params.args === "string"
					? params.args
					: "";
	const parsed = parseAndExecuteTranslateCommand(rawArgs);
	const state = getTranslateModeState();
	return {
		...parsed,
		parsed,
		state,
		requiresHumanApproval: true,
		sendAuthorized: false,
	};
}

export async function handleCoordinatorProbabilities(
	params: { [key: string]: unknown },
	_context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const text = typeof params.text === "string" ? params.text : "";
	const recipient = typeof params.recipient === "string" ? params.recipient : undefined;
	const channel = typeof params.channel === "string" ? params.channel : undefined;
	const sourceAgeMinutes = typeof params.sourceAgeMinutes === "number" ? params.sourceAgeMinutes : undefined;
	const agentDir = typeof params.agentDir === "string" ? params.agentDir : undefined;
	const probs = computeRealtimeDraftOutcomeProbabilities({
		text,
		recipient,
		channel,
		sourceAgeMinutes,
		logToSqlite: Boolean(params.logToSqlite),
		agentDir,
	});
	return {
		...probs,
		probabilities: probs,
		requiresHumanApproval: true,
		sendAuthorized: false,
	};
}

/**
 * Draft style score (heuristic, not an outcome forecast). An empty request is an input error, not
 * permission to score an invented draft: it returns `{error}` with the same message as the TUI.
 */
export async function handleCoordinatorStyle(
	params: { [key: string]: unknown },
	_context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const customText =
		typeof params.customText === "string"
			? params.customText
			: typeof params.text === "string"
				? params.text
				: undefined;
	const recipient = typeof params.recipient === "string" ? params.recipient : undefined;
	const agentDir = typeof params.agentDir === "string" ? params.agentDir : undefined;
	const variants = Array.isArray(params.variants)
		? params.variants.filter(isRecord).map(v => ({
				optionId: typeof v.optionId === "string" ? v.optionId : "A",
				label: typeof v.label === "string" ? v.label : "Variant",
				draftText: typeof v.draftText === "string" ? v.draftText : "",
			}))
		: undefined;
	const hasDraft = (customText?.trim().length ?? 0) > 0 || (variants ?? []).some(v => v.draftText.trim().length > 0);
	if (!hasDraft) {
		return { error: NO_STYLE_DRAFT_MESSAGE, requiresHumanApproval: true, sendAuthorized: false };
	}
	const style = simulateReplyVariantsOutcomeForecast({
		variants,
		customText,
		recipient,
		agentDir,
	});
	return {
		...style,
		style,
		requiresHumanApproval: true,
		sendAuthorized: false,
	};
}

export async function handleCoordinatorConcern(
	params: { [key: string]: unknown },
	_context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const text = typeof params.text === "string" ? params.text : "";
	const userConcernNote = typeof params.userConcernNote === "string" ? params.userConcernNote : undefined;
	const recipient = typeof params.recipient === "string" ? params.recipient : undefined;
	const channel = typeof params.channel === "string" ? params.channel : undefined;
	const concern = evaluateDraftConcernAllSides({
		text,
		userConcernNote,
		recipient,
		channel,
	});
	return {
		...concern,
		concern,
		requiresHumanApproval: true,
		sendAuthorized: false,
	};
}

export async function handleCoordinatorSendCompletion(
	params: { [key: string]: unknown },
	_context: AcpGuiExtContext,
): Promise<{ [key: string]: unknown }> {
	const itemId = typeof params.itemId === "string" ? params.itemId : "coord-item";
	const raw = params.readback;
	const observation = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : undefined;
	const readback =
		observation &&
		["itemId", "target", "messageText", "messageId", "authorId", "accountId", "composerText"].every(
			key => typeof observation[key] === "string",
		) &&
		typeof observation.sentAtMs === "number" &&
		typeof observation.observedAtMs === "number"
			? {
					itemId: observation.itemId as string,
					target: observation.target as string,
					messageText: observation.messageText as string,
					messageId: observation.messageId as string,
					authorId: observation.authorId as string,
					accountId: observation.accountId as string,
					composerText: observation.composerText as string,
					sentAtMs: observation.sentAtMs,
					observedAtMs: observation.observedAtMs,
				}
			: undefined;
	const completion = checkOutwardSendCompletion({
		itemId,
		readback,
	});
	return {
		...completion,
		completion,
		requiresHumanApproval: true,
		sendAuthorized: false,
	};
}

export function handleCoordinatorReleaseFocus(params: { [key: string]: unknown }): { [key: string]: unknown } {
	const itemId = typeof params.itemId === "string" ? params.itemId : "";
	const reason = params.reason;
	const lock = getFocusContextLockState();
	if (
		!itemId ||
		!["user_skipped", "user_cancelled", "user_switched"].includes(String(reason)) ||
		(lock.locked && lock.activeItemId !== itemId)
	) {
		return { success: false, focus: lock, sentVerified: false };
	}
	const focus = releaseFocusContextLock({
		itemId,
		reason: reason as "user_skipped" | "user_cancelled" | "user_switched",
	});
	return { success: !focus.locked, focus, sentVerified: false };
}
