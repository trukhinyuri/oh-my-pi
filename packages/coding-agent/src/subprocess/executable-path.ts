import { isCompiledBinary } from "@oh-my-pi/pi-utils/env";
import { isExecutable } from "@oh-my-pi/pi-utils/executable";
import { isFullyQualifiedPath, stripWindowsExtendedLengthPathPrefix } from "@oh-my-pi/pi-utils/path";
import { $which, WhichCachePolicy } from "@oh-my-pi/pi-utils/which";

/**
 * Resolve the current executable path, falling back to finding the binary on
 * PATH if the original physical path was unlinked on disk (e.g. Homebrew or a
 * package manager pruned the prior version directory during an in-flight
 * upgrade, leaving `process.execPath` pointing at a missing path).
 *
 * Kept in its own module on pi-utils subpaths: the `@oh-my-pi/pi-utils` root
 * re-exports the file lock, which loads the native addon at import time, and
 * worker entries that need this path (the JS eval runtime under the computer
 * worker) must start without the addon.
 */
export function resolveExecutablePath(): string {
	const executable = stripWindowsExtendedLengthPathPrefix(process.execPath);
	if (isCompiledBinary() && !isExecutable(executable)) {
		const argv0 = stripWindowsExtendedLengthPathPrefix(process.argv0);
		const isPath = argv0.includes("/") || argv0.includes("\\") || argv0.includes(":");
		const candidates = [
			// Prefer the original launcher when invoked with an absolute path
			isFullyQualifiedPath(argv0) ? argv0 : null,
			!isPath ? $which(argv0, { requireAbsolutePaths: true, cache: WhichCachePolicy.Bypass }) : null,
			// Generic fallback to finding "omp" on PATH
			$which("omp", { requireAbsolutePaths: true, cache: WhichCachePolicy.Bypass }),
		];
		for (const candidate of candidates) {
			if (candidate && isExecutable(candidate)) {
				return candidate;
			}
		}
	}
	return executable;
}
