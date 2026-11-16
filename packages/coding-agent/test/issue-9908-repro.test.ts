/**
 * Regression for https://github.com/can1357/oh-my-pi/issues/9908
 *
 * Every omp process used to spawn its own `__omp_worker_mnemopi_embed` child
 * and keep the embedding model resident for the whole process lifetime
 * (0.8–1.6 GB per session). Embeddings now go through one machine-shared
 * server per (model, cache dir) that exits once idle. This test spawns the
 * real server through the CLI entry; it only pings, so no model is loaded.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ipcEndpoint } from "@oh-my-pi/pi-natives";
import {
	mnemopiEmbedLaunch,
	mnemopiEmbedServerName,
	MnemopiEmbedClient,
} from "@oh-my-pi/pi-coding-agent/mnemopi/embed-client";
import {
	MNEMOPI_EMBED_IDLE_MS_ENV,
	type MnemopiEmbedServerRequest,
	type MnemopiEmbedServerResponse,
	type MnemopiEmbedWorkerInbound,
	type MnemopiEmbedWorkerOutbound,
} from "@oh-my-pi/pi-coding-agent/mnemopi/embed-protocol";
import { getFastembedCacheDir } from "@oh-my-pi/pi-utils";
import {
	connectSharedWorker,
	sharedWorkerName,
	type SharedWorkerLaunch,
	type SpawnedWorker,
} from "@oh-my-pi/pi-coding-agent/subprocess/shared-worker";

const MODEL = "fast-bge-small-en-v1.5";

describe("issue #9908 — one embedding server per model, freed once idle", () => {
	it("serves every client from a single server process that exits after the idle window", async () => {
		const runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-embed-9908-"));
		const cacheDir = path.join(runtimeDir, "cache");
		const spawned: SpawnedWorker[] = [];
		const base = mnemopiEmbedLaunch(MODEL, cacheDir, { [MNEMOPI_EMBED_IDLE_MS_ENV]: "2000" });
		const launch: SharedWorkerLaunch = {
			...base,
			async spawn(endpoint, logPath) {
				const worker = await base.spawn(endpoint, logPath);
				spawned.push(worker);
				return worker;
			},
		};
		const name = mnemopiEmbedServerName(MODEL, cacheDir);
		try {
			const sessionA = await connectSharedWorker<MnemopiEmbedServerRequest, MnemopiEmbedServerResponse>(
				launch,
				runtimeDir,
				name,
			);
			const sessionB = await connectSharedWorker<MnemopiEmbedServerRequest, MnemopiEmbedServerResponse>(
				launch,
				runtimeDir,
				name,
			);
			expect(spawned).toHaveLength(1);

			await sessionA.terminate();
			await sessionB.terminate();
			const server = spawned[0]!;
			// Spawned detached and unref'd; hold the loop while awaiting its idle exit.
			server.proc.ref();
			expect(await server.proc.exited).toBe(0);
			if (process.platform !== "win32") {
				await expect(fs.stat(ipcEndpoint(runtimeDir, sharedWorkerName(name, launch.tag)))).rejects.toMatchObject({
					code: "ENOENT",
				});
			}
		} finally {
			for (const worker of spawned) worker.proc.kill();
			await fs.rm(runtimeDir, { recursive: true, force: true });
		}
	}, 30_000);

	it("shares one worker between omitted and explicit default cache dirs", async () => {
		const cacheDirs: (string | undefined)[] = [];
		let spawns = 0;
		const client = new MnemopiEmbedClient(() => {
			spawns += 1;
			let handler: ((message: MnemopiEmbedWorkerOutbound) => void) | undefined;
			return {
				send(message: MnemopiEmbedWorkerInbound) {
					if (message.type !== "ping") cacheDirs.push(message.cacheDir);
					queueMicrotask(() => {
						if (message.type === "init") handler?.({ type: "ready", id: message.id });
						else if (message.type === "embed") handler?.({ type: "vectors", id: message.id, vectors: [[0]] });
					});
				},
				onMessage(next) {
					handler = next;
					return () => {
						if (handler === next) handler = undefined;
					};
				},
				onError() {
					return () => {};
				},
				ref() {},
				unref() {},
				async terminate() {
					handler = undefined;
				},
			};
		});
		try {
			const model = "fast-bge-small-en-v1.5";
			const defaultCacheDir = getFastembedCacheDir();
			expect(await client.load(model, undefined)).toBeUndefined();
			expect(await client.load(model, defaultCacheDir)).toBeUndefined();
			await client.embed(model, undefined, ["omitted"], undefined);
			await client.embed(model, defaultCacheDir, ["explicit"], undefined);
			expect(spawns).toBe(1);
			expect(cacheDirs).toEqual(Array(4).fill(path.resolve(defaultCacheDir)));
		} finally {
			await client.terminate();
		}
	});
});
