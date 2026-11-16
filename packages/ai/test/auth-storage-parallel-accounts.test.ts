import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import { registerOAuthProvider, unregisterOAuthProviders } from "@oh-my-pi/pi-ai/registry/oauth";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/registry/oauth/types";
import type { UsageLimit, UsageProvider, UsageReport } from "@oh-my-pi/pi-ai/usage";
import { removeWithRetries } from "../../utils/src/temp";

const OAUTH_PROVIDER = "unit-parallel-oauth";
const API_KEY_PROVIDER = "unit-parallel-keys";
const SOURCE = "auth-storage-parallel-accounts-test";

function farExpiry(): number {
	return Date.now() + 60 * 60_000;
}

function usageLimitError(): Error & { status: number } {
	return Object.assign(new Error("You have hit your usage limit. Try again in ~158 min."), { status: 429 });
}

/** No usage endpoint and no ranking strategy: selection must not touch the network. */
const offline = {
	usageProviderResolver: () => undefined,
	rankingStrategyResolver: () => undefined,
	loadBalance: { enabled: true },
};

function counts(keys: Array<string | undefined>): Map<string, number> {
	const result = new Map<string, number>();
	for (const key of keys) {
		if (key === undefined) throw new Error("expected a key");
		result.set(key, (result.get(key) ?? 0) + 1);
	}
	return result;
}

describe("parallel sessions spread across a provider's accounts", () => {
	let tempDir = "";
	let dbPath = "";
	const stores: SqliteAuthCredentialStore[] = [];
	const storages: AuthStorage[] = [];

	async function openStorage(options: ConstructorParameters<typeof AuthStorage>[1] = {}): Promise<AuthStorage> {
		const store = await SqliteAuthCredentialStore.open(dbPath);
		stores.push(store);
		const storage = new AuthStorage(store, { ...offline, ...options });
		storages.push(storage);
		return storage;
	}

	async function seedOAuth(storage: AuthStorage, count: number): Promise<void> {
		await storage.credentials.set(
			OAUTH_PROVIDER,
			Array.from({ length: count }, (_, index) => ({
				type: "oauth" as const,
				access: `access-${index}`,
				refresh: `refresh-${index}`,
				expires: farExpiry(),
				accountId: `account-${index}`,
				email: `user-${index}@example.com`,
			})),
		);
	}

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ai-parallel-accounts-"));
		dbPath = path.join(tempDir, "agent.db");
		registerOAuthProvider({
			id: OAUTH_PROVIDER,
			name: "Parallel Unit",
			sourceId: SOURCE,
			async login() {
				return { access: "login", refresh: "login", expires: farExpiry() };
			},
			async refreshToken(credentials) {
				return { ...credentials, expires: farExpiry() };
			},
			getApiKey(credentials) {
				return credentials.access;
			},
		});
	});

	afterEach(async () => {
		unregisterOAuthProviders(SOURCE);
		for (const storage of storages.splice(0)) storage.close();
		stores.splice(0);
		await removeWithRetries(tempDir);
	});

	test("N concurrent sessions over N OAuth accounts land on N distinct accounts", async () => {
		const storage = await openStorage();
		await seedOAuth(storage, 8);
		const keys = await Promise.all(
			Array.from({ length: 8 }, (_, index) => storage.keys.get(OAUTH_PROVIDER, `subagent-${index}`)),
		);
		expect(new Set(keys).size).toBe(8);
		// 16 sessions over 8 accounts: two per account, never three on one while another idles.
		const more = await Promise.all(
			Array.from({ length: 8 }, (_, index) => storage.keys.get(OAUTH_PROVIDER, `subagent-${index + 8}`)),
		);
		expect([...counts([...keys, ...more]).values()].sort()).toEqual(Array(8).fill(2));
	});

	test("N concurrent sessions over N API keys land on N distinct keys", async () => {
		const storage = await openStorage();
		await storage.credentials.set(
			API_KEY_PROVIDER,
			Array.from({ length: 10 }, (_, index) => ({ type: "api_key" as const, key: `key-${index}` })),
		);
		const keys = await Promise.all(
			Array.from({ length: 10 }, (_, index) => storage.keys.get(API_KEY_PROVIDER, `session-${index}`)),
		);
		expect(new Set(keys).size).toBe(10);
	});

	test("a session stays on its account while load elsewhere changes", async () => {
		const storage = await openStorage();
		await seedOAuth(storage, 4);
		const first = await storage.keys.get(OAUTH_PROVIDER, "long-lived");
		// Three newcomers fill the other accounts; then the long-lived session's
		// account is the only one at load 1 and a fresh pick would avoid it.
		await Promise.all(["a", "b", "c"].map(id => storage.keys.get(OAUTH_PROVIDER, id)));
		await Promise.all(["d", "e", "f"].map(id => storage.keys.get(OAUTH_PROVIDER, id)));
		for (let turn = 0; turn < 3; turn += 1) {
			expect(await storage.keys.get(OAUTH_PROVIDER, "long-lived")).toBe(first);
		}

		await storage.credentials.set(
			API_KEY_PROVIDER,
			Array.from({ length: 3 }, (_, index) => ({ type: "api_key" as const, key: `key-${index}` })),
		);
		const firstKey = await storage.keys.get(API_KEY_PROVIDER, "long-lived");
		await Promise.all(["a", "b", "c", "d"].map(id => storage.keys.get(API_KEY_PROVIDER, id)));
		expect(await storage.keys.get(API_KEY_PROVIDER, "long-lived")).toBe(firstKey);
	});

	test("exhausted accounts are skipped and a 429 moves the session to the least-loaded sibling", async () => {
		const storage = await openStorage();
		await seedOAuth(storage, 4);
		const rows = stores[0]!.listAuthCredentials(OAUTH_PROVIDER);
		storage.blocks.upsert({
			credentialId: rows[0]!.id,
			providerKey: `${OAUTH_PROVIDER}:oauth`,
			blockScope: "",
			blockedUntilMs: Date.now() + 60 * 60_000,
		});
		const keys = await Promise.all(
			Array.from({ length: 6 }, (_, index) => storage.keys.get(OAUTH_PROVIDER, `worker-${index}`)),
		);
		const spread = counts(keys);
		expect(spread.has("access-0")).toBe(false);
		expect([...spread.values()].sort()).toEqual([2, 2, 2]);

		// One more session makes one account the busiest (3); its 429 moves the
		// session onto an account that serves two, never onto the blocked one.
		const extra = await storage.keys.get(OAUTH_PROVIDER, "worker-extra");
		expect(extra).not.toBe("access-0");
		const rotated = await storage.limits.rotate(OAUTH_PROVIDER, "worker-extra", {
			apiKey: extra,
			error: usageLimitError(),
		});
		expect(rotated.switched).toBe(true);
		const moved = await storage.keys.get(OAUTH_PROVIDER, "worker-extra");
		expect(moved).not.toBe(extra);
		expect(moved).not.toBe("access-0");
	});

	test("subagents of one parent spread instead of inheriting its automatic account", async () => {
		const storage = await openStorage();
		await seedOAuth(storage, 4);
		const parentKey = await storage.keys.get(OAUTH_PROVIDER, "parent");
		const children = ["child-0", "child-1", "child-2"];
		for (const child of children) storage.sessions.inherit("parent", child);
		const childKeys = await Promise.all(children.map(child => storage.keys.get(OAUTH_PROVIDER, child)));
		expect(new Set([parentKey, ...childKeys]).size).toBe(4);

		// An account the user chose for the parent still reaches its subagents.
		const rows = stores[0]!.listAuthCredentials(OAUTH_PROVIDER);
		const chosen = rows.find(row => row.credential.type === "oauth" && row.credential.access === childKeys[0])!;
		expect(storage.sessions.pin(OAUTH_PROVIDER, "parent", chosen.id)).toBe(true);
		storage.sessions.inherit("parent", "child-explicit");
		expect(await storage.keys.get(OAUTH_PROVIDER, "child-explicit")).toBe(childKeys[0]);
	});

	test("sessions in another process sharing the store count as load", async () => {
		const processA = await openStorage();
		await seedOAuth(processA, 8);
		const processB = await openStorage();
		await processB.reload();
		const fromA = await Promise.all(
			Array.from({ length: 4 }, (_, index) => processA.keys.get(OAUTH_PROVIDER, `a-${index}`)),
		);
		const fromB = await Promise.all(
			Array.from({ length: 4 }, (_, index) => processB.keys.get(OAUTH_PROVIDER, `b-${index}`)),
		);
		expect(fromB).not.toContain(undefined);
		expect(new Set([...fromA, ...fromB]).size).toBe(8);
	});
});

describe("usage-ranked providers spread parallel sessions instead of herding on the drain winner", () => {
	const HOUR = 60 * 60_000;
	let tempDir = "";
	let store: SqliteAuthCredentialStore | undefined;
	let storage: AuthStorage | undefined;

	function weekly(used: number, resetHours: number): UsageLimit {
		return {
			id: "anthropic:7d",
			label: "7d",
			scope: { provider: "anthropic", windowId: "7d", shared: true },
			window: { id: "7d", label: "7d", durationMs: 7 * 24 * HOUR, resetsAt: Date.now() + resetHours * HOUR },
			amount: {
				unit: "percent",
				used: used * 100,
				limit: 100,
				remaining: 100 - used * 100,
				usedFraction: used,
				remainingFraction: 1 - used,
			},
			status: "ok",
		};
	}

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ai-parallel-ranked-"));
		store = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
		// Account "a" resets soonest with headroom left, so drain ranking prefers it for everyone.
		const reports = new Map<string, UsageReport>(
			[
				["a", 0.2, 6],
				["b", 0.2, 60],
				["c", 0.2, 90],
				["d", 0.2, 120],
			].map(([accountId, used, resetHours]) => [
				accountId as string,
				{
					provider: "anthropic",
					fetchedAt: Date.now(),
					limits: [weekly(used as number, resetHours as number)],
					metadata: { accountId: accountId as string },
				},
			]),
		);
		const usageProvider: UsageProvider = {
			id: "anthropic",
			async fetchUsage(params) {
				const id = params.credential.accountId;
				return id ? (reports.get(id) ?? null) : null;
			},
		};
		vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (provider, all) => {
			const credential = all[provider] as OAuthCredentials | undefined;
			return credential?.accountId ? { apiKey: `api-${credential.accountId}`, newCredentials: credential } : null;
		});
		storage = new AuthStorage(store, {
			usageProviderResolver: p => (p === "anthropic" ? usageProvider : undefined),
			loadBalance: { enabled: true },
		});
		await storage.credentials.set(
			"anthropic",
			["a", "b", "c", "d"].map(accountId => ({
				type: "oauth" as const,
				access: `access-${accountId}`,
				refresh: `refresh-${accountId}`,
				expires: Date.now() + 24 * HOUR,
				accountId,
				email: `${accountId}@example.com`,
			})),
		);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		storage?.close();
		storage = undefined;
		store = undefined;
		await removeWithRetries(tempDir);
	});

	test("an idle pool still routes by drain urgency; concurrent sessions take distinct accounts", async () => {
		if (!storage) throw new Error("setup failed");
		// One session on an idle pool: upstream's use-it-or-lose-it pick is unchanged.
		expect(await storage.keys.get("anthropic", "solo")).toBe("api-a");
		expect(storage.sessions.release("anthropic", "solo")).toBe(true);
		const keys = await Promise.all(
			["s1", "s2", "s3", "s4"].map(sessionId => storage!.keys.get("anthropic", sessionId)),
		);
		expect(new Set(keys)).toEqual(new Set(["api-a", "api-b", "api-c", "api-d"]));
	});
});
