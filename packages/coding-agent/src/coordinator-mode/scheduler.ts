// Modular Scheduler Sub-Package (`packages/coding-agent/src/coordinator-mode/scheduler.ts`)
// Session priority on the measured fast/slow CPU topology (cpufreq), with kernel readback

import * as fsSync from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { OmpCoordinatorSnapshot } from "./coordinator-engine";
import { executiveLeaders, loadCoordinatorProfile, profileRecipientMaxChars } from "./profile";
import { recordCoordinatorMetricEvent } from "./telemetry";
import { getTranslateModeState, type TranslateModeState } from "./translate";

export type SessionPriorityTier = "realtime" | "high" | "normal" | "low" | "background";

export interface HardwareTopologySpec {
	totalCores: number;
	pCores: number[];
	eCores: number[];
	uiShieldCores: number[];
	realtimeComputeCores: number[];
	/** Not detected by this module; empty. */
	gpuModel: string;
	/** Total system memory (`os.totalmem()`), GiB. */
	unifiedMemoryGb: number;
	/** `sysfs` when cpufreq max frequencies were read, `cpu-count` when only the CPU count is known. */
	source: "sysfs" | "cpu-count";
}

export interface SessionPriorityStatus {
	sessionId: string;
	pid: number;
	tier: SessionPriorityTier;
	cpuAffinityList: string;
	assignedCores: number[];
	uiShieldProtected: boolean;
	niceValue: number;
	ioClass: "realtime" | "best-effort-0" | "best-effort-4" | "best-effort-7" | "idle";
	preemptionWeight: number;
	/** No queueing model or measurement backs a wait or speedup figure; always null. */
	cobhamExpectedWaitMs: number | null;
	speedupVsFifo: number | null;
	appliedOsSyscalls: boolean;
	detail: string;
	updatedAtIso: string;
}

export interface RequestUrgencyClassification {
	urgencyClass: "realtime_interactive_blocking" | "high_focused_active" | "normal_task" | "background_batch";
	isInteractiveBlockingQuestion: boolean;
	isWindowFocused: boolean;
	recommendedTier: SessionPriorityTier;
	recommendedThinkingEffort: "minimal" | "low" | "medium" | "high";
	throttleOtherBackgroundSessions: boolean;
	detectedSessionAnomalies: string[];
	rationale: string;
}

export interface AutoPrioritizeResult {
	classification: RequestUrgencyClassification;
	activeSessionPriority: SessionPriorityStatus;
	throttledBackgroundSessions: SessionPriorityStatus[];
}

function formatCpuList(cores: readonly number[]): string {
	const sorted = [...cores].sort((x, y) => x - y);
	const parts: string[] = [];
	for (let i = 0; i < sorted.length; i++) {
		let j = i;
		while (j + 1 < sorted.length && sorted[j + 1] === sorted[j]! + 1) j++;
		parts.push(i === j ? `${sorted[i]}` : `${sorted[i]}-${sorted[j]}`);
		i = j;
	}
	return parts.join(",");
}

/**
 * Measures the CPU topology: fast cores are those whose `cpuinfo_max_freq` is within 95% of the
 * highest (the same rule as the native predictor's thread pinning). Homogeneous or unreadable
 * cpufreq → every online CPU is a fast core and there are no slow cores. Two fast cores are kept
 * free for the UI when at least six fast cores exist.
 */
export function detectCpuTopology(sysCpuRoot = "/sys/devices/system/cpu"): HardwareTopologySpec {
	const freqs: Array<{ cpu: number; freq: number }> = [];
	let entries: string[] = [];
	try {
		entries = fsSync.readdirSync(sysCpuRoot).filter(name => /^cpu\d+$/.test(name));
	} catch {
		entries = [];
	}
	for (const name of entries) {
		const cpu = Number(name.slice(3));
		try {
			if (fsSync.readFileSync(path.join(sysCpuRoot, name, "online"), "utf8").trim() === "0") continue;
		} catch {
			// cpu0 often has no `online` file: it is always online.
		}
		try {
			const freq = Number(
				fsSync.readFileSync(path.join(sysCpuRoot, name, "cpufreq", "cpuinfo_max_freq"), "utf8").trim(),
			);
			if (Number.isFinite(freq) && freq > 0) freqs.push({ cpu, freq });
		} catch {
			// No cpufreq for this CPU.
		}
	}
	const unifiedMemoryGb = Math.round(os.totalmem() / 1024 ** 3);
	let pCores: number[];
	let eCores: number[];
	let source: HardwareTopologySpec["source"];
	if (freqs.length > 0) {
		const max = Math.max(...freqs.map(f => f.freq));
		const threshold = Math.floor((max * 95) / 100);
		pCores = freqs.filter(f => f.freq >= threshold).map(f => f.cpu);
		eCores = freqs.filter(f => f.freq < threshold).map(f => f.cpu);
		source = "sysfs";
	} else {
		pCores = Array.from({ length: Math.max(1, os.cpus().length) }, (_, i) => i);
		eCores = [];
		source = "cpu-count";
	}
	pCores.sort((x, y) => x - y);
	eCores.sort((x, y) => x - y);
	const uiShieldCores = pCores.length >= 6 ? pCores.slice(0, 2) : [];
	const realtimeComputeCores = pCores.filter(c => !uiShieldCores.includes(c));
	return {
		totalCores: pCores.length + eCores.length,
		pCores,
		eCores,
		uiShieldCores,
		realtimeComputeCores,
		gpuModel: "",
		unifiedMemoryGb,
		source,
	};
}

/** @deprecated Measures the actual machine; kept for existing callers. */
export const detectArmv9HardwareTopology = detectCpuTopology;

type PriorityTierSpec = {
	cpuAffinityList: string;
	assignedCores: readonly number[];
	uiShieldProtected: boolean;
	niceValue: number;
	ioClass: SessionPriorityStatus["ioClass"];
	preemptionWeight: number;
	cobhamExpectedWaitMs: null;
	speedupVsFifo: null;
	detail: string;
};

/** Tier → CPU set derived from a measured topology. Negative nice is requested, never applied (no CAP_SYS_NICE). */
export function buildPriorityTierSpecs(topology: HardwareTopologySpec): Record<SessionPriorityTier, PriorityTierSpec> {
	const shield = new Set(topology.uiShieldCores);
	const all = [...topology.pCores, ...topology.eCores].sort((x, y) => x - y);
	const fastCompute = topology.realtimeComputeCores.length > 0 ? topology.realtimeComputeCores : topology.pCores;
	const slow = topology.eCores.length > 0 ? topology.eCores : all;
	const normal = all.filter(c => !shield.has(c));
	const low = [...new Set([...topology.eCores, ...fastCompute.slice(0, Math.ceil(fastCompute.length / 3))])].sort(
		(x, y) => x - y,
	);
	const shieldNote = shield.size > 0 ? ` · UI cores [${formatCpuList([...shield])}] kept free` : "";
	const make = (
		cores: readonly number[],
		label: string,
		niceValue: number,
		ioClass: SessionPriorityStatus["ioClass"],
		preemptionWeight: number,
	): PriorityTierSpec => {
		const list = formatCpuList(cores);
		const niceNote = niceValue < 0 ? ` · nice ${niceValue} requested, not applied` : ` · nice ${niceValue}`;
		return {
			cpuAffinityList: list,
			assignedCores: cores,
			uiShieldProtected: cores.every(c => !shield.has(c)) && shield.size > 0,
			niceValue,
			ioClass,
			preemptionWeight,
			cobhamExpectedWaitMs: null,
			speedupVsFifo: null,
			detail: `${cores.length}x ${label} (${list})${shieldNote}${niceNote} · measured from ${topology.source}`,
		};
	};
	return {
		realtime: make(fastCompute, "fast cores", -10, "realtime", 1000),
		high: make(fastCompute, "fast cores", -5, "best-effort-0", 100),
		normal: make(normal, "cores", 0, "best-effort-4", 10),
		low: make(
			low.length > 0 ? low : slow,
			topology.eCores.length > 0 ? "slow + some fast cores" : "cores",
			10,
			"best-effort-7",
			2,
		),
		background: make(slow, topology.eCores.length > 0 ? "slow cores" : "cores", 19, "idle", 1),
	};
}

export const PRIORITY_TIER_SPECS: Readonly<Record<SessionPriorityTier, PriorityTierSpec>> =
	buildPriorityTierSpecs(detectCpuTopology());

const sessionPriorityRegistry = new Map<string, SessionPriorityStatus>();
let defaultSessionPriorityTier: SessionPriorityTier = "normal";

export function normalizeSessionPriorityTier(raw?: string): SessionPriorityTier {
	const lower = (raw ?? "").trim().toLowerCase();
	if (lower === "realtime" || lower === "rt" || lower === "p0" || lower === "ultra") return "realtime";
	if (lower === "high" || lower === "fast" || lower === "p1") return "high";
	if (lower === "low" || lower === "p2") return "low";
	if (lower === "background" || lower === "bg" || lower === "idle" || lower === "ecore" || lower === "e-core") {
		return "background";
	}
	return "normal";
}

export function readLinuxKernelScheduleReadback(pid: number): {
	actualCpuAffinityList: string | null;
	actualKernelNice: number | null;
} {
	if (process.platform !== "linux" || !Number.isInteger(pid) || pid <= 0) {
		return { actualCpuAffinityList: null, actualKernelNice: null };
	}
	let actualCpuAffinityList: string | null = null;
	let actualKernelNice: number | null = null;
	try {
		const statusText = fsSync.readFileSync(`/proc/${pid}/status`, "utf8");
		const match = /^Cpus_allowed_list:\s*(\S+)/m.exec(statusText);
		if (match?.[1]) {
			actualCpuAffinityList = match[1].trim();
		}
	} catch {
		// Process may have exited
	}
	try {
		const statText = fsSync.readFileSync(`/proc/${pid}/stat`, "utf8");
		const closeParen = statText.lastIndexOf(")");
		if (closeParen > 0) {
			const fields = statText
				.slice(closeParen + 1)
				.trim()
				.split(/\s+/);
			const niceNum = Number(fields[16]);
			if (Number.isFinite(niceNum)) {
				actualKernelNice = niceNum;
			}
		}
	} catch {
		// Ignore
	}
	return { actualCpuAffinityList, actualKernelNice };
}

function spawnAsyncOsPriorityAdjustment(pid: number, cpuAffinityList: string, niceValue: number): boolean {
	if (process.platform !== "linux" || !Number.isInteger(pid) || pid <= 0) {
		return false;
	}
	try {
		const tasksetProc = Bun.spawn(["taskset", "-acp", cpuAffinityList, String(pid)], {
			stdout: "ignore",
			stderr: "ignore",
		});
		void tasksetProc.exited.catch(() => {});
		if (niceValue > 0) {
			const reniceProc = Bun.spawn(["renice", "-n", String(niceValue), "-p", String(pid)], {
				stdout: "ignore",
				stderr: "ignore",
			});
			void reniceProc.exited.catch(() => {});
		}
		return true;
	} catch {
		return false;
	}
}

export function setSessionPriority(params: {
	tier: SessionPriorityTier;
	pid?: number;
	sessionId?: string;
	applyOs?: boolean;
}): SessionPriorityStatus {
	const tier = normalizeSessionPriorityTier(params.tier);
	const spec = PRIORITY_TIER_SPECS[tier];
	const sessionId = params.sessionId?.trim() || "default";
	const pid =
		typeof params.pid === "number" && Number.isInteger(params.pid) && params.pid > 0 ? params.pid : process.pid;
	const shouldApplyOs = params.applyOs !== false;
	const appliedOsSyscalls = shouldApplyOs
		? spawnAsyncOsPriorityAdjustment(pid, spec.cpuAffinityList, spec.niceValue)
		: false;

	const status: SessionPriorityStatus = {
		sessionId,
		pid,
		tier,
		cpuAffinityList: spec.cpuAffinityList,
		assignedCores: [...spec.assignedCores],
		uiShieldProtected: spec.uiShieldProtected,
		niceValue: spec.niceValue,
		ioClass: spec.ioClass,
		preemptionWeight: spec.preemptionWeight,
		cobhamExpectedWaitMs: spec.cobhamExpectedWaitMs,
		speedupVsFifo: spec.speedupVsFifo,
		appliedOsSyscalls,
		detail: spec.detail,
		updatedAtIso: new Date().toISOString(),
	};

	sessionPriorityRegistry.set(sessionId, status);
	if (sessionId === "default") {
		defaultSessionPriorityTier = tier;
	}
	recordCoordinatorMetricEvent({
		kind: "priority_boost",
		tier,
	});
	return status;
}

export function getSessionPriorityStatus(sessionId?: string): SessionPriorityStatus {
	const key = sessionId?.trim() || "default";
	const existing = sessionPriorityRegistry.get(key);
	if (existing) return existing;
	const spec = PRIORITY_TIER_SPECS[defaultSessionPriorityTier];
	const fallback: SessionPriorityStatus = {
		sessionId: key,
		pid: process.pid,
		tier: defaultSessionPriorityTier,
		cpuAffinityList: spec.cpuAffinityList,
		assignedCores: [...spec.assignedCores],
		uiShieldProtected: spec.uiShieldProtected,
		niceValue: spec.niceValue,
		ioClass: spec.ioClass,
		preemptionWeight: spec.preemptionWeight,
		cobhamExpectedWaitMs: spec.cobhamExpectedWaitMs,
		speedupVsFifo: spec.speedupVsFifo,
		appliedOsSyscalls: false,
		detail: spec.detail,
		updatedAtIso: new Date().toISOString(),
	};
	sessionPriorityRegistry.set(key, fallback);
	return fallback;
}

const INTERACTIVE_BLOCKING_RE =
	/(?:\?|как\s+|почему\s+|зачем\s+|где\s+|когда\s+|научи|не\s+делай\s+сам|подскажи|объясни|быстро|срочно|\bp0\b|\bp1\b|блокер|кто\s+жд[её]т|how\s+to\b|how\s+do\s+i\b|why\s+is\b|what\s+is\b|teach\s+me\b|don'?t\s+do\s+it\s+yourself)/i;

const QUICK_HOWTO_NO_ACTION_RE =
	/(?:не\s+делай\s+сам|научи|только\s+объясни|просто\s+скажи|как\s+в\s+\S+\s+сделать|teach\s+me|don'?t\s+do\s+it\s+yourself|just\s+tell\s+me)/i;

export function classifyRequestUrgencyAndBlocking(input: {
	prompt: string;
	isWindowFocused?: boolean;
	isBackgroundJob?: boolean;
	hasActiveSubagents?: boolean;
	recentErrorLogs?: string[];
}): RequestUrgencyClassification {
	const cleanPrompt = (input.prompt ?? "").replace(/^\[IMPORTANT:[^\]]*\]\s*/i, "").trim();
	const isWindowFocused = input.isWindowFocused !== false;
	const isShortDirectQuery = cleanPrompt.length > 0 && cleanPrompt.length <= 240;
	const matchesInteractivePattern = INTERACTIVE_BLOCKING_RE.test(cleanPrompt);
	const isQuickHowTo = QUICK_HOWTO_NO_ACTION_RE.test(cleanPrompt) || (isShortDirectQuery && cleanPrompt.includes("?"));
	const isInteractiveBlockingQuestion = !input.isBackgroundJob && (matchesInteractivePattern || isShortDirectQuery);

	const detectedSessionAnomalies: string[] = [];
	for (const log of input.recentErrorLogs ?? []) {
		if (/Command timed out after/i.test(log) || /\bbg_\d+\b.*timed out/i.test(log)) {
			detectedSessionAnomalies.push("background_command_timeout_bg_job");
		}
		if (/OAuth\s+требует\s+обновления|re-authenticate|token expired/i.test(log)) {
			detectedSessionAnomalies.push("oauth_token_refresh_needed");
		}
		if (/53s|slow_t0_turn|>[1-9]\d+s/i.test(log)) {
			detectedSessionAnomalies.push("excessive_t0_thinking_latency");
		}
	}

	let urgencyClass: RequestUrgencyClassification["urgencyClass"];
	let recommendedTier: SessionPriorityTier;
	if (input.isBackgroundJob) {
		urgencyClass = "background_batch";
		recommendedTier = "background";
	} else if (isInteractiveBlockingQuestion && isWindowFocused) {
		urgencyClass = "realtime_interactive_blocking";
		recommendedTier = "realtime";
	} else if (isWindowFocused) {
		urgencyClass = "high_focused_active";
		recommendedTier = "high";
	} else {
		urgencyClass = "normal_task";
		recommendedTier = "normal";
	}

	const recommendedThinkingEffort: RequestUrgencyClassification["recommendedThinkingEffort"] = isQuickHowTo
		? "low"
		: isInteractiveBlockingQuestion && cleanPrompt.length <= 160
			? "low"
			: recommendedTier === "realtime"
				? "medium"
				: "high";

	const throttleOtherBackgroundSessions = recommendedTier === "realtime" || recommendedTier === "high";

	return {
		urgencyClass,
		isInteractiveBlockingQuestion,
		isWindowFocused,
		recommendedTier,
		recommendedThinkingEffort,
		throttleOtherBackgroundSessions,
		detectedSessionAnomalies,
		rationale:
			recommendedTier === "realtime"
				? `Focused interactive blocking question detected: pinned to ${PRIORITY_TIER_SPECS.realtime.detail}; low thinking effort; background workers on ${PRIORITY_TIER_SPECS.background.cpuAffinityList}.`
				: `Classified as ${urgencyClass} -> tier=${recommendedTier}.`,
	};
}

export function autoPrioritizeInteractiveTurn(input: {
	prompt: string;
	sessionId?: string;
	pid?: number;
	isWindowFocused?: boolean;
	backgroundWorkerPids?: number[];
	recentErrorLogs?: string[];
	applyOs?: boolean;
}): AutoPrioritizeResult {
	const classification = classifyRequestUrgencyAndBlocking({
		prompt: input.prompt,
		isWindowFocused: input.isWindowFocused,
		recentErrorLogs: input.recentErrorLogs,
	});
	const activeSessionPriority = setSessionPriority({
		tier: classification.recommendedTier,
		sessionId: input.sessionId ?? "default",
		pid: input.pid,
		applyOs: input.applyOs,
	});
	const throttledBackgroundSessions: SessionPriorityStatus[] = [];
	if (classification.throttleOtherBackgroundSessions && Array.isArray(input.backgroundWorkerPids)) {
		for (const bgPid of input.backgroundWorkerPids) {
			if (Number.isInteger(bgPid) && bgPid > 0 && bgPid !== activeSessionPriority.pid) {
				throttledBackgroundSessions.push(
					setSessionPriority({
						tier: "background",
						sessionId: `bg-worker-${bgPid}`,
						pid: bgPid,
						applyOs: input.applyOs,
					}),
				);
			}
		}
	}
	return {
		classification,
		activeSessionPriority,
		throttledBackgroundSessions,
	};
}

export class RealtimeSessionScheduler {
	static detectTopology = detectArmv9HardwareTopology;
	static setSessionPriority = setSessionPriority;
	static getSessionPriorityStatus = getSessionPriorityStatus;
	static classifyRequestUrgencyAndBlocking = classifyRequestUrgencyAndBlocking;
	static autoPrioritizeInteractiveTurn = autoPrioritizeInteractiveTurn;

	detectTopology(): HardwareTopologySpec {
		return detectArmv9HardwareTopology();
	}

	setSessionPriority(params: {
		tier: SessionPriorityTier;
		pid?: number;
		sessionId?: string;
		applyOs?: boolean;
	}): SessionPriorityStatus {
		return setSessionPriority(params);
	}

	getSessionPriorityStatus(sessionId?: string): SessionPriorityStatus {
		return getSessionPriorityStatus(sessionId);
	}

	classifyRequestUrgencyAndBlocking(input: {
		prompt: string;
		isWindowFocused?: boolean;
		isBackgroundJob?: boolean;
		hasActiveSubagents?: boolean;
		recentErrorLogs?: string[];
	}): RequestUrgencyClassification {
		return classifyRequestUrgencyAndBlocking(input);
	}

	autoPrioritizeInteractiveTurn(input: {
		prompt: string;
		sessionId?: string;
		pid?: number;
		isWindowFocused?: boolean;
		backgroundWorkerPids?: number[];
		recentErrorLogs?: string[];
		applyOs?: boolean;
	}): AutoPrioritizeResult {
		return autoPrioritizeInteractiveTurn(input);
	}
}

export interface ActiveQuestionBannerInput {
	activePrompt?: string;
	isStreaming?: boolean;
	currentPhase?: string;
	sessionPriority?: SessionPriorityTier;
	snapshot?: OmpCoordinatorSnapshot;
	translateMode?: TranslateModeState;
	questionIndex?: number;
	totalQuestions?: number;
}

export interface ActiveQuestionBannerResult {
	visible: boolean;
	headline: string;
	questionPreview: string;
	decisionBadge: string;
	priorityBadge: string;
	collapsedExtraLines: number;
	ansiLine: string;
	plainLine: string;
}

export function formatActiveQuestionBanner(input: ActiveQuestionBannerInput): ActiveQuestionBannerResult {
	const rawPrompt = (input.activePrompt ?? "").trim();
	const strippedLines = rawPrompt
		.split(/\r?\n/)
		.map(l => l.trim())
		.filter(
			line =>
				line.length > 0 &&
				!line.startsWith("[IMPORTANT:") &&
				!line.startsWith("# Предвычисленный срез") &&
				!line.startsWith("# Обязательный шаг") &&
				line !== "---",
		);

	const firstLine = strippedLines[0] ?? "";
	const collapsedExtraLines = Math.max(0, strippedLines.length - 1);
	const maxPreviewChars = 96;
	const truncatedQuestion =
		firstLine.length > maxPreviewChars ? `${firstLine.slice(0, maxPreviewChars - 1).trimEnd()}…` : firstLine;
	const extraSuffix = collapsedExtraLines > 0 ? ` (+${collapsedExtraLines} lines)` : "";
	const questionPreview = truncatedQuestion
		? `${truncatedQuestion}${extraSuffix}`
		: "Ожидание вопроса / выбора решения";

	const topCard = input.snapshot?.topDecisionCard;
	const rawDecisionTitle = topCard?.title ?? "нет открытых решений";
	const shortDecisionTitle =
		rawDecisionTitle.length > 42 ? `${rawDecisionTitle.slice(0, 41).trimEnd()}…` : rawDecisionTitle;
	const decisionPriority = topCard?.priority ?? "P0";
	const decisionBadge = `🧭 Решение #1 [${decisionPriority}]: ${shortDecisionTitle}`;

	const tier = input.sessionPriority ?? getSessionPriorityStatus().tier;
	const priorityBadge =
		tier === "realtime"
			? "⚡ RT"
			: tier === "high"
				? "⚡ HIGH"
				: tier === "background"
					? "E-CORE BG"
					: tier === "low"
						? "LOW"
						: "NORM";
	const phaseBadge = input.isStreaming ? (input.currentPhase ? ` · ⏳ ${input.currentPhase}` : " · ⏳ Streaming") : "";
	const trState = input.translateMode ?? getTranslateModeState();
	const trBadgePlain = trState.enabled ? ` · 🌐 TR:${trState.targetLang.toUpperCase()}` : "";
	const trBadgeAnsi = trState.enabled
		? ` \x1b[2m·\x1b[0m \x1b[38;2;56;189;248m🌐 TR:${trState.targetLang.toUpperCase()}\x1b[0m`
		: "";

	const qIdxLabel =
		typeof input.questionIndex === "number" && typeof input.totalQuestions === "number" && input.totalQuestions > 0
			? ` [${input.questionIndex}/${input.totalQuestions}]`
			: "";
	const plainLine = `┃ 💬 Вопрос${qIdxLabel}: ${questionPreview} · ${decisionBadge} · [${priorityBadge}]${trBadgePlain}${phaseBadge}`;
	const ansiLine = `\x1b[38;2;51;156;255m┃\x1b[0m \x1b[1m💬 Вопрос${qIdxLabel}:\x1b[0m ${questionPreview} \x1b[2m·\x1b[0m \x1b[38;2;52;211;153m${decisionBadge}\x1b[0m \x1b[2m·\x1b[0m \x1b[38;2;251;191;36m[${priorityBadge}]\x1b[0m${trBadgeAnsi}${phaseBadge}`;
	return {
		visible: true,
		headline: questionPreview,
		questionPreview,
		decisionBadge,
		priorityBadge,
		collapsedExtraLines,
		ansiLine,
		plainLine,
	};
}

export type CoordinatorSituationKind =
	| "p0_incident"
	| "ceo_sla_urgent"
	| "colleague_blocked_24h"
	| "stale_e23_source"
	| "high_constraint_k6"
	| "sequential_s08"
	| "uncertain_bottleneck_p045"
	| "outbound_slop_risk";

export interface ProactiveSituationResolution {
	situation: CoordinatorSituationKind;
	methodId: string;
	methodTitle: string;
	priorityTier: SessionPriorityTier;
	targetLatencySec: number;
	uiFrameBudgetMs: number;
	deadlineMissed: null;
	uiInterference: null;
	requiresHumanApproval: true;
	sendAuthorized: false;
	rationale: string;
	actions: string[];
}

const SITUATION_SPECS: Readonly<Record<CoordinatorSituationKind, ProactiveSituationResolution>> = {
	p0_incident: {
		situation: "p0_incident",
		methodId: "TWO_STAGE_FAST_ACK_AND_REALTIME_PCORE",
		methodTitle: "Proposed Two-Stage Ack + P-Core Realtime Pinning (7-9,15-19)",
		priorityTier: "realtime",
		targetLatencySec: 30,
		uiFrameBudgetMs: 1.8,
		deadlineMissed: null,
		uiInterference: null,
		requiresHumanApproval: true,
		sendAuthorized: false,
		rationale:
			"P0 incident response plan: prepare acknowledgment and propose parallel source verification; timing and execution are not observed by this catalog.",
		actions: [
			"Pin interactive session to P-Cores 7-9,15-19 (nice -10) while reserving UI shield [5,6]",
			"Prepare a non-promissory acknowledgment for review before any Chrome Relay action",
			"Launch Stage-2 background DAG on E-Cores 0-4,10-14",
		],
	},
	ceo_sla_urgent: {
		situation: "ceo_sla_urgent",
		methodId: "WHITTLE_HAZARD_PRIORITY_AND_TWO_STAGE_ACK",
		methodTitle: "Generalized cμ + Whittle SLA Hazard Top Slot + Proposed Two-Stage Ack",
		priorityTier: "realtime",
		targetLatencySec: 45,
		uiFrameBudgetMs: 1.85,
		deadlineMissed: null,
		uiInterference: null,
		requiresHumanApproval: true,
		sendAuthorized: false,
		// Filled per call from the coordinator profile's executive leaders (see ceoSlaRationale).
		rationale: "",
		actions: [
			"Rank #1 via Whittle SLA hazard index",
			"Enforce recipient own-hand ceiling and 6-Gate Anti-Slop check",
			"Stage Option A/B in Chrome Relay :20000 for 1-click user confirmation",
		],
	},
	colleague_blocked_24h: {
		situation: "colleague_blocked_24h",
		methodId: "UNBLOCK_VIA_TEAM_LEAD_AND_FAST_ACK",
		methodTitle: "Proposed Two-Stage Ack + Lead-Hierarchy Unblock Packet",
		priorityTier: "high",
		targetLatencySec: 50,
		uiFrameBudgetMs: 1.9,
		deadlineMissed: null,
		uiInterference: null,
		requiresHumanApproval: true,
		sendAuthorized: false,
		rationale:
			"Colleague waiting >24h receives immediate factual update while task routing strictly respects team lead ownership (G6 invariant).",
		actions: [
			"Verify current blocker in Jira/GitLab/Slack archive + live delta",
			"Route assignment/unblock through owning team lead (G6 pass)",
			"Stage concise own-hand reply for user approval",
		],
	},
	stale_e23_source: {
		situation: "stale_e23_source",
		methodId: "LIVE_OWNING_SYSTEM_DELTA_READ_60M",
		methodTitle: "Live Owning-System Delta-Read (<60m) + E-23 Quarantine Clear",
		priorityTier: "background",
		targetLatencySec: 40,
		uiFrameBudgetMs: 1.75,
		deadlineMissed: null,
		uiInterference: null,
		requiresHumanApproval: true,
		sendAuthorized: false,
		rationale:
			"Sources older than 60m are quarantined by G3 (E-23) and refreshed on E-Cores (0-4,10-14) from the live system of record before any outward number leaves.",
		actions: [
			"Block unverified stale numbers via Gate G3_LIVE_PROVENANCE_60M",
			"Run background E-Core delta fetch against Jira/Slack/Gmail/Mimir",
			"Run style lint after refresh; semantic verification requires independent source evidence",
		],
	},
	high_constraint_k6: {
		situation: "high_constraint_k6",
		methodId: "RSBD_FPC_HOARE_LAMPORT_PRECONDITION",
		methodTitle: "RSBD-FPC Hoare-Lamport Precondition Decomposition (k > 6)",
		priorityTier: "high",
		targetLatencySec: 25,
		uiFrameBudgetMs: 1.9,
		deadlineMissed: null,
		uiInterference: null,
		requiresHumanApproval: true,
		sendAuthorized: false,
		rationale:
			"Multi-constraint tasks (k > 6) decompose into Hoare-Lamport precondition/postcondition contracts verified by deterministic solvers (f=0).",
		actions: [
			"Extract k > 6 invariants into explicit precondition/postcondition gates",
			"Verify each constraint deterministically with f=0 provenance",
			"Synthesize single verified A/B/C decision card",
		],
	},
	sequential_s08: {
		situation: "sequential_s08",
		methodId: "SINGLE_AGENT_SAS_KIM_45_LAW",
		methodTitle: "Single-Agent SAS Execution (Kim et al. 45% Coordination Tax Law, s > 0.8)",
		priorityTier: "high",
		targetLatencySec: 15,
		uiFrameBudgetMs: 1.8,
		deadlineMissed: null,
		uiInterference: null,
		requiresHumanApproval: true,
		sendAuthorized: false,
		rationale:
			"Highly sequential tasks (s > 0.8) bypass multi-agent fan-out overhead per Kim et al. (2025) and execute inline on dedicated P-Cores.",
		actions: [
			"Detect sequential dependency ratio s > 0.8",
			"Bypass subagent fan-out tax and execute single-agent SAS on P-Cores 7-9,15-19",
			"Return immediate verified output",
		],
	},
	uncertain_bottleneck_p045: {
		situation: "uncertain_bottleneck_p045",
		methodId: "SET_BASED_OR_PROBES_DEPENDS_ANY_ECORE",
		methodTitle: "Set-Based OR Probes (?ProbeA/?ProbeB, dependsOnMode: 'any') + E-Core Offload",
		priorityTier: "background",
		targetLatencySec: 35,
		uiFrameBudgetMs: 1.8,
		deadlineMissed: null,
		uiInterference: null,
		requiresHumanApproval: true,
		sendAuthorized: false,
		rationale:
			"Low prior certainty (p < 0.45) launches parallel Set-Based OR probes on E-Cores (0-4,10-14) with first-pass short-circuiting.",
		actions: [
			"Spawn parallel ?ProbeA / ?ProbeB candidates on E-Cores 0-4,10-14",
			"Short-circuit downstream join via dependsOnMode: 'any' on first verified winner",
			"Update Empirical Bernstein credal interval",
		],
	},
	outbound_slop_risk: {
		situation: "outbound_slop_risk",
		methodId: "SIX_GATE_ANTI_SLOP_DETERMINISTIC_REPAIR",
		methodTitle: "6-Gate Pragmatic Anti-Slop Verifier & Deterministic Own-Hand Repair",
		priorityTier: "realtime",
		targetLatencySec: 1,
		uiFrameBudgetMs: 1.5,
		deadlineMissed: null,
		uiInterference: null,
		requiresHumanApproval: true,
		sendAuthorized: false,
		rationale:
			"Every outbound draft passes G1-G6 (answer-first, recipient length ceiling, <60m provenance, zero AI leak, zero hedge-contrast, lead hierarchy) with requiresHumanApproval=true.",
		actions: [
			"Run verifyOutwardText6Gate across G1..G6",
			"Apply deterministic repairOutwardDraft to strip AI tells and enforce recipient ceiling",
			"Hold at Send Guard with requiresHumanApproval=true, sendAuthorized=false",
		],
	},
};

export const ALL_COORDINATOR_SITUATIONS: readonly CoordinatorSituationKind[] = [
	"p0_incident",
	"ceo_sla_urgent",
	"colleague_blocked_24h",
	"stale_e23_source",
	"high_constraint_k6",
	"sequential_s08",
	"uncertain_bottleneck_p045",
	"outbound_slop_risk",
];

/** CEO/founder SLA rationale naming the profile's executive leaders and their reply ceilings. */
function ceoSlaRationale(): string {
	const profile = loadCoordinatorProfile();
	const ceilings = executiveLeaders(profile).map(l => {
		const maxChars = profileRecipientMaxChars(profile, l.key) ?? profileRecipientMaxChars(profile, "default") ?? 240;
		return `${l.key} <= ${maxChars} chars`;
	});
	const suffix = ceilings.length > 0 ? ` (${ceilings.join(", ")})` : "";
	return `CEO/Founder SLA (tau_sla <= 120m) triggers exponential hazard boost and enforces own-hand ceiling${suffix}.`;
}

export function evaluateProactiveSituationMethod(situation: CoordinatorSituationKind): ProactiveSituationResolution {
	const spec = SITUATION_SPECS[situation] ?? SITUATION_SPECS.p0_incident;
	return spec.situation === "ceo_sla_urgent" ? { ...spec, rationale: ceoSlaRationale() } : spec;
}

export function verifyAllCoordinatorSituations(): {
	definitionsComplete: boolean;
	allPassed: null;
	totalSituations: number;
	missedDeadlines: null;
	uiInterferenceEvents: null;
	results: ProactiveSituationResolution[];
} {
	const results = ALL_COORDINATOR_SITUATIONS.map(s => evaluateProactiveSituationMethod(s));
	return {
		definitionsComplete: results.length === ALL_COORDINATOR_SITUATIONS.length,
		allPassed: null,
		totalSituations: results.length,
		missedDeadlines: null,
		uiInterferenceEvents: null,
		results,
	};
}
