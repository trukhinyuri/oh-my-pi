/**
 * Capacity-aware routing barrel and periodic live catalog refresh timer.
 */
import { isMainThread } from "node:worker_threads";
import type { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";
import { cfgRoutingCatalogRefreshMinutes, cfgRoutingEnabled } from "./settings";

export * from "./capacity";
export * from "./quality-index";
export * from "./router";
export * from "./settings";

/**
 * Start an `unref`'d periodic timer in main processes (never in worker threads
 * or subagent sessions) that triggers `modelRegistry.refreshInBackground("online-if-uncached")`
 * every `routing.catalogRefreshMinutes` (default 30, 0 disables).
 *
 * Re-reads `routing.catalogRefreshMinutes` on live config reload.
 */
export function startLiveCatalogRefreshTimer(
	modelRegistry: Pick<ModelRegistry, "refreshInBackground">,
	settings: Settings,
	options?: { allowInWorkerThread?: boolean },
): () => void {
	if (!isMainThread && !options?.allowInWorkerThread) {
		return () => {};
	}
	let timer: NodeJS.Timeout | undefined;
	let disposed = false;

	const clearTimer = () => {
		if (timer !== undefined) {
			clearInterval(timer);
			timer = undefined;
		}
	};

	const schedule = () => {
		clearTimer();
		if (disposed) return;
		if (!cfgRoutingEnabled.get(settings)) {
			return;
		}
		const minutes = cfgRoutingCatalogRefreshMinutes.get(settings);
		if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) {
			return;
		}
		const intervalMs = Math.max(1_000, Math.round(minutes * 60 * 1000));
		timer = setInterval(() => {
			if (disposed) return;
			if (!cfgRoutingEnabled.get(settings)) {
				clearTimer();
				return;
			}
			const currentMinutes = cfgRoutingCatalogRefreshMinutes.get(settings);
			if (typeof currentMinutes !== "number" || !Number.isFinite(currentMinutes) || currentMinutes <= 0) {
				clearTimer();
				return;
			}
			modelRegistry.refreshInBackground("online-if-uncached");
		}, intervalMs);
		timer.unref?.();
	};

	schedule();
	const unlistenMinutes = cfgRoutingCatalogRefreshMinutes.listen(settings, () => {
		schedule();
	});
	const unlistenEnabled = cfgRoutingEnabled.listen(settings, () => {
		schedule();
	});

	return () => {
		disposed = true;
		clearTimer();
		unlistenMinutes();
		unlistenEnabled();
	};
}
