import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	connectSharedWorker,
	type SharedWorkerControl,
	type SharedWorkerLaunch,
	type SharedWorkerPong,
	type SpawnedWorker,
} from "../src/subprocess/shared-worker";
import type { RefCountedWorkerHandle } from "../src/subprocess/worker-client";

const nativeUrl = new URL("../../natives/native/index.js", import.meta.url).href;
const serverScript = `
import { IpcServer } from ${JSON.stringify(nativeUrl)};
const [endpoint, tag] = process.argv.slice(1);
const server = await IpcServer.listen(endpoint, { framing: "lines" }, connection => {
	connection.start(line => {
		const request = JSON.parse(line);
		if (request.type === "ping") connection.send(JSON.stringify({ type: "pong", id: request.id, tag }));
		if (request.type === "shutdown") process.exit(0);
	}, () => {});
});
await new Promise(() => {});
`;

test("different builds coexist while many clients of one build reuse its worker", async () => {
	const runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-worker-versions-"));
	const workers: SpawnedWorker[] = [];
	const connections: RefCountedWorkerHandle<SharedWorkerControl, SharedWorkerPong>[] = [];
	const launch = (tag: string): SharedWorkerLaunch => ({
		label: `fixture ${tag}`,
		tag,
		async spawn(endpoint, logPath) {
			const proc = Bun.spawn([process.execPath, "-e", serverScript, endpoint, tag], {
				stdout: Bun.file(logPath),
				stderr: Bun.file(logPath),
			});
			const worker = { proc, logPath };
			workers.push(worker);
			return worker;
		},
	});
	try {
		for (const tag of ["release-a", "release-b", "release-a", "release-b"]) {
			connections.push(await connectSharedWorker(launch(tag), runtimeDir, "same-model"));
		}
		expect(workers).toHaveLength(2);
		for (const worker of workers) expect(worker.proc.exitCode).toBeNull();
		const peers = await Promise.all(
			Array.from({ length: 16 }, () =>
				connectSharedWorker<SharedWorkerControl, SharedWorkerPong>(launch("release-a"), runtimeDir, "same-model"),
			),
		);
		connections.push(...peers);
		expect(workers).toHaveLength(2);
		await Promise.all(
			connections.map(async (connection, index) => {
				const response = Promise.withResolvers<SharedWorkerPong>();
				const unsubscribe = connection.onMessage(message => response.resolve(message));
				connection.send({ type: "ping", id: String(index) });
				try {
					const message = await response.promise;
					expect(message.id).toBe(String(index));
					expect(message.tag).toBe(index === 1 || index === 3 ? "release-b" : "release-a");
				} finally {
					unsubscribe();
				}
			}),
		);
	} finally {
		await Promise.all(connections.map(connection => connection.terminate()));
		for (const worker of workers) worker.proc.kill();
		await Promise.all(workers.map(worker => worker.proc.exited));
		await fs.rm(runtimeDir, { recursive: true, force: true });
	}
}, 30_000);
