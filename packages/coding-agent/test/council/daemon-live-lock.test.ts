import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readClaimRecord, tryClaim } from "@oh-my-pi/pi-coding-agent/council/daemon/claims";
import { appendJsonl, readJsonl } from "@oh-my-pi/pi-coding-agent/council/daemon/jsonl";
import { LiveLock } from "@oh-my-pi/pi-coding-agent/council/daemon/live-lock";

const SRC = path.resolve(import.meta.dir, "../../src/council/daemon");

async function runChild(script: string): Promise<string> {
	const proc = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
	const [out, err, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if (code !== 0) throw new Error(`child failed (${code}): ${err}`);
	return out.trim();
}

describe("live.lock (spec §6, A5)", () => {
	let dir: string;
	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "council-live-"));
	});
	afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

	it("only the preferred install holds the lock, and the hand-over stops the old holder first", async () => {
		const events: string[] = [];
		const mk = (install: "main" | "local") =>
			new LiveLock({
				install,
				lockPath: path.join(dir, "live.lock"),
				preferencePath: path.join(dir, "live.json"),
				onChange: live => {
					events.push(`${install}:${live ? "on" : "off"}`);
				},
			});
		const main = mk("main");
		const local = mk("local");
		await main.reconcile();
		await local.reconcile();
		expect(main.held).toBe(true);
		expect(local.held).toBe(false);
		expect(main.holder()).toMatchObject({ install: "main", pid: process.pid });

		local.setPreferred("local");
		await local.reconcile(); // main still holds the OS lease: local must not become live yet
		expect(local.held).toBe(false);
		await main.reconcile();
		await local.reconcile();
		expect(main.held).toBe(false);
		expect(local.held).toBe(true);
		expect(events).toEqual(["main:on", "main:off", "local:on"]);
		await local.stop();
		await main.stop();
	});

	it("a second process cannot take the lease while the holder lives", async () => {
		const lock = new LiveLock({
			install: "main",
			lockPath: path.join(dir, "live.lock"),
			preferencePath: path.join(dir, "live.json"),
		});
		await lock.reconcile();
		expect(lock.held).toBe(true);
		const other = await runChild(
			`const { LiveLock } = await import(${JSON.stringify(`${SRC}/live-lock.ts`)});
			const l = new LiveLock({ install: "main", lockPath: ${JSON.stringify(path.join(dir, "live.lock"))}, preferencePath: ${JSON.stringify(path.join(dir, "live.json"))} });
			await l.reconcile(); console.log(l.held ? "held" : "free");`,
		);
		expect(other).toBe("free");
		await lock.stop();
	});
});

describe("atomic run claims (A5)", () => {
	let dir: string;
	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "council-claims-"));
	});
	afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

	it("a key is claimed once; a finished slot is never re-run", () => {
		const a = tryClaim(dir, "routine:r1:2026-10-31T09:00", { install: "main", ttlMs: 60_000 });
		expect(a).not.toBeNull();
		expect(tryClaim(dir, "routine:r1:2026-10-31T09:00", { install: "local", ttlMs: 60_000 })).toBeNull();
		a!.finish("done", "ok");
		expect(
			tryClaim(dir, "routine:r1:2026-10-31T09:00", {
				install: "local",
				ttlMs: 60_000,
				isAlive: () => false,
				now: () => Date.now() + 3_600_000,
			}),
		).toBeNull();
		expect(readClaimRecord(dir, "routine:r1:2026-10-31T09:00")).toMatchObject({ state: "done", summary: "ok" });
	});

	it("a running claim of a dead holder is reclaimed only after its deadline", () => {
		const t0 = Date.now();
		expect(tryClaim(dir, "mission:m:3", { install: "main", ttlMs: 1_000, now: () => t0 })).not.toBeNull();
		expect(
			tryClaim(dir, "mission:m:3", { install: "local", ttlMs: 1_000, isAlive: () => false, now: () => t0 + 500 }),
		).toBeNull();
		expect(
			tryClaim(dir, "mission:m:3", { install: "local", ttlMs: 1_000, isAlive: () => true, now: () => t0 + 5_000 }),
		).toBeNull();
		const reclaimed = tryClaim(dir, "mission:m:3", {
			install: "local",
			ttlMs: 1_000,
			isAlive: () => false,
			now: () => t0 + 5_000,
		});
		expect(reclaimed).not.toBeNull();
		expect(readClaimRecord(dir, "mission:m:3")).toMatchObject({ install: "local", state: "running" });
	});

	it("exactly one of 8 racing processes wins the same key", async () => {
		const script = `const { tryClaim } = await import(${JSON.stringify(`${SRC}/claims.ts`)});
			const c = tryClaim(${JSON.stringify(dir)}, "checkin:p:slot", { install: "x", ttlMs: 60000 });
			console.log(c ? "won" : "lost");`;
		const results = await Promise.all(Array.from({ length: 8 }, () => runChild(script)));
		expect(results.filter(r => r === "won")).toHaveLength(1);
	});
});

describe("JSONL appends under the file lock", () => {
	it("4 processes × 50 appends leave 200 intact lines", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "council-jsonl-"));
		const file = path.join(dir, "feed.jsonl");
		const script = (w: number) => `const { appendJsonl } = await import(${JSON.stringify(`${SRC}/jsonl.ts`)});
			for (let i = 0; i < 50; i++) await appendJsonl(${JSON.stringify(file)}, { w: ${w}, i, pad: "x".repeat(2000) });`;
		await Promise.all([0, 1, 2, 3].map(w => runChild(script(w))));
		await appendJsonl(file, { w: 9, i: 0, pad: "" });
		const raw = fs.readFileSync(file, "utf8").trim().split("\n");
		expect(raw).toHaveLength(201);
		for (const line of raw) expect(() => JSON.parse(line)).not.toThrow();
		expect(readJsonl<{ w: number }>(file).filter(r => r.w < 4)).toHaveLength(200);
		fs.rmSync(dir, { recursive: true, force: true });
	});
});
