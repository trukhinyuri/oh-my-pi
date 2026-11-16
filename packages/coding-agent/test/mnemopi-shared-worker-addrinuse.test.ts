/**
 * Regression test for cold-start EADDRINUSE race in connectSharedWorker.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { mnemopiEmbedLaunch, mnemopiEmbedServerName } from "@oh-my-pi/pi-coding-agent/mnemopi/embed-client";
import type {
	MnemopiEmbedServerRequest,
	MnemopiEmbedServerResponse,
} from "@oh-my-pi/pi-coding-agent/mnemopi/embed-protocol";
import {
	connectSharedWorker,
	type SharedWorkerLaunch,
	type SpawnedWorker,
	spawnDetached,
	sharedWorkerTag,
} from "@oh-my-pi/pi-coding-agent/subprocess/shared-worker";
import type { RefCountedWorkerHandle } from "@oh-my-pi/pi-coding-agent/subprocess/worker-client";

const MODEL = "fast-bge-small-en-v1.5";

async function ping(session: RefCountedWorkerHandle<MnemopiEmbedServerRequest, MnemopiEmbedServerResponse>) {
	const response = Promise.withResolvers<MnemopiEmbedServerResponse>();
	const unsubscribe = session.onMessage(message => {
		if (message.type === "pong" && message.id === "client") response.resolve(message);
	});
	try {
		session.send({ type: "ping", id: "client" });
		expect((await response.promise).type).toBe("pong");
	} finally {
		unsubscribe();
	}
}

/** Resolve once a detached server prints its banner, i.e. it is bound and listening. */
async function waitForBanner(worker: SpawnedWorker): Promise<void> {
	const deadline = Date.now() + 20_000;
	while (!(await Bun.file(worker.logPath).text()).includes(" listening on ")) {
		if (worker.proc.exitCode !== null || Date.now() > deadline) {
			throw new Error(`server did not start: ${await Bun.file(worker.logPath).text()}`);
		}
		await Bun.sleep(20);
	}
}

describe("connectSharedWorker EADDRINUSE cold-start race", () => {
	// SIGSTOP/SIGCONT stand in for a winner that is bound but not yet answering; Windows has neither.
	it.skipIf(process.platform === "win32")(
		"adopts the winner when a racing cold start's server exits with EADDRINUSE before the winner answers",
		async () => {
			const runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-embed-cold-race-"));
			const cacheDir = path.join(runtimeDir, "cache");
			const spawned: SpawnedWorker[] = [];
			// The losing server logs a fatal EADDRINUSE; keep it out of the developer's ~/.omp/logs.
			const base = mnemopiEmbedLaunch(MODEL, cacheDir, { HOME: runtimeDir });
			const winnerStalled = Promise.withResolvers<SpawnedWorker>();
			let starts = 0;
			const launch: SharedWorkerLaunch = {
				...base,
				async spawn(endpoint, logPath) {
					if (starts++ === 0) {
						const winner = await base.spawn(endpoint, logPath);
						spawned.push(winner);
						await waitForBanner(winner);
						winner.proc.kill("SIGSTOP");
						winnerStalled.resolve(winner);
						return winner;
					}
					// The other cold start's server now finds a live listener and exits with EADDRINUSE.
					const winner = await winnerStalled.promise;
					const loser = await base.spawn(endpoint, logPath);
					spawned.push(loser);
					void loser.proc.exited.then(async () => {
						// Real delay: resume the winner only after any probe in flight when the loser
						// exited has timed out, so its parent sees the exit before the winner answers.
						await Bun.sleep(4_500);
						winner.proc.kill("SIGCONT");
					});
					return loser;
				},
			};
			const name = mnemopiEmbedServerName(MODEL, cacheDir);
			try {
				const [sessionA, sessionB] = await Promise.all([
					connectSharedWorker<MnemopiEmbedServerRequest, MnemopiEmbedServerResponse>(launch, runtimeDir, name),
					connectSharedWorker<MnemopiEmbedServerRequest, MnemopiEmbedServerResponse>(launch, runtimeDir, name),
				]);
				await Promise.all([ping(sessionA), ping(sessionB)]);
				const [winner, loser] = spawned;
				expect(loser!.proc.exitCode).toBe(1);
				expect(winner!.proc.exitCode).toBeNull();
				await Promise.all([sessionA.terminate(), sessionB.terminate()]);
			} finally {
				for (const worker of spawned) {
					worker.proc.kill("SIGCONT");
					worker.proc.kill();
				}
				await fs.rm(runtimeDir, { recursive: true, force: true });
			}
		},
		30_000,
	);

	it("preserves prior crash diagnostics in logPath by opening detached worker logs in append mode", async () => {
		const runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-embed-append-log-"));
		const logPath = path.join(runtimeDir, "worker.log");
		try {
			await fs.writeFile(logPath, "prior crash line\n", "utf8");
			const spawned = spawnDetached(
				[process.execPath, "-e", 'console.error("second boot line")'],
				undefined,
				{ BUN_BE_BUN: "1" },
				logPath,
			);
			spawned.proc.ref();
			await spawned.proc.exited;
			const logText = await fs.readFile(logPath, "utf8");
			expect(logText).toContain("prior crash line");
			expect(logText).toContain("second boot line");
		} finally {
			await fs.rm(runtimeDir, { recursive: true, force: true });
		}
	});

	it("uses explicit protocol identity for mnemopiEmbedLaunch without binary inode drift", () => {
		const launch = mnemopiEmbedLaunch(MODEL, "/tmp/cache");
		expect(launch.tag).toBe("mnemopi-embed-v1");
		expect(sharedWorkerTag(launch.tag)).toBe("mnemopi-embed-v1");
	});
});
