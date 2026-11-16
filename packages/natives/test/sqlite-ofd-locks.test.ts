import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { grep, HeldFileKind, heldFileKind, Shell } from "../native/index.js";
import { installSqliteLockShim } from "../native/sqlite-locks.js";

// Issue #15586: closing any descriptor of a live database or its `-shm` released the
// connection's POSIX locks, and Bun's own file APIs close with raw syscalls nothing can
// guard. Once SQLite's locks are open-file-description locks, no such close releases them.
test.skipIf(process.platform !== "linux")(
	"in-process reads leave a live WAL connection's locks in place once SQLite uses OFD locks",
	async () => {
		expect(installSqliteLockShim()).toBe(true);
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ofd-locks-"));
		const dbPath = path.join(dir, "agent.db");
		const db = new Database(dbPath);
		try {
			db.run("PRAGMA journal_mode=WAL");
			db.run("CREATE TABLE t(id INTEGER PRIMARY KEY, v BLOB)");
			const locksOn = () => {
				const inodes = [dbPath, `${dbPath}-shm`].map(file => `:${fs.statSync(file).ino}`);
				return fs
					.readFileSync("/proc/locks", "utf8")
					.split("\n")
					.map(line => line.replace("->", "").trim().split(/\s+/))
					.filter(fields => inodes.some(ino => fields[5]?.endsWith(ino)))
					.map(fields => fields[1]);
			};
			expect(locksOn()).toEqual(["OFDLCK", "OFDLCK"]);

			await Bun.file(dbPath).text();
			await Bun.file(`${dbPath}-shm`).bytes();
			fs.readFileSync(dbPath);
			fs.copyFileSync(`${dbPath}-shm`, path.join(dir, "copy"));
			// The addon's own opens and closes: native grep and the bash tool's builtins.
			await grep({ pattern: "x", path: dir, hidden: true, gitignore: false });
			await new Shell({ sessionEnv: { HOME: os.homedir(), PATH: "/usr/bin:/bin" } }).run(
				{ command: `cat agent.db-shm > /dev/null; cp agent.db ${dir}/copy2; grep -rl x . > /dev/null`, cwd: dir },
				() => {},
			);
			expect(locksOn()).toEqual(["OFDLCK", "OFDLCK"]);
			expect(heldFileKind(dbPath)).toBe(HeldFileKind.Database);
			expect(heldFileKind(`${dbPath}-shm`)).toBe(HeldFileKind.WalIndex);
			expect(heldFileKind(path.join(dir, "copy"))).toBeNull();

			// A peer on POSIX locks still sees this connection and leaves its WAL in place.
			const walInode = fs.statSync(`${dbPath}-wal`).ino;
			const code = `const {Database}=require("bun:sqlite");const d=new Database(${JSON.stringify(dbPath)});d.run("PRAGMA busy_timeout=2000");d.run("INSERT INTO t VALUES (NULL, randomblob(3000))");d.close();`;
			expect(Bun.spawnSync([process.execPath, "-e", code]).exitCode).toBe(0);
			expect(fs.statSync(`${dbPath}-wal`).ino).toBe(walInode);
			db.run("INSERT INTO t VALUES (NULL, randomblob(3000))");
			expect(db.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
		} finally {
			db.close();
		}
		// The last close released the locks, so this connection cleaned up as the last one.
		expect(fs.existsSync(`${dbPath}-shm`)).toBe(false);
		fs.rmSync(dir, { recursive: true, force: true });
	},
);

test.skipIf(process.platform !== "linux")(
	"heldFileKind still reports a database once the connection that took its first lock closed",
	() => {
		expect(installSqliteLockShim()).toBe(true);
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ofd-held-"));
		const dbPath = path.join(dir, "store.db");
		try {
			// Rollback journal: no lock outlives a transaction, so the first connection's
			// descriptor really closes and the shim's private descriptor (older than the
			// second connection's) is the first one `/proc/self/fd` lists.
			const first = new Database(dbPath);
			first.run("CREATE TABLE t(x)");
			const second = new Database(dbPath);
			second.query("SELECT count(*) FROM t").get();
			first.close();
			second.run("BEGIN IMMEDIATE");
			try {
				expect(heldFileKind(dbPath)).toBe(HeldFileKind.Database);
			} finally {
				second.run("ROLLBACK");
				second.close();
			}
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	},
);

// The shim records the inodes this process holds POSIX locks on once, at install. A
// connection opened before the shim must stay on POSIX locks (OFD requests would
// conflict with its own), and once it closes, the next connection to that file must
// move to OFD. Run on every distinct filesystem at hand: on btrfs subvolumes `st_dev`
// differs from the device `/proc/locks` and `fdinfo` print, so keying by that device
// silently misses every pre-install lock there.
const lockRoots = [os.tmpdir(), "/var/tmp"].filter(
	(root, index, roots) =>
		fs.existsSync(root) &&
		roots.findIndex(other => fs.existsSync(other) && fs.statSync(other).dev === fs.statSync(root).dev) === index,
);

test.skipIf(process.platform !== "linux").each(lockRoots)(
	"keeps a connection opened before the shim on POSIX locks until it closes (%s)",
	root => {
		const dir = fs.mkdtempSync(path.join(root, "pi-ofd-preinstall-"));
		try {
			const shimModule = path.join(import.meta.dir, "../native/sqlite-locks.js");
			const script = `
const { Database } = require("bun:sqlite");
const fs = require("node:fs");
const { installSqliteLockShim } = require(${JSON.stringify(shimModule)});
const kinds = file => {
	const ino = ":" + fs.statSync(file).ino;
	return [...new Set(fs.readFileSync("/proc/locks", "utf8").split("\\n")
		.map(line => line.replace("->", "").trim().split(/\\s+/))
		.filter(f => f[5]?.endsWith(ino) && (f[1] === "OFDLCK" || f[4] === String(process.pid)))
		.map(f => f[1]))].sort();
};
const early = ${JSON.stringify(path.join(dir, "early.db"))};
const late = ${JSON.stringify(path.join(dir, "late.db"))};
const rollback = ${JSON.stringify(path.join(dir, "rollback.db"))};
const before = new Database(early);
before.run("PRAGMA journal_mode=WAL");
before.run("CREATE TABLE t(x)");
const reader = new Database(rollback);
reader.run("CREATE TABLE t(x)");
reader.run("BEGIN");
reader.query("SELECT count(*) AS n FROM t").get();
const result = { preShm: kinds(early + "-shm"), preRollback: kinds(rollback) };
result.installed = installSqliteLockShim();
try {
	reader.run("INSERT INTO t VALUES (1)");
	reader.run("COMMIT");
	result.rollbackUpgrade = "ok";
} catch (error) {
	result.rollbackUpgrade = String(error);
}
reader.close();
before.run("INSERT INTO t VALUES (1)");
const second = new Database(early);
second.run("INSERT INTO t VALUES (2)");
result.preAfter = kinds(early + "-shm");
result.rows = second.query("SELECT count(*) AS n FROM t").get().n;
const fresh = new Database(late);
fresh.run("PRAGMA journal_mode=WAL");
fresh.run("CREATE TABLE t(x)");
result.lateShm = kinds(late + "-shm");
second.close();
before.close();
result.cleanedAfterPreClose = !fs.existsSync(early + "-shm") && !fs.existsSync(early + "-wal");
const reopened = new Database(early);
reopened.run("PRAGMA journal_mode=WAL");
reopened.run("INSERT INTO t VALUES (3)");
result.reopenedShm = kinds(early + "-shm");
result.integrity = reopened.query("PRAGMA integrity_check").get().integrity_check;
reopened.close();
fresh.close();
result.cleanedAfterAll = [early, late].every(db => !fs.existsSync(db + "-shm") && !fs.existsSync(db + "-wal"));
console.log(JSON.stringify(result));
`;
			const run = Bun.spawnSync([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
			expect(run.stderr.toString()).toBe("");
			expect(run.exitCode).toBe(0);
			expect(JSON.parse(run.stdout.toString())).toEqual({
				preShm: ["POSIX"],
				preRollback: ["POSIX"],
				installed: true,
				rollbackUpgrade: "ok",
				preAfter: ["POSIX"],
				rows: 2,
				lateShm: ["OFDLCK"],
				cleanedAfterPreClose: true,
				reopenedShm: ["OFDLCK"],
				integrity: "ok",
				cleanedAfterAll: true,
			});
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	},
);
