/**
 * Sandboxed computation for V (I15) and for compiled arguments (I4): Python 3 under bubblewrap with
 * a read-only root, an empty tmpfs home and /tmp, no network and a wall-clock deadline. The only tool
 * a verdict session has.
 */
import * as os from "node:os";
import { type } from "@oh-my-pi/omptype";
import type { CustomTool } from "../../extensibility/custom-tools/types";

export interface ComputeResult {
	id: string;
	code: string;
	exitCode: number;
	stdout: string;
	stderr: string;
	timedOut: boolean;
}

const MAX_OUTPUT = 16_000;

function clip(text: string): string {
	return text.length > MAX_OUTPUT ? `${text.slice(0, MAX_OUTPUT)}\n… (truncated)` : text;
}

export async function runSandboxedPython(
	code: string,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<Omit<ComputeResult, "id">> {
	const home = os.homedir();
	const proc = Bun.spawn(
		[
			"bwrap",
			"--ro-bind",
			"/",
			"/",
			"--tmpfs",
			home,
			"--tmpfs",
			"/tmp",
			"--dev",
			"/dev",
			"--proc",
			"/proc",
			"--unshare-all",
			"--die-with-parent",
			"--new-session",
			"--chdir",
			"/tmp",
			"/usr/bin/python3",
			"-I",
			"-c",
			code,
		],
		{ stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" } },
	);
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		proc.kill("SIGKILL");
	}, timeoutMs);
	const onAbort = () => proc.kill("SIGKILL");
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		return { code, exitCode, stdout: clip(stdout), stderr: clip(stderr), timedOut };
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
	}
}

const computeSchema = type({
	python: type("string").describe("self-contained Python 3 program; print the computed values"),
	purpose: type("string").describe("what the computation checks, one line"),
});

export const COMPUTE_TOOL_NAME = "council_compute";

/**
 * The verdict session's only tool; every run is recorded so `checksRun` reflects real executions.
 * A `CustomTool` (session `customTools` call shape: id, params, onUpdate, ctx, signal).
 */
export function createComputeTool(
	timeoutMs: number,
	record: (result: ComputeResult & { purpose: string }) => void,
): CustomTool<typeof computeSchema, { exitCode: number }> {
	return {
		name: COMPUTE_TOOL_NAME,
		label: "Council compute",
		description:
			"Run a self-contained Python 3 program (sympy, z3, numpy, mpmath available) in a sandbox without network or files. Use it for every number, rate, date or logical step you rely on.",
		parameters: computeSchema,
		approval: "read",
		strict: true,
		async execute(toolCallId, params, _onUpdate, _ctx, signal) {
			const result = await runSandboxedPython(params.python, timeoutMs, signal);
			record({ ...result, id: toolCallId, purpose: params.purpose });
			const text = [
				`exit: ${result.timedOut ? "timeout" : result.exitCode}`,
				result.stdout ? `stdout:\n${result.stdout}` : "stdout: (empty)",
				result.stderr ? `stderr:\n${result.stderr}` : "",
			]
				.filter(Boolean)
				.join("\n");
			return { content: [{ type: "text", text }], details: { exitCode: result.exitCode } };
		},
	};
}
