import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { accountCapacityLimit, healthyAccountCount, providerFanOutLimit } from "../../src/task/account-capacity";
import { createGatewayAuthStorage } from "../../src/cli/auth-gateway-cli";
import { Settings } from "../../src/config/settings";

describe("capacity-aware subagent fan-out", () => {
	const storages: AuthStorage[] = [];
	afterEach(() => {
		for (const storage of storages.splice(0)) storage.close();
	});

	test("ceiling is healthy accounts × per-account concurrency, bounded by task.maxConcurrency", () => {
		// Off (0) or an unknown pool: task.maxConcurrency alone, as before.
		expect(accountCapacityLimit(16, 0, 8)).toBe(16);
		expect(accountCapacityLimit(16, 2, undefined)).toBe(16);
		// One subscription account serving two requests at once: 2 subagents, not 16 queued on 429s.
		expect(accountCapacityLimit(16, 2, 1)).toBe(2);
		// Eight accounts × 4 exceeds the configured ceiling: the ceiling wins.
		expect(accountCapacityLimit(16, 4, 8)).toBe(16);
		// Unlimited task.maxConcurrency (0) still gets the pool's capacity.
		expect(accountCapacityLimit(0, 3, 5)).toBe(15);
	});

	test("blocked accounts do not count toward capacity", async () => {
		const store = new SqliteAuthCredentialStore(new Database(":memory:"));
		const storage = new AuthStorage(store);
		storages.push(storage);
		await storage.credentials.set(
			"unit-capacity",
			Array.from({ length: 4 }, (_, index) => ({ type: "api_key" as const, key: `key-${index}` })),
		);
		expect(healthyAccountCount(storage, "unit-capacity")).toBe(4);
		const [first] = store.listAuthCredentials("unit-capacity");
		storage.blocks.upsert({
			credentialId: first!.id,
			providerKey: "unit-capacity:api_key",
			blockScope: "",
			blockedUntilMs: Date.now() + 60_000,
		});
		expect(healthyAccountCount(storage, "unit-capacity")).toBe(3);
		expect(healthyAccountCount(storage, "unit-no-credentials")).toBeUndefined();
	});

	async function pool(provider: string, count: number): Promise<{ storage: AuthStorage; ids: number[] }> {
		const store = new SqliteAuthCredentialStore(new Database(":memory:"));
		const storage = new AuthStorage(store);
		storages.push(storage);
		await storage.credentials.set(
			provider,
			Array.from({ length: count }, (_, index) => ({ type: "api_key" as const, key: `${provider}-${index}` })),
		);
		return { storage, ids: store.listAuthCredentials(provider).map(row => row.id) };
	}

	test("automatic fan-out follows the pool: learned account limits, org limits, explicit value wins", async () => {
		const { storage, ids } = await pool("unit-auto", 3);
		const learnedAccounts = new Map<number, number>([[ids[0]!, 1]]);
		const learnedProvider: { value?: number } = {};
		const learned = {
			accountLimit: (_provider: string, id: number) => learnedAccounts.get(id),
			providerLimit: () => learnedProvider.value,
		};
		const auto = (providerLimit?: number) =>
			providerFanOutLimit({
				authStorage: storage,
				provider: "unit-auto",
				perAccountConcurrency: 0,
				providerLimit,
				learned,
			});
		// One account throttled down to 1, two untouched at the default 4.
		expect(auto()).toBe(9);
		// Organisation-limited provider: the configured in-flight limit bounds it, then the learned shared limit.
		expect(auto(6)).toBe(6);
		learnedProvider.value = 2;
		expect(auto(6)).toBe(2);
		// Explicit per-account value is authoritative; -1 is off.
		expect(
			providerFanOutLimit({ authStorage: storage, provider: "unit-auto", perAccountConcurrency: 2, learned }),
		).toBe(6);
		expect(
			providerFanOutLimit({ authStorage: storage, provider: "unit-auto", perAccountConcurrency: -1, learned }),
		).toBe(undefined);
		// Env/config key (no stored pool): only an org limit bounds it.
		expect(
			providerFanOutLimit({ authStorage: storage, provider: "unit-none", perAccountConcurrency: 0, learned }),
		).toBe(2);
	});

	test("the auth gateway's storage spreads sessions across accounts per auth.loadBalance", async () => {
		const provider = "unit-gateway";
		const keysFor = async (enabled: boolean) => {
			const store = new SqliteAuthCredentialStore(new Database(":memory:"));
			const storage = createGatewayAuthStorage(
				store,
				"broker test",
				Settings.isolated({ "auth.loadBalance": enabled }),
				{},
			);
			storages.push(storage);
			await storage.credentials.set(
				provider,
				Array.from({ length: 8 }, (_, index) => ({ type: "api_key" as const, key: `gw-${index}` })),
			);
			const keys = [];
			for (let session = 0; session < 8; session += 1)
				keys.push(await storage.keys.get(provider, `gw-session-${session}`));
			return new Set(keys).size;
		};
		expect(await keysFor(true)).toBe(8);
		// Off keeps the session-id hash, which collides for 8 sessions over 8 accounts.
		expect(await keysFor(false)).toBeLessThan(8);
	});
});
