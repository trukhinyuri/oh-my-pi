// Modular Product Telemetry Sub-Package (`packages/coding-agent/src/coordinator-mode/telemetry.ts`)
// Real event-driven Coordinator metrics persisted in `<agentDir>/coordinator-telemetry.sqlite`
// (outside `state.json`). Zero fabricated seeds; metrics with 0 observations report `null` / `"нет замеров"`.

import { Database } from "bun:sqlite";
import * as fsSync from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import { loadLiveCoordinatorSnapshot, type OmpCoordinatorSnapshot } from "./coordinator-engine";
import { getSessionPriorityStatus, PRIORITY_TIER_SPECS, type SessionPriorityTier } from "./scheduler";

export type CoordinatorMetricEventKind =
	| "ttfq"
	| "next_question_wait"
	| "lookahead_hit"
	| "lookahead_miss"
	| "prep_ready"
	| "stale_shown"
	| "ask_synthesized"
	| "hud_render"
	| "cache_hit"
	| "cache_miss"
	| "prefetch_run"
	| "decision_recorded"
	| "fast_ack"
	| "antislop_repair"
	| "priority_boost"
	| "ui_frame";

export interface CoordinatorMetricEventInput {
	kind: CoordinatorMetricEventKind;
	itemId?: string;
	latencyMs?: number;
	decisionSeconds?: number;
	optionId?: string;
	passedBefore?: boolean;
	passedAfter?: boolean;
	tier?: SessionPriorityTier;
	freshItemsCount?: number;
	totalItemsCount?: number;
	agentDir?: string;
}

export interface CoordinatorProductTelemetry {
	ttfqMsP50: number | null;
	ttfqMsP95: number | null;
	ttfqLastMs: number | null;
	ttfqCount: number;
	/** Alias for `ttfqMsP50` kept for ACP compatibility; `null` when unmeasured. */
	ttfdMsP50: number | null;
	/** Alias for `ttfqMsP95` kept for ACP compatibility; `null` when unmeasured. */
	ttfdMsP95: number | null;
	nextQuestionWaitMsP50: number | null;
	nextQuestionWaitMsP95: number | null;
	nextQuestionWaitLastMs: number | null;
	nextQuestionWaitCount: number;
	lookaheadHits: number;
	lookaheadMisses: number;
	lookaheadHitRate: number | null;
	proactiveCacheHitRate: number | null;
	prepDurationMsP50: number | null;
	prepDurationMsP95: number | null;
	prepCount: number;
	backgroundPrefetchRuns: number;
	decisionSecondsP50: number | null;
	decisionSecondsP95: number | null;
	decisionsRecorded: number;
	optionAShare: number | null;
	staleShownCount: number;
	synthesizedCount: number;
	freshItemsRatio: number | null;
	fastAckCount: number;
	antiSlopPassRateBeforeRepair: number | null;
	antiSlopPassRateAfterRepair: number | null;
	ttfdSpeedupVsLegacy10Min: number | null;
	focusEfficiencyScore: number | null;
	uiFrameP99Ms: number | null;
	realtimeBoostActive: boolean;
	totalEvents: number;
	dbPath: string;
	updatedAtIso: string;
}

interface TelemetryAccum {
	ttfqSamplesMs: number[];
	nextQuestionWaitSamplesMs: number[];
	prepDurationSamplesMs: number[];
	decisionSecondsSamples: number[];
	lookaheadHits: number;
	lookaheadMisses: number;
	staleShownCount: number;
	synthesizedCount: number;
	prefetchRuns: number;
	latestFreshItems: number | null;
	latestTotalItems: number | null;
	decisionsRecorded: number;
	optionACount: number;
	fastAckCount: number;
	antiSlopTotal: number;
	antiSlopPassedBefore: number;
	antiSlopPassedAfter: number;
	uiFrameSamplesMs: number[];
	totalEvents: number;
}

function createEmptyAccum(): TelemetryAccum {
	return {
		ttfqSamplesMs: [],
		nextQuestionWaitSamplesMs: [],
		prepDurationSamplesMs: [],
		decisionSecondsSamples: [],
		lookaheadHits: 0,
		lookaheadMisses: 0,
		staleShownCount: 0,
		synthesizedCount: 0,
		prefetchRuns: 0,
		latestFreshItems: null,
		latestTotalItems: null,
		decisionsRecorded: 0,
		optionACount: 0,
		fastAckCount: 0,
		antiSlopTotal: 0,
		antiSlopPassedBefore: 0,
		antiSlopPassedAfter: 0,
		uiFrameSamplesMs: [],
		totalEvents: 0,
	};
}

const telemetrySqliteByPath = new Map<string, Database>();
const telemetryAccumByPath = new Map<string, TelemetryAccum>();

export function resolveTelemetryDbPath(agentDir?: string): string {
	const baseDir = agentDir?.trim() ? path.resolve(agentDir.trim()) : getAgentDir();
	return path.join(baseDir, "coordinator-telemetry.sqlite");
}

function applyRowToAccum(
	accum: TelemetryAccum,
	row: {
		kind: string;
		latency_ms: number | null;
		decision_seconds: number | null;
		option_id: string | null;
		passed_before: number | null;
		passed_after: number | null;
		fresh_items: number | null;
		total_items: number | null;
	},
): void {
	accum.totalEvents += 1;
	const latency =
		typeof row.latency_ms === "number" && Number.isFinite(row.latency_ms) && row.latency_ms >= 0
			? row.latency_ms
			: undefined;
	const decSecs =
		typeof row.decision_seconds === "number" && Number.isFinite(row.decision_seconds) && row.decision_seconds >= 0
			? row.decision_seconds
			: undefined;

	switch (row.kind) {
		case "ttfq":
			if (latency !== undefined) {
				accum.ttfqSamplesMs.push(latency);
				if (accum.ttfqSamplesMs.length > 500) accum.ttfqSamplesMs.shift();
			}
			break;
		case "next_question_wait":
			if (latency !== undefined) {
				accum.nextQuestionWaitSamplesMs.push(latency);
				if (accum.nextQuestionWaitSamplesMs.length > 500) accum.nextQuestionWaitSamplesMs.shift();
			}
			break;
		case "lookahead_hit":
		case "cache_hit":
			accum.lookaheadHits += 1;
			break;
		case "lookahead_miss":
		case "cache_miss":
			accum.lookaheadMisses += 1;
			break;
		case "prep_ready":
			accum.prefetchRuns += 1;
			if (latency !== undefined) {
				accum.prepDurationSamplesMs.push(latency);
				if (accum.prepDurationSamplesMs.length > 500) accum.prepDurationSamplesMs.shift();
			}
			break;
		// `prep_completed` rows come from older builds, which wrote one for every finished preparation —
		// blocked, failed and aborted ones included. They count as runs; their durations are not
		// samples of a successful preparation and would turn the ETA into the time a failure takes.
		case "prep_completed":
		case "prefetch_run":
			accum.prefetchRuns += 1;
			break;
		case "stale_shown":
			accum.staleShownCount += 1;
			break;
		case "ask_synthesized":
			accum.synthesizedCount += 1;
			break;
		case "ui_frame":
			if (latency !== undefined) {
				accum.uiFrameSamplesMs.push(latency);
				if (accum.uiFrameSamplesMs.length > 500) accum.uiFrameSamplesMs.shift();
			}
			break;
		case "decision_recorded":
			accum.decisionsRecorded += 1;
			if ((row.option_id ?? "").toUpperCase() === "A") {
				accum.optionACount += 1;
			}
			if (decSecs !== undefined) {
				accum.decisionSecondsSamples.push(decSecs);
				if (accum.decisionSecondsSamples.length > 500) accum.decisionSecondsSamples.shift();
			} else if (latency !== undefined) {
				accum.decisionSecondsSamples.push(latency / 1000);
				if (accum.decisionSecondsSamples.length > 500) accum.decisionSecondsSamples.shift();
			}
			break;
		case "fast_ack":
			accum.fastAckCount += 1;
			break;
		case "antislop_repair":
			if (row.passed_before !== null || row.passed_after !== null) {
				accum.antiSlopTotal += 1;
				if (row.passed_before === 1) accum.antiSlopPassedBefore += 1;
				if (row.passed_after === 1) accum.antiSlopPassedAfter += 1;
			}
			break;
		default:
			break;
	}

	if (typeof row.fresh_items === "number" && typeof row.total_items === "number" && row.total_items > 0) {
		accum.latestFreshItems = row.fresh_items;
		accum.latestTotalItems = row.total_items;
	}
}

export function getTelemetryDb(dbPath: string): Database | null {
	const cached = telemetrySqliteByPath.get(dbPath);
	if (cached) return cached;
	try {
		fsSync.mkdirSync(path.dirname(dbPath), { recursive: true });
		const db = new Database(dbPath);
		db.exec("PRAGMA journal_mode = WAL;");
		db.exec("PRAGMA synchronous = NORMAL;");
		db.exec(`
			CREATE TABLE IF NOT EXISTS coordinator_metric_events (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				kind TEXT NOT NULL,
				item_id TEXT,
				latency_ms REAL,
				decision_seconds REAL,
				option_id TEXT,
				passed_before INTEGER,
				passed_after INTEGER,
				tier TEXT,
				fresh_items INTEGER,
				total_items INTEGER,
				created_at_ms INTEGER NOT NULL
			);
		`);
		// Ensure newer columns exist on pre-existing databases
		try {
			db.exec("ALTER TABLE coordinator_metric_events ADD COLUMN item_id TEXT;");
		} catch {
			// Column already exists
		}
		try {
			db.exec("ALTER TABLE coordinator_metric_events ADD COLUMN decision_seconds REAL;");
		} catch {
			// Column already exists
		}
		db.exec(`
			CREATE TABLE IF NOT EXISTS coordinator_draft_outcomes (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				recipient TEXT NOT NULL,
				draft_text TEXT NOT NULL,
				p_accept REAL NOT NULL,
				p_followup REAL NOT NULL,
				p_pushback REAL NOT NULL,
				p_ignore REAL NOT NULL,
				ev_score REAL NOT NULL,
				brier_score REAL NOT NULL,
				observed_outcome INTEGER,
				created_at_ms INTEGER NOT NULL,
				item_id TEXT
			);
		`);
		try {
			// Links a score to the coordinator item it was made for, so the item's resolution can be recorded as its outcome.
			db.exec("ALTER TABLE coordinator_draft_outcomes ADD COLUMN item_id TEXT;");
		} catch {
			// Column already exists
		}
		telemetrySqliteByPath.set(dbPath, db);
		return db;
	} catch {
		return null;
	}
}

function getOrHydrateAccum(dbPath: string): TelemetryAccum {
	const existing = telemetryAccumByPath.get(dbPath);
	if (existing) return existing;
	const accum = createEmptyAccum();
	const db = getTelemetryDb(dbPath);
	if (db) {
		try {
			const rows = db
				.query(
					`SELECT kind, latency_ms, decision_seconds, option_id, passed_before, passed_after, fresh_items, total_items
					 FROM coordinator_metric_events
					 ORDER BY id ASC`,
				)
				.all() as Array<{
				kind: string;
				latency_ms: number | null;
				decision_seconds: number | null;
				option_id: string | null;
				passed_before: number | null;
				passed_after: number | null;
				fresh_items: number | null;
				total_items: number | null;
			}>;
			for (const row of rows) {
				applyRowToAccum(accum, row);
			}
		} catch {
			// Ignore read error
		}
	}
	telemetryAccumByPath.set(dbPath, accum);
	return accum;
}

interface PendingSqlEvent {
	kind: string;
	itemId: string | null;
	latencyMs: number | null;
	decisionSeconds: number | null;
	optionId: string | null;
	passedBeforeInt: number | null;
	passedAfterInt: number | null;
	tier: string | null;
	freshItemsCount: number | null;
	totalItemsCount: number | null;
	createdAtMs: number;
}

const pendingSqlEventsByPath = new Map<string, PendingSqlEvent[]>();
let flushScheduled = false;

export function flushCoordinatorTelemetryWrites(agentDir?: string): void {
	const targetPaths = agentDir ? [resolveTelemetryDbPath(agentDir)] : [...pendingSqlEventsByPath.keys()];
	for (const dbPath of targetPaths) {
		const batch = pendingSqlEventsByPath.get(dbPath);
		if (!batch || batch.length === 0) continue;
		pendingSqlEventsByPath.delete(dbPath);
		const db = getTelemetryDb(dbPath);
		if (!db) continue;
		try {
			const stmt = db.query(
				`INSERT INTO coordinator_metric_events (kind, item_id, latency_ms, decision_seconds, option_id, passed_before, passed_after, tier, fresh_items, total_items, created_at_ms)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			);
			const tx = db.transaction((rows: PendingSqlEvent[]) => {
				for (const r of rows) {
					stmt.run(
						r.kind,
						r.itemId,
						r.latencyMs,
						r.decisionSeconds,
						r.optionId,
						r.passedBeforeInt,
						r.passedAfterInt,
						r.tier,
						r.freshItemsCount,
						r.totalItemsCount,
						r.createdAtMs,
					);
				}
			});
			tx(batch);
		} catch {
			// Non-blocking telemetry write
		}
	}
}

export function resetCoordinatorTelemetryForTest(agentDir?: string): void {
	if (agentDir) {
		const dbPath = resolveTelemetryDbPath(agentDir);
		pendingSqlEventsByPath.delete(dbPath);
		const db = telemetrySqliteByPath.get(dbPath);
		if (db) {
			try {
				db.exec("DELETE FROM coordinator_metric_events;");
			} catch {
				// Ignore
			}
		}
		telemetryAccumByPath.set(dbPath, createEmptyAccum());
		return;
	}
	pendingSqlEventsByPath.clear();
	for (const db of telemetrySqliteByPath.values()) {
		try {
			db.close();
		} catch {
			// Ignore
		}
	}
	telemetrySqliteByPath.clear();
	telemetryAccumByPath.clear();
}

export function recordCoordinatorMetricEvent(event: CoordinatorMetricEventInput): void {
	const dbPath = resolveTelemetryDbPath(event.agentDir);
	const accum = getOrHydrateAccum(dbPath);
	const passedBeforeInt = event.passedBefore === undefined ? null : event.passedBefore ? 1 : 0;
	const passedAfterInt = event.passedAfter === undefined ? null : event.passedAfter ? 1 : 0;

	applyRowToAccum(accum, {
		kind: event.kind,
		latency_ms: event.latencyMs ?? null,
		decision_seconds: event.decisionSeconds ?? null,
		option_id: event.optionId ?? null,
		passed_before: passedBeforeInt,
		passed_after: passedAfterInt,
		fresh_items: event.freshItemsCount ?? null,
		total_items: event.totalItemsCount ?? null,
	});

	let queue = pendingSqlEventsByPath.get(dbPath);
	if (!queue) {
		queue = [];
		pendingSqlEventsByPath.set(dbPath, queue);
	}
	queue.push({
		kind: event.kind,
		itemId: event.itemId ?? null,
		latencyMs: event.latencyMs ?? null,
		decisionSeconds: event.decisionSeconds ?? null,
		optionId: event.optionId ?? null,
		passedBeforeInt,
		passedAfterInt,
		tier: event.tier ?? null,
		freshItemsCount: event.freshItemsCount ?? null,
		totalItemsCount: event.totalItemsCount ?? null,
		createdAtMs: Date.now(),
	});

	if (!flushScheduled) {
		flushScheduled = true;
		queueMicrotask(() => {
			flushScheduled = false;
			flushCoordinatorTelemetryWrites();
		});
	}
}

export function computeQuantileOrNull(samples: readonly number[], q: number): number | null {
	if (samples.length === 0) return null;
	const sorted = [...samples].sort((a, b) => a - b);
	const pos = q * (sorted.length - 1);
	const lower = Math.floor(pos);
	const upper = Math.ceil(pos);
	const weight = pos - lower;
	const val = (sorted[lower] ?? 0) * (1 - weight) + (sorted[upper] ?? 0) * weight;
	return Math.round(val * 1000) / 1000;
}

export function getCoordinatorProductMetrics(agentDir?: string): CoordinatorProductTelemetry {
	flushCoordinatorTelemetryWrites(agentDir);
	const dbPath = resolveTelemetryDbPath(agentDir);
	const accum = getOrHydrateAccum(dbPath);

	const ttfqMsP50 = computeQuantileOrNull(accum.ttfqSamplesMs, 0.5);
	const ttfqMsP95 = computeQuantileOrNull(accum.ttfqSamplesMs, 0.95);
	const ttfqLastMs =
		accum.ttfqSamplesMs.length > 0
			? Math.round(accum.ttfqSamplesMs[accum.ttfqSamplesMs.length - 1]! * 1000) / 1000
			: null;

	const nextQuestionWaitMsP50 = computeQuantileOrNull(accum.nextQuestionWaitSamplesMs, 0.5);
	const nextQuestionWaitMsP95 = computeQuantileOrNull(accum.nextQuestionWaitSamplesMs, 0.95);
	const nextQuestionWaitLastMs =
		accum.nextQuestionWaitSamplesMs.length > 0
			? Math.round(accum.nextQuestionWaitSamplesMs[accum.nextQuestionWaitSamplesMs.length - 1]! * 1000) / 1000
			: null;

	const prepDurationMsP50 = computeQuantileOrNull(accum.prepDurationSamplesMs, 0.5);
	const prepDurationMsP95 = computeQuantileOrNull(accum.prepDurationSamplesMs, 0.95);

	const decisionSecondsP50 = computeQuantileOrNull(accum.decisionSecondsSamples, 0.5);
	const decisionSecondsP95 = computeQuantileOrNull(accum.decisionSecondsSamples, 0.95);

	const totalLookaheadLookups = accum.lookaheadHits + accum.lookaheadMisses;
	const lookaheadHitRate =
		totalLookaheadLookups > 0 ? Math.round((accum.lookaheadHits / totalLookaheadLookups) * 1000) / 1000 : null;

	const freshItemsRatio =
		accum.latestFreshItems !== null && accum.latestTotalItems !== null && accum.latestTotalItems > 0
			? Math.round((accum.latestFreshItems / accum.latestTotalItems) * 1000) / 1000
			: null;

	const optionAShare =
		accum.decisionsRecorded > 0 ? Math.round((accum.optionACount / accum.decisionsRecorded) * 1000) / 1000 : null;

	const antiSlopPassRateBeforeRepair =
		accum.antiSlopTotal > 0 ? Math.round((accum.antiSlopPassedBefore / accum.antiSlopTotal) * 1000) / 1000 : null;
	const antiSlopPassRateAfterRepair =
		accum.antiSlopTotal > 0 ? Math.round((accum.antiSlopPassedAfter / accum.antiSlopTotal) * 1000) / 1000 : null;

	const ttfdMsP50 = decisionSecondsP50 === null ? null : decisionSecondsP50 * 1000;
	const ttfdMsP95 = decisionSecondsP95 === null ? null : decisionSecondsP95 * 1000;
	const uiFrameP99Ms = computeQuantileOrNull(accum.uiFrameSamplesMs, 0.99);
	const currentPrio = getSessionPriorityStatus();
	const realtimeBoostActive = currentPrio.tier === "realtime" || currentPrio.tier === "high";

	return {
		ttfqMsP50,
		ttfqMsP95,
		ttfqLastMs,
		ttfqCount: accum.ttfqSamplesMs.length,
		ttfdMsP50,
		ttfdMsP95,
		nextQuestionWaitMsP50,
		nextQuestionWaitMsP95,
		nextQuestionWaitLastMs,
		nextQuestionWaitCount: accum.nextQuestionWaitSamplesMs.length,
		lookaheadHits: accum.lookaheadHits,
		lookaheadMisses: accum.lookaheadMisses,
		lookaheadHitRate,
		proactiveCacheHitRate: lookaheadHitRate,
		prepDurationMsP50,
		prepDurationMsP95,
		prepCount: accum.prepDurationSamplesMs.length,
		backgroundPrefetchRuns: accum.prefetchRuns,
		decisionSecondsP50,
		decisionSecondsP95,
		decisionsRecorded: accum.decisionsRecorded,
		optionAShare,
		staleShownCount: accum.staleShownCount,
		synthesizedCount: accum.synthesizedCount,
		freshItemsRatio,
		fastAckCount: accum.fastAckCount,
		antiSlopPassRateBeforeRepair,
		antiSlopPassRateAfterRepair,
		ttfdSpeedupVsLegacy10Min: null,
		focusEfficiencyScore: null,
		uiFrameP99Ms,
		realtimeBoostActive,
		totalEvents: accum.totalEvents,
		dbPath,
		updatedAtIso: new Date().toISOString(),
	};
}

/**
 * Loads the current Coordinator snapshot without recording synthetic/unconditional
 * `cache_hit` or `prefetch_run` telemetry events. Real lookahead hits/misses and
 * prep durations are recorded only when the pipeline presents or prepares cards.
 */
export function startProactiveCoordinatorPrefetch(options?: { agentDir?: string; domain?: string }): {
	scheduled: boolean;
	tier: SessionPriorityTier;
	cpuAffinityList: string;
	snapshot: OmpCoordinatorSnapshot;
} {
	const snapshot = loadLiveCoordinatorSnapshot({
		agentDir: options?.agentDir,
		domain: options?.domain ?? "all",
	});
	return {
		scheduled: snapshot.activeRankedCount > 0,
		tier: "background",
		cpuAffinityList: PRIORITY_TIER_SPECS.background.cpuAffinityList,
		snapshot,
	};
}

function fmtMs(value: number | null): string {
	return value === null ? "нет замеров" : `\`${value.toFixed(2)}ms\``;
}

function fmtSec(value: number | null): string {
	return value === null ? "нет замеров" : `\`${value.toFixed(1)}s\``;
}

function fmtPct(ratio: number | null): string {
	return ratio === null ? "нет замеров" : `\`${(ratio * 100).toFixed(1)}%\``;
}

export function formatCoordinatorMetricsMarkdown(metrics: CoordinatorProductTelemetry): string {
	const prio = getSessionPriorityStatus();
	const lookaheadTotal = metrics.lookaheadHits + metrics.lookaheadMisses;
	return [
		`### 📊 OMP Coordinator Telemetry (только реальные замеры · \`${path.basename(metrics.dbPath)}\`)`,
		`- **TTFQ (команда → первый диалог)**: P50 ${fmtMs(metrics.ttfqMsP50)} · P95 ${fmtMs(metrics.ttfqMsP95)} · последний ${fmtMs(metrics.ttfqLastMs)} (замеров: \`${metrics.ttfqCount}\`)`,
		`- **Ожидание следующего вопроса (ответ → следующий диалог)**: P50 ${fmtMs(metrics.nextQuestionWaitMsP50)} · P95 ${fmtMs(metrics.nextQuestionWaitMsP95)} · последний ${fmtMs(metrics.nextQuestionWaitLastMs)} (замеров: \`${metrics.nextQuestionWaitCount}\`)`,
		`- **Lookahead Hit Rate (K=2)**: ${fmtPct(metrics.lookaheadHitRate)} (\`${metrics.lookaheadHits}/${lookaheadTotal}\`) · **Показано устаревших карточек (>60m)**: \`${metrics.staleShownCount}\` · **Синтезировано ask из v9**: \`${metrics.synthesizedCount}\``,
		`- **Длительность фоновой подготовки (prep)**: P50 ${fmtMs(metrics.prepDurationMsP50)} · P95 ${fmtMs(metrics.prepDurationMsP95)} (завершено: \`${metrics.prepCount}\`, запущено: \`${metrics.backgroundPrefetchRuns}\`)`,
		`- **Время принятия решения (decision seconds)**: P50 ${fmtSec(metrics.decisionSecondsP50)} · P95 ${fmtSec(metrics.decisionSecondsP95)} · решений: \`${metrics.decisionsRecorded}\` · доля варианта A: ${fmtPct(metrics.optionAShare)}`,
		`- **Планировщик сессии**: Tier \`${prio.tier.toUpperCase()}\` · Affinity \`${prio.cpuAffinityList}\` · UI cores kept free \`${prio.uiShieldProtected}\``,
	].join("\n");
}
