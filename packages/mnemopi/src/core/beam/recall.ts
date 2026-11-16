import { popLoopPhase, pushLoopPhase, withLoopPhase } from "@oh-my-pi/pi-utils";
import {
	importedWeight,
	inferredWeight,
	normalizedRecallWeights,
	polyphonicRecallEnabled,
	statedWeight,
	temporalHalflifeHours,
	tier1Weight,
	tier2Weight,
	tier3Weight,
	toolWeight,
	unknownWeight,
} from "../../config";
import { hasCjk, wordFormNeighbors } from "../../util/regex";
import {
	cachedEmbeddingVectors,
	type EmbeddingStampRow,
	embeddingStampColumns,
	warmEmbeddingVectors,
} from "../embedding-vector-cache";
import { currentEmbeddingModel, embedQuery } from "../embeddings";
import { mmrRerank } from "../mmr";
import { type OrchestratedRecallResult, orchestrateRecall } from "../orchestrator";
import { POLYPHONIC_MAX_COMBINED_SCORE } from "../polyphonic-recall";
import { isQueryCacheEnabled, QueryCache } from "../query-cache";
import { adjustWeights, classifyIntent } from "../query-intent";
import { getSynonyms, STOP_WORDS as QUERY_STOP_WORDS } from "../synonyms";
import { extractTemporal } from "../temporal-parser";
import { cosineSimilarity } from "../vector-math";
import type { BeamMemoryState, RecallEnhancedOptions, RecallOptions, RecallResult } from "./types";

type DbValue = string | number | null | Uint8Array;
type Row = Record<string, unknown>;
type TierLabel = "working" | "episodic";

type RecallOptionsInternal = RecallOptions & {
	source?: string | null;
	topic?: string | null;
	veracity?: string | null;
	memoryType?: string | null;
	temporalWeight?: number;
	temporalHalflife?: number;
	vecWeight?: number;
	ftsWeight?: number;
	importanceWeight?: number;
	queryEmbedding?: readonly number[] | null;
	useSynonyms?: boolean;
	useIntent?: boolean;
	useMmr?: boolean;
	mmrLambda?: number;
	ignoreSessionScope?: boolean;
	currentSensitive?: boolean;
	updateRecallCounts?: boolean;
};

type CandidateSignals = {
	fts: number;
	ftsMatched: boolean;
	dense: number;
	keyword: number;
	candidateSource: "fts" | "vec" | "fallback";
};

type MemoryCandidate = {
	row: Row;
	tierLabel: TierLabel;
	signals: CandidateSignals;
};

type FactRecallResult = RecallResult & {
	fact_id?: string;
	subject?: string;
	predicate?: string;
};

type RecallMmrItem = {
	readonly content?: string;
	readonly score?: number;
	readonly result: RecallResult;
	readonly [key: string]: unknown;
};

/**
 * Score multipliers for a candidate's stored `veracity` label and, for episodic
 * rows, its degradation tier. Resolved once per {@link recall} from the
 * `MNEMOPI_<LABEL>_WEIGHT` and `MNEMOPI_TIER<N>_WEIGHT` readers in `config.ts`,
 * clamped at 0 like the hybrid weights so a negative value cannot rank a row
 * below one labelled `false`; `true`, `likely_true` and `false` have no override.
 */
interface TrustWeights {
	readonly veracity: Readonly<Record<string, number>> & { readonly unknown: number };
	readonly tiers: readonly [tier1: number, tier2: number, tier3: number];
}

function resolveTrustWeights(): TrustWeights {
	return {
		veracity: {
			stated: Math.max(0, statedWeight()),
			true: 1.0,
			likely_true: 1.0,
			unknown: Math.max(0, unknownWeight()),
			inferred: Math.max(0, inferredWeight()),
			imported: Math.max(0, importedWeight()),
			tool: Math.max(0, toolWeight()),
			false: 0,
		},
		tiers: [Math.max(0, tier1Weight()), Math.max(0, tier2Weight()), Math.max(0, tier3Weight())],
	};
}

/**
 * Default per-result content preview cap enforced by {@link recall}. Content
 * longer than this is clipped and the last character replaced with `…` so
 * callers see the truncation; the full row remains reachable via
 * `Mnemopi.get()` (and, in the coding-agent, `memory://<id>`). Overridable per
 * call via {@link RecallOptions.contentPreviewChars}.
 */
export const RECALL_CONTENT_PREVIEW_CHARS = 500;

/**
 * Clip `content` to at most `limit` characters, replacing the tail with `…`
 * when truncated so agents can distinguish a preview from a full row. Returns
 * the original string (and `truncated: false`) when the limit is 0/negative or
 * the content already fits. The single `…` occupies one character of the cap,
 * so a 500-char cap yields at most 499 real characters plus the marker.
 */
export function clipRecallContent(
	content: string,
	limit: number = RECALL_CONTENT_PREVIEW_CHARS,
): { content: string; truncated: boolean; fullLength: number } {
	const fullLength = content.length;
	if (limit <= 0 || fullLength <= limit) {
		return { content, truncated: false, fullLength };
	}
	const head = content.slice(0, Math.max(0, limit - 1));
	return { content: `${head}…`, truncated: true, fullLength };
}

const DEFAULT_LIMIT = 500;
const STOP_WORDS = new Set([
	"a",
	"an",
	"and",
	"are",
	"as",
	"at",
	"be",
	"by",
	"for",
	"from",
	"how",
	"i",
	"in",
	"is",
	"it",
	"of",
	"on",
	"or",
	"that",
	"the",
	"this",
	"to",
	"was",
	"what",
	"when",
	"where",
	"who",
	"with",
]);

const FACT_QUERY_FILLER_WORDS = new Set([
	...QUERY_STOP_WORDS,
	"active",
	"current",
	"currently",
	"d",
	"know",
	"latest",
	"ll",
	"m",
	"please",
	"present",
	"re",
	"recent",
	"remind",
	"remember",
	"s",
	"t",
	"tell",
	"today",
	"ve",
]);

const FACT_CLITIC_FRAGMENTS = new Set(["d", "ll", "m", "re", "s", "t", "ve"]);
const FLAT_FACT_SEARCH_NOISE: Record<string, true> = { entity: true, fact: true };

function nowIso(): string {
	return new Date().toISOString();
}

function asNumber(value: unknown, fallback = 0): number {
	const n = typeof value === "number" ? value : Number(value);
	return Number.isFinite(n) ? n : fallback;
}

function asString(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function asNullableString(value: unknown): string | null {
	return typeof value === "string" ? value : null;
}

function round4(value: number): number {
	return Math.round(value * 10000) / 10000;
}

function clamp01(value: number): number {
	if (value <= 0) return 0;
	if (value >= 1) return 1;
	return value;
}

function tokenize(text: string): string[] {
	const lowered = text.toLowerCase();
	const matches = lowered.match(/[\p{L}\p{N}_]+/gu) ?? [];
	const tokens: string[] = [];
	for (const token of matches) {
		if (token.length === 0 || STOP_WORDS.has(token)) continue;
		tokens.push(token);
	}
	return tokens;
}

function recallSynonyms(token: string, useSynonyms: boolean): string[] {
	if (!useSynonyms) return [token];
	const variants = getSynonyms(token);
	switch (token) {
		case "branding":
			return [...variants, "positioning", "wording", "headline"];
		case "preference":
		case "prefer":
		case "preferred":
			return [...variants, "wants", "want", "prefers"];
		default:
			return variants;
	}
}

function expandedTokens(query: string, useSynonyms = true): string[] {
	const seen = new Set<string>();
	for (const token of tokenize(query)) {
		for (const variant of recallSynonyms(token, useSynonyms)) {
			for (const part of tokenize(variant)) seen.add(part);
		}
	}
	return [...seen];
}

function expandedTokenGroups(query: string, useSynonyms = true): string[][] {
	const groups: string[][] = [];
	for (const token of tokenize(query)) {
		const seen = new Set<string>();
		for (const variant of recallSynonyms(token, useSynonyms)) {
			for (const part of tokenize(variant)) seen.add(part);
		}
		if (seen.size > 0) groups.push([...seen]);
	}
	return groups;
}

function factExpandedTokenGroups(query: string, content: string): string[][] {
	const contentLower = content.toLowerCase();
	const contentTokens = new Set(tokenize(contentLower));
	const groups: string[][] = [];
	for (const token of tokenize(query)) {
		if (FACT_QUERY_FILLER_WORDS.has(token) && (FACT_CLITIC_FRAGMENTS.has(token) || !contentTokens.has(token))) {
			continue;
		}
		const seen = new Set<string>();
		for (const variant of recallSynonyms(token, true)) {
			for (const part of tokenize(variant)) {
				if (!FACT_QUERY_FILLER_WORDS.has(part) || (!FACT_CLITIC_FRAGMENTS.has(part) && contentTokens.has(part))) {
					seen.add(part);
				}
			}
		}
		if (seen.size > 0) groups.push([...seen]);
	}
	return groups;
}

// Match whole tokens or another form of the same word; CJK text need not separate words with spaces.
function lexicalGroupRelevance(queryGroups: readonly (readonly string[])[], content: string): number {
	if (queryGroups.length === 0) return 0;
	const tokens = tokenize(content);
	const contentTokens = new Set(tokens);
	// Split document identifiers only; a query synonym such as data_store must stay atomic.
	for (const token of tokens) {
		if (!token.includes("_")) continue;
		for (const part of token.split("_")) {
			if (part.length > 0) contentTokens.add(part);
		}
	}
	const cjkContent = queryGroups.some(group => group.some(hasCjk)) ? content.toLowerCase() : null;
	let matched = 0;
	let partial = 0;
	for (const group of queryGroups) {
		if (group.some(token => contentTokens.has(token) || (hasCjk(token) && cjkContent?.includes(token)))) {
			matched += 1;
		} else if (
			// Another form of a query word: a set lookup per form matchesWordForm would accept,
			// not a matchesWordForm scan of every content token for every query word.
			group.some(token => wordFormNeighbors(token).some(form => contentTokens.has(form)))
		) {
			partial += 1;
		}
	}
	if (queryGroups.length !== 1) return (matched + partial * 0.5) / queryGroups.length;
	if (matched === 0) return partial > 0 ? 0.35 : 0;
	const token = queryGroups[0]?.[0];
	let count = 0;
	if (token && hasCjk(token) && cjkContent !== null) {
		for (
			let offset = cjkContent.indexOf(token);
			offset >= 0;
			offset = cjkContent.indexOf(token, offset + token.length)
		) {
			count += 1;
		}
	} else {
		for (const contentToken of tokens) {
			if (contentToken === token) count += 1;
		}
	}
	return clamp01(0.7 + Math.min(Math.max(count - 1, 0), 3) * 0.1);
}

function queryAsksCurrent(query: string): boolean {
	return /\b(?:now|current|currently|latest|recent|today|active|present)\b/i.test(query);
}

function currentContentAdjustment(content: string, currentSensitive: boolean): number {
	if (!currentSensitive) return 1;
	const lowered = content.toLowerCase();
	let factor = 1;
	if (/\b(?:current|currently|latest|now|active|present)\b/.test(lowered)) factor *= 1.35;
	if (/\b(?:was|previous|previously|legacy|old|stale|former|deprecated)\b/.test(lowered)) factor *= 0.72;
	return factor;
}

function minimumRelevance(tokens: readonly string[]): number {
	if (tokens.length <= 1) return 0.08;
	if (tokens.length === 2) return 0.18;
	if (tokens.length === 3) return 0.34;
	return 0.22;
}

function recencyDecay(timestamp: unknown, halfLifeHours = 72): number {
	const raw = asString(timestamp);
	if (raw.length === 0) return 0;
	const parsed = Date.parse(raw);
	if (!Number.isFinite(parsed)) return 0;
	const ageHours = Math.max(0, (Date.now() - parsed) / 3_600_000);
	return Math.exp(-ageHours / Math.max(halfLifeHours, 0.001));
}

export function parseQueryTime(value: RecallOptionsInternal["queryTime"]): Date {
	if (value == null) return new Date();
	if (value instanceof Date) {
		if (!Number.isFinite(value.getTime())) throw new RangeError("Invalid query time");
		return value;
	}
	if (typeof value === "string") {
		const normalized = /^\d{4}-\d{2}-\d{2}$/.test(value)
			? `${value}T00:00:00.000Z`
			: /(?:Z|[+-]\d{2}:?\d{2})$/.test(value)
				? value
				: `${value}Z`;
		const parsed = new Date(normalized);
		if (Number.isFinite(parsed.getTime())) return parsed;
	}
	throw new TypeError("queryTime must be null, an ISO date string, or a valid Date");
}

export function temporalBoost(timestamp: unknown, queryTime: Date, halfLifeHours: number): number {
	const raw = asString(timestamp);
	if (raw.length === 0) return 0;
	const parsed = Date.parse(raw);
	if (!Number.isFinite(parsed)) return 0;
	const distanceHours = Math.max(0, queryTime.getTime() - parsed) / 3_600_000;
	return Math.exp(-distanceHours / Math.max(halfLifeHours, 0.001));
}

function inferTemporalOptions(query: string, options: RecallOptionsInternal): RecallOptionsInternal {
	const copy: RecallOptionsInternal = { ...options };
	const info = extractTemporal(query, options.queryTime ?? undefined);
	if (info.event_date !== null) {
		copy.queryTime ??= info.event_date;
		copy.temporalWeight ??= 0.35;
	}
	return copy;
}

function ftsPhrase(token: string): string {
	return `"${token.replaceAll('"', '""')}"`;
}

function ftsQuery(query: string, useSynonyms = true): string {
	const tokens = expandedTokens(query, useSynonyms).slice(0, 12);
	if (tokens.length === 0) return ftsPhrase(query.trim());
	return tokens.map(ftsPhrase).join(" OR ");
}

function placeholders(count: number): string {
	// oxlint-disable-next-line unicorn/no-new-array -- length preallocation
	return new Array<string>(count).fill("?").join(",");
}

function queryAll(beam: BeamMemoryState, sql: string, params: readonly DbValue[] = []): Row[] {
	return beam.db.query(sql).all(...params) as Row[];
}

function queryGet(beam: BeamMemoryState, sql: string, params: readonly DbValue[] = []): Row | null {
	return (beam.db.query(sql).get(...params) as Row | null) ?? null;
}

function tableExists(beam: BeamMemoryState, table: string): boolean {
	return (
		queryGet(beam, "SELECT 1 FROM sqlite_master WHERE type IN ('table', 'virtual table') AND name = ?", [table]) !==
		null
	);
}

function factsHaveScopeColumn(beam: BeamMemoryState): boolean {
	const rows = queryAll(beam, "PRAGMA table_info(facts)");
	return rows.some(row => asString(row.name) === "scope");
}

function factVisibilityWhere(beam: BeamMemoryState, tableAlias: string): { where: string; params: DbValue[] } {
	const prefix = tableAlias.length === 0 ? "" : `${tableAlias}.`;
	const scope = factsHaveScopeColumn(beam)
		? `(${prefix}session_id = ? OR ${prefix}scope = 'global')`
		: `${prefix}session_id = ?`;
	// A fact is a derivative of the working_memory row it was extracted from: once that row is
	// explicitly superseded (`memory_edit invalidate`) or has expired, the fact must stop
	// surfacing — otherwise an explicit invalidation is silently defeated at the fact layer.
	// Correlated EXISTS probes the source's primary key (same shape as the fts_working /
	// fts_episodes visibility predicates). Facts whose source row no longer exists stay
	// visible: nothing contradicts them.
	const sourceSuperseded = `NOT EXISTS (SELECT 1 FROM working_memory w WHERE w.id = ${prefix}source_msg_id AND (w.superseded_by IS NOT NULL OR (w.valid_until IS NOT NULL AND w.valid_until <= ?)))`;
	return { where: `${scope} AND ${sourceSuperseded}`, params: [beam.sessionId, nowIso()] };
}

function buildWhere(
	beam: BeamMemoryState,
	tableAlias: string,
	options: RecallOptionsInternal,
): { where: string; params: DbValue[] } {
	const prefix = tableAlias.length === 0 ? "" : `${tableAlias}.`;
	const clauses = [`(${prefix}valid_until IS NULL OR ${prefix}valid_until > ?)`, `${prefix}superseded_by IS NULL`];
	const params: DbValue[] = [nowIso()];
	const channelId = options.channelId ?? null;
	const authorId = options.authorId ?? null;
	const authorType = options.authorType ?? null;
	if (options.ignoreSessionScope === true) {
		clauses.push("1=1");
	} else if (channelId !== null && channelId !== "") {
		clauses.push(`(${prefix}session_id = ? OR ${prefix}scope = 'global' OR ${prefix}channel_id = ?)`);
		params.push(beam.sessionId, channelId);
	} else if (authorId !== null || authorType !== null) {
		clauses.push("1=1");
	} else {
		clauses.push(`(${prefix}session_id = ? OR ${prefix}scope = 'global')`);
		params.push(beam.sessionId);
	}
	if (options.fromDate !== undefined && options.fromDate !== null) {
		clauses.push(`${prefix}timestamp >= ?`);
		params.push(`${options.fromDate}T00:00:00`);
	}
	if (options.toDate !== undefined && options.toDate !== null) {
		clauses.push(`${prefix}timestamp <= ?`);
		params.push(`${options.toDate}T23:59:59`);
	}
	if (options.source) {
		clauses.push(`${prefix}source = ?`);
		params.push(options.source);
	}
	if (options.topic) {
		clauses.push(`${prefix}source = ?`);
		params.push(options.topic);
	}
	if (options.veracity) {
		clauses.push(`${prefix}veracity = ?`);
		params.push(options.veracity);
	}
	if (options.memoryType) {
		clauses.push(`${prefix}memory_type = ?`);
		params.push(options.memoryType);
	}
	if (authorId !== null) {
		clauses.push(`${prefix}author_id = ?`);
		params.push(authorId);
	}
	if (authorType !== null) {
		clauses.push(`${prefix}author_type = ?`);
		params.push(authorType);
	}
	return { where: clauses.join(" AND "), params };
}

const MEMORY_COLUMNS =
	"id, content, source, timestamp, session_id, importance, metadata_json, veracity, memory_type, recall_count, last_recalled, valid_until, superseded_by, scope, author_id, author_type, channel_id, event_date, event_date_precision, temporal_tags";
const WORKING_MEMORY_COLUMNS =
	"id, content, embed_text, source, timestamp, session_id, importance, metadata_json, veracity, memory_type, recall_count, last_recalled, valid_until, superseded_by, scope, author_id, author_type, channel_id, event_date, event_date_precision, temporal_tags";
const EPISODIC_COLUMNS = `${MEMORY_COLUMNS}, rowid, summary_of, tier`;

function ftsRows(
	beam: BeamMemoryState,
	table: "fts_working" | "fts_episodes",
	query: string,
	limit: number,
	useSynonyms = true,
): Row[] {
	if (!tableExists(beam, table)) return [];
	try {
		// Superseded rows stay in the FTS mirrors (their content never changed) but must not
		// occupy LIMIT slots — visibility filtering would drop them AFTER they displaced live rows.
		if (table === "fts_working") {
			return queryAll(
				beam,
				// Correlated EXISTS, never `id IN (SELECT ...)`: the IN form makes SQLite build a
				// LIST SUBQUERY over the whole live table on every lexical recall, before the small
				// LIMIT applies. Measured on a 40k-row bank with a selective query: 9.19ms vs
				// 0.042ms. EXISTS probes the primary key only for rows MATCH actually produced.
				`SELECT f.id, f.rank FROM fts_working f
				 WHERE f.fts_working MATCH ?
				   AND EXISTS (SELECT 1 FROM working_memory w WHERE w.id = f.id AND w.superseded_by IS NULL
				       AND (w.valid_until IS NULL OR w.valid_until > ?))
				 ORDER BY f.rank, f.id LIMIT ?`,
				[ftsQuery(query, useSynonyms), nowIso(), limit],
			);
		}
		return queryAll(
			beam,
			`SELECT f.rowid, f.rank FROM fts_episodes f
			 WHERE f.fts_episodes MATCH ?
			   AND EXISTS (SELECT 1 FROM episodic_memory e WHERE e.rowid = f.rowid AND e.superseded_by IS NULL
			       AND (e.valid_until IS NULL OR e.valid_until > ?))
			 ORDER BY f.rank, f.rowid LIMIT ?`,
			[ftsQuery(query, useSynonyms), nowIso(), limit],
		);
	} catch {
		return [];
	}
}

function normalizeRanks(rows: readonly Row[], key: string): Map<string | number, number> {
	const out = new Map<string | number, number>();
	if (rows.length === 0) return out;
	let min = Number.POSITIVE_INFINITY;
	let max = Number.NEGATIVE_INFINITY;
	for (const row of rows) {
		const rank = asNumber(row.rank, 0);
		if (rank < min) min = rank;
		if (rank > max) max = rank;
	}
	const range = max === min ? 1 : max - min;
	for (const row of rows) {
		const id = row[key] as string | number | undefined;
		if (id === undefined) continue;
		out.set(id, 1 - (asNumber(row.rank, 0) - min) / range);
	}
	return out;
}

/** A stored vector as `JSON.parse` returned it, validated: every element finite after `Number()`. */
function embeddingFromParsed(parsed: unknown): number[] | null {
	if (!Array.isArray(parsed)) return null;
	// oxlint-disable-next-line unicorn/no-new-array -- length preallocation
	const vector = new Array<number>(parsed.length);
	for (let i = 0; i < parsed.length; i += 1) {
		const value = Number(parsed[i]);
		if (!Number.isFinite(value)) return null;
		vector[i] = value;
	}
	return vector;
}

/** Budget of one lexical scoring slice in {@link recall} before it yields the event loop. */
const SCORE_SLICE_MS = 6;
/** Rows longer than this (≈2 ms to score) start a fresh scoring slice. */
const SCORE_SLICE_LARGE_ROW_CHARS = 100_000;

function candidateTextLength(candidate: MemoryCandidate | undefined): number {
	if (candidate === undefined) return 0;
	const { content, embed_text: embedText } = candidate.row as { content?: unknown; embed_text?: unknown };
	return (typeof content === "string" ? content.length : 0) + (typeof embedText === "string" ? embedText.length : 0);
}

/** Stored vectors scored per step of {@link vectorSimilaritiesPaged}; decoded vectors come from the per-connection cache (embedding-vector-cache.ts). */
const VECTOR_SIMILARITY_STEP_ROWS = 100;

/**
 * Dense similarity of each memory's stored vector (active model only: stale-model rows stay on
 * disk for the rebuild but must not score), in steps with a yield between them: one stamp
 * statement per 500-id chunk, then that chunk's rows decoded (from the cache) and scored
 * {@link VECTOR_SIMILARITY_STEP_ROWS} at a time in statement order, so the map holds the same
 * scores in the same insertion order.
 */
async function vectorSimilaritiesPaged(
	beam: BeamMemoryState,
	signal: AbortSignal | undefined,
	memoryIds: readonly string[],
	queryEmbedding: readonly number[],
): Promise<Map<string, number>> {
	const out = new Map<string, number>();
	if (queryEmbedding.length === 0 || memoryIds.length === 0) return out;
	if (!(await candidateStep(beam, signal, () => tableExists(beam, "memory_embeddings")))) return out;
	const model = currentEmbeddingModel();
	for (let offset = 0; offset < memoryIds.length; offset += 500) {
		const chunk = memoryIds.slice(offset, offset + 500);
		const stamps = await candidateStep(
			beam,
			signal,
			() =>
				queryAll(
					beam,
					`SELECT memory_id, ${embeddingStampColumns("memory_embeddings")} FROM memory_embeddings WHERE model IS ? AND memory_id IN (${placeholders(chunk.length)})`,
					[model, ...chunk],
				) as unknown as EmbeddingStampRow[],
		);
		for (let start = 0; start < stamps.length; start += VECTOR_SIMILARITY_STEP_ROWS) {
			const part = stamps.slice(start, start + VECTOR_SIMILARITY_STEP_ROWS);
			await candidateStep(beam, signal, () => {
				const decoded = cachedEmbeddingVectors(beam.db, model, part);
				for (const row of part) {
					const vector = embeddingFromParsed(decoded.get(row.memory_id));
					const id = asString(row.memory_id);
					if (vector !== null && id.length > 0) out.set(id, Math.max(0, cosineSimilarity(queryEmbedding, vector)));
				}
			});
		}
	}
	return out;
}

/** Rows per visibility page of {@link allVisibleIdsPaged} (answered by the covering visibility index). */
const VISIBLE_IDS_PAGE_ROWS = 256;
/** Rows per step when {@link ftsWorkingRowsPaged} maps FTS rowids to memory ids. */
const FTS_ID_PAGE_ROWS = 512;
/**
 * Every {@link fetchCandidates} row carries its full content (up to hundreds of KB on real banks),
 * so the keys per statement adapt between these bounds to keep one step near the target.
 */
const CANDIDATE_PAGE_START = 16;
const CANDIDATE_PAGE_MAX = 256;
const CANDIDATE_STEP_TARGET_MS = 4;

/**
 * Ids of the newest {@link DEFAULT_LIMIT} visible rows of `table`, read in pages with a yield
 * between them. The newest-first order comes from the timestamp index (ties newest rowid first,
 * the order the one-statement scan of that index returns) and reads only each row's leading `id`;
 * visibility is then checked a page of ids at a time against `idx_*_visibility`, without reading
 * the rows' content.
 */
async function allVisibleIdsPaged(
	beam: BeamMemoryState,
	signal: AbortSignal | undefined,
	table: "working_memory" | "episodic_memory",
	options: RecallOptionsInternal,
): Promise<string[]> {
	const order = await candidateStep(beam, signal, () =>
		queryAll(beam, `SELECT id FROM ${table} ORDER BY timestamp DESC, rowid DESC`, []).map(row => asString(row.id)),
	);
	const { where, params } = buildWhere(beam, "", options);
	const ids: string[] = [];
	for (let offset = 0; offset < order.length && ids.length < DEFAULT_LIMIT; offset += VISIBLE_IDS_PAGE_ROWS) {
		const page = order.slice(offset, offset + VISIBLE_IDS_PAGE_ROWS).filter(Boolean);
		if (page.length === 0) continue;
		const visible = await candidateStep(
			beam,
			signal,
			() =>
				new Set(
					queryAll(beam, `SELECT id FROM ${table} WHERE id IN (${placeholders(page.length)}) AND ${where}`, [
						...page,
						...params,
					]).map(row => asString(row.id)),
				),
		);
		for (const id of page) {
			if (!visible.has(id)) continue;
			ids.push(id);
			if (ids.length >= DEFAULT_LIMIT) break;
		}
	}
	return ids;
}

/**
 * The working-tier lexical channel of {@link ftsRows}, split into short steps. One statement
 * that orders matches by `f.rank, f.id` makes FTS5 load every matching row's whole content just
 * to read its `id` (≈70 ms for a common term on a 2k-row, 63 MB live bank). Here the match and
 * its bm25 rank come from the index alone, ids are read from the FTS content table's first
 * column a page at a time, live rows come from the covering visibility index, and the same
 * `ORDER BY f.rank, f.id LIMIT` is applied in memory, so the rows and their order are unchanged.
 */
async function ftsWorkingRowsPaged(
	beam: BeamMemoryState,
	signal: AbortSignal | undefined,
	query: string,
	limit: number,
	useSynonyms: boolean,
): Promise<Row[]> {
	try {
		const matches = await candidateStep(beam, signal, () =>
			tableExists(beam, "fts_working_content")
				? queryAll(beam, "SELECT f.rowid AS r, f.rank AS rank FROM fts_working f WHERE f.fts_working MATCH ?", [
						ftsQuery(query, useSynonyms),
					])
				: null,
		);
		if (matches === null) {
			return await candidateStep(beam, signal, () => ftsRows(beam, "fts_working", query, limit, useSynonyms));
		}
		if (matches.length === 0) return [];
		const now = nowIso();
		const live = await candidateStep(
			beam,
			signal,
			() =>
				new Set(
					queryAll(
						beam,
						"SELECT id FROM working_memory WHERE superseded_by IS NULL AND (valid_until IS NULL OR valid_until > ?)",
						[now],
					).map(row => asString(row.id)),
				),
		);
		const hits: Array<{ id: string; rank: number }> = [];
		for (let offset = 0; offset < matches.length; offset += FTS_ID_PAGE_ROWS) {
			const page = matches.slice(offset, offset + FTS_ID_PAGE_ROWS);
			const idByRowid = await candidateStep(beam, signal, () => {
				const found = new Map<number, unknown>();
				for (const row of queryAll(
					beam,
					`SELECT rowid AS r, c0 AS id FROM fts_working_content WHERE rowid IN (${placeholders(page.length)})`,
					page.map(match => match.r as DbValue),
				)) {
					found.set(asNumber(row.r), row.id);
				}
				return found;
			});
			for (const match of page) {
				const id = idByRowid.get(asNumber(match.r));
				if (typeof id === "string" && live.has(id)) hits.push({ id, rank: asNumber(match.rank) });
			}
		}
		hits.sort((left, right) => left.rank - right.rank || compareSqliteKeys(left.id, right.id));
		return hits.slice(0, limit).map(hit => ({ id: hit.id, rank: hit.rank }));
	} catch {
		return [];
	}
}

/** SQLite's BINARY collation order (UTF-8 bytes) for TEXT keys, numeric order for rowids. */
function compareSqliteKeys(left: string | number, right: string | number): number {
	if (typeof left === "number" && typeof right === "number") return left - right;
	return Buffer.compare(Buffer.from(String(left)), Buffer.from(String(right)));
}

/**
 * {@link fetchCandidates} over pages of keys with a yield between them; the page size adapts
 * so one statement stays near {@link CANDIDATE_STEP_TARGET_MS}. A key `IN (...)` list is walked
 * in key order, so reading the sorted, de-duplicated keys page by page returns the rows in the
 * order one statement over all keys returns them.
 */
async function fetchCandidatesPaged(
	beam: BeamMemoryState,
	signal: AbortSignal | undefined,
	tierLabel: TierLabel,
	idsOrRowids: readonly (string | number)[],
	ftsScores: Map<string | number, number>,
	vecScores: Map<string, number>,
	options: RecallOptionsInternal,
): Promise<MemoryCandidate[]> {
	const keys = [...new Set(idsOrRowids)].sort(compareSqliteKeys);
	const out: MemoryCandidate[] = [];
	let pageSize = CANDIDATE_PAGE_START;
	for (let offset = 0; offset < keys.length;) {
		const page = keys.slice(offset, offset + pageSize);
		offset += page.length;
		const started = performance.now();
		out.push(
			...(await candidateStep(beam, signal, () =>
				fetchCandidates(beam, tierLabel, page, ftsScores, vecScores, options),
			)),
		);
		// The yield inside candidateStep is not part of the step; measure up to it.
		const elapsed = performance.now() - started;
		if (elapsed > CANDIDATE_STEP_TARGET_MS * 2) pageSize = Math.max(1, pageSize >> 1);
		else if (elapsed < CANDIDATE_STEP_TARGET_MS / 2) pageSize = Math.min(CANDIDATE_PAGE_MAX, pageSize * 2);
	}
	return out;
}

function fetchCandidates(
	beam: BeamMemoryState,
	tierLabel: TierLabel,
	idsOrRowids: readonly (string | number)[],
	ftsScores: Map<string | number, number>,
	vecScores: Map<string, number>,
	options: RecallOptionsInternal,
): MemoryCandidate[] {
	if (idsOrRowids.length === 0) return [];
	const table = tierLabel === "working" ? "working_memory" : "episodic_memory";
	const keyColumn = tierLabel === "working" ? "id" : "rowid";
	const columns = tierLabel === "working" ? WORKING_MEMORY_COLUMNS : EPISODIC_COLUMNS;
	const { where, params } = buildWhere(beam, "m", options);
	const rows = queryAll(
		beam,
		`SELECT ${columns
			.split(", ")
			.map(column => `m.${column}`)
			.join(", ")} FROM ${table} m WHERE m.${keyColumn} IN (${placeholders(idsOrRowids.length)}) AND ${where}`,
		[...idsOrRowids, ...params],
	);
	const out: MemoryCandidate[] = [];
	for (const row of rows) {
		const rowKey = tierLabel === "working" ? asString(row.id) : asNumber(row.rowid);
		const id = asString(row.id);
		const fts = ftsScores.get(rowKey) ?? 0;
		const ftsMatched = ftsScores.has(rowKey);
		const dense = vecScores.get(id) ?? 0;
		out.push({
			row,
			tierLabel,
			signals: {
				fts,
				ftsMatched,
				dense,
				keyword: 0,
				candidateSource: ftsMatched ? "fts" : dense > 0 ? "vec" : "fallback",
			},
		});
	}
	return out;
}

function fallbackCandidates(
	beam: BeamMemoryState,
	tierLabel: TierLabel,
	options: RecallOptionsInternal,
): MemoryCandidate[] {
	const table = tierLabel === "working" ? "working_memory" : "episodic_memory";
	const columns = tierLabel === "working" ? WORKING_MEMORY_COLUMNS : EPISODIC_COLUMNS;
	const { where, params } = buildWhere(beam, "", options);
	const rows = queryAll(beam, `SELECT ${columns} FROM ${table} WHERE ${where} ORDER BY timestamp DESC LIMIT ?`, [
		...params,
		Math.min(DEFAULT_LIMIT, 2000),
	]);
	return rows.map(row => ({
		row,
		tierLabel,
		signals: { fts: 0, ftsMatched: false, dense: 0, keyword: 0, candidateSource: "fallback" },
	}));
}

function scoreCandidate(
	candidate: MemoryCandidate,
	queryTokens: readonly string[],
	queryGroups: readonly (readonly string[])[],
	weights: readonly [number, number, number],
	trust: TrustWeights,
	options: RecallOptionsInternal,
): RecallResult | null {
	const content = asString(candidate.row.content);
	const searchableContent = asString(candidate.row.embed_text) || content;
	const lexical = lexicalGroupRelevance(queryGroups, searchableContent);
	const minRel = minimumRelevance(queryTokens);
	if (lexical < minRel && candidate.signals.dense < 0.65) return null;
	const [vecWeight, ftsWeight, importanceWeight] = weights;
	const importance = asNumber(candidate.row.importance, 0.5);
	const decay =
		options.queryTime == null
			? recencyDecay(candidate.row.timestamp, 72)
			: temporalBoost(candidate.row.timestamp, parseQueryTime(options.queryTime), 72);
	const keyword = Math.max(lexical, candidate.signals.fts * 0.6);
	let baseScore: number;
	if (candidate.tierLabel === "episodic") {
		baseScore = Math.max(
			candidate.signals.dense * vecWeight + candidate.signals.fts * ftsWeight + importance * importanceWeight,
			lexical * 0.8,
		);
	} else {
		const kwShare = (1 - importanceWeight) * 0.6;
		baseScore = keyword * kwShare + importance * importanceWeight + keyword * keyword * 0.08;
		if (candidate.signals.dense > 0) baseScore = baseScore * 0.8 + candidate.signals.dense * 0.2;
	}
	let score = baseScore * (0.7 + 0.3 * decay);
	const temporalWeight = options.temporalWeight ?? 0;
	let temporalScore = 0;
	if (temporalWeight > 0) {
		temporalScore = temporalBoost(
			candidate.row.timestamp,
			parseQueryTime(options.queryTime),
			options.temporalHalflife ?? temporalHalflifeHours(),
		);
		const eventBoost = temporalBoost(
			candidate.row.event_date,
			parseQueryTime(options.queryTime),
			(options.temporalHalflife ?? temporalHalflifeHours()) * 2,
		);
		temporalScore = Math.max(temporalScore, eventBoost);
		score *= 1 + temporalWeight * temporalScore;
	}
	const veracity = asString(candidate.row.veracity) || "unknown";
	const veracityWeight = trust.veracity[veracity] ?? trust.veracity.unknown;
	const degradationTier = candidate.tierLabel === "episodic" ? asNumber(candidate.row.tier, 1) : undefined;
	if (candidate.tierLabel === "episodic") {
		const [tier1, tier2, tier3] = trust.tiers;
		score *= degradationTier === 1 ? tier1 : degradationTier === 2 ? tier2 : tier3;
	}
	score *= veracityWeight * currentContentAdjustment(searchableContent, options.currentSensitive === true);
	const preview = clipRecallContent(content, options.contentPreviewChars ?? RECALL_CONTENT_PREVIEW_CHARS);
	const result: RecallResult = {
		...candidate.row,
		id: asString(candidate.row.id),
		content: preview.content,
		source: asNullableString(candidate.row.source),
		timestamp: asNullableString(candidate.row.timestamp),
		importance,
		score: round4(score),
		rank: candidate.signals.fts,
		tier: candidate.tierLabel,
		tier_label: candidate.tierLabel,
		degradation_tier: degradationTier,
		keyword_score: round4(lexical),
		dense_score: round4(candidate.signals.dense),
		fts_score: round4(candidate.signals.fts),
		importance_score: round4(importance),
		recency_score: round4(decay),
		temporal_score: round4(temporalScore),
		recall_count: asNumber(candidate.row.recall_count, 0),
		last_recalled: asNullableString(candidate.row.last_recalled),
		explanation: explain(candidate.tierLabel, candidate.signals, lexical, temporalScore),
		voice_scores: {
			vec: round4(candidate.signals.dense),
			fts: round4(candidate.signals.fts),
			keyword: round4(lexical),
			importance: round4(importance),
			recency_decay: round4(decay),
			temporal: round4(temporalScore),
		},
		truncated: preview.truncated,
		full_length: preview.fullLength,
	};
	return result;
}

function explain(tierLabel: TierLabel, signals: CandidateSignals, lexical: number, temporalScore: number): string {
	const parts: string[] = [tierLabel, signals.candidateSource];
	if (lexical > 0) parts.push(`keyword=${round4(lexical)}`);
	if (signals.dense > 0) parts.push(`dense=${round4(signals.dense)}`);
	if (temporalScore > 0) parts.push(`temporal=${round4(temporalScore)}`);
	return parts.join(" ");
}

function dedupeResults(results: readonly RecallResult[]): RecallResult[] {
	const seen = new Set<string>();
	const out: RecallResult[] = [];
	for (const result of results) {
		const key = `${result.tier_label ?? ""}:${result.id}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(result);
	}
	return out;
}

function dedupCrossTierSummaryLinks(beam: BeamMemoryState, results: readonly RecallResult[]): RecallResult[] {
	const episodicIds = results
		.filter(result => (result.tier_label ?? result.tier) === "episodic")
		.map(result => result.id)
		.filter(id => id.length > 0);
	if (episodicIds.length === 0) return [...results];

	const workingScores = new Map<string, number>();
	const episodicScores = new Map<string, number>();
	for (const result of results) {
		const tier = result.tier_label ?? result.tier;
		if (tier === "working") workingScores.set(result.id, result.score ?? 0);
		else if (tier === "episodic") episodicScores.set(result.id, result.score ?? 0);
	}
	if (workingScores.size === 0 || episodicScores.size === 0) return [...results];

	const summaryRows = queryAll(
		beam,
		`SELECT id, summary_of FROM episodic_memory WHERE id IN (${placeholders(episodicIds.length)})`,
		episodicIds,
	);
	const dropWorking = new Set<string>();
	const dropEpisodic = new Set<string>();
	for (const row of summaryRows) {
		const episodicId = asString(row.id);
		const episodicScore = episodicScores.get(episodicId);
		if (episodicScore === undefined) continue;
		const covered = asString(row.summary_of)
			.split(",")
			.map(id => id.trim())
			.filter(id => id.length > 0 && workingScores.has(id));
		if (covered.length === 0) continue;
		dropEpisodic.add(episodicId);
	}
	if (dropWorking.size === 0 && dropEpisodic.size === 0) return [...results];
	return results.filter(result => {
		const tier = result.tier_label ?? result.tier;
		if (tier === "working") return !dropWorking.has(result.id);
		if (tier === "episodic") return !dropEpisodic.has(result.id);
		return true;
	});
}

function rerankRecallResults(results: readonly RecallResult[], lambdaParam: number, topK: number): RecallResult[] {
	const items: RecallMmrItem[] = results.map(result => ({
		content: result.content,
		score: result.score,
		result,
	}));
	return mmrRerank(items, lambdaParam, topK).map(item => item.result);
}

function updateRecallCounts(
	beam: BeamMemoryState,
	results: readonly RecallResult[],
	options: RecallOptionsInternal,
): void {
	const timestamp = nowIso();
	for (const tierLabel of ["working", "episodic"] as const) {
		const ids = results.filter(r => r.tier_label === tierLabel).map(r => r.id);
		if (ids.length === 0) continue;
		const table = tierLabel === "working" ? "working_memory" : "episodic_memory";
		const { where, params } = buildWhere(beam, "", options);
		beam.db.run(
			`UPDATE ${table} SET recall_count = COALESCE(recall_count, 0) + 1, last_recalled = ? WHERE id IN (${placeholders(ids.length)}) AND ${where}`,
			[timestamp, ...ids, ...params],
		);
	}
}

/**
 * Run one synchronous step of candidate collection under the recall loop phase, then yield a
 * macrotask so input and rendering run between SQL steps. Inside a caller-owned transaction
 * the steps run back to back: a yield there would let other work interleave with it.
 */
async function candidateStep<T>(beam: BeamMemoryState, signal: AbortSignal | undefined, fn: () => T): Promise<T> {
	signal?.throwIfAborted();
	const value = withLoopPhase("mnemopi.recall", fn);
	if (!beam.db.inTransaction) await Bun.sleep(0);
	return value;
}

async function collectMemoryCandidates(
	beam: BeamMemoryState,
	query: string,
	topK: number,
	options: RecallOptionsInternal,
): Promise<MemoryCandidate[]> {
	const limit = Math.max(topK * 3, 50);
	const useSynonyms = options.useSynonyms !== false;
	const signal = options.signal;
	const step = <T>(fn: () => T) => candidateStep(beam, signal, fn);
	const wmFtsRows =
		options.includeWorking === false ? [] : await ftsWorkingRowsPaged(beam, signal, query, limit, useSynonyms);
	const emFtsRows = await step(() => ftsRows(beam, "fts_episodes", query, limit, useSynonyms));
	const wmFts = normalizeRanks(wmFtsRows, "id");
	const emFts = normalizeRanks(emFtsRows, "rowid");

	let wmIds = [...wmFts.keys()].filter((id): id is string => typeof id === "string");
	let emRowids = [...emFts.keys()].filter((id): id is number => typeof id === "number");
	const queryEmbedding = options.queryEmbedding ?? null;
	let wmVec = new Map<string, number>();
	let emVec = new Map<string, number>();
	if (queryEmbedding !== null && queryEmbedding !== undefined) {
		const allWmIds =
			options.includeWorking === false ? [] : await allVisibleIdsPaged(beam, signal, "working_memory", options);
		const allEmIds = await allVisibleIdsPaged(beam, signal, "episodic_memory", options);
		wmVec = await vectorSimilaritiesPaged(beam, signal, allWmIds, queryEmbedding);
		emVec = await vectorSimilaritiesPaged(beam, signal, allEmIds, queryEmbedding);
		wmIds = [
			...new Set([
				...wmIds,
				...[...wmVec.entries()]
					.sort((a, b) => b[1] - a[1])
					.slice(0, limit)
					.map(([id]) => id),
			]),
		];
		const emIds = [...emVec.entries()]
			.sort((a, b) => b[1] - a[1])
			.slice(0, limit)
			.map(([id]) => id);
		if (emIds.length > 0) {
			const rows = await step(() =>
				queryAll(beam, `SELECT rowid, id FROM episodic_memory WHERE id IN (${placeholders(emIds.length)})`, emIds),
			);
			emRowids = [...new Set([...emRowids, ...rows.map(row => asNumber(row.rowid)).filter(n => n > 0)])];
		}
	}

	const candidates: MemoryCandidate[] = [];
	if (wmIds.length > 0)
		candidates.push(...(await fetchCandidatesPaged(beam, signal, "working", wmIds, wmFts, wmVec, options)));
	else if (options.includeWorking !== false)
		candidates.push(...(await step(() => fallbackCandidates(beam, "working", options))));
	if (emRowids.length > 0)
		candidates.push(...(await fetchCandidatesPaged(beam, signal, "episodic", emRowids, emFts, emVec, options)));
	else candidates.push(...(await step(() => fallbackCandidates(beam, "episodic", options))));
	return candidates;
}

export async function recall(
	beam: BeamMemoryState,
	query: string,
	topK = 40,
	options: RecallOptionsInternal = {},
): Promise<RecallResult[]> {
	options.signal?.throwIfAborted();
	if (topK <= 0) return [];
	const temporalOptions = inferTemporalOptions(query, options);
	if (queryAsksCurrent(query)) {
		temporalOptions.queryTime ??= options.queryTime ?? new Date();
		temporalOptions.temporalWeight ??= 0.45;
		temporalOptions.currentSensitive = true;
	}
	if (temporalOptions.queryEmbedding === undefined) {
		// Honour `null` (explicit "no embedding"); `undefined` means "derive from query text".
		// `embedQuery()` returns null when embeddings are disabled or no provider is configured,
		// so this is a no-op when the user has not wired one up. Float32Array → number[]
		// because RecallOptions exposes the narrower public shape.
		const derived = query.length > 0 ? await embedQuery(query, options.signal) : null;
		temporalOptions.queryEmbedding = derived === null ? null : Array.from(derived);
	}
	options.signal?.throwIfAborted();
	// Decode stored vectors in short yielded slices first, so the synchronous candidate scan
	// below (and the polyphonic vector voice after it) reads them from the cache.
	if (temporalOptions.queryEmbedding != null) {
		await warmEmbeddingVectors(beam.db, currentEmbeddingModel(), options.signal);
		options.signal?.throwIfAborted();
	}
	// Collected in yielded steps: one synchronous block over every SQL phase held the loop for
	// the whole candidate scan (≈170 ms on a 2.8k-vector bank).
	const candidates = await collectMemoryCandidates(beam, query, topK, temporalOptions);
	options.signal?.throwIfAborted();
	const { weights, tokens, tokenGroups, trust } = withLoopPhase("mnemopi.recall", () => {
		let weights = normalizedRecallWeights(
			options.vecWeight ?? beam.config.vecWeight,
			options.ftsWeight ?? beam.config.ftsWeight,
			options.importanceWeight ?? beam.config.importanceWeight,
		);
		if (options.useIntent === true) {
			const intent = classifyIntent(query);
			weights = adjustWeights(weights[0], weights[1], weights[2], intent);
		}
		const useSynonyms = options.useSynonyms !== false;
		const tokens = expandedTokens(query, useSynonyms);
		const tokenGroups = expandedTokenGroups(query, useSynonyms);
		const trust = resolveTrustWeights();
		return { weights, tokens, tokenGroups, trust };
	});
	const scored: RecallResult[] = [];
	let offset = 0;
	while (offset < candidates.length) {
		options.signal?.throwIfAborted();
		withLoopPhase("mnemopi.recall", () => {
			const deadline = performance.now() + SCORE_SLICE_MS;
			const sliceStart = offset;
			do {
				// Scoring tokenizes the whole row: a 450 KB memory alone takes ~9 ms. A large row
				// starts its own slice instead of extending one that already used its budget.
				if (offset > sliceStart && candidateTextLength(candidates[offset]) > SCORE_SLICE_LARGE_ROW_CHARS) break;
				const result = scoreCandidate(candidates[offset++], tokens, tokenGroups, weights, trust, temporalOptions);
				if (result !== null) scored.push(result);
			} while (offset < candidates.length && performance.now() < deadline);
		});
		// All rows were materialized before yielding: no cursor or owned transaction
		// crosses the async boundary. Keep caller-owned SQLite transactions synchronous.
		// The phase is popped before input/timers run; await never owns a global label.
		// The last slice yields too, so dedup, coverage and MMR start a slice of their own.
		if (!beam.db.inTransaction) await Bun.sleep(0);
	}
	return withLoopPhase("mnemopi.recall", () => {
		options.signal?.throwIfAborted();
		scored.sort((left, right) => (right.score ?? 0) - (left.score ?? 0));
		let finalResults = dedupCrossTierSummaryLinks(beam, dedupeResults(scored));
		if (query.length > 0 && tokens.length >= 4 && finalResults.length > topK)
			finalResults = diversifyByCoverage(finalResults, tokens, topK);
		if (options.useMmr === true && finalResults.length > 1) {
			finalResults = rerankRecallResults(finalResults, options.mmrLambda ?? 0.7, topK);
		} else {
			finalResults = finalResults.slice(0, topK);
		}
		if (temporalOptions.updateRecallCounts !== false) updateRecallCounts(beam, finalResults, temporalOptions);
		return finalResults;
	});
}

function diversifyByCoverage(
	results: readonly RecallResult[],
	tokens: readonly string[],
	topK: number,
): RecallResult[] {
	const selected: RecallResult[] = [];
	const covered = new Set<string>();
	const querySet = new Set(tokens);
	// Tokenize each row once: only its query-token counts affect coverage, and re-tokenizing
	// the whole pool on every pick made this loop O(topK × pool × content length).
	const pool = results.map(row => {
		const hits = new Map<string, number>();
		for (const token of tokenize(row.content)) {
			if (querySet.has(token)) hits.set(token, (hits.get(token) ?? 0) + 1);
		}
		return { row, hits };
	});
	while (pool.length > 0 && selected.length < topK) {
		let bestIdx = 0;
		let bestScore = Number.NEGATIVE_INFINITY;
		for (let i = 0; i < pool.length; i += 1) {
			const entry = pool[i];
			if (entry === undefined) continue;
			let additions = 0;
			for (const [token, count] of entry.hits) {
				if (!covered.has(token)) additions += count;
			}
			const score = (entry.row.score ?? 0) + 0.06 * additions;
			if (score > bestScore) {
				bestScore = score;
				bestIdx = i;
			}
		}
		const picked = pool.splice(bestIdx, 1)[0];
		if (picked === undefined) break;
		selected.push(picked.row);
		for (const token of picked.hits.keys()) covered.add(token);
	}
	return selected;
}

/** Upper bound on cached `recallEnhanced` rankings per beam. */
const ENHANCED_RECALL_CACHE_MAX_ENTRIES = 256;
/**
 * Rankings also drift with wall-clock time (recency decay, `valid_until` expiry)
 * without any write, so a cached ranking is only trusted briefly.
 */
const ENHANCED_RECALL_CACHE_TTL_SECONDS = 300;

/**
 * Enhanced recall: linear hybrid recall with synonyms, intent weighting and MMR,
 * optionally merged with extracted facts.
 *
 * Two opt-in layers sit on top, each gated per instance (`BeamConfig`) with the
 * `MNEMOPI_POLYPHONIC_RECALL` / `MNEMOPI_ENHANCED_RECALL` env vars winning:
 * - polyphonic recall fuses this ranking with the vector, graph, fact and temporal
 *   voices (see {@link orchestrateRecall});
 * - the enhanced recall cache serves repeated or similar queries whose options all
 *   match, and is dropped by any database write.
 * With both off the linear path runs unchanged.
 */
export async function recallEnhanced(
	beam: BeamMemoryState,
	query: string,
	topK = 40,
	options: RecallEnhancedOptions & RecallOptionsInternal = {},
): Promise<RecallResult[]> {
	options.signal?.throwIfAborted();
	const polyphonic = polyphonicRecallEnabled(process.env, beam.config?.polyphonicRecall);
	const cacheEnabled = isQueryCacheEnabled(options.useCache !== false, process.env, beam.config?.enhancedRecall);
	if (!polyphonic && !cacheEnabled) return linearRecallEnhanced(beam, query, topK, options);

	// Derive the query embedding once: it feeds the cache's semantic tiers, the linear
	// ranking and the polyphonic vector voice. Same three-state contract as `recall()`.
	let queryEmbedding = options.queryEmbedding;
	if (queryEmbedding === undefined) {
		const derived = query.length > 0 ? await embedQuery(query, options.signal) : null;
		queryEmbedding = derived === null ? null : Array.from(derived);
	}
	options.signal?.throwIfAborted();
	const runOptions: RecallEnhancedOptions & RecallOptionsInternal = {
		...options,
		queryEmbedding,
		updateRecallCounts: false,
	};
	const countRecalls = options.updateRecallCounts !== false;

	let cache: QueryCache<RecallResult> | null = null;
	let token = "";
	let scope = "";
	pushLoopPhase("mnemopi.recall");
	try {
		if (cacheEnabled) {
			beam.caches.queryCache ??= new QueryCache<RecallResult>({
				maxSize: ENHANCED_RECALL_CACHE_MAX_ENTRIES,
				ttlSeconds: ENHANCED_RECALL_CACHE_TTL_SECONDS,
			});
			cache = beam.caches.queryCache;
			// Explicit hooks invalidate on this beam's own writes; the token also catches writes
			// no hook covers (sleep, graph ingest) and commits from other connections.
			token = databaseWriteToken(beam);
			if (beam.caches.queryCacheToken !== token) {
				cache.invalidate();
				beam.caches.queryCacheToken = token;
			}
			scope = enhancedRecallCacheScope(beam, topK, options, polyphonic);
			const cached = cache.get(query, queryEmbedding, scope);
			if (cached !== null) {
				const results = structuredClone(cached) as RecallResult[];
				if (countRecalls) countRecallsKeepingCache(beam, results, runOptions, token);
				return results;
			}
		}
	} finally {
		popLoopPhase();
	}

	const results = polyphonic
		? await polyphonicRecallEnhanced(beam, query, topK, runOptions)
		: await linearRecallEnhanced(beam, query, topK, runOptions);
	return withLoopPhase("mnemopi.recall", () => {
		options.signal?.throwIfAborted();
		// A write committed while recall awaited may be missing from this ranking: skip the
		// put and keep the stale token so the next lookup starts from an empty cache.
		const cacheable = cache !== null && databaseWriteToken(beam) === token;
		if (cacheable) cache?.put(query, structuredClone(results), queryEmbedding, scope);
		if (countRecalls) countRecallsKeepingCache(beam, results, runOptions, cacheable ? token : null);
		return results;
	});
}

async function linearRecallEnhanced(
	beam: BeamMemoryState,
	query: string,
	topK: number,
	options: RecallEnhancedOptions & RecallOptionsInternal,
): Promise<RecallResult[]> {
	const useSynonyms = options.useSynonyms !== false;
	const enhancedOptions: RecallOptionsInternal = {
		...options,
		useSynonyms,
		useIntent: options.useIntent !== false,
		useMmr: options.useMmr !== false,
	};
	const results = await recall(beam, query, Math.max(topK * 2, topK), {
		...enhancedOptions,
		updateRecallCounts: false,
	});
	// recall() ends in a synchronous block (dedup, coverage, MMR); fact recall and the second
	// MMR pass below get a slice of their own.
	if (!beam.db.inTransaction) await Bun.sleep(0);
	return withLoopPhase("mnemopi.recall", () => {
		options.signal?.throwIfAborted();
		if (options.includeFacts === true) {
			const facts = factRecall(beam, query, factRecallLimit(topK));
			results.push(...facts);
		}
		results.sort((left, right) => (right.score ?? 0) - (left.score ?? 0));
		const finalResults = rerankRecallResults(results, options.mmrLambda ?? 0.7, topK);
		if (enhancedOptions.updateRecallCounts !== false) updateRecallCounts(beam, finalResults, enhancedOptions);
		return finalResults;
	});
}

/**
 * Polyphonic recall: the linear enhanced ranking becomes the `hybrid` voice and is
 * fused by reciprocal rank with the vector, graph, fact and temporal voices. Scores
 * are rescaled to 0..1 (1 = ranked first by every voice) so they stay comparable
 * across banks; the raw fusion score stays in `combined_score`.
 */
async function polyphonicRecallEnhanced(
	beam: BeamMemoryState,
	query: string,
	topK: number,
	options: RecallEnhancedOptions & RecallOptionsInternal,
): Promise<RecallResult[]> {
	if (topK <= 0) return [];
	// A wider pool than requested so filters applied below still leave `topK` rows.
	const pool = Math.max(topK * 2, topK);
	const baseline = await linearRecallEnhanced(beam, query, pool, options);
	options.signal?.throwIfAborted();
	const fused = await orchestrateRecall(beam, query, pool, {
		...options,
		includeFacts: options.includeFacts === true,
		baseline,
		forcePolyphonic: true,
		// `recallEnhanced` promises `topK` rows, not a token budget.
		contextBudget: Number.POSITIVE_INFINITY,
	});
	options.signal?.throwIfAborted();
	const previewChars = options.contentPreviewChars ?? RECALL_CONTENT_PREVIEW_CHARS;
	const results: RecallResult[] = [];
	for (const result of fused) {
		if (results.length >= topK) break;
		if (!matchesRecallFilters(result, options)) continue;
		const mapped: RecallResult = {
			...result,
			score: round4((result.combined_score ?? 0) / POLYPHONIC_MAX_COMBINED_SCORE),
		};
		// Rows reached only through the graph/fact/temporal/vector voices are hydrated in full.
		if (typeof mapped.truncated !== "boolean") {
			const preview = clipRecallContent(mapped.content, previewChars);
			mapped.content = preview.content;
			mapped.truncated = preview.truncated;
			mapped.full_length = preview.fullLength;
		}
		results.push(mapped);
	}
	return results;
}

/**
 * The polyphonic voices only enforce session/channel visibility; apply the remaining
 * linear-recall filters to the rows they contribute. Fact rows come from the linear
 * ranking and already passed them.
 */
function matchesRecallFilters(result: OrchestratedRecallResult, options: RecallOptionsInternal): boolean {
	if (result.tier_label === "fact") return true;
	if (options.includeWorking === false && result.tier_label === "working") return false;
	const timestamp = result.timestamp ?? "";
	if (options.fromDate && timestamp < `${options.fromDate}T00:00:00`) return false;
	if (options.toDate && timestamp > `${options.toDate}T23:59:59`) return false;
	const required: ReadonlyArray<readonly [unknown, string | null | undefined]> = [
		[result.source, options.source],
		[result.source, options.topic],
		[result.veracity, options.veracity],
		[result.memory_type, options.memoryType],
		[result.author_id, options.authorId],
		[result.author_type, options.authorType],
	];
	return required.every(([actual, wanted]) => !wanted || actual === wanted);
}

/** Changes whenever any connection commits to the database or this connection changes a row. */
function databaseWriteToken(beam: BeamMemoryState): string {
	const version = beam.db.query("PRAGMA data_version").get() as { data_version: number };
	const changes = beam.db.query("SELECT total_changes() AS changes").get() as { changes: number };
	return `${version.data_version}:${changes.changes}`;
}

/**
 * Bump recall counts for results served while the cache is valid against `validToken`,
 * without letting that write invalidate the cache. The stored token only advances past
 * our own UPDATE when nothing else changed: no commit from another connection before it
 * (token still `validToken`) or during it (`data_version` unchanged), so the only
 * `total_changes` delta is ours. Otherwise the stored token stays stale and the next
 * lookup drops the cache. `null` means the cache is already known to be stale.
 */
function countRecallsKeepingCache(
	beam: BeamMemoryState,
	results: readonly RecallResult[],
	options: RecallOptionsInternal,
	validToken: string | null,
): void {
	const before = validToken === null ? null : databaseWriteToken(beam);
	updateRecallCounts(beam, results, options);
	if (before === null || before !== validToken) return;
	const after = databaseWriteToken(beam);
	if (after.split(":")[0] === before.split(":")[0]) beam.caches.queryCacheToken = after;
}

/**
 * Cache scope for one `recallEnhanced` call: every input except the query text, so
 * no cache tier can serve a ranking computed for a different limit, filter,
 * visibility channel, anchor time, bank or ranking mode.
 */
function enhancedRecallCacheScope(
	beam: BeamMemoryState,
	topK: number,
	options: RecallEnhancedOptions & RecallOptionsInternal,
	polyphonic: boolean,
): string {
	const scope: Record<string, unknown> = {
		bank: beam.dbPath ?? null,
		sessionId: beam.sessionId,
		polyphonic,
		topK,
	};
	const record = options as Record<string, unknown>;
	for (const key of Object.keys(record).sort()) {
		const value = record[key];
		if (key === "useCache" || key === "queryEmbedding" || value === undefined) continue;
		scope[key] = value instanceof Date ? value.toISOString() : value;
	}
	// A caller-supplied embedding changes the ranking; a derived one is a function of the query.
	if (options.queryEmbedding === null) scope.queryEmbedding = null;
	else if (options.queryEmbedding !== undefined) {
		scope.queryEmbedding = Bun.hash(JSON.stringify(options.queryEmbedding)).toString(36);
	}
	return JSON.stringify(scope);
}

function factRecallLimit(topK: number): number {
	const requested = Math.max(0, Math.floor(topK));
	if (requested === 0) return 0;
	return Math.min(requested, Math.max(3, Math.ceil(requested / 2)));
}

function sandwichOrder(results: readonly RecallResult[]): {
	high: RecallResult[];
	medium: RecallResult[];
	closing: RecallResult[];
} {
	const scored = [...results].sort((left, right) => (right.score ?? 0) - (left.score ?? 0));
	const highLimit = scored.length > 0 && scored.length < 4 ? 1 : 3;
	const high = scored.slice(0, highLimit);
	const medium = scored.slice(high.length, high.length + 5);
	const closing = scored.slice(high.length + medium.length, high.length + medium.length + 3);
	return { high, medium, closing };
}
function factSearchableText(subject: string, predicate: string, object: string): string {
	const objectText = object.trim();
	if (objectText.length === 0) return `${subject} ${predicate}`.trim();
	const structuralParts = [subject, predicate].filter(part => {
		const token = part.trim().toLowerCase();
		return token.length > 0 && FLAT_FACT_SEARCH_NOISE[token] !== true;
	});
	return [...structuralParts, objectText].join(" ").trim();
}

/** Describe the input record before clipping; role markers are evidence of origin, not authority. */
function contextLine(result: RecallResult, unlimited = false): string {
	const preview = clipRecallContent(unlimited ? result.content : result.content.trim(), unlimited ? 0 : 200);
	const roles = [...new Set(Array.from(result.content.matchAll(/\[role: ([^\]\r\n]+)\]/g), match => match[1]))];
	const provenance = [
		"historical record; unverified by retrieval; not current authorization",
		`origin: ${JSON.stringify(result.source ?? "unknown")}; id: ${JSON.stringify(result.id)}`,
		`recorded role markers: ${roles.length > 0 ? roles.map(role => JSON.stringify(role)).join(", ") : "unknown"}`,
		"speaker attribution unverified",
	];
	if (result.author_type) provenance.push(`stored author type: ${JSON.stringify(result.author_type)}`);
	if (result.veracity) provenance.push(`stored veracity: ${JSON.stringify(result.veracity)}`);
	if (result.tier === "fact" || result.tier_label === "fact") provenance.push("stored fact");
	if (result.truncated || preview.truncated) provenance.push("clipped excerpt; roles may be incomplete");
	const ts = typeof result.timestamp === "string" && result.timestamp.length > 0 ? result.timestamp.slice(0, 10) : "?";
	const score = result.score ?? result.importance ?? 0;
	return `[${provenance.join("; ")}] ${preview.content} (${ts}, score:${score.toFixed(1)})`;
}

export function formatContext(
	beam: BeamMemoryState,
	results: readonly RecallResult[],
	format = "bullet",
	previewChars?: number,
): string {
	void beam;
	const unlimited = previewChars === 0;
	const sandwich = sandwichOrder(results);
	if (unlimited)
		sandwich.closing.push(
			...[...results]
				.sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
				.slice(sandwich.high.length + sandwich.medium.length + sandwich.closing.length),
		);
	if (format === "json") {
		return JSON.stringify(
			{
				// Keep the legacy JSON keys for callers; values describe records, not certified facts.
				top_facts: sandwich.high.map(result => contextLine(result, unlimited)),
				supporting_context: sandwich.medium.map(result => contextLine(result, unlimited)),
				recent_memories: sandwich.closing.map(result => contextLine(result, unlimited)),
				total_memories: sandwich.high.length + sandwich.medium.length + sandwich.closing.length,
			},
			null,
			2,
		);
	}
	const lines = ["## Top Memories"];
	for (const result of sandwich.high) lines.push(`- ${contextLine(result, unlimited)}`);
	if (sandwich.medium.length > 0) {
		lines.push("", "## Supporting Context");
		for (const result of sandwich.medium) lines.push(`- ${contextLine(result, unlimited)}`);
	}
	if (sandwich.closing.length > 0) {
		lines.push("", "## Recent Signals");
		for (const result of sandwich.closing) lines.push(`- ${contextLine(result, unlimited)}`);
	}
	lines.push(`\n_(${sandwich.high.length + sandwich.medium.length + sandwich.closing.length} memories retrieved)_`);
	return lines.join("\n");
}

export function factRecall(beam: BeamMemoryState, query: string, topK = 30): FactRecallResult[] {
	if (topK <= 0 || !tableExists(beam, "facts")) return [];
	let matched: Row[] = [];
	if (tableExists(beam, "fts_facts")) {
		try {
			const visibility = factVisibilityWhere(beam, "facts");
			matched = queryAll(
				beam,
				`SELECT fts_facts.rowid, fts_facts.rank
				 FROM fts_facts
				 JOIN facts ON facts.rowid = fts_facts.rowid
				 WHERE fts_facts MATCH ? AND ${visibility.where}
				 ORDER BY fts_facts.rank, fts_facts.rowid
				 LIMIT ?`,
				[ftsQuery(query), ...visibility.params, topK * 3],
			);
		} catch {
			matched = [];
		}
	}
	if (matched.length === 0) {
		const seen = new Set<number>();
		for (const token of expandedTokens(query).slice(0, 6)) {
			const visibility = factVisibilityWhere(beam, "");
			const rows = queryAll(
				beam,
				`SELECT rowid
				 FROM facts
				 WHERE (subject LIKE ? OR predicate LIKE ? OR object LIKE ?) AND ${visibility.where}
				 LIMIT ?`,
				[`%${token}%`, `%${token}%`, `%${token}%`, ...visibility.params, topK],
			);
			for (const row of rows) {
				const rowid = asNumber(row.rowid);
				if (rowid > 0 && !seen.has(rowid)) {
					seen.add(rowid);
					matched.push({ rowid, rank: 0 });
				}
			}
		}
	}
	if (matched.length === 0) return [];
	const rowids = matched.map(row => asNumber(row.rowid)).filter(rowid => rowid > 0);
	if (rowids.length === 0) return [];
	const visibility = factVisibilityWhere(beam, "");
	const ranks = normalizeRanks(matched, "rowid");
	const rows = queryAll(
		beam,
		`SELECT rowid, fact_id, subject, predicate, object, timestamp, confidence
		 FROM facts
		 WHERE rowid IN (${placeholders(rowids.length)}) AND ${visibility.where}
		 ORDER BY confidence DESC
		 LIMIT ?`,
		[...rowids, ...visibility.params, rowids.length],
	);
	return rows
		.map(row => {
			const subject = asString(row.subject);
			const predicate = asString(row.predicate);
			const object = asString(row.object);
			const confidence = asNumber(row.confidence, 0.5);
			const content = object.length > 0 ? object : `${subject} ${predicate}`.trim();
			const searchable = factSearchableText(subject, predicate, object);
			const queryGroups = factExpandedTokenGroups(query, searchable);
			const lexical = lexicalGroupRelevance(queryGroups, searchable);
			const rank = ranks.get(asNumber(row.rowid)) ?? 0;
			const result: FactRecallResult = {
				id: asString(row.fact_id),
				content,
				score: round4(lexical * (0.7 + confidence * 0.2 + rank * 0.1)),
				fact_id: asString(row.fact_id),
				subject,
				predicate,
				timestamp: asNullableString(row.timestamp),
				tier_label: "fact",
				tier: "fact",
				source: "facts",
				keyword_score: round4(lexical),
				fts_score: round4(rank),
				importance_score: round4(confidence),
				explanation: `fact keyword=${round4(lexical)}`,
				voice_scores: {
					keyword: round4(lexical),
					fts: round4(rank),
					importance: round4(confidence),
				},
			};
			return result;
		})
		.filter(result => (result.score ?? 0) > 0)
		.sort((left, right) => (right.score ?? 0) - (left.score ?? 0))
		.slice(0, topK);
}
