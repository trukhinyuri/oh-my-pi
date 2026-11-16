/**
 * Environment a test child needs to run this checkout's source under `process.execPath`.
 *
 * Children run as `process.execPath <script>` (or `--eval`). When `bun` is a shim that
 * re-enters a compiled omp with `BUN_BE_BUN=1`, `process.execPath` is that omp binary,
 * and a child spawned with a minimal environment drops the flag: it then runs the
 * installed omp CLI instead of the script (treating the script path as a prompt, or
 * rejecting `--eval` as an unknown flag). A real Bun runtime ignores the variable.
 */
export const CHILD_RUNTIME_ENV = { BUN_BE_BUN: "1" } as const;
