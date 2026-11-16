// Observed outcomes and calibration for coordinator draft scores.
//
// A score is logged with the coordinator item it was made for. When that item resolves in the
// coordinator state (`done.jsonl`, or a terminal status in `state.json`), the resolution is the
// observed outcome: carried through (sent/answered/done) = 1, dropped (cancelled/superseded/
// rejected) = 0. Calibration (Brier, reliability bins) is computed only from those pairs, and the
// score stays labelled a heuristic until enough outcomes exist.
import type { Database } from "bun:sqlite";
import * as fsSync from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import { getTelemetryDb, resolveTelemetryDbPath } from "./telemetry";

/** Below this many observed outcomes the score is shown as an uncalibrated heuristic. */
export const MIN_CALIBRATION_OUTCOMES = 30;

const LANDED_STATUSES = new Set(["sent_verified", "sent", "answered", "accepted", "done", "completed", "closed"]);
const DROPPED_STATUSES = new Set(["cancelled", "canceled", "superseded", "rejected", "declined"]);

/** 1 when the item was carried through, 0 when it was dropped, null when the status says neither. */
export function mapResolutionStatusToOutcome(status: unknown): 0 | 1 | null {
	if (typeof status !== "string") return null;
	const key = status.trim().toLowerCase();
	if (LANDED_STATUSES.has(key)) return 1;
	if (DROPPED_STATUSES.has(key)) return 0;
	return null;
}

export interface CoordinatorItemResolution {
	itemId: string;
	status: string;
	outcome: 0 | 1;
	sourceReference: string;
	closedAtMs: number;
}

function parseTimeMs(value: unknown): number | null {
	if (typeof value === "number" && Number.isFinite(value)) return value > 1e12 ? value : value * 1000;
	if (typeof value !== "string" || !value.trim()) return null;
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? ms : null;
}

function toResolution(
	record: Record<string, unknown>,
	idKey: "item_id" | "id",
	fallbackSource: string,
): CoordinatorItemResolution | null {
	const itemId = record[idKey];
	if (typeof itemId !== "string" || !itemId.trim()) return null;
	const outcome = mapResolutionStatusToOutcome(record.status);
	if (outcome === null) return null;
	const closedAtMs =
		parseTimeMs(record.closed_at) ?? parseTimeMs(record.recorded_at) ?? parseTimeMs(record.updated_at);
	if (closedAtMs === null) return null;
	const source = typeof record.source === "string" && record.source.trim() ? record.source.trim() : fallbackSource;
	return { itemId, status: String(record.status), outcome, sourceReference: source, closedAtMs };
}

const resolutionCache = new Map<string, { key: string; value: Map<string, CoordinatorItemResolution> }>();

function fileKey(filePath: string): string {
	try {
		const st = fsSync.statSync(filePath);
		return `${st.mtimeMs}:${st.size}`;
	} catch {
		return "missing";
	}
}

/**
 * Terminal resolutions of coordinator items, keyed by item id. `done.jsonl` wins over `state.json`
 * because it carries the closing source and time; malformed lines are skipped.
 */
export function readCoordinatorItemResolutions(stateDir: string): Map<string, CoordinatorItemResolution> {
	const donePath = path.join(stateDir, "done.jsonl");
	const statePath = path.join(stateDir, "state.json");
	const cacheKey = `${fileKey(donePath)}|${fileKey(statePath)}`;
	const cached = resolutionCache.get(stateDir);
	if (cached && cached.key === cacheKey) return cached.value;

	const out = new Map<string, CoordinatorItemResolution>();
	try {
		const state = JSON.parse(fsSync.readFileSync(statePath, "utf8")) as { open_items?: unknown };
		const items = Array.isArray(state.open_items) ? state.open_items : [];
		for (const raw of items) {
			if (!raw || typeof raw !== "object") continue;
			const res = toResolution(raw as Record<string, unknown>, "id", `state.json#${(raw as { id?: string }).id}`);
			if (res) out.set(res.itemId, res);
		}
	} catch {
		// No state or unreadable state: done.jsonl alone still counts.
	}
	try {
		const text = fsSync.readFileSync(donePath, "utf8");
		for (const line of text.split("\n")) {
			if (!line.trim()) continue;
			let record: unknown;
			try {
				record = JSON.parse(line);
			} catch {
				continue;
			}
			if (!record || typeof record !== "object") continue;
			const res = toResolution(
				record as Record<string, unknown>,
				"item_id",
				`done.jsonl#${(record as { item_id?: string }).item_id}`,
			);
			if (res) out.set(res.itemId, res);
		}
	} catch {
		// No done.jsonl yet.
	}
	resolutionCache.set(stateDir, { key: cacheKey, value: out });
	return out;
}

function ensureObservedTable(db: Database): void {
	db.exec(`CREATE TABLE IF NOT EXISTS coordinator_observed_outcomes (
		prediction_id INTEGER PRIMARY KEY, outcome INTEGER NOT NULL, source_reference TEXT NOT NULL, observed_at_ms INTEGER NOT NULL
	)`);
}

export interface ReconcileOutcomesResult {
	recorded: number;
	/** Logged item-linked scores whose item has not resolved yet. */
	pending: number;
}

/**
 * Records the observed outcome of every logged, item-linked score whose coordinator item has
 * resolved after the score was made. Idempotent: an outcome is written once per prediction.
 */
export function reconcileCoordinatorObservedOutcomes(input: {
	agentDir?: string;
	stateDir?: string;
}): ReconcileOutcomesResult {
	const baseAgentDir = input.agentDir?.trim() ? path.resolve(input.agentDir.trim()) : getAgentDir();
	const stateDir = input.stateDir ?? path.join(baseAgentDir, "state", "dot-coordinator");
	const db = getTelemetryDb(resolveTelemetryDbPath(baseAgentDir));
	if (!db) return { recorded: 0, pending: 0 };
	try {
		ensureObservedTable(db);
		const open = db
			.query(
				`SELECT p.id AS id, p.item_id AS itemId, p.created_at_ms AS createdAtMs
				 FROM coordinator_draft_outcomes p
				 LEFT JOIN coordinator_observed_outcomes o ON o.prediction_id = p.id
				 WHERE p.item_id IS NOT NULL AND length(trim(p.item_id)) > 0 AND o.prediction_id IS NULL`,
			)
			.all() as Array<{ id: number; itemId: string; createdAtMs: number }>;
		if (open.length === 0) return { recorded: 0, pending: 0 };
		const resolutions = readCoordinatorItemResolutions(stateDir);
		const insert = db.query(
			`INSERT OR IGNORE INTO coordinator_observed_outcomes (prediction_id, outcome, source_reference, observed_at_ms)
			 VALUES (?, ?, ?, ?)`,
		);
		let recorded = 0;
		let pending = 0;
		for (const row of open) {
			const res = resolutions.get(row.itemId);
			// A score made after the item closed is not a forecast of it.
			if (!res || res.closedAtMs < row.createdAtMs) {
				if (!res) pending += 1;
				continue;
			}
			const result = insert.run(row.id, res.outcome, `${res.status}: ${res.sourceReference}`, res.closedAtMs);
			recorded += result.changes;
		}
		return { recorded, pending };
	} catch {
		return { recorded: 0, pending: 0 };
	}
}

export interface ReliabilityBin {
	lower: number;
	upper: number;
	count: number;
	meanPredicted: number;
	observedRate: number;
}

export interface CoordinatorCalibrationReport {
	outcomes: number;
	pending: number;
	calibrated: boolean;
	/** Mean squared error of the logged score against the observed 0/1 outcome; null with no outcomes. */
	brier: number | null;
	/** Brier of always predicting the observed base rate (climatology); the score must beat it to be useful. */
	brierClimatology: number | null;
	baseRate: number | null;
	/** Murphy decomposition terms over the bins (reliability: lower is better; resolution: higher is better). */
	reliability: number | null;
	resolution: number | null;
	bins: ReliabilityBin[];
	label: string;
	markdown: string;
}

function round4(v: number): number {
	return Math.round(v * 10000) / 10000;
}

/** Brier score and reliability bins from observed outcomes only. Reconciles pending outcomes first. */
export function computeCoordinatorCalibration(input: {
	agentDir?: string;
	stateDir?: string;
	bins?: number;
}): CoordinatorCalibrationReport {
	const { pending } = reconcileCoordinatorObservedOutcomes(input);
	const baseAgentDir = input.agentDir?.trim() ? path.resolve(input.agentDir.trim()) : getAgentDir();
	const db = getTelemetryDb(resolveTelemetryDbPath(baseAgentDir));
	let pairs: Array<{ p: number; y: number }> = [];
	if (db) {
		try {
			ensureObservedTable(db);
			pairs = db
				.query(
					`SELECT p.p_accept AS p, o.outcome AS y FROM coordinator_observed_outcomes o
					 JOIN coordinator_draft_outcomes p ON p.id = o.prediction_id
					 WHERE length(trim(o.source_reference)) > 0 AND o.observed_at_ms >= p.created_at_ms`,
				)
				.all() as Array<{ p: number; y: number }>;
		} catch {
			pairs = [];
		}
	}
	const n = pairs.length;
	const binCount = Math.max(2, Math.min(20, Math.floor(input.bins ?? 5)));
	const bins: ReliabilityBin[] = [];
	let brier: number | null = null;
	let baseRate: number | null = null;
	let brierClimatology: number | null = null;
	let reliability: number | null = null;
	let resolution: number | null = null;
	if (n > 0) {
		brier = round4(pairs.reduce((s, r) => s + (r.p - r.y) ** 2, 0) / n);
		const rate = pairs.reduce((s, r) => s + r.y, 0) / n;
		baseRate = round4(rate);
		brierClimatology = round4(rate * (1 - rate));
		let rel = 0;
		let res = 0;
		for (let b = 0; b < binCount; b++) {
			const lower = b / binCount;
			const upper = (b + 1) / binCount;
			const inBin = pairs.filter(r =>
				b === binCount - 1 ? r.p >= lower && r.p <= upper : r.p >= lower && r.p < upper,
			);
			if (inBin.length === 0) continue;
			const meanPredicted = inBin.reduce((s, r) => s + r.p, 0) / inBin.length;
			const observedRate = inBin.reduce((s, r) => s + r.y, 0) / inBin.length;
			rel += inBin.length * (meanPredicted - observedRate) ** 2;
			res += inBin.length * (observedRate - rate) ** 2;
			bins.push({
				lower: round4(lower),
				upper: round4(upper),
				count: inBin.length,
				meanPredicted: round4(meanPredicted),
				observedRate: round4(observedRate),
			});
		}
		reliability = round4(rel / n);
		resolution = round4(res / n);
	}
	const calibrated = n >= MIN_CALIBRATION_OUTCOMES;
	const label = calibrated
		? `калибровка по ${n} исходам: Brier ${brier?.toFixed(3)} (база ${brierClimatology?.toFixed(3)})`
		: `эвристика стиля текста, не прогноз исхода · не откалибрована: ${n}/${MIN_CALIBRATION_OUTCOMES} наблюдённых исходов`;
	const lines = [
		`### Калибровка оценки стиля по реальным исходам`,
		`- Наблюдённых исходов: ${n} · ждут закрытия пункта: ${pending} · порог калибровки: ${MIN_CALIBRATION_OUTCOMES}`,
		`- Исход = пункт координатора закрыт отправкой/выполнением (1) или отменён/заменён (0), из done.jsonl / state.json.`,
		brier === null
			? "- Brier: нет исходов — оценка остаётся эвристикой."
			: `- Brier ${brier.toFixed(4)} против ${brierClimatology?.toFixed(4)} у постоянной базовой частоты ${baseRate?.toFixed(3)} · reliability ${reliability?.toFixed(4)} · resolution ${resolution?.toFixed(4)}`,
		...(bins.length > 0
			? [
					"",
					"| Корзина | n | Средняя оценка | Наблюдённая частота |",
					"| :--- | ---: | ---: | ---: |",
					...bins.map(
						b =>
							`| ${b.lower.toFixed(2)}–${b.upper.toFixed(2)} | ${b.count} | ${b.meanPredicted.toFixed(3)} | ${b.observedRate.toFixed(3)} |`,
					),
				]
			: []),
		"",
		`- Статус: ${label}.`,
	];
	return {
		outcomes: n,
		pending,
		calibrated,
		brier,
		brierClimatology,
		baseRate,
		reliability,
		resolution,
		bins,
		label,
		markdown: lines.join("\n"),
	};
}
