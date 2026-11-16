/**
 * A deterministic recall scenario whose rankings are pinned in
 * `test/fixtures/recall-golden.json`, so the test proves recall still ranks exactly like it.
 *
 * Upstream produced the fixture from base commit 2be9227497. omp-ng scores differently, so
 * all 50 cases differed; the fixture was regenerated from omp-ng on 2026-11-15 after both
 * rankings were compared on these queries. Relevance was graded by how many distinct non-stop
 * query terms (exact or `matchesWordForm` forms) each corpus memory contains, since the
 * scenario's embeddings are content hashes with no meaning. Mean nDCG over the 48 ranked
 * cases: @5 0.883 vs 0.853, @10 0.874 vs 0.836, @20 0.875 vs 0.836 (omp-ng vs upstream);
 * at @10 omp-ng ranks better in 24 cases and worse in 4 (`recall` for "data_store latency
 * budget vendor ownership", 0.943 vs 0.966 in both modes and previews), ties in 20.
 *
 * The package is injected rather than imported so the same scenario can run against an
 * older checkout of the package when the fixture has to be regenerated.
 */
import * as path from "node:path";

export interface GoldenRow {
	readonly label: string;
	readonly tier: string;
	readonly score: number | null;
	readonly keyword: number | null;
}

export interface GoldenCase {
	readonly mode: "linear" | "polyphonic";
	/** `recall_count` lists every working row's count after the queries ran. */
	readonly api: "recall" | "recallEnhanced" | "recall_count";
	readonly preview: number;
	readonly query: string;
	readonly rows: readonly GoldenRow[];
}

interface ScenarioResult {
	readonly content: string;
	readonly tier_label?: string;
	readonly tier?: string;
	readonly score?: number;
	readonly keyword_score?: number;
}

interface ScenarioMemory {
	recall(query: string, topK: number, options: Record<string, unknown>): Promise<ScenarioResult[]>;
	recallEnhanced(query: string, topK: number, options: Record<string, unknown>): Promise<ScenarioResult[]>;
	flushExtractions(): Promise<void>;
	close(): void;
	readonly beam: {
		remember(content: string, options: Record<string, unknown>): string;
		readonly db: {
			run(sql: string, params?: unknown[]): unknown;
			query(sql: string): { get(): unknown; all(): unknown[] };
		};
	};
}

export interface ScenarioPackage {
	readonly Mnemopi: new (options: Record<string, unknown>) => ScenarioMemory;
	setEmbeddingProviderForTests(provider: {
		embed(texts: readonly string[]): AsyncIterable<number[][]>;
		available(): boolean;
	}): void;
	resetEmbeddingProviderForTests(): void;
}

const CHANNEL = "golden";
const QUERY_TIME = "2026-10-15T12:00:00.000Z";
const QUERIES = [
	"deployment caching stories for the data store rollout",
	"backup",
	"数据库 备份",
	"what is the current legacy deploy owner",
	"data_store latency budget vendor ownership",
	"😀 status reports vendors 🚀",
] as const;
const VOCABULARY = [
	"deploy",
	"deploys",
	"deployment",
	"deployments",
	"cache",
	"caching",
	"cached",
	"story",
	"stories",
	"backup",
	"backups",
	"data_store",
	"latency",
	"budget",
	"vendor",
	"vendors",
	"owner",
	"ownership",
	"rollout",
	"current",
	"legacy",
	"previous",
	"the",
	"and",
	"with",
	"数据库",
	"备份",
	"数据库备份",
	"😀",
	"🚀status",
	"report",
	"reports",
	"ceph",
	"replica",
	"ticket",
] as const;

/** mulberry32: a fixed corpus on every run. */
function rng(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Content-derived 16-dim vectors, so vector scores are the same on every run. */
function embedding(text: string): number[] {
	const vector = Array.from({ length: 16 }, () => 0);
	for (let i = 0; i < text.length; i += 1) {
		const slot = (text.charCodeAt(i) * 31 + i) % 16;
		vector[slot] = (vector[slot] ?? 0) + ((text.charCodeAt(i) % 7) - 3);
	}
	return vector;
}

function corpus(): string[] {
	const random = rng(20261101);
	const memories: string[] = [];
	for (let index = 0; index < 90; index += 1) {
		// A few long memories, which coverage diversification tokenizes in full when previews
		// are unlimited; most stay short.
		const length = index % 30 === 0 ? 12_000 : index % 15 === 0 ? 1500 : 8 + Math.floor(random() * 40);
		const words: string[] = [];
		for (let i = 0; i < length; i += 1) words.push(VOCABULARY[Math.floor(random() * VOCABULARY.length)] ?? "deploy");
		memories.push(`m${String(index).padStart(3, "0")} ${words.join(random() < 0.2 ? "\t" : " ")}`);
	}
	return memories;
}

/** Runs every scenario case on fresh banks under `dir` and returns the rankings. */
export async function runRecallGoldenScenario(pkg: ScenarioPackage, dir: string): Promise<GoldenCase[]> {
	// Scoring weights, voices and feature gates read MNEMOPI_* variables at call time.
	const savedEnv = Object.entries(process.env).filter(([key]) => key.startsWith("MNEMOPI_"));
	for (const [key] of savedEnv) delete process.env[key];
	pkg.setEmbeddingProviderForTests({
		embed: async function* (texts: readonly string[]) {
			await Promise.resolve();
			yield texts.map(embedding);
		},
		available: () => true,
	});
	const cases: GoldenCase[] = [];
	try {
		for (const mode of ["linear", "polyphonic"] as const) {
			const memory = new pkg.Mnemopi({
				dbPath: path.join(dir, `${mode}.db`),
				sessionId: CHANNEL,
				channelId: CHANNEL,
				polyphonicRecall: mode === "polyphonic",
				enhancedRecall: false,
				embeddings: { disabled: false, model: "golden-test" },
			});
			try {
				// Fixed ids: score ties break by id. Rows are stored now and moved to fixed past
				// timestamps afterwards (remember prunes rows already past the working-memory TTL),
				// so recency and temporal scores never follow the clock.
				for (const [index, content] of corpus().entries()) {
					memory.beam.remember(content, {
						source: "golden",
						scope: "bank",
						memoryId: `golden-${String(index).padStart(3, "0")}`,
					});
				}
				await memory.flushExtractions();
				memory.beam.db.run(
					"UPDATE working_memory SET timestamp = '2026-10-' || printf('%02d', 1 + CAST(substr(id, 8) AS INTEGER) % 14) || 'T08:00:00.000Z'",
				);
				// The vector paths (linear dense score, polyphonic vector voice) must have rows to score.
				const embedded = memory.beam.db.query("SELECT COUNT(*) AS n FROM memory_embeddings").get() as { n: number };
				if (embedded.n === 0) throw new Error("golden scenario stored no embeddings");
				// 500 is the default preview; 0 (whole memories) is what a host may configure.
				for (const preview of [500, 0]) {
					for (const query of QUERIES) {
						for (const api of ["recall", "recallEnhanced"] as const) {
							const results =
								api === "recall"
									? await memory.recall(query, 20, {
											channelId: CHANNEL,
											queryTime: QUERY_TIME,
											contentPreviewChars: preview,
										})
									: await memory.recallEnhanced(query, 20, {
											includeFacts: true,
											channelId: CHANNEL,
											queryTime: QUERY_TIME,
											useCache: false,
											contentPreviewChars: preview,
										});
							cases.push({
								mode,
								api,
								preview,
								query,
								rows: results.map(result => ({
									label: result.content.slice(0, 48),
									tier: result.tier_label ?? result.tier ?? "",
									score: result.score ?? null,
									keyword: result.keyword_score ?? null,
								})),
							});
						}
					}
				}
				// Every recall above counted the rows it returned.
				const counts = memory.beam.db.query("SELECT id, recall_count FROM working_memory ORDER BY id").all() as {
					id: string;
					recall_count: number | null;
				}[];
				cases.push({
					mode,
					api: "recall_count",
					preview: 0,
					query: "",
					rows: counts.map(row => ({ label: row.id, tier: "working", score: row.recall_count, keyword: null })),
				});
			} finally {
				await memory.flushExtractions();
				memory.close();
			}
		}
	} finally {
		pkg.resetEmbeddingProviderForTests();
		for (const [key, value] of savedEnv) process.env[key] = value;
	}
	return cases;
}
