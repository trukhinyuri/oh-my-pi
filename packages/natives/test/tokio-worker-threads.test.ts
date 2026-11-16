/**
 * Every process that loads the addon gets the Tokio runtime napi-rs hands to
 * async exports. Off Windows that runtime used to be napi-rs's default — one
 * async worker per CPU — although those workers only drive I/O futures and
 * glue (grep/glob bodies run on Tokio's blocking pool and on Rayon), so a
 * 20-core host carried 20 idle `tokio-rt-worker` threads in the agent and in
 * every worker process it spawned. The loader now installs a runtime capped at
 * four async workers; an explicit `TOKIO_WORKER_THREADS` still sizes it.
 *
 * Counted in a fresh process: the runtime is process-global, and the thread
 * count is what a user sees in `/proc/<pid>/task`.
 */
import { describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";

const indexUrl = new URL("../native/index.js", import.meta.url).href;

// Tokio names async workers and blocking-pool threads alike `tokio-rt-worker`,
// so the probe runs one `grep` (which forces the runtime and offloads its body
// to exactly one blocking thread) and the tests compare counts between runs
// rather than assuming the blocking-pool size.
const script = `
import * as fs from "node:fs";
import { grep } from ${JSON.stringify(indexUrl)};
await grep({ pattern: "TOKIO_WORKER_THREADS", path: ${JSON.stringify(path.join(import.meta.dir, ".."))} });
const countTokioThreads = () => fs.readdirSync("/proc/self/task").filter(tid => {
	try {
		return fs.readFileSync(\`/proc/self/task/\${tid}/comm\`, "utf8").trim() === "tokio-rt-worker";
	} catch {
		return false;
	}
}).length;
// Thread names are assigned by the new workers, after thread creation.
// Wait for startup before observing names instead of racing the loader.
await Bun.sleep(50);
let count = countTokioThreads();
let stable = 0;
for (let attempt = 0; attempt < 20 && stable < 3; attempt++) {
	await Bun.sleep(10);
	const next = countTokioThreads();
	stable = next === count ? stable + 1 : 0;
	count = next;
}
process.stdout.write(String(count));
`;

function tokioThreadsWith(tokioWorkerThreads: string | undefined): number {
	const env: Record<string, string | undefined> = { ...process.env, TOKIO_WORKER_THREADS: tokioWorkerThreads };
	if (tokioWorkerThreads === undefined) delete env.TOKIO_WORKER_THREADS;
	const child = Bun.spawnSync([process.execPath, "-e", script], { env, stdout: "pipe", stderr: "pipe" });
	if (child.exitCode !== 0) throw new Error(`probe exited ${child.exitCode}: ${child.stderr.toString()}`);
	return Number(child.stdout.toString());
}

describe.skipIf(process.platform !== "linux")("native Tokio worker budget", () => {
	it("runs at most four async workers by default instead of one per CPU", () => {
		const capped = String(Math.min(4, os.availableParallelism()));
		expect(tokioThreadsWith(undefined)).toBe(tokioThreadsWith(capped));
	});

	it("sizes the runtime from an explicit TOKIO_WORKER_THREADS, above or below the default cap", () => {
		expect(tokioThreadsWith("6") - tokioThreadsWith("1")).toBe(5);
	});
});
