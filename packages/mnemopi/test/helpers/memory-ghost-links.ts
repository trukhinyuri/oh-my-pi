import assert from "node:assert/strict";
import { join } from "node:path";
import { Mnemopi } from "../../src/core/memory";
import { EpisodicGraph } from "../../src/core/episodic-graph";

export async function checkDeletedGraphSources(directory: string): Promise<void> {
	for (const store of ["working", "episodic"] as const) {
		const dbPath = join(directory, `deleted-${store}.db`);
		const open = () =>
			new Mnemopi({
				dbPath,
				sessionId: "bank",
				embeddings: false,
				llm: false,
				reconcile: false,
				proactiveLinking: true,
			});
		const memory = open();
		let deletedId = await memory.remember("Alice uses Rust deployment review", {
			extract: false,
			extractEntities: true,
		});
		if (store === "episodic") {
			memory.db.run("UPDATE working_memory SET timestamp='2000-01-01T00:00:00.000Z' WHERE id=?", [deletedId]);
			await memory.sleep();
			using lookup = memory.db.prepare<{ id: string }, [string]>(
				"SELECT id FROM episodic_memory WHERE summary_of=?",
			);
			const episode = lookup.get(deletedId);
			assert.ok(episode);
			deletedId = episode.id;
		}
		const survivor = await memory.remember("Alice uses Rust deployment review and prefers tabs", {
			extract: false,
			extractEntities: true,
		});
		// These projections are fixed by the synthetic fixture's SQL.
		const gists = memory.db.query("SELECT count(*) AS n FROM gists WHERE memory_id=?").get(deletedId) as {
			n: number;
		};
		const facts = memory.db.query("SELECT count(*) AS n FROM facts WHERE source_msg_id=?").get(deletedId) as {
			n: number;
		};
		assert.ok(gists.n > 0);
		assert.ok(facts.n > 0);
		memory.db.run(
			"INSERT INTO working_memory(id,content,session_id,timestamp) VALUES ('old-row','Alice uses Rust deployment review','bank','2000-01-01T00:00:00.000Z')",
		);
		const sleep = Bun.sleep;
		const descriptor = Object.getOwnPropertyDescriptor(performance, "now");
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let clock = 0;
		Object.defineProperty(performance, "now", { configurable: true, value: () => (clock += 9) });
		Bun.sleep = (async () => {
			entered.resolve();
			await release.promise;
		}) as typeof Bun.sleep;
		let operation: Promise<unknown> | undefined;
		try {
			operation = memory.sleep();
			await entered.promise;
			assert.equal(memory.db.inTransaction, false);
			memory.db.run(`DELETE FROM ${store}_memory WHERE id=?`, [deletedId]);
			release.resolve();
			await operation;
		} finally {
			release.resolve();
			await operation?.catch(() => {});
			Bun.sleep = sleep;
			if (descriptor) Object.defineProperty(performance, "now", descriptor);
			else Reflect.deleteProperty(performance, "now");
			memory.close();
		}
		const reopened = open();
		try {
			assert.equal(reopened.get(deletedId), null);
			const episode = reopened.db.query("SELECT id FROM episodic_memory WHERE summary_of='old-row'").get() as {
				id: string;
			};
			assert.ok(episode);
			assert.deepEqual(
				reopened.db
					.query(
						"SELECT source,target,edge_type FROM graph_edges WHERE target=? AND (source=? OR source IN (SELECT id FROM gists WHERE memory_id=?))",
					)
					.all(deletedId, episode.id, episode.id),
				[],
			);
			const liveLinks = reopened.db
				.query("SELECT count(*) AS n FROM graph_edges WHERE source=? AND target=?")
				.get(episode.id, survivor) as { n: number };
			assert.ok(liveLinks.n > 0);
		} finally {
			reopened.close();
		}
	}
	const graph = new EpisodicGraph();
	try {
		graph.ingestMemory("Alice uses Rust deployment review", "standalone-a");
		graph.ingestMemory("Alice uses Rust deployment review and prefers tabs", "standalone-b");
		const links = graph.db
			.query("SELECT count(*) AS n FROM graph_edges WHERE source='standalone-b' AND target='standalone-a'")
			.get() as { n: number };
		assert.ok(links.n > 0);
	} finally {
		graph.close();
	}
}
