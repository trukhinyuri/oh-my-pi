import assert from "node:assert/strict";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { Mnemopi } from "../../src/core/memory";

export async function checkFileOperationOwnership(dir: string): Promise<void> {
	mkdirSync(dir, { recursive: true });
	const seed = (path: string) => {
		const memory = new Mnemopi({ dbPath: path, sessionId: "bank", embeddings: false, llm: false, reconcile: false });
		const q = memory.db.prepare(
			"INSERT INTO working_memory(id,content,session_id,timestamp,consolidated_at) VALUES (?,?, 'bank','2000-01-01T00:00:00.000Z',?)",
		);
		for (let i = 0; i < 8; i++) q.run(`w${i}`, `Alice uses Rust deployment review ${i}.`, i === 7 ? null : "done");
		q.finalize();
		return memory;
	};
	for (const crash of [false, true]) {
		const path = join(dir, crash ? "crash.db" : "normal.db");
		const parent = seed(path);
		const alias = join(dir, crash ? "crash-alias.db" : "normal-alias.db");
		symlinkSync(path, alias);
		const child = Bun.spawn(
			[
				process.execPath,
				"--smol",
				new URL("../fixtures/memory-operation-child.ts", import.meta.url).pathname,
				alias,
			],
			{ stdin: "pipe", stdout: "pipe", stderr: "pipe" },
		);
		const reader = child.stdout.getReader();
		let output = "";
		try {
			while (!output.includes("preparing")) {
				const chunk = await reader.read();
				assert.equal(chunk.done, false, "child must hold preparation lease");
				output += new TextDecoder().decode(chunk.value);
			}
			assert.deepEqual(
				parent.db.query("SELECT count(*) AS n FROM working_memory WHERE id='w7' AND consolidated_at IS NULL").get(),
				{ n: 1 },
			);
			assert.deepEqual(parent.db.query("SELECT count(*) AS n FROM graph_edges").get(), { n: 0 });
			let settled = false;
			const waiter = crash
				? parent.recall("Alice Rust deployment", 8, { queryEmbedding: null })
				: parent.remember("A later retained note", { extract: false });
			void waiter.then(
				() => (settled = true),
				() => (settled = true),
			);
			await Promise.resolve();
			await Promise.resolve();
			assert.equal(settled, false);
			if (crash) child.kill("SIGKILL");
			else {
				child.stdin.write("release\n");
				child.stdin.end();
			}
			await child.exited;
			const value = await waiter;
			if (crash) {
				assert.ok(Array.isArray(value) && value.some(row => row.id === "w7"));
				assert.deepEqual(
					parent.db
						.query("SELECT count(*) AS n FROM working_memory WHERE id='w7' AND consolidated_at IS NULL")
						.get(),
					{ n: 1 },
				);
				assert.equal((await parent.sleep()).items_consolidated, 1);
			} else {
				assert.equal(child.exitCode, 0);
				assert.ok(parent.get("w7"), "cross-process TTL retain must follow the completed promotion");
				assert.deepEqual(parent.db.query("SELECT count(*) AS n FROM episodic_memory WHERE summary_of='w7'").get(), {
					n: 1,
				});
			}
		} finally {
			if (child.exitCode === null) child.kill("SIGKILL");
			await child.exited;
			reader.releaseLock();
			parent.close();
		}
	}
	// Closing an owner queued behind a sibling must not wait for that sibling or execute its write later.
	const path = join(dir, "queued.db");
	const sibling = seed(path);
	const alias = join(dir, "queued-alias.db");
	symlinkSync(path, alias);
	let providerCalls = 0;
	const provider = {
		available: () => true,
		async *embed(texts: readonly string[]) {
			providerCalls++;
			yield texts.map(() => [1, 0, 0, 0]);
		},
	};
	const owner = new Mnemopi({
		dbPath: alias,
		sessionId: "bank",
		embeddings: { disabled: false, model: "ownership-fixture", provider },
		llm: false,
		reconcile: false,
	});
	const original = Bun.sleep;
	const descriptor = Object.getOwnPropertyDescriptor(performance, "now");
	let clock = 0;
	const gate = Promise.withResolvers<void>(),
		entered = Promise.withResolvers<void>();
	let siblingDone = false;
	Object.defineProperty(performance, "now", { configurable: true, value: () => (clock += 9) });
	Bun.sleep = (async () => {
		entered.resolve();
		await gate.promise;
	}) as typeof Bun.sleep;
	let active: Promise<unknown> | undefined;
	try {
		active = sibling.sleep().then(value => {
			siblingDone = true;
			return value;
		});
		await entered.promise;
		const caller = new AbortController();
		const cancelledRecall = owner.recall("Alice Rust", 8, { queryEmbedding: null, signal: caller.signal });
		const cancelled = assert.rejects(cancelledRecall, /caller cancelled/);
		caller.abort(new Error("caller cancelled"));
		await cancelled;
		assert.equal(siblingDone, false);
		const queued = owner.remember("must never be stored", { extract: false });
		const rejection = assert.rejects(queued, /closed|disposing/);
		owner.cancelPendingOperations();
		await rejection;
		owner.close();
		assert.equal(siblingDone, false);
		assert.throws(() => owner.db.query("SELECT 1").get());
		gate.resolve();
		await active;
		assert.deepEqual(
			sibling.db.query("SELECT count(*) AS n FROM working_memory WHERE content='must never be stored'").get(),
			{ n: 0 },
		);
		assert.equal(providerCalls, 0, "cancelled queued owner must never start embedding after its lease is released");
		assert.equal(owner.beam.pendingExtractions.size, 0);
		assert.ok(await sibling.remember("sibling still alive", { extract: false }));
	} finally {
		gate.resolve();
		await active?.catch(() => {});
		Bun.sleep = original;
		if (descriptor) Object.defineProperty(performance, "now", descriptor);
		else Reflect.deleteProperty(performance, "now");
		owner.close();
		sibling.close();
	}
}
