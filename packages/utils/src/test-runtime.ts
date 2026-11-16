const BUN_TEST_ENTRY_PATTERN = /[._](?:test|spec)\.[cm]?[jt]sx?$/;

/** True when the process is an explicitly marked test child or Bun is running a test entrypoint. */
export function isBunTestRuntime(): boolean {
	if (Bun.env.PI_TEST_RUNTIME === "1") return true;
	const hasTestEnvironment = Bun.env.BUN_ENV === "test" || Bun.env.NODE_ENV === "test";
	return hasTestEnvironment && BUN_TEST_ENTRY_PATTERN.test(Bun.main);
}

/**
 * True in the `bun test` process itself: a test runtime whose entrypoint is a
 * test file. Processes the tests spawn (CLI runs, probes) are not runners even
 * when they inherit `PI_TEST_RUNTIME=1`.
 */
export function isBunTestRunner(): boolean {
	return isBunTestRuntime() && BUN_TEST_ENTRY_PATTERN.test(Bun.main);
}
