import assert from "node:assert/strict";
import { Mnemopi } from "../../src/core/memory";
import { currentLoopPhase } from "@oh-my-pi/pi-utils";

export { checkFtsUpgrade } from "./fts-update-regression";

function fixture(): Mnemopi {
	const memory = new Mnemopi({
		dbPath: ":memory:",
		sessionId: "bank",
		embeddings: false,
		llm: false,
		reconcile: false,
	});
	const statement = memory.db.prepare(
		"INSERT INTO working_memory(id,content,timestamp,session_id,scope,consolidated_at) VALUES (?,?,?,'bank','global',?)",
	);
	for (let i = 0; i < 8; i++)
		statement.run(
			`w${i}`,
			`Alice uses Rust for deployment review ${i}.`,
			"2000-01-01T00:00:00.000Z",
			i === 7 ? null : "done",
		);
	statement.finalize();
	return memory;
}

/** Forces the time budget, not timers: the first real yield is a controlled promise. */
async function atFirstYield<T>(operation: () => Promise<T>, during: () => void): Promise<T> {
	const originalSleep = Bun.sleep;
	const nowDescriptor = Object.getOwnPropertyDescriptor(performance, "now");
	let clock = 0,
		yields = 0;
	const gate = Promise.withResolvers<void>();
	Object.defineProperty(performance, "now", { configurable: true, value: () => (clock += 9) });
	Bun.sleep = (async () => {
		yields++;
		await gate.promise;
		assert.equal(currentLoopPhase(), undefined, "await continuation must not own a phase");
	}) as typeof Bun.sleep;
	let pending: Promise<T> | undefined;
	try {
		pending = operation();
		await Promise.resolve(); // Serial starts the operation in its predecessor's continuation.
		assert.ok(yields > 0, "consumer must reach a yielding boundary before completion");
		assert.equal(currentLoopPhase(), undefined, "suspended consumer must release its phase");
		during();
		gate.resolve();
		return await pending;
	} finally {
		gate.resolve();
		if (pending) await pending.catch(() => {});
		Bun.sleep = originalSleep;
		if (nowDescriptor) Object.defineProperty(performance, "now", nowDescriptor);
		else Reflect.deleteProperty(performance, "now");
	}
}

export async function checkRecallYieldAndOwnership(): Promise<void> {
	const memory = fixture();
	try {
		let retained: Promise<string> | undefined;
		const result = await atFirstYield(
			() => memory.recall("Alice Rust deployment", 8, { queryEmbedding: null }),
			() => {
				assert.equal(memory.db.inTransaction, false);
				retained = memory.remember("Interleaved retention remains durable", { extract: false });
			},
		);
		assert.equal(result.length, 8);
		assert.ok(memory.get(await retained!));
		const rows = memory.db.query("SELECT recall_count FROM working_memory WHERE id LIKE 'w%'").all() as {
			recall_count: number;
		}[];
		assert.ok(rows.every(row => row.recall_count === 1)); // A later TTL retain may delete scratch, never miscount it.
		memory.db.run("BEGIN");
		const pending = memory.recall("Alice Rust deployment", 8, { queryEmbedding: null });
		assert.equal(memory.db.inTransaction, true);
		await pending;
		memory.db.run("ROLLBACK");
		assert.equal(currentLoopPhase(), undefined);
	} finally {
		memory.close();
	}
	const closing = fixture();
	await assert.rejects(
		atFirstYield(
			() => closing.recall("Alice Rust deployment", 8, { queryEmbedding: null }),
			() => closing.close(),
		),
	);
	assert.equal(currentLoopPhase(), undefined);
}

export async function checkConsolidationInterleavings(): Promise<void> {
	const memory = fixture();
	try {
		let retained: Promise<string> | undefined;
		let forgotten: Promise<boolean> | undefined;
		const result = await atFirstYield(
			() => memory.sleep(),
			() => {
				assert.equal(memory.db.inTransaction, false);
				assert.deepEqual(memory.db.query("SELECT count(*) AS n FROM episodic_memory").get(), { n: 0 });
				assert.deepEqual(memory.db.query("SELECT count(*) AS n FROM graph_edges").get(), { n: 0 });
				// w0 was already prepared. Replacing it must not use its old lexical set.
				memory.db.run("UPDATE working_memory SET content='unrelated vegetables market' WHERE id='w0'");
				memory.db.run("DELETE FROM working_memory WHERE id='w1'");
				forgotten = memory.forget("w2");
				assert.ok(memory.get("w2"), "queued explicit forget cannot enter the active preparation");
				retained = memory.remember("Alice uses Rust for deployment review newlyretained.", { extract: false });
			},
		);
		assert.equal(result.items_consolidated, 1);
		const retainedId = await retained!;
		assert.equal(await forgotten!, true);
		assert.equal(memory.get("w2"), null, "explicit forget must remain deleted after consolidation settles");
		assert.ok(memory.get(retainedId));
		const edges = memory.db
			.query("SELECT target FROM graph_edges WHERE edge_type='related_to' ORDER BY target")
			.all() as { target: string }[];
		assert.ok(!edges.some(row => row.target === "w0" || row.target === "w1"));
		assert.ok(!edges.some(row => row.target === retainedId), "queued retain must linearize after consolidation");
		assert.ok(edges.some(row => row.target === "w7"));
		assert.equal((await memory.sleep()).status, "no_op");
		const one = await memory.remember("Alice uses Rust on another old record", {
			timestamp: "2000-01-01T00:00:00.000Z",
			trustTier: "IMPORTED",
			extract: false,
		});
		const pair = await Promise.all([memory.sleep(), memory.sleep()]);
		assert.equal(
			pair.reduce((sum, row) => sum + (row.items_consolidated ?? 0), 0),
			1,
		);
		const episodes = memory.db.query("SELECT count(*) AS n FROM episodic_memory WHERE summary_of=?").get(one) as {
			n: number;
		};
		assert.equal(episodes.n, 1);
		// Caller-owned transaction remains wholly caller-owned; rollback includes graph writes.
		memory.db.run("BEGIN");
		memory.db.run("UPDATE working_memory SET consolidated_at=NULL WHERE id='w7'");
		const before = memory.db.query("SELECT count(*) AS n FROM graph_edges").get();
		await memory.sleep();
		assert.equal(memory.db.inTransaction, true);
		memory.db.run("ROLLBACK");
		assert.deepEqual(memory.db.query("SELECT count(*) AS n FROM graph_edges").get(), before);
	} finally {
		memory.close();
	}
	const closing = fixture();
	await assert.rejects(
		atFirstYield(
			() => closing.sleep(),
			() => closing.close(),
		),
	);
	assert.equal(currentLoopPhase(), undefined);
	const failing = fixture();
	try {
		failing.db.run(
			"CREATE TRIGGER reject_episode BEFORE INSERT ON episodic_memory BEGIN SELECT RAISE(ABORT, 'fixture commit failure'); END",
		);
		await assert.rejects(failing.sleep(), /fixture commit failure/);
		assert.deepEqual(
			failing.db.query("SELECT count(*) AS n FROM working_memory WHERE id='w7' AND consolidated_at IS NULL").get(),
			{ n: 1 },
		);
		assert.deepEqual(failing.db.query("SELECT count(*) AS n FROM graph_edges").get(), { n: 0 });
		assert.deepEqual(failing.db.query("SELECT count(*) AS n FROM episodic_memory").get(), { n: 0 });
		failing.db.run("DROP TRIGGER reject_episode");
		assert.equal((await failing.sleep()).items_consolidated, 1);
	} finally {
		failing.close();
	}
}
