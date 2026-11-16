export type OmpThinkingLevel = "off" | "auto" | "minimal" | "low" | "medium" | "high" | "xhigh";
export type OmpApprovalMode = "always-ask" | "auto" | "yolo";
export type OmpServiceTier = "default" | "fast" | "ultrafast";
export type OmpBaseMode = "default" | "plan" | "vibe" | "goal" | "loop";
export type OmpOverlayMode = "multitask" | "psi";
export type WorkspaceLayoutMode = "split" | "full-stage" | "full-chat";
export type PaneModeSwitch = "chat" | "work";

export interface OmpSessionInfo {
	sessionId: string;
	cwd: string;
	title: string;
	updatedAt: string;
	createdAt?: string;
	pinned?: boolean;
	unread?: boolean;
	status?: "idle" | "running" | "approval" | "error";
	projectId?: string;
}

export interface OmpProjectFolder {
	id: string;
	name: string;
	rootPaths: string[];
	collapsed?: boolean;
	badge?: string;
	unread?: boolean;
	threads: Array<{
		sessionId: string;
		title: string;
		cwd: string;
		updatedAt: string;
		unread?: boolean;
		status?: "idle" | "running" | "approval" | "error";
	}>;
}

export interface OmpModelOption {
	value: string;
	name: string;
	description?: string;
}

export interface OmpThinkingOption {
	value: string;
	name: string;
	description?: string;
}

export interface OmpAvailableCommand {
	name: string;
	description: string;
	input?: { hint?: string };
}

export interface UserAttachment {
	id: string;
	name: string;
	path?: string;
	mimeType?: string;
	dataUrl?: string;
	kind: "file" | "image" | "tab" | "page" | "diff-note";
}

export interface UserTimelineItem {
	kind: "user";
	id: string;
	text: string;
	attachments?: UserAttachment[];
	mentions?: string[];
	queue?: "followUp" | "steer";
	timestamp: number;
}

export interface AssistantTimelineItem {
	kind: "assistant";
	id: string;
	text: string;
	thoughtText: string;
	thoughtDurationMs?: number;
	isThinking?: boolean;
	isStreaming?: boolean;
	model?: string;
	timestamp: number;
}

export interface ToolDiffBlock {
	path: string;
	oldText: string;
	newText: string;
}

export interface ToolCallTimelineItem {
	kind: "tool_call";
	id: string;
	toolCallId: string;
	title: string;
	name: string;
	toolKind: "read" | "edit" | "delete" | "move" | "search" | "execute" | "think" | "fetch" | "switch_mode" | "other";
	status: "in_progress" | "completed" | "failed";
	rawInput?: Record<string, unknown>;
	outputText: string;
	diffs: ToolDiffBlock[];
	terminalId?: string;
	locations?: Array<{ path: string; line?: number }>;
	startedAt: number;
	completedAt?: number;
}

export interface ApprovalOption {
	optionId: string;
	name: string;
	kind: "allow_once" | "allow_always" | "reject_once" | "reject_always" | string;
}

export interface ApprovalTimelineItem {
	kind: "approval";
	id: string;
	requestId: string | number;
	sessionId: string;
	toolCallId: string;
	title: string;
	toolName?: string;
	command?: string;
	cwd?: string;
	rawInput?: Record<string, unknown>;
	options: ApprovalOption[];
	resolvedOptionId?: string;
	timestamp: number;
}

export interface ElicitationTimelineItem {
	kind: "elicitation";
	id: string;
	requestId: string | number;
	sessionId: string;
	message: string;
	requestedSchema?: Record<string, unknown>;
	resolvedAction?: "accept" | "decline" | "cancel";
	resolvedContent?: Record<string, unknown>;
	timestamp: number;
}

export interface PlanEntryItem {
	content: string;
	priority?: "high" | "medium" | "low";
	status: "pending" | "in_progress" | "completed";
}

export interface PlanTimelineItem {
	kind: "plan";
	id: string;
	entries: PlanEntryItem[];
	proposalTitle?: string;
	planContent?: string;
	elicitationRequestId?: string | number;
	resolvedChoice?: string;
	timestamp: number;
}
export interface PsiScenarioTimelineItem {
	kind: "psi_scenario";
	id: string;
	scenarioId: string;
	queryText: string;
	queryMode: "predictive" | "intervention" | "counterfactual";
	outcomeCredal: {
		low: number;
		point: number;
		high: number;
		conformalRadius?: number;
		sampleCount?: number;
		epistemicStatus?: "calibrated_empirical" | "evidence_grounded" | "explicit_prior" | "ungrounded_prior";
	};
	optimalActionId: string;
	optimalActionLabel: string;
	riskAdjustedEu: number;
	topEventChains: Array<{
		rank: number;
		chainId: string;
		activeNodeIds?: string[];
		labels: string[];
		empiricalProbability: number;
		extremizedProbability?: number;
		credalInterval: { low: number; point: number; high: number; conformalRadius?: number };
		expectedMakespanD50: number;
		expectedUtility?: number;
	}>;
	sensitivityRanking: Array<{
		nodeId: string;
		label: string;
		tornadoSwing: number;
		lowOutcomeProb: number;
		highOutcomeProb: number;
		sobolFirstOrder: number;
		sobolTotalEffect?: number;
		marginalDerivative?: number;
	}>;
	criticalPath: {
		criticalNodeIds: string[];
		criticalityIndexByNode: Record<string, number>;
		makespanD50: number;
		makespanP90: number;
		makespanVaR95?: number;
		makespanCVaR95: number;
		ccpmProjectBuffer?: number;
		bufferConsumptionIndex: number;
		feverZone: "green" | "yellow" | "red";
		hpcBackend?: "numba_cuda_gb10" | "numpy_vectorized";
		rolloutCount?: number;
		executionTimeMs?: number;
	};
	evsiQueries: Array<{
		id: string;
		agent: "scout" | "researcher";
		domain?: string;
		question: string;
		targetNodeId?: string;
		evsi: number;
		mutualInformationBits: number;
		probeCost: number;
		netValue: number;
		status?: "ready" | "dispatched" | "completed";
	}>;
	nodes: Array<{
		nodeId: string;
		label: string;
		kind: "action" | "event" | "actor_response" | "outcome" | "assumption";
		mechanism?: string;
		parentIds: string[];
		credalPrior: {
			low: number;
			point: number;
			high: number;
			conformalRadius?: number;
			sampleCount?: number;
			epistemicStatus?: "calibrated_empirical" | "evidence_grounded" | "explicit_prior" | "ungrounded_prior";
		};
		durationD50: number;
		enabled?: boolean;
		doValue?: number;
		observedState?: 0 | 1;
	}>;
	deBruijnVerifiedF0: boolean;
	priorGroundingStatus?: "fully_grounded" | "partially_grounded" | "ungrounded_structural_priors";
	ungroundedNodeIds?: string[];
	brierSkillScore?: number;
	expectedCalibrationError?: number;
	winklerIntervalScore90?: number;
	committed?: boolean;
	timestamp: number;
}

/**
 * A background request as its parent thread shows it: created the moment it is dispatched and updated
 * until the child session's turn ends. `unknown` means the hand-over could not be confirmed.
 */
export interface BackgroundRequestTimelineItem {
	kind: "background_request";
	id: string;
	/** First line of the request; the same name the child session carries. */
	title: string;
	status: "starting" | "running" | "completed" | "failed" | "cancelled" | "unknown";
	/** The child session, once it exists. */
	childSessionId?: string;
	error?: string;
	/** Set when starting this request turned an overlay on for the parent session. */
	enabledOverlay?: OmpOverlayMode;
	timestamp: number;
	completedAt?: number;
}

/** Extensions the connected agent advertised in `initialize._meta.omp`. */
export interface OmpAgentCapabilities {
	independentFork: boolean;
	preparedQueueTransfer: boolean;
}

export type OmpTimelineItem =
	| BackgroundRequestTimelineItem
	| UserTimelineItem
	| AssistantTimelineItem
	| ToolCallTimelineItem
	| ApprovalTimelineItem
	| ElicitationTimelineItem
	| PlanTimelineItem
	| PsiScenarioTimelineItem;
export interface OmpSubagentInfo {
	id: string;
	displayName: string;
	agent?: string;
	kind?: string;
	parentId?: string;
	status: "running" | "completed" | "failed" | "parked" | "waiting" | "stopped" | "unknown";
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

export interface OmpJobInfo {
	id: string;
	command: string;
	status: "running" | "completed" | "failed" | "cancelled";
	startTime: number;
	elapsedMs: number;
	output?: string;
	pid?: number;
}

export interface OmpGitFileStatus {
	path: string;
	status: "modified" | "added" | "deleted" | "untracked" | "renamed" | "conflicted";
	staged: boolean;
	added?: number;
	deleted?: number;
}

export interface OmpGitStatus {
	branch: string;
	head: string;
	isDirty: boolean;
	ahead: number;
	behind: number;
	stagedCount: number;
	unstagedCount: number;
	untrackedCount: number;
	files: OmpGitFileStatus[];
	worktrees?: Array<{ path: string; branch: string; head: string; isMain?: boolean }>;
}

export interface OmpDiffAnnotation {
	id: string;
	path: string;
	line: number;
	endLine?: number;
	side: "old" | "new";
	note: string;
	quote?: string;
	createdAt: number;
}

export interface OmpBrowserAnnotation {
	id: string;
	selector: string;
	tagName: string;
	textSnippet: string;
	note: string;
	x: number;
	y: number;
	createdAt: number;
}

export interface OmpBrowserTab {
	id: string;
	title: string;
	url: string;
	kind: "new-tab" | "web" | "page" | "changes" | "terminal" | "subagents";
	favicon?: string;
	isLoading?: boolean;
	canGoBack?: boolean;
	canGoForward?: boolean;
	pageId?: string;
	relayPort?: number;
	annotationMode?: boolean;
	annotations?: OmpBrowserAnnotation[];
}

export interface OmpDocumentBlock {
	id: string;
	type: "h1" | "h2" | "h3" | "paragraph" | "todo" | "bullet" | "code" | "callout";
	text: string;
	checked?: boolean;
}

export interface OmpDocumentComment {
	id: string;
	blockId?: string;
	author: string;
	text: string;
	createdAt: number;
	resolved?: boolean;
}

export interface OmpDocumentPage {
	id: string;
	title: string;
	filePath?: string;
	blocks: OmpDocumentBlock[];
	comments: OmpDocumentComment[];
	updatedAt: number;
}

export interface OmpSkillInfo {
	name: string;
	description: string;
	source: string;
	filePath: string;
	enabled: boolean;
}

export interface OmpPluginInfo {
	id: string;
	name: string;
	version: string;
	description: string;
	enabled: boolean;
	source: string;
}

export interface OmpAutomationInfo {
	id: string;
	name: string;
	description?: string;
	schedule: string;
	cwd: string;
	model: string;
	effort: OmpThinkingLevel;
	prompt: string;
	enabled: boolean;
	lastRunAt?: string;
	lastStatus?: "success" | "failed" | "running" | "idle";
	unitName?: string;
}

export interface OmpChromeRelayProfile {
	email: string;
	profileDir: string;
	port: number;
	active?: boolean;
}

export interface OmpMemoryItem {
	id: string;
	title?: string;
	content: string;
	source: "mnemopi" | "kb";
	score?: number;
	createdAt?: string;
}

export interface OmpAdvisorCard {
	id: string;
	severity: "blocker" | "concern" | "nit" | "info";
	title: string;
	message: string;
	timestamp: number;
}

export interface OmpTerminalTab {
	id: string;
	title: string;
	cwd: string;
	output: string;
	isRunning: boolean;
	exitCode?: number | null;
	isAcpOwned?: boolean;
}
export interface OmpUsageSummary {
	contextUsed: number;
	contextSize: number;
	costUsd: number;
	thoughtTokens?: number;
	providerReports?: Array<{
		provider: string;
		account?: string;
		summary: string;
		usedPct?: number;
	}>;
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
	psiForesightEngine?: boolean;
	psiModeEnabled?: boolean;
	psiGpuKernelMs?: number;
	psiDeBruijnTheoremsVerified?: number;
}

export type OmpAntiSlopGateId =
	| "G1_ANSWER_FIRST"
	| "G2_RECIPIENT_LENGTH_CEILING"
	| "G3_LIVE_PROVENANCE_60M"
	| "G4_ZERO_AI_OR_JARGON_LEAK"
	| "G5_ZERO_HEDGE_CONTRAST"
	| "G6_LEAD_HIERARCHY_INVARIANT";

export interface OmpAntiSlopGateResult {
	id: OmpAntiSlopGateId;
	passed: boolean;
	reason: string;
}

export interface OmpAntiSlopVerification {
	passed: boolean;
	stylePassed: boolean;
	semanticStatus: "not_checked";
	score: number;
	recipient: string;
	charCount: number;
	lineCount: number;
	ceilingChars: number;
	gates: Record<OmpAntiSlopGateId, OmpAntiSlopGateResult>;
	gateList: OmpAntiSlopGateResult[];
	failedGates: OmpAntiSlopGateId[];
	reasons: string[];
	requiresHumanApproval: true;
	sendAuthorized: false;
	repairedText?: string;
}

export interface OmpCoordinatorDecisionOption {
	optionId: "A" | "B" | "C" | "FAST_ACK";
	label: string;
	summary: string;
	draftText: string;
	recommended?: boolean;
	requiresHumanApproval: true;
	sendAuthorized: false;
	verification: OmpAntiSlopVerification;
}

export interface OmpCoordinatorDecisionCard {
	itemId: string;
	title: string;
	recipient: string;
	channel: string;
	target: string;
	priority: string;
	domain: "work" | "career" | "finance" | "personal" | "family";
	whittleIndex: number;
	staleE23: boolean;
	needsArchiveDeltaRefresh: boolean;
	situation: string;
	decisionAsk: string;
	recommendation: string;
	relayPort: number;
	relayEmail: string;
	requiresHumanApproval: true;
	sendAuthorized: false;
	fastAck: {
		itemId: string;
		stage1AckText: string;
		stage1TargetLatencySec: number;
		hasVerifiedEta: boolean;
		verifiedEtaIso?: string;
		etaText: string | null;
		queueingSpeedupFactor: number | null;
		relayPort: number;
		relayEmail: string;
		requiresHumanApproval: true;
		sendAuthorized: false;
	};
	options: OmpCoordinatorDecisionOption[];
}

export interface OmpCoordinatorRankedItem {
	id: string;
	title: string;
	priority?: string;
	recipient?: string;
	channel?: string;
	target?: string;
	rank: number;
	whittleIndex: number;
	score: number;
	staleE23: boolean;
	needsArchiveDeltaRefresh: boolean;
	normalizedDomain: "work" | "career" | "finance" | "personal" | "family";
	relayPort: number;
	relayEmail: string;
	requiresHumanApproval: true;
	sendAuthorized: false;
}

export interface OmpCoordinatorSnapshot {
	revision: number;
	status: string;
	updatedAt: string;
	statePath: string;
	briefPath: string;
	profileSource: "dot-coordinator" | "unavailable";
	domainFilter: "work" | "career" | "finance" | "personal" | "family" | "all";
	totalOpenCount: number;
	activeRankedCount: number;
	staleE23Count: number;
	staleE23ItemIds: string[];
	whoIsWaitingHeadline: string[];
	burningTodayHeadline: string[];
	rankedItems: OmpCoordinatorRankedItem[];
	topDecisionCard: OmpCoordinatorDecisionCard | null;
	focus?: { locked: boolean; activeItemId: string | null };
	queueingSpeedupFactor: number | null;
	requiresHumanApproval: true;
	sendAuthorized: false;
	elapsedMs: number;
	hudMarkdown?: string;
}

export interface OmpBootstrapState {
	connected: boolean;
	acpPid?: number;
	activeSessionId: string;
	activeCwd: string;
	currentModeId: "default" | "plan";
	extendedMode: "default" | "vibe" | "goal" | "loop";
	activeOverlays: OmpOverlayMode[];
	currentModelId: string;
	currentThinkingId: OmpThinkingLevel;
	approvalMode: OmpApprovalMode;
	serviceTier: OmpServiceTier;
	/** Desktop preference: what plain Enter does while a turn runs with Multitask on. Default "steer". */
	multitaskEnterWhileBusy?: "steer" | "background";
	/** Absent or all-false until an agent that advertises the extensions is connected. */
	capabilities?: OmpAgentCapabilities;
	models: OmpModelOption[];
	thinkingOptions: OmpThinkingOption[];
	availableCommands: OmpAvailableCommand[];
	projects: OmpProjectFolder[];
	recentSessions: OmpSessionInfo[];
	pinnedSessionIds: string[];
	pages: OmpDocumentPage[];
	relays: OmpChromeRelayProfile[];
	theme: "dark" | "light";
	sidebarCollapsed: boolean;
	sidebarWidth: number;
	rightPanelWidth: number;
	layoutMode: WorkspaceLayoutMode;
	paneMode: PaneModeSwitch;
	/** Host facts detected by the Electron main process (never compiled into the bundle). */
	host?: OmpDesktopHostInfo;
}

/** Values the desktop shell reads from the machine and the user's agent dir. */
export interface OmpDesktopHostInfo {
	/** Login name of the OS user running the desktop. */
	userName: string;
	/** Hostname of this machine. */
	hostName: string;
	/** omp agent dir in use (`PI_CODING_AGENT_DIR` or `~/.omp/agent`). */
	agentDir: string;
	/** Directory where "Save to knowledge vault" writes pages. */
	knowledgeVaultDir: string;
	/** CPU model string as reported by the OS, e.g. from `/proc/cpuinfo`. */
	cpuModel: string;
	/** Logical CPU count. */
	cpuCount: number;
	/** `process.arch` of the Electron main process. */
	arch: string;
	/** Recipients with reply ceilings from `<agentDir>/coordinator-profile.json`; absent without a profile. */
	coordinatorRecipients?: Array<{ key: string; maxChars: number }>;
}

export interface OmpDesktopBridge {
	windowType: "electron";
	getBootstrapState: () => Promise<OmpBootstrapState>;
	onEvent: (listener: (event: { type: string; payload: unknown }) => void) => () => void;

	// Window controls
	windowControl: (action: "minimize" | "maximize" | "close" | "toggleDevTools") => Promise<void>;
	setTheme: (theme: "dark" | "light") => Promise<void>;
	saveUiState: (patch: Partial<OmpBootstrapState>) => Promise<void>;
	pickDirectory: (defaultPath?: string) => Promise<string | null>;

	// ACP Session & Turn Lifecycle
	createSession: (cwd: string, projectId?: string) => Promise<{ sessionId: string; bootstrap: OmpBootstrapState }>;
	loadSession: (sessionId: string, cwd: string) => Promise<{ sessionId: string; timeline: OmpTimelineItem[] }>;
	forkSession: (sessionId: string, cwd: string) => Promise<{ sessionId: string }>;
	/**
	 * Deleting a session that still has running background requests returns `needsConfirmation` and
	 * deletes nothing until the caller repeats the call with an explicit `backgroundRequests` decision.
	 */
	deleteSession: (
		sessionId: string,
		options?: { backgroundRequests?: "cancel" | "keep" },
	) => Promise<{
		success: boolean;
		needsConfirmation?: boolean;
		runningBackgroundRequests?: Array<{ sessionId: string; title: string }>;
	}>;
	renameSession: (sessionId: string, title: string) => Promise<{ success: boolean }>;
	pinSession: (sessionId: string, pinned: boolean) => Promise<{ pinnedSessionIds: string[] }>;
	searchSessions: (
		query: string,
		cwd?: string,
	) => Promise<Array<{ sessionId: string; cwd: string; title: string; snippet: string; updatedAt: string }>>;

	// Projects / Folders
	manageProject: (params: {
		action: "add" | "remove" | "rename" | "toggleCollapse" | "assignThread";
		id?: string;
		name?: string;
		rootPath?: string;
		sessionId?: string;
	}) => Promise<{ projects: OmpProjectFolder[] }>;

	// Prompt, Steer, Cancel, Mode, Model, Thinking, Approval
	sendPrompt: (params: {
		sessionId: string;
		text: string;
		attachments?: UserAttachment[];
		mode?: "send" | "steer" | "queue" | "background";
		queuedText?: string;
	}) => Promise<{
		stopReason?: string;
		outcome?: string;
		error?: string;
		sessionId?: string;
		/** Parent-thread item of a started background request. */
		requestItemId?: string;
		/** Overlay that had to be turned on for the parent to start the background request. */
		enabledOverlay?: OmpOverlayMode;
	}>;
	cancelTurn: (sessionId: string) => Promise<void>;
	setConfigOption: (params: {
		sessionId: string;
		configId: "mode" | "model" | "thinking";
		value: string;
	}) => Promise<void>;
	setApprovalMode: (params: { sessionId?: string; mode: OmpApprovalMode }) => Promise<{ mode: OmpApprovalMode }>;
	setServiceTier: (params: {
		sessionId?: string;
		serviceTier: OmpServiceTier;
	}) => Promise<{ serviceTier: OmpServiceTier }>;
	setExtendedMode: (params: { sessionId: string; mode: OmpBaseMode; goalObjective?: string }) => Promise<void>;
	setOverlay: (params: { sessionId: string; overlay: OmpOverlayMode; enabled: boolean }) => Promise<void>;

	// Approvals & Elicitations
	respondPermission: (params: { requestId: string | number; optionId: string }) => Promise<void>;
	respondElicitation: (params: {
		requestId: string | number;
		action: "accept" | "decline" | "cancel";
		content?: Record<string, unknown>;
	}) => Promise<{ success: boolean; error?: string }>;

	// Git / Diff / Worktree
	gitStatus: (cwd: string) => Promise<OmpGitStatus>;
	gitDiff: (params: { cwd: string; cached?: boolean; path?: string }) => Promise<{
		rawDiff: string;
		files: Array<{ path: string; oldText: string; newText: string; added: number; deleted: number }>;
	}>;
	gitStage: (params: {
		cwd: string;
		paths: string[];
		action: "stage" | "unstage" | "discard";
	}) => Promise<OmpGitStatus>;
	gitCommit: (params: {
		cwd: string;
		message: string;
		push?: boolean;
	}) => Promise<{ success: boolean; sha?: string; output: string }>;
	gitBranches: (params: {
		cwd: string;
		action?: "list" | "checkout" | "create";
		branch?: string;
	}) => Promise<{ current: string; branches: string[] }>;
	gitWorktrees: (params: {
		cwd: string;
		action?: "list" | "create" | "remove";
		branch?: string;
		worktreePath?: string;
	}) => Promise<{ worktrees: Array<{ path: string; branch: string; head: string }> }>;

	// Terminal PTY
	terminalCreate: (params: { cwd: string; title?: string; command?: string }) => Promise<OmpTerminalTab>;
	terminalWrite: (params: { id: string; data: string }) => Promise<void>;
	terminalResize: (params: { id: string; cols: number; rows: number }) => Promise<void>;
	terminalKill: (params: { id: string }) => Promise<void>;
	terminalList: () => Promise<OmpTerminalTab[]>;

	// Pages / Documents
	savePage: (page: OmpDocumentPage) => Promise<OmpDocumentPage[]>;
	deletePage: (pageId: string) => Promise<OmpDocumentPage[]>;

	// Browser & Relays
	listRelays: () => Promise<OmpChromeRelayProfile[]>;
	wakeRelayProfile: (emailOrPort: string) => Promise<{ ok: boolean; output: string }>;
	captureWebviewScreenshot: (rect?: {
		x: number;
		y: number;
		width: number;
		height: number;
	}) => Promise<{ dataUrl?: string }>;

	// ACP Extension Calls (Skills, Plugins, Subagents, Jobs, Settings, Advisor, Memory, Automations, Files, AGENTS.md)
	acpExt: <T = Record<string, unknown>>(method: string, params?: Record<string, unknown>) => Promise<T>;
}

declare global {
	interface Window {
		ompDesktop: OmpDesktopBridge;
		electronBridge: Record<string, unknown>;
		codexWindowType: string;
	}
}
