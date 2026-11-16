import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { requireAccepted } from "./multitask-interaction";
import type {
	OmpAdvisorCard,
	OmpApprovalMode,
	OmpAntiSlopVerification,
	OmpCoordinatorSnapshot,
	OmpAutomationInfo,
	OmpBootstrapState,
	OmpBrowserTab,
	OmpDiffAnnotation,
	OmpDocumentPage,
	OmpGitStatus,
	OmpJobInfo,
	OmpBaseMode,
	OmpOverlayMode,
	OmpServiceTier,
	OmpSkillInfo,
	OmpSubagentInfo,
	OmpTerminalTab,
	OmpThinkingLevel,
	OmpTimelineItem,
	OmpUsageSummary,
	PaneModeSwitch,
	PsiScenarioTimelineItem,
	UserAttachment,
	WorkspaceLayoutMode,
} from "./types";
import { CenterStageBrowser } from "./components/CenterStageBrowser";
import { ChatPaneHeader, Composer } from "./components/Composer";
import { DiffReviewPane } from "./components/DiffReviewPane";
import { DocumentPageEditor, markdownToBlocks } from "./components/DocumentPageEditor";
import { LeftIconRail, type RailNavTarget } from "./components/LeftIconRail";
import {
	AutomationsModal,
	SettingsModal,
	type SettingsTabId,
	SkillsMarketplaceModal,
	type SpotlightCommandItem,
	SpotlightPaletteModal,
	SubagentsAndJobsView,
} from "./components/ModalsAndPages";
import { Sidebar, type SidebarProps } from "./components/Sidebar";
import { TerminalPane } from "./components/TerminalPane";
import { CouncilSection, useCouncilOpenRequests } from "./council/CouncilSection";
import { ThreadTimeline } from "./components/ThreadTimeline";
import { TitleBar } from "./components/TitleBar";
import {
	emptyCoordinatorEditor,
	editCoordinatorDraft,
	isCurrentCoordinatorDraft,
	selectCoordinatorDraft,
	unavailableCoordinatorSnapshot,
	type CoordinatorDraftEditor,
} from "./coordinator-draft";
import {
	applyTerminalUpdateEvent,
	applyTimelineAppend,
	createOptimisticUserItem,
	extractCanonicalUserItemId,
	extractEventSessionId,
	isEventForActiveSession,
	isRecord,
	isRunningFromTurnStatus,
	reconcileOptimisticUserId,
	reconcileTimelineUpsert,
	reduceRunningState,
	resolvePsiSimulationResult,
	SessionLoadGuard,
} from "./lib/app-composer-state";

const INITIAL_BOOTSTRAP_FALLBACK: OmpBootstrapState = {
	connected: false,
	acpPid: undefined,
	activeSessionId: "",
	// Real values arrive with the first bootstrap from the Electron main process (agent config, live ACP session).
	activeCwd: "",
	currentModeId: "default",
	extendedMode: "default",
	activeOverlays: [],
	currentModelId: "",
	currentThinkingId: "low",
	approvalMode: "auto",
	serviceTier: "default",
	models: [],
	thinkingOptions: [
		{ value: "off", name: "Off" },
		{ value: "minimal", name: "Minimal" },
		{ value: "low", name: "Light" },
		{ value: "medium", name: "Medium" },
		{ value: "high", name: "High" },
		{ value: "xhigh", name: "XHigh" },
	],
	availableCommands: [
		{ name: "plan", description: "Switch to structured Plan Mode" },
		{ name: "multitask", description: "Run independent requests in parallel" },
		{
			name: "psi",
			description:
				"Probabilistic Scenario & Causal Foresight (Ψ) mode — simulate actions, do-calculus, counterfactuals & critical paths",
		},
		{
			name: "coordinator",
			description: "Proactive Coordinator HUD & SLA Radar",
		},
		{
			name: "coord",
			description: "Proactive Coordinator HUD shortcut",
		},
		{
			name: "computer",
			description: "Native Wayland & remote SSH computer use",
		},
		{ name: "jobs", description: "Inspect background jobs (proc://)" },
		{ name: "mentor", description: "Goal progress & decision premortem" },
		{ name: "morning", description: "Executive morning brief" },
		{ name: "learn", description: "Record durable lesson into memory" },
		{ name: "clear", description: "Start a fresh conversation thread" },
	],
	projects: [],
	recentSessions: [],
	pinnedSessionIds: [],
	pages: [
		{
			id: "page-default-1",
			title: "Untitled page",
			blocks: [
				{
					id: "blk-init-1",
					type: "h2",
					text: "Workspace Notes & Spec",
				},
				{
					id: "blk-init-2",
					type: "paragraph",
					text: "Use this canvas to draft architectural plans, specifications, or checklists and send them directly to omp over ACP.",
				},
			],
			comments: [],
			updatedAt: Date.now(),
		},
	],
	// Chrome relay profiles come from the user's ~/.omp/browser-relay/profiles.tsv via the bootstrap.
	relays: [],
	theme: "dark",
	sidebarCollapsed: false,
	sidebarWidth: 310,
	rightPanelWidth: 490,
	layoutMode: "split",
	paneMode: "work",
};

const INITIAL_COORDINATOR_SNAPSHOT_FALLBACK = unavailableCoordinatorSnapshot();

/** Role-level reply ceilings offered when the agent dir has no coordinator profile (same as the engine default). */
const DEFAULT_ANTI_SLOP_RECIPIENTS: ReadonlyArray<{ key: string; maxChars: number }> = [
	{ key: "ceo", maxChars: 165 },
	{ key: "founder", maxChars: 150 },
	{ key: "vp_eng", maxChars: 180 },
];

export const App: React.FC = () => {
	const [bootstrap, setBootstrap] = useState<OmpBootstrapState>(INITIAL_BOOTSTRAP_FALLBACK);
	const [brandTitle, setBrandTitle] = useState<NonNullable<SidebarProps["brandTitle"]>>("OMP");
	const [activeNav, setActiveNav] = useState<RailNavTarget>(() =>
		localStorage.getItem("omp.desktop.nav") === "council" ? "council" : "home",
	);
	useCouncilOpenRequests(
		useCallback(() => {
			setActiveNav("council");
			localStorage.setItem("omp.desktop.nav", "council");
		}, []),
	);

	// Conversation Timeline & Running State
	const [timeline, setTimeline] = useState<OmpTimelineItem[]>([]);
	const [isRunning, setIsRunning] = useState<boolean>(false);
	/** A parent deletion waiting for the user's decision about its running background requests. */
	const [pendingParentDeletion, setPendingParentDeletion] = useState<{
		sessionId: string;
		running: Array<{ sessionId: string; title: string }>;
	} | null>(null);
	const [psiError, setPsiError] = useState<string | null>(null);
	const activeSessionIdRef = useRef<string>(INITIAL_BOOTSTRAP_FALLBACK.activeSessionId);
	const activeCwdRef = useRef<string>(INITIAL_BOOTSTRAP_FALLBACK.activeCwd);
	const loadGuardRef = useRef<SessionLoadGuard>(new SessionLoadGuard());
	const sessionRunningMapRef = useRef<Map<string, boolean>>(new Map());
	activeSessionIdRef.current = bootstrap.activeSessionId;
	activeCwdRef.current = bootstrap.activeCwd;

	// Center Stage Tabs State
	const [tabs, setTabs] = useState<OmpBrowserTab[]>([
		{
			id: "tab-newtab-1",
			title: "New tab",
			url: "about:newtab",
			kind: "new-tab",
			canGoBack: false,
			canGoForward: false,
		},
	]);
	const [activeTabId, setActiveTabId] = useState<string>("tab-newtab-1");
	const addressBarRef = useRef<HTMLInputElement | null>(null);

	// Git / Diff / Terminal / Subagents / Jobs / Skills / Advisor State
	const [gitStatus, setGitStatus] = useState<OmpGitStatus | null>(null);
	const [diffAnnotations, setDiffAnnotations] = useState<OmpDiffAnnotation[]>([]);
	const [selectedDiffFile, setSelectedDiffFile] = useState<string | null>(null);
	const [terminals, setTerminals] = useState<OmpTerminalTab[]>([]);
	const [activeTerminalId, setActiveTerminalId] = useState<string | null>(null);
	const [subagents, setSubagents] = useState<OmpSubagentInfo[]>([]);
	const [jobs, setJobs] = useState<OmpJobInfo[]>([]);
	const [skills, setSkills] = useState<OmpSkillInfo[]>([]);
	const [usage, setUsage] = useState<OmpUsageSummary>({
		contextUsed: 0,
		contextSize: 1000000,
		costUsd: 0,
	});
	const [advisorCards, setAdvisorCards] = useState<OmpAdvisorCard[]>([
		{
			id: "adv-acp-ready",
			severity: "info",
			title: "Local omp ACP Connected",
			message:
				"Unrestricted local execution over Agent Client Protocol (stdio JSON-RPC 2.0). Shared config protected by omp-lease.",
			timestamp: Date.now(),
		},
	]);

	// External Composer Insertions (from Browser @tab, Screenshot, Document Page, Diff Annotations, Skills)
	const [externalInsertText, setExternalInsertText] = useState<string | null>(null);
	const [externalAttachments, setExternalAttachments] = useState<UserAttachment[]>([]);

	// Modals State
	const [skillsModalOpen, setSkillsModalOpen] = useState<boolean>(false);
	const [automationsModalOpen, setAutomationsModalOpen] = useState<boolean>(false);
	const [settingsModalOpen, setSettingsModalOpen] = useState<boolean>(false);
	const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTabId>("general");
	const [spotlightOpen, setSpotlightOpen] = useState<boolean>(false);

	// Proactive Coordinator SLA Radar & 6-Gate Anti-Slop Studio State
	const [coordinatorSnapshot, setCoordinatorSnapshot] = useState<OmpCoordinatorSnapshot>(
		INITIAL_COORDINATOR_SNAPSHOT_FALLBACK,
	);
	const [coordinatorStudioOpen, setCoordinatorStudioOpen] = useState<boolean>(false);
	const [coordinatorDomain, setCoordinatorDomain] = useState<string>("all");
	const [coordinatorEditor, setCoordinatorEditor] = useState(emptyCoordinatorEditor);
	const editorRef = useRef(coordinatorEditor);
	const editorRequestRef = useRef(0);
	const refreshRequestRef = useRef(0);
	const [coordinatorActionPending, setCoordinatorActionPending] = useState(false);
	const coordinatorActionRef = useRef(false);
	const replaceCoordinatorEditor = useCallback((next: CoordinatorDraftEditor) => {
		editorRef.current = next;
		setCoordinatorEditor(next);
	}, []);
	const antiSlopDraftText = coordinatorEditor.text;
	const antiSlopRecipient = coordinatorEditor.recipient;
	const antiSlopVerification = coordinatorEditor.verification;
	const activeCoordinatorCard = coordinatorEditor.card;
	const setAntiSlopDraftText = (text: string) =>
		replaceCoordinatorEditor(editCoordinatorDraft(editorRef.current, { text }));
	const setAntiSlopRecipient = (recipient: string) =>
		replaceCoordinatorEditor(editCoordinatorDraft(editorRef.current, { recipient }));
	const [coordinatorStagedNotice, setCoordinatorStagedNotice] = useState<string | null>(null);
	// Right Panel Resize Splitter State
	const [isResizingRightPane, setIsResizingRightPane] = useState<boolean>(false);

	// Sync data-theme on root HTML element
	useEffect(() => {
		document.documentElement.setAttribute("data-theme", bootstrap.theme);
		document.documentElement.className = bootstrap.theme === "light" ? "scheme-light" : "scheme-dark";
	}, [bootstrap.theme]);

	const refreshAuxData = useCallback(async (cwd: string, sessionId: string) => {
		if (!window.ompDesktop) return;
		const coordinatorRequest = ++refreshRequestRef.current;
		try {
			const [gitRes, termRes, subRes, jobsRes, skillsRes, advRes, coordRes] = await Promise.allSettled([
				window.ompDesktop.gitStatus(cwd),
				window.ompDesktop.terminalList(),
				window.ompDesktop.acpExt<{ subagents?: OmpSubagentInfo[] }>("_omp/subagents/list", { sessionId }),
				window.ompDesktop.acpExt<{ jobs?: OmpJobInfo[] }>("_omp/jobs/list", { sessionId }),
				window.ompDesktop.acpExt<{ skills?: OmpSkillInfo[] }>("_omp/skills/list", { cwd }),
				window.ompDesktop.acpExt<{ cards?: OmpAdvisorCard[] }>("_omp/advisor/status", { sessionId }),
				window.ompDesktop.acpExt<OmpCoordinatorSnapshot>("_omp/coordinator/status", { sessionId }),
			]);
			if (gitRes.status === "fulfilled" && gitRes.value) {
				setGitStatus(gitRes.value);
			}
			if (termRes.status === "fulfilled" && Array.isArray(termRes.value)) {
				setTerminals(termRes.value);
			}
			if (subRes.status === "fulfilled" && Array.isArray(subRes.value?.subagents)) {
				setSubagents(subRes.value.subagents);
			}
			if (jobsRes.status === "fulfilled" && Array.isArray(jobsRes.value?.jobs)) {
				setJobs(jobsRes.value.jobs);
			}
			if (skillsRes.status === "fulfilled" && Array.isArray(skillsRes.value?.skills)) {
				setSkills(skillsRes.value.skills);
			}
			if (advRes.status === "fulfilled" && Array.isArray(advRes.value?.cards) && advRes.value.cards.length > 0) {
				setAdvisorCards(advRes.value.cards);
			}
			if (
				coordinatorRequest === refreshRequestRef.current &&
				coordRes.status === "fulfilled" &&
				coordRes.value &&
				Array.isArray(coordRes.value.rankedItems)
			) {
				setCoordinatorSnapshot(coordRes.value);
			}
		} catch {
			// Ignore transient errors
		}
	}, []);
	useEffect(() => {
		if (!bootstrap.activeSessionId || !window.ompDesktop) return;
		let cancelled = false;
		let inFlight = false;
		const poll = async () => {
			if (inFlight) return;
			inFlight = true;
			try {
				const result = await window.ompDesktop!.acpExt<{ subagents?: OmpSubagentInfo[] }>("_omp/subagents/list", {
					sessionId: bootstrap.activeSessionId,
				});
				if (!cancelled && Array.isArray(result.subagents)) setSubagents(result.subagents);
			} finally {
				inFlight = false;
			}
		};
		const timer = window.setInterval(() => {
			void poll().catch(() => {});
		}, 1500);
		return () => {
			cancelled = true;
			window.clearInterval(timer);
		};
	}, [bootstrap.activeSessionId]);

	const reloadSessionIfCurrent = useCallback(
		async (sessionId: string, cwd: string) => {
			if (!window.ompDesktop || !sessionId) return;
			const token = loadGuardRef.current.begin(sessionId);
			try {
				const res = await window.ompDesktop.loadSession(sessionId, cwd);
				if (!loadGuardRef.current.isCurrent(token, sessionId)) {
					return;
				}
				if (Array.isArray(res?.timeline)) {
					setTimeline(res.timeline);
				}
				void refreshAuxData(cwd, sessionId);
			} catch {
				// Keep selected session
			}
		},
		[refreshAuxData],
	);

	// Bootstrap initial state & subscribe to main-process / ACP events
	useEffect(() => {
		let unsub: (() => void) | undefined;
		if (window.ompDesktop) {
			void window.ompDesktop
				.getBootstrapState()
				.then(state => {
					if (state) {
						if (typeof state.activeSessionId === "string") {
							activeSessionIdRef.current = state.activeSessionId;
							loadGuardRef.current.begin(state.activeSessionId);
						}
						if (typeof state.activeCwd === "string" && state.activeCwd) {
							activeCwdRef.current = state.activeCwd;
						}
						setBootstrap(prev => ({
							...prev,
							...state,
							projects: state.projects && state.projects.length > 0 ? state.projects : prev.projects,
							recentSessions:
								state.recentSessions && state.recentSessions.length > 0
									? state.recentSessions
									: prev.recentSessions,
						}));
						void refreshAuxData(
							state.activeCwd || INITIAL_BOOTSTRAP_FALLBACK.activeCwd,
							state.activeSessionId || "",
						);
					}
				})
				.catch(() => {});

			unsub = window.ompDesktop.onEvent(event => {
				const { type, payload } = event;
				if (type === "bootstrap-update" && isRecord(payload)) {
					const patch = payload as Partial<OmpBootstrapState>;
					if (typeof patch.activeSessionId === "string" && patch.activeSessionId) {
						activeSessionIdRef.current = patch.activeSessionId;
					}
					if (typeof patch.activeCwd === "string" && patch.activeCwd) {
						activeCwdRef.current = patch.activeCwd;
					}
					setBootstrap(prev => ({ ...prev, ...patch }));
				} else if (type === "timeline-update" && isRecord(payload)) {
					const eventSessionId = extractEventSessionId(payload);
					if (eventSessionId && typeof payload.isRunning === "boolean") {
						sessionRunningMapRef.current.set(eventSessionId, payload.isRunning);
					}
					if (!isEventForActiveSession(activeSessionIdRef.current, eventSessionId)) {
						return;
					}
					const data = payload as {
						sessionId?: string;
						op?: "reset" | "upsert" | "append";
						kind?: string;
						id?: string;
						field?: "text" | "thought";
						value?: string;
						timeline?: OmpTimelineItem[];
						items?: OmpTimelineItem[];
						isRunning?: boolean;
					};
					if (data.kind === "append" || data.op === "append") {
						const appendField = data.field === "thought" ? "thought" : data.field === "text" ? "text" : null;
						const appendId = typeof data.id === "string" ? data.id : "";
						const appendVal = typeof data.value === "string" ? data.value : String(data.value ?? "");
						if (!appendField || !appendId) {
							void reloadSessionIfCurrent(eventSessionId, activeCwdRef.current);
						} else {
							setTimeline(prev => {
								const res = applyTimelineAppend(prev, {
									id: appendId,
									field: appendField,
									value: appendVal,
								});
								if (res.needsReload) {
									queueMicrotask(() => {
										void reloadSessionIfCurrent(eventSessionId, activeCwdRef.current);
									});
									return prev;
								}
								return res.timeline;
							});
						}
					} else if (data.op === "upsert" && Array.isArray(data.items)) {
						const incoming = data.items;
						setTimeline(prev => reconcileTimelineUpsert(prev, incoming));
					} else if (Array.isArray(data.timeline)) {
						setTimeline(data.timeline);
					}
					if (typeof data.isRunning === "boolean") {
						setIsRunning(data.isRunning);
					}
				} else if (type === "turn-state" && isRecord(payload)) {
					const eventSessionId = extractEventSessionId(payload);
					if (eventSessionId && typeof payload.status === "string") {
						sessionRunningMapRef.current.set(eventSessionId, isRunningFromTurnStatus(payload.status));
					}
					if (!isEventForActiveSession(activeSessionIdRef.current, eventSessionId)) {
						return;
					}
					setIsRunning(prev => reduceRunningState(prev, event, activeSessionIdRef.current));
				} else if ((type === "permission-request" || type === "elicitation-request") && isRecord(payload)) {
					const eventSessionId = extractEventSessionId(payload);
					if (eventSessionId) {
						sessionRunningMapRef.current.set(eventSessionId, true);
					}
					if (!isEventForActiveSession(activeSessionIdRef.current, eventSessionId)) {
						return;
					}
					const data = payload as { item?: OmpTimelineItem };
					if (data.item) {
						const incomingItem = data.item;
						setTimeline(prev => reconcileTimelineUpsert(prev, [incomingItem]));
						setIsRunning(true);
					}
				} else if (type === "terminal-update" && isRecord(payload)) {
					setTerminals(prev => applyTerminalUpdateEvent(prev, payload));
				} else if (type === "terminal-removed" && isRecord(payload)) {
					const data = payload as { id?: string };
					if (data.id) {
						setTerminals(prev => prev.filter(t => t.id !== data.id));
					}
				} else if (type === "usage-update" && isRecord(payload)) {
					const eventSessionId = extractEventSessionId(payload);
					if (!isEventForActiveSession(activeSessionIdRef.current, eventSessionId)) {
						return;
					}
					const data = payload as {
						usage?: Partial<OmpUsageSummary>;
					} & Partial<OmpUsageSummary>;
					const usagePatch = data.usage ?? data;
					setUsage(prev => ({
						...prev,
						...(typeof usagePatch.contextUsed === "number" ? { contextUsed: usagePatch.contextUsed } : {}),
						...(typeof usagePatch.contextSize === "number" ? { contextSize: usagePatch.contextSize } : {}),
						...(typeof usagePatch.costUsd === "number" ? { costUsd: usagePatch.costUsd } : {}),
						...(typeof usagePatch.thoughtTokens === "number" ? { thoughtTokens: usagePatch.thoughtTokens } : {}),
						...(Array.isArray(usagePatch.providerReports) ? { providerReports: usagePatch.providerReports } : {}),
					}));
				} else if (type === "browser-open-tab" && isRecord(payload)) {
					const data = payload as { url?: string };
					if (data.url) {
						const newTab: OmpBrowserTab = {
							id: `tab-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
							title: data.url,
							url: data.url,
							kind: "web",
							canGoBack: true,
							canGoForward: false,
						};
						setTabs(prev => [...prev, newTab]);
						setActiveTabId(newTab.id);
					}
				} else if (type === "subagents-update" && isRecord(payload)) {
					const data = payload as { subagents?: OmpSubagentInfo[] };
					if (Array.isArray(data.subagents)) {
						setSubagents(data.subagents);
					}
				}
			});
		}
		return () => {
			if (unsub) unsub();
		};
	}, [refreshAuxData, reloadSessionIfCurrent]);

	// Right Pane Splitter Drag Handler
	useEffect(() => {
		if (!isResizingRightPane) return;
		const handleMouseMove = (e: MouseEvent) => {
			const nextWidth = Math.max(360, Math.min(920, window.innerWidth - e.clientX));
			setBootstrap(prev => ({ ...prev, rightPanelWidth: nextWidth }));
		};
		const handleMouseUp = () => {
			setIsResizingRightPane(false);
			void window.ompDesktop?.saveUiState?.({
				rightPanelWidth: bootstrap.rightPanelWidth,
			});
		};
		window.addEventListener("mousemove", handleMouseMove);
		window.addEventListener("mouseup", handleMouseUp);
		return () => {
			window.removeEventListener("mousemove", handleMouseMove);
			window.removeEventListener("mouseup", handleMouseUp);
		};
	}, [isResizingRightPane, bootstrap.rightPanelWidth]);

	// Center Stage Tab Management Helpers
	const handleOpenOrFocusTab = useCallback(
		(kind: OmpBrowserTab["kind"] = "new-tab", initialUrl = "about:newtab", title = "New tab", pageId?: string) => {
			if (kind === "changes" || kind === "terminal" || kind === "subagents") {
				const existing = tabs.find(t => t.kind === kind);
				if (existing) {
					setActiveTabId(existing.id);
					if (bootstrap.layoutMode === "full-chat") {
						setBootstrap(prev => ({ ...prev, layoutMode: "split" }));
					}
					return;
				}
			}
			const newTab: OmpBrowserTab = {
				id: `tab-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
				title,
				url: initialUrl,
				kind,
				pageId,
				canGoBack: false,
				canGoForward: false,
			};
			setTabs(prev => [...prev, newTab]);
			setActiveTabId(newTab.id);
			if (bootstrap.layoutMode === "full-chat") {
				setBootstrap(prev => ({ ...prev, layoutMode: "split" }));
			}
		},
		[tabs, bootstrap.layoutMode],
	);

	const handleCloseTab = useCallback(
		(tabId: string) => {
			setTabs(prev => {
				const filtered = prev.filter(t => t.id !== tabId);
				if (filtered.length === 0) {
					const fallback: OmpBrowserTab = {
						id: `tab-newtab-${Date.now()}`,
						title: "New tab",
						url: "about:newtab",
						kind: "new-tab",
					};
					setActiveTabId(fallback.id);
					return [fallback];
				}
				if (activeTabId === tabId) {
					setActiveTabId(filtered[filtered.length - 1].id);
				}
				return filtered;
			});
		},
		[activeTabId],
	);

	const handleUpdateTab = useCallback((tabId: string, patch: Partial<OmpBrowserTab>) => {
		setTabs(prev => prev.map(t => (t.id === tabId ? { ...t, ...patch } : t)));
	}, []);

	const handleOpenNewPage = useCallback(
		(existingPageId?: string, initialTitle?: string, initialContent?: string) => {
			if (existingPageId) {
				const existingPage = bootstrap.pages.find(p => p.id === existingPageId);
				if (existingPage) {
					handleOpenOrFocusTab("page", `omp://page/${existingPage.id}`, existingPage.title, existingPage.id);
					return;
				}
			}
			const newPage: OmpDocumentPage = {
				id: `page-${Date.now()}`,
				title: initialTitle || "New page",
				blocks: initialContent
					? markdownToBlocks(initialContent)
					: [
							{
								id: `blk-${Date.now()}-1`,
								type: "h2",
								text: "Goals & Specification",
							},
							{
								id: `blk-${Date.now()}-2`,
								type: "paragraph",
								text: "",
							},
						],
				comments: [],
				updatedAt: Date.now(),
			};
			setBootstrap(prev => ({
				...prev,
				pages: [newPage, ...prev.pages],
			}));
			void window.ompDesktop?.savePage?.(newPage);
			handleOpenOrFocusTab("page", `omp://page/${newPage.id}`, newPage.title, newPage.id);
		},
		[bootstrap.pages, handleOpenOrFocusTab],
	);

	// Session Lifecycle Handlers
	const handleCreateSession = useCallback(
		async (cwd?: string, projectId?: string) => {
			const targetCwd = cwd || bootstrap.activeCwd;
			loadGuardRef.current.begin("");
			setTimeline([]);
			setIsRunning(false);
			setPsiError(null);
			if (window.ompDesktop) {
				try {
					const res = await window.ompDesktop.createSession(targetCwd, projectId);
					const nextSessionId = res?.bootstrap?.activeSessionId || res?.sessionId || "";
					if (nextSessionId) {
						activeSessionIdRef.current = nextSessionId;
						loadGuardRef.current.begin(nextSessionId);
						sessionRunningMapRef.current.set(nextSessionId, false);
					}
					activeCwdRef.current = targetCwd;
					if (res?.bootstrap) {
						setBootstrap(prev => ({ ...prev, ...res.bootstrap }));
					} else if (res?.sessionId) {
						setBootstrap(prev => ({
							...prev,
							activeSessionId: res.sessionId,
							activeCwd: targetCwd,
						}));
					}
					void refreshAuxData(targetCwd, nextSessionId);
				} catch {
					const fallbackId = `local-${Date.now()}`;
					activeSessionIdRef.current = fallbackId;
					loadGuardRef.current.begin(fallbackId);
					setBootstrap(prev => ({
						...prev,
						activeSessionId: fallbackId,
						activeCwd: targetCwd,
					}));
				}
			}
		},
		[bootstrap.activeCwd, refreshAuxData],
	);

	const handleSelectSession = useCallback(
		async (sessionId: string, cwd: string) => {
			const targetCwd = cwd || bootstrap.activeCwd;
			activeSessionIdRef.current = sessionId;
			activeCwdRef.current = targetCwd;
			setPsiError(null);
			setIsRunning(sessionRunningMapRef.current.get(sessionId) ?? false);
			setBootstrap(prev => ({
				...prev,
				activeSessionId: sessionId,
				activeCwd: targetCwd,
			}));
			await reloadSessionIfCurrent(sessionId, targetCwd);
		},
		[bootstrap.activeCwd, reloadSessionIfCurrent],
	);

	const handleSimulatePsiScenario = useCallback(
		async (rawQuery?: string) => {
			const queryText = (rawQuery || "Evaluate optimal architecture & zero-regression rollout path").trim();
			let payload: unknown;
			try {
				payload = await window.ompDesktop?.acpExt("_omp/psi/simulate", {
					queryText,
					sessionId: bootstrap.activeSessionId,
				});
			} catch (err) {
				payload = {
					error: err instanceof Error ? err.message : String(err),
				};
			}
			const resolution = resolvePsiSimulationResult(rawQuery, payload);
			if (!resolution.ok) {
				setPsiError(resolution.error);
				setTimeline(prev => [...prev, resolution.errorItem]);
				return;
			}
			setPsiError(null);
			const scenarioItem = resolution.item;
			setTimeline(prev => {
				const existingIdx = prev.findIndex(x => x.id === scenarioItem.id);
				if (existingIdx >= 0) {
					const copy = [...prev];
					copy[existingIdx] = scenarioItem;
					return copy;
				}
				return [...prev, scenarioItem];
			});
		},
		[bootstrap.activeSessionId],
	);

	const handleUpdatePsiScenario = useCallback(
		async (
			scenarioId: string,
			update: {
				nodeId: string;
				updateKind: "hard_observation" | "virtual_evidence" | "jeffrey_soft_evidence" | "atms_toggle";
				observedState?: 0 | 1;
				doValue?: number;
				targetMarginal?: [number, number];
			},
		) => {
			try {
				const updated = await window.ompDesktop?.acpExt<Partial<PsiScenarioTimelineItem>>("_omp/psi/update", {
					scenarioId,
					...update,
					sessionId: bootstrap.activeSessionId,
				});
				if (updated && updated.outcomeCredal) {
					setTimeline(prev =>
						prev.map(item =>
							item.kind === "psi_scenario" && item.scenarioId === scenarioId
								? ({ ...item, ...updated, kind: "psi_scenario", id: item.id } as PsiScenarioTimelineItem)
								: item,
						),
					);
				}
			} catch {
				// Keep prior scenario state on error
			}
		},
		[bootstrap.activeSessionId],
	);

	const handleCommitPsiScenario = useCallback(
		async (scenarioId: string) => {
			try {
				const res = await window.ompDesktop?.acpExt<{
					unsupported?: boolean;
					success?: boolean;
					error?: string;
				}>("_omp/psi/commit", {
					scenarioId,
					sessionId: bootstrap.activeSessionId,
				});
				if (res?.unsupported || res?.success === false || typeof res?.error === "string") {
					setPsiError(res.error || "Ψ scenario commit failed or is unsupported.");
					return;
				}
				setTimeline(prev =>
					prev.map(item =>
						item.kind === "psi_scenario" && item.scenarioId === scenarioId ? { ...item, committed: true } : item,
					),
				);
			} catch (err) {
				setPsiError(err instanceof Error ? err.message : "Ψ scenario commit failed.");
			}
		},
		[bootstrap.activeSessionId],
	);

	const handleRefreshCoordinator = useCallback(
		async (domain = coordinatorDomain) => {
			setCoordinatorDomain(domain);
			const request = ++refreshRequestRef.current;
			try {
				const snap = await window.ompDesktop?.acpExt<OmpCoordinatorSnapshot>("_omp/coordinator/status", {
					domain,
					sessionId: bootstrap.activeSessionId,
				});
				if (request === refreshRequestRef.current && snap && Array.isArray(snap.rankedItems)) {
					setCoordinatorSnapshot(snap);
				}
			} catch {
				if (request === refreshRequestRef.current)
					setCoordinatorStagedNotice("Queue refresh unavailable; foreground draft retained.");
			}
		},
		[bootstrap.activeSessionId, coordinatorDomain],
	);

	const handleSelectCoordinatorItem = useCallback(
		async (itemId: string | null) => {
			if (coordinatorActionRef.current) return;
			coordinatorActionRef.current = true;
			setCoordinatorActionPending(true);
			const captured = editorRef.current;
			// Release only the lock the UI showed when the user chose Park/switch.
			const releaseItemId = coordinatorSnapshot.focus?.locked
				? coordinatorSnapshot.focus.activeItemId
				: captured.card?.itemId;
			++refreshRequestRef.current;
			const request = ++editorRequestRef.current;
			const current = () =>
				request === editorRequestRef.current && isCurrentCoordinatorDraft(editorRef.current, captured);
			try {
				const snap = itemId
					? await window.ompDesktop?.acpExt<OmpCoordinatorSnapshot>("_omp/coordinator/status", { itemId })
					: null;
				if (!current()) return;
				if (itemId && snap?.topDecisionCard?.itemId !== itemId) {
					setCoordinatorStagedNotice("Item unavailable; foreground draft retained.");
					return;
				}
				if (releaseItemId) {
					const release = await window.ompDesktop?.acpExt<{ success: boolean }>("_omp/coordinator/release-focus", {
						itemId: releaseItemId,
						reason: itemId ? "user_switched" : "user_skipped",
					});
					if (!current()) return;
					if (!release?.success) {
						setCoordinatorStagedNotice("Focus release refused; foreground draft retained.");
						return;
					}
					setCoordinatorSnapshot(previous => ({ ...previous, focus: { locked: false, activeItemId: null } }));
				}
				if (snap?.topDecisionCard) {
					replaceCoordinatorEditor(selectCoordinatorDraft(captured, snap.topDecisionCard));
				} else {
					// Parking retains exact draft text, but removes its staging destination.
					replaceCoordinatorEditor({
						...captured,
						card: null,
						verification: null,
						revision: captured.revision + 1,
					});
				}
				setCoordinatorStagedNotice(
					itemId ? "Selected explicitly; nothing sent." : "Parked by user choice; send status unverified.",
				);
			} catch {
				if (current()) setCoordinatorStagedNotice("Selection unavailable; foreground draft retained.");
			} finally {
				coordinatorActionRef.current = false;
				setCoordinatorActionPending(false);
			}
		},
		[replaceCoordinatorEditor, coordinatorSnapshot.focus],
	);

	const handleVerifyDraft6Gate = useCallback(async () => {
		const captured = editorRef.current;
		const request = ++editorRequestRef.current;
		const current = () =>
			request === editorRequestRef.current && isCurrentCoordinatorDraft(editorRef.current, captured);
		try {
			const res = await window.ompDesktop?.acpExt<
				OmpAntiSlopVerification & { verification?: OmpAntiSlopVerification }
			>("_omp/coordinator/verify-draft", {
				text: captured.text,
				recipient: captured.recipient,
				channel: captured.card?.channel,
			});
			if (!current()) return;
			if (res) {
				replaceCoordinatorEditor({ ...captured, verification: res.verification ?? res });
				return;
			}
		} catch {
			// Missing service is not a passing check.
		}
		if (current()) {
			replaceCoordinatorEditor({ ...captured, verification: null });
			setCoordinatorStagedNotice("Verification unavailable; draft unchanged, semantic status not_checked.");
		}
	}, [replaceCoordinatorEditor]);

	const handleCoordinatorDecision = useCallback(
		async (
			itemId: string,
			optionId: "A" | "B" | "C" | "FAST_ACK",
			surface: "chrome-relay" | "computer-use" = "chrome-relay",
		) => {
			if (coordinatorActionRef.current) return;
			const captured = editorRef.current;
			const card = captured.card;
			if (!card || card.itemId !== itemId || captured.recipient !== card.recipient) {
				setCoordinatorStagedNotice("Select the intended item before preparing; recipient must match its target.");
				return;
			}
			coordinatorActionRef.current = true;
			setCoordinatorActionPending(true);
			++refreshRequestRef.current;
			const request = ++editorRequestRef.current;
			const current = () =>
				request === editorRequestRef.current && isCurrentCoordinatorDraft(editorRef.current, captured);
			try {
				const res = await window.ompDesktop?.acpExt<{
					success?: boolean;
					reason?: string;
					stagedText?: string;
					verification?: OmpAntiSlopVerification;
				}>("_omp/coordinator/decide", {
					itemId,
					optionId,
					customDraftText: captured.text,
					recipient: card.recipient,
					channel: card.channel,
					expectedTarget: card.target,
					surface,
				});
				if (!current()) return;
				if (res?.success && res.stagedText !== undefined) {
					setCoordinatorSnapshot(previous => ({
						...previous,
						focus: { locked: true, activeItemId: card.itemId },
					}));
					// Preparation never inserts into chat or an external composer.
					replaceCoordinatorEditor({ ...captured, verification: res.verification ?? null });
					setCoordinatorStagedNotice(
						`Prepared [${optionId}] for ${card.target}; UI not_checked, semantic not_checked, not sent.`,
					);
				} else {
					setCoordinatorStagedNotice(`Not prepared: ${res?.reason ?? "request refused or service unavailable."}`);
				}
			} catch {
				if (current())
					setCoordinatorStagedNotice("Not prepared: unavailable or destination changed; reselect to review.");
			} finally {
				coordinatorActionRef.current = false;
				setCoordinatorActionPending(false);
			}
		},
		[replaceCoordinatorEditor],
	);
	const handleSendPrompt = useCallback(
		async (text: string, attachments: UserAttachment[], mode: "send" | "steer" | "queue" | "background" = "send") => {
			if (!text.trim() && attachments.length === 0) return;

			const optimisticUserItem =
				mode !== "steer" && mode !== "background" ? createOptimisticUserItem(text, attachments) : null;
			if (optimisticUserItem) {
				setTimeline(prev => [...prev, optimisticUserItem]);
			}

			if (bootstrap.activeOverlays.includes("psi") || /^\/psi\b/i.test(text.trim()) || /^psi\b/i.test(text.trim())) {
				const cleanQuery = text.replace(/^\/?psi(\s+simulate)?\s*/i, "").trim() || text.trim();
				void handleSimulatePsiScenario(cleanQuery);
			}
			if (/^\/?(?:coordinator|coord)\b/i.test(text.trim())) {
				setCoordinatorStudioOpen(true);
				const arg = text.replace(/^\/?(?:coordinator|coord)\s*/i, "").trim();
				void handleRefreshCoordinator(arg || "all");
			}

			try {
				if (!window.ompDesktop) throw new Error("Desktop transport is unavailable.");
				const result = await window.ompDesktop.sendPrompt({
					sessionId: bootstrap.activeSessionId,
					text,
					attachments,
					mode,
				});
				requireAccepted(result);
				if (optimisticUserItem) {
					const canonicalId = extractCanonicalUserItemId(result);
					if (canonicalId) {
						setTimeline(prev => reconcileOptimisticUserId(prev, optimisticUserItem.id, canonicalId));
					}
				}
			} catch (error) {
				if (optimisticUserItem) {
					setTimeline(prev => prev.filter(item => item.id !== optimisticUserItem.id));
				}
				throw error;
			} finally {
				void refreshAuxData(bootstrap.activeCwd, bootstrap.activeSessionId);
			}
		},
		[
			bootstrap.activeSessionId,
			bootstrap.activeCwd,
			bootstrap.activeOverlays,
			handleSimulatePsiScenario,
			refreshAuxData,
		],
	);

	// Deleting a session with running background requests asks first: cancel them, keep them, or back out.
	const handleDeleteSession = useCallback(async (sessionId: string, backgroundRequests?: "cancel" | "keep") => {
		const result = await window.ompDesktop?.deleteSession?.(
			sessionId,
			backgroundRequests ? { backgroundRequests } : undefined,
		);
		if (result?.needsConfirmation) {
			setPendingParentDeletion({ sessionId, running: result.runningBackgroundRequests ?? [] });
			return;
		}
		setPendingParentDeletion(null);
		setBootstrap(prev => ({
			...prev,
			recentSessions: prev.recentSessions.filter(s => s.sessionId !== sessionId),
		}));
	}, []);

	const handleCancelTurn = useCallback(async () => {
		await window.ompDesktop?.cancelTurn?.(bootstrap.activeSessionId);
	}, [bootstrap.activeSessionId]);

	const handleSelectModel = useCallback(
		async (modelId: string) => {
			setBootstrap(prev => ({ ...prev, currentModelId: modelId }));
			await window.ompDesktop?.setConfigOption?.({
				sessionId: bootstrap.activeSessionId,
				configId: "model",
				value: modelId,
			});
		},
		[bootstrap.activeSessionId],
	);

	const handleSelectThinking = useCallback(
		async (thinkingId: OmpThinkingLevel) => {
			setBootstrap(prev => ({ ...prev, currentThinkingId: thinkingId }));
			await window.ompDesktop?.setConfigOption?.({
				sessionId: bootstrap.activeSessionId,
				configId: "thinking",
				value: thinkingId,
			});
		},
		[bootstrap.activeSessionId],
	);

	const handleSelectApprovalMode = useCallback(
		async (mode: OmpApprovalMode) => {
			setBootstrap(prev => ({ ...prev, approvalMode: mode }));
			await window.ompDesktop?.setApprovalMode?.({
				sessionId: bootstrap.activeSessionId,
				mode,
			});
		},
		[bootstrap.activeSessionId],
	);

	const handleSelectServiceTier = useCallback(
		async (serviceTier: OmpServiceTier) => {
			setBootstrap(prev => ({ ...prev, serviceTier }));
			await window.ompDesktop?.setServiceTier?.({
				sessionId: bootstrap.activeSessionId,
				serviceTier,
			});
		},
		[bootstrap.activeSessionId],
	);

	const handleSelectSessionMode = useCallback(
		async (mode: OmpBaseMode) => {
			await window.ompDesktop?.setExtendedMode?.({
				sessionId: bootstrap.activeSessionId,
				mode,
			});
			setBootstrap(prev =>
				mode === "default" || mode === "plan"
					? { ...prev, currentModeId: mode, extendedMode: "default" }
					: { ...prev, extendedMode: mode },
			);
		},
		[bootstrap.activeSessionId],
	);

	const handleToggleOverlay = useCallback(
		async (overlay: OmpOverlayMode, enabled: boolean) => {
			await window.ompDesktop?.setOverlay({
				sessionId: bootstrap.activeSessionId,
				overlay,
				enabled,
			});
			setBootstrap(prev => ({
				...prev,
				activeOverlays: enabled
					? [...new Set([...prev.activeOverlays, overlay])]
					: prev.activeOverlays.filter(value => value !== overlay),
			}));
		},
		[bootstrap.activeSessionId],
	);

	const handleToggleSidebar = useCallback(() => {
		setBootstrap(prev => {
			const next = !prev.sidebarCollapsed;
			void window.ompDesktop?.saveUiState?.({ sidebarCollapsed: next });
			return { ...prev, sidebarCollapsed: next };
		});
	}, []);

	const handleCycleLayout = useCallback(() => {
		setBootstrap(prev => {
			const order: WorkspaceLayoutMode[] = ["split", "full-stage", "full-chat"];
			const next = order[(order.indexOf(prev.layoutMode) + 1) % order.length];
			void window.ompDesktop?.saveUiState?.({ layoutMode: next });
			return { ...prev, layoutMode: next };
		});
	}, []);

	const handleToggleExpandStage = useCallback(() => {
		setBootstrap(prev => {
			const next: WorkspaceLayoutMode = prev.layoutMode === "full-stage" ? "split" : "full-stage";
			void window.ompDesktop?.saveUiState?.({ layoutMode: next });
			return { ...prev, layoutMode: next };
		});
	}, []);

	const handleOpenFolderPicker = useCallback(async () => {
		const picked = await window.ompDesktop?.pickDirectory?.(bootstrap.activeCwd);
		if (picked) {
			setBootstrap(prev => ({ ...prev, activeCwd: picked }));
			void refreshAuxData(picked, bootstrap.activeSessionId);
		}
	}, [bootstrap.activeCwd, bootstrap.activeSessionId, refreshAuxData]);

	const handleAttachToComposer = useCallback((attachment: UserAttachment, promptText?: string) => {
		setExternalAttachments(prev => [...prev, attachment]);
		if (promptText) {
			setExternalInsertText(promptText);
		}
	}, []);

	const handleWakeRelay = useCallback(async (emailOrPort: string) => {
		if (!window.ompDesktop?.wakeRelayProfile) {
			return { ok: true, output: `Relay ${emailOrPort} ready` };
		}
		return window.ompDesktop.wakeRelayProfile(emailOrPort);
	}, []);

	// Global Keyboard Shortcuts (matching Codex Desktop 1:1)
	useEffect(() => {
		const handleGlobalKeyDown = (e: KeyboardEvent) => {
			const mod = e.ctrlKey || e.metaKey;

			if (e.key === "Escape" && isRunning) {
				void handleCancelTurn();
				return;
			}

			if (!mod) return;
			const key = e.key.toLowerCase();

			if (key === "k" || key === "p") {
				e.preventDefault();
				setSpotlightOpen(v => !v);
			} else if (key === "b") {
				e.preventDefault();
				handleToggleSidebar();
			} else if (key === "n" && !e.shiftKey) {
				e.preventDefault();
				void handleCreateSession();
			} else if (key === "t" && !e.shiftKey) {
				e.preventDefault();
				handleOpenOrFocusTab("new-tab", "about:newtab", "New tab");
			} else if (key === "w" && !e.shiftKey) {
				e.preventDefault();
				handleCloseTab(activeTabId);
			} else if (key === "l") {
				e.preventDefault();
				addressBarRef.current?.focus();
				addressBarRef.current?.select();
			} else if (e.key === "`") {
				e.preventDefault();
				handleOpenOrFocusTab("terminal", "omp://terminal", "Terminal");
			} else if (key === ",") {
				e.preventDefault();
				setSettingsInitialTab("general");
				setSettingsModalOpen(true);
			} else if (key === "/") {
				e.preventDefault();
				setSettingsInitialTab("shortcuts");
				setSettingsModalOpen(true);
			} else if (e.key === "\\") {
				e.preventDefault();
				handleCycleLayout();
			} else if (e.shiftKey && key === "d") {
				e.preventDefault();
				handleToggleExpandStage();
			} else if (e.shiftKey && key === "c") {
				e.preventDefault();
				handleOpenOrFocusTab("changes", "omp://changes", "Changes");
			} else if (e.shiftKey && key === "m") {
				e.preventDefault();
				void handleSelectSessionMode(bootstrap.currentModeId === "plan" ? "default" : "plan");
			} else if (e.shiftKey && key === "f") {
				e.preventDefault();
				const tiers: OmpServiceTier[] = ["default", "fast", "ultrafast"];
				const nextTier = tiers[(tiers.indexOf(bootstrap.serviceTier) + 1) % tiers.length];
				void handleSelectServiceTier(nextTier);
			} else if (e.shiftKey && key === "a") {
				e.preventDefault();
				const current = tabs.find(t => t.id === activeTabId);
				if (current) {
					handleUpdateTab(current.id, {
						annotationMode: !current.annotationMode,
					});
				}
			}
		};

		window.addEventListener("keydown", handleGlobalKeyDown);
		return () => window.removeEventListener("keydown", handleGlobalKeyDown);
	}, [
		isRunning,
		activeTabId,
		tabs,
		bootstrap.currentModeId,
		bootstrap.serviceTier,
		handleCancelTurn,
		handleToggleSidebar,
		handleCreateSession,
		handleOpenOrFocusTab,
		handleCloseTab,
		handleCycleLayout,
		handleToggleExpandStage,
		handleSelectSessionMode,
		handleSelectServiceTier,
		handleUpdateTab,
	]);

	// Build Spotlight Command Palette Registry
	const spotlightCommands = useMemo<SpotlightCommandItem[]>(
		() => [
			{
				id: "new-chat",
				title: "New chat",
				category: "Chat",
				shortcut: "Ctrl+N",
				action: () => void handleCreateSession(),
			},
			{
				id: "new-page",
				title: "New page (Canvas Markdown Document)",
				category: "Center Stage",
				action: () => handleOpenNewPage(),
			},
			{
				id: "new-browser-tab",
				title: "New browser tab",
				category: "Center Stage",
				shortcut: "Ctrl+T",
				action: () => handleOpenOrFocusTab("new-tab", "about:newtab", "New tab"),
			},
			{
				id: "open-changes",
				title: "Open Git Changes & Diff Review",
				category: "Center Stage",
				shortcut: "Ctrl+Shift+C",
				action: () => handleOpenOrFocusTab("changes", "omp://changes", "Changes"),
			},
			{
				id: "open-terminal",
				title: "Open Integrated PTY Terminal",
				category: "Center Stage",
				shortcut: "Ctrl+`",
				action: () => handleOpenOrFocusTab("terminal", "omp://terminal", "Terminal"),
			},
			{
				id: "open-subagents",
				title: "Open Subagent DAG, Background Jobs & Mnemopi Memory",
				category: "omp ACP",
				action: () => handleOpenOrFocusTab("subagents", "omp://subagents", "Subagents & Jobs"),
			},
			{
				id: "open-skills",
				title: "Open Skills & Plugins Marketplace",
				category: "omp ACP",
				action: () => setSkillsModalOpen(true),
			},
			{
				id: "open-automations",
				title: "Open Automations & Scheduled Tasks",
				category: "omp ACP",
				action: () => setAutomationsModalOpen(true),
			},
			{
				id: "open-agents-md",
				title: "Edit AGENTS.md System Instructions",
				category: "Settings",
				action: () => {
					setSettingsInitialTab("agents-md");
					setSettingsModalOpen(true);
				},
			},
			{
				id: "open-chrome-relays",
				title: "Manage 17 Chrome Profile Relays",
				category: "Browser",
				action: () => {
					setSettingsInitialTab("chrome-relays");
					setSettingsModalOpen(true);
				},
			},
			{
				id: "toggle-sidebar",
				title: "Toggle left sidebar",
				category: "Layout",
				shortcut: "Ctrl+B",
				action: handleToggleSidebar,
			},
			{
				id: "cycle-layout",
				title: "Cycle workspace layout (Split / Full Stage / Full Chat)",
				category: "Layout",
				shortcut: "Ctrl+\\",
				action: handleCycleLayout,
			},
			{
				id: "toggle-plan-mode",
				title: "Toggle Plan Mode",
				category: "Composer",
				shortcut: "Ctrl+Shift+M",
				action: () => void handleSelectSessionMode(bootstrap.currentModeId === "plan" ? "default" : "plan"),
			},
			{
				id: "toggle-psi-mode",
				title: "Toggle Ψ Psi Probabilistic Scenario & Foresight Mode",
				category: "Composer",
				action: () => void handleToggleOverlay("psi", !bootstrap.activeOverlays.includes("psi")),
			},
			{
				id: "toggle-coordinator-studio",
				title: "Open Coordinator SLA Radar & 6-Gate Anti-Slop Studio (/coordinator)",
				category: "omp ACP",
				action: () => {
					setCoordinatorStudioOpen(v => !v);
					void handleRefreshCoordinator();
				},
			},
			{
				id: "open-settings",
				title: "Open Settings",
				category: "General",
				shortcut: "Ctrl+,",
				action: () => {
					setSettingsInitialTab("general");
					setSettingsModalOpen(true);
				},
			},
			{
				id: "open-shortcuts",
				title: "Keyboard Shortcuts Reference",
				category: "General",
				shortcut: "Ctrl+/",
				action: () => {
					setSettingsInitialTab("shortcuts");
					setSettingsModalOpen(true);
				},
			},
		],
		[
			bootstrap.currentModeId,
			bootstrap.activeOverlays,
			handleToggleOverlay,
			handleCreateSession,
			handleOpenNewPage,
			handleOpenOrFocusTab,
			handleToggleSidebar,
			handleCycleLayout,
			handleSelectSessionMode,
		],
	);

	const pendingApprovalsCount = useMemo(
		() =>
			timeline.filter(
				item =>
					(item.kind === "approval" && !item.resolvedOptionId) ||
					(item.kind === "elicitation" && !item.resolvedAction),
			).length,
		[timeline],
	);

	const [sessionPriorityTier, setSessionPriorityTier] = useState<
		"realtime" | "high" | "normal" | "low" | "background"
	>("realtime");

	const activeQuestionText = useMemo(() => {
		for (let i = timeline.length - 1; i >= 0; i--) {
			const item = timeline[i];
			if (item && item.kind === "user" && item.text.trim()) {
				return item.text.trim();
			}
		}
		return "";
	}, [timeline]);

	const handleToggleRealtimePriority = useCallback(() => {
		setSessionPriorityTier(prev => {
			const next = prev === "realtime" ? "normal" : "realtime";
			const desktop: unknown = window.ompDesktop;
			if (
				desktop &&
				typeof desktop === "object" &&
				"invokeGuiExt" in desktop &&
				typeof desktop.invokeGuiExt === "function"
			) {
				void desktop.invokeGuiExt("_omp/scheduler/set-priority", {
					sessionId: bootstrap.activeSessionId,
					tier: next,
				});
			}
			return next;
		});
	}, [bootstrap.activeSessionId]);
	const showCenterStage = bootstrap.layoutMode !== "full-chat";
	const showRightChatPane = bootstrap.layoutMode !== "full-stage";

	return (
		<div
			className="omp-desktop-shell"
			style={{
				width: "100vw",
				height: "100vh",
				display: "flex",
				flexDirection: "column",
				backgroundColor: "#121212",
				color: "#dfdfdf",
				overflow: "hidden",
				fontFamily: "var(--font-sans)",
			}}
		>
			{/* 1. Custom 42px Window TitleBar */}
			<TitleBar
				sidebarCollapsed={bootstrap.sidebarCollapsed}
				layoutMode={bootstrap.layoutMode}
				onToggleSidebar={handleToggleSidebar}
				onNewChat={() => void handleCreateSession()}
				onNewPage={() => handleOpenNewPage()}
				onNewBrowserTab={() => handleOpenOrFocusTab("new-tab", "about:newtab", "New tab")}
				onOpenFolder={() => void handleOpenFolderPicker()}
				onToggleTerminal={() => handleOpenOrFocusTab("terminal", "omp://terminal", "Terminal")}
				onToggleChanges={() => handleOpenOrFocusTab("changes", "omp://changes", "Changes")}
				onCycleLayout={handleCycleLayout}
				onSetLayoutMode={mode => setBootstrap(prev => ({ ...prev, layoutMode: mode }))}
				onOpenSettings={() => {
					setSettingsInitialTab("general");
					setSettingsModalOpen(true);
				}}
				onOpenShortcuts={() => {
					setSettingsInitialTab("shortcuts");
					setSettingsModalOpen(true);
				}}
				onOpenSearch={() => setSpotlightOpen(true)}
			/>

			{/* 2. Main 3-Column Workspace Container */}
			<div
				style={{
					display: "flex",
					flex: 1,
					minHeight: 0,
					minWidth: 0,
					position: "relative",
					overflow: "hidden",
				}}
			>
				{/* A. Left 50px Global Icon Rail */}
				<LeftIconRail
					activeNav={activeNav}
					onSelectNav={nav => {
						setActiveNav(nav);
						localStorage.setItem("omp.desktop.nav", nav);
						if (nav === "pages") handleOpenNewPage();
						else if (nav === "automations") setAutomationsModalOpen(true);
						else if (nav === "skills") setSkillsModalOpen(true);
						else if (nav === "more") handleOpenOrFocusTab("subagents", "omp://subagents", "Subagents & Jobs");
						else if (nav === "apps") {
							setSettingsInitialTab("chrome-relays");
							setSettingsModalOpen(true);
						}
					}}
					onNewPage={() => handleOpenNewPage()}
					onOpenAutomations={() => setAutomationsModalOpen(true)}
					onOpenSkills={() => setSkillsModalOpen(true)}
					onOpenMore={() => handleOpenOrFocusTab("subagents", "omp://subagents", "Subagents & Jobs")}
					onOpenApps={() => {
						setSettingsInitialTab("chrome-relays");
						setSettingsModalOpen(true);
					}}
					onOpenSettings={() => {
						setSettingsInitialTab("general");
						setSettingsModalOpen(true);
					}}
					theme={bootstrap.theme}
					onToggleTheme={() => {
						const nextTheme = bootstrap.theme === "dark" ? "light" : "dark";
						setBootstrap(prev => ({ ...prev, theme: nextTheme }));
						void window.ompDesktop?.setTheme?.(nextTheme);
					}}
					connected={bootstrap.connected}
					acpPid={bootstrap.acpPid}
					userName={bootstrap.host?.userName}
					hostName={bootstrap.host?.hostName}
					usage={usage}
					advisorCards={advisorCards}
					subagentsCount={subagents.filter(s => s.status === "running").length}
					jobsCount={jobs.filter(j => j.status === "running").length}
				/>
				{activeNav === "council" && (
					<CouncilSection
						style={{ position: "absolute", inset: "0 0 0 var(--app-shell-navigation-rail-width)", zIndex: 40 }}
					/>
				)}

				{/* B. Collapsible Project Folders & Recents Sidebar */}
				<Sidebar
					collapsed={bootstrap.sidebarCollapsed}
					width={bootstrap.sidebarWidth}
					onResize={nextWidth => setBootstrap(prev => ({ ...prev, sidebarWidth: nextWidth }))}
					brandTitle={brandTitle}
					onChangeBrandTitle={setBrandTitle}
					activeCwd={bootstrap.activeCwd}
					activeSessionId={bootstrap.activeSessionId}
					projects={bootstrap.projects}
					recentSessions={bootstrap.recentSessions}
					pinnedSessionIds={bootstrap.pinnedSessionIds}
					advisorCount={advisorCards.length}
					onSelectSession={(sessionId, cwd) => void handleSelectSession(sessionId, cwd)}
					onCreateSession={(cwd, projectId) => void handleCreateSession(cwd, projectId)}
					onAddProjectFolder={() => void handleOpenFolderPicker()}
					onToggleFolder={folderId => {
						setBootstrap(prev => ({
							...prev,
							projects: prev.projects.map(p => (p.id === folderId ? { ...p, collapsed: !p.collapsed } : p)),
						}));
					}}
					onRenameSession={(sessionId, title) => {
						setBootstrap(prev => ({
							...prev,
							recentSessions: prev.recentSessions.map(s => (s.sessionId === sessionId ? { ...s, title } : s)),
						}));
						void window.ompDesktop?.renameSession?.(sessionId, title);
					}}
					onPinSession={(sessionId, pinned) => {
						void window.ompDesktop?.pinSession?.(sessionId, pinned).then(res => {
							if (res?.pinnedSessionIds) {
								setBootstrap(prev => ({
									...prev,
									pinnedSessionIds: res.pinnedSessionIds,
								}));
							}
						});
					}}
					onForkSession={(sessionId, cwd) => {
						void window.ompDesktop?.forkSession?.(sessionId, cwd).then(res => {
							if (res?.sessionId) {
								void handleSelectSession(res.sessionId, cwd);
							}
						});
					}}
					onDeleteSession={sessionId => void handleDeleteSession(sessionId)}
					onOpenSearch={() => setSpotlightOpen(true)}
					onOpenNotifications={() => handleOpenOrFocusTab("subagents", "omp://subagents", "Subagents & Jobs")}
				/>

				{/* C. Center Stage Multi-Surface Container */}
				{showCenterStage && (
					<CenterStageBrowser
						tabs={tabs}
						activeTabId={activeTabId}
						isExpanded={bootstrap.layoutMode === "full-stage"}
						relays={bootstrap.relays}
						addressBarRef={addressBarRef}
						onSelectTab={setActiveTabId}
						onCloseTab={handleCloseTab}
						onNewTab={(kind, url, title) => handleOpenOrFocusTab(kind, url, title)}
						onUpdateTab={handleUpdateTab}
						onToggleExpand={handleToggleExpandStage}
						onOpenNewPage={() => handleOpenNewPage()}
						onAttachToComposer={handleAttachToComposer}
						onWakeRelay={handleWakeRelay}
						renderPageTab={tab => {
							const pageObj = bootstrap.pages.find(p => p.id === tab.pageId) ??
								bootstrap.pages[0] ?? {
									id: tab.pageId || `page-${tab.id}`,
									title: tab.title,
									blocks: [],
									comments: [],
									updatedAt: Date.now(),
								};
							return (
								<DocumentPageEditor
									page={pageObj}
									knowledgeVaultDir={bootstrap.host?.knowledgeVaultDir}
									authorName={bootstrap.host?.userName}
									onSavePage={async updatedPage => {
										setBootstrap(prev => {
											const exists = prev.pages.some(p => p.id === updatedPage.id);
											const nextPages = exists
												? prev.pages.map(p => (p.id === updatedPage.id ? updatedPage : p))
												: [updatedPage, ...prev.pages];
											return { ...prev, pages: nextPages };
										});
										handleUpdateTab(tab.id, { title: updatedPage.title });
										await window.ompDesktop?.savePage?.(updatedPage);
									}}
									onDeletePage={async pageId => {
										setBootstrap(prev => ({
											...prev,
											pages: prev.pages.filter(p => p.id !== pageId),
										}));
										await window.ompDesktop?.deletePage?.(pageId);
										handleCloseTab(tab.id);
									}}
									onSendPageToChat={(attachment, _mdContent, promptInstruction) => {
										handleAttachToComposer(attachment, promptInstruction);
									}}
								/>
							);
						}}
						renderChangesTab={() => (
							<DiffReviewPane
								cwd={bootstrap.activeCwd}
								gitStatus={gitStatus}
								annotations={diffAnnotations}
								selectedFilePath={selectedDiffFile}
								onAnnotationsChange={setDiffAnnotations}
								onSendAnnotationsToChat={(formattedPrompt, anns) => {
									const att: UserAttachment = {
										id: `diff-notes-${Date.now()}`,
										name: `${anns.length} Diff Review Comments`,
										kind: "diff-note",
									};
									handleAttachToComposer(att, formattedPrompt);
								}}
								onSwitchCwd={newCwd => {
									setBootstrap(prev => ({ ...prev, activeCwd: newCwd }));
									void refreshAuxData(newCwd, bootstrap.activeSessionId);
								}}
								onRefreshGit={() => void refreshAuxData(bootstrap.activeCwd, bootstrap.activeSessionId)}
							/>
						)}
						renderTerminalTab={() => (
							<TerminalPane
								cwd={bootstrap.activeCwd}
								terminals={terminals}
								activeTerminalId={activeTerminalId}
								onActiveTerminalChange={setActiveTerminalId}
								onTerminalsChange={setTerminals}
								onSendOutputToChat={(formattedText, term) => {
									const att: UserAttachment = {
										id: `term-${term.id}-${Date.now()}`,
										name: `Terminal: ${term.title}`,
										kind: "file",
									};
									handleAttachToComposer(att, formattedText);
								}}
							/>
						)}
						renderSubagentsTab={() => (
							<SubagentsAndJobsView
								sessionId={bootstrap.activeSessionId}
								activeCwd={bootstrap.activeCwd}
								subagents={subagents}
								jobs={jobs}
								advisorCards={advisorCards}
								onRefresh={() => void refreshAuxData(bootstrap.activeCwd, bootstrap.activeSessionId)}
								onInsertMemoryToChat={memText => setExternalInsertText(memText)}
							/>
						)}
					/>
				)}

				{/* Resizable Vertical Splitter between Center Stage & Right Chat/Work Pane */}
				{showCenterStage && showRightChatPane && (
					<div
						onMouseDown={() => setIsResizingRightPane(true)}
						onDoubleClick={() => setBootstrap(prev => ({ ...prev, rightPanelWidth: 490 }))}
						title="Drag to resize Chat pane (double-click to reset)"
						style={{
							width: 4,
							cursor: "col-resize",
							backgroundColor: isResizingRightPane ? "#0285ff" : "transparent",
							marginLeft: -2,
							marginRight: -2,
							zIndex: 30,
							transition: "background-color 0.12s ease",
						}}
					/>
				)}

				{/* D. Right Chat / Work Pane */}
				{showRightChatPane && (
					<div
						style={{
							width: bootstrap.layoutMode === "full-chat" ? "100%" : bootstrap.rightPanelWidth,
							maxWidth: bootstrap.layoutMode === "full-chat" ? "100%" : "52vw",
							minWidth: bootstrap.layoutMode === "full-chat" ? 0 : 280,
							flex: bootstrap.layoutMode === "full-chat" ? 1 : "0 1 auto",
							backgroundColor: "#181818",
							display: "flex",
							flexDirection: "column",
							minHeight: 0,
							position: "relative",
						}}
					>
						{/* Live Coordinator SLA Radar & 6-Gate Anti-Slop Studio Header Pill + Drawer */}
						<div
							data-testid="coordinator-sla-radar-bar"
							style={{
								display: "flex",
								alignItems: "center",
								justifyContent: "space-between",
								backgroundColor: "#181818",
								borderBottom: "1px solid rgba(255, 255, 255, 0.07)",
								padding: "6px 14px",
								height: "38px",
								gap: "8px",
								flexShrink: 0,
							}}
						>
							<div style={{ display: "flex", alignItems: "center", gap: "8px", minWidth: 0 }}>
								<span
									style={{
										width: "7px",
										height: "7px",
										borderRadius: "9999px",
										backgroundColor: "#339cff",
										flexShrink: 0,
									}}
								/>
								<span
									className="omp-studio-pill"
									style={{
										backgroundColor: "#212121",
										border: "1px solid rgba(255, 255, 255, 0.08)",
										color: "#f3f3f3",
										fontSize: "11.5px",
										fontWeight: 500,
										padding: "2px 8px",
										borderRadius: "6px",
										whiteSpace: "nowrap",
									}}
								>
									SLA Radar ·{" "}
									{coordinatorSnapshot.status === "unavailable"
										? "unavailable"
										: coordinatorSnapshot.activeRankedCount}
								</span>
								<span
									style={{
										color: "#b9b9b9",
										fontSize: "12px",
										overflow: "hidden",
										textOverflow: "ellipsis",
										whiteSpace: "nowrap",
									}}
								>
									{activeCoordinatorCard?.title ?? "Select an item; no foreground draft selected"}
								</span>
							</div>
							<div style={{ display: "flex", alignItems: "center", gap: "6px", flexShrink: 0 }}>
								<button
									type="button"
									className="omp-studio-pill"
									data-testid="header-priority-rt-badge"
									onClick={handleToggleRealtimePriority}
									title="Toggle realtime session priority (/priority)"
									style={{
										height: "26px",
										backgroundColor: "#212121",
										border:
											sessionPriorityTier === "realtime"
												? "1px solid rgba(51, 156, 255, 0.45)"
												: "1px solid rgba(255, 255, 255, 0.1)",
										color: sessionPriorityTier === "realtime" ? "#339cff" : "#ededed",
										borderRadius: "6px",
										padding: "3px 8px",
										fontSize: "11.5px",
										fontWeight: 600,
										cursor: "pointer",
									}}
								>
									⚡ {sessionPriorityTier === "realtime" ? "RT" : sessionPriorityTier.toUpperCase()}
								</button>
								<button
									type="button"
									className="omp-studio-pill"
									data-testid="coordinator-fast-ack-btn"
									disabled={!activeCoordinatorCard || coordinatorActionPending}
									onClick={() =>
										activeCoordinatorCard && setAntiSlopDraftText(activeCoordinatorCard.fastAck.stage1AckText)
									}
									style={{
										height: "26px",
										backgroundColor: "#212121",
										border: "1px solid rgba(255, 255, 255, 0.1)",
										color: "#ededed",
										borderRadius: "6px",
										padding: "3px 9px",
										fontSize: "11.5px",
										fontWeight: 500,
										cursor: "pointer",
									}}
								>
									Load acknowledgment draft
								</button>
								<button
									type="button"
									className="omp-studio-pill"
									data-testid="coordinator-studio-toggle-btn"
									onClick={() => {
										setCoordinatorStudioOpen(v => !v);
										if (!coordinatorStudioOpen) void handleRefreshCoordinator();
									}}
									style={{
										height: "26px",
										backgroundColor: coordinatorStudioOpen ? "#2a2a2a" : "#212121",
										border: coordinatorStudioOpen
											? "1px solid rgba(51, 156, 255, 0.45)"
											: "1px solid rgba(255, 255, 255, 0.1)",
										color: "#ededed",
										borderRadius: "6px",
										padding: "3px 9px",
										fontSize: "11.5px",
										fontWeight: 500,
										cursor: "pointer",
									}}
								>
									{coordinatorStudioOpen ? "Close" : "Coordinator"}
								</button>
							</div>
						</div>

						{coordinatorStudioOpen && (
							<div
								className="omp-inspector-popover"
								data-testid="coordinator-anti-slop-drawer"
								style={{
									position: "absolute",
									top: "42px",
									right: "12px",
									left: "12px",
									zIndex: 45,
									backgroundColor: "#1c1c1c",
									border: "1px solid rgba(255, 255, 255, 0.12)",
									borderRadius: "12px",
									boxShadow: "0 18px 48px rgba(0, 0, 0, 0.65)",
									padding: "14px",
									color: "#f3f3f3",
									display: "flex",
									flexDirection: "column",
									gap: "10px",
									maxHeight: "380px",
									overflowY: "auto",
								}}
							>
								<div
									style={{
										display: "flex",
										alignItems: "center",
										justifyContent: "space-between",
										gap: "8px",
									}}
								>
									<span style={{ fontWeight: 600, fontSize: "12px", color: "#f3f3f3" }}>
										Coordinator SLA Queue (Whittle cμ) &amp; 6-Gate Anti-Slop Verifier
									</span>
									<div style={{ display: "flex", gap: "4px", flexWrap: "wrap" }}>
										{(["all", "work", "career", "finance", "personal", "family"] as const).map(dom => (
											<button
												key={dom}
												type="button"
												className="omp-mode-chip"
												onClick={() => void handleRefreshCoordinator(dom)}
												style={{
													padding: "2px 7px",
													borderRadius: "6px",
													border:
														coordinatorDomain === dom
															? "1px solid rgba(51, 156, 255, 0.45)"
															: "1px solid rgba(255, 255, 255, 0.08)",
													backgroundColor: coordinatorDomain === dom ? "#2a2a2a" : "#242424",
													color: coordinatorDomain === dom ? "#f3f3f3" : "#b9b9b9",
													fontSize: "10.5px",
													fontWeight: 500,
													cursor: "pointer",
												}}
											>
												{dom}
											</button>
										))}
									</div>
								</div>

								{/* Ranked Items */}
								<div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
									{coordinatorSnapshot.rankedItems.map(item => (
										<div
											key={item.id}
											style={{
												display: "flex",
												alignItems: "center",
												justifyContent: "space-between",
												padding: "6px 10px",
												borderRadius: "8px",
												backgroundColor: "#242424",
												border: "1px solid rgba(255, 255, 255, 0.08)",
											}}
										>
											<span style={{ color: "#f3f3f3", fontSize: "11.5px" }}>
												<strong>#{item.rank}</strong> [{item.priority || "P1"}] {item.title} · I=
												{item.whittleIndex.toFixed(1)}
												{item.staleE23 ? " · E-23 (>60m)" : " · fresh"}
											</span>
											<span style={{ color: "#b9b9b9", fontSize: "10.5px" }}>
												Relay :{item.relayPort} ({item.relayEmail})
											</span>
											<button
												type="button"
												disabled={coordinatorActionPending}
												data-testid={`coordinator-select-${item.id}`}
												onClick={() => void handleSelectCoordinatorItem(item.id)}
											>
												Select / switch
											</button>
										</div>
									))}
								</div>

								{/* 1-Click Decision Options A / B / C & Surface Staging */}
								{activeCoordinatorCard && (
									<div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
										{(["A", "B", "C"] as const).map(optId => (
											<button
												key={optId}
												type="button"
												className="omp-studio-pill"
												data-testid={`coordinator-decide-${optId.toLowerCase()}-btn`}
												onClick={() =>
													setAntiSlopDraftText(
														activeCoordinatorCard.options.find(option => option.optionId === optId)
															?.draftText ?? "",
													)
												}
												style={{
													padding: "4px 9px",
													borderRadius: "6px",
													border: "1px solid rgba(51, 156, 255, 0.35)",
													backgroundColor: "#242424",
													color: "#339cff",
													fontSize: "11px",
													fontWeight: 500,
													cursor: "pointer",
												}}
											>
												Load Option {optId} into editor
											</button>
										))}
										<button
											type="button"
											disabled={coordinatorActionPending}
											data-testid="coordinator-prepare-btn"
											onClick={() => void handleCoordinatorDecision(activeCoordinatorCard.itemId, "A")}
										>
											Prepare edited draft (not sent)
										</button>
										<button
											type="button"
											className="omp-studio-pill"
											data-testid="coordinator-stage-computer-use-btn"
											onClick={() =>
												void handleCoordinatorDecision(activeCoordinatorCard.itemId, "A", "computer-use")
											}
											style={{
												padding: "4px 9px",
												borderRadius: "6px",
												border: "1px solid rgba(255, 255, 255, 0.12)",
												backgroundColor: "#242424",
												color: "#f3f3f3",
												fontSize: "11px",
												fontWeight: 500,
												cursor: "pointer",
											}}
										>
											Prepare for Computer-Use (not typed)
										</button>
									</div>
								)}
								{(activeCoordinatorCard || coordinatorSnapshot.focus?.locked) && (
									<button
										type="button"
										disabled={coordinatorActionPending}
										data-testid="coordinator-park-btn"
										onClick={() => void handleSelectCoordinatorItem(null)}
									>
										Park{" "}
										{coordinatorSnapshot.focus?.locked
											? `locked item ${coordinatorSnapshot.focus.activeItemId}`
											: "current draft"}{" "}
										(not sent)
									</button>
								)}

								{/* 6-Gate Anti-Slop Verifier Studio */}
								<div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
									<div
										style={{
											display: "flex",
											alignItems: "center",
											justifyContent: "space-between",
											gap: "8px",
										}}
									>
										<select
											value={antiSlopRecipient}
											onChange={e => setAntiSlopRecipient(e.target.value)}
											style={{
												backgroundColor: "#242424",
												color: "#f3f3f3",
												border: "1px solid rgba(255, 255, 255, 0.1)",
												borderRadius: "6px",
												padding: "3px 8px",
												fontSize: "11px",
											}}
										>
											<option value="general">General</option>
											{(bootstrap.host?.coordinatorRecipients ?? DEFAULT_ANTI_SLOP_RECIPIENTS).map(r => (
												<option key={r.key} value={r.key}>
													{r.key} (&lt;={r.maxChars} chars)
												</option>
											))}
										</select>
										<button
											type="button"
											className="omp-studio-pill"
											data-testid="coordinator-verify-6gate-btn"
											onClick={() => void handleVerifyDraft6Gate()}
											style={{
												padding: "3px 10px",
												borderRadius: "6px",
												border: "1px solid rgba(51, 156, 255, 0.35)",
												backgroundColor: "#242424",
												color: "#339cff",
												fontSize: "11px",
												fontWeight: 500,
												cursor: "pointer",
											}}
										>
											Check style &amp; findings (text unchanged)
										</button>
									</div>
									<textarea
										data-testid="coordinator-antislop-textarea"
										value={antiSlopDraftText}
										onChange={e => setAntiSlopDraftText(e.target.value)}
										rows={2}
										style={{
											width: "100%",
											backgroundColor: "#141414",
											color: "#f3f3f3",
											border: "1px solid rgba(255, 255, 255, 0.1)",
											borderRadius: "8px",
											padding: "8px",
											fontSize: "11.5px",
											fontFamily: "var(--font-mono)",
										}}
									/>
									{antiSlopVerification && (
										<div
											style={{
												backgroundColor: "#242424",
												border: "1px solid rgba(255, 255, 255, 0.08)",
												borderRadius: "6px",
												padding: "4px 8px",
												color: antiSlopVerification.passed ? "#f3f3f3" : "#ef4444",
												fontSize: "11px",
											}}
										>
											{`Style ${antiSlopVerification.stylePassed ? "PASS" : "FAIL"} · semantic not_checked`}{" "}
											· {antiSlopVerification.charCount}/{antiSlopVerification.ceilingChars} chars ·
											requiresHumanApproval=true
										</div>
									)}
									{coordinatorStagedNotice && (
										<div style={{ color: "#339cff", fontSize: "11px" }}>{coordinatorStagedNotice}</div>
									)}
								</div>
							</div>
						)}
						{bootstrap.activeOverlays.includes("psi") && timeline.length === 0 && (
							<div
								style={{
									display: "flex",
									alignItems: "center",
									justifyContent: "space-between",
									padding: "8px 16px",
									borderBottom: "1px solid rgba(34, 211, 238, 0.25)",
									backgroundColor: "rgba(6, 182, 212, 0.08)",
									fontSize: "12px",
								}}
							>
								<span style={{ color: "#67e8f9", fontWeight: 600 }}>
									Ψ Psi Foresight Mode Active · Monte Carlo + Pearl do-calculus
								</span>
								<button
									type="button"
									data-testid="psi-simulate-scenario-btn"
									onClick={() => void handleSimulatePsiScenario()}
									style={{
										padding: "3px 10px",
										borderRadius: "9999px",
										border: "1px solid rgba(34, 211, 238, 0.45)",
										backgroundColor: "rgba(6, 182, 212, 0.2)",
										color: "#22d3ee",
										fontSize: "11.5px",
										fontWeight: 600,
										cursor: "pointer",
									}}
								>
									Ψ Simulate Scenario
								</button>
							</div>
						)}
						<ChatPaneHeader
							title="Chat"
							paneMode={bootstrap.paneMode}
							onChangePaneMode={(mode: PaneModeSwitch) => setBootstrap(prev => ({ ...prev, paneMode: mode }))}
							onToggleRightPane={handleCycleLayout}
						/>
						{psiError && (
							<div
								data-testid="psi-error-banner"
								role="alert"
								style={{
									padding: "8px 16px",
									borderBottom: "1px solid rgba(239, 68, 68, 0.35)",
									backgroundColor: "rgba(239, 68, 68, 0.12)",
									color: "#fca5a5",
									fontSize: "12px",
									display: "flex",
									alignItems: "center",
									justifyContent: "space-between",
									gap: "8px",
								}}
							>
								<span>{psiError}</span>
								<button
									type="button"
									onClick={() => setPsiError(null)}
									style={{
										background: "transparent",
										border: "none",
										color: "#fca5a5",
										cursor: "pointer",
										fontSize: "12px",
									}}
								>
									Dismiss
								</button>
							</div>
						)}
						{timeline.length > 0 && (
							<div
								style={{
									flex: 1,
									minHeight: 0,
									display: "flex",
									flexDirection: "column",
									overflow: "hidden",
								}}
							>
								<ThreadTimeline
									items={timeline}
									timeline={timeline}
									subagents={subagents}
									isStreaming={isRunning}
									activeCwd={bootstrap.activeCwd}
									sessionId={bootstrap.activeSessionId}
									activeOverlays={bootstrap.activeOverlays}
									onToggleOverlay={handleToggleOverlay}
									onSimulatePsiScenario={q => void handleSimulatePsiScenario(q)}
									onUpdatePsiScenario={(scenId, upd) => void handleUpdatePsiScenario(scenId, upd)}
									onCommitPsiScenario={scenId => void handleCommitPsiScenario(scenId)}
									onRespondPermission={(requestId, optionId) =>
										void window.ompDesktop?.respondPermission?.({
											requestId,
											optionId,
										})
									}
									onRespondElicitation={async (requestId, action, content) => {
										if (!window.ompDesktop) throw new Error("Desktop transport is unavailable.");
										requireAccepted(
											await window.ompDesktop.respondElicitation({ requestId, action, content }),
										);
									}}
									onSendPrompt={(text, mode) => handleSendPrompt(text, [], mode || "send")}
									onStartMultitasking={async text => {
										if (!window.ompDesktop) throw new Error("Desktop transport is unavailable.");
										requireAccepted(
											await window.ompDesktop.sendPrompt({
												sessionId: bootstrap.activeSessionId,
												text,
												queuedText: text,
												mode: "background",
											}),
										);
										void refreshAuxData(bootstrap.activeCwd, bootstrap.activeSessionId);
									}}
									onForkFromItem={() =>
										void window.ompDesktop?.forkSession?.(bootstrap.activeSessionId, bootstrap.activeCwd)
									}
									onEditAndResend={(_itemId, newText) => void handleSendPrompt(newText, [], "send")}
									onOpenChangesTab={filePath => {
										if (filePath) setSelectedDiffFile(filePath);
										handleOpenOrFocusTab("changes", "omp://changes", "Changes");
									}}
									onOpenInPage={(title, content) => handleOpenNewPage(undefined, title, content)}
									onInspectSubagent={() =>
										handleOpenOrFocusTab("subagents", "omp://subagents", "Subagents & Jobs")
									}
									onOpenSession={childSessionId =>
										void handleSelectSession(childSessionId, bootstrap.activeCwd)
									}
								/>
							</div>
						)}
						<Composer
							sessionId={bootstrap.activeSessionId}
							activeCwd={bootstrap.activeCwd}
							connected={bootstrap.connected}
							acpPid={bootstrap.acpPid}
							isRunning={isRunning}
							paneMode={bootstrap.paneMode}
							onChangePaneMode={(mode: PaneModeSwitch) => setBootstrap(prev => ({ ...prev, paneMode: mode }))}
							onToggleRightPane={handleCycleLayout}
							showHeader={false}
							headerTitle="Chat"
							isEmptyTimeline={timeline.length === 0}
							currentModeId={
								bootstrap.extendedMode !== "default" ? bootstrap.extendedMode : bootstrap.currentModeId
							}
							activeOverlays={bootstrap.activeOverlays}
							onToggleOverlay={handleToggleOverlay}
							currentModelId={bootstrap.currentModelId}
							currentThinkingId={bootstrap.currentThinkingId}
							approvalMode={bootstrap.approvalMode}
							serviceTier={bootstrap.serviceTier}
							models={bootstrap.models}
							thinkingOptions={bootstrap.thinkingOptions}
							availableCommands={bootstrap.availableCommands}
							skills={skills}
							pages={bootstrap.pages}
							tabs={tabs}
							gitStatus={gitStatus}
							subagents={subagents}
							pendingApprovalsCount={pendingApprovalsCount}
							usage={usage}
							advisorCards={advisorCards}
							onSendPrompt={handleSendPrompt}
							onCancelTurn={() => void handleCancelTurn()}
							onSelectModel={m => void handleSelectModel(m)}
							onSelectThinking={t => void handleSelectThinking(t)}
							onSelectApprovalMode={a => void handleSelectApprovalMode(a)}
							onSelectServiceTier={s => void handleSelectServiceTier(s)}
							onSelectSessionMode={m => void handleSelectSessionMode(m)}
							onChangeCwd={cwd => {
								setBootstrap(prev => ({ ...prev, activeCwd: cwd }));
								void refreshAuxData(cwd, bootstrap.activeSessionId);
							}}
							onOpenPage={pageId => handleOpenNewPage(pageId)}
							externalInsertText={externalInsertText}
							onConsumedExternalInsert={() => setExternalInsertText(null)}
							externalAttachments={externalAttachments}
							onConsumedExternalAttachments={() => setExternalAttachments([])}
							activeQuestionText={activeQuestionText}
							activeDecisionTitle={activeCoordinatorCard?.title}
							sessionPriorityTier={sessionPriorityTier}
							onToggleRealtimePriority={handleToggleRealtimePriority}
							enterWhileBusy={bootstrap.multitaskEnterWhileBusy}
							backgroundAvailable={bootstrap.capabilities?.independentFork !== false}
						/>
					</div>
				)}
			</div>

			{/* 3. Global Modals */}
			<SkillsMarketplaceModal
				isOpen={skillsModalOpen}
				activeCwd={bootstrap.activeCwd}
				initialSkills={skills}
				onClose={() => setSkillsModalOpen(false)}
				onInsertSkill={skillToken => setExternalInsertText(skillToken)}
			/>

			<AutomationsModal
				isOpen={automationsModalOpen}
				activeCwd={bootstrap.activeCwd}
				models={bootstrap.models}
				currentModelId={bootstrap.currentModelId}
				onClose={() => setAutomationsModalOpen(false)}
				onRunAutomationNow={(auto: OmpAutomationInfo) => {
					void handleSendPrompt(auto.prompt, [], "send");
				}}
			/>

			<SettingsModal
				isOpen={settingsModalOpen}
				initialTab={settingsInitialTab}
				bootstrap={bootstrap}
				onClose={() => setSettingsModalOpen(false)}
				onToggleTheme={thm => {
					setBootstrap(prev => ({ ...prev, theme: thm }));
					void window.ompDesktop?.setTheme?.(thm);
				}}
				onSelectModel={m => void handleSelectModel(m)}
				onSelectThinking={t => void handleSelectThinking(t)}
				onSelectApprovalMode={a => void handleSelectApprovalMode(a)}
				onSelectServiceTier={s => void handleSelectServiceTier(s)}
				onSelectEnterWhileBusy={value => {
					setBootstrap(prev => ({ ...prev, multitaskEnterWhileBusy: value }));
					void window.ompDesktop?.saveUiState?.({ multitaskEnterWhileBusy: value });
				}}
				onWakeRelay={handleWakeRelay}
			/>

			{pendingParentDeletion && (
				<div
					role="dialog"
					aria-modal="true"
					aria-label="Delete session with running background requests"
					data-testid="delete-parent-confirmation"
					style={{
						position: "fixed",
						inset: 0,
						zIndex: 1000,
						display: "flex",
						alignItems: "center",
						justifyContent: "center",
						backgroundColor: "rgba(0,0,0,0.55)",
					}}
				>
					<div
						style={{
							width: 460,
							maxWidth: "90vw",
							padding: 20,
							borderRadius: 12,
							backgroundColor: "#1c1c1c",
							border: "1px solid rgba(255,255,255,0.1)",
							color: "#ededed",
							fontSize: 13,
						}}
					>
						<div style={{ fontSize: 14, fontWeight: 600 }}>
							This session has {pendingParentDeletion.running.length} running background request
							{pendingParentDeletion.running.length === 1 ? "" : "s"}
						</div>
						<ul style={{ margin: "10px 0", paddingLeft: 18, color: "#b4b4b4" }}>
							{pendingParentDeletion.running.map(request => (
								<li key={request.sessionId}>{request.title}</li>
							))}
						</ul>
						<div style={{ color: "#a8a8a8" }}>
							Cancel them, or keep them running as sessions of their own. Nothing is deleted until you choose.
						</div>
						<div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 16, flexWrap: "wrap" }}>
							<button type="button" className="codex-tray-btn" onClick={() => setPendingParentDeletion(null)}>
								Don't delete
							</button>
							<button
								type="button"
								className="codex-tray-btn"
								onClick={() => void handleDeleteSession(pendingParentDeletion.sessionId, "keep")}
							>
								Keep them running and delete
							</button>
							<button
								type="button"
								className="codex-tray-btn"
								onClick={() => void handleDeleteSession(pendingParentDeletion.sessionId, "cancel")}
							>
								Cancel them and delete
							</button>
						</div>
					</div>
				</div>
			)}

			<SpotlightPaletteModal
				isOpen={spotlightOpen}
				sessions={bootstrap.recentSessions}
				commands={spotlightCommands}
				onClose={() => setSpotlightOpen(false)}
				onSelectSession={(sessionId, cwd) => void handleSelectSession(sessionId, cwd)}
			/>
		</div>
	);
};

export default App;
