import type { Database } from "bun:sqlite";
import { withLoopPhase } from "@oh-my-pi/pi-utils";

/**
 * Decoded `memory_embeddings.embedding_json` values, kept per connection so recall stops
 * re-parsing every stored vector on every query.
 *
 * Vectors are stored as JSON text (≈22 KB for a 1024-dim model). The polyphonic vector
 * voice and the linear vector channel parsed every visible row on every recall inside one
 * synchronous loop phase: on a 2.8k-vector bank that is ≈60 MB of `JSON.parse` per query
 * and the bulk of the `ui.loop-blocked phase=mnemopi.recall` stalls.
 *
 * Each entry is validated by a stamp read from the covering index
 * `idx_memory_embeddings_model_stamp`, without touching the vector text: the row's `rowid`
 * and `created_at`. The only writer, `INSERT OR REPLACE`, deletes the old row and inserts a
 * new one with a fresh rowid and insert time, so a re-embedded vector is re-read, not reused. The cached value is the raw `JSON.parse` result, so
 * every consumer keeps its own validation and arithmetic unchanged.
 */

/** SQL select-list fragment for the stamp of `alias` (a `memory_embeddings` row), served by its covering index. */
export function embeddingStampColumns(alias: string): string {
	return `${alias}.rowid AS stamp_rowid, ${alias}.created_at AS stamp_created`;
}

export interface EmbeddingStampRow {
	readonly memory_id: string;
	readonly stamp_rowid: number;
	readonly stamp_created: string | null;
}

interface CacheEntry {
	readonly stamp: string;
	readonly parsed: unknown;
}

interface ModelCache {
	readonly entries: Map<string, CacheEntry>;
}

/** Above this many decoded vectors per connection and model, the cache starts over instead of growing. */
const MAX_ENTRIES_PER_MODEL = 50_000;
/** Rows decoded per synchronous slice of {@link warmEmbeddingVectors} before it checks the clock. */
const WARM_BATCH_ROWS = 32;
/** Longest synchronous slice {@link warmEmbeddingVectors} holds the event loop. */
const WARM_SLICE_MS = 8;

const caches = new WeakMap<Database, Map<string, ModelCache>>();

function stampOf(row: EmbeddingStampRow): string {
	return `${row.stamp_rowid}:${row.stamp_created ?? ""}`;
}

function modelCache(db: Database, model: string): ModelCache {
	let byModel = caches.get(db);
	if (byModel === undefined) {
		byModel = new Map();
		caches.set(db, byModel);
	}
	let cache = byModel.get(model);
	if (cache === undefined) {
		cache = { entries: new Map() };
		byModel.set(model, cache);
	}
	return cache;
}

function parseJson(raw: unknown): unknown {
	if (typeof raw !== "string") return null;
	try {
		return JSON.parse(raw) as unknown;
	} catch {
		return null;
	}
}

function store(cache: ModelCache, memoryId: string, stamp: string, raw: unknown): unknown {
	if (cache.entries.size >= MAX_ENTRIES_PER_MODEL && !cache.entries.has(memoryId)) cache.entries.clear();
	const parsed = parseJson(raw);
	cache.entries.set(memoryId, { stamp, parsed });
	return parsed;
}

function placeholders(count: number): string {
	return Array.from({ length: count }, () => "?").join(", ");
}

/**
 * Decoded vectors for `rows` (stamps from {@link embeddingStampColumns}). Entries whose stamp
 * still matches are served from the cache; the rest are read and parsed now. The returned
 * value is `JSON.parse(embedding_json)`, or `null` when the stored text is not valid JSON.
 */
export function cachedEmbeddingVectors(
	db: Database,
	model: string | null,
	rows: readonly EmbeddingStampRow[],
): Map<string, unknown> {
	const cache = modelCache(db, model ?? "");
	const out = new Map<string, unknown>();
	const missing: EmbeddingStampRow[] = [];
	for (const row of rows) {
		const hit = cache.entries.get(row.memory_id);
		if (hit !== undefined && hit.stamp === stampOf(row)) out.set(row.memory_id, hit.parsed);
		else missing.push(row);
	}
	for (let offset = 0; offset < missing.length; offset += 500) {
		const chunk = missing.slice(offset, offset + 500);
		const fetched = db
			.query(
				`SELECT memory_id, embedding_json, ${embeddingStampColumns("memory_embeddings")} FROM memory_embeddings WHERE model IS ? AND memory_id IN (${placeholders(chunk.length)})`,
			)
			.all(model, ...chunk.map(row => row.memory_id)) as Array<EmbeddingStampRow & { embedding_json: unknown }>;
		for (const row of fetched) out.set(row.memory_id, store(cache, row.memory_id, stampOf(row), row.embedding_json));
	}
	return out;
}

/**
 * Decode every vector stamped with `model` that the cache does not hold yet, in slices of at
 * most {@link WARM_SLICE_MS} with a macrotask yield between them, so a cold or freshly
 * written bank is parsed without holding the event loop. Skipped inside a caller-owned
 * transaction (a yield there would let other work interleave with it); the synchronous
 * readers then fill what is missing.
 */
export async function warmEmbeddingVectors(db: Database, model: string | null, signal?: AbortSignal): Promise<void> {
	if (db.inTransaction) return;
	const cache = modelCache(db, model ?? "");
	let stale: EmbeddingStampRow[];
	try {
		stale = withLoopPhase("mnemopi.recall", () => {
			const stamps = db
				.query(
					`SELECT memory_id, ${embeddingStampColumns("memory_embeddings")} FROM memory_embeddings WHERE model IS ?`,
				)
				.all(model) as EmbeddingStampRow[];
			return stamps.filter(row => cache.entries.get(row.memory_id)?.stamp !== stampOf(row));
		});
	} catch {
		// No memory_embeddings table yet, or the connection closed: nothing to warm.
		return;
	}
	let offset = 0;
	while (offset < stale.length) {
		signal?.throwIfAborted();
		if (db.inTransaction) return;
		withLoopPhase("mnemopi.recall", () => {
			const deadline = performance.now() + WARM_SLICE_MS;
			do {
				const chunk = stale.slice(offset, offset + WARM_BATCH_ROWS);
				offset += chunk.length;
				cachedEmbeddingVectors(db, model, chunk);
			} while (offset < stale.length && performance.now() < deadline);
		});
		if (offset < stale.length) await Bun.sleep(0);
	}
}

/** Drop the decoded vectors of `db` (tests and connection teardown). */
export function clearEmbeddingVectorCache(db: Database): void {
	caches.delete(db);
}
