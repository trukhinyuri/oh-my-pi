import * as fsSync from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import {
	acquireFocusContextLock,
	type ConfirmDotsIndicator,
	checkCanSwitchVisibleAppContext,
	checkOutwardSendCompletion,
	type FocusContextLockState,
	getFocusContextLockState,
	hashOutwardDraft,
	type OutwardSendCompletionState,
	releaseFocusContextLock,
	TripleConfirmAndUndoGate,
	type TripleConfirmAndUndoSnapshot,
	type TripleConfirmGateSnapshot,
} from "./focus-lock";
import {
	type ConcernDimensionAnalysis,
	type ConcernEvaluationReport,
	computeRealtimeDraftOutcomeProbabilities,
	computeWilsonScoreInterval95,
	type DraftOutcomeProbabilities,
	evaluateDraftConcernAllSides,
	type ReplyVariantsForecastReport,
	type SimulatedVariantOutcome,
	simulateReplyVariantsOutcomeForecast,
} from "./forecast";
import { computeCoordinatorCalibration } from "./outcome-calibration";
import {
	type CoordinatorProfile,
	type CoordinatorRecipientProfile,
	DEFAULT_COORDINATOR_PROFILE,
	executiveLeaders,
	isExecutiveRecipient,
	leaderByCommand,
	loadCoordinatorProfile,
	resolveCoordinatorRelay,
	routeBriefTitle,
} from "./profile";
import {
	type ActiveQuestionBannerInput,
	type ActiveQuestionBannerResult,
	ALL_COORDINATOR_SITUATIONS,
	type AutoPrioritizeResult,
	autoPrioritizeInteractiveTurn,
	type CoordinatorSituationKind,
	classifyRequestUrgencyAndBlocking,
	detectArmv9HardwareTopology,
	evaluateProactiveSituationMethod,
	formatActiveQuestionBanner,
	getSessionPriorityStatus,
	type HardwareTopologySpec,
	normalizeSessionPriorityTier,
	type ProactiveSituationResolution,
	RealtimeSessionScheduler,
	type RequestUrgencyClassification,
	readLinuxKernelScheduleReadback,
	type SessionPriorityStatus,
	type SessionPriorityTier,
	setSessionPriority,
	verifyAllCoordinatorSituations,
} from "./scheduler";
import {
	type CoordinatorMetricEventInput,
	type CoordinatorMetricEventKind,
	type CoordinatorProductTelemetry,
	formatCoordinatorMetricsMarkdown,
	getCoordinatorProductMetrics,
	recordCoordinatorMetricEvent,
	startProactiveCoordinatorPrefetch,
} from "./telemetry";
import {
	appendTeleprompterUtterance,
	consumePendingTranslateGhostSuggestion,
	detectLanguageDirection,
	fastTranslateInstant,
	formatTeleprompterWidgetLines,
	getPendingTranslateGhostSuggestion,
	getTeleprompterState,
	getTranslateModeState,
	type ParsedTranslateCommand,
	parseAndExecuteTranslateCommand,
	SUPPORTED_TRANSLATE_LANGUAGES,
	setPendingTranslateGhostSuggestion,
	setTeleprompterState,
	setTranslateModeState,
	type TeleprompterState,
	type TeleprompterUtteranceEntry,
	type TranslateLanguageOption,
	type TranslateModeState,
	type TranslateTargetLang,
	transformInputIfTranslateModeActive,
} from "./translate";

export {
	type ActiveQuestionBannerInput,
	type ActiveQuestionBannerResult,
	ALL_COORDINATOR_SITUATIONS,
	type AutoPrioritizeResult,
	acquireFocusContextLock,
	autoPrioritizeInteractiveTurn,
	type ConfirmDotsIndicator,
	type ConcernDimensionAnalysis,
	type ConcernEvaluationReport,
	type CoordinatorMetricEventInput,
	type CoordinatorMetricEventKind,
	type CoordinatorProductTelemetry,
	type CoordinatorSituationKind,
	checkCanSwitchVisibleAppContext,
	checkOutwardSendCompletion,
	classifyRequestUrgencyAndBlocking,
	computeRealtimeDraftOutcomeProbabilities,
	computeWilsonScoreInterval95,
	appendTeleprompterUtterance,
	consumePendingTranslateGhostSuggestion,
	type DraftOutcomeProbabilities,
	detectArmv9HardwareTopology,
	detectLanguageDirection,
	evaluateDraftConcernAllSides,
	evaluateProactiveSituationMethod,
	type FocusContextLockState,
	fastTranslateInstant,
	formatActiveQuestionBanner,
	formatCoordinatorMetricsMarkdown,
	formatTeleprompterWidgetLines,
	getCoordinatorProductMetrics,
	getFocusContextLockState,
	getPendingTranslateGhostSuggestion,
	getSessionPriorityStatus,
	getTeleprompterState,
	getTranslateModeState,
	type HardwareTopologySpec,
	normalizeSessionPriorityTier,
	type OutwardSendCompletionState,
	type ParsedTranslateCommand,
	type ProactiveSituationResolution,
	parseAndExecuteTranslateCommand,
	RealtimeSessionScheduler,
	type ReplyVariantsForecastReport,
	type RequestUrgencyClassification,
	readLinuxKernelScheduleReadback,
	recordCoordinatorMetricEvent,
	releaseFocusContextLock,
	type SessionPriorityStatus,
	type SessionPriorityTier,
	type SimulatedVariantOutcome,
	SUPPORTED_TRANSLATE_LANGUAGES,
	setPendingTranslateGhostSuggestion,
	setSessionPriority,
	setTeleprompterState,
	setTranslateModeState,
	simulateReplyVariantsOutcomeForecast,
	startProactiveCoordinatorPrefetch,
	type TeleprompterState,
	type TeleprompterUtteranceEntry,
	TripleConfirmAndUndoGate,
	type TripleConfirmAndUndoSnapshot,
	type TripleConfirmGateSnapshot,
	type TranslateLanguageOption,
	type TranslateModeState,
	type TranslateTargetLang,
	transformInputIfTranslateModeActive,
	verifyAllCoordinatorSituations,
};

export type CoordinatorDomain = "work" | "career" | "finance" | "personal" | "family" | "all";

export type AntiSlopGateId =
	| "G1_ANSWER_FIRST"
	| "G2_RECIPIENT_LENGTH_CEILING"
	| "G3_LIVE_PROVENANCE_60M"
	| "G4_ZERO_AI_OR_JARGON_LEAK"
	| "G5_ZERO_HEDGE_CONTRAST"
	| "G6_LEAD_HIERARCHY_INVARIANT";

export interface AntiSlopGateResult {
	id: AntiSlopGateId;
	passed: boolean;
	reason: string;
	details?: string;
}

export interface VerifyOutwardTextInput {
	text: string;
	recipient?: string;
	channel?: "slack" | "gmail" | "jira" | "slite" | "chat" | string;
	askedQuestion?: string;
	closedQuestion?: boolean;
	maxChars?: number;
	sourceAgeMinutes?: number;
	factsCheckedAgeMinutes?: number;
	quarantineReasons?: string[];
	unverifiedDatesOrNumbers?: boolean;
	ledgerOnlyAttribution?: boolean;
	inventedForecastDates?: boolean;
	bypassedLead?: boolean;
	answersAskedQuestion?: boolean;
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
	gates: Record<AntiSlopGateId, AntiSlopGateResult>;
	gateList: AntiSlopGateResult[];
	failedGates: AntiSlopGateId[];
	reasons: string[];
	requiresHumanApproval: true;
	sendAuthorized: false;
	repairedPreview?: string;
}

export interface RepairOutwardDraftResult {
	originalText: string;
	repairedText: string;
	text: string;
	recipient: string;
	ceilingChars: number;
	passed: boolean;
	requiresHumanApproval: true;
	sendAuthorized: false;
	verificationBefore: OmpAntiSlopVerification;
	verificationAfter: OmpAntiSlopVerification;
}

export interface CoordinatorQueueItemInput {
	id: string;
	title: string;
	summary?: string;
	goal_id?: string;
	goalId?: string;
	domain?: string;
	status?: string;
	state?: string;
	priority?: string;
	priority_order?: number;
	recipient?: string;
	channel?: string;
	target?: string;
	tier?: string;
	w_tier?: number;
	wTier?: number;
	t_arr?: number;
	arrivedAtMs?: number;
	arrived_at?: string;
	origin_at?: string;
	created_at?: string;
	updated_at?: string;
	last_verified_at?: string;
	verifiedEtaIso?: string;
	verified_eta_iso?: string;
	nextUpdateAtIso?: string;
	next_update_at_iso?: string;
	tau_sla?: number;
	tauSla?: number;
	tauSlaMs?: number;
	slaMinutes?: number;
	ev_goal?: number;
	evGoal?: number;
	d50?: number;
	durationD50?: number;
	ready_for_user?: boolean;
	decision_ask?: string;
	situation?: string;
	recommendation?: string;
	business_impact_48h?: string;
	evidence_summary?: string;
	draft_text?: string;
	draftText?: string;
	quarantine_reasons?: string[];
	quarantineReasons?: string[];
	sourceAgeMinutes?: number;
}

export interface RankedCoordinatorItem extends CoordinatorQueueItemInput {
	rank: number;
	whittleIndex: number;
	score: number;
	wTierResolved: number;
	tArrResolved: number;
	tauSlaResolved: number;
	evGoalResolved: number;
	d50Resolved: number;
	slaHazardMultiplier: number;
	slaOverdueRatio: number;
	staleE23: boolean;
	needsArchiveDeltaRefresh: boolean;
	normalizedDomain: Exclude<CoordinatorDomain, "all">;
	relayPort: number;
	relayEmail: string;
	requiresHumanApproval: true;
	sendAuthorized: false;
}

export interface Stage2DagNodeSpec {
	id: string;
	agent: "scout" | "researcher" | "verifier" | "builder";
	task: string;
	dependsOn: string[];
	timeoutSec: number;
}

export interface TwoStageFastAckSpec {
	itemId: string;
	title: string;
	recipient: string;
	channel: string;
	target: string;
	stage1AckText: string;
	ackText: string;
	stage1TargetLatencySec: number;
	hasVerifiedEta: boolean;
	verifiedEtaIso?: string;
	etaText: string | null;
	queueingSpeedupFactor: number | null;
	baselineWaitMinutes: number | null;
	fastAckWaitMinutes: number | null;
	relayPort: number;
	relayEmail: string;
	requiresHumanApproval: true;
	sendAuthorized: false;
	stage1Verification: OmpAntiSlopVerification;
	stage2DagSpec: {
		dagId: string;
		parallelism: number;
		nodes: Stage2DagNodeSpec[];
	};
}

export interface CoordinatorDecisionOption {
	optionId: "A" | "B" | "C" | "FAST_ACK";
	label: string;
	summary: string;
	draftText: string;
	recommended?: boolean;
	requiresHumanApproval: true;
	sendAuthorized: false;
	verification: OmpAntiSlopVerification;
}

export interface CoordinatorDecisionCard {
	itemId: string;
	title: string;
	recipient: string;
	channel: string;
	target: string;
	priority: string;
	domain: Exclude<CoordinatorDomain, "all">;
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
	fastAck: TwoStageFastAckSpec;
	options: CoordinatorDecisionOption[];
}

export interface CoordinatorGoalSummary {
	id: string;
	goal: string;
	domain: Exclude<CoordinatorDomain, "all">;
	state: string;
	nextAction: string;
}

export interface OmpCoordinatorSnapshot {
	revision: number;
	status: string;
	updatedAt: string;
	statePath: string;
	briefPath: string;
	profileSource: "dot-coordinator" | "unavailable";
	domainFilter: CoordinatorDomain;
	totalOpenCount: number;
	activeRankedCount: number;
	staleE23Count: number;
	staleE23ItemIds: string[];
	whoIsWaitingHeadline: string[];
	burningTodayHeadline: string[];
	goals: CoordinatorGoalSummary[];
	rankedItems: RankedCoordinatorItem[];
	topDecisionCard: CoordinatorDecisionCard | null;
	queueingSpeedupFactor: number | null;
	requiresHumanApproval: true;
	sendAuthorized: false;
	elapsedMs: number;
}

export interface CoordinatorDecideResult {
	success: boolean;
	reason?: string;
	itemId: string;
	optionId: "A" | "B" | "C" | "FAST_ACK";
	recipient: string;
	channel: string;
	target: string;
	stagedText: string;
	requiresHumanApproval: true;
	sendAuthorized: false;
	verification: OmpAntiSlopVerification;
	deliveryTarget: {
		surface: "chrome-relay" | "computer-use";
		relayPort: number;
		relayEmail: string;
		requireExplicitUserApproval: true;
		requiresHumanApproval: true;
		sendAuthorized: false;
	};
	timestamp: number;
}

/** Role-level reply ceilings; per-person ceilings come from the user's coordinator profile. */
export const RECIPIENT_LENGTH_CEILINGS: Readonly<Record<string, number>> = Object.fromEntries(
	DEFAULT_COORDINATOR_PROFILE.recipients.flatMap(r => (r.maxChars ? [[r.key, r.maxChars] as const] : [])),
);

function profileRecipient(key: string): CoordinatorRecipientProfile | undefined {
	return loadCoordinatorProfile().recipients.find(r => r.key === key);
}

const TIER_WEIGHTS: Readonly<Record<string, number>> = {
	ceo: 120,
	founder: 115,
	p0_incident: 110,
	p0: 100,
	vp_eng: 95,
	p1: 65,
	lead_p1: 65,
	p2: 35,
	team_p2: 35,
	p3: 18,
	tooling_meta: 8,
	meta: 8,
};

const CLOSED_STATUSES: Readonly<Record<string, true>> = {
	sent_verified: true,
	done: true,
	closed: true,
	completed: true,
	cancelled: true,
	archived: true,
};

const SYCOPHANCY_OR_LABEL_LEAD_IN_RE =
	/^\s*(?:great question|you(?:'re| are) (?:absolutely )?right|fair point|happy to help|i understand your concern|hope this helps|отличный вопрос|ты прав(?:,\s*что)?|понимаю тебя|буду рад помочь|спасибо за советы:\s*что нам нужно|evidence from\b|summary\s*:|context\s*:|decision\s*:|bluf\s*:|суть\s*:|контекст\s*:|решение\s*:)/i;

// "<Имя>, привет." as a whole opening sentence reads as an automated message.
const FORMAL_ROBOTIC_RU_GREETING_RE = /^\s*[А-ЯЁ][а-яё]+,\s*привет\./u;

const AI_OR_JARGON_LEAK_RE =
	/(?:\bran out of ai subscriptions\b|\bwritten by ai\b|\bmy ai\b|\byour ai\b|\/\/\s*openai dots\b|\bassisted-by\s*:|\bgenerated by ai\b|\breadback\b|\bdenominator\b|\bлимит(?:ы|ами)\s+ai\b)/i;

/** The first profile internal-jargon term in `text` (whole-word, Unicode-aware), or null. */
function findProfileJargon(text: string): string | null {
	const lower = text.toLowerCase();
	for (const term of loadCoordinatorProfile().jargonTerms) {
		let from = 0;
		for (;;) {
			const at = lower.indexOf(term, from);
			if (at < 0) break;
			const before = at > 0 ? lower[at - 1]! : "";
			const after = lower[at + term.length] ?? "";
			if (!/[\p{L}\p{N}_]/u.test(before) && !/[\p{L}\p{N}_]/u.test(after)) return text.slice(at, at + term.length);
			from = at + 1;
		}
	}
	return null;
}

const HEDGE_CONTRAST_SLOP_RE =
	/(?:\bnot just\s+[^,.]+,\s*but\b|\bit(?:'s| is) not\s+[^,.]+,\s*it(?:'s| is)\b|\bне просто\s+[^,.]+,\s*а\b|\bдело не в\s+[^,.]+,\s*а в\b|\bleverage\b|\butilize\b|\bstreamline\b|\bcomprehensive\b|\bseamless\b|\bunderscores\b|\bdelve\b|\btestament\b|\bcrucial role\b|\bважно отметить\b|\bстоит отметить\b|\bне секрет,\s*что\b|\bключевой момент\b|\bиграет важную роль\b|\blet me know if you have any questions\b|\bfeel free to reach out\b|\bhope this helps\b|\bбуду рад помочь\b|\bесли будут вопросы\b|\bfixed it this week\b)/i;

const UNVERIFIED_PROVENANCE_TEXT_RE =
	/(?:\bwas my guess,\s*not\b|\bnot verified yet\b|\bпока не проверено\b|\bNOT_CHECKED\b|\[TBD\]|\bTODO:)/i;

/** Generic self-blame closures; phrases that name a leader come from the profile (`hierarchyViolationPhrases`). */
const HIERARCHY_VIOLATION_BASE_PHRASES = ["without a test", "stays unknown", "я не доделал"] as const;
const hierarchyViolationReCache = new WeakMap<CoordinatorProfile, RegExp>();

function escapeRegExpLiteral(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hierarchyViolationRe(profile: CoordinatorProfile): RegExp {
	let re = hierarchyViolationReCache.get(profile);
	if (!re) {
		const phrases = [...profile.hierarchyViolationPhrases, ...HIERARCHY_VIOLATION_BASE_PHRASES];
		// Same `\b…\b` wrapping as the former literal alternation, so matching is unchanged.
		const alternatives = phrases.map(p => `\\b${escapeRegExpLiteral(p)}\\b`);
		re = new RegExp(`(?:${alternatives.join("|")})`, "i");
		hierarchyViolationReCache.set(profile, re);
	}
	return re;
}

export function normalizeRecipientKey(recipient?: string): string {
	if (!recipient) return "default";
	const lower = recipient.trim().toLowerCase();
	const recipients = loadCoordinatorProfile().recipients;
	if (recipients.some(r => r.key === lower)) return lower;
	for (const r of recipients) {
		if ((r.aliases ?? []).some(alias => alias && lower.includes(alias))) return r.key;
	}
	return lower;
}

export function resolveRecipientLengthCeiling(
	recipient?: string,
	closedQuestion?: boolean,
	explicitMaxChars?: number,
): number {
	if (typeof explicitMaxChars === "number" && Number.isFinite(explicitMaxChars) && explicitMaxChars > 0) {
		return Math.floor(explicitMaxChars);
	}
	const key = normalizeRecipientKey(recipient);
	const byRecipient = profileRecipient(key)?.maxChars;
	const closedCeiling = profileRecipient("closed")?.maxChars ?? RECIPIENT_LENGTH_CEILINGS.closed!;
	if (closedQuestion) {
		return byRecipient ? Math.min(byRecipient, closedCeiling) : closedCeiling;
	}
	return byRecipient ?? profileRecipient("default")?.maxChars ?? RECIPIENT_LENGTH_CEILINGS.default!;
}

export function normalizeCoordinatorDomain(raw?: string): CoordinatorDomain {
	if (!raw) return "all";
	const clean = raw.trim().toLowerCase();
	if (clean === "work" || clean === "работа" || clean === "trabajo" || clean === "goal-work" || clean === "work-now") {
		return "work";
	}
	if (clean === "career" || clean === "карьера" || clean === "goal-career") {
		return "career";
	}
	if (clean === "finance" || clean === "финансы" || clean === "goal-finance") {
		return "finance";
	}
	if (
		clean === "personal" ||
		clean === "личное" ||
		clean === "learning" ||
		clean === "goal-learning" ||
		clean === "goal-assistant"
	) {
		return "personal";
	}
	if (clean === "family" || clean === "семья" || clean === "goal-family") {
		return "family";
	}
	return "all";
}

/**
 * Whether `/coordinator <raw>` names a queue filter rather than a HUD subcommand. Only an empty
 * argument, `all`/`все`, or a domain name opens the decision pipeline; `park`, `calibration` and
 * unknown words belong to `runCoordinatorSlashCommand`.
 */
export function isCoordinatorDomainArgument(raw?: string): boolean {
	const token = (raw ?? "").trim().split(/\s+/)[0]?.toLowerCase() ?? "";
	if (!token) return true;
	if (token === "all" || token === "все") return true;
	return normalizeCoordinatorDomain(token) !== "all";
}

function resolveItemDomain(item: CoordinatorQueueItemInput): Exclude<CoordinatorDomain, "all"> {
	const fromDomain = normalizeCoordinatorDomain(item.domain);
	if (fromDomain !== "all") return fromDomain;
	const fromGoal = normalizeCoordinatorDomain(item.goal_id ?? item.goalId);
	if (fromGoal !== "all") return fromGoal;
	return "work";
}

function resolveRelayForDomain(
	domain: Exclude<CoordinatorDomain, "all">,
	agentDir?: string,
): { relayPort: number; relayEmail: string } {
	return resolveCoordinatorRelay(domain, agentDir);
}

function resolveTierWeight(item: CoordinatorQueueItemInput): number {
	if (typeof item.w_tier === "number" && Number.isFinite(item.w_tier)) return item.w_tier;
	if (typeof item.wTier === "number" && Number.isFinite(item.wTier)) return item.wTier;
	if (item.tier) {
		const tierWeight = TIER_WEIGHTS[item.tier.trim().toLowerCase()];
		if (tierWeight !== undefined) return tierWeight;
	}
	const recipientKey = normalizeRecipientKey(item.recipient);
	const profileWeight = profileRecipient(recipientKey)?.tierWeight;
	if (profileWeight !== undefined) return profileWeight;
	if (TIER_WEIGHTS[recipientKey] !== undefined) return TIER_WEIGHTS[recipientKey]!;
	if (item.priority) {
		const prioWeight = TIER_WEIGHTS[item.priority.trim().toLowerCase()];
		if (prioWeight !== undefined) return prioWeight;
	}
	return 50;
}

function parseTimestampMs(raw?: string): number | undefined {
	if (!raw || typeof raw !== "string") return undefined;
	const ms = Date.parse(raw);
	return Number.isFinite(ms) ? ms : undefined;
}

function resolveArrivalTime(item: CoordinatorQueueItemInput, nowValue: number): number {
	if (typeof item.t_arr === "number" && Number.isFinite(item.t_arr)) return item.t_arr;
	if (typeof item.arrivedAtMs === "number" && Number.isFinite(item.arrivedAtMs)) return item.arrivedAtMs;
	const iso =
		parseTimestampMs(item.arrived_at) ??
		parseTimestampMs(item.origin_at) ??
		parseTimestampMs(item.created_at) ??
		parseTimestampMs(item.updated_at) ??
		parseTimestampMs(item.last_verified_at);
	if (iso !== undefined) return iso;
	return nowValue;
}

function resolveTauSla(item: CoordinatorQueueItemInput, nowValue: number, wTier: number): number {
	if (typeof item.tau_sla === "number" && Number.isFinite(item.tau_sla) && item.tau_sla > 0) return item.tau_sla;
	if (typeof item.tauSla === "number" && Number.isFinite(item.tauSla) && item.tauSla > 0) return item.tauSla;
	if (typeof item.tauSlaMs === "number" && Number.isFinite(item.tauSlaMs) && item.tauSlaMs > 0) return item.tauSlaMs;
	const isEpochMs = nowValue > 1e11;
	if (typeof item.slaMinutes === "number" && Number.isFinite(item.slaMinutes) && item.slaMinutes > 0) {
		return isEpochMs ? item.slaMinutes * 60_000 : item.slaMinutes;
	}
	const defaultMinutes = wTier >= 100 ? 120 : wTier >= 60 ? 240 : 480;
	return isEpochMs ? defaultMinutes * 60_000 : defaultMinutes;
}

function resolveEvGoal(item: CoordinatorQueueItemInput, wTier: number): number {
	if (typeof item.ev_goal === "number" && Number.isFinite(item.ev_goal)) return item.ev_goal;
	if (typeof item.evGoal === "number" && Number.isFinite(item.evGoal)) return item.evGoal;
	if (wTier >= 100) return 50;
	if (wTier >= 60) return 30;
	return 15;
}

function resolveD50(item: CoordinatorQueueItemInput): number {
	if (typeof item.d50 === "number" && Number.isFinite(item.d50)) return item.d50;
	if (typeof item.durationD50 === "number" && Number.isFinite(item.durationD50)) return item.durationD50;
	return 5;
}

function detectStaleE23(item: CoordinatorQueueItemInput, nowMs: number): boolean {
	if (typeof item.sourceAgeMinutes === "number") {
		return item.sourceAgeMinutes >= 60;
	}
	const reasons = item.quarantine_reasons ?? item.quarantineReasons ?? [];
	for (const r of reasons) {
		if (typeof r === "string" && (r.includes("E-23") || r.includes("устарел") || r.includes(">= 60"))) {
			return true;
		}
	}
	const verifiedMs = parseTimestampMs(item.last_verified_at);
	if (verifiedMs !== undefined && nowMs > 1e11) {
		return nowMs - verifiedMs >= 60 * 60_000 || nowMs - verifiedMs < 0;
	}
	if (verifiedMs === undefined && item.last_verified_at !== undefined) {
		return true;
	}
	return false;
}

/**
 * Generalized cμ + Whittle Restless Bandit + Exponential SLA Hazard scorer:
 * `I_i(t) = (w_tier * (1 + 2 * exp((t - t_arr - tau_sla)/(0.5 * tau_sla))) + ev_goal) / max(d50, 1)`
 */
export function rankCoordinatorQueueGcMu(
	items: readonly CoordinatorQueueItemInput[],
	nowMs: number = Date.now(),
	agentDir?: string,
): RankedCoordinatorItem[] {
	const t = Number.isFinite(nowMs) ? nowMs : Date.now();
	const scored: RankedCoordinatorItem[] = items.map(item => {
		const wTier = resolveTierWeight(item);
		const tArr = resolveArrivalTime(item, t);
		const tauSla = Math.max(resolveTauSla(item, t, wTier), 1e-6);
		const evGoal = resolveEvGoal(item, wTier);
		const d50 = resolveD50(item);
		const denom = Math.max(d50, 1);

		const rawRatio = (t - tArr - tauSla) / (0.5 * tauSla);
		const clampedExpArg = Math.max(-4, Math.min(4.0, rawRatio));
		const slaHazardMultiplier = 1 + 2 * Math.exp(clampedExpArg);
		const whittleIndex = (wTier * slaHazardMultiplier + evGoal) / denom;
		const staleE23 = detectStaleE23(item, t);
		const normalizedDomain = resolveItemDomain(item);
		const { relayPort, relayEmail } = resolveRelayForDomain(normalizedDomain, agentDir);

		return {
			...item,
			rank: 0,
			whittleIndex,
			score: whittleIndex,
			wTierResolved: wTier,
			tArrResolved: tArr,
			tauSlaResolved: tauSla,
			evGoalResolved: evGoal,
			d50Resolved: denom,
			slaHazardMultiplier,
			slaOverdueRatio: (t - tArr) / tauSla,
			staleE23,
			needsArchiveDeltaRefresh: staleE23,
			normalizedDomain,
			relayPort,
			relayEmail,
			requiresHumanApproval: true,
			sendAuthorized: false,
		};
	});

	scored.sort((a, b) => {
		if (b.whittleIndex !== a.whittleIndex) {
			return b.whittleIndex - a.whittleIndex;
		}
		const orderA = a.priority_order ?? 999;
		const orderB = b.priority_order ?? 999;
		if (orderA !== orderB) return orderA - orderB;
		return a.id.localeCompare(b.id);
	});

	for (let i = 0; i < scored.length; i++) {
		scored[i]!.rank = i + 1;
	}

	return scored;
}

/**
 * Deterministic 6-Gate Pragmatic Anti-Slop Verifier:
 * - G1_ANSWER_FIRST
 * - G2_RECIPIENT_LENGTH_CEILING
 * - G3_LIVE_PROVENANCE_60M
 * - G4_ZERO_AI_OR_JARGON_LEAK
 * - G5_ZERO_HEDGE_CONTRAST
 * - G6_LEAD_HIERARCHY_INVARIANT
 */
export function verifyOutwardText6Gate(rawInput: string | VerifyOutwardTextInput): OmpAntiSlopVerification {
	const input: VerifyOutwardTextInput = typeof rawInput === "string" ? { text: rawInput } : rawInput;
	const text = (input.text ?? "").trim();
	const recipient = normalizeRecipientKey(input.recipient);
	const ceilingChars = resolveRecipientLengthCeiling(recipient, input.closedQuestion, input.maxChars);
	const charCount = text.length;
	const lines = text ? text.split(/\r?\n/) : [];
	const lineCount = lines.length;

	// G1: Answer First (no sycophancy lead-in, no report labels, no robotic "Имя, привет.")
	const hasSycophancyLeadIn = SYCOPHANCY_OR_LABEL_LEAD_IN_RE.test(text);
	const hasRoboticGreeting = FORMAL_ROBOTIC_RU_GREETING_RE.test(text);
	const g1Passed =
		charCount > 0 &&
		!hasSycophancyLeadIn &&
		!hasRoboticGreeting &&
		!/\b(?:TODO|TBD|PLACEHOLDER)\b/i.test(text) &&
		input.answersAskedQuestion !== false;
	const g1: AntiSlopGateResult = {
		id: "G1_ANSWER_FIRST",
		passed: g1Passed,
		reason: g1Passed
			? "No answer-first style violation detected; answer relevance is not checked."
			: "Empty, placeholder, filler, robotic greeting, or reported unanswered question.",
	};

	// G2: Recipient Own-Hand Length Ceiling
	const isWallOfText = lineCount >= 14;
	const g2Passed = charCount > 0 && charCount <= ceilingChars && !isWallOfText;
	const g2: AntiSlopGateResult = {
		id: "G2_RECIPIENT_LENGTH_CEILING",
		passed: g2Passed,
		reason: g2Passed
			? `Length ${charCount} chars <= ${ceilingChars} ceiling (${recipient}).`
			: isWallOfText
				? `Wall of text (${lineCount} lines >= 14 lines; ${charCount} chars > ${ceilingChars}).`
				: `Length ${charCount} chars exceeds ${recipient} ceiling of ${ceilingChars} chars.`,
	};

	// G3: Live Provenance <60m (E-23 guard, no unverified guesses or LEDGER-only attribution)
	const ageMin = input.sourceAgeMinutes ?? input.factsCheckedAgeMinutes;
	const hasE23Quarantine = (input.quarantineReasons ?? []).some(
		r => r.includes("E-23") || r.includes("устарел") || r.includes(">= 60"),
	);
	const hasUnverifiedTextMarker = UNVERIFIED_PROVENANCE_TEXT_RE.test(text);
	const g3: AntiSlopGateResult = {
		id: "G3_LIVE_PROVENANCE_60M",
		passed: false,
		reason:
			ageMin === undefined
				? "Live provenance not checked: no source observations."
				: !Number.isFinite(ageMin) ||
					  ageMin < 0 ||
					  ageMin >= 60 ||
					  hasE23Quarantine ||
					  input.unverifiedDatesOrNumbers ||
					  input.ledgerOnlyAttribution ||
					  input.inventedForecastDates ||
					  hasUnverifiedTextMarker
					? "Stale, invalid, or explicitly unverified provenance."
					: "Reported source age is not evidence of claim coverage; semantic verification not checked.",
	};

	// G4: Zero AI or Internal Jargon Leak
	const leakMatch = text.match(AI_OR_JARGON_LEAK_RE)?.[0] ?? findProfileJargon(text);
	const g4Passed = !leakMatch;
	const g4: AntiSlopGateResult = {
		id: "G4_ZERO_AI_OR_JARGON_LEAK",
		passed: g4Passed,
		reason: g4Passed
			? "Zero AI excuses, agent tails, or unseen internal jargon."
			: `Contains AI/jargon leak: "${leakMatch ?? "jargon"}".`,
	};

	// G5: Zero Hedge-Contrast ("Not just X, but Y") & AI Fluff
	const hedgeMatch = text.match(HEDGE_CONTRAST_SLOP_RE);
	const g5Passed = !hedgeMatch;
	const g5: AntiSlopGateResult = {
		id: "G5_ZERO_HEDGE_CONTRAST",
		passed: g5Passed,
		reason: g5Passed
			? "Zero hedge-contrast pairs or AI vocabulary fluff."
			: `Contains hedge-contrast or AI fluff: "${hedgeMatch?.[0] ?? "hedge"}".`,
	};

	// G6: Lead Hierarchy & Ownership Invariant
	const hierarchyMatch = text.match(hierarchyViolationRe(loadCoordinatorProfile()));
	const g6Passed = !input.bypassedLead && !hierarchyMatch;
	const g6: AntiSlopGateResult = {
		id: "G6_LEAD_HIERARCHY_INVARIANT",
		passed: g6Passed,
		reason: g6Passed
			? "No lexical hierarchy violation detected; actual ownership is not checked."
			: "Violates lead hierarchy (IC task assignment bypassing lead, CEO pressure, or self-blame closure).",
	};

	const gateList: AntiSlopGateResult[] = [g1, g2, g3, g4, g5, g6];
	const gates: Record<AntiSlopGateId, AntiSlopGateResult> = {
		G1_ANSWER_FIRST: g1,
		G2_RECIPIENT_LENGTH_CEILING: g2,
		G3_LIVE_PROVENANCE_60M: g3,
		G4_ZERO_AI_OR_JARGON_LEAK: g4,
		G5_ZERO_HEDGE_CONTRAST: g5,
		G6_LEAD_HIERARCHY_INVARIANT: g6,
	};
	const failedGates = gateList.filter(g => !g.passed).map(g => g.id);
	const passedCount = gateList.length - failedGates.length;

	return {
		passed: failedGates.length === 0,
		stylePassed: [g1, g2, g4, g5, g6].every(g => g.passed),
		semanticStatus: "not_checked",
		score: Math.round((passedCount / gateList.length) * 1000) / 1000,
		recipient,
		charCount,
		lineCount,
		ceilingChars,
		gates,
		gateList,
		failedGates,
		reasons: gateList.filter(g => !g.passed).map(g => `${g.id}: ${g.reason}`),
		requiresHumanApproval: true,
		sendAuthorized: false,
	};
}

/** Returns exact input with findings; lexical rules cannot safely rewrite meaning. */
export function repairOutwardDraft(rawInput: string | VerifyOutwardTextInput): RepairOutwardDraftResult {
	const input: VerifyOutwardTextInput = typeof rawInput === "string" ? { text: rawInput } : rawInput;
	const originalText = input.text ?? "";
	const recipient = normalizeRecipientKey(input.recipient);
	const ceilingChars = resolveRecipientLengthCeiling(recipient, input.closedQuestion, input.maxChars);
	const verificationBefore = verifyOutwardText6Gate(input);

	const cleaned = originalText;
	const verificationAfter = verificationBefore;

	return {
		originalText,
		repairedText: cleaned,
		text: cleaned,
		recipient,
		ceilingChars,
		passed: verificationAfter.passed,
		requiresHumanApproval: true,
		sendAuthorized: false,
		verificationBefore,
		verificationAfter,
	};
}

function resolveVerifiedEtaIso(item: CoordinatorQueueItemInput): string | undefined {
	const raw = item.verifiedEtaIso ?? item.verified_eta_iso ?? item.nextUpdateAtIso ?? item.next_update_at_iso;
	if (typeof raw === "string" && raw.trim().length > 0) {
		return raw.trim();
	}
	return undefined;
}

/** Prepares an acknowledgment and a proposed DAG, not evidence of execution or speed. */
export function computeTwoStageFastAck(
	item: CoordinatorQueueItemInput,
	_nowMs: number = Date.now(),
	agentDir?: string,
): TwoStageFastAckSpec {
	const recipient = normalizeRecipientKey(item.recipient);
	const channel = item.channel || "slack";
	const target = item.target || "slack:direct";
	const domain = resolveItemDomain(item);
	const { relayPort, relayEmail } = resolveRelayForDomain(domain, agentDir);

	const shortTopic = item.title || "this";

	const verifiedEtaIso = resolveVerifiedEtaIso(item);
	const hasVerifiedEta = verifiedEtaIso !== undefined;
	const etaText = verifiedEtaIso ?? null;

	const stage1AckText = isExecutiveRecipient(recipient)
		? `Acknowledging your question: ${shortTopic}.`
		: `Вижу вопрос: ${shortTopic}.`;

	const repaired = repairOutwardDraft({
		text: stage1AckText,
		recipient,
		channel,
		sourceAgeMinutes: 0,
	});

	const stage2DagSpec = {
		dagId: `coord-stage2-${item.id || "item"}`,
		parallelism: 2,
		nodes: [
			{
				id: "Wave0ArchiveAndLiveDelta",
				agent: "scout" as const,
				task: `Read ~/.omp/agent/archive first, then fetch <60m live delta for ${target} (${item.title}) to clear E-23 quarantine.`,
				dependsOn: [],
				timeoutSec: 45,
			},
			{
				id: "Wave0SystemOfRecordFacts",
				agent: "researcher" as const,
				task: `Verify owners in BambooHR and live metrics/tickets in Jira/Mimir for ${item.id} with f=0 provenance.`,
				dependsOn: [],
				timeoutSec: 45,
			},
			{
				id: "Wave1SynthesizeAnd6GateVerify",
				agent: "verifier" as const,
				task: `Synthesize A/B/C decision card for ${recipient} and verify draft against all 6 Anti-Slop gates.`,
				dependsOn: ["Wave0ArchiveAndLiveDelta", "Wave0SystemOfRecordFacts"],
				timeoutSec: 30,
			},
		],
	};

	return {
		itemId: item.id,
		title: item.title,
		recipient,
		channel,
		target,
		stage1AckText,
		ackText: stage1AckText,
		stage1TargetLatencySec: 45,
		hasVerifiedEta,
		...(verifiedEtaIso ? { verifiedEtaIso } : {}),
		etaText,
		queueingSpeedupFactor: null,
		baselineWaitMinutes: null,
		fastAckWaitMinutes: null,
		relayPort,
		relayEmail,
		requiresHumanApproval: true,
		sendAuthorized: false,
		stage1Verification: repaired.verificationAfter,
		stage2DagSpec,
	};
}

export const planTwoStageFastAck = computeTwoStageFastAck;

function buildDecisionCardForRankedItem(
	item: RankedCoordinatorItem,
	nowMs: number,
	agentDir?: string,
): CoordinatorDecisionCard {
	const fastAck = computeTwoStageFastAck(item, nowMs, agentDir);
	const rawDraft = item.draft_text ?? item.draftText ?? "";
	const verifiedMs = parseTimestampMs(item.last_verified_at);
	const realSourceAgeMin =
		typeof item.sourceAgeMinutes === "number"
			? item.sourceAgeMinutes
			: verifiedMs !== undefined && nowMs > 1e11
				? Math.max(0, (nowMs - verifiedMs) / 60_000)
				: item.staleE23
					? 90
					: undefined;
	const repairedPrimary = rawDraft
		? repairOutwardDraft({
				text: rawDraft,
				recipient: item.recipient,
				channel: item.channel,
				sourceAgeMinutes: realSourceAgeMin,
				quarantineReasons: item.quarantine_reasons ?? item.quarantineReasons,
			})
		: repairOutwardDraft({
				text: fastAck.stage1AckText,
				recipient: item.recipient,
				channel: item.channel,
				sourceAgeMinutes: realSourceAgeMin,
				quarantineReasons: item.quarantine_reasons ?? item.quarantineReasons,
			});

	const conciseAlt = repairOutwardDraft({
		text: isExecutiveRecipient(fastAck.recipient)
			? `Proposed next step: review ${item.title} with the team lead.`
			: `Предлагаю обсудить с лидом команды: ${item.title}.`,
		recipient: item.recipient,
		channel: item.channel,
		sourceAgeMinutes: realSourceAgeMin,
	});

	const options: CoordinatorDecisionOption[] = [
		{
			optionId: "A",
			label: "Исход А (Черновик для проверки)",
			summary: item.recommendation || "Prepare own-hand draft; semantic verification remains not_checked",
			draftText: repairedPrimary.repairedText,
			recommended: true,
			requiresHumanApproval: true,
			sendAuthorized: false,
			verification: repairedPrimary.verificationAfter,
		},
		{
			optionId: "B",
			label: "Исход Б (Черновик подтверждения получения + план DAG)",
			summary: "Prepare acknowledgment and proposed source-review DAG; execution and response speed not observed",
			draftText: fastAck.stage1AckText,
			recommended: false,
			requiresHumanApproval: true,
			sendAuthorized: false,
			verification: fastAck.stage1Verification,
		},
		{
			optionId: "C",
			label: "Исход В (Делегировать через лида в Jira)",
			summary: "Assign via team lead in Jira and stage 1-line link for user approval",
			draftText: conciseAlt.repairedText,
			recommended: false,
			requiresHumanApproval: true,
			sendAuthorized: false,
			verification: conciseAlt.verificationAfter,
		},
	];

	return {
		itemId: item.id,
		title: item.title,
		recipient: fastAck.recipient,
		channel: fastAck.channel,
		target: fastAck.target,
		priority: item.priority || "P1",
		domain: item.normalizedDomain,
		whittleIndex: item.whittleIndex,
		staleE23: item.staleE23,
		needsArchiveDeltaRefresh: item.needsArchiveDeltaRefresh,
		situation:
			item.situation ||
			item.business_impact_48h ||
			`Open obligation (${item.priority || "P1"}) awaiting decision and verified delivery.`,
		decisionAsk: item.decision_ask || `Approve and stage reply for ${item.title}?`,
		recommendation: item.recommendation || "Review the draft and sources before any external action.",
		relayPort: item.relayPort,
		relayEmail: item.relayEmail,
		requiresHumanApproval: true,
		sendAuthorized: false,
		fastAck,
		options,
	};
}

interface CachedCoordinatorDiskState {
	statePath: string;
	stateMtimeMs: number;
	briefPath: string;
	briefMtimeMs: number;
	parsedState: Record<string, unknown>;
	briefText: string;
}

let cachedDiskState: CachedCoordinatorDiskState | null = null;

function parseCoordinatorBriefBulletItems(briefText: string, nowMs: number): CoordinatorQueueItemInput[] {
	if (!briefText.trim()) return [];
	const extracted: CoordinatorQueueItemInput[] = [];
	const lines = briefText.split(/\r?\n/);
	let section: "waiting" | "burning" | "ready" | "other" = "other";

	for (const rawLine of lines) {
		const line = rawLine.trim();
		if (line.startsWith("Ждёт:")) {
			section = "waiting";
			continue;
		}
		if (line.startsWith("Горит сегодня:")) {
			section = "burning";
			continue;
		}
		if (line.startsWith("Готово к решению:")) {
			section = "ready";
			continue;
		}
		if (line.startsWith("Ждём других:") || line.startsWith("Сигналы:") || line.startsWith("Не проверено:")) {
			section = "other";
			continue;
		}

		if (section === "ready" && /^\d+\.\s+`?(P[0-3])`?\s*·\s*`?([^`·]+)`?\s*·\s*`?([^`]+)`?/i.test(line)) {
			const match = line.match(/^\d+\.\s+`?(P[0-3])`?\s*·\s*`?([^`·]+)`?\s*·\s*`?([^`]+)`?/i);
			if (match) {
				const priority = match[1]!.toUpperCase();
				const rawDomain = match[2]!.trim();
				const title = match[3]!.trim();
				const cardMatch = line.match(/cards\/([a-z0-9._-]+)\.md/i);
				const id = cardMatch ? cardMatch[1]! : `brief-ready-${extracted.length + 1}`;
				const recipient = routeBriefTitle(title);
				extracted.push({
					id,
					title,
					priority,
					domain: rawDomain.startsWith("работа") ? "work" : "work",
					recipient,
					status: "ready_for_decision",
					ready_for_user: true,
					arrivedAtMs: nowMs - (extracted.length + 2) * 45 * 60_000,
					d50: 3,
				});
			}
		}
	}
	return extracted;
}

function extractBriefHeadlines(briefText: string): { waiting: string[]; burning: string[] } {
	const waiting: string[] = [];
	const burning: string[] = [];
	if (!briefText.trim()) return { waiting, burning };

	let section: "waiting" | "burning" | "other" = "other";
	for (const rawLine of briefText.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (line.startsWith("Ждёт:")) {
			section = "waiting";
			continue;
		}
		if (line.startsWith("Горит сегодня:")) {
			section = "burning";
			continue;
		}
		if (
			line.startsWith("Готово к решению:") ||
			line.startsWith("Ждём других:") ||
			line.startsWith("Сигналы:") ||
			line.startsWith("Не проверено:")
		) {
			continue;
		}
		if (line.startsWith("- ")) {
			const clean = line
				.slice(2)
				.replace(/\*\*([^*]+)\*\*/g, "$1")
				.replace(/\s*→\s*карточка\s+\S+/g, "")
				.trim();
			if (section === "waiting" && waiting.length < 6) {
				waiting.push(clean.slice(0, 160));
			} else if (section === "burning" && burning.length < 5) {
				burning.push(clean.slice(0, 160));
			}
		}
	}
	return { waiting, burning };
}

export interface LoadCoordinatorSnapshotOptions {
	agentDir?: string;
	domain?: CoordinatorDomain | string;
	nowMs?: number;
	itemId?: string;
}

/**
 * Loads `~/.omp/agent/state/dot-coordinator/state.json` and `briefs/coordinator-latest.md`
 * using an mtime-keyed cache, ranks active items, flags stale items, and prepares a card.
 * Missing or invalid source data remains unavailable; an empty queue stays empty.
 */
export function loadLiveCoordinatorSnapshot(
	agentDirOrOptions?: string | LoadCoordinatorSnapshotOptions,
): OmpCoordinatorSnapshot {
	const t0 = performance.now();
	const opts: LoadCoordinatorSnapshotOptions =
		typeof agentDirOrOptions === "string" ? { agentDir: agentDirOrOptions } : (agentDirOrOptions ?? {});
	const nowMs = opts.nowMs ?? Date.now();
	const domainFilter = normalizeCoordinatorDomain(opts.domain);

	const baseAgentDir = opts.agentDir ? path.resolve(opts.agentDir) : getAgentDir();
	const stateCandidates = [path.join(baseAgentDir, "state", "dot-coordinator", "state.json")];
	const briefCandidates = [
		path.join(baseAgentDir, "state", "dot-coordinator", "briefs", "coordinator-latest.md"),
		path.join(baseAgentDir, "state", "briefs", "coordinator-latest.md"),
		path.join(baseAgentDir, "state", "dot-coordinator", "now.md"),
	];

	let statePath = stateCandidates[0]!;
	let stateMtimeMs = -1;
	for (const candidate of stateCandidates) {
		try {
			const stat = fsSync.statSync(candidate);
			if (stat.isFile()) {
				statePath = candidate;
				stateMtimeMs = stat.mtimeMs;
				break;
			}
		} catch {
			// Try next candidate
		}
	}

	let briefPath = briefCandidates[0]!;
	let briefMtimeMs = -1;
	for (const candidate of briefCandidates) {
		try {
			const stat = fsSync.statSync(candidate);
			if (stat.isFile()) {
				briefPath = candidate;
				briefMtimeMs = stat.mtimeMs;
				break;
			}
		} catch {
			// Try next candidate
		}
	}

	let parsedState: Record<string, unknown> = {};
	let briefText = "";
	let profileSource: "dot-coordinator" | "unavailable" = "unavailable";

	if (
		cachedDiskState &&
		cachedDiskState.statePath === statePath &&
		cachedDiskState.stateMtimeMs === stateMtimeMs &&
		cachedDiskState.briefPath === briefPath &&
		cachedDiskState.briefMtimeMs === briefMtimeMs &&
		stateMtimeMs > 0
	) {
		parsedState = cachedDiskState.parsedState;
		briefText = cachedDiskState.briefText;
		profileSource = "dot-coordinator";
	} else {
		if (stateMtimeMs > 0) {
			try {
				const rawJson = fsSync.readFileSync(statePath, "utf8");
				const parsed = JSON.parse(rawJson);
				if (parsed && typeof parsed === "object" && Array.isArray(parsed.open_items)) {
					parsedState = parsed as Record<string, unknown>;
					profileSource = "dot-coordinator";
				}
			} catch {
				parsedState = {};
			}
		}
		if (briefMtimeMs > 0) {
			try {
				briefText = fsSync.readFileSync(briefPath, "utf8");
			} catch {
				briefText = "";
			}
		}
		if (profileSource === "dot-coordinator") {
			cachedDiskState = {
				statePath,
				stateMtimeMs,
				briefPath,
				briefMtimeMs,
				parsedState,
				briefText,
			};
		}
	}

	const rawOpenItems = Array.isArray(parsedState.open_items)
		? (parsedState.open_items as CoordinatorQueueItemInput[])
		: [];

	const activeFromState = rawOpenItems.filter(item => {
		if (!item || typeof item.id !== "string" || !item.id.trim()) return false;
		const rawRecord = item as unknown as Record<string, unknown>;
		const st = String(item.status ?? item.state ?? "open")
			.trim()
			.toLowerCase();
		if (rawRecord.completion_mode === "outcome" && (st === "done" || st === "closed" || st === "sent_verified")) {
			if (st === "sent_verified" && rawRecord.commitment_status !== "complete") {
				return true;
			}
			const criteria = Array.isArray(rawRecord.acceptance_criteria) ? rawRecord.acceptance_criteria : [];
			const evidence = Array.isArray(rawRecord.acceptance_evidence) ? rawRecord.acceptance_evidence : [];
			if (criteria.length === 0 || evidence.length < criteria.length) {
				return true;
			}
		}
		return !CLOSED_STATUSES[st];
	});

	let allActiveItems: CoordinatorQueueItemInput[];
	if (activeFromState.length > 0) {
		const briefItems = parseCoordinatorBriefBulletItems(briefText, nowMs);
		const briefById = new Map<string, CoordinatorQueueItemInput>();
		for (const b of briefItems) {
			briefById.set(b.id, b);
		}
		allActiveItems = activeFromState.map(item => {
			const b = briefById.get(item.id);
			const hasExplicitStaleCheck = Boolean(
				item.last_verified_at || (Array.isArray(item.quarantine_reasons) && item.quarantine_reasons.length > 0),
			);
			const enriched: CoordinatorQueueItemInput = b
				? { ...b, ...item, quarantine_reasons: item.quarantine_reasons }
				: { ...item };
			enriched.title = [item.title, item.summary, item.decision_ask, b?.title, item.id].find(
				(value): value is string => typeof value === "string" && value.trim().length > 0,
			)!;
			if (!hasExplicitStaleCheck && enriched.sourceAgeMinutes === undefined) {
				enriched.sourceAgeMinutes = 90;
			}
			return enriched;
		});
	} else {
		allActiveItems = [];
	}
	const domainFilteredItems =
		domainFilter === "all" ? allActiveItems : allActiveItems.filter(item => resolveItemDomain(item) === domainFilter);

	const rankedItems = rankCoordinatorQueueGcMu(domainFilteredItems, nowMs, baseAgentDir);

	const staleE23ItemIds = rankedItems.filter(item => item.staleE23).map(item => item.id);
	const headlines = extractBriefHeadlines(briefText);
	const whoIsWaitingHeadline =
		headlines.waiting.length > 0
			? headlines.waiting
			: rankedItems.slice(0, 4).map(item => `${item.recipient || "stakeholder"}: ${item.title}`);
	const burningTodayHeadline =
		headlines.burning.length > 0
			? headlines.burning
			: rankedItems.slice(0, 3).map(item => `${item.priority || "P1"} · ${item.title}`);

	const rawGoals = Array.isArray(parsedState.goals) ? (parsedState.goals as Array<Record<string, unknown>>) : [];
	const goals: CoordinatorGoalSummary[] =
		rawGoals.length > 0
			? rawGoals.map(g => {
					const id = String(g.id ?? "goal-work");
					const dom = normalizeCoordinatorDomain(id);
					return {
						id,
						goal: String(g.goal ?? id),
						domain: dom === "all" ? "work" : dom,
						state: String(g.state ?? "active"),
						nextAction: String(g.next_action ?? "Verify live source and execute highest-EV step."),
					};
				})
			: [];

	const selectedItem = opts.itemId ? rankedItems.find(item => item.id === opts.itemId) : rankedItems[0];
	const topDecisionCard = selectedItem ? buildDecisionCardForRankedItem(selectedItem, nowMs, baseAgentDir) : null;
	const elapsedMs = Math.round((performance.now() - t0) * 1000) / 1000;

	return {
		revision: typeof parsedState.revision === "number" ? parsedState.revision : 0,
		status: profileSource === "unavailable" ? "unavailable" : rankedItems.length ? "queue_loaded" : "queue_empty",
		updatedAt: typeof parsedState.updated_at === "string" ? parsedState.updated_at : "",
		statePath,
		briefPath,
		profileSource,
		domainFilter,
		totalOpenCount: rawOpenItems.length,
		activeRankedCount: rankedItems.length,
		staleE23Count: staleE23ItemIds.length,
		staleE23ItemIds,
		whoIsWaitingHeadline,
		burningTodayHeadline,
		goals,
		rankedItems,
		topDecisionCard,
		queueingSpeedupFactor: null,
		requiresHumanApproval: true,
		sendAuthorized: false,
		elapsedMs,
	};
}

export interface FormatCoordinatorHudOptions {
	mode?: "status" | "rank" | "fast-ack" | "verify";
	verifyResult?: RepairOutwardDraftResult;
	maxRows?: number;
}

/**
 * Formats a crisp TUI/CLI Coordinator HUD in Markdown showing:
 * 1. Who is waiting & SLA radar header
 * 2. Generalized cμ + Whittle Restless Bandit top ranked queue + E-23 flags
 * 3. Top decision card and proposed two-stage preparation
 * 4. 6-Gate Pragmatic Anti-Slop Verifier status
 */
export function formatCoordinatorHudMarkdown(
	snapshot: OmpCoordinatorSnapshot,
	options: FormatCoordinatorHudOptions = {},
): string {
	const lines: string[] = [];
	const mode = options.mode ?? "status";
	const maxRows = options.maxRows ?? 6;

	lines.push(
		`### 🧭 OMP Proactive Coordinator v10 · rev ${snapshot.revision} · domain=${snapshot.domainFilter} · ${snapshot.elapsedMs.toFixed(2)}ms`,
	);
	lines.push(
		`- **Queue (${snapshot.status})**: ${snapshot.activeRankedCount} active (${snapshot.totalOpenCount} total) · **Stale E-23 (>60m)**: ${snapshot.staleE23Count} · **Observed wait reduction**: unknown · **Send Guard**: \`requiresHumanApproval=true, sendAuthorized=false\``,
	);

	if (options.verifyResult) {
		const vr = options.verifyResult;
		const v = vr.verificationAfter;
		const before = vr.verificationBefore;
		lines.push("");
		lines.push(
			`#### 🛡️ Anti-Slop style ${v.stylePassed ? "PASS" : "FAIL"} · semantic not_checked · recipient=\`${vr.recipient}\` (${v.charCount}/${v.ceilingChars} chars)`,
		);
		for (const gate of before.gateList) {
			const icon = gate.passed ? "PASS" : "BLOCK";
			lines.push(`- \`${gate.id}\`: **${icon}** — ${gate.reason}`);
		}
		if (vr.originalText.trim() !== vr.repairedText.trim()) {
			lines.push(`- **Auto-Repaired Own-Hand Draft (${vr.repairedText.length} chars)**: \`${vr.repairedText}\``);
		} else {
			lines.push(
				`- **Unchanged Draft (${vr.repairedText.length} chars; semantic not_checked)**: \`${vr.repairedText}\``,
			);
		}
		if (mode === "verify") {
			return lines.join("\n");
		}
	}

	if (snapshot.whoIsWaitingHeadline.length > 0) {
		lines.push("");
		lines.push("#### 👀 Кто ждёт сейчас (SLA Radar)");
		for (const line of snapshot.whoIsWaitingHeadline.slice(0, 4)) {
			lines.push(`- ${line}`);
		}
	}

	lines.push("");
	lines.push("#### 📊 Whittle Restless Bandit + Generalized cμ Priority Queue");
	for (const item of snapshot.rankedItems.slice(0, maxRows)) {
		const e23Tag = item.staleE23 ? " · ⚠️ `E-23 (>60m refresh)`" : " · ✅ `fresh`";
		lines.push(
			`${item.rank}. **[${item.priority || "P1"}]** \`${item.id}\` — ${item.title} · score=${item.whittleIndex.toFixed(1)} · relay=\`:${item.relayPort}\`${e23Tag}`,
		);
	}

	if (snapshot.topDecisionCard) {
		const card = snapshot.topDecisionCard;
		lines.push("");
		lines.push(`#### 🎯 Слот внимания #1: ${card.title} (\`${card.itemId}\`)`);
		lines.push(`- **Ситуация**: ${card.situation}`);
		lines.push(`- **Решение**: ${card.decisionAsk}`);
		lines.push(`- **Prepared acknowledgment (not sent; response speed unknown)**: \`${card.fastAck.stage1AckText}\``);
		lines.push(`- **Stage-2 Background DAG**: \`${card.fastAck.stage2DagSpec.nodes.map(n => n.id).join(" -> ")}\``);
		for (const opt of card.options) {
			const gateBadge = `Style ${opt.verification.stylePassed ? "PASS" : "FAIL"} · semantic not_checked`;
			lines.push(
				`  - **[${opt.optionId}] ${opt.label}** [${gateBadge} · ${opt.verification.charCount}/${opt.verification.ceilingChars} chars]: \`${opt.draftText}\``,
			);
		}
	}

	return lines.join("\n");
}

export class OmpCoordinatorEngine {
	static rankCoordinatorQueueGcMu = rankCoordinatorQueueGcMu;
	static computeTwoStageFastAck = computeTwoStageFastAck;
	static planTwoStageFastAck = computeTwoStageFastAck;
	static verifyOutwardText6Gate = verifyOutwardText6Gate;
	static repairOutwardDraft = repairOutwardDraft;
	static loadLiveCoordinatorSnapshot = loadLiveCoordinatorSnapshot;
	static formatCoordinatorHudMarkdown = formatCoordinatorHudMarkdown;
	static detectLanguageDirection = detectLanguageDirection;
	static parseAndExecuteTranslateCommand = parseAndExecuteTranslateCommand;
	static setTranslateModeState = setTranslateModeState;
	static getTranslateModeState = getTranslateModeState;
	static transformInputIfTranslateModeActive = transformInputIfTranslateModeActive;
	static computeRealtimeDraftOutcomeProbabilities = computeRealtimeDraftOutcomeProbabilities;
	static simulateReplyVariantsOutcomeForecast = simulateReplyVariantsOutcomeForecast;
	static evaluateDraftConcernAllSides = evaluateDraftConcernAllSides;
	static checkOutwardSendCompletion = checkOutwardSendCompletion;

	rankCoordinatorQueueGcMu(
		items: readonly CoordinatorQueueItemInput[],
		nowMs: number = Date.now(),
	): RankedCoordinatorItem[] {
		return rankCoordinatorQueueGcMu(items, nowMs);
	}

	computeTwoStageFastAck(item: CoordinatorQueueItemInput, nowMs: number = Date.now()): TwoStageFastAckSpec {
		return computeTwoStageFastAck(item, nowMs);
	}

	planTwoStageFastAck(item: CoordinatorQueueItemInput, nowMs: number = Date.now()): TwoStageFastAckSpec {
		return computeTwoStageFastAck(item, nowMs);
	}

	verifyOutwardText6Gate(input: string | VerifyOutwardTextInput): OmpAntiSlopVerification {
		return verifyOutwardText6Gate(input);
	}

	repairOutwardDraft(input: string | VerifyOutwardTextInput): RepairOutwardDraftResult {
		return repairOutwardDraft(input);
	}

	loadLiveCoordinatorSnapshot(agentDirOrOptions?: string | LoadCoordinatorSnapshotOptions): OmpCoordinatorSnapshot {
		return loadLiveCoordinatorSnapshot(agentDirOrOptions);
	}

	formatCoordinatorHudMarkdown(snapshot: OmpCoordinatorSnapshot, options?: FormatCoordinatorHudOptions): string {
		return formatCoordinatorHudMarkdown(snapshot, options);
	}

	detectLanguageDirection(
		text: string,
		explicitTarget: TranslateTargetLang = "auto",
	): { detectedSourceLang: "ru" | "en" | "other"; resolvedTargetLang: Exclude<TranslateTargetLang, "auto"> } {
		return detectLanguageDirection(text, explicitTarget);
	}

	parseAndExecuteTranslateCommand(rawArgs: string): ParsedTranslateCommand {
		return parseAndExecuteTranslateCommand(rawArgs);
	}

	setTranslateModeState(params: { enabled: boolean; targetLang?: TranslateTargetLang }): TranslateModeState {
		return setTranslateModeState(params);
	}

	getTranslateModeState(): TranslateModeState {
		return getTranslateModeState();
	}

	transformInputIfTranslateModeActive(rawInput: string): {
		transformed: boolean;
		promptToSend: string;
		previewText: string;
		resolvedTargetLang?: string;
	} {
		return transformInputIfTranslateModeActive(rawInput);
	}

	computeRealtimeDraftOutcomeProbabilities(input: {
		text: string;
		recipient?: string;
		channel?: string;
		sourceAgeMinutes?: number;
	}): DraftOutcomeProbabilities {
		return computeRealtimeDraftOutcomeProbabilities(input);
	}

	simulateReplyVariantsOutcomeForecast(input: {
		variants?: Array<{ optionId: string; label: string; draftText: string }>;
		customText?: string;
		recipient?: string;
		rollouts?: number;
	}): ReplyVariantsForecastReport {
		return simulateReplyVariantsOutcomeForecast(input);
	}

	evaluateDraftConcernAllSides(input: {
		text: string;
		userConcernNote?: string;
		recipient?: string;
		channel?: string;
	}): ConcernEvaluationReport {
		return evaluateDraftConcernAllSides(input);
	}

	checkOutwardSendCompletion(input: Parameters<typeof checkOutwardSendCompletion>[0]): OutwardSendCompletionState {
		return checkOutwardSendCompletion(input);
	}

	applyDecision(params: {
		itemId?: string;
		optionId?: "A" | "B" | "C" | "FAST_ACK" | string;
		customDraftText?: string;
		recipient?: string;
		channel?: string;
		expectedTarget?: string;
		surface?: "chrome-relay" | "computer-use";
		agentDir?: string;
		nowMs?: number;
	}): CoordinatorDecideResult {
		const snapshot = loadLiveCoordinatorSnapshot({
			agentDir: params.agentDir,
			nowMs: params.nowMs,
		});
		if (params.itemId && !snapshot.rankedItems.some(item => item.id === params.itemId)) {
			throw new Error(`Coordinator item not found: ${params.itemId}`);
		}
		const rankedTarget = params.itemId
			? snapshot.rankedItems.find(i => i.id === params.itemId)
			: snapshot.rankedItems[0];
		if (!rankedTarget) throw new Error("Coordinator queue empty or unavailable.");

		const card = buildDecisionCardForRankedItem(rankedTarget, params.nowMs ?? Date.now(), params.agentDir);
		if (
			(params.expectedTarget !== undefined && params.expectedTarget !== card.target) ||
			(params.recipient !== undefined && params.recipient !== card.recipient) ||
			(params.channel !== undefined && params.channel !== card.channel)
		) {
			throw new Error("Coordinator destination changed; select the item again before preparing.");
		}
		const rawOpt = String(params.optionId ?? "A").toUpperCase();
		const optionId: "A" | "B" | "C" | "FAST_ACK" =
			rawOpt === "B" || rawOpt === "C" || rawOpt === "FAST_ACK" ? rawOpt : "A";

		const chosenOption =
			optionId === "FAST_ACK"
				? card.options.find(o => o.optionId === "B")
				: (card.options.find(o => o.optionId === optionId) ?? card.options[0]!);

		const rawText = params.customDraftText ?? chosenOption?.draftText ?? card.fastAck.stage1AckText;
		const repaired = repairOutwardDraft({
			text: rawText,
			recipient: params.recipient ?? card.recipient,
			channel: params.channel ?? card.channel,
		});

		const focusCheck = checkCanSwitchVisibleAppContext(card.itemId);
		if (!focusCheck.allowed || !rankedTarget.target?.trim() || !repaired.verificationAfter.stylePassed) {
			return {
				success: false,
				reason: !focusCheck.allowed
					? focusCheck.reason
					: !rankedTarget.target?.trim()
						? "Item has no destination target."
						: "Draft failed style checks; review the findings.",
				itemId: card.itemId,
				optionId,
				recipient: card.recipient,
				channel: card.channel,
				target: card.target,
				stagedText: "",
				requiresHumanApproval: true,
				sendAuthorized: false,
				verification: repaired.verificationAfter,
				deliveryTarget: {
					surface: params.surface ?? "chrome-relay",
					relayPort: card.relayPort,
					relayEmail: card.relayEmail,
					requireExplicitUserApproval: true,
					requiresHumanApproval: true,
					sendAuthorized: false,
				},
				timestamp: params.nowMs ?? Date.now(),
			};
		}
		acquireFocusContextLock({
			itemId: card.itemId,
			channel: card.channel,
			recipient: card.recipient,
			target: card.target,
			senderId: card.relayEmail,
			stagedDraftHash: hashOutwardDraft(repaired.repairedText),
			nowMs: params.nowMs,
		});
		recordCoordinatorMetricEvent({
			kind: "decision_recorded",
			optionId,
			agentDir: params.agentDir,
		});
		return {
			success: repaired.verificationAfter.stylePassed,
			itemId: card.itemId,
			optionId,
			recipient: card.recipient,
			channel: card.channel,
			target: card.target,
			stagedText: repaired.repairedText,
			requiresHumanApproval: true,
			sendAuthorized: false,
			verification: repaired.verificationAfter,
			deliveryTarget: {
				surface: params.surface ?? "chrome-relay",
				relayPort: card.relayPort,
				relayEmail: card.relayEmail,
				requireExplicitUserApproval: true,
				requiresHumanApproval: true,
				sendAuthorized: false,
			},
			timestamp: params.nowMs ?? Date.now(),
		};
	}
}

export const NO_STYLE_DRAFT_MESSAGE = "No draft available for style score.";

/** `/coord forecast` is not an alias: the name moved to the decision forecast, so say where each one lives. */
export const COORD_FORECAST_MOVED_MESSAGE =
	"/forecast is now the decision forecast (skill://forecast); the draft style score is /coord style.";

/** Draft or variants for `/coord style`, with the recipient they are aimed at. */
export interface CoordinatorStyleInput {
	variants?: Array<{ optionId: string; label: string; draftText: string }>;
	customText?: string;
	recipient: string;
	/** Item the drafted options answer; absent for free text. */
	itemId?: string;
}

/**
 * The explicit draft text wins; otherwise the top decision card's drafted options. Undefined when
 * neither exists: the style score refuses to score an invented draft, so callers must report that
 * instead of calling it (a throw from the TUI handler is a fatal unhandled rejection).
 */
export function resolveCoordinatorStyleInput(rest: string, agentDir?: string): CoordinatorStyleInput | undefined {
	if (rest) return { customText: rest, recipient: "general" };
	const card = loadLiveCoordinatorSnapshot({ agentDir }).topDecisionCard;
	const variants = (card?.options ?? [])
		.filter(opt => opt.draftText.trim().length > 0)
		.map(opt => ({ optionId: opt.optionId, label: opt.label, draftText: opt.draftText }));
	if (!card || variants.length === 0) return undefined;
	return { variants, recipient: card.recipient || "general", itemId: card.itemId };
}

export function runCoordinatorSlashCommand(rawArgs: string, agentDir?: string): string {
	const t0 = performance.now();
	const trimmed = rawArgs.trim();
	const tokens = trimmed.split(/\s+/).filter(Boolean);
	const sub = (tokens[0] ?? "status").toLowerCase();
	const rest = tokens.slice(1).join(" ").trim();

	if (sub === "park" || sub === "switch") {
		const lock = getFocusContextLockState();
		if (!rest || rest !== lock.activeItemId) return "Specify the current item id: /coord park <itemId> (or switch).";
		const state = releaseFocusContextLock({
			itemId: rest,
			reason: sub === "park" ? "user_skipped" : "user_switched",
		});
		return state.locked ? "Focus retained." : "Focus released by user choice; send status remains unverified.";
	}

	if (sub === "concern" || sub === "consern" || sub === "сомнение" || sub === "critique") {
		const snapshot = loadLiveCoordinatorSnapshot({ agentDir });
		// `/concern <leader> [text]` evaluates against that leader's profile (subcommands from the profile).
		const [firstToken = "", ...afterLeader] = rest.split(/\s+/);
		const leader = leaderByCommand(firstToken, loadCoordinatorProfile(agentDir));
		const concernText = leader ? afterLeader.join(" ").trim() : rest;
		const sampleText = concernText || snapshot.topDecisionCard?.options[0]?.draftText || "";
		if (!sampleText) return "No draft available for concern review.";
		const recipient = leader ? leader.key : rest ? "general" : snapshot.topDecisionCard?.recipient || "general";
		const channel = snapshot.topDecisionCard?.channel ?? "slack";
		const report = evaluateDraftConcernAllSides({
			text: sampleText,
			userConcernNote: concernText || undefined,
			recipient,
			channel,
		});
		return report.markdownSummary;
	}

	if (sub === "style") {
		const input = resolveCoordinatorStyleInput(rest, agentDir);
		if (!input) return NO_STYLE_DRAFT_MESSAGE;
		return simulateReplyVariantsOutcomeForecast({ ...input, agentDir }).markdownTable;
	}

	if (sub === "calibration" || sub === "калибровка" || sub === "calib") {
		return computeCoordinatorCalibration({ agentDir }).markdown;
	}

	if (sub === "forecast" || sub === "simulate" || sub === "прогноз" || sub === "исходы") {
		return COORD_FORECAST_MOVED_MESSAGE;
	}

	if (sub === "translate" || sub === "tr" || sub === "перевод") {
		const parsed = parseAndExecuteTranslateCommand(rest);
		if (parsed.mode === "toggle_off") {
			return [
				`### 🌐 OMP Universal Translator · Mode: \`OFF\``,
				`- **Sticky Translate Mode**: \`disabled\``,
				`- **Send Guard**: \`requiresHumanApproval=true, sendAuthorized=false\``,
			].join("\n");
		}
		if (parsed.mode === "toggle_on") {
			const dirLabel = parsed.targetLang === "auto" ? "RU ↔ EN (Auto)" : `→ ${parsed.targetLang.toUpperCase()}`;
			return [
				`### 🌐 OMP Universal Translator · Mode: \`ON (${dirLabel})\``,
				`- **Sticky Translate Mode**: \`enabled\` (\`targetLang=${parsed.targetLang}\`) — всё что напишешь дальше переводится автоматически`,
				`- **Send Guard**: \`requiresHumanApproval=true, sendAuthorized=false\``,
			].join("\n");
		}
		return [
			`### 🌐 OMP Universal Translator (\`${parsed.detectedSourceLang.toUpperCase()} → ${parsed.resolvedTargetLang.toUpperCase()}\`)`,
			`- **Direction**: \`${parsed.detectedSourceLang} -> ${parsed.resolvedTargetLang}\` (\`targetLang=${parsed.targetLang}\`)`,
			`- **Source**: ${parsed.sourceText}`,
			`- **Translation**: ${parsed.translatedText}`,
			`- **Send Guard**: \`requiresHumanApproval=true, sendAuthorized=false\``,
		].join("\n");
	}

	if (sub === "priority" || sub === "prio" || sub === "rt") {
		const targetTierArg = (tokens[1] ?? "status").toLowerCase();
		const status =
			targetTierArg === "status" || !tokens[1]
				? getSessionPriorityStatus()
				: setSessionPriority({ tier: normalizeSessionPriorityTier(targetTierArg) });
		const kernelReadback = readLinuxKernelScheduleReadback(status.pid);
		return [
			`### ⚡ OMP Realtime Session Scheduler (\`${status.tier.toUpperCase()}\`)`,
			`- **Session**: \`${status.sessionId}\` (PID \`${status.pid}\`)`,
			`- **CPU Affinity**: Target \`${status.cpuAffinityList}\` · Kernel Readback \`Cpus_allowed_list=${kernelReadback.actualCpuAffinityList ?? "not applied"}\` · UI cores kept free: \`${status.uiShieldProtected}\``,
			`- **OS Priority**: Target \`nice=${status.niceValue}\` (Kernel Readback \`nice=${kernelReadback.actualKernelNice ?? "not applied"}\`) · \`ioClass=${status.ioClass}\` · \`preemptionWeight=${status.preemptionWeight}\``,
			`- **Detail**: ${status.detail}`,
		].join("\n");
	}

	if (sub === "metrics" || sub === "telemetry") {
		const metrics = getCoordinatorProductMetrics(agentDir);
		return formatCoordinatorMetricsMarkdown(metrics);
	}

	if (sub === "situations" || sub === "matrix") {
		const matrix = verifyAllCoordinatorSituations();
		return [
			`### Proactive Coordinator Method Catalog (${matrix.totalSituations} definitions; live outcomes not checked)`,
			...matrix.results.map(
				r =>
					`- **\`${r.situation}\`** -> **${r.methodTitle}** (\`tier=${r.priorityTier}\`, \`target=${r.targetLatencySec}s\`, \`uiFrame=${r.uiFrameBudgetMs}ms\`)`,
			),
		].join("\n");
	}

	if (sub === "verify") {
		const snapshot = loadLiveCoordinatorSnapshot({ agentDir });
		const sampleText = rest || snapshot.topDecisionCard?.options[0]?.draftText || "";
		if (!sampleText) return "No draft available for verification.";
		const recipient = snapshot.topDecisionCard?.recipient ?? executiveLeaders()[0]?.key ?? "general";
		const verifyResult = repairOutwardDraft({
			text: sampleText,
			recipient,
			sourceAgeMinutes: 0,
		});
		recordCoordinatorMetricEvent({
			kind: "antislop_repair",
			passedBefore: verifyResult.verificationBefore.stylePassed,
			passedAfter: verifyResult.verificationAfter.stylePassed,
			agentDir,
		});
		return formatCoordinatorHudMarkdown(snapshot, {
			mode: "verify",
			verifyResult,
		});
	}

	if (sub === "fast-ack" || sub === "fastack" || sub === "ack") {
		const snapshot = loadLiveCoordinatorSnapshot({ agentDir });
		const target = rest ? snapshot.rankedItems.find(i => i.id === rest) : snapshot.rankedItems[0];
		if (!target) {
			return "No active coordinator items found.";
		}
		const fastAck = computeTwoStageFastAck(target);
		recordCoordinatorMetricEvent({
			kind: "fast_ack",
			latencyMs: performance.now() - t0,
			agentDir,
		});
		return [
			`### Prepared acknowledgment · \`${fastAck.itemId}\` (not sent)`,
			`- **Recipient**: \`${fastAck.recipient}\` via \`${fastAck.target}\` (Chrome Relay \`:${fastAck.relayPort}\` · \`${fastAck.relayEmail}\`)`,
			`- **Send Guard**: \`requiresHumanApproval=${fastAck.requiresHumanApproval}\`, \`sendAuthorized=${fastAck.sendAuthorized}\``,
			`- **Stage-1 Ack (${fastAck.stage1AckText.length}/${fastAck.stage1Verification.ceilingChars} chars · style ${fastAck.stage1Verification.stylePassed ? "PASS" : "FAIL"} · semantic not_checked)**: \`${fastAck.stage1AckText}\``,
			"- **Observed wait reduction**: unknown; no baseline/response observations.",
			`- **Stage-2 Background Prep DAG (\`${fastAck.stage2DagSpec.dagId}\`)**:`,
			...fastAck.stage2DagSpec.nodes.map(n => `  - \`${n.id}\` [${n.agent} · ${n.timeoutSec}s]: ${n.task}`),
		].join("\n");
	}

	if (sub === "rank") {
		const snapshot = loadLiveCoordinatorSnapshot({ agentDir });
		recordCoordinatorMetricEvent({
			kind: "hud_render",
			latencyMs: performance.now() - t0,
			agentDir,
		});
		return formatCoordinatorHudMarkdown(snapshot, { mode: "rank", maxRows: 12 });
	}

	const domain = normalizeCoordinatorDomain(sub);
	const snapshot = loadLiveCoordinatorSnapshot({
		agentDir,
		domain: domain !== "all" ? domain : "all",
	});
	recordCoordinatorMetricEvent({
		kind: "hud_render",
		latencyMs: performance.now() - t0,
		agentDir,
	});
	const topDraft = snapshot.topDecisionCard?.options[0]?.draftText;
	const verifyResult = topDraft
		? repairOutwardDraft({
				text: topDraft,
				recipient: snapshot.topDecisionCard?.recipient,
				sourceAgeMinutes: 0,
			})
		: undefined;
	return formatCoordinatorHudMarkdown(snapshot, {
		mode: "status",
		verifyResult,
	});
}

export function formatCoordinatorPlainStatus(snapshot: OmpCoordinatorSnapshot): string {
	const top = snapshot.topDecisionCard;
	const topLabel = top ? `#1 [${top.priority}] ${top.title} (${top.itemId})` : "очередь пуста";
	return [
		`🧭 Координатор (Multitask ON) · В очереди: ${snapshot.activeRankedCount} активных (${snapshot.staleE23Count} требуют живого <60m чтения) · ${snapshot.elapsedMs.toFixed(1)}ms`,
		`🎯 Слот внимания: ${topLabel}`,
	].join("\n");
}

export function buildCoordinatorKickoffPrompt(rawArgs: string, agentDir?: string): string {
	const trimmed = rawArgs.trim();
	const domain = normalizeCoordinatorDomain(trimmed.split(/\s+/)[0] ?? "all");
	const snapshot = loadLiveCoordinatorSnapshot({
		agentDir,
		domain,
	});
	const hud = formatCoordinatorHudMarkdown(snapshot, { mode: "status", maxRows: 5 });
	const topIds = snapshot.rankedItems.slice(0, 3).map(it => it.id);
	let skillBody = "";
	const skillCandidates = [
		path.join(agentDir ?? getAgentDir(), "skills", "coordinator", "SKILL.md"),
		path.join(os.homedir(), ".omp", "agent", "skills", "coordinator", "SKILL.md"),
	];
	for (const candidate of skillCandidates) {
		try {
			if (fsSync.existsSync(candidate)) {
				skillBody = fsSync.readFileSync(candidate, "utf8");
				break;
			}
		} catch {
			// Ignore
		}
	}
	return [
		`[IMPORTANT: User invoked the "coordinator" workflow in Multitask mode (${trimmed ? `args: "${trimmed}"` : "all domains"}). Execute immediately without stopping.]`,
		skillBody,
		"",
		"---",
		"# Предвычисленный срез очереди Coordinator v10 (<5ms):",
		hud,
		"",
		"# Обязательный шаг сейчас (Multitask):",
		`1. Сразу запусти в фоне пакет \`task\` (2–3 параллельных субагента \`scout\`) для живой дельта-проверки (<60 мин) следующих пунктов очереди (${topIds.slice(1).join(", ") || "top-2"}) и прочитай карточку/источник верхнего пункта \`${topIds[0] ?? "top-1"}\`.`,
		"2. Выведи в чат понятный, читаемый полный разбор решения (`## Экран` по формату координатора: кто ждёт, табло `metrics.py board --since-last`, критический путь, ситуация, проверенные факты, таблица вариантов A/B/C, рекомендация и точный предлагаемый текст).",
		`3. Сразу после текста разбора вызови инструмент \`ask\` (\`id: "coord-${topIds[0] ?? "item"}"\`, варианты A / B / C без поля preview) для принятия решения ${loadCoordinatorProfile(agentDir).userName.instrumental} в 1 клик.`,
	].join("\n");
}
