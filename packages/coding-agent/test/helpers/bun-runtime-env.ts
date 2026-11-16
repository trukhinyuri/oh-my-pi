/**
 * `BUN_BE_BUN=1` makes any `bun build --compile` executable act as the Bun CLI
 * instead of running its embedded entry. The test runtime itself may be such an
 * executable: when `bun` on PATH is a compiled omp build launched through a
 * `BUN_BE_BUN=1` shim, `process.execPath` is that build and the variable is in
 * every inherited environment.
 */

/**
 * Add to a hand-built child environment whose command is `process.execPath`
 * used as the Bun runtime (`process.execPath <script>`, `-e`, `build`, …).
 * A stock Bun ignores it; a compiled build serving as the runtime needs it, or
 * it starts its own CLI with the script path as a prompt.
 */
export { CHILD_RUNTIME_ENV as BUN_RUNTIME_ENV } from "./child-runtime";

/**
 * Environment for running an executable a test compiled with
 * `bun build --compile`: the inherited environment without `BUN_BE_BUN`, which
 * would make the executable print Bun's usage instead of running its entry.
 */
export function compiledExecutableEnv(env: Record<string, string | undefined> = process.env): Record<string, string> {
	const result: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) {
		if (key !== "BUN_BE_BUN" && value !== undefined) result[key] = value;
	}
	return result;
}
