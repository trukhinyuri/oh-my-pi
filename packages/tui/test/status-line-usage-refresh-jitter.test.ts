import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as piUtils from "@oh-my-pi/pi-utils";
import { StatusLineComponent, USAGE_REFRESH_JITTER_MS } from "../src/status-line/component";
import type { StatusLineHost, StatusLineSession } from "../src/status-line/host";
import type { StatusLineSettings } from "../src/status-line/types";
import { initTheme } from "../src/theme";

const SETTINGS: StatusLineSettings = { preset: "minimal", leftSegments: ["session_name"], rightSegments: [] };
const REFRESH_INTERVAL_MS = 5 * 60_000;

function createSession(): StatusLineSession {
	return {
		state: { messages: [], model: { provider: "anthropic", id: "claude-test" } },
		isFastModeEnabled: () => false,
		modelRegistry: { isUsingOAuth: () => true },
		sessionManager: {
			getSessionId: () => "usage-session",
			getSessionName: () => "Usage",
			getUsageStatistics: () => ({
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				orchestrationInput: 0,
				orchestrationOutput: 0,
				orchestrationCacheRead: 0,
				premiumRequests: 0,
				cost: 0,
			}),
		},
		getAsyncJobSnapshot: () => ({ running: [] }),
	} as unknown as StatusLineSession;
}

function createHost(fetches: number[]): StatusLineHost<StatusLineSession> {
	return {
		getSettings: () => SETTINGS,
		gitEnabled: () => false,
		codexResetFireworksEnabled: () => false,
		getSettingsRevision: () => 0,
		getSessionSettingsIdentity: () => null,
		getSessionSettingsRevision: () => 0,
		goalStatusInFooter: () => false,
		activeAccount: () => undefined,
		canFetchUsageReports: () => true,
		fetchUsageReports: () => {
			fetches.push(Date.now());
			return Promise.resolve([]);
		},
		calculateTokensPerSecond: () => null,
		limitMatchesActiveAccount: () => false,
		computeCompactionBoundaries: () => null,
		lookupPullRequest: () => Promise.resolve({ stdout: "", exitCode: 0 }),
		resolveActiveRepo: () => null,
	} as unknown as StatusLineHost<StatusLineSession>;
}

async function flush(): Promise<void> {
	for (let i = 0; i < 8; i++) await Promise.resolve();
}

describe("status line usage refresh jitter", () => {
	let component: StatusLineComponent | undefined;
	beforeAll(async () => {
		await initTheme();
	});
	afterEach(() => {
		component?.dispose();
		component = undefined;
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("derives a bounded per-process jitter", () => {
		expect(USAGE_REFRESH_JITTER_MS).toBe(Math.floor((process.pid % 37) * 800));
		expect(USAGE_REFRESH_JITTER_MS).toBeGreaterThanOrEqual(0);
		expect(USAGE_REFRESH_JITTER_MS).toBeLessThan(37 * 800);
	});

	it("spreads periodic refreshes by the process jitter outside the test runtime", async () => {
		// Outside bun test the jitter is live; a zero-jitter pid would make the
		// delay unobservable, so pin a non-zero value for this check.
		vi.spyOn(piUtils, "isBunTestRuntime").mockReturnValue(false);
		const jitterMs = USAGE_REFRESH_JITTER_MS;
		if (jitterMs === 0) return;
		vi.useFakeTimers();
		const fetches: number[] = [];
		component = new StatusLineComponent(createSession(), createHost(fetches));
		component.updateSettings(SETTINGS);

		// The first fetch starts at once: nothing is cached yet.
		component.refreshUsageInBackground();
		vi.advanceTimersByTime(0);
		await flush();
		expect(fetches).toHaveLength(1);

		// Inside the interval plus jitter nothing is scheduled, even past the bare 5 minutes.
		vi.advanceTimersByTime(REFRESH_INTERVAL_MS + jitterMs - 1);
		component.refreshUsageInBackground();
		vi.advanceTimersByTime(jitterMs);
		await flush();
		expect(fetches).toHaveLength(1);

		// Once the jittered interval has elapsed the refresh is armed, delayed by the jitter again.
		vi.advanceTimersByTime(1);
		component.refreshUsageInBackground();
		vi.advanceTimersByTime(jitterMs - 1);
		await flush();
		expect(fetches).toHaveLength(1);
		vi.advanceTimersByTime(1);
		await flush();
		expect(fetches).toHaveLength(2);
	});

	it("refreshes without jitter in the test runtime", async () => {
		vi.useFakeTimers();
		const fetches: number[] = [];
		component = new StatusLineComponent(createSession(), createHost(fetches));
		component.updateSettings(SETTINGS);

		component.refreshUsageInBackground();
		vi.advanceTimersByTime(0);
		await flush();
		expect(fetches).toHaveLength(1);

		vi.advanceTimersByTime(REFRESH_INTERVAL_MS);
		component.refreshUsageInBackground();
		vi.advanceTimersByTime(0);
		await flush();
		expect(fetches).toHaveLength(2);
	});
});
