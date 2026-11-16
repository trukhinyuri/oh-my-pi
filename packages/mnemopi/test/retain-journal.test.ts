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

/** A retain as a leaving owner writes it to the journal. */
function deferredRetain(content: string, memoryId: string, overrides: Record<string, unknown> = {}): unknown {
	return {
		kind: "retain",
		sessionId: "bank",
		content,
		options: {
			source: "test",
			importance: 0.5,
			metadata: null,
			scope: "session",
			extractEntities: false,
			extract: false,
			memoryId,
			timestamp: new Date(Date.now() - 60_000).toISOString(),
		},
		...overrides,
	};
}

/** Put a file into the bank's journal as an owner that left `ageMs` ago would have. */
function putJournalFile(name: string, text: string, ageMs = 0): void {
	const dir = retainJournalDir(dbPath);
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, name);
	fs.writeFileSync(file, text);
	const at = new Date(Date.now() - ageMs);
	fs.utimesSync(file, at, at);
}

function rowsInWriteOrder(): { content: string; session: string }[] {
	using db = new Database(dbPath, { readonly: true });
	return db.query("SELECT content, session_id AS session FROM working_memory ORDER BY rowid").all() as {
		content: string;
		session: string;
	}[];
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
		// One file however many operations were pending: leaving costs one write and one flush.
		expect(fs.readdirSync(retainJournalDir(dbPath))).toHaveLength(1);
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

describe("replaying the retain journal", () => {
	it("tries an entry that fails for an unknown reason once more at the next open, then sets it aside", async () => {
		const poisoned = deferredRetain("the poisoned note", "poisoned-id") as { options: Record<string, unknown> };
		// Well-formed as an entry, but no row can be written from it.
		poisoned.options.source = { not: "a string" };
		putJournalFile(
			"000000000000001-1-000000.json",
			JSON.stringify([deferredRetain("the first good note", "good-1")]),
		);
		putJournalFile("000000000000002-1-000000.json", JSON.stringify([poisoned]));
		putJournalFile(
			"000000000000003-1-000000.json",
			JSON.stringify([deferredRetain("the second good note", "good-2")]),
		);
		const dir = retainJournalDir(dbPath);

		// First failure: the cause may have been passing, so the entry stays for one more try —
		// and the entries after it are not held up.
		const first = open();
		await first.flushExtractions();
		first.close();
		expect(rowsInWriteOrder().map(row => row.content)).toEqual(["the first good note", "the second good note"]);
		expect(fs.readdirSync(dir).sort()).toEqual(["000000000000002-1-000000#0.retry", "000000000000002-1-000000.json"]);

		// Second failure: set aside with the reason.
		const second = open();
		await second.flushExtractions();
		second.close();
		const aside = fs.readdirSync(dir);
		expect(aside).toEqual(["000000000000002-1-000000#0.failed"]);
		const record = JSON.parse(fs.readFileSync(path.join(dir, aside[0]), "utf8")) as {
			error: string;
			entry: { content: string };
		};
		expect(record.entry.content).toBe("the poisoned note");
		expect(record.error.length).toBeGreaterThan(0);
		const setAsideAt = fs.statSync(path.join(dir, aside[0])).mtimeMs;

		// Not tried again: the record is the one written before, and nothing new appears.
		const later = open();
		await later.flushExtractions();
		expect(fs.readdirSync(dir)).toEqual(aside);
		expect(fs.statSync(path.join(dir, aside[0])).mtimeMs).toBe(setAsideAt);
		expect(rowsInWriteOrder()).toHaveLength(2);
	});

	it("sets an entry that is not an entry aside at once, without a second try", async () => {
		putJournalFile(
			"000000000000001-1-000000.json",
			JSON.stringify([
				deferredRetain("the first good note", "good-1"),
				{ kind: "retain", sessionId: "bank" },
				deferredRetain("the second good note", "good-2"),
			]),
		);

		const next = open();
		await next.flushExtractions();
		expect(rowsInWriteOrder().map(row => row.content)).toEqual(["the first good note", "the second good note"]);
		expect(fs.readdirSync(retainJournalDir(dbPath))).toEqual(["000000000000001-1-000000#1.failed"]);
	});

	it("applies a good entry although a listener of the bank's events throws", async () => {
		putJournalFile(
			"000000000000001-1-000000.json",
			JSON.stringify([deferredRetain("heard by a broken listener", "ok-1")]),
		);

		const next = open();
		// Installed before the replay reaches its first write.
		Object.defineProperty(next.beam, "eventEmitter", {
			value: () => {
				throw new Error("listener failed");
			},
		});
		await next.flushExtractions();
		expect(rowsInWriteOrder().map(row => row.content)).toEqual(["heard by a broken listener"]);
		expect(fs.existsSync(retainJournalDir(dbPath))).toBe(false);
	});

	it("hands an inherited fact extraction on under the session that asked for it", async () => {
		const writer = open();
		const id = await writer.remember("Ada maintains the billing service.", { source: "test" });
		writer.close();
		putJournalFile(
			"000000000000001-1-000000.json",
			JSON.stringify([
				{ kind: "extract", sessionId: "one-off-run", memoryId: id, content: "Ada maintains the billing service." },
			]),
		);
		const dir = retainJournalDir(dbPath);

		// This owner picks the extraction up, but its model never answers before it has to leave.
		const never = Promise.withResolvers<string>();
		const passing = open({ complete: () => never.promise });
		for (let waited = 0; fs.existsSync(dir) && waited < 200; waited++) await Bun.sleep(5);
		expect(passing.deferPendingOperations()).toBe(1);
		passing.close();

		const [name] = fs.readdirSync(dir);
		expect(JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"))).toEqual([
			{ kind: "extract", sessionId: "one-off-run", memoryId: id, content: "Ada maintains the billing service." },
		]);
		never.resolve("");
	});

	it("publishes a complete staging file its owner never published and removes a torn one", async () => {
		const hour = 3_600_000;
		const complete = JSON.stringify([deferredRetain("written but never published", "staged-1")]);
		putJournalFile("000000000000001-1-000000.json.tmp", complete, hour);
		putJournalFile("000000000000002-1-000000.json.tmp", complete.slice(0, 40), hour);
		// Too young to judge: its owner may still be writing it.
		putJournalFile("000000000000003-1-000000.json.tmp", complete.slice(0, 40));

		const next = open();
		await next.flushExtractions();
		expect(rowsInWriteOrder().map(row => row.content)).toEqual(["written but never published"]);
		expect(fs.readdirSync(retainJournalDir(dbPath))).toEqual(["000000000000003-1-000000.json.tmp"]);
	});

	it("removes set-aside entries once they are older than the retention period", async () => {
		const day = 24 * 3_600_000;
		putJournalFile("000000000000001-1-000000.json.corrupt", "{", 31 * day);
		putJournalFile("000000000000002-1-000000#0.failed", "{}", 31 * day);
		putJournalFile("000000000000003-1-000000#0.failed", "{}", day);

		const next = open();
		await next.flushExtractions();
		expect(fs.readdirSync(retainJournalDir(dbPath))).toEqual(["000000000000003-1-000000#0.failed"]);
	});

	it("applies an entry of another session under that session, so no owner has to come back for it", async () => {
		putJournalFile(
			"000000000000001-1-000000.json",
			JSON.stringify([deferredRetain("said in another session", "foreign-1", { sessionId: "one-off-run" })]),
		);

		const next = open();
		await next.flushExtractions();
		expect(rowsInWriteOrder()).toEqual([{ content: "said in another session", session: "one-off-run" }]);
		expect(fs.existsSync(retainJournalDir(dbPath))).toBe(false);
	});

	it("writes inherited entries before the new owner's first own write", async () => {
		putJournalFile(
			"000000000000001-1-000000.json",
			JSON.stringify([deferredRetain("said before the restart", "old-1")]),
		);

		const next = open();
		await next.remember("said right after the restart", { source: "test" });
		await next.flushExtractions();
		expect(rowsInWriteOrder().map(row => row.content)).toEqual([
			"said before the restart",
			"said right after the restart",
		]);
	});
});

describe("an entry replayed after the working-memory lifetime", () => {
	it("is stored instead of being trimmed by the write that stores it", async () => {
		const said = new Date(Date.now() - 3 * 24 * 3_600_000).toISOString();
		const old = deferredRetain("said three days before the bank was opened again", "old-3d") as {
			options: Record<string, unknown>;
		};
		old.options.timestamp = said;
		putJournalFile("000000000000001-1-000000.json", JSON.stringify([old]));

		const next = open();
		await next.flushExtractions();
		expect(rowsInWriteOrder().map(row => row.content)).toEqual(["said three days before the bank was opened again"]);
		using db = new Database(dbPath, { readonly: true });
		const row = db
			.query("SELECT json_extract(metadata_json, '$.deferred_at') AS deferredAt FROM working_memory")
			.get() as { deferredAt: string };
		expect(row.deferredAt).toBe(said);
	});
});

describe("deferring with a pending remember whose timestamp is not a date", () => {
	it("still cancels the owner and keeps the memory under the time it was handed in", async () => {
		const leaving = open();
		const release = await holdBankLease(leaving);
		const pending = leaving.remember("the vendor call moved", { source: "test", timestamp: "next tuesday-ish" });

		expect(leaving.deferPendingOperations()).toBe(1);
		const id = await pending;
		// Cancelled: nothing else runs on this owner.
		await expect(leaving.recall("vendor")).rejects.toThrow("Mnemopi disposing");
		await release();
		leaving.close();

		const next = open();
		await next.flushExtractions();
		expect(storedRows()).toEqual([{ id, content: "the vendor call moved" }]);
		using db = new Database(dbPath, { readonly: true });
		const row = db.query("SELECT timestamp FROM working_memory WHERE id = ?").get(id) as { timestamp: string };
		expect(Number.isNaN(Date.parse(row.timestamp))).toBe(false);
	});
});
