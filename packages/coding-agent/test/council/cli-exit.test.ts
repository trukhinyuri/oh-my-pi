/**
 * `omp council …` subprocesses end on their own: a finished subcommand exits even when something it used left a
 * handle behind, and an open, never-closed stdin pipe is not read by commands that do not need it.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const PKG = path.resolve(import.meta.dir, "../..");
const CLI = path.join(PKG, "src/cli.ts");

interface Finished {
	code: number | null;
	stdout: string;
	stderr: string;
	ms: number;
}

/** Runs a subprocess with stdin as a pipe that is never written to nor closed; kills it after `limitMs`. */
async function runWithOpenStdin(cmd: string[], limitMs: number): Promise<Finished> {
	const started = performance.now();
	const proc = Bun.spawn(cmd, { cwd: PKG, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
	// Real time on purpose: the property under test is that a separate OS process ends within a wall-clock bound.
	const killer = setTimeout(() => proc.kill("SIGKILL"), limitMs);
	const [code, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	clearTimeout(killer);
	proc.stdin.end();
	return { code, stdout, stderr, ms: performance.now() - started };
}

describe("council CLI exits", () => {
	let dir: string | undefined;

	afterEach(() => {
		if (dir) fs.rmSync(dir, { recursive: true, force: true });
		dir = undefined;
	});

	it("`omp council help` with an open stdin pipe exits at once", async () => {
		const run = await runWithOpenStdin(["bun", CLI, "council", "help"], 30_000);
		expect(run.code).toBe(0);
		expect(run.stdout).toContain("omp council");
		expect(run.ms).toBeLessThan(30_000);
	}, 40_000);

	it("a finished subcommand exits even when a handle is left behind", async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "council-cli-exit-"));
		const script = path.join(dir, "leaky.ts");
		fs.writeFileSync(
			script,
			[
				`import Council from ${JSON.stringify(path.join(PKG, "src/council/cli.ts"))};`,
				// What a provider keep-alive socket or an undisposed child does to the event loop.
				"setInterval(() => {}, 1_000);",
				`await new Council(["help"], { bin: "omp", version: "test", commands: new Map() }).run();`,
			].join("\n"),
		);
		const run = await runWithOpenStdin(["bun", script], 30_000);
		expect(run.code).toBe(0);
		expect(run.stdout).toContain("omp council");
		expect(run.ms).toBeLessThan(30_000);
	}, 40_000);

	it.skipIf(!fs.existsSync(path.join(os.homedir(), ".omp", "council")))(
		"`omp council chat <id> <message>` never waits on stdin",
		async () => {
			dir = fs.mkdtempSync(path.join(os.tmpdir(), "council-cli-chat-"));
			// The persona does not exist: the command fails right after the runtime starts, without a model call.
			const run = await runWithOpenStdin(
				["bun", CLI, "council", "chat", "no-such-persona", "привет", "--root", path.join(dir, "root")],
				90_000,
			);
			expect(run.code).not.toBeNull();
			expect(run.code).not.toBe(0);
			expect(run.stderr).not.toContain("piped stdin");
			expect(run.ms).toBeLessThan(90_000);
		},
		120_000,
	);
});
