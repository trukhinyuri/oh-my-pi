import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { resetSettingsForTest, Settings } from "../../src/config/settings";
import { computeHostSlots, hasOmpVersionParity, RemoteHostPool } from "../../src/remote/host-pool";
import { fakeSshTransport } from "../helpers/fake-ssh-transport";
import { cfgRemoteHosts } from "../../src/remote/settings";

describe("RemoteHostPool", () => {
	let tmpDir: string;
	const hostHomes = new Map<string, string>();

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-host-pool-test-"));
		hostHomes.clear();
		resetSettingsForTest();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		resetSettingsForTest();
		await fs.rm(tmpDir, { recursive: true, force: true });
	});

	async function makeHostHome(
		name: string,
		opts?: { warmRepos?: string[]; warmDeps?: Array<{ repoKey: string; lockHash: string }> },
	): Promise<string> {
		const home = path.join(tmpDir, `home-${name}`);
		await fs.mkdir(home, { recursive: true });
		for (const repoKey of opts?.warmRepos ?? []) {
			await fs.mkdir(path.join(home, ".omp", "remote-work", "mirrors", `${repoKey}.git`), { recursive: true });
		}
		for (const dep of opts?.warmDeps ?? []) {
			await fs.mkdir(path.join(home, ".omp", "remote-work", "deps", dep.repoKey, dep.lockHash), {
				recursive: true,
			});
		}
		hostHomes.set(name, home);
		return home;
	}

	let scriptCounter = 0;
	async function makeFakeOmpCmd(version = "18.17.0", supportsWorkerStdio = true): Promise<string> {
		const scriptPath = path.join(tmpDir, `fake-omp-${++scriptCounter}.js`);
		await Bun.write(
			scriptPath,
			[
				`if (process.argv.includes("--version")) { console.log(${JSON.stringify(version)}); process.exit(0); }`,
				supportsWorkerStdio
					? 'if (process.argv.includes("worker")) { console.log("--stdio"); process.exit(0); }'
					: "process.exit(1);",
			].join("\n"),
		);
		return `bun ${scriptPath}`;
	}

	test("computes slots and requires exact version parity", () => {
		expect(computeHostSlots(16, 48)).toBe(8);
		expect(computeHostSlots(16, 12)).toBe(4);
		expect(computeHostSlots(8, 64)).toBe(4);
		expect(computeHostSlots(1, 2)).toBe(0);
		expect(computeHostSlots(16, 48, 3)).toBe(3);
		expect(hasOmpVersionParity("omp/18.17.0", "18.17.0")).toBe(true);
		expect(hasOmpVersionParity("18.17.0", "18.17.0")).toBe(true);
		expect(hasOmpVersionParity("omp/18.17.0", "18.17.2")).toBe(false);
		expect(hasOmpVersionParity("18.16.0", "18.17.0")).toBe(false);
		expect(hasOmpVersionParity("node v18.17.0.999", "18.17.0")).toBe(false);
	});

	test("probes over fakeSshTransport and ranks by warmth and load with random top-2 tie-break", async () => {
		await makeHostHome("h1", { warmRepos: ["repoA"] });
		await makeHostHome("h2", { warmRepos: ["repoA"] });
		await makeHostHome("h3", { warmRepos: [] });

		fakeSshTransport(target => hostHomes.get(target.name) ?? tmpDir);
		const cmd = await makeFakeOmpCmd("18.17.0", true);

		const settings = await Settings.init({
			inMemory: true,
			overrides: {
				"remote.enabled": true,
				"remote.placement": "spread",
				"remote.hosts": [
					{ name: "h1", ssh: "h1", slots: 4, command: cmd },
					{ name: "h2", ssh: "h2", slots: 4, command: cmd },
					{ name: "h3", ssh: "h3", slots: 4, command: cmd },
				],
			},
		});

		const randomValues = [0.1, 0.85, 0.2, 0.9];
		let idx = 0;
		const pool = new RemoteHostPool({
			settings,
			expectedOmpVersion: "18.17.0",
			rng: () => randomValues[idx++ % randomValues.length]!,
		});
		const lease1 = await pool.place({ host: "auto", repoKey: "repoA" });
		expect(lease1?.hostName).toBe("h1");
		lease1!.release();

		const lease2 = await pool.place({ host: "auto", repoKey: "repoA" });
		expect(lease2?.hostName).toBe("h2");

		// While h2 has 1/4 in flight and h1 has 0/4 in flight, h1 strictly wins without random tie-break.
		const lease3 = await pool.place({ host: "auto", repoKey: "repoA" });
		expect(lease3?.hostName).toBe("h1");

		lease2!.release();
		lease3!.release();
	});

	test("delay-scheduling waits for a busy warm host and claims it as soon as a slot frees", async () => {
		await makeHostHome("warm", { warmRepos: ["repoW"] });
		await makeHostHome("cold", {});

		fakeSshTransport(target => hostHomes.get(target.name) ?? tmpDir);

		const cmd = await makeFakeOmpCmd("18.17.0", true);
		const settings = await Settings.init({
			inMemory: true,
			overrides: {
				"remote.enabled": true,
				"remote.placement": "spread",
				"remote.waitForWarmMs": 5_000,
				"remote.hosts": [
					{ name: "warm", ssh: "warm", slots: 1, command: cmd },
					{ name: "cold", ssh: "cold", slots: 2, command: cmd },
				],
			},
		});

		const pool = new RemoteHostPool({ settings, expectedOmpVersion: "18.17.0" });

		// Occupy the single slot on warm, and pre-probe cold so delay scheduling enters #waitForSlot immediately.
		const busyLease = await pool.place({ host: "warm", repoKey: "repoW" });
		expect(busyLease?.hostName).toBe("warm");
		const coldProbe = await pool.place({ host: "cold", repoKey: "repoW" });
		coldProbe!.release();

		const delayedPromise = pool.place({ host: "auto", repoKey: "repoW" });
		queueMicrotask(() => {
			busyLease!.release();
		});

		const delayedLease = await delayedPromise;
		expect(delayedLease?.hostName).toBe("warm");
		delayedLease!.release();
	});

	test("late binding: reserve, claim, and cancel maintain accurate slot accounting", async () => {
		await makeHostHome("node1", { warmRepos: ["repo1"] });
		fakeSshTransport(target => hostHomes.get(target.name) ?? tmpDir);

		const cmd = await makeFakeOmpCmd("18.17.0", true);
		const settings = await Settings.init({
			inMemory: true,
			overrides: {
				"remote.enabled": true,
				"remote.placement": "spread",
				"remote.hosts": [{ name: "node1", ssh: "node1", slots: 1, command: cmd }],
			},
		});

		const pool = new RemoteHostPool({ settings, expectedOmpVersion: "18.17.0" });
		await pool.ensureProbed({ repoKey: "repo1" });

		const r1 = pool.reserve("node1", { repoKey: "repo1" });
		expect(r1).toBeDefined();
		expect(pool.getHost("node1")?.reserved).toBe(1);
		expect(pool.getHost("node1")?.inFlight).toBe(0);

		// Cancelling the reservation immediately frees the slot.
		r1!.cancel();
		expect(pool.getHost("node1")?.reserved).toBe(0);

		const r2 = pool.reserve("node1", { repoKey: "repo1" });
		const lease = r2!.claim();
		lease!.release({ runMs: 1200, shipMs: 50, setupMs: 100 });
		expect(pool.getHost("node1")?.inFlight).toBe(0);
		expect(pool.getHost("node1")?.history.length).toBe(1);
	});

	test("hot reload drains removed hosts while in-flight and probes newly added hosts on next placement", async () => {
		await makeHostHome("oldHost", { warmRepos: ["repoH"] });
		await makeHostHome("newHost", { warmRepos: ["repoH"] });
		fakeSshTransport(target => hostHomes.get(target.name) ?? tmpDir);

		const cmd = await makeFakeOmpCmd("18.17.0", true);
		const settings = await Settings.init({
			inMemory: true,
			overrides: {
				"remote.enabled": true,
				"remote.placement": "spread",
			},
		});
		cfgRemoteHosts.set(settings, [{ name: "oldHost", ssh: "oldHost", slots: 2, command: cmd }]);

		const pool = new RemoteHostPool({ settings, expectedOmpVersion: "18.17.0" });

		const activeLease = await pool.place({ host: "oldHost", repoKey: "repoH" });
		expect(activeLease?.hostName).toBe("oldHost");

		// Hot-reload settings: remove oldHost and add newHost (syncs automatically via cfgRemoteHosts.listen).
		cfgRemoteHosts.set(settings, [{ name: "newHost", ssh: "newHost", slots: 2, command: cmd }]);
		expect(pool.getHost("oldHost")?.draining).toBe(true);
		const rejectedOld = await pool.place({ host: "oldHost", repoKey: "repoH" });
		expect(rejectedOld).toBeUndefined();

		// Auto placement probes and selects newHost.
		const newLease = await pool.place({ host: "auto", repoKey: "repoH" });
		expect(newLease?.hostName).toBe("newHost");
		newLease!.release();

		// Releasing the last in-flight run on oldHost finishes draining and removes it from the pool.
		activeLease!.release();
		expect(pool.getHost("oldHost")).toBeUndefined();
	});

	test("enforces localThreshold in local-first mode and cost gate expectedRunMs >= 2 * (ship + setup)", async () => {
		await makeHostHome("workerA", { warmRepos: ["repoC"] });
		fakeSshTransport(target => hostHomes.get(target.name) ?? tmpDir);

		const cmd = await makeFakeOmpCmd("18.17.0", true);
		const settings = await Settings.init({
			inMemory: true,
			overrides: {
				"remote.enabled": true,
				"remote.placement": "local-first",
				"remote.localThreshold": 2,
				"remote.hosts": [{ name: "workerA", ssh: "workerA", slots: 2, command: cmd }],
			},
		});

		const pool = new RemoteHostPool({ settings, expectedOmpVersion: "18.17.0" });

		// With 1 local run (< localThreshold 2), auto placement stays local (returns undefined).
		const endLocal1 = pool.beginLocalRun();
		expect(await pool.place({ host: "auto", repoKey: "repoC" })).toBeUndefined();

		// With 2 local runs (>= localThreshold 2), auto placement dispatches remotely.
		const endLocal2 = pool.beginLocalRun();
		const remote1 = await pool.place({ host: "auto", repoKey: "repoC" });
		expect(remote1?.hostName).toBe("workerA");
		remote1!.release({ runMs: 500, shipMs: 400, setupMs: 300 });

		// Now workerA has median ship+setup = 700ms (2x = 1400ms), while median runMs = 500ms (< 1400ms).
		// Auto placement refuses remote dispatch when expected run time < 2 * (ship + setup).
		expect(await pool.place({ host: "auto", repoKey: "repoC" })).toBeUndefined();

		// When caller provides expectedRunMs >= 2 * 700 = 1500ms, auto placement succeeds.
		const remote2 = await pool.place({ host: "auto", repoKey: "repoC", expectedRunMs: 1500 });
		expect(remote2?.hostName).toBe("workerA");
		remote2!.release();

		endLocal1();
		endLocal2();
	});

	test("rejects hosts lacking worker --stdio protocol support, version patch skew, or required labels on explicit host", async () => {
		await makeHostHome("stockHost", {});
		await makeHostHome("skewHost", {});
		await makeHostHome("cpuHost", {});
		fakeSshTransport(target => hostHomes.get(target.name) ?? tmpDir);

		const stockCmd = await makeFakeOmpCmd("18.17.0", false);
		const skewCmd = await makeFakeOmpCmd("18.17.2", true);
		const cpuCmd = await makeFakeOmpCmd("18.17.0", true);
		const settings = await Settings.init({
			inMemory: true,
			overrides: {
				"remote.enabled": true,
				"remote.placement": "spread",
				"remote.hosts": [
					{ name: "stockHost", ssh: "stockHost", slots: 2, command: stockCmd },
					{ name: "skewHost", ssh: "skewHost", slots: 2, command: skewCmd },
					{
						name: "cpuHost",
						ssh: "cpuHost",
						slots: 2,
						labels: ["cpu"],
						command: cpuCmd,
					},
				],
			},
		});

		const pool = new RemoteHostPool({ settings, expectedOmpVersion: "18.17.0" });
		expect(await pool.place({ host: "stockHost", repoKey: "repoX" })).toBeUndefined();
		expect(pool.getHost("stockHost")?.probeError).toContain("worker --stdio");

		expect(await pool.place({ host: "skewHost", repoKey: "repoX" })).toBeUndefined();
		expect(pool.getHost("skewHost")?.probeError).toContain("omp version mismatch");

		// Explicit host placement must still enforce requested labels.
		expect(await pool.place({ host: "cpuHost", repoKey: "repoX", labels: ["gpu"] })).toBeUndefined();
		const validCpuLease = await pool.place({ host: "cpuHost", repoKey: "repoX", labels: ["cpu"] });
		expect(validCpuLease?.hostName).toBe("cpuHost");
		validCpuLease!.release();
	});
});
