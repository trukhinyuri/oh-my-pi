import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { closeQuietly, openDatabase } from "../src/db";

const roots: string[] = [];

function tempDb(): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "mnemopi-page-size-"));
	roots.push(root);
	return path.join(root, "test.db");
}

interface PageSizeRow {
	page_size: number;
}

function pageSize(db: Database): number {
	const row = db.query("PRAGMA page_size").get() as PageSizeRow;
	return row.page_size;
}

afterEach(() => {
	for (;;) {
		const root = roots.pop();
		if (root === undefined) break;
		fs.rmSync(root, { recursive: true, force: true });
	}
});

describe("db page size", () => {
	it("uses an explicitly requested page size for a new file-backed database", () => {
		const db = openDatabase(tempDb(), { pageSize: 16384 });
		try {
			expect(pageSize(db)).toBe(16384);
		} finally {
			closeQuietly(db);
		}
	});

	it("ignores invalid explicit page sizes", () => {
		const db = openDatabase(tempDb(), { pageSize: 12345 });
		try {
			expect(pageSize(db)).toBe(4096);
		} finally {
			closeQuietly(db);
		}
	});

	it("keeps the existing page size when reopening a database with another request", () => {
		const dbPath = tempDb();
		const initial = openDatabase(dbPath, { pageSize: 4096 });
		try {
			initial.run("CREATE TABLE existing_data (value TEXT NOT NULL)");
		} finally {
			closeQuietly(initial);
		}

		const reopened = openDatabase(dbPath, { pageSize: 16384 });
		try {
			expect(pageSize(reopened)).toBe(4096);
		} finally {
			closeQuietly(reopened);
		}
	});

	it("does not set page size on in-memory databases", () => {
		const db = openDatabase(":memory:", { pageSize: 16384 });
		try {
			expect(pageSize(db)).toBe(4096);
		} finally {
			closeQuietly(db);
		}
	});

	it("enables memory temp_store, 64 MiB cache, and on file stores 256 MiB mmap and NORMAL sync", () => {
		const readPragmas = (db: Database) => ({
			tempStore: db.query<{ temp_store: number }, []>("PRAGMA temp_store").get()!.temp_store,
			cacheSize: db.query<{ cache_size: number }, []>("PRAGMA cache_size").get()!.cache_size,
			mmapSize: db.query<{ mmap_size: number }, []>("PRAGMA mmap_size").get()?.mmap_size ?? null,
			synchronous: db.query<{ synchronous: number }, []>("PRAGMA synchronous").get()!.synchronous,
		});

		const fileDb = openDatabase(tempDb());
		try {
			expect(readPragmas(fileDb)).toEqual({
				tempStore: 2,
				cacheSize: -65536,
				mmapSize: 268435456,
				synchronous: 1,
			});
		} finally {
			closeQuietly(fileDb);
		}

		const memDb = openDatabase(":memory:");
		try {
			const p = readPragmas(memDb);
			expect(p.tempStore).toBe(2);
			expect(p.cacheSize).toBe(-65536);
			expect(p.mmapSize).toBeNull();
		} finally {
			closeQuietly(memDb);
		}
	});
});
