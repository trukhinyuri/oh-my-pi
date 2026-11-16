import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type AuthAccountPolicies, AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/registry/oauth/types";
import type { UsageLimit, UsageProvider, UsageReport } from "@oh-my-pi/pi-ai/usage";

// Running sessions with a warm automatic pin whose sibling is about to strand
// weekly headroom at its reset. The clock advances in short steps so Anthropic
// pins stay warm (idle < 1 h); without drain eviction the session would keep
// draining the less urgent account.
//
// Drain urgency `u = headroom × windowDuration / timeUntilReset` on the shared
// weekly window (168 h): `u = (1 - weekUsed) × 168 / weekResetHours`. A warm
// automatic pin is re-ranked only while some account of the provider carries
// an account policy, so every scenario sets equal priorities unless it tests
// priority itself.

const MIN = 60_000;
const HOUR = 60 * MIN;
const WEEK = 7 * 24 * HOUR;

type Provider = "anthropic" | "openai-codex";

type WeekWindow = {
	used: number;
	/** Hours until the reset; `undefined` leaves the window unclocked, negative means it already passed. */
	resetHours?: number;
	/** Explicit `durationMs`; `null` omits it. */
	durationMs?: number | null;
	/** Omit every amount so the used fraction is unknown. */
	unmeasured?: boolean;
	/** Anthropic per-model tier row instead of the shared umbrella window. */
	tier?: "fable";
};

function limit(provider: Provider, windowId: "5h" | "7d", used: number, resetsAt: number | undefined): UsageLimit {
	return {
		// Codex's strategy finds its windows by the `primary`/`secondary` id suffix.
		id: `${provider}:${provider === "openai-codex" ? (windowId === "5h" ? "primary" : "secondary") : windowId}`,
		label: windowId,
		scope: { provider, windowId, shared: true },
		window: {
			id: windowId,
			label: windowId,
			durationMs: windowId === "5h" ? 5 * HOUR : WEEK,
			...(resetsAt === undefined ? {} : { resetsAt }),
		},
		amount: {
			unit: "percent",
			used: used * 100,
			limit: 100,
			remaining: 100 - used * 100,
			usedFraction: used,
			remainingFraction: 1 - used,
		},
		status: used >= 1 ? "exhausted" : used >= 0.9 ? "warning" : "ok",
	};
}

function weekLimit(provider: Provider, week: WeekWindow): UsageLimit {
	const resetsAt = week.resetHours === undefined ? undefined : Date.now() + week.resetHours * HOUR;
	const row = limit(provider, "7d", week.used, resetsAt);
	if (week.durationMs === null) delete row.window?.durationMs;
	else if (week.durationMs !== undefined && row.window) row.window.durationMs = week.durationMs;
	if (week.unmeasured) {
		row.amount = { unit: "percent" };
		row.status = undefined;
	}
	if (week.tier) {
		row.id = `${provider}:7d:${week.tier}`;
		row.scope = { provider, windowId: "7d", tier: week.tier };
	}
	return row;
}

let tempDir = "";
let store: SqliteAuthCredentialStore | null = null;
const usage = new Map<string, UsageReport>();
const base = Date.now();
let clock = 0;

/** Report for `accountId`: 5h window at `fiveUsed` plus the given weekly rows (none = 5h-only report). */
function setUsage(provider: Provider, accountId: string, fiveUsed: number, ...weeks: WeekWindow[]): void {
	const exhausted = fiveUsed >= 1 || weeks.some(week => week.used >= 1);
	usage.set(accountId, {
		provider,
		fetchedAt: Date.now(),
		limits: [limit(provider, "5h", fiveUsed, Date.now() + 3 * HOUR), ...weeks.map(week => weekLimit(provider, week))],
		metadata: {
			accountId,
			...(provider === "openai-codex" ? { allowed: !exhausted, limitReached: exhausted } : {}),
		},
	});
}

/** Shorthand: shared weekly window at `used`, resetting in `resetHours`. */
function week(used: number, resetHours: number): WeekWindow {
	return { used, resetHours };
}

async function setup(
	provider: Provider,
	policies: AuthAccountPolicies,
	accounts: string[],
	/** Accounts whose access token expires 20 min after setup (and whose refresh must then fail in preflight). */
	expiringAccounts: string[] = [],
): Promise<AuthStorage> {
	if (!store) throw new Error("test setup failed");
	const usageProvider: UsageProvider = {
		id: provider,
		async fetchUsage(params) {
			const id = params.credential.accountId;
			return id ? (usage.get(id) ?? null) : null;
		},
	};
	const auth = new AuthStorage(store, {
		usageProviderResolver: p => (p === provider ? usageProvider : undefined),
		accountPolicies: policies,
	});
	await auth.credentials.set(
		provider,
		accounts.map(accountId => {
			const credential: OAuthCredentials = {
				access: `access-${accountId}`,
				refresh: `refresh-${accountId}`,
				expires: expiringAccounts.includes(accountId) ? Date.now() + 20 * MIN : Date.now() + WEEK,
				accountId,
				email: `${accountId}@example.com`,
			};
			return { type: "oauth" as const, ...credential };
		}),
	);
	return auth;
}

async function next(
	auth: AuthStorage,
	provider: Provider,
	session: string,
	modelId?: string,
): Promise<string | undefined> {
	return (await auth.keys.get(provider, session, modelId === undefined ? undefined : { modelId }))?.replace(
		/^api-/,
		"",
	);
}

async function advance(auth: AuthStorage, provider: Provider, ms: number): Promise<void> {
	clock += ms;
	await auth.usage.invalidate(provider);
}

const equal = (provider: Provider): AuthAccountPolicies => [
	{ provider, account: { accountId: "a" }, priority: 10 },
	{ provider, account: { accountId: "b" }, priority: 10 },
];

/** Accounts whose token refresh fails transiently during preflight. */
const refreshFailures = new Set<string>();

beforeEach(async () => {
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-drain-eviction-"));
	store = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
	usage.clear();
	refreshFailures.clear();
	clock = 0;
	vi.spyOn(Date, "now").mockImplementation(() => base + clock);
	vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (provider, all) => {
		const credential = all[provider] as OAuthCredentials | undefined;
		if (credential?.accountId && refreshFailures.has(credential.accountId)) throw new Error("refresh timed out");
		return credential?.accountId ? { apiKey: `api-${credential.accountId}`, newCredentials: credential } : null;
	});
	vi.spyOn(oauthUtils, "refreshOAuthToken").mockImplementation(async (_provider, credential) => {
		const oauth = credential as OAuthCredentials | undefined;
		if (oauth?.accountId && refreshFailures.has(oauth.accountId)) throw new Error("refresh timed out");
		return { ...credential, expires: Date.now() + WEEK };
	});
});

afterEach(async () => {
	vi.restoreAllMocks();
	store?.close();
	store = null;
	await fs.rm(tempDir, { recursive: true, force: true });
});

describe("drain urgency eviction of a warm automatic pin", () => {
	const A = "anthropic" as const;

	/** Session S1 starts on A (the more urgent account at that moment) and the pin goes warm. */
	async function pinOnA(auth: AuthStorage, provider: Provider = A): Promise<void> {
		setUsage(provider, "a", 0.1, week(0.1, 168));
		setUsage(provider, "b", 0.1, week(0.5, 168));
		expect(await next(auth, provider, "S1")).toBe("a");
		await advance(auth, provider, 10 * MIN);
	}

	test("evicts the pin (u = 0.3) for a sibling that must drain at 1.5× nominal pace and resets first", async () => {
		const auth = await setup(A, equal(A), ["a", "b"]);
		await pinOnA(auth);
		setUsage(A, "a", 0.1, week(0.7, 168)); // u = 0.3
		setUsage(A, "b", 0.1, week(0.1, 100.8)); // u = 1.5, resets 67 h earlier
		expect(await next(auth, A, "S1")).toBe("b");
	});

	test("keeps the pin when the sibling's urgency is below 1", async () => {
		const auth = await setup(A, equal(A), ["a", "b"]);
		await pinOnA(auth);
		setUsage(A, "a", 0.1, week(0.7, 168)); // u = 0.3
		setUsage(A, "b", 0.1, week(0.5, 150)); // u = 0.56: ranks first and resets first, but can use its window at nominal pace
		expect(await next(auth, A, "S1")).toBe("a");
	});

	test("keeps the pin when the sibling's urgency is under twice the pin's (hysteresis)", async () => {
		const auth = await setup(A, equal(A), ["a", "b"]);
		await pinOnA(auth);
		setUsage(A, "a", 0.1, week(0.1, 168)); // u = 0.9
		setUsage(A, "b", 0.1, week(0.1, 100.8)); // u = 1.5 < 2 × 0.9
		expect(await next(auth, A, "S1")).toBe("a");
	});

	test("never moves an explicit pin", async () => {
		const auth = await setup(A, equal(A), ["a", "b"]);
		setUsage(A, "a", 0.1, week(0.7, 168));
		setUsage(A, "b", 0.1, week(0.1, 100.8));
		const pinned = auth.oauth.accounts(A).find(account => account.accountId === "a");
		if (!pinned) throw new Error("expected account a");
		expect(auth.sessions.pin(A, "S1", pinned.credentialId)).toBe(true);
		expect(await next(auth, A, "S1")).toBe("a");
		await advance(auth, A, 10 * MIN);
		expect(await next(auth, A, "S1")).toBe("a");
	});

	test("keeps the pin when the urgent sibling has lower priority", async () => {
		const policies: AuthAccountPolicies = [
			{ provider: A, account: { accountId: "a" }, priority: 10 },
			{ provider: A, account: { accountId: "b" }, priority: 5 },
		];
		const auth = await setup(A, policies, ["a", "b"]);
		await pinOnA(auth);
		setUsage(A, "a", 0.1, week(0.7, 168)); // u = 0.3
		setUsage(A, "b", 0.1, week(0.1, 100.8)); // u = 1.5
		expect(await next(auth, A, "S1")).toBe("a");
	});

	test("keeps the pin when the urgent sibling's 5h window is hot", async () => {
		const auth = await setup(A, equal(A), ["a", "b"]);
		await pinOnA(auth);
		setUsage(A, "a", 0.1, week(0.7, 168)); // u = 0.3
		setUsage(A, "b", 0.86, week(0.1, 100.8)); // u = 1.5 and outside the default 10% reserve, but 5h at 86% (hot ≥ 85%)
		expect(await next(auth, A, "S1")).toBe("a");
	});

	test("keeps the pin when the urgent sibling is inside its reserve", async () => {
		const policies: AuthAccountPolicies = [
			{ provider: A, account: { accountId: "a" }, priority: 10 },
			{ provider: A, account: { accountId: "b" }, priority: 10, reservePct: 15 },
		];
		const auth = await setup(A, policies, ["a", "b"]);
		await pinOnA(auth);
		setUsage(A, "a", 0.1, week(0.7, 168)); // u = 0.3
		setUsage(A, "b", 0.1, week(0.9, 10)); // u = 1.68, but 10% left is inside the 15% reserve
		expect(await next(auth, A, "S1")).toBe("a");
	});

	test("evicts a Codex pin, which never goes cold", async () => {
		const C = "openai-codex" as const;
		const auth = await setup(C, equal(C), ["a", "b"]);
		await pinOnA(auth, C);
		await advance(auth, C, 24 * HOUR);
		setUsage(C, "a", 0.1, week(0.7, 168)); // u = 0.3
		setUsage(C, "b", 0.1, week(0.1, 100.8)); // u = 1.5
		expect(await next(auth, C, "S1")).toBe("b");
	});

	describe("earliest deadline first", () => {
		test("evicts when the urgent sibling's window resets 10 h before the pin's", async () => {
			const auth = await setup(A, equal(A), ["a", "b"]);
			await pinOnA(auth);
			setUsage(A, "a", 0.1, week(0.7, 130)); // u ≈ 0.39
			setUsage(A, "b", 0.1, week(0.05, 120)); // u = 1.33 ≥ 2 × 0.39, resets 10 h earlier
			expect(await next(auth, A, "S1")).toBe("b");
		});

		test("keeps the pin when the sibling's window resets less than 1 h before the pin's", async () => {
			const auth = await setup(A, equal(A), ["a", "b"]);
			await pinOnA(auth);
			setUsage(A, "a", 0.1, week(0.7, 130)); // u ≈ 0.39
			setUsage(A, "b", 0.1, week(0.05, 129.5)); // u = 1.23, but only 30 min earlier
			expect(await next(auth, A, "S1")).toBe("a");
		});

		test("keeps the pin when both windows reset at the same time", async () => {
			const auth = await setup(A, equal(A), ["a", "b"]);
			await pinOnA(auth);
			setUsage(A, "a", 0.1, week(0.85, 144)); // u ≈ 0.18
			setUsage(A, "b", 0.1, week(0.01, 144)); // u ≈ 1.16: nothing the pin's own reset would not strand too
			expect(await next(auth, A, "S1")).toBe("a");
		});
	});

	describe("urgency is measured, never assumed", () => {
		const evictingPin = week(0.7, 168); // u = 0.3

		test("no eviction when the sibling reports only its 5h window", async () => {
			const auth = await setup(A, equal(A), ["a", "b"]);
			await pinOnA(auth);
			setUsage(A, "a", 0.1, evictingPin);
			setUsage(A, "b", 0.0);
			expect(await next(auth, A, "S1")).toBe("a");
		});

		test("no eviction when the pin reports only its 5h window and the sibling is untouched", async () => {
			const auth = await setup(A, equal(A), ["a", "b"]);
			await pinOnA(auth);
			setUsage(A, "a", 0.5);
			setUsage(A, "b", 0.0, week(0.0, 120)); // u = 1.4 on its own, but the pin's urgency is unknown
			expect(await next(auth, A, "S1")).toBe("a");
		});

		test("no eviction when the sibling's used fraction is unknown", async () => {
			const auth = await setup(A, equal(A), ["a", "b"]);
			await pinOnA(auth);
			setUsage(A, "a", 0.1, evictingPin);
			setUsage(A, "b", 0.1, { used: 0.05, resetHours: 120, unmeasured: true });
			expect(await next(auth, A, "S1")).toBe("a");
		});

		test("no eviction when the sibling's window has no reset clock (not started)", async () => {
			const auth = await setup(A, equal(A), ["a", "b"]);
			await pinOnA(auth);
			setUsage(A, "a", 0.1, evictingPin);
			setUsage(A, "b", 0.1, { used: 0.0 });
			expect(await next(auth, A, "S1")).toBe("a");
		});

		test("no eviction when the sibling's cached window already reset", async () => {
			const auth = await setup(A, equal(A), ["a", "b"]);
			await pinOnA(auth);
			setUsage(A, "a", 0.1, evictingPin);
			setUsage(A, "b", 0.1, week(0.9, -1 / 3600)); // 90% used, reset passed 1 s ago: stale, not u = 1008
			expect(await next(auth, A, "S1")).toBe("a");
		});

		test("no eviction when the sibling's window has no duration", async () => {
			const auth = await setup(A, equal(A), ["a", "b"]);
			await pinOnA(auth);
			setUsage(A, "a", 0.1, evictingPin);
			setUsage(A, "b", 0.1, { used: 0.05, resetHours: 120, durationMs: null });
			expect(await next(auth, A, "S1")).toBe("a");
		});
	});

	test("compares every model of a session on the shared weekly window: no flapping between Sonnet and Fable", async () => {
		const auth = await setup(A, equal(A), ["a", "b"]);
		// A: shared 7d 10% used (u = 2.52, resets in 60 h), Fable 7d 85% used (u = 0.25, resets in 100 h).
		// B: shared 7d 50% used (u = 1.12, resets in 75 h), Fable 7d 20% used (u = 1.68, resets in 80 h).
		// On per-model windows B would evict A on every Fable turn and A would evict B
		// on every Sonnet turn; on the shared window B never resets before A.
		setUsage(A, "a", 0.1, week(0.1, 60), { used: 0.85, resetHours: 100, tier: "fable" });
		setUsage(A, "b", 0.1, week(0.5, 75), { used: 0.2, resetHours: 80, tier: "fable" });
		const models = ["claude-sonnet-4-5", "claude-fable-5-1", "claude-sonnet-4-5", "claude-fable-5-1"];
		const served: Array<string | undefined> = [];
		for (const modelId of models) {
			served.push(await next(auth, A, "S-flap", modelId));
			await advance(auth, A, 10 * MIN);
		}
		let switches = 0;
		for (let step = 1; step < served.length; step += 1) {
			if (served[step] !== served[step - 1]) switches += 1;
		}
		expect(served[0]).toBe("a");
		expect(switches).toBeLessThanOrEqual(1);
		expect(switches).toBe(0);
	});

	test("evicts after preflight when the pre-preflight winner drops out and the next sibling is urgent", async () => {
		const policies: AuthAccountPolicies = [
			{ provider: A, account: { accountId: "a" }, priority: 10 },
			{ provider: A, account: { accountId: "b" }, priority: 15 },
			{ provider: A, account: { accountId: "c" }, priority: 10 },
		];
		const auth = await setup(A, policies, ["a", "b", "c"], ["b"]);
		// S1 starts on A: B's weekly window is spent and C is cooler than A.
		setUsage(A, "a", 0.1, week(0.1, 168));
		setUsage(A, "b", 0.1, week(1, 168));
		setUsage(A, "c", 0.1, week(0.5, 168));
		expect(await next(auth, A, "S1")).toBe("a");
		// 30 min later the pin is still warm, but B's access token has expired.
		await advance(auth, A, 30 * MIN);
		// B ranks first by priority but its u = 1.0 < 2 × 0.6 keeps the pin before
		// preflight; B's expired token fails to refresh, so C (u = 1.5) becomes the
		// ranked winner and must take the session.
		refreshFailures.add("b");
		setUsage(A, "a", 0.1, week(0.5, 140)); // u = 0.6
		setUsage(A, "b", 0.1, week(0.5, 84)); // u = 1.0
		setUsage(A, "c", 0.1, week(0.1, 100.8)); // u = 1.5
		expect(await next(auth, A, "S1")).toBe("c");
	});

	test("evicts onto the surviving sibling even when a definitive preflight failure disables an earlier row", async () => {
		const policies: AuthAccountPolicies = [
			{ provider: A, account: { accountId: "a" }, priority: 10 },
			{ provider: A, account: { accountId: "b" }, priority: 15 },
			{ provider: A, account: { accountId: "c" }, priority: 10 },
		];
		const auth = await setup(A, policies, ["a", "b", "c"], ["b"]);
		setUsage(A, "a", 0.1, week(0.1, 168));
		setUsage(A, "b", 0.1, week(1, 168));
		setUsage(A, "c", 0.1, week(0.5, 168));
		expect(await next(auth, A, "S1")).toBe("a");
		await advance(auth, A, 30 * MIN);
		// Definitive invalid_grant on b deletes row 1 from the pool during preflight,
		// shifting c from index 2 to index 1; c must still be rebound and chosen.
		vi.spyOn(oauthUtils, "refreshOAuthToken").mockImplementation(async (_provider, credential) => {
			const oauth = credential as OAuthCredentials | undefined;
			if (oauth?.accountId === "b") throw new Error('HTTP 400 invalid_grant {"error":"invalid_grant"}');
			return { ...credential, expires: Date.now() + WEEK };
		});
		setUsage(A, "a", 0.1, week(0.5, 140)); // u = 0.6
		setUsage(A, "b", 0.1, week(0.5, 84)); // u = 1.0
		setUsage(A, "c", 0.1, week(0.1, 100.8)); // u = 1.5
		expect(await next(auth, A, "S1")).toBe("c");
	});

	test("evaluates drain eviction against the model's listed accountIds when the pin is listed", async () => {
		const policies: AuthAccountPolicies = [
			{ provider: A, account: { accountId: "a" }, priority: 10 },
			{ provider: A, account: { accountId: "b" }, priority: 15 },
			{ provider: A, account: { accountId: "c" }, priority: 10 },
		];
		const auth = await setup(A, policies, ["a", "b", "c"]);
		const listed = ["a", "c"];
		setUsage(A, "a", 0.1, week(0.1, 168));
		setUsage(A, "b", 0.1, week(1, 168));
		setUsage(A, "c", 0.1, week(0.5, 168));
		expect((await auth.keys.get(A, "S-listed", { accountIds: listed }))?.replace(/^api-/, "")).toBe("a");
		await advance(auth, A, 10 * MIN);
		// Unlisted b is urgent (u = 2.0), but Pass 1 skips b and listed c (u = 0.8) is
		// not urgent enough to evict a (u = 0.6): a must keep serving instead of handing
		// the session to c.
		setUsage(A, "a", 0.1, week(0.5, 140)); // u = 0.6
		setUsage(A, "b", 0.1, week(0.2, 67.2)); // u = 2.0 (unlisted)
		setUsage(A, "c", 0.1, week(0.5, 105)); // u = 0.8 (listed, < 2 * 0.6)
		expect((await auth.keys.get(A, "S-listed", { accountIds: listed }))?.replace(/^api-/, "")).toBe("a");
		await advance(auth, A, 10 * MIN);
		// Now unlisted b is non-urgent (u = 1.0) while listed c is urgent (u = 1.5 >= 2 * 0.6):
		// unlisted b must not mask c's eviction of a.
		setUsage(A, "b", 0.1, week(0.5, 84)); // u = 1.0 (unlisted, higher priority)
		setUsage(A, "c", 0.1, week(0.1, 100.8)); // u = 1.5 (listed)
		expect((await auth.keys.get(A, "S-listed", { accountIds: listed }))?.replace(/^api-/, "")).toBe("c");
	});
});
