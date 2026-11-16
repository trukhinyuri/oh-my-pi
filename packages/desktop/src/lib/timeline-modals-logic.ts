import type {
	OmpAutomationInfo,
	OmpPluginInfo,
	OmpBaseMode,
	OmpSkillInfo,
	OmpTimelineItem,
	PlanTimelineItem,
	PsiScenarioTimelineItem,
	ToolDiffBlock,
} from "../types";

export interface DiffLineEntry {
	type: "context" | "add" | "del";
	oldLine?: number;
	newLine?: number;
	text: string;
}

export interface ComputedUnifiedDiff {
	lines: DiffLineEntry[];
	added: number;
	deleted: number;
}

/**
 * Computes a clean line-by-line unified diff between oldText and newText.
 */
export function computeUnifiedDiffLines(oldText: string, newText: string): ComputedUnifiedDiff {
	const oldLines = oldText ? oldText.split("\n") : [];
	const newLines = newText ? newText.split("\n") : [];

	const m = oldLines.length;
	const n = newLines.length;

	// Fast LCS matrix for reasonable file sizes; fallback prefix/suffix diff for very large files
	if (m * n > 250_000) {
		let start = 0;
		while (start < m && start < n && oldLines[start] === newLines[start]) {
			start++;
		}
		let endOld = m - 1;
		let endNew = n - 1;
		while (endOld >= start && endNew >= start && oldLines[endOld] === newLines[endNew]) {
			endOld--;
			endNew--;
		}
		const result: DiffLineEntry[] = [];
		let added = 0;
		let deleted = 0;
		for (let i = Math.max(0, start - 3); i < start; i++) {
			result.push({ type: "context", oldLine: i + 1, newLine: i + 1, text: oldLines[i] ?? "" });
		}
		for (let i = start; i <= endOld; i++) {
			result.push({ type: "del", oldLine: i + 1, text: oldLines[i] ?? "" });
			deleted++;
		}
		for (let i = start; i <= endNew; i++) {
			result.push({ type: "add", newLine: i + 1, text: newLines[i] ?? "" });
			added++;
		}
		const tailEnd = Math.min(m, endOld + 4);
		for (let i = endOld + 1; i < tailEnd; i++) {
			const offset = i - (endOld + 1);
			result.push({
				type: "context",
				oldLine: i + 1,
				newLine: endNew + 2 + offset,
				text: oldLines[i] ?? "",
			});
		}
		return { lines: result, added, deleted };
	}

	const dp: Uint16Array[] = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
	for (let i = m - 1; i >= 0; i--) {
		const row = dp[i]!;
		const nextRow = dp[i + 1]!;
		for (let j = n - 1; j >= 0; j--) {
			if (oldLines[i] === newLines[j]) {
				row[j] = (nextRow[j + 1] ?? 0) + 1;
			} else {
				const down = nextRow[j] ?? 0;
				const right = row[j + 1] ?? 0;
				row[j] = down >= right ? down : right;
			}
		}
	}

	const allLines: DiffLineEntry[] = [];
	let i = 0;
	let j = 0;
	let added = 0;
	let deleted = 0;

	while (i < m && j < n) {
		if (oldLines[i] === newLines[j]) {
			allLines.push({ type: "context", oldLine: i + 1, newLine: j + 1, text: oldLines[i] ?? "" });
			i++;
			j++;
		} else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) {
			allLines.push({ type: "del", oldLine: i + 1, text: oldLines[i] ?? "" });
			deleted++;
			i++;
		} else {
			allLines.push({ type: "add", newLine: j + 1, text: newLines[j] ?? "" });
			added++;
			j++;
		}
	}
	while (i < m) {
		allLines.push({ type: "del", oldLine: i + 1, text: oldLines[i] ?? "" });
		deleted++;
		i++;
	}
	while (j < n) {
		allLines.push({ type: "add", newLine: j + 1, text: newLines[j] ?? "" });
		added++;
		j++;
	}

	return { lines: allLines, added, deleted };
}

// ============================================================================
// D-06 & D-22: PlanReviewCard CTA eligibility & resolved-state derivation
// ============================================================================

export function isPlanCtaEligible(item: Pick<PlanTimelineItem, "elicitationRequestId"> | null | undefined): boolean {
	if (!item) return false;
	const id = item.elicitationRequestId;
	if (id === undefined || id === null) return false;
	if (typeof id === "number") return Number.isFinite(id);
	if (typeof id === "string") return id.trim().length > 0;
	return false;
}

export function derivePlanResolvedChoice(
	item: Pick<PlanTimelineItem, "resolvedChoice"> | null | undefined,
	localChoice?: string,
): string | undefined {
	if (item && typeof item.resolvedChoice === "string" && item.resolvedChoice.trim().length > 0) {
		return item.resolvedChoice;
	}
	if (typeof localChoice === "string" && localChoice.trim().length > 0) {
		return localChoice;
	}
	return undefined;
}

export function syncPlanLocalChoice(
	prevPropChoice: string | undefined,
	nextPropChoice: string | undefined,
	currentLocalChoice: string | undefined,
): string | undefined {
	if (nextPropChoice !== undefined && nextPropChoice.trim().length > 0) {
		return nextPropChoice;
	}
	if (prevPropChoice !== nextPropChoice) {
		return nextPropChoice;
	}
	return currentLocalChoice;
}

export function shouldShowPlanCtaButtons(
	item: Pick<PlanTimelineItem, "elicitationRequestId" | "resolvedChoice"> | null | undefined,
	localChoice?: string,
): boolean {
	if (!isPlanCtaEligible(item)) return false;
	return derivePlanResolvedChoice(item, localChoice) === undefined;
}

// ============================================================================
// D-19: Card RPC deduplication (one call per user action)
// ============================================================================

export type ElicitationResponder = (
	requestId: string | number,
	action: "accept" | "decline" | "cancel",
	content?: Record<string, unknown>,
) => void | Promise<unknown>;

export interface PlanActionDispatchParams {
	item: Pick<PlanTimelineItem, "elicitationRequestId" | "resolvedChoice">;
	localChoice?: string;
	sessionId?: string;
	refineNote?: string;
	/** Base-mode callbacks. Plan decisions never call them: the agent changes mode when it accepts the answer. */
	onSelectSessionMode?: (mode: OmpBaseMode) => void | Promise<unknown>;
	setExtendedModeBridge?: (params: { sessionId: string; mode: OmpBaseMode }) => unknown;
	onRespondElicitation?: ElicitationResponder;
	respondElicitationBridge?: (params: {
		requestId: string | number;
		action: "accept" | "decline" | "cancel";
		content?: Record<string, unknown>;
	}) => unknown;
}

function invokeSingleElicitationResponse(
	params: PlanActionDispatchParams,
	requestId: string | number,
	action: "accept" | "decline" | "cancel",
	content: Record<string, unknown>,
): void {
	if (params.onRespondElicitation) {
		void params.onRespondElicitation(requestId, action, content);
	} else if (params.respondElicitationBridge) {
		void params.respondElicitationBridge({ requestId, action, content });
	}
}

export type PlanDecision = "approve" | "approve_parallel" | "refine";

const PLAN_DECISION_VALUES: Record<PlanDecision, string> = {
	approve: "Approve and execute",
	approve_parallel: "Approve and build in parallel (Multitask)",
	refine: "Refine plan",
};

/**
 * The answer a plan card sends to the agent's approval request — the one definition used by the
 * PlanReviewCard and by the dispatch helpers below.
 *
 * The agent approves on the approve value OR the approve decision, so a refinement must carry neither.
 * "Build in Parallel" needs nothing else from the client: on this answer the agent leaves Plan and arms
 * Multitask itself. Multitask is an overlay, never a base mode to select.
 */
export function planDecisionContent(decision: PlanDecision, refineNote?: string): Record<string, unknown> {
	return {
		value: PLAN_DECISION_VALUES[decision],
		decision,
		...(decision === "approve_parallel" ? { multitask: true } : {}),
		...(decision === "refine" ? { feedback: (refineNote ?? "").trim() } : {}),
	};
}

export function dispatchPlanApprove(params: PlanActionDispatchParams): string | undefined {
	if (!shouldShowPlanCtaButtons(params.item, params.localChoice)) {
		return undefined;
	}
	const requestId = params.item.elicitationRequestId!;
	invokeSingleElicitationResponse(params, requestId, "accept", planDecisionContent("approve"));
	return "approved";
}

export function dispatchPlanBuildInParallel(params: PlanActionDispatchParams): string | undefined {
	if (!shouldShowPlanCtaButtons(params.item, params.localChoice)) {
		return undefined;
	}
	const requestId = params.item.elicitationRequestId!;
	invokeSingleElicitationResponse(params, requestId, "accept", planDecisionContent("approve_parallel"));
	return PLAN_DECISION_VALUES.approve_parallel;
}

export function dispatchPlanRefine(params: PlanActionDispatchParams): string | undefined {
	if (!shouldShowPlanCtaButtons(params.item, params.localChoice)) {
		return undefined;
	}
	const trimmed = (params.refineNote ?? "").trim();
	if (!trimmed) {
		return undefined;
	}
	const requestId = params.item.elicitationRequestId!;
	invokeSingleElicitationResponse(params, requestId, "accept", planDecisionContent("refine", trimmed));
	return `Refined: ${trimmed}`;
}

export interface PsiNodeUpdatePayload {
	nodeId: string;
	updateKind: "hard_observation" | "virtual_evidence" | "jeffrey_soft_evidence" | "atms_toggle";
	observedState?: 0 | 1;
	doValue?: number;
	targetMarginal?: [number, number];
}

export interface DispatchPsiNodeUpdateParams {
	scenarioId: string;
	sessionId?: string;
	update: PsiNodeUpdatePayload;
	onUpdatePsiScenario?: (scenarioId: string, update: PsiNodeUpdatePayload) => void | Promise<unknown>;
	acpExt?: <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>;
}

export interface DispatchPsiNodeUpdateResult {
	ok: boolean;
	handledByCallback: boolean;
	updated?: Partial<PsiScenarioTimelineItem>;
	errorMessage: string | null;
}

export async function dispatchPsiNodeUpdate(params: DispatchPsiNodeUpdateParams): Promise<DispatchPsiNodeUpdateResult> {
	if (params.onUpdatePsiScenario) {
		try {
			await params.onUpdatePsiScenario(params.scenarioId, params.update);
			return {
				ok: true,
				handledByCallback: true,
				errorMessage: null,
			};
		} catch (err) {
			return {
				ok: false,
				handledByCallback: true,
				errorMessage: err instanceof Error ? err.message : String(err),
			};
		}
	}

	if (!params.acpExt) {
		return {
			ok: false,
			handledByCallback: false,
			errorMessage: "Psi update failed: backend bridge unavailable.",
		};
	}

	try {
		const res = await params.acpExt<Partial<PsiScenarioTimelineItem> & Record<string, unknown>>("_omp/psi/update", {
			scenarioId: params.scenarioId,
			...params.update,
			sessionId: params.sessionId,
		});
		const check = evaluateAcpMutationResult(res, "Psi scenario update");
		if (!check.ok) {
			return {
				ok: false,
				handledByCallback: false,
				errorMessage: check.errorMessage,
			};
		}
		if (!res || !res.outcomeCredal || typeof res.outcomeCredal.point !== "number") {
			return {
				ok: false,
				handledByCallback: false,
				errorMessage: "Psi scenario update returned incomplete credal state.",
			};
		}
		return {
			ok: true,
			handledByCallback: false,
			updated: res,
			errorMessage: null,
		};
	} catch (err) {
		return {
			ok: false,
			handledByCallback: false,
			errorMessage: err instanceof Error ? err.message : String(err),
		};
	}
}

export interface DispatchPsiCommitParams {
	scenarioId: string;
	sessionId?: string;
	onCommitPsiScenario?: (scenarioId: string) => void | Promise<unknown>;
	acpExt?: <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>;
}

export interface DispatchPsiCommitResult {
	ok: boolean;
	committed: boolean;
	errorMessage: string | null;
}

export async function dispatchPsiCommit(params: DispatchPsiCommitParams): Promise<DispatchPsiCommitResult> {
	if (params.onCommitPsiScenario) {
		try {
			await params.onCommitPsiScenario(params.scenarioId);
			return {
				ok: true,
				committed: true,
				errorMessage: null,
			};
		} catch (err) {
			return {
				ok: false,
				committed: false,
				errorMessage: err instanceof Error ? err.message : String(err),
			};
		}
	}

	if (!params.acpExt) {
		return {
			ok: false,
			committed: false,
			errorMessage: "Psi commit failed: backend bridge unavailable.",
		};
	}

	try {
		const res = await params.acpExt<Record<string, unknown>>("_omp/psi/commit", {
			scenarioId: params.scenarioId,
			sessionId: params.sessionId,
		});
		const check = evaluateAcpMutationResult(res, "Psi commit");
		if (!check.ok) {
			return {
				ok: false,
				committed: false,
				errorMessage: check.errorMessage,
			};
		}
		return {
			ok: true,
			committed: true,
			errorMessage: null,
		};
	} catch (err) {
		return {
			ok: false,
			committed: false,
			errorMessage: err instanceof Error ? err.message : String(err),
		};
	}
}

// ============================================================================
// D-10: PsiScenarioCard display & non-fabrication helpers
// ============================================================================

export interface DerivedPsiCardMetrics {
	priorGroundingLabel: string;
	bssLabel: string;
	credalStatusLabel: string;
	eceLabel: string | null;
	isDeBruijnVerified: boolean;
	isZ3Verified: boolean;
	verificationBadgeLabel: string;
	hpcBackendLabel: string | null;
	rolloutCountLabel: string;
	euLabel: string;
	hasValidCredal: boolean;
	credalIntervalLabel: string;
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

export function derivePsiCardMetrics(
	scenario: (Partial<PsiScenarioTimelineItem> & { z3Consistent?: boolean }) | null | undefined,
): DerivedPsiCardMetrics {
	const priorGroundingLabel =
		scenario && typeof scenario.priorGroundingStatus === "string" && scenario.priorGroundingStatus.trim().length > 0
			? scenario.priorGroundingStatus
			: "unknown";

	const bssLabel =
		scenario && isFiniteNumber(scenario.brierSkillScore)
			? `BSS ${(scenario.brierSkillScore >= 0 ? "+" : "") + scenario.brierSkillScore.toFixed(3)}`
			: "BSS unknown";

	const epistemicStatus = scenario?.outcomeCredal?.epistemicStatus;
	const credalStatusLabel =
		typeof epistemicStatus === "string" && epistemicStatus.trim().length > 0 ? epistemicStatus : "unknown";

	const eceLabel =
		scenario && isFiniteNumber(scenario.expectedCalibrationError)
			? `ECE ${scenario.expectedCalibrationError.toFixed(3)}`
			: null;

	const isDeBruijnVerified = scenario?.deBruijnVerifiedF0 === true;
	const isZ3Verified = scenario?.z3Consistent === true;

	let verificationBadgeLabel = "unverified";
	if (isDeBruijnVerified && isZ3Verified) {
		verificationBadgeLabel = "f=0 · Z3 verified";
	} else if (isDeBruijnVerified) {
		verificationBadgeLabel = "f=0 verified";
	} else if (isZ3Verified) {
		verificationBadgeLabel = "Z3 verified";
	}

	const rawHpcBackend = scenario?.criticalPath?.hpcBackend;
	const hpcBackendLabel = typeof rawHpcBackend === "string" && rawHpcBackend.trim().length > 0 ? rawHpcBackend : null;

	const rolloutCount = scenario?.criticalPath?.rolloutCount;
	const rolloutCountLabel = isFiniteNumber(rolloutCount) ? `${rolloutCount} QMC Rollouts` : "rollouts unknown";

	const euLabel = isFiniteNumber(scenario?.riskAdjustedEu) ? scenario.riskAdjustedEu.toFixed(1) : "unknown";

	const low = scenario?.outcomeCredal?.low;
	const point = scenario?.outcomeCredal?.point;
	const high = scenario?.outcomeCredal?.high;
	const hasValidCredal = isFiniteNumber(low) && isFiniteNumber(point) && isFiniteNumber(high);
	const credalIntervalLabel = hasValidCredal
		? `[${(low * 100).toFixed(1)}%, ${(point * 100).toFixed(1)}%, ${(high * 100).toFixed(1)}%]`
		: "unknown";

	return {
		priorGroundingLabel,
		bssLabel,
		credalStatusLabel,
		eceLabel,
		isDeBruijnVerified,
		isZ3Verified,
		verificationBadgeLabel,
		hpcBackendLabel,
		rolloutCountLabel,
		euLabel,
		hasValidCredal,
		credalIntervalLabel,
	};
}

export function formatNodeCriticality(
	criticalityIndexByNode: Record<string, number> | undefined,
	nodeId: string,
): string {
	const raw = criticalityIndexByNode?.[nodeId];
	if (isFiniteNumber(raw)) {
		return `${(raw * 100).toFixed(0)}%`;
	}
	return "unknown";
}

// ============================================================================
// D-17: turnDiffSummary per-turn memoization & row comparator
// ============================================================================

export interface DiffStatsEntry {
	path: string;
	added: number;
	deleted: number;
}

export interface TurnDiffSummaryResult {
	filesCount: number;
	totalAdded: number;
	totalDeleted: number;
	files: string[];
}

export interface TurnDiffCache {
	itemStatsById: Map<string, { hash: string; stats: DiffStatsEntry[] }>;
	blockLinesByKey: Map<string, ComputedUnifiedDiff>;
	lastTurnKey?: string;
	lastSummary?: TurnDiffSummaryResult;
	computeCount: number;
}

export function createTurnDiffCache(): TurnDiffCache {
	return {
		itemStatsById: new Map(),
		blockLinesByKey: new Map(),
		computeCount: 0,
	};
}

function fnv1a32(input: string, seed = 0x811c9dc5): number {
	let hash = seed >>> 0;
	for (let i = 0; i < input.length; i++) {
		hash ^= input.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash >>> 0;
}

export function hashDiffBlock(block: ToolDiffBlock): string {
	const path = block.path ?? "";
	const oldText = block.oldText ?? "";
	const newText = block.newText ?? "";
	const h1 = fnv1a32(path);
	const h2 = fnv1a32(oldText, h1 ^ 0x9e3779b9);
	const h3 = fnv1a32(newText, h2 ^ 0x85ebca6b);
	return `${path}:${oldText.length}:${newText.length}:${h2.toString(16)}:${h3.toString(16)}`;
}

export function hashDiffContent(diffs: readonly ToolDiffBlock[]): string {
	if (!diffs || diffs.length === 0) return "empty";
	let hA = 0x811c9dc5;
	let hB = 0x9e3779b9;
	let totalLen = 0;
	for (let i = 0; i < diffs.length; i++) {
		const d = diffs[i]!;
		const blockHash = hashDiffBlock(d);
		hA = fnv1a32(blockHash, hA);
		hB = fnv1a32(blockHash, hB ^ (i + 1));
		totalLen += (d.oldText?.length ?? 0) + (d.newText?.length ?? 0);
	}
	return `${diffs.length}:${totalLen}:${hA.toString(16)}:${hB.toString(16)}`;
}

export function extractCurrentTurnItems(timelineItems: readonly OmpTimelineItem[]): readonly OmpTimelineItem[] {
	for (let i = timelineItems.length - 1; i >= 0; i--) {
		if (timelineItems[i]?.kind === "user") {
			return timelineItems.slice(i + 1);
		}
	}
	return timelineItems;
}

export function computeTurnDiffSummaryCached(
	timelineItems: readonly OmpTimelineItem[],
	cache: TurnDiffCache,
	diffFn: (oldText: string, newText: string) => { added: number; deleted: number } = computeUnifiedDiffLines,
): TurnDiffSummaryResult {
	const turnItems = extractCurrentTurnItems(timelineItems);
	const diffToolItems: Array<{ id: string; diffs: ToolDiffBlock[]; hash: string }> = [];
	const keyParts: string[] = [];

	for (let i = 0; i < turnItems.length; i++) {
		const item = turnItems[i];
		if (item && item.kind === "tool_call" && item.diffs && item.diffs.length > 0) {
			const hash = hashDiffContent(item.diffs);
			diffToolItems.push({ id: item.id, diffs: item.diffs, hash });
			keyParts.push(`${item.id}@${hash}`);
		}
	}

	const turnKey = keyParts.join("|");
	if (cache.lastTurnKey === turnKey && cache.lastSummary) {
		return cache.lastSummary;
	}

	const fileStats = new Map<string, { added: number; deleted: number }>();
	for (let i = 0; i < diffToolItems.length; i++) {
		const entry = diffToolItems[i]!;
		let cached = cache.itemStatsById.get(entry.id);
		if (!cached || cached.hash !== entry.hash) {
			const stats: DiffStatsEntry[] = [];
			for (let j = 0; j < entry.diffs.length; j++) {
				const d = entry.diffs[j]!;
				const computed = diffFn(d.oldText, d.newText);
				cache.computeCount++;
				stats.push({
					path: d.path,
					added: computed.added,
					deleted: computed.deleted,
				});
			}
			cached = { hash: entry.hash, stats };
			cache.itemStatsById.set(entry.id, cached);
		}
		for (let j = 0; j < cached.stats.length; j++) {
			const st = cached.stats[j]!;
			const prev = fileStats.get(st.path) ?? { added: 0, deleted: 0 };
			fileStats.set(st.path, {
				added: prev.added + st.added,
				deleted: prev.deleted + st.deleted,
			});
		}
	}

	let totalAdded = 0;
	let totalDeleted = 0;
	for (const st of fileStats.values()) {
		totalAdded += st.added;
		totalDeleted += st.deleted;
	}

	const summary: TurnDiffSummaryResult = {
		filesCount: fileStats.size,
		totalAdded,
		totalDeleted,
		files: Array.from(fileStats.keys()),
	};
	cache.lastTurnKey = turnKey;
	cache.lastSummary = summary;
	return summary;
}

export function computeDiffBlockLinesCached(
	itemId: string,
	blockIndex: number,
	block: ToolDiffBlock,
	cache: TurnDiffCache,
	diffFn: (oldText: string, newText: string) => ComputedUnifiedDiff = computeUnifiedDiffLines,
): ComputedUnifiedDiff {
	const key = `${itemId}:${blockIndex}:${hashDiffBlock(block)}`;
	const existing = cache.blockLinesByKey.get(key);
	if (existing) {
		return existing;
	}
	const computed = diffFn(block.oldText, block.newText);
	cache.computeCount++;
	cache.blockLinesByKey.set(key, computed);
	return computed;
}

export function areTimelineRowPropsEqual<T extends { item: OmpTimelineItem; sessionId?: string }>(
	prev: T,
	next: T,
): boolean {
	if (prev.item !== next.item) return false;
	if (prev.sessionId !== next.sessionId) return false;
	const prevKeys = Object.keys(prev) as Array<keyof T>;
	const nextKeys = Object.keys(next) as Array<keyof T>;
	if (prevKeys.length !== nextKeys.length) return false;
	for (let i = 0; i < prevKeys.length; i++) {
		const k = prevKeys[i]!;
		if (k === "item" || k === "sessionId") continue;
		if (prev[k] !== next[k]) return false;
	}
	return true;
}

// ============================================================================
// D-11 / BC-07: ModalsAndPages toggle / addMarketplace RPC & rollback helpers
// ============================================================================

export const PLUGIN_MANAGE_METHOD = "_omp/plugins/manage" as const;
export const AUTOMATION_TOGGLE_METHOD = "_omp/automations/toggle" as const;
export const SKILL_TOGGLE_METHOD = "_omp/skills/toggle" as const;
export const SKILL_ADD_MARKETPLACE_METHOD = "_omp/skills/addMarketplace" as const;

export interface AcpMutationEvaluation {
	ok: boolean;
	errorMessage: string | null;
}

export function evaluateAcpMutationResult(res: unknown, actionLabel: string): AcpMutationEvaluation {
	if (res === null || res === undefined || typeof res !== "object") {
		return {
			ok: false,
			errorMessage: `${actionLabel} failed: no response from backend.`,
		};
	}
	const record = res as Record<string, unknown>;
	if (record.unsupported === true) {
		const detail =
			typeof record.error === "string" && record.error.trim().length > 0 ? `: ${record.error.trim()}` : ".";
		return {
			ok: false,
			errorMessage: `${actionLabel} is not supported by the current backend${detail}`,
		};
	}
	if (record.success === false) {
		const detail =
			typeof record.error === "string" && record.error.trim().length > 0
				? record.error.trim()
				: `${actionLabel} failed.`;
		return {
			ok: false,
			errorMessage: detail,
		};
	}
	if (typeof record.error === "string" && record.error.trim().length > 0) {
		return {
			ok: false,
			errorMessage: record.error.trim(),
		};
	}
	return {
		ok: true,
		errorMessage: null,
	};
}

export type AcpExtInvoker = <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>;

export interface RollbackMutationOutcome<T> {
	optimistic: T;
	final: T;
	ok: boolean;
	errorMessage: string | null;
}

export async function togglePluginWithRollback(
	plugins: OmpPluginInfo[],
	pluginId: string,
	acpExt?: AcpExtInvoker,
	onOptimistic?: (optimistic: OmpPluginInfo[]) => void,
): Promise<RollbackMutationOutcome<OmpPluginInfo[]>> {
	const target = plugins.find(p => p.id === pluginId);
	if (!target) {
		return {
			optimistic: plugins,
			final: plugins,
			ok: false,
			errorMessage: `Plugin "${pluginId}" not found.`,
		};
	}
	const nextEnabled = !target.enabled;
	const optimistic = plugins.map(p => (p.id === pluginId ? { ...p, enabled: nextEnabled } : p));
	onOptimistic?.(optimistic);

	if (!acpExt) {
		return {
			optimistic,
			final: plugins,
			ok: false,
			errorMessage: `Cannot toggle plugin "${target.name}": backend bridge unavailable.`,
		};
	}

	try {
		const res = await acpExt(PLUGIN_MANAGE_METHOD, {
			id: pluginId,
			enabled: nextEnabled,
		});
		const evaluation = evaluateAcpMutationResult(res, `Toggling plugin "${target.name}"`);
		if (!evaluation.ok) {
			return {
				optimistic,
				final: plugins,
				ok: false,
				errorMessage: evaluation.errorMessage,
			};
		}
		return {
			optimistic,
			final: optimistic,
			ok: true,
			errorMessage: null,
		};
	} catch (err) {
		return {
			optimistic,
			final: plugins,
			ok: false,
			errorMessage: err instanceof Error ? err.message : String(err),
		};
	}
}

export async function toggleSkillWithRollback(
	skills: OmpSkillInfo[],
	skillName: string,
	acpExt?: AcpExtInvoker,
	onOptimistic?: (optimistic: OmpSkillInfo[]) => void,
): Promise<RollbackMutationOutcome<OmpSkillInfo[]>> {
	const target = skills.find(s => s.name === skillName);
	if (!target) {
		return {
			optimistic: skills,
			final: skills,
			ok: false,
			errorMessage: `Skill "${skillName}" not found.`,
		};
	}
	const nextEnabled = !target.enabled;
	const optimistic = skills.map(s => (s.name === skillName ? { ...s, enabled: nextEnabled } : s));
	onOptimistic?.(optimistic);

	if (!acpExt) {
		return {
			optimistic,
			final: skills,
			ok: false,
			errorMessage: `Cannot toggle skill "${skillName}": backend bridge unavailable.`,
		};
	}

	try {
		const res = await acpExt(SKILL_TOGGLE_METHOD, {
			name: skillName,
			enabled: nextEnabled,
		});
		const evaluation = evaluateAcpMutationResult(res, `Toggling skill "${skillName}"`);
		if (!evaluation.ok) {
			return {
				optimistic,
				final: skills,
				ok: false,
				errorMessage: evaluation.errorMessage,
			};
		}
		return {
			optimistic,
			final: optimistic,
			ok: true,
			errorMessage: null,
		};
	} catch (err) {
		return {
			optimistic,
			final: skills,
			ok: false,
			errorMessage: err instanceof Error ? err.message : String(err),
		};
	}
}

export interface MarketplaceEntry {
	source: string;
	ref: string;
	sparsePath: string;
	status: string;
}

export async function addMarketplaceWithRollback<T extends MarketplaceEntry>(
	marketplaces: T[],
	entry: T,
	acpExt?: AcpExtInvoker,
	onOptimistic?: (optimistic: T[]) => void,
): Promise<RollbackMutationOutcome<T[]>> {
	const optimistic = [...marketplaces, entry];
	onOptimistic?.(optimistic);

	if (!acpExt) {
		return {
			optimistic,
			final: marketplaces,
			ok: false,
			errorMessage: `Cannot add marketplace "${entry.source}": backend bridge unavailable.`,
		};
	}

	try {
		const res = await acpExt(SKILL_ADD_MARKETPLACE_METHOD, Object.fromEntries(Object.entries(entry)));
		const evaluation = evaluateAcpMutationResult(res, `Adding marketplace "${entry.source}"`);
		if (!evaluation.ok) {
			return {
				optimistic,
				final: marketplaces,
				ok: false,
				errorMessage: evaluation.errorMessage,
			};
		}
		return {
			optimistic,
			final: optimistic,
			ok: true,
			errorMessage: null,
		};
	} catch (err) {
		return {
			optimistic,
			final: marketplaces,
			ok: false,
			errorMessage: err instanceof Error ? err.message : String(err),
		};
	}
}

export async function toggleAutomationWithRollback(
	automations: OmpAutomationInfo[],
	automationId: string,
	acpExt?: AcpExtInvoker,
	onOptimistic?: (optimistic: OmpAutomationInfo[]) => void,
): Promise<RollbackMutationOutcome<OmpAutomationInfo[]>> {
	const target = automations.find(a => a.id === automationId);
	if (!target) {
		return {
			optimistic: automations,
			final: automations,
			ok: false,
			errorMessage: `Automation "${automationId}" not found.`,
		};
	}
	const nextEnabled = !target.enabled;
	const optimistic = automations.map(a => (a.id === automationId ? { ...a, enabled: nextEnabled } : a));
	onOptimistic?.(optimistic);

	if (!acpExt) {
		return {
			optimistic,
			final: automations,
			ok: false,
			errorMessage: `Cannot toggle automation "${target.name}": backend bridge unavailable.`,
		};
	}

	try {
		const res = await acpExt(AUTOMATION_TOGGLE_METHOD, {
			id: automationId,
			enabled: nextEnabled,
		});
		const evaluation = evaluateAcpMutationResult(res, `Toggling automation "${target.name}"`);
		if (!evaluation.ok) {
			return {
				optimistic,
				final: automations,
				ok: false,
				errorMessage: evaluation.errorMessage,
			};
		}
		return {
			optimistic,
			final: optimistic,
			ok: true,
			errorMessage: null,
		};
	} catch (err) {
		return {
			optimistic,
			final: automations,
			ok: false,
			errorMessage: err instanceof Error ? err.message : String(err),
		};
	}
}
