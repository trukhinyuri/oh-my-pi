import { afterEach, describe, expect, it } from "bun:test";
import { resetEmbeddingProviderForTests, setEmbeddingProviderForTests } from "@oh-my-pi/pi-mnemopi/core/embeddings";
import { Mnemopi } from "@oh-my-pi/pi-mnemopi/core/memory";

/**
 * Contract: recall does not hold the event loop for the whole candidate scan. Live sessions
 * logged `ui.loop-blocked phase=mnemopi.recall` 470 times (351 s) because every recall
 * parsed each stored JSON vector and ran all candidate SQL in one synchronous block.
 */
const MODEL = "test/recall-loop-model";
const DIM = 1024;

function vector(seed: number): number[] {
	let state = seed >>> 0 || 1;
	const out: number[] = [];
	for (let i = 0; i < DIM; i++) {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		out.push(state / 4294967296 - 0.5);
	}
	return out;
}

function seedBank(memory: Mnemopi, rows: number): void {
	const now = new Date().toISOString();
	const insertMemory = memory.db.prepare(
		"INSERT INTO working_memory (id, content, source, timestamp, session_id) VALUES (?, ?, 'test', ?, ?)",
	);
	const insertVector = memory.db.prepare(
		"INSERT OR REPLACE INTO memory_embeddings (memory_id, embedding_json, model) VALUES (?, ?, ?)",
	);
	memory.db.transaction(() => {
		for (let i = 0; i < rows; i++) {
			insertMemory.run(`wm-${i}`, `deploy note ${i} about the backup rollout`, now, memory.beam.sessionId);
			insertVector.run(`wm-${i}`, JSON.stringify(vector(i + 1)), MODEL);
		}
	})();
}

afterEach(() => resetEmbeddingProviderForTests());

describe("recall loop responsiveness", () => {
	it("keeps every synchronous recall slice short on a bank of stored JSON vectors", async () => {
		setEmbeddingProviderForTests({
			available: () => true,
			async *embed(texts) {
				yield texts.map((_, i) => vector(i + 7));
			},
		});
		const memory = new Mnemopi({
			dbPath: ":memory:",
			embeddings: { model: MODEL, provider: undefined },
			llm: false,
			reconcile: false,
			polyphonicRecall: true,
			enhancedRecall: false,
		});
		try {
			seedBank(memory, 2000);
			const gaps: number[] = [];
			for (let run = 0; run < 3; run++) {
				let last = performance.now();
				let maxGap = 0;
				const timer = setInterval(() => {
					const now = performance.now();
					maxGap = Math.max(maxGap, now - last);
					last = now;
				}, 1);
				last = performance.now();
				const results = await memory.recallEnhanced("deploy backup rollout", 10, {
					queryEmbedding: vector(4242 + run),
				});
				maxGap = Math.max(maxGap, performance.now() - last);
				clearInterval(timer);
				expect(results.length).toBeGreaterThan(0);
				gaps.push(maxGap);
			}
			gaps.sort((a, b) => a - b);
			console.log(`recall max loop gaps (ms): ${gaps.map(gap => gap.toFixed(1)).join(", ")}`);
			expect(gaps[1]).toBeLessThan(Number(process.env.MNEMOPI_RECALL_GAP_BOUND_MS ?? 60));
		} finally {
			memory.close();
		}
	}, 60_000);

	it("pages the polyphonic vector voice instead of scoring every stored vector in one block", async () => {
		// The vector voice read, decoded and scored every visible stored vector in one synchronous
		// statement (the remaining 81 ms `mnemopi.recall` loop hold on the 2,821-vector live bank).
		// Many small vectors make that per-row work dominate here.
		const dim = 64;
		const small = (seed: number) => vector(seed).slice(0, dim);
		setEmbeddingProviderForTests({
			available: () => true,
			async *embed(texts) {
				yield texts.map((_, i) => small(i + 7));
			},
		});
		const memory = new Mnemopi({
			dbPath: ":memory:",
			embeddings: { model: MODEL, provider: undefined },
			llm: false,
			reconcile: false,
			polyphonicRecall: true,
			enhancedRecall: false,
		});
		try {
			const now = new Date().toISOString();
			const insertMemory = memory.db.prepare(
				"INSERT INTO working_memory (id, content, source, timestamp, session_id) VALUES (?, ?, 'test', ?, ?)",
			);
			const insertVector = memory.db.prepare(
				"INSERT OR REPLACE INTO memory_embeddings (memory_id, embedding_json, model) VALUES (?, ?, ?)",
			);
			memory.db.transaction(() => {
				for (let i = 0; i < 40_000; i++) {
					insertMemory.run(`wm-${i}`, `archive entry ${i}`, now, memory.beam.sessionId);
					insertVector.run(`wm-${i}`, JSON.stringify(small(i + 1)), MODEL);
				}
			})();
			const gaps: number[] = [];
			for (let run = 0; run < 3; run++) {
				let last = performance.now();
				let maxGap = 0;
				const timer = setInterval(() => {
					const now = performance.now();
					maxGap = Math.max(maxGap, now - last);
					last = now;
				}, 1);
				last = performance.now();
				const results = await memory.recallEnhanced("unmatched lexical probe", 10, {
					queryEmbedding: small(4242 + run),
				});
				maxGap = Math.max(maxGap, performance.now() - last);
				clearInterval(timer);
				expect(results.some(row => (row as { voice_scores?: { vector?: number } }).voice_scores?.vector)).toBe(
					true,
				);
				gaps.push(maxGap);
			}
			gaps.sort((a, b) => a - b);
			console.log(`vector-voice recall max loop gaps (ms): ${gaps.map(gap => gap.toFixed(1)).join(", ")}`);
			expect(gaps[1]).toBeLessThan(Number(process.env.MNEMOPI_RECALL_VOICE_GAP_BOUND_MS ?? 30));
		} finally {
			memory.close();
		}
	}, 120_000);

	it("scores a re-embedded memory by its new vector, not a cached decode of the old one", async () => {
		setEmbeddingProviderForTests({
			available: () => true,
			async *embed(texts) {
				yield texts.map(() => [0, 0, 1, 0]);
			},
		});
		const memory = new Mnemopi({
			dbPath: ":memory:",
			embeddings: { model: MODEL, provider: undefined },
			llm: false,
			reconcile: false,
		});
		try {
			const now = new Date().toISOString();
			memory.db
				.prepare(
					"INSERT INTO working_memory (id, content, source, timestamp, session_id) VALUES (?, ?, 'test', ?, ?)",
				)
				.run("wm-1", "vector only row", now, memory.beam.sessionId);
			const write = memory.db.prepare(
				"INSERT OR REPLACE INTO memory_embeddings (memory_id, embedding_json, model) VALUES ('wm-1', ?, ?)",
			);
			const dense = async () => {
				const rows = await memory.recall("unrelated lexical query", 5, {
					queryEmbedding: [1, 0, 0, 0],
					vecWeight: 1,
					ftsWeight: 0,
					importanceWeight: 0,
				});
				return rows.find(row => row.id === "wm-1")?.dense_score;
			};
			write.run(JSON.stringify([1, 0, 0, 0]), MODEL);
			expect(await dense()).toBe(1);
			write.run(JSON.stringify([0.9, Math.sqrt(1 - 0.81), 0, 0]), MODEL);
			expect(await dense()).toBeCloseTo(0.9, 4);
		} finally {
			memory.close();
		}
	});
});
