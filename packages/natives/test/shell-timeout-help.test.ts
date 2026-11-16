import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { executeShell } from "../native/index.js";

// `timeout --help` and `timeout --version` print usage or the version on
// stdout and exit 0, as GNU timeout does. The brush-era builtin parsed its
// arguments with clap's help flag off and a duration that takes hyphenated
// values, so either flag was read as the duration and reported a missing
// command with exit 125. As in `nohup`, only a leading flag is timeout's own:
// in `timeout 5 cmd --help` the flag still belongs to `cmd`.

let cwd: string;

beforeAll(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "natives-timeout-help-"));
});

afterAll(async () => {
	await fs.rm(cwd, { recursive: true, force: true });
});

async function run(command: string): Promise<{ exitCode: number | undefined; output: string }> {
	let output = "";
	const result = await executeShell({ command, cwd, timeoutMs: 30_000 }, (error, chunk) => {
		if (!error) output += chunk;
	});
	return { exitCode: result.exitCode, output };
}

describe("shell: timeout --help and --version", () => {
	it("prints usage on stdout and exits 0 for --help", async () => {
		if (process.platform === "win32") return;
		const { exitCode, output } = await run("timeout --help");
		expect(exitCode).toBe(0);
		expect(output).toContain("Usage: timeout");
		expect(output).toContain("--kill-after");
		// Nothing on stderr: usage goes to stdout.
		const stderrOnly = await run("timeout --help 2>&1 >/dev/null");
		expect(stderrOnly).toEqual({ exitCode: 0, output: "" });
	});

	it("prints one version line on stdout and exits 0 for --version", async () => {
		if (process.platform === "win32") return;
		const { exitCode, output } = await run("timeout --version");
		expect(exitCode).toBe(0);
		expect(output).toMatch(/^timeout \(pi[^)]*\) \d+\.\d+\.\d+\n$/);
		const stderrOnly = await run("timeout --version 2>&1 >/dev/null");
		expect(stderrOnly).toEqual({ exitCode: 0, output: "" });
	});

	it("leaves a --help after the duration to the command", async () => {
		if (process.platform === "win32") return;
		const { exitCode, output } = await run("timeout 5 sh -c 'echo \"$1\"' sh --help");
		expect(exitCode).toBe(0);
		expect(output).toBe("--help\n");
	});

	it("still reports a missing command with exit 125", async () => {
		if (process.platform === "win32") return;
		const { exitCode, output } = await run("timeout");
		expect(exitCode).toBe(125);
		expect(output).toContain("Try 'timeout --help' for more information.");
	});
});
