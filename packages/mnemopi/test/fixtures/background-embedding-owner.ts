import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { Mnemopi } from "../../src/core/memory";
import { resetEmbeddingProviderForTests, setLocalModelInitializerForTests } from "../../src/core/embeddings";
import { withMnemopiRuntimeOptions } from "../../src/core/runtime-options";

const home = process.env.MNEMOPI_TEST_HOME;
if (!home) throw new Error("isolated MNEMOPI_TEST_HOME required");
const rejectNetwork = () => {
	throw new Error("background owner fixture must not access the network");
};
globalThis.fetch = Object.assign(rejectNetwork, { preconnect: rejectNetwork });
const modes = [
	"remember",
	"extract-enrich",
	"duplicate-projection",
	"batch",
	"update",
	"sleep",
	"sleep-all",
	"reconcile-stale",
	"reconcile-missing",
] as const;
const results: Array<{
	mode: string;
	cancelledInferenceCalls: number;
	recoveredRows: number;
	pendingAtCancel: number;
}> = [];
const snapshot = (db: Database) =>
	Object.fromEntries(
		["working_memory", "episodic_memory", "gists", "facts", "graph_edges"].map(table => [
			table,
			db.query(`SELECT * FROM ${table} ORDER BY rowid`).all(),
		]),
	);
for (const mode of modes) {
	const dbPath = join(home, `${mode}.db`);
	const seed = new Mnemopi({ dbPath, sessionId: "bank", embeddings: false, llm: false, reconcile: false });
	const rebuilding = mode.startsWith("reconcile");
	const sleeping = mode === "sleep" || mode === "sleep-all";
	const seedCount = rebuilding ? 129 : 1; // Cross the production 128-item rebuild boundary.
	const insert = seed.db.prepare(
		"INSERT INTO working_memory(id,content,session_id,timestamp,consolidated_at) VALUES (?,?,?, '2000-01-01T00:00:00.000Z',?)",
	);
	for (let i = 0; i < seedCount; i++) insert.run(`seed-${i}`, `seed content ${i}`, "bank", sleeping ? null : "done");
	if (mode === "sleep-all") insert.run("other-session", "other session source", "other", null);
	insert.finalize();
	if (mode === "reconcile-stale")
		seed.db.run(
			"INSERT INTO memory_embeddings(memory_id,embedding_json,model) VALUES ('seed-0','[1,0,0,0]','old-model')",
		);
	seed.close();

	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let inferenceCalls = 0;
	setLocalModelInitializerForTests(async () => {
		entered.resolve();
		await release.promise;
		return {
			async *embed(texts: string[]) {
				inferenceCalls++;
				yield texts.map(() => [1, 0, 0, 0]);
			},
		};
	});
	const options = {
		dbPath,
		sessionId: "bank",
		llm: false as const,
		embeddings: { disabled: false, model: "BAAI/bge-base-en-v1.5", apiUrl: "" },
	};
	const owner = new Mnemopi({ ...options, reconcile: rebuilding, proactiveLinking: mode === "extract-enrich" });
	try {
		switch (mode) {
			case "remember":
				await owner.remember("new durable source", { extract: false });
				break;
			case "extract-enrich":
				await owner.remember("Alice uses Rust deployment review", { extract: true, extractEntities: true });
				break;
			case "duplicate-projection":
				await owner.remember("seed content 0", { embedText: "safe embedding projection" });
				break;
			case "batch":
				withMnemopiRuntimeOptions(owner.runtimeOptions, () =>
					owner.beam.rememberBatch([{ content: "first batch row" }, { content: "second batch row" }], {
						extract: true,
					}),
				);
				break;
			case "update":
				await owner.update("seed-0", "updated source");
				break;
			case "sleep":
				await owner.sleep();
				break;
			case "sleep-all":
				await owner.sleepAllSessions();
				break;
			case "reconcile-stale":
			case "reconcile-missing":
				break;
		}
		await entered.promise;
		const pendingAtCancel = owner.beam.pendingExtractions.size;
		assert.ok(pendingAtCancel > 0);
		// A missing-vector resume queues one producer per 128-row batch; a model change is one
		// staged migration that embeds every batch before it replaces anything.
		if (mode === "reconcile-missing") assert.ok(pendingAtCancel > 1, "exercise every queued rebuild batch");
		if (mode === "reconcile-stale") assert.equal(pendingAtCancel, 1, "one staged migration owns every batch");
		const committed = snapshot(owner.db);
		owner.cancelPendingOperations();
		owner.close();
		release.resolve();
		await owner.flushExtractions();
		assert.equal(inferenceCalls, 0, `${mode}: cancelled owner started background inference`);
		using reopened = new Database(dbPath);
		assert.deepEqual(
			snapshot(reopened),
			committed,
			`${mode}: acknowledged data/enrichment changed after cancellation`,
		);
		const beforeRecovery = reopened.query("SELECT memory_id, model FROM memory_embeddings").all();
		// A cancelled migration writes nothing and keeps the stale vectors it never replaced.
		assert.deepEqual(beforeRecovery, mode === "reconcile-stale" ? [{ memory_id: "seed-0", model: "old-model" }] : []);
		const fresh = new Mnemopi(options);
		let recoveredRows = 0;
		try {
			await fresh.flushExtractions();
			const expected = fresh.db
				.query("SELECT (SELECT count(*) FROM working_memory)+(SELECT count(*) FROM episodic_memory) AS n")
				.get() as { n: number };
			const actual = fresh.db.query("SELECT count(*) AS n FROM memory_embeddings").get() as { n: number };
			assert.equal(actual.n, expected.n);
			assert.ok(inferenceCalls > 0, "a fresh valid owner must still infer");
			recoveredRows = actual.n;
		} finally {
			fresh.close();
		}
		results.push({ mode, cancelledInferenceCalls: 0, recoveredRows, pendingAtCancel });
	} finally {
		release.resolve();
		owner.close();
		await owner.flushExtractions();
		resetEmbeddingProviderForTests();
	}
}

// A cancelled facade must not publish late extraction into a borrowed, still-live connection.
using db = new Database(":memory:");
const extracting = Promise.withResolvers<void>();
const finishExtraction = Promise.withResolvers<void>();
const cancelled = new Mnemopi({
	db,
	sessionId: "cancelled",
	embeddings: false,
	reconcile: false,
	llm: {
		enabled: true,
		complete: async () => {
			extracting.resolve();
			await finishExtraction.promise;
			return "The fixture author loves coffee";
		},
	},
});
await cancelled.remember("A retained coffee preference", { extract: true });
await extracting.promise;
cancelled.cancelPendingOperations();
cancelled.close();
finishExtraction.resolve();
await cancelled.flushExtractions();
assert.deepEqual(db.query("SELECT count(*) AS n FROM facts").get(), { n: 0 });
assert.deepEqual(db.query("SELECT count(*) AS n FROM working_memory").get(), { n: 1 });
const survivor = new Mnemopi({
	db,
	sessionId: "survivor",
	embeddings: false,
	reconcile: false,
	llm: { enabled: true, complete: () => "The fixture author loves tea" },
});
try {
	await survivor.remember("A retained tea preference", { extract: true });
	await survivor.flushExtractions();
	assert.ok(survivor.beam.factRecall("tea", 5).length > 0);
} finally {
	survivor.close();
}
console.log(
	JSON.stringify({ pass: true, cases: results, borrowedExtractionCancelled: true, survivingExtraction: true }),
);
