import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { initBeam } from "../../src/core/beam/schema";

export function checkFtsUpgrade(): void {
	using db = new Database(":memory:");
	initBeam(db);
	// Simulate an existing bank's persisted, pre-upgrade trigger definitions.
	db.run("DROP TRIGGER em_au");
	db.run(`CREATE TRIGGER em_au AFTER UPDATE ON episodic_memory BEGIN
		INSERT INTO fts_episodes(fts_episodes,rowid,content) VALUES ('delete',old.rowid,old.content);
		INSERT INTO fts_episodes(rowid,content) VALUES (new.rowid,new.content); END`);
	db.run("DROP TRIGGER wm_au");
	db.run(`CREATE TRIGGER wm_au AFTER UPDATE OF content,embed_text ON working_memory BEGIN
		DELETE FROM fts_working WHERE id=old.id;
		INSERT INTO fts_working(id,content) VALUES(new.id,COALESCE(new.embed_text,new.content)); END`);
	db.run("DROP TRIGGER wm_ad");
	db.run(`CREATE TRIGGER wm_ad AFTER DELETE ON working_memory BEGIN
		DELETE FROM fts_working WHERE id=old.id; END`);
	db.run("INSERT INTO working_memory(id,content) VALUES ('w','oldlexical')");
	db.run("INSERT INTO episodic_memory(id,content) VALUES ('e','oldlexical')");
	const changesBeforeUpgrade = db.query("SELECT total_changes() AS n").get();
	initBeam(db);
	assert.deepEqual(
		db.query("SELECT total_changes() AS n").get(),
		changesBeforeUpgrade,
		"trigger upgrade must not rebuild the existing index",
	);
	const schema = db.query("PRAGMA schema_version").get();
	initBeam(db);
	assert.deepEqual(db.query("PRAGMA schema_version").get(), schema);
	const search = (term: string) => ({
		working: db.query("SELECT id FROM fts_working WHERE fts_working MATCH ? ORDER BY id").all(term),
		episodic: db
			.query(
				"SELECT e.id FROM fts_episodes f JOIN episodic_memory e ON e.rowid=f.rowid WHERE fts_episodes MATCH ? ORDER BY e.id",
			)
			.all(term),
	});
	assert.deepEqual(search("oldlexical"), { working: [{ id: "w" }], episodic: [{ id: "e" }] });
	for (const table of ["working_memory", "episodic_memory"]) {
		const before = db.query("SELECT total_changes() AS n").get() as { n: number };
		db.run(`UPDATE ${table} SET recall_count=recall_count+1, metadata_json='{}', last_recalled='now'`);
		const after = db.query("SELECT total_changes() AS n").get() as { n: number };
		assert.equal(after.n - before.n, 1, "metadata must not rewrite FTS");
	}
	const before = db.query("SELECT total_changes() AS n").get() as { n: number };
	db.run("UPDATE episodic_memory SET binary_vector=NULL");
	db.run("UPDATE working_memory SET embed_text=NULL,content=content");
	const after = db.query("SELECT total_changes() AS n").get() as { n: number };
	assert.equal(after.n - before.n, 2);
	db.run("UPDATE working_memory SET embed_text='embeddinglexical'");
	assert.deepEqual(search("oldlexical").working, []);
	assert.deepEqual(search("embeddinglexical").working, [{ id: "w" }]);
	db.run("UPDATE working_memory SET content='hiddenlexical'");
	assert.deepEqual(search("hiddenlexical").working, []);
	db.run("UPDATE working_memory SET embed_text=''");
	assert.deepEqual(search("embeddinglexical").working, []);
	db.run("UPDATE working_memory SET embed_text=NULL");
	assert.deepEqual(search("hiddenlexical").working, [{ id: "w" }]);
	db.run("UPDATE working_memory SET id='w-renamed'");
	assert.deepEqual(search("hiddenlexical").working, [{ id: "w-renamed" }]);
	db.run("UPDATE episodic_memory SET content='changedlexical',rowid=99");
	assert.deepEqual(search("oldlexical").episodic, []);
	assert.deepEqual(search("changedlexical").episodic, [{ id: "e" }]);
	assert.throws(
		() =>
			db.transaction(() => {
				db.run("UPDATE episodic_memory SET content='rolledbacklexical'");
				db.run("UPDATE working_memory SET content='rolledbacklexical'");
				throw new Error("rollback");
			})(),
		/rollback/,
	);
	assert.deepEqual(search("rolledbacklexical"), { working: [], episodic: [] });
	assert.deepEqual(search("changedlexical").episodic, [{ id: "e" }]);
	assert.deepEqual(search("hiddenlexical").working, [{ id: "w-renamed" }]);
	db.run("DELETE FROM episodic_memory");
	db.run("DELETE FROM working_memory");
	assert.deepEqual(search("changedlexical"), { working: [], episodic: [] });
	assert.deepEqual(search("hiddenlexical"), { working: [], episodic: [] });
	db.run("INSERT INTO episodic_memory(id,content) VALUES ('e','replacementlexical')");
	db.run("INSERT INTO working_memory(id,content) VALUES ('w','replacementlexical')");
	assert.deepEqual(search("replacementlexical"), { working: [{ id: "w" }], episodic: [{ id: "e" }] });
	// SQLite's TEXT PRIMARY KEY can contain NULL in a legacy non-STRICT table.
	db.run("UPDATE working_memory SET id=NULL");
	db.run("UPDATE working_memory SET id='restored'");
	assert.deepEqual(search("replacementlexical").working, [{ id: "restored" }]);
	db.run("UPDATE working_memory SET id=NULL");
	db.run("DELETE FROM working_memory");
	assert.deepEqual(search("replacementlexical").working, []);
	db.run(
		"INSERT INTO working_memory(rowid,id,content) VALUES (101,NULL,'nullalpha'),(102,NULL,'nullbeta'),(103,NULL,'nullbeta')",
	);
	db.run("UPDATE working_memory SET content='nullgamma' WHERE rowid=101");
	assert.deepEqual(search("nullalpha").working, []);
	assert.deepEqual(search("nullgamma").working, [{ id: null }]);
	assert.deepEqual(search("nullbeta").working, [{ id: null }, { id: null }]);
	db.run("DELETE FROM working_memory WHERE rowid=102");
	assert.deepEqual(search("nullbeta").working, [{ id: null }]);
	db.run("DELETE FROM working_memory");
	assert.deepEqual(search("nullbeta").working, []);
	assert.deepEqual(search("nullgamma").working, []);
}
