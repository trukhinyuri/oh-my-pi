import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Mnemopi } from "@oh-my-pi/pi-mnemopi/core/memory";
import { retainJournalDir } from "@oh-my-pi/pi-mnemopi/core/retain-journal";
import type { MnemopiLlmCompletion } from "@oh-my-pi/pi-mnemopi/core/runtime-options";
import { TempDir, withFileLock } from "@oh-my-pi/pi-utils";

let root: TempDir;
let dbPath: string;
const owners: Mnemopi[] = [];

beforeEach(() => {
	root = TempDir.createSync("@mnemopi-retain-journal-");
	dbPath = path.join(root.path(), "bank.db");
});

afterEach(async () => {
	for (const owner of owners.splice(0)) owner.close();
	await root.remove();
});

function open(llm: false | { complete: MnemopiLlmCompletion } = false): Mnemopi {
	const owner = new Mnemopi({
		dbPath,
		sessionId: "bank",
		noEmbeddings: true,
		llm: llm === false ? false : { enabled: true, complete: llm.complete },
		// Give up on a held lease after ~20 ms instead of the default 5 s.
		operationLease: { retries: 3, retryDelayMs: 10 },
	});
	owners.push(owner);
	return owner;
}

/** The bank's operation lease as another process would hold it: every operation of `owner` waits behind it. */
async function holdBankLease(owner: Mnemopi): Promise<() => Promise<void>> {
	const databases = owner.db.query("PRAGMA database_list").all() as { name: string; file: string }[];
	const file = databases.find(database => database.name === "main")!.file;
	const held = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	const lease = withFileLock(`${file}.mnemopi-operations`, async () => {
		held.resolve();
		await gate.promise;
	});
	await held.promise;
	return async () => {
		gate.resolve();
		await lease;
	};
}

function storedRows(): { id: string; content: string }[] {
	using db = new Database(dbPath, { readonly: true });
	return db.query("SELECT id, content FROM working_memory ORDER BY timestamp, rowid").all() as {
		id: string;
		content: string;
	}[];
}

describe("work deferred by a cancelled bank owner", () => {
	it("is written by the next owner exactly once, under the ids the cancelled owner reported", async () => {
		const leaving = open();
		const release = await holdBankLease(leaving);
		const first = leaving.remember("the deploy window is Tuesday", { source: "test" });
		const second = leaving.remember("the rollback owner is the on-call lead", { source: "test" });

		expect(leaving.deferPendingOperations()).toBe(2);
		// The third is accepted after the hand-off started: still not written here, still not lost.
		const ids = [await first, await second, await leaving.remember("the freeze starts Friday", { source: "test" })];
		await release();
		leaving.close();
		expect(storedRows()).toEqual([]);

		const next = open();
		await next.flushExtractions();
		expect(storedRows()).toEqual([
			{ id: ids[0], content: "the deploy window is Tuesday" },
			{ id: ids[1], content: "the rollback owner is the on-call lead" },
			{ id: ids[2], content: "the freeze starts Friday" },
		]);
		next.close();

		const later = open();
		await later.flushExtractions();
		expect(storedRows()).toHaveLength(3);
		expect(fs.existsSync(retainJournalDir(dbPath))).toBe(false);
	});

	it("does not write a row twice when the previous owner stopped between the write and the clean-up", async () => {
		const leaving = open();
		const release = await holdBankLease(leaving);
		const pending = leaving.remember("the cache is warmed at six", { source: "test" });
		leaving.deferPendingOperations();
		const id = await pending;
		await release();
		leaving.close();
		const dir = retainJournalDir(dbPath);
		const [name] = fs.readdirSync(dir);
		const entry = fs.readFileSync(path.join(dir, name));

		const applied = open();
		await applied.flushExtractions();
		applied.close();
		// The entry is back, as if the owner that applied it never got to remove it.
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, name), entry);

		const next = open();
		await next.flushExtractions();
		expect(storedRows()).toEqual([{ id, content: "the cache is warmed at six" }]);
		expect(fs.existsSync(dir)).toBe(false);
	});

	it("hands a fact extraction that was still waiting on its model to the next owner", async () => {
		const never = Promise.withResolvers<string>();
		const leaving = open({ complete: () => never.promise });
		const id = await leaving.remember("Ada maintains the billing service.", { source: "test", extract: true });
		expect(leaving.deferPendingOperations()).toBe(1);
		leaving.close();

		let calls = 0;
		const complete: MnemopiLlmCompletion = () => {
			calls += 1;
			return "Ada maintains the billing service";
		};
		const next = open({ complete });
		await next.flushExtractions();
		expect(next.conn.query("SELECT object FROM facts WHERE source_msg_id = ?").all(id)).toEqual([
			{ object: "Ada maintains the billing service" },
		]);
		next.close();

		const later = open({ complete });
		await later.flushExtractions();
		expect(calls).toBe(1);
		never.resolve("");
	});

	it("does not write a trimmed row again when the owner that applied it could not remove the entry", async () => {
		const leaving = open();
		const release = await holdBankLease(leaving);
		const pending = leaving.remember("the staging certificate rotates monthly", { source: "test" });
		leaving.deferPendingOperations();
		const id = await pending;
		await release();
		leaving.close();
		const dir = retainJournalDir(dbPath);

		// The row is written, but the entry cannot be removed: the owner stops right there.
		fs.chmodSync(dir, 0o555);
		const applied = open();
		await applied.flushExtractions();
		applied.close();
		fs.chmodSync(dir, 0o755);
		expect(storedRows()).toEqual([{ id, content: "the staging certificate rotates monthly" }]);
		expect(fs.readdirSync(dir)).toHaveLength(1);
		{
			// What the working-memory TTL trim does to an old unconsolidated row.
			using db = new Database(dbPath);
			db.run("DELETE FROM working_memory WHERE id = ?", [id]);
		}

		const next = open();
		await next.flushExtractions();
		expect(storedRows()).toEqual([]);
		expect(fs.existsSync(dir)).toBe(false);
	});
});

describe("a remember that never got the bank's operation lease", () => {
	it("is kept for the next owner instead of rejected, and written exactly once", async () => {
		const waiting = open();
		const release = await holdBankLease(waiting);

		const id = await waiting.remember("the importer skips rows without a tenant", { source: "test" });
		expect(storedRows()).toEqual([]);
		await release();
		waiting.close();

		const next = open();
		await next.flushExtractions();
		expect(storedRows()).toEqual([{ id, content: "the importer skips rows without a tenant" }]);
		next.close();

		const later = open();
		await later.flushExtractions();
		expect(storedRows()).toHaveLength(1);
		expect(fs.existsSync(retainJournalDir(dbPath))).toBe(false);
	});

	it("is written by the same owner once the lease is free again", async () => {
		const owner = open();
		const release = await holdBankLease(owner);
		const kept = await owner.remember("the queue drains at midnight", { source: "test" });
		await release();

		const direct = await owner.remember("the worker pool has eight slots", { source: "test" });
		await owner.flushExtractions();
		expect(storedRows()).toEqual([
			{ id: kept, content: "the queue drains at midnight" },
			{ id: direct, content: "the worker pool has eight slots" },
		]);
		expect(fs.existsSync(retainJournalDir(dbPath))).toBe(false);
	});
});
