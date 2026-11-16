// Integration test — real timers and processes are required (ts-no-test-timers exception): a detached
// child must outlive the first broker so the second broker recovers its stored spec from disk.
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Process } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { startDaemonBrokerFromEnvironment } from "../../src/launch/broker";
import { createDaemonBrokerClient } from "../../src/launch/client";
import { DAEMON_IDLE_GRACE_ENV, DAEMON_PROJECT_DIR_ENV, DAEMON_RUNTIME_DIR_ENV } from "../../src/launch/protocol";

function restoreEnv(name: string, value: string | undefined): void {
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

function startBroker(projectDir: string, runtimeDir: string): Promise<void> {
	const previousProjectDir = process.env[DAEMON_PROJECT_DIR_ENV];
	const previousRuntimeDir = process.env[DAEMON_RUNTIME_DIR_ENV];
	const previousGrace = process.env[DAEMON_IDLE_GRACE_ENV];
	process.env[DAEMON_PROJECT_DIR_ENV] = projectDir;
	process.env[DAEMON_RUNTIME_DIR_ENV] = runtimeDir;
	process.env[DAEMON_IDLE_GRACE_ENV] = "5000";
	const broker = startDaemonBrokerFromEnvironment();
	restoreEnv(DAEMON_PROJECT_DIR_ENV, previousProjectDir);
	restoreEnv(DAEMON_RUNTIME_DIR_ENV, previousRuntimeDir);
	restoreEnv(DAEMON_IDLE_GRACE_ENV, previousGrace);
	return broker;
}

describe("daemon readiness patterns with an inline flag group", () => {
	it("still lists a detached daemon whose ready.log starts with (?i) after the broker restarts", async () => {
		using tempDir = TempDir.createSync("@omp-launch-ready-inline-flags-");
		const projectDir = path.join(tempDir.path(), "project");
		const runtimeDir = path.join(tempDir.path(), "runtime");
		await fs.mkdir(projectDir);

		const previousTitle = process.title;
		const name = "inline-flag-ready";
		let pid: number | undefined;

		const firstClient = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: 5_000 });
		const firstBroker = startBroker(projectDir, runtimeDir);
		try {
			const started = await firstClient.request({
				op: "start",
				spec: {
					name,
					application: process.execPath,
					args: ["-e", 'console.log("Server READY"); setInterval(() => {}, 1_000);'],
					env: {},
					cwd: projectDir,
					pty: false,
					ready: { log: "(?i)server ready", timeoutMs: 10_000 },
					restart: "no",
					persist: true,
					detached: true,
				},
			});
			if (started.op !== "start") throw new Error(`unexpected result: ${started.op}`);
			expect(started.readyTimedOut).toBe(false);
			expect(started.daemon.state).toBe("ready");
			pid = started.daemon.pid;
		} finally {
			await firstClient.request({ op: "shutdown" }).catch(() => undefined);
			firstClient.close();
			await firstBroker;
		}

		// Recovery compiles the stored pattern again; a raw `new RegExp` there drops the record.
		const secondClient = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: 5_000 });
		const secondBroker = startBroker(projectDir, runtimeDir);
		try {
			const listed = await secondClient.request({ op: "list" });
			if (listed.op !== "list") throw new Error(`unexpected result: ${listed.op}`);
			expect(listed.daemons.find(daemon => daemon.name === name)).toMatchObject({ state: "ready", pid });
		} finally {
			await secondClient.request({ op: "stop", name, timeoutMs: 2_000 }).catch(() => undefined);
			await secondClient.request({ op: "shutdown" }).catch(() => undefined);
			secondClient.close();
			await secondBroker;
			const processRef = pid === undefined ? null : Process.fromPid(pid);
			if (processRef?.status() === "running") {
				await processRef.terminate({ group: true, gracefulMs: 0, timeoutMs: 2_000 });
			}
			process.title = previousTitle;
		}
	}, 20_000);
});
