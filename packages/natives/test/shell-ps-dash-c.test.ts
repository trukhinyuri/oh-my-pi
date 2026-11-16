import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { executeShell } from "../native/index.js";

// `ps -C <name>` selects processes by command name, in each form procps
// accepts (comma or space separated lists, a repeated `-C`, the value
// attached to the flag). Field report: `ps -o pid,lstart,args -C omp` failed
// with "unsupported option '-C'", and in `ps -C omp | grep -c .` the error
// read as "no such process". The embedded `ps` builtin (crates/pi-builtins/
// src/ps.rs) answers `ps` even as `command ps`, so the host's procps is never
// reached.

let cwd: string;

beforeAll(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "natives-ps-dash-c-"));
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

/** PID → comm rows of `ps -o pid=,comm= <selection>` run inside the shell. */
function rows(output: string): Array<[string, string]> {
	return output
		.split("\n")
		.map(line => line.trim())
		.filter(line => line.length > 0)
		.map(line => {
			const [pid, ...comm] = line.split(/\s+/);
			return [pid, comm.join(" ")] as [string, string];
		});
}

describe("shell: ps -C selects processes by command name", () => {
	it("lists a background sleep by name in every procps form and nothing else", async () => {
		if (process.platform === "win32") return;
		// `/bin/sleep` is an external (obash's `sleep` is a builtin and `$!` of a
		// builtin job is not an OS pid). Every selection must list it and list
		// only `sleep` processes.
		const script = (selection: string) =>
			`/bin/sleep 30 & pid=$!; ps -o pid=,comm= ${selection}; rc=$?; kill $pid; wait $pid 2>/dev/null; echo "rc=$rc pid=$pid"`;
		for (const selection of [
			"-C sleep",
			"-C no-such-command,sleep",
			"-C 'no-such-command sleep'",
			"-C no-such-command -C sleep",
			"-Csleep",
		]) {
			const { exitCode, output } = await run(script(selection));
			expect([selection, exitCode]).toEqual([selection, 0]);
			const trailer = /rc=(\d+) pid=(\d+)\n$/.exec(output);
			expect([selection, trailer?.[1]]).toEqual([selection, "0"]);
			const pid = trailer?.[2];
			const listed = rows(output.slice(0, trailer?.index));
			expect([selection, listed.some(([p, comm]) => p === pid && comm === "sleep")]).toEqual([selection, true]);
			expect([selection, listed.every(([, comm]) => comm === "sleep")]).toEqual([selection, true]);
		}
	});

	it("adds -C to other selectors instead of narrowing them", async () => {
		if (process.platform === "win32") return;
		const { exitCode, output } = await run(
			'/bin/sleep 30 & pid=$!; ps -o pid= -C no-such-command -p $$; rc=$?; kill $pid; wait $pid 2>/dev/null; echo "rc=$rc self=$$"',
		);
		expect(exitCode).toBe(0);
		const trailer = /rc=(\d+) self=(\d+)\n$/.exec(output);
		expect(trailer?.[1]).toBe("0");
		expect(rows(output.slice(0, trailer?.index)).map(([pid]) => pid)).toContain(trailer?.[2] ?? "");
	});

	it("selects nothing for an unknown name and only whole command names", async () => {
		if (process.platform === "win32") return;
		const unknown = await run("ps -o pid= -C no-such-command; echo rc=$?");
		expect(unknown).toEqual({ exitCode: 0, output: "rc=1\n" });

		// `sleep` is shorter than the 15 bytes Linux keeps of a command name,
		// so a longer name that starts with it is another command.
		const { output } = await run(
			'/bin/sleep 30 & pid=$!; ps -o pid= -C sleepy; echo "rc=$?"; ps -o pid= -C slee; echo "rc=$?"; kill $pid; wait $pid 2>/dev/null; echo "pid=$pid"',
		);
		const pid = /pid=(\d+)\n$/.exec(output)?.[1];
		expect(pid).toBeDefined();
		expect(output).not.toContain(`${pid}\nrc=`);
	});

	it("rejects -C without a name and the BSD form", async () => {
		if (process.platform === "win32") return;
		const missing = await run("ps -C; echo rc=$?");
		expect(missing.exitCode).toBe(0);
		expect(missing.output).toContain("option '-C' requires an argument");
		expect(missing.output).toEndWith("rc=1\n");

		const empty = await run("ps -C ', '; echo rc=$?");
		expect(empty.output).toContain("-C must name at least one command");
		expect(empty.output).toEndWith("rc=1\n");

		// procps has no BSD `C` selector; only the dashed `-C` takes names.
		const bsd = await run("ps axC sleep; echo rc=$?");
		expect(bsd.output).toContain("unsupported option '-C'");
		expect(bsd.output).toEndWith("rc=1\n");
	});

	it("documents -C in ps --help", async () => {
		if (process.platform === "win32") return;
		const { exitCode, output } = await run("ps --help");
		expect(exitCode).toBe(0);
		expect(output).toContain("-C LIST");
		expect(output).toContain("select command names");
	});
});
