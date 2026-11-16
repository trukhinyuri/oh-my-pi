import React, { useEffect, useMemo, useRef, useState } from "react";
import { promptRequestForKey } from "../../electron/prompt-routing.mjs";
import {
	dispatchAccepted,
	type EnterWhileBusy,
	resolvePromptDispatch,
	runningTurnHint,
} from "../multitask-interaction";
import {
	createFileAutocompleteController,
	FILE_AUTOCOMPLETE_DEBOUNCE_MS,
	type FileAutocompleteController,
} from "../lib/app-composer-state";
import { type ComposerDraftStore, defaultComposerDraftStore } from "../lib/composer-draft-store";
import type {
	OmpAdvisorCard,
	OmpApprovalMode,
	OmpAvailableCommand,
	OmpBrowserTab,
	OmpDocumentPage,
	OmpGitStatus,
	OmpModelOption,
	OmpServiceTier,
	OmpBaseMode,
	OmpOverlayMode,
	OmpSkillInfo,
	OmpSubagentInfo,
	OmpThinkingLevel,
	OmpThinkingOption,
	OmpUsageSummary,
	PaneModeSwitch,
	UserAttachment,
} from "../types";
import {
	AtSign,
	Check,
	ChevronDown,
	CloseX,
	Cloud,
	FilePageFold,
	Folder,
	GitBranch,
	HandIcon,
	ImageIcon,
	Mic,
	PanelRightIcon,
	Plus,
	ShieldCode,
	ShieldLock,
	ShieldWarning,
	Sparkles,
	SquareStop,
	WaveformCircle,
} from "./Icons";

export interface ChatPaneHeaderProps {
	title?: string;
	paneMode: PaneModeSwitch;
	onChangePaneMode: (mode: PaneModeSwitch) => void;
	onToggleRightPane?: () => void;
}

export const ChatPaneHeader: React.FC<ChatPaneHeaderProps> = ({
	title = "Chat",
	paneMode,
	onChangePaneMode,
	onToggleRightPane,
}) => (
	<>
		<div className="codex-chat-header">
			<span className="codex-chat-header-title">{title}</span>
			{onToggleRightPane && (
				<button
					type="button"
					className="codex-titlebar-icon-btn"
					onClick={onToggleRightPane}
					title="Toggle Chat Pane Width / Collapse"
					aria-label="Toggle right pane"
				>
					<PanelRightIcon size={16} />
				</button>
			)}
		</div>
		<div className="codex-mode-switch-row">
			<div className="codex-segmented-control" role="tablist" aria-label="Chat or Work mode">
				<button
					type="button"
					role="tab"
					aria-selected={paneMode === "chat"}
					className={`codex-segmented-option ${paneMode === "chat" ? "is-active" : ""}`}
					onClick={() => onChangePaneMode("chat")}
				>
					Chat
				</button>
				<button
					type="button"
					role="tab"
					aria-selected={paneMode === "work"}
					className={`codex-segmented-option ${paneMode === "work" ? "is-active" : ""}`}
					onClick={() => onChangePaneMode("work")}
				>
					Work
				</button>
			</div>
		</div>
	</>
);

export interface ComposerProps {
	sessionId: string;
	activeCwd: string;
	connected: boolean;
	acpPid?: number;
	isRunning: boolean;
	paneMode: PaneModeSwitch;
	onChangePaneMode: (mode: PaneModeSwitch) => void;
	onToggleRightPane?: () => void;
	showHeader?: boolean;
	headerTitle?: string;
	isEmptyTimeline?: boolean;
	currentModeId: OmpBaseMode;
	activeOverlays: OmpOverlayMode[];
	onToggleOverlay: (overlay: OmpOverlayMode, enabled: boolean) => Promise<void>;
	currentModelId: string;
	currentThinkingId: OmpThinkingLevel;
	approvalMode: OmpApprovalMode;
	serviceTier: OmpServiceTier;
	models: OmpModelOption[];
	thinkingOptions: OmpThinkingOption[];
	availableCommands: OmpAvailableCommand[];
	skills?: OmpSkillInfo[];
	pages?: OmpDocumentPage[];
	tabs?: OmpBrowserTab[];
	gitStatus?: OmpGitStatus | null;
	subagents?: OmpSubagentInfo[];
	pendingApprovalsCount?: number;
	usage?: OmpUsageSummary;
	advisorCards?: OmpAdvisorCard[];
	onSendPrompt: (
		text: string,
		attachments: UserAttachment[],
		mode: "send" | "steer" | "queue" | "background",
	) => Promise<void>;
	onCancelTurn: () => void;
	onSelectModel: (modelId: string) => void;
	onSelectThinking: (thinkingId: OmpThinkingLevel) => void;
	onSelectApprovalMode: (mode: OmpApprovalMode) => void;
	onSelectServiceTier: (tier: OmpServiceTier) => void;
	onSelectSessionMode: (mode: OmpBaseMode) => void;
	onChangeCwd?: (cwd: string) => void;
	onOpenPage?: (pageId?: string) => void;
	externalInsertText?: string | null;
	onConsumedExternalInsert?: () => void;
	externalAttachments?: UserAttachment[];
	onConsumedExternalAttachments?: () => void;
	activeQuestionText?: string;
	activeDecisionTitle?: string;
	sessionPriorityTier?: "realtime" | "high" | "normal" | "low" | "background";
	onToggleRealtimePriority?: () => void;
	draftStore?: ComposerDraftStore;
	/** Desktop preference for plain Enter while a turn runs with Multitask on (default: same session). */
	enterWhileBusy?: EnterWhileBusy;
	/** False when the connected agent did not negotiate independent forks; the hint then omits the chord. */
	backgroundAvailable?: boolean;
}

export interface AutocompleteCandidate {
	id: string;
	trigger: "@" | "/" | "$";
	label: string;
	description: string;
	insertText: string;
	badge?: string;
	kind?: "feature" | "skill" | "capability" | "tab" | "page" | "file";
}

const DEFAULT_EFFORT_OPTIONS: Array<{ value: OmpThinkingLevel; label: string }> = [
	{ value: "off", label: "Off" },
	{ value: "auto", label: "Auto" },
	{ value: "minimal", label: "Light" },
	{ value: "low", label: "Low" },
	{ value: "medium", label: "Medium" },
	{ value: "high", label: "High" },
	{ value: "xhigh", label: "XHigh" },
];

export const BUILTIN_COMMANDS: OmpAvailableCommand[] = [
	{
		name: "coordinator",
		description: "Proactive Coordinator HUD — SLA Radar, Two-Stage Fast-Ack & 6-Gate Anti-Slop",
	},
	{ name: "coord", description: "Alias for /coordinator — Proactive Coordinator HUD & SLA Radar" },
	{
		name: "translate",
		description:
			"🌐 Universal Translator — Sticky RU ↔ EN auto-detect or target language (nl, de, es, fr, en, ru, off)",
	},
	{
		name: "tr",
		description: "🌐 Alias for /translate — Universal RU ↔ EN & multi-language translator",
	},
	{
		name: "translate auto",
		description: "🌐 Auto RU ↔ EN (Russian → English, English → Russian)",
	},
	{
		name: "translate en",
		description: "🇬🇧 Translate to English (на английский)",
	},
	{
		name: "translate ru",
		description: "🇷🇺 Translate to Russian (на русский)",
	},
	{
		name: "translate nl",
		description: "🇳🇱 Translate to Dutch (Nederlands / на нидерландский)",
	},
	{
		name: "translate de",
		description: "🇩🇪 Translate to German (Deutsch / на немецкий)",
	},
	{
		name: "translate es",
		description: "🇪🇸 Translate to Spanish (Español / на испанский)",
	},
	{
		name: "translate fr",
		description: "🇫🇷 Translate to French (Français / на французский)",
	},
	{
		name: "translate off",
		description: "⏹ Disable sticky /translate mode (выкл)",
	},
	{
		name: "coord translate",
		description: "🌐 Coordinator Translator — Translate text or toggle sticky mode (sendAuthorized=false)",
	},
	{
		name: "concern",
		description:
			"🤔 5D Critical Concern Evaluator — Stakeholder Psychology, f=0 Facts, Goals W1/W2/P5, 2nd-Order Risks & Voice",
	},
	{
		name: "consern",
		description: "🤔 Alias for /concern — 5D Critical Concern Evaluator & upgraded draft suggestion",
	},
	{
		name: "forecast",
		description:
			"🎲 Monte-Carlo Reply Variant Outcome Simulator — compare P(Accept), P(Followup), P(Pushback), P(Ignore) & EV",
	},
	{
		name: "simulate",
		description: "🎲 Alias for /forecast — Monte-Carlo Reply Variant Outcome Simulator",
	},
	{
		name: "priority",
		description: "Set realtime session priority (/priority realtime)",
	},
	{
		name: "prio",
		description: "Alias for /priority — realtime session scheduler",
	},
	{ name: "multitask", description: "Run independent requests in parallel" },
	{
		name: "psi",
		description:
			"Probabilistic Scenario & Causal Foresight (Ψ) mode — simulate actions, do-calculus & critical paths",
	},
	{ name: "plan", description: "Switch to structured Plan Mode" },
	{ name: "computer", description: "Native Wayland / SSH remote desktop automation (@computer)" },
	{ name: "browser", description: "Chrome Relay (ports 10000..20002) & headless browser automation" },
	{ name: "security", description: "Plan, run, and inspect OMP-native security scans" },
	{ name: "fast", description: "Cycle service speed tier (Standard / Fast / Ultrafast)" },
	{ name: "slow", description: "Toggle flex / low-priority service tier" },
	{ name: "vibe", description: "Switch to autonomous Vibe Mode" },
	{ name: "goal", description: "Switch to Goal-driven Mode" },
	{ name: "jobs", description: "Inspect background jobs (proc://)" },
	{ name: "worktree", description: "Create or switch isolated Git worktree" },
	{ name: "mentor", description: "Goal progress & decision premortem" },
	{ name: "morning", description: "Executive morning brief" },
	{ name: "learn", description: "Record durable lesson into memory" },
	{ name: "clear", description: "Clear composer input buffer" },
];

export const BUILTIN_AT_CAPABILITIES: Array<{ name: string; description: string }> = [
	{ name: "computer", description: "Native Wayland / SSH remote desktop automation (@computer)" },
	{ name: "browser", description: "Chrome Relay (ports 10000..20002) & headless browser automation" },
	{ name: "multitask", description: "Run independent requests in parallel" },
	{ name: "psi", description: "Probabilistic Scenario & Causal Foresight (Ψ) simulation" },
	{ name: "coordinator", description: "Proactive Coordinator HUD — SLA Radar, Fast-Ack & 6-Gate Anti-Slop" },
	{ name: "priority", description: "Realtime session priority boost (@priority)" },
	{ name: "memory", description: "Mnemopi & Knowledge Base long-term memory recall/retain" },
	{ name: "security", description: "OMP-native security scan & vulnerability verification" },
	{ name: "workpool", description: "Concurrent subagent workpool execution" },
	{ name: "agent", description: "Spawn or message specialist subagent (agent://)" },
	{ name: "smol", description: "Fast, low-latency model role selector (@smol)" },
	{ name: "slow", description: "Deep reasoning / high-effort model role selector (@slow)" },
	{ name: "plan", description: "Structured architectural planning capability (@plan)" },
];

const BUILTIN_COMMAND_ALIASES: Record<string, string[]> = {
	coordinator: ["coord"],
	coord: ["coordinator"],
	translate: ["tr", "перевод"],
	tr: ["translate", "перевод"],
	"translate auto": ["tr auto", "translate on", "авто"],
	"translate en": ["tr en", "translate english", "на английский"],
	"translate ru": ["tr ru", "translate russian", "на русский"],
	"translate nl": ["tr nl", "translate dutch", "translate nederlands", "на нидерландский", "на голландский"],
	"translate de": ["tr de", "translate german", "translate deutsch", "на немецкий"],
	"translate es": ["tr es", "translate spanish", "на испанский"],
	"translate fr": ["tr fr", "translate french", "на французский"],
	"translate off": ["tr off", "translate выкл", "выкл"],
	concern: ["consern", "сомнение", "critique"],
	consern: ["concern", "сомнение", "critique"],
	forecast: ["simulate", "прогноз", "исходы"],
	simulate: ["forecast", "прогноз", "исходы"],
};

function computeAutocompleteMatchRank(
	query: string,
	name: string,
	description: string,
	aliases: string[] = [],
): number | null {
	if (!query) return 0;
	const names = [name.toLowerCase(), ...aliases.map(a => a.toLowerCase())];
	const desc = (description || "").toLowerCase();
	if (names.some(n => n === query)) return 0;
	if (names.some(n => n.startsWith(query))) return 1;
	if (names.some(n => n.includes(query))) return 2;
	if (desc.includes(query)) return 3;
	return null;
}

export function buildComposerAutocompleteCandidates(params: {
	trigger: "@" | "/" | "$";
	query: string;
	availableCommands?: OmpAvailableCommand[];
	skills?: OmpSkillInfo[];
	tabs?: OmpBrowserTab[];
	pages?: OmpDocumentPage[];
	workspaceFiles?: string[];
	activeCwd?: string;
}): AutocompleteCandidate[] {
	const {
		trigger,
		query,
		availableCommands = [],
		skills = [],
		tabs = [],
		pages = [],
		workspaceFiles = [],
		activeCwd = "",
	} = params;
	const q = query
		.trim()
		.replace(/^[@/$]+/, "")
		.toLowerCase();

	if (trigger === "@") {
		const capMatches: Array<{ rank: number; order: number; candidate: AutocompleteCandidate }> = [];
		BUILTIN_AT_CAPABILITIES.forEach((cap, idx) => {
			const rank = computeAutocompleteMatchRank(q, cap.name, cap.description);
			if (rank !== null) {
				capMatches.push({
					rank,
					order: idx,
					candidate: {
						id: `cap-${cap.name}`,
						kind: "capability",
						trigger: "@",
						label: `@${cap.name}`,
						description: cap.description,
						insertText: `@${cap.name} `,
						badge: "Capability",
					},
				});
			}
		});
		capMatches.sort((a, b) => a.rank - b.rank || a.order - b.order);

		const items: AutocompleteCandidate[] = capMatches.map(entry => entry.candidate);
		for (const tab of tabs) {
			if (!q || tab.title.toLowerCase().includes(q) || tab.url.toLowerCase().includes(q)) {
				items.push({
					id: `tab-${tab.id}`,
					kind: "tab",
					trigger: "@",
					label: tab.title || tab.url,
					description: `Browser Tab · ${tab.url}`,
					insertText: `@tab:${tab.title} `,
					badge: "Tab",
				});
			}
		}
		for (const page of pages) {
			if (!q || page.title.toLowerCase().includes(q)) {
				items.push({
					id: `page-${page.id}`,
					kind: "page",
					trigger: "@",
					label: page.title,
					description: "Canvas Document Page",
					insertText: `@page:${page.title} `,
					badge: "Page",
				});
			}
		}
		for (const file of workspaceFiles) {
			if (!q || file.toLowerCase().includes(q)) {
				items.push({
					id: `file-${file}`,
					kind: "file",
					trigger: "@",
					label: file,
					description: activeCwd,
					insertText: `@${file} `,
					badge: "File",
				});
			}
			if (items.length >= 40) break;
		}
		return items;
	}

	if (trigger === "/") {
		const mergedCommands: OmpAvailableCommand[] = [...BUILTIN_COMMANDS];
		const extraSkillsFromCommands: OmpSkillInfo[] = [];
		for (const cmd of availableCommands) {
			if (cmd.name.startsWith("skill:")) {
				const skillName = cmd.name.slice("skill:".length).trim();
				if (skillName) {
					extraSkillsFromCommands.push({
						name: skillName,
						description: cmd.description || `Run ${skillName} skill`,
						filePath: "",
						source: "skill",
						enabled: true,
					});
				}
				continue;
			}
			if (!mergedCommands.some(existing => existing.name === cmd.name)) {
				mergedCommands.push(cmd);
			}
		}

		const mergedSkills: OmpSkillInfo[] = [...skills];
		for (const sk of extraSkillsFromCommands) {
			if (!mergedSkills.some(existing => existing.name === sk.name)) {
				mergedSkills.push(sk);
			}
		}

		const ranked: Array<{
			kindRank: 0 | 1;
			matchRank: number;
			order: number;
			candidate: AutocompleteCandidate;
		}> = [];

		mergedCommands.forEach((cmd, idx) => {
			const aliases = BUILTIN_COMMAND_ALIASES[cmd.name] ?? [];
			const matchRank = computeAutocompleteMatchRank(q, cmd.name, cmd.description, aliases);
			if (matchRank !== null) {
				ranked.push({
					kindRank: 0,
					matchRank,
					order: idx,
					candidate: {
						id: `feature-${cmd.name}`,
						kind: "feature",
						trigger: "/",
						label: `/${cmd.name}`,
						description: cmd.description,
						insertText: `/${cmd.name} `,
						badge: "Built-in Feature",
					},
				});
			}
		});

		mergedSkills.forEach((sk, idx) => {
			const matchRank = computeAutocompleteMatchRank(q, sk.name, sk.description, [`skill:${sk.name}`]);
			if (matchRank !== null) {
				ranked.push({
					kindRank: 1,
					matchRank,
					order: idx,
					candidate: {
						id: `skill-slash-${sk.name}`,
						kind: "skill",
						trigger: "/",
						label: `/skill:${sk.name}`,
						description: sk.description,
						insertText: `/skill:${sk.name} `,
						badge: "Skill",
					},
				});
			}
		});

		ranked.sort((a, b) => a.kindRank - b.kindRank || a.matchRank - b.matchRank || a.order - b.order);
		return ranked.slice(0, 50).map(entry => entry.candidate);
	}

	if (trigger === "$") {
		const ranked: Array<{ matchRank: number; order: number; candidate: AutocompleteCandidate }> = [];
		skills.forEach((sk, idx) => {
			const matchRank = computeAutocompleteMatchRank(q, sk.name, sk.description);
			if (matchRank !== null) {
				ranked.push({
					matchRank,
					order: idx,
					candidate: {
						id: `skill-${sk.name}`,
						kind: "skill",
						trigger: "$",
						label: `$${sk.name}`,
						description: sk.description,
						insertText: `$${sk.name} `,
						badge: sk.source || "Skill",
					},
				});
			}
		});
		ranked.sort((a, b) => a.matchRank - b.matchRank || a.order - b.order);
		return ranked.slice(0, 30).map(entry => entry.candidate);
	}

	return [];
}

function formatEffortDisplay(effort: OmpThinkingLevel): string {
	switch (effort) {
		case "off":
			return "Off";
		case "auto":
			return "Auto";
		case "minimal":
			return "Light";
		case "low":
			return "Low";
		case "medium":
			return "Medium";
		case "high":
			return "High";
		case "xhigh":
			return "XHigh";
		default:
			return "Light";
	}
}

function formatModelDisplayName(modelId: string, models: OmpModelOption[]): string {
	const match = models.find(m => m.value === modelId);
	const raw = match?.name && !match.name.includes("/") ? match.name : modelId;
	if (!raw) {
		return "Gemini 4 Argon";
	}
	const withoutEffort = raw.split(":")[0] || raw;
	const short = withoutEffort.includes("/") ? withoutEffort.split("/").pop() || withoutEffort : withoutEffort;
	if (short.toLowerCase().startsWith("gpt-")) {
		return short
			.replace(/^gpt-/i, "GPT-")
			.replace(/-/g, " ")
			.replace(/\b([a-z])/g, ch => ch.toUpperCase());
	}
	return short.replace(/-/g, " ").replace(/\b\w/g, ch => ch.toUpperCase());
}

export const Composer: React.FC<ComposerProps> = ({
	sessionId,
	activeCwd,
	connected,
	acpPid,
	isRunning,
	paneMode,
	onChangePaneMode,
	onToggleRightPane,
	showHeader = false,
	headerTitle = "Chat",
	isEmptyTimeline = false,
	currentModeId,
	activeOverlays,
	onToggleOverlay,
	currentModelId,
	currentThinkingId,
	approvalMode,
	serviceTier,
	models,
	availableCommands,
	skills = [],
	pages = [],
	tabs = [],
	gitStatus,
	subagents = [],
	pendingApprovalsCount = 0,
	usage,
	onSendPrompt,
	onCancelTurn,
	onSelectModel,
	onSelectThinking,
	onSelectApprovalMode,
	onSelectServiceTier,
	onSelectSessionMode,
	onChangeCwd,
	onOpenPage,
	externalInsertText,
	onConsumedExternalInsert,
	externalAttachments,
	onConsumedExternalAttachments,
	activeQuestionText,
	activeDecisionTitle,
	sessionPriorityTier = "realtime",
	onToggleRealtimePriority,
	draftStore = defaultComposerDraftStore,
	enterWhileBusy,
	backgroundAvailable = true,
}) => {
	const activeSessionIdRef = useRef(sessionId);
	const [text, setTextState] = useState(() => draftStore.getDraft(sessionId));
	const [attachments, setAttachmentsState] = useState<UserAttachment[]>(() => draftStore.getAttachments(sessionId));
	const [dispatchError, setDispatchError] = useState("");
	const dispatchingRef = useRef(false);
	const [openMenu, setOpenMenu] = useState<"attach" | "shield" | "model" | "folder" | "page" | "cloud" | null>(null);

	const setText = (updater: string | ((prev: string) => string)) => {
		setTextState(prev => {
			const next = typeof updater === "function" ? updater(prev) : updater;
			draftStore.setDraft(activeSessionIdRef.current, next);
			return next;
		});
	};

	const setAttachments = (updater: UserAttachment[] | ((prev: UserAttachment[]) => UserAttachment[])) => {
		setAttachmentsState(prev => {
			const next = typeof updater === "function" ? updater(prev) : updater;
			draftStore.setAttachments(activeSessionIdRef.current, next);
			return next;
		});
	};

	useEffect(() => {
		if (activeSessionIdRef.current === sessionId) return;
		activeSessionIdRef.current = sessionId;
		const entry = draftStore.getDraftEntry(sessionId);
		setTextState(entry.text);
		setAttachmentsState(entry.attachments);
		setAutocompleteTrigger(null);
		setAutocompleteQuery("");
	}, [sessionId, draftStore]);

	useEffect(() => {
		const detach = draftStore.attachBeforeUnload();
		return () => {
			detach();
			draftStore.flush();
		};
	}, [draftStore]);
	const [showFullAccessModal, setShowFullAccessModal] = useState(false);
	const [promptHistory, setPromptHistory] = useState<string[]>([]);
	const [historyIndex, setHistoryIndex] = useState<number>(-1);
	const savedDraftRef = useRef<string>("");
	// Autocomplete (@, /, $)
	const [autocompleteTrigger, setAutocompleteTrigger] = useState<"@" | "/" | "$" | null>(null);
	const [autocompleteQuery, setAutocompleteQuery] = useState("");
	const [autocompleteIndex, setAutocompleteIndex] = useState(0);
	const [workspaceFiles, setWorkspaceFiles] = useState<string[]>([]);
	const [loadedSkills, setLoadedSkills] = useState<OmpSkillInfo[]>(skills);
	const [localPriorityTier, setLocalPriorityTier] = useState<"realtime" | "high" | "normal" | "low" | "background">(
		sessionPriorityTier,
	);
	useEffect(() => {
		setLocalPriorityTier(sessionPriorityTier);
	}, [sessionPriorityTier]);
	const effectivePriorityTier = onToggleRealtimePriority ? sessionPriorityTier : localPriorityTier;
	const handleToggleRt = () => {
		if (onToggleRealtimePriority) {
			onToggleRealtimePriority();
			return;
		}
		const nextTier = effectivePriorityTier === "realtime" ? "normal" : "realtime";
		setLocalPriorityTier(nextTier);
		const desktop: unknown = window.ompDesktop;
		if (
			desktop &&
			typeof desktop === "object" &&
			"invokeGuiExt" in desktop &&
			typeof desktop.invokeGuiExt === "function"
		) {
			void desktop.invokeGuiExt("_omp/scheduler/set-priority", { tier: nextTier });
		}
	};

	const liveOutcomeSummary = {
		pillLabel: "Outcome probabilities: unknown (no observed outcomes)",
		ghostLabel: "No source-backed rewrite available; your text is unchanged.",
	};
	// Git branches & worktrees for Folder picker
	const [branches, setBranches] = useState<string[]>([]);
	const [currentBranch, setCurrentBranch] = useState<string>(gitStatus?.branch || "main");
	const [worktrees, setWorktrees] = useState<Array<{ path: string; branch: string; head: string }>>([]);
	const [newBranchName, setNewBranchName] = useState("");

	// Voice Dictation state
	const [isRecording, setIsRecording] = useState(false);
	const [audioBars, setAudioBars] = useState<number[]>([0.25, 0.5, 0.35, 0.7, 0.4, 0.6, 0.3, 0.45]);

	const textareaRef = useRef<HTMLTextAreaElement | null>(null);
	const fileInputRef = useRef<HTMLInputElement | null>(null);
	const composerStackRef = useRef<HTMLDivElement | null>(null);
	const mediaStreamRef = useRef<MediaStream | null>(null);
	const audioTimerRef = useRef<number | null>(null);

	// Sync external text insert
	useEffect(() => {
		if (externalInsertText) {
			setText(prev => (prev ? `${prev}\n${externalInsertText}` : externalInsertText));
			onConsumedExternalInsert?.();
			textareaRef.current?.focus();
		}
	}, [externalInsertText, onConsumedExternalInsert]);

	// Sync external attachments
	useEffect(() => {
		if (externalAttachments && externalAttachments.length > 0) {
			setAttachments(prev => [...prev, ...externalAttachments]);
			onConsumedExternalAttachments?.();
		}
	}, [externalAttachments, onConsumedExternalAttachments]);

	// Auto-resize textarea
	useEffect(() => {
		const el = textareaRef.current;
		if (!el) return;
		el.style.height = "auto";
		el.style.height = `${Math.max(96, Math.min(240, el.scrollHeight))}px`;
	}, [text]);

	// Close popovers on outside click
	useEffect(() => {
		if (!openMenu && !autocompleteTrigger) return;
		const onMouseDown = (event: MouseEvent) => {
			if (composerStackRef.current && !composerStackRef.current.contains(event.target as Node)) {
				setOpenMenu(null);
				setAutocompleteTrigger(null);
			}
		};
		window.addEventListener("mousedown", onMouseDown);
		return () => window.removeEventListener("mousedown", onMouseDown);
	}, [openMenu, autocompleteTrigger]);

	// Load workspace files when @ autocomplete opens (debounced 150 ms, stale results dropped)
	const fileAutocompleteRef = useRef<FileAutocompleteController | null>(null);
	if (!fileAutocompleteRef.current) {
		fileAutocompleteRef.current = createFileAutocompleteController({
			debounceMs: FILE_AUTOCOMPLETE_DEBOUNCE_MS,
			fetchFiles: ({ cwd, query }) =>
				window.ompDesktop
					? window.ompDesktop.acpExt("_omp/files/list", { cwd, query })
					: Promise.resolve({ files: [] }),
			onResults: files => {
				setWorkspaceFiles(files);
			},
		});
	}

	useEffect(() => {
		const ctrl = fileAutocompleteRef.current;
		if (!ctrl) return;
		ctrl.schedule({
			trigger: autocompleteTrigger,
			cwd: activeCwd,
			query: autocompleteQuery,
		});
		return () => {
			ctrl.cancel();
		};
	}, [autocompleteTrigger, autocompleteQuery, activeCwd]);

	// Load skills on mount or when / or $ autocomplete opens
	useEffect(() => {
		if (skills.length > 0) {
			setLoadedSkills(skills);
			return;
		}
		if (autocompleteTrigger !== null && autocompleteTrigger !== "/" && autocompleteTrigger !== "$") return;
		let cancelled = false;
		void (async () => {
			try {
				const res = await window.ompDesktop?.acpExt<{ skills?: OmpSkillInfo[] }>("_omp/skills/list", {
					cwd: activeCwd,
				});
				if (!cancelled && res?.skills) {
					setLoadedSkills(res.skills);
				}
			} catch {
				// Ignore
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [autocompleteTrigger, skills, activeCwd]);

	// Load Git branches and worktrees when folder menu opens
	useEffect(() => {
		if (openMenu !== "folder") return;
		let cancelled = false;
		void (async () => {
			try {
				const [branchRes, wtRes] = await Promise.all([
					window.ompDesktop?.gitBranches({ cwd: activeCwd, action: "list" }),
					window.ompDesktop?.gitWorktrees({ cwd: activeCwd, action: "list" }),
				]);
				if (!cancelled) {
					if (branchRes) {
						setCurrentBranch(branchRes.current || gitStatus?.branch || "main");
						setBranches(branchRes.branches || []);
					}
					if (wtRes?.worktrees) {
						setWorktrees(wtRes.worktrees);
					}
				}
			} catch {
				// Ignore
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [openMenu, activeCwd, gitStatus?.branch]);

	// Cleanup voice recording on unmount
	useEffect(() => {
		return () => {
			if (audioTimerRef.current !== null) {
				window.clearInterval(audioTimerRef.current);
			}
			mediaStreamRef.current?.getTracks().forEach(t => t.stop());
		};
	}, []);

	const effectiveSkills = loadedSkills.length > 0 ? loadedSkills : skills;

	const autocompleteCandidates = useMemo<AutocompleteCandidate[]>(() => {
		if (!autocompleteTrigger) return [];
		return buildComposerAutocompleteCandidates({
			trigger: autocompleteTrigger,
			query: autocompleteQuery,
			availableCommands,
			skills: effectiveSkills,
			tabs,
			pages,
			workspaceFiles,
			activeCwd,
		});
	}, [
		autocompleteTrigger,
		autocompleteQuery,
		tabs,
		pages,
		workspaceFiles,
		activeCwd,
		availableCommands,
		effectiveSkills,
	]);

	const detectAutocompleteFromInput = (value: string, cursorPos: number) => {
		const beforeCursor = value.slice(0, cursorPos);
		const subMatch = /(?:^|\s)(\/)((?:translate|tr|coord|coordinator)\s+[^\s@/$]*)$/i.exec(beforeCursor);
		if (subMatch) {
			setAutocompleteTrigger("/");
			setAutocompleteQuery(subMatch[2] || "");
			setAutocompleteIndex(0);
			return;
		}
		const match = /(?:^|\s)([@/$])([^\s@/$]*)$/.exec(beforeCursor);
		if (match) {
			const trigger = match[1] as "@" | "/" | "$";
			const query = match[2] || "";
			setAutocompleteTrigger(trigger);
			setAutocompleteQuery(query);
			setAutocompleteIndex(0);
		} else {
			setAutocompleteTrigger(null);
			setAutocompleteQuery("");
		}
	};

	const toggleMultitask = async (enabled: boolean) => {
		setDispatchError("");
		try {
			await onToggleOverlay("multitask", enabled);
		} catch (error) {
			setDispatchError(error instanceof Error ? error.message : String(error));
		} finally {
			textareaRef.current?.focus();
		}
	};

	const applyAutocompleteCandidate = (candidate: AutocompleteCandidate) => {
		// Handle immediate local slash mode commands
		if (candidate.trigger === "/") {
			if (candidate.label === "/clear") {
				setText("");
				setAttachments([]);
				draftStore.clearDraft(activeSessionIdRef.current);
				draftStore.flush();
				setAutocompleteTrigger(null);
				return;
			}
			if (candidate.label === "/plan") {
				onSelectSessionMode(currentModeId === "plan" ? "default" : "plan");
			} else if (
				candidate.label === "/multitask" ||
				candidate.id === "cmd:multitask" ||
				candidate.id === "cmd-multitask" ||
				candidate.id === "feature-multitask"
			) {
				void toggleMultitask(!activeOverlays.includes("multitask"));
				setText(current => current.replace(/\/multitask\s*$/, ""));
				setAutocompleteTrigger(null);
				return;
			} else if (
				candidate.label === "/psi" ||
				candidate.id === "cmd:psi" ||
				candidate.id === "cmd-psi" ||
				candidate.id === "feature-psi"
			) {
				onToggleOverlay("psi", !activeOverlays.includes("psi"));
			} else if (candidate.label === "/vibe") {
				onSelectSessionMode("vibe");
			} else if (candidate.label === "/goal") {
				onSelectSessionMode("goal");
			} else if (candidate.label === "/fast") {
				const nextTier: OmpServiceTier =
					serviceTier === "default" ? "fast" : serviceTier === "fast" ? "ultrafast" : "default";
				onSelectServiceTier(nextTier);
			}
		}

		const el = textareaRef.current;
		const cursorPos = el?.selectionStart ?? text.length;
		const beforeCursor = text.slice(0, cursorPos);
		const afterCursor = text.slice(cursorPos);
		const replacedBefore = beforeCursor.replace(
			/(?:([@/$])(?:translate|tr|coord|coordinator)\s+[^\s@/$]*|([@/$])([^\s@/$]*))$/i,
			candidate.insertText,
		);
		const nextText = replacedBefore + afterCursor;
		setText(nextText);
		setAutocompleteTrigger(null);
		setAutocompleteQuery("");
		requestAnimationFrame(() => {
			el?.focus();
		});
	};

	const submitComposer = async (requested: "send" | "steer" | "queue" | "background" = "send") => {
		const trimmed = text.trim();
		if ((!trimmed && attachments.length === 0) || dispatchingRef.current) return;
		if (trimmed === "/clear") {
			setText("");
			setAttachments([]);
			draftStore.clearDraft(activeSessionIdRef.current);
			draftStore.flush();
			return;
		}
		dispatchingRef.current = true;
		setDispatchError("");
		try {
			const mode = resolvePromptDispatch(requested, isRunning, currentModeId, activeOverlays, enterWhileBusy);
			await dispatchAccepted(
				() => onSendPrompt(trimmed, attachments, mode),
				() => {
					if (trimmed) {
						setPromptHistory(prev => (prev[prev.length - 1] === trimmed ? prev : [...prev, trimmed]));
						setHistoryIndex(-1);
						savedDraftRef.current = "";
					}
					// Do not erase text or attachments added while acknowledgement was pending.
					setText(current => (current === text ? "" : current));
					setAttachments(current => current.filter(att => !attachments.some(sent => sent.id === att.id)));
					draftStore.flush();
					setAutocompleteTrigger(null);
				},
			);
		} catch (error) {
			setDispatchError(error instanceof Error ? error.message : String(error));
		} finally {
			dispatchingRef.current = false;
			textareaRef.current?.focus();
		}
	};

	const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
		// Shift+Tab cycles the ACP base without changing execution overlays.
		if (e.key === "Tab" && e.shiftKey) {
			e.preventDefault();
			onSelectSessionMode(currentModeId === "plan" ? "default" : "plan");
			return;
		}

		// Alt+T -> Cycle thinking level (low -> medium -> high -> xhigh)
		if ((e.key === "t" || e.key === "T" || e.code === "KeyT") && e.altKey && !e.ctrlKey && !e.metaKey) {
			e.preventDefault();
			const thinkingOrder: OmpThinkingLevel[] = ["low", "medium", "high", "xhigh"];
			const curIdx = thinkingOrder.indexOf(currentThinkingId);
			const nextThinking = thinkingOrder[(curIdx + 1) % thinkingOrder.length] ?? "low";
			onSelectThinking(nextThinking);
			return;
		}

		// Alt+R -> Toggle ⚡ RT Realtime Priority
		if ((e.key === "r" || e.key === "R" || e.code === "KeyR") && e.altKey && !e.ctrlKey && !e.metaKey) {
			e.preventDefault();
			handleToggleRt();
			return;
		}

		if (autocompleteTrigger && autocompleteCandidates.length > 0) {
			if (e.key === "ArrowDown") {
				e.preventDefault();
				setAutocompleteIndex(i => (i + 1) % autocompleteCandidates.length);
				return;
			}
			if (e.key === "ArrowUp") {
				e.preventDefault();
				setAutocompleteIndex(i => (i - 1 + autocompleteCandidates.length) % autocompleteCandidates.length);
				return;
			}
			if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !e.altKey)) {
				e.preventDefault();
				const chosen = autocompleteCandidates[autocompleteIndex] || autocompleteCandidates[0];
				if (chosen) applyAutocompleteCandidate(chosen);
				return;
			}
			if (e.key === "Escape") {
				e.preventDefault();
				setAutocompleteTrigger(null);
				return;
			}
		}

		// Shift+ArrowUp / Shift+ArrowDown -> step backward and forward through past questions in the thread
		if ((e.key === "ArrowUp" || e.key === "ArrowDown") && e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
			if (promptHistory.length > 0) {
				e.preventDefault();
				const dir = e.key === "ArrowUp" ? -1 : 1;
				const cur = historyIndex === -1 ? promptHistory.length - 1 : historyIndex;
				const nextIdx = Math.max(0, Math.min(promptHistory.length - 1, cur + dir));
				setHistoryIndex(nextIdx);
				setText(promptHistory[nextIdx] ?? "");
				return;
			}
		}

		// ArrowUp / ArrowDown when cursor is at start/end and no autocomplete is open: navigate prompt history preserving unsent draft
		if (e.key === "ArrowUp" && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
			const cursorPos = e.currentTarget.selectionStart ?? 0;
			if ((cursorPos === 0 || historyIndex !== -1) && promptHistory.length > 0) {
				e.preventDefault();
				if (historyIndex === -1) {
					savedDraftRef.current = text;
					const nextIdx = promptHistory.length - 1;
					setHistoryIndex(nextIdx);
					setText(promptHistory[nextIdx] ?? "");
				} else if (historyIndex > 0) {
					const nextIdx = historyIndex - 1;
					setHistoryIndex(nextIdx);
					setText(promptHistory[nextIdx] ?? "");
				}
				return;
			}
		}

		if (e.key === "ArrowDown" && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
			const cursorPos = e.currentTarget.selectionStart ?? text.length;
			if (historyIndex !== -1 && cursorPos >= text.length) {
				e.preventDefault();
				if (historyIndex < promptHistory.length - 1) {
					const nextIdx = historyIndex + 1;
					setHistoryIndex(nextIdx);
					setText(promptHistory[nextIdx] ?? "");
				} else {
					setHistoryIndex(-1);
					setText(savedDraftRef.current);
				}
				return;
			}
		}

		// Enter and its chords, from the shared key table (electron/prompt-routing.mjs):
		//   Enter                 -> this session: a new turn when idle, a message to the running turn otherwise
		//   Alt+Enter             -> this session, always (differs from Enter only under the
		//                            "Enter starts a background request" preference)
		//   Ctrl/Cmd+Alt+Enter    -> a separate background request (the explicit act)
		//   Ctrl/Cmd+Shift+Enter  -> queue for after the running turn; Shift+Enter alone is a newline
		const requested = promptRequestForKey(e, isRunning);
		if (requested) {
			e.preventDefault();
			void submitComposer(requested);
		}
	};

	const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
		const files = e.target.files;
		if (!files || files.length === 0) return;
		Array.from(files).forEach(file => {
			const isImage = file.type.startsWith("image/");
			const reader = new FileReader();
			reader.onload = () => {
				const dataUrl = typeof reader.result === "string" ? reader.result : undefined;
				setAttachments(prev => [
					...prev,
					{
						id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
						name: file.name,
						mimeType: file.type || "application/octet-stream",
						dataUrl,
						kind: isImage ? "image" : "file",
					},
				]);
			};
			reader.readAsDataURL(file);
		});
		e.target.value = "";
		setOpenMenu(null);
	};

	const toggleVoiceDictation = async () => {
		if (isRecording) {
			setIsRecording(false);
			if (audioTimerRef.current !== null) {
				window.clearInterval(audioTimerRef.current);
				audioTimerRef.current = null;
			}
			mediaStreamRef.current?.getTracks().forEach(t => t.stop());
			mediaStreamRef.current = null;
			return;
		}

		setIsRecording(true);
		try {
			if (navigator.mediaDevices?.getUserMedia) {
				const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
				mediaStreamRef.current = stream;
				const audioCtx = new AudioContext();
				const source = audioCtx.createMediaStreamSource(stream);
				const analyser = audioCtx.createAnalyser();
				analyser.fftSize = 32;
				source.connect(analyser);
				const data = new Uint8Array(analyser.frequencyBinCount);
				audioTimerRef.current = window.setInterval(() => {
					analyser.getByteFrequencyData(data);
					const bars = Array.from({ length: 8 }, (_, idx) => Math.max(0.18, Math.min(1, (data[idx] || 32) / 255)));
					setAudioBars(bars);
				}, 90);
				return;
			}
		} catch {
			// Fallback to animated waveform
		}

		audioTimerRef.current = window.setInterval(() => {
			setAudioBars(Array.from({ length: 8 }, () => 0.2 + Math.random() * 0.75));
		}, 110);
	};

	const runningSubagents = subagents.filter(s => s.status === "running");
	const folderShortName = activeCwd.split("/").filter(Boolean).pop() || "workspace";
	const modelDisplayName = formatModelDisplayName(currentModelId, models);
	const effortLabel = formatEffortDisplay(currentThinkingId);
	const hasInput = text.trim().length > 0 || attachments.length > 0;
	const isCoordinatorMode = /^\s*\/coord(?:inator)?\b/i.test(text) || (currentModeId as string) === "coordinator";
	const modeBorderColor = isCoordinatorMode ? "#10b981" : currentModeId === "plan" ? "#e5c07b" : "#339cff";

	return (
		<>
			{showHeader && (
				<ChatPaneHeader
					title={headerTitle}
					paneMode={paneMode}
					onChangePaneMode={onChangePaneMode}
					onToggleRightPane={onToggleRightPane}
				/>
			)}

			{/* Empty State Hero ("What should we work on?") */}
			{isEmptyTimeline && (
				<div className="codex-chat-hero">
					<h1 className="codex-chat-hero-title">What should we work on?</h1>
				</div>
			)}

			<div className="codex-composer-region">
				{/* Above-Composer Floating Status Surface */}
				{(isRunning ||
					runningSubagents.length > 0 ||
					pendingApprovalsCount > 0 ||
					currentModeId !== "default" ||
					activeOverlays.length > 0) && (
					<div className="codex-above-composer-pill">
						{isRunning && (
							<>
								<span className="codex-status-dot-running" />
								<span data-testid="composer-running-hint">
									{runningTurnHint({
										base: currentModeId,
										overlays: activeOverlays,
										enterWhileBusy,
										backgroundAvailable,
									})}
								</span>
							</>
						)}
						{!isRunning && currentModeId !== "default" && (
							<>
								<Sparkles size={13} style={{ color: "#339cff" }} />
								<span>
									Mode: <strong style={{ color: "var(--color-text)" }}>{currentModeId.toUpperCase()}</strong>
								</span>
							</>
						)}
						{activeOverlays.map(overlay => (
							<span key={overlay}>{overlay === "psi" ? "Ψ Psi" : "Multitask"}</span>
						))}
						{runningSubagents.length > 0 && (
							<span style={{ color: "#339cff", fontWeight: 500 }}>
								· {runningSubagents.length} subagent{runningSubagents.length > 1 ? "s" : ""} active
							</span>
						)}
						{pendingApprovalsCount > 0 && (
							<span style={{ color: "#f59e0b", fontWeight: 600 }}>
								· {pendingApprovalsCount} pending approval{pendingApprovalsCount > 1 ? "s" : ""}
							</span>
						)}
					</div>
				)}

				<div className="codex-composer-stack" ref={composerStackRef}>
					{/* Autocomplete Popover (@ files/tabs/pages, / commands, $ skills) */}
					{autocompleteTrigger && autocompleteCandidates.length > 0 && (
						<div className="codex-autocomplete-popover" role="listbox">
							<div
								style={{
									fontSize: 11,
									fontWeight: 600,
									color: "var(--color-text-tertiary)",
									padding: "4px 8px 6px",
									display: "flex",
									justifyContent: "space-between",
								}}
							>
								<span>
									{autocompleteTrigger === "@"
										? "Capabilities, Files, Tabs & Pages (@)"
										: autocompleteTrigger === "/"
											? "Built-in Features & Skills (/)"
											: "Skills ($skill)"}
								</span>
								<span>Tab / Enter to insert</span>
							</div>
							{autocompleteCandidates.map((cand, idx) => (
								<button
									key={cand.id}
									type="button"
									className={`codex-autocomplete-item ${idx === autocompleteIndex ? "is-selected" : ""}`}
									onMouseEnter={() => setAutocompleteIndex(idx)}
									onClick={() => applyAutocompleteCandidate(cand)}
								>
									<div style={{ minWidth: 0, flex: 1 }}>
										<div style={{ fontWeight: 500, color: "var(--color-text)" }} className="truncate">
											{cand.label}
										</div>
										<div style={{ fontSize: 11.5, color: "var(--color-text-tertiary)" }} className="truncate">
											{cand.description}
										</div>
									</div>
									{cand.badge && (
										<span
											style={{
												fontSize: 10.5,
												padding: "2px 6px",
												borderRadius: 6,
												background: "rgba(255,255,255,0.07)",
												color: "var(--color-text-tertiary)",
												flexShrink: 0,
											}}
										>
											{cand.badge}
										</span>
									)}
								</button>
							))}
						</div>
					)}

					{/* Hidden File Input */}
					<input ref={fileInputRef} type="file" multiple style={{ display: "none" }} onChange={handleFileChange} />

					{/* Main Composer Card (#2a2a2a, 24px border-radius) */}
					<div
						className="codex-composer-card"
						style={{ borderLeft: `3px solid ${modeBorderColor}` }}
						onClick={e => {
							const target = e.target as HTMLElement | null;
							if (target?.closest("button, input, select, a, [role='listbox']")) return;
							textareaRef.current?.focus();
						}}
					>
						{/* Sticky Active Question / Current Decision Header (Grok-CLI Grade) */}
						<div
							data-testid="composer-active-question-bar"
							style={{
								display: "flex",
								alignItems: "center",
								justifyContent: "space-between",
								gap: 8,
								padding: "4px 10px",
								marginBottom: 4,
								borderRadius: 8,
								backgroundColor: "#212121",
								borderLeft: `3px solid ${modeBorderColor}`,
								fontSize: "11.5px",
								color: "#d4d4d4",
								minWidth: 0,
							}}
						>
							<div
								style={{
									display: "flex",
									alignItems: "center",
									gap: 6,
									minWidth: 0,
									flex: 1,
									overflow: "hidden",
								}}
							>
								<span style={{ color: "#339cff", fontWeight: 600, flexShrink: 0 }}>
									{activeQuestionText || text ? "┃ 💬 Вопрос:" : "┃ 🧭 Решение #1 [P0]:"}
								</span>
								<span
									className="truncate"
									style={{
										color: activeQuestionText || text ? "#f3f3f3" : "#34d399",
										overflow: "hidden",
										textOverflow: "ellipsis",
										whiteSpace: "nowrap",
									}}
								>
									{(
										activeQuestionText ||
										text ||
										activeDecisionTitle ||
										"Готов к вопросу (введите запрос или /coord)"
									)
										.replace(/^\[IMPORTANT:[^\]]*\]\s*/i, "")
										.split(/\r?\n/)[0]
										?.slice(0, 110)}
								</span>
							</div>
							<span
								style={{
									padding: "1px 6px",
									borderRadius: 5,
									backgroundColor:
										effectivePriorityTier === "realtime" ? "rgba(51, 156, 255, 0.18)" : "#2a2a2a",
									color: effectivePriorityTier === "realtime" ? "#339cff" : "#b9b9b9",
									fontSize: "10.5px",
									fontWeight: 600,
									flexShrink: 0,
								}}
							>
								{effectivePriorityTier === "realtime" ? "⚡ RT" : effectivePriorityTier.toUpperCase()}
							</span>
						</div>
						{/* Attached chips if any */}
						{attachments.length > 0 && (
							<div className="codex-composer-attachments">
								{attachments.map(att => (
									<div key={att.id} className="codex-attachment-chip">
										{att.kind === "image" ? <ImageIcon size={13} /> : <FilePageFold size={13} />}
										<span className="truncate">{att.name}</span>
										<button
											type="button"
											onClick={() => setAttachments(prev => prev.filter(item => item.id !== att.id))}
											style={{ color: "var(--color-text-tertiary)", display: "inline-flex" }}
											aria-label={`Remove ${att.name}`}
										>
											<CloseX size={12} />
										</button>
									</div>
								))}
							</div>
						)}

						{/* Live Voice Dictation Waveform Banner */}
						{isRecording && (
							<div
								style={{
									display: "flex",
									alignItems: "center",
									justifyContent: "space-between",
									padding: "6px 10px",
									borderRadius: 12,
									background: "rgba(239, 68, 68, 0.12)",
									border: "1px solid rgba(239, 68, 68, 0.3)",
								}}
							>
								<div style={{ display: "flex", alignItems: "center", gap: 8 }}>
									<span
										style={{
											width: 8,
											height: 8,
											borderRadius: 9999,
											background: "#ef4444",
										}}
									/>
									<span style={{ fontSize: 12.5, color: "#fca5a5", fontWeight: 500 }}>Listening…</span>
								</div>
								<div style={{ display: "flex", alignItems: "center", gap: 3, height: 18 }}>
									{audioBars.map((bar, idx) => (
										<span
											key={idx}
											style={{
												width: 3,
												height: `${Math.round(bar * 18)}px`,
												borderRadius: 2,
												background: "#f87171",
												transition: "height 0.09s ease",
											}}
										/>
									))}
								</div>
								<button
									type="button"
									onClick={() => void toggleVoiceDictation()}
									style={{ fontSize: 12, color: "#ffffff", fontWeight: 500 }}
								>
									Done
								</button>
							</div>
						)}

						{activeOverlays.includes("multitask") && (
							<div className="codex-composer-attachments">
								<span className="codex-attachment-chip">
									Multitask
									<button
										type="button"
										aria-label="Disable Multitask"
										onClick={() => void toggleMultitask(false)}
									>
										<CloseX size={12} />
									</button>
								</span>
							</div>
						)}
						{dispatchError && (
							<div role="alert" style={{ color: "var(--app-color-accent-red)", padding: "4px 10px" }}>
								{dispatchError}
							</div>
						)}
						{/* Multiline Auto-Expanding Textarea */}
						<textarea
							ref={textareaRef}
							className="codex-composer-textarea"
							placeholder={
								activeOverlays.includes("multitask")
									? "Coordinate tasks"
									: "Ask OMP anything… (/ for features & skills, @ for @computer, @multitask, @psi & files)"
							}
							rows={2}
							value={text}
							onChange={e => {
								const nextVal = e.target.value;
								setText(nextVal);
								detectAutocompleteFromInput(nextVal, e.target.selectionStart ?? nextVal.length);
							}}
							onKeyDown={handleKeyDown}
						/>

						{/* Proactive Gray Ghost-Text Suggestion + Live Outcome Probability Pill Below Input */}
						<div
							data-testid="composer-gray-ghost-suggestion"
							style={{
								display: "flex",
								alignItems: "center",
								justifyContent: "space-between",
								gap: 8,
								padding: "2px 10px 4px",
								fontSize: "11.5px",
								color: "#7a8290",
								userSelect: "none",
								overflow: "hidden",
							}}
						>
							<span
								className="truncate"
								style={{ color: "#7a8290" }}
								title="No automatic factual claims are added"
							>
								{liveOutcomeSummary.ghostLabel}
							</span>
							<span
								data-testid="composer-outcome-probability-pill"
								style={{
									color: "#9ca3af",
									fontSize: "10.5px",
									whiteSpace: "nowrap",
									flexShrink: 0,
								}}
							>
								{liveOutcomeSummary.pillLabel}
							</span>
						</div>

						{/* Composer Action Bar */}
						<div className="codex-composer-toolbar" style={{ flexWrap: "wrap", rowGap: 6 }}>
							{/* Left: + Attachment & Amber Permissions Shield */}
							<div
								className="codex-composer-toolbar-left"
								style={{ position: "relative", flexWrap: "wrap", rowGap: 4 }}
							>
								<button
									type="button"
									className="codex-composer-icon-btn"
									onClick={() => setOpenMenu(openMenu === "attach" ? null : "attach")}
									title="Attach files, photos, or active tab"
									aria-label="Add attachment"
								>
									<Plus size={19} />
								</button>

								{/* + Attachment Popover */}
								{openMenu === "attach" && (
									<div className="codex-popover-up" style={{ minWidth: 230 }}>
										<button
											type="button"
											className="codex-dropdown-item"
											onClick={() => fileInputRef.current?.click()}
										>
											<span>Attach files or photos…</span>
										</button>
										{tabs.length > 0 && (
											<button
												type="button"
												className="codex-dropdown-item"
												onClick={() => {
													const activeTab = tabs[0];
													if (activeTab) {
														setAttachments(prev => [
															...prev,
															{
																id: `tab-${Date.now()}`,
																name: activeTab.title || activeTab.url,
																path: activeTab.url,
																kind: "tab",
															},
														]);
													}
													setOpenMenu(null);
												}}
											>
												<span>Attach active Browser Tab</span>
											</button>
										)}
										{pages.length > 0 && (
											<button
												type="button"
												className="codex-dropdown-item"
												onClick={() => {
													const firstPage = pages[0];
													if (firstPage) {
														setAttachments(prev => [
															...prev,
															{
																id: `page-${Date.now()}`,
																name: firstPage.title,
																kind: "page",
															},
														]);
													}
													setOpenMenu(null);
												}}
											>
												<span>Attach active Canvas Page</span>
											</button>
										)}
									</div>
								)}

								{/* Permissions Shield Button (Amber matching screenshot!) */}
								<button
									type="button"
									className="codex-composer-shield-btn"
									onClick={() => setOpenMenu(openMenu === "shield" ? null : "shield")}
									title={`Permissions: ${
										approvalMode === "yolo"
											? "Full access"
											: approvalMode === "auto"
												? "Approve for me"
												: "Ask for approval"
									}`}
									aria-label="Permissions mode"
								>
									<ShieldWarning size={17} />
								</button>

								{/* Ψ Psi Foresight Mode Pill Button */}
								<button
									type="button"
									data-testid="composer-mode-psi"
									aria-pressed={activeOverlays.includes("psi")}
									onClick={() => onToggleOverlay("psi", !activeOverlays.includes("psi"))}
									title="Probabilistic Scenario & Causal Foresight (Ψ) mode — Pearl do-calculus, Credal SCM, QRE & Monte Carlo"
									style={{
										height: 26,
										padding: "0 9px",
										borderRadius: 9999,
										border: activeOverlays.includes("psi")
											? "1px solid rgba(34, 211, 238, 0.55)"
											: "1px solid rgba(255, 255, 255, 0.12)",
										background: activeOverlays.includes("psi")
											? "linear-gradient(135deg, rgba(6, 182, 212, 0.24), rgba(99, 102, 241, 0.28))"
											: "rgba(255, 255, 255, 0.05)",
										color: activeOverlays.includes("psi") ? "#22d3ee" : "var(--color-text-secondary)",
										fontSize: 11.5,
										fontWeight: activeOverlays.includes("psi") ? 600 : 500,
										cursor: "pointer",
										display: "inline-flex",
										alignItems: "center",
										gap: 4,
									}}
								>
									<span>Ψ Psi</span>
								</button>

								{/* Multitask Mode Pill Button */}
								{!activeOverlays.includes("multitask") && (
									<button
										type="button"
										data-testid="composer-mode-multitask"
										aria-pressed={activeOverlays.includes("multitask")}
										onClick={() => void toggleMultitask(true)}
										title="Run independent requests in parallel (/multitask)"
										style={{
											height: 26,
											padding: "0 9px",
											borderRadius: 9999,
											border: activeOverlays.includes("multitask")
												? "1px solid rgba(16, 185, 129, 0.55)"
												: "1px solid rgba(255, 255, 255, 0.12)",
											background: activeOverlays.includes("multitask")
												? "rgba(16, 185, 129, 0.2)"
												: "rgba(255, 255, 255, 0.05)",
											color: activeOverlays.includes("multitask")
												? "#34d399"
												: "var(--color-text-secondary)",
											fontSize: 11.5,
											fontWeight: activeOverlays.includes("multitask") ? 600 : 500,
											cursor: "pointer",
											display: "inline-flex",
											alignItems: "center",
											gap: 4,
										}}
									>
										<span>Multitask</span>
									</button>
								)}

								{/* Plan Mode Pill Button */}
								<button
									type="button"
									data-testid="composer-mode-plan"
									aria-pressed={currentModeId === "plan"}
									onClick={() => onSelectSessionMode(currentModeId === "plan" ? "default" : "plan")}
									title="Switch to structured Plan Mode (/plan)"
									style={{
										height: 26,
										padding: "0 9px",
										borderRadius: 9999,
										border:
											currentModeId === "plan"
												? "1px solid rgba(59, 130, 246, 0.55)"
												: "1px solid rgba(255, 255, 255, 0.12)",
										background:
											currentModeId === "plan" ? "rgba(59, 130, 246, 0.2)" : "rgba(255, 255, 255, 0.05)",
										color: currentModeId === "plan" ? "#60a5fa" : "var(--color-text-secondary)",
										fontSize: 11.5,
										fontWeight: currentModeId === "plan" ? 600 : 500,
										cursor: "pointer",
										display: "inline-flex",
										alignItems: "center",
										gap: 4,
									}}
								>
									<span>Plan</span>
								</button>

								{/* Coordinator HUD Pill Button */}
								<button
									type="button"
									data-testid="composer-mode-coordinator"
									onClick={() => {
										setText(prev => (prev ? `${prev.trimEnd()} /coord status ` : "/coord status "));
										textareaRef.current?.focus();
									}}
									title="Proactive Coordinator HUD — SLA Radar, Two-Stage Fast-Ack & 6-Gate Anti-Slop (/coord)"
									style={{
										height: 26,
										padding: "0 9px",
										borderRadius: 9999,
										border: "1px solid rgba(255, 255, 255, 0.12)",
										background: "rgba(255, 255, 255, 0.05)",
										color: "var(--color-text-secondary)",
										fontSize: 11.5,
										fontWeight: 500,
										cursor: "pointer",
										display: "inline-flex",
										alignItems: "center",
										gap: 4,
									}}
								>
									<span>Coordinator</span>
								</button>
								{/* 🤔 Concern Quick-Action Pill Button */}
								<button
									type="button"
									data-testid="composer-action-concern"
									onClick={() => {
										setText(prev => (prev ? `/concern ${prev.trim()}` : "/concern "));
										textareaRef.current?.focus();
									}}
									title="5D Critical Concern Evaluator (/concern | /consern)"
									style={{
										height: 26,
										padding: "0 9px",
										borderRadius: 9999,
										border: "1px solid rgba(255, 255, 255, 0.12)",
										background: "rgba(255, 255, 255, 0.05)",
										color: "var(--color-text-secondary)",
										fontSize: 11.5,
										fontWeight: 500,
										cursor: "pointer",
										display: "inline-flex",
										alignItems: "center",
										gap: 4,
									}}
								>
									<span>🤔 Concern</span>
								</button>

								{/* 🎲 Forecast Quick-Action Pill Button */}
								<button
									type="button"
									data-testid="composer-action-forecast"
									onClick={() => {
										setText(prev => (prev ? `/forecast ${prev.trim()}` : "/forecast "));
										textareaRef.current?.focus();
									}}
									title="Monte-Carlo Reply Variant Outcome Simulator (/forecast | /simulate)"
									style={{
										height: 26,
										padding: "0 9px",
										borderRadius: 9999,
										border: "1px solid rgba(255, 255, 255, 0.12)",
										background: "rgba(255, 255, 255, 0.05)",
										color: "var(--color-text-secondary)",
										fontSize: 11.5,
										fontWeight: 500,
										cursor: "pointer",
										display: "inline-flex",
										alignItems: "center",
										gap: 4,
									}}
								>
									<span>🎲 Forecast</span>
								</button>

								{/* @computer Capability Pill Button */}
								<button
									type="button"
									data-testid="composer-cap-computer"
									onClick={() => {
										setText(prev => (prev ? `${prev.trimEnd()} @computer ` : "@computer "));
										textareaRef.current?.focus();
									}}
									title="Native Wayland / SSH remote desktop automation (@computer)"
									style={{
										height: 26,
										padding: "0 9px",
										borderRadius: 9999,
										border: "1px solid rgba(255, 255, 255, 0.12)",
										background: "rgba(255, 255, 255, 0.05)",
										color: "var(--color-text-secondary)",
										fontSize: 11.5,
										fontWeight: 500,
										cursor: "pointer",
										display: "inline-flex",
										alignItems: "center",
										gap: 4,
									}}
								>
									<span>@computer</span>
								</button>

								{/* ⚡ RT (Realtime Priority) Pill Button */}
								<button
									type="button"
									data-testid="composer-priority-rt-pill"
									aria-pressed={effectivePriorityTier === "realtime"}
									onClick={handleToggleRt}
									title="Realtime priority scheduler — raise this session's CPU priority (/priority)"
									style={{
										height: 26,
										padding: "3px 8px",
										borderRadius: 9999,
										border:
											effectivePriorityTier === "realtime"
												? "1px solid rgba(51, 156, 255, 0.55)"
												: "1px solid rgba(255, 255, 255, 0.12)",
										background:
											effectivePriorityTier === "realtime"
												? "rgba(51, 156, 255, 0.18)"
												: "rgba(255, 255, 255, 0.05)",
										color: effectivePriorityTier === "realtime" ? "#339cff" : "var(--color-text-secondary)",
										fontSize: "11.5px",
										fontWeight: effectivePriorityTier === "realtime" ? 600 : 500,
										cursor: "pointer",
										display: "inline-flex",
										alignItems: "center",
										gap: 4,
									}}
								>
									<span>⚡ RT</span>
								</button>

								{/* Codex Desktop Permissions Dropdown */}
								{openMenu === "shield" && (
									<div className="codex-popover-up" style={{ minWidth: 310 }}>
										<div
											style={{
												fontSize: 11.5,
												fontWeight: 600,
												color: "var(--color-text-tertiary)",
												padding: "4px 10px 6px",
											}}
										>
											Permissions
										</div>
										<button
											type="button"
											className="codex-dropdown-item"
											onClick={() => {
												onSelectApprovalMode("always-ask");
												setOpenMenu(null);
											}}
										>
											<div style={{ display: "flex", alignItems: "flex-start", gap: 9 }}>
												<HandIcon size={16} style={{ marginTop: 2, flexShrink: 0 }} />
												<div>
													<div style={{ fontWeight: 500 }}>Ask for approval</div>
													<div style={{ fontSize: 11.5, color: "var(--color-text-tertiary)" }}>
														Always ask to edit external files and use the internet
													</div>
												</div>
											</div>
											{approvalMode === "always-ask" && <Check size={15} />}
										</button>

										<button
											type="button"
											className="codex-dropdown-item"
											onClick={() => {
												onSelectApprovalMode("auto");
												setOpenMenu(null);
											}}
										>
											<div style={{ display: "flex", alignItems: "flex-start", gap: 9 }}>
												<ShieldCode size={16} style={{ marginTop: 2, flexShrink: 0 }} />
												<div>
													<div style={{ fontWeight: 500 }}>Approve for me</div>
													<div style={{ fontSize: 11.5, color: "var(--color-text-tertiary)" }}>
														Only ask for actions detected as potentially unsafe
													</div>
												</div>
											</div>
											{approvalMode === "auto" && <Check size={15} />}
										</button>

										<button
											type="button"
											className="codex-dropdown-item"
											onClick={() => {
												setOpenMenu(null);
												if (approvalMode !== "yolo") {
													setShowFullAccessModal(true);
												}
											}}
										>
											<div style={{ display: "flex", alignItems: "flex-start", gap: 9 }}>
												<ShieldWarning
													size={16}
													style={{ marginTop: 2, flexShrink: 0, color: "#f59e0b" }}
												/>
												<div>
													<div style={{ fontWeight: 500, color: "#f59e0b" }}>Full access</div>
													<div style={{ fontSize: 11.5, color: "var(--color-text-tertiary)" }}>
														Unrestricted access to the internet and any file on your computer
													</div>
												</div>
											</div>
											{approvalMode === "yolo" && <Check size={15} style={{ color: "#f59e0b" }} />}
										</button>

										<div className="codex-dropdown-divider" />
										<div
											style={{
												display: "flex",
												alignItems: "center",
												justifyContent: "space-between",
												padding: "5px 10px",
												fontSize: 11.5,
												color: "var(--color-text-tertiary)",
											}}
										>
											<span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
												<ShieldLock size={14} />
												<span>Managed by omp config.yml &amp; omp-lease</span>
											</span>
										</div>
									</div>
								)}
							</div>

							{/* Right: Model + Reasoning Effort Selector, Mic, Waveform/Send/Stop Circle */}
							<div className="codex-composer-toolbar-right" style={{ position: "relative" }}>
								{/* Model + Effort Dropdown Trigger matching "Gemini 4 Argon Light v" */}
								<button
									type="button"
									className="codex-composer-model-btn"
									style={{ whiteSpace: "nowrap", flexShrink: 0 }}
									onClick={() => setOpenMenu(openMenu === "model" ? null : "model")}
									title="Select Model, Reasoning Effort, Speed Tier & Session Mode"
								>
									<span style={{ fontWeight: 500, whiteSpace: "nowrap" }}>{modelDisplayName}</span>
									<span className="codex-composer-model-effort" style={{ whiteSpace: "nowrap" }}>
										{effortLabel}
									</span>
									<ChevronDown size={13} style={{ color: "var(--color-text-tertiary)", flexShrink: 0 }} />
								</button>

								{/* Unified Model + Reasoning Effort + Speed Tier Popover */}
								{openMenu === "model" && (
									<div
										className="codex-popover-up"
										style={{ right: 0, left: "auto", minWidth: 320, maxHeight: 440, overflowY: "auto" }}
									>
										<div
											style={{
												fontSize: 11,
												fontWeight: 600,
												color: "var(--color-text-tertiary)",
												padding: "4px 10px",
											}}
										>
											Model
										</div>
										{(models.length > 0
											? models
											: [
													{ value: "google-antigravity/gemini-4-argon", name: "Gemini 4 Argon" },
													{ value: "anthropic/claude-opus-4-7", name: "Claude Opus 4.7" },
													{ value: "gpt-5.4", name: "GPT-5.4" },
												]
										).map(m => (
											<button
												key={m.value}
												type="button"
												className="codex-dropdown-item"
												onClick={() => onSelectModel(m.value)}
											>
												<div style={{ minWidth: 0, flex: 1 }}>
													<div className="truncate" style={{ fontWeight: 500 }}>
														{m.name}
													</div>
													{m.description && (
														<div
															className="truncate"
															style={{ fontSize: 11, color: "var(--color-text-tertiary)" }}
														>
															{m.description}
														</div>
													)}
												</div>
												{currentModelId === m.value && <Check size={14} />}
											</button>
										))}

										<div className="codex-dropdown-divider" />
										<div
											style={{
												fontSize: 11,
												fontWeight: 600,
												color: "var(--color-text-tertiary)",
												padding: "4px 10px",
											}}
										>
											Reasoning Effort
										</div>
										<div
											style={{
												display: "grid",
												gridTemplateColumns: "repeat(4, 1fr)",
												gap: 4,
												padding: "2px 8px 6px",
											}}
										>
											{DEFAULT_EFFORT_OPTIONS.map(opt => (
												<button
													key={opt.value}
													type="button"
													onClick={() => onSelectThinking(opt.value)}
													style={{
														height: 26,
														borderRadius: 7,
														fontSize: 11.5,
														fontWeight: currentThinkingId === opt.value ? 600 : 400,
														background:
															currentThinkingId === opt.value
																? "rgba(2, 133, 255, 0.22)"
																: "rgba(255, 255, 255, 0.05)",
														color:
															currentThinkingId === opt.value
																? "#66b5ff"
																: "var(--color-text-secondary)",
													}}
												>
													{opt.label}
												</button>
											))}
										</div>

										<div className="codex-dropdown-divider" />
										<div
											style={{
												fontSize: 11,
												fontWeight: 600,
												color: "var(--color-text-tertiary)",
												padding: "4px 10px",
											}}
										>
											Speed Tier
										</div>
										<div style={{ display: "flex", gap: 4, padding: "2px 8px 6px" }}>
											{(
												[
													{ id: "default", label: "Standard" },
													{ id: "fast", label: "Fast" },
													{ id: "ultrafast", label: "Ultrafast" },
												] as const
											).map(tier => (
												<button
													key={tier.id}
													type="button"
													onClick={() => onSelectServiceTier(tier.id)}
													style={{
														flex: 1,
														height: 26,
														borderRadius: 7,
														fontSize: 11.5,
														fontWeight: serviceTier === tier.id ? 600 : 400,
														background:
															serviceTier === tier.id
																? "rgba(255, 255, 255, 0.14)"
																: "rgba(255, 255, 255, 0.05)",
														color:
															serviceTier === tier.id
																? "var(--color-text)"
																: "var(--color-text-secondary)",
													}}
												>
													{tier.label}
												</button>
											))}
										</div>

										<div className="codex-dropdown-divider" />
										<div
											style={{
												fontSize: 11,
												fontWeight: 600,
												color: "var(--color-text-tertiary)",
												padding: "4px 10px",
											}}
										>
											Execution Mode
										</div>
										<div style={{ display: "flex", flexWrap: "wrap", gap: 4, padding: "2px 8px 6px" }}>
											{(["default", "plan", "vibe", "goal", "loop"] as const).map(m => (
												<button
													key={m}
													type="button"
													role="menuitemradio"
													aria-checked={currentModeId === m}
													onClick={() => onSelectSessionMode(m)}
													style={{
														padding: "4px 10px",
														borderRadius: 7,
														fontSize: 11.5,
														fontWeight: currentModeId === m ? 600 : 400,
														background:
															currentModeId === m
																? "rgba(16, 163, 127, 0.24)"
																: "rgba(255, 255, 255, 0.05)",
														color: currentModeId === m ? "#34d399" : "var(--color-text-secondary)",
													}}
												>
													{m.charAt(0).toUpperCase() + m.slice(1)}
												</button>
											))}
											{(["multitask", "psi"] as const).map(overlay => (
												<label key={overlay}>
													<input
														type="checkbox"
														data-testid={`composer-dropdown-mode-${overlay}`}
														checked={activeOverlays.includes(overlay)}
														onChange={event => onToggleOverlay(overlay, event.target.checked)}
													/>
													{overlay === "psi" ? "Ψ Psi" : "Multitask"}
												</label>
											))}
										</div>
									</div>
								)}

								{/* Microphone Dictation Button */}
								<button
									type="button"
									className="codex-composer-icon-btn"
									onClick={() => void toggleVoiceDictation()}
									style={isRecording ? { color: "#ef4444", background: "rgba(239,68,68,0.14)" } : undefined}
									title="Voice Dictation (Ctrl+Shift+V)"
									aria-label="Voice dictation"
								>
									<Mic size={17} />
								</button>

								{/* Steer & Queue quick pills when running & user has typed text */}
								{isRunning && hasInput && (
									<>
										<button
											type="button"
											onClick={() => submitComposer("steer")}
											style={{
												height: 26,
												padding: "0 9px",
												borderRadius: 9999,
												background: "rgba(2, 133, 255, 0.22)",
												color: "#66b5ff",
												fontSize: 11.5,
												fontWeight: 600,
											}}
											title="Steer active turn immediately (Alt+Enter)"
										>
											Steer
										</button>
										<button
											type="button"
											onClick={() => submitComposer("queue")}
											style={{
												height: 26,
												padding: "0 9px",
												borderRadius: 9999,
												background: "rgba(255, 255, 255, 0.1)",
												color: "var(--color-text-secondary)",
												fontSize: 11.5,
												fontWeight: 500,
											}}
											title="Queue for next turn (Ctrl+Shift+Enter)"
										>
											Queue
										</button>
									</>
								)}

								{/* Primary White Circular Waveform / Send / Stop Button */}
								<button
									type="button"
									className="codex-composer-send-circle"
									onClick={() => {
										if (isRunning && !hasInput) {
											onCancelTurn();
										} else if (hasInput) {
											void submitComposer();
										} else {
											void toggleVoiceDictation();
										}
									}}
									title={
										isRunning && !hasInput
											? "Stop generation (Esc)"
											: hasInput
												? "Send message (Enter)"
												: "Voice mode"
									}
									aria-label={isRunning && !hasInput ? "Stop" : hasInput ? "Send" : "Voice"}
								>
									{isRunning && !hasInput ? (
										<SquareStop size={13} />
									) : hasInput ? (
										<svg
											width="16"
											height="16"
											viewBox="0 0 24 24"
											fill="none"
											stroke="currentColor"
											strokeWidth="2.5"
											strokeLinecap="round"
											strokeLinejoin="round"
										>
											<path d="M12 19V5" />
											<path d="m5 12 7-7 7 7" />
										</svg>
									) : (
										<WaveformCircle size={17} />
									)}
								</button>
							</div>
						</div>
					</div>

					{/* Attached Bottom Context Tray (#222222): [ 📁 Folder | 📄 Page | @ Mention | ☁️ Cloud/ACP ] */}
					<div className="codex-composer-tray">
						<div className="codex-composer-tray-left" style={{ position: "relative" }}>
							{/* 1. Folder / Git Branch / Worktree Picker */}
							<button
								type="button"
								className="codex-tray-btn"
								onClick={() => setOpenMenu(openMenu === "folder" ? null : "folder")}
								title={`Workspace: ${activeCwd} (${gitStatus?.branch || currentBranch})`}
								aria-label="Project and Git Worktree picker"
							>
								<Folder size={15} />
							</button>

							{/* 2. Page Icon (attaches or opens Center Stage Page) */}
							<button
								type="button"
								className="codex-tray-btn"
								onClick={() => setOpenMenu(openMenu === "page" ? null : "page")}
								title="Open or attach a Canvas Document Page"
								aria-label="Pages"
							>
								<FilePageFold size={15} />
							</button>

							{/* 3. @ Mention Trigger */}
							<button
								type="button"
								className="codex-tray-btn"
								onClick={() => {
									setOpenMenu(null);
									const nextText = text.endsWith(" ") || text.length === 0 ? `${text}@` : `${text} @`;
									setText(nextText);
									setAutocompleteTrigger("@");
									setAutocompleteQuery("");
									textareaRef.current?.focus();
								}}
								title="Mention file, tab, or symbol (@)"
								aria-label="Mention"
							>
								<AtSign size={15} />
							</button>

							{/* Folder / Branch / Worktree Popover */}
							{openMenu === "folder" && (
								<div className="codex-popover-up" style={{ minWidth: 300 }}>
									<div
										style={{
											fontSize: 11,
											fontWeight: 600,
											color: "var(--color-text-tertiary)",
											padding: "4px 10px",
										}}
									>
										Workspace Root
									</div>
									<div
										style={{
											padding: "2px 10px 6px",
											fontSize: 12,
											color: "var(--color-text-secondary)",
										}}
										className="truncate"
									>
										{activeCwd} ({folderShortName})
									</div>
									<button
										type="button"
										className="codex-dropdown-item"
										onClick={async () => {
											setOpenMenu(null);
											const picked = await window.ompDesktop?.pickDirectory(activeCwd);
											if (picked) onChangeCwd?.(picked);
										}}
									>
										<span>Switch Workspace Folder…</span>
									</button>

									<div className="codex-dropdown-divider" />
									<div
										style={{
											fontSize: 11,
											fontWeight: 600,
											color: "var(--color-text-tertiary)",
											padding: "4px 10px",
											display: "flex",
											alignItems: "center",
											gap: 6,
										}}
									>
										<GitBranch size={13} />
										<span>Git Branch ({currentBranch})</span>
									</div>
									<div style={{ maxHeight: 140, overflowY: "auto" }}>
										{branches.map(br => (
											<button
												key={br}
												type="button"
												className="codex-dropdown-item"
												onClick={async () => {
													await window.ompDesktop?.gitBranches({
														cwd: activeCwd,
														action: "checkout",
														branch: br,
													});
													setCurrentBranch(br);
													setOpenMenu(null);
												}}
											>
												<span className="truncate">{br}</span>
												{br === currentBranch && <Check size={14} />}
											</button>
										))}
									</div>

									<div style={{ display: "flex", gap: 4, padding: "6px 8px" }}>
										<input
											type="text"
											placeholder="New branch or worktree…"
											value={newBranchName}
											onChange={e => setNewBranchName(e.target.value)}
											style={{
												flex: 1,
												background: "rgba(255,255,255,0.06)",
												border: "1px solid var(--color-border)",
												borderRadius: 6,
												padding: "4px 8px",
												fontSize: 12,
											}}
										/>
										<button
											type="button"
											onClick={async () => {
												const trimmed = newBranchName.trim();
												if (!trimmed) return;
												await window.ompDesktop?.gitWorktrees({
													cwd: activeCwd,
													action: "create",
													branch: trimmed,
												});
												setNewBranchName("");
												setOpenMenu(null);
											}}
											style={{
												padding: "4px 8px",
												borderRadius: 6,
												background: "#0285ff",
												color: "#ffffff",
												fontSize: 11.5,
												fontWeight: 500,
											}}
										>
											+ Worktree
										</button>
									</div>

									{worktrees.length > 0 && (
										<>
											<div className="codex-dropdown-divider" />
											<div
												style={{
													fontSize: 11,
													fontWeight: 600,
													color: "var(--color-text-tertiary)",
													padding: "4px 10px",
												}}
											>
												Git Worktrees ({worktrees.length})
											</div>
											{worktrees.map(wt => (
												<button
													key={wt.path}
													type="button"
													className="codex-dropdown-item"
													onClick={() => {
														onChangeCwd?.(wt.path);
														setOpenMenu(null);
													}}
												>
													<span className="truncate">{wt.branch || wt.path.split("/").pop()}</span>
													{wt.path === activeCwd && <Check size={14} />}
												</button>
											))}
										</>
									)}
								</div>
							)}

							{/* Page Picker Popover */}
							{openMenu === "page" && (
								<div className="codex-popover-up" style={{ minWidth: 240 }}>
									<button
										type="button"
										className="codex-dropdown-item"
										onClick={() => {
											setOpenMenu(null);
											onOpenPage?.();
										}}
									>
										<span>+ Create New Page in Stage</span>
									</button>
									{pages.length > 0 && <div className="codex-dropdown-divider" />}
									{pages.map(pg => (
										<button
											key={pg.id}
											type="button"
											className="codex-dropdown-item"
											onClick={() => {
												setAttachments(prev => [
													...prev,
													{
														id: `page-${pg.id}`,
														name: pg.title,
														kind: "page",
													},
												]);
												onOpenPage?.(pg.id);
												setOpenMenu(null);
											}}
										>
											<span className="truncate">{pg.title}</span>
										</button>
									))}
								</div>
							)}
						</div>

						{/* 4. Right Cloud / ACP Status Icon */}
						<div className="codex-composer-tray-right" style={{ position: "relative" }}>
							<button
								type="button"
								className="codex-tray-btn"
								onClick={() => setOpenMenu(openMenu === "cloud" ? null : "cloud")}
								title={
									connected
										? `omp acp connected${acpPid ? ` (PID ${acpPid})` : ""} · 1M context`
										: "omp acp connection status"
								}
								aria-label="ACP connection status"
							>
								<Cloud size={16} />
							</button>

							{openMenu === "cloud" && (
								<div className="codex-popover-up" style={{ right: 0, left: "auto", minWidth: 265 }}>
									<div style={{ padding: "6px 10px", display: "flex", flexDirection: "column", gap: 6 }}>
										<div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
											<span style={{ fontWeight: 600, fontSize: 12.5 }}>Agent Client Protocol</span>
											<span
												style={{
													fontSize: 11,
													color: connected ? "#34d399" : "#f87171",
													fontWeight: 600,
												}}
											>
												{connected ? "Connected" : "Reconnecting"}
											</span>
										</div>
										<div style={{ fontSize: 12, color: "var(--color-text-tertiary)" }}>
											Process: <code>omp acp</code> {acpPid ? `(PID ${acpPid})` : ""}
										</div>
										<div style={{ fontSize: 12, color: "var(--color-text-tertiary)" }}>
											Context Window:{" "}
											{usage
												? `${Math.round(usage.contextUsed / 1000)}k / ${Math.round(usage.contextSize / 1000)}k`
												: "1,000k (1M)"}
										</div>
										{usage && usage.costUsd > 0 && (
											<div style={{ fontSize: 12, color: "var(--color-text-tertiary)" }}>
												Turn Cost: ${usage.costUsd.toFixed(4)}
											</div>
										)}
									</div>
								</div>
							)}
						</div>
					</div>
				</div>
			</div>

			{/* Full Access Confirmation Modal ("Turn on Full Access?") */}
			{showFullAccessModal && (
				<div className="codex-modal-backdrop" onClick={() => setShowFullAccessModal(false)}>
					<div
						className="codex-modal-dialog"
						role="dialog"
						aria-modal="true"
						aria-labelledby="full-access-title"
						onClick={e => e.stopPropagation()}
					>
						<div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 12 }}>
							<ShieldWarning size={24} style={{ color: "#f59e0b" }} />
							<h2 id="full-access-title" style={{ fontSize: 19, fontWeight: 600 }}>
								Turn on Full Access?
							</h2>
						</div>

						<p
							style={{ fontSize: 13.5, color: "var(--color-text-secondary)", lineHeight: 1.5, marginBottom: 14 }}
						>
							Codex / omp will be able to run commands, use the internet, and create and edit files anywhere on
							this computer without your permission. This includes:
						</p>

						<ul
							style={{
								paddingLeft: 18,
								fontSize: 13,
								color: "var(--color-text-default)",
								display: "flex",
								flexDirection: "column",
								gap: 8,
								marginBottom: 16,
							}}
						>
							<li>
								<strong>Files and folders:</strong> Read, create, modify, upload, or delete files anywhere on
								this computer.
							</li>
							<li>
								<strong>Terminal commands:</strong> Run commands, install software, and change system settings
								(shared resources protected by <code>omp-lease</code>).
							</li>
							<li>
								<strong>Internet and connected apps:</strong> Access websites, send data, and use enabled skills
								&amp; Chrome Relay profiles.
							</li>
						</ul>

						<div style={{ display: "flex", justifyContent: "flex-end", gap: 10 }}>
							<button
								type="button"
								onClick={() => setShowFullAccessModal(false)}
								style={{
									height: 36,
									padding: "0 16px",
									borderRadius: 10,
									background: "rgba(255,255,255,0.08)",
									color: "var(--color-text)",
									fontSize: 13,
									fontWeight: 500,
								}}
							>
								Cancel
							</button>
							<button
								type="button"
								onClick={() => {
									onSelectApprovalMode("yolo");
									setShowFullAccessModal(false);
								}}
								style={{
									height: 36,
									padding: "0 16px",
									borderRadius: 10,
									background: "#d97706",
									color: "#ffffff",
									fontSize: 13,
									fontWeight: 600,
									display: "inline-flex",
									alignItems: "center",
									gap: 6,
								}}
							>
								<ShieldWarning size={15} />
								<span>Confirm Full Access</span>
							</button>
						</div>
					</div>
				</div>
			)}
		</>
	);
};

export default Composer;
