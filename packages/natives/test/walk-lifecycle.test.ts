import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

// A pinned addon makes before/after checks independent of workspace loader caches.
const addonPath = process.env.OMP_TEST_NATIVE_ADDON ?? path.join(import.meta.dir, "../native/index.js");

// Run alone: the N-API Tokio runtime and allocator are process-global. Native
// deadlines use Tokio's real clock, which Bun fake timers cannot advance.
// A single worker exposes starvation of that clock by synchronous traversal.
describe.skipIf(process.platform !== "linux")("native walk lifecycle", () => {
	it("repeated cancelled and completed walks release directory handles", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "native-walk-lifecycle-"));
		try {
			for (let dir = 0; dir < 1024; dir++) {
				const directory = path.join(root, `d${dir}`);
				await fs.mkdir(directory);
				await Promise.all(
					Array.from({ length: 32 }, (_, file) => fs.writeFile(path.join(directory, `f${file}`), "")),
				);
			}
			const script = `
import * as fs from "node:fs";
const { glob, __ompInstallTokioRuntime } = require(${JSON.stringify(addonPath)});
__ompInstallTokioRuntime?.();
const root = ${JSON.stringify(root)};
await glob({ path: root, pattern: "d0/*", timeoutMs: 5000 });
const before = fs.readdirSync("/proc/self/fd").length;
let cancelled = 0;
for (let iteration = 0; iteration < 24; iteration++) {
  try {
    await glob({ path: root, pattern: "**/never-present", timeoutMs: 1 });
  } catch (error) {
    if (!String(error).includes("Aborted: Timeout")) throw error;
    cancelled++;
  }
  const result = await glob({ path: root, pattern: "d0/*", timeoutMs: 5000 });
  if (result.matches.length !== 32) throw new Error("completed walk lost entries");
}
Bun.gc(true);
console.log(JSON.stringify({ before, after: fs.readdirSync("/proc/self/fd").length, cancelled }));
`;
			const child = Bun.spawn([process.execPath, "-e", script], {
				env: { ...process.env, TOKIO_WORKER_THREADS: "1" },
				stdout: "pipe",
				stderr: "pipe",
				timeout: 15_000,
			});
			const [stdout, stderr, code] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			expect(code, stderr).toBe(0);
			const result = JSON.parse(stdout.trim());
			expect(result.cancelled).toBe(24);
			expect(result.after).toBeLessThanOrEqual(result.before + 2);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);
});
