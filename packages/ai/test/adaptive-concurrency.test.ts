import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import {
	AdaptiveConcurrency,
	type AdaptivePermit,
	adaptiveConcurrency,
	classifyAdaptiveOutcome,
} from "@oh-my-pi/pi-ai/utils/adaptive-concurrency";

const OVERLOAD = { kind: "overload" } as const;
const SUCCESS = { kind: "success" } as const;

function hold(registry: AdaptiveConcurrency, provider: string, credentialId: number, count: number): AdaptivePermit[] {
	return Array.from({ length: count }, () => {
		const permit = registry.acquire({ provider, credentialId });
		if (permit instanceof Promise) throw new Error("expected an immediate slot");
		return permit;
	});
}

describe("adaptive (AIMD) request concurrency", () => {
	afterEach(() => adaptiveConcurrency.reset());

	test("an overload halves the account limit once per epoch; successes regrow it additively", () => {
		const registry = new AdaptiveConcurrency();
		const permits = hold(registry, "p", 1, 8);
		// Eight requests in flight on an open scope; three of them come back 429.
		permits[0]!.release(OVERLOAD);
		permits[1]!.release(OVERLOAD);
		permits[2]!.release(OVERLOAD);
		// One halving (8 → 4), not three: the later 429s were dispatched before the decrease.
		expect(registry.snapshot("p", 1)?.limit).toBe(4);
		for (const permit of permits.slice(3)) permit.release(SUCCESS);
		const grown = registry.snapshot("p", 1)!.limit;
		expect(grown).toBeGreaterThanOrEqual(4);
		expect(grown).toBeLessThanOrEqual(5);
		// Keep the scope busy at its limit: every window of successes adds about one slot.
		for (let round = 0; round < 40; round += 1) {
			const batch = hold(registry, "p", 1, registry.snapshot("p", 1)!.limit);
			for (const permit of batch) permit.release(SUCCESS);
		}
		expect(registry.snapshot("p", 1)!.limit).toBeGreaterThan(8);
	});

	test("requests over the limit queue in order instead of failing", async () => {
		const registry = new AdaptiveConcurrency();
		const [first, second] = hold(registry, "p", 1, 2);
		first!.release(OVERLOAD); // 2 in flight → limit 1; `second` still holds it
		const order: string[] = [];
		const a = (registry.acquire({ provider: "p", credentialId: 1 }) as Promise<AdaptivePermit>).then(permit => {
			order.push("a");
			return permit;
		});
		const b = (registry.acquire({ provider: "p", credentialId: 1 }) as Promise<AdaptivePermit>).then(permit => {
			order.push("b");
			return permit;
		});
		expect(registry.snapshot("p", 1)?.queued).toBe(2);
		await Bun.sleep(5);
		expect(order).toEqual([]);
		second!.release(SUCCESS);
		(await a).release(SUCCESS);
		(await b).release(SUCCESS);
		expect(order).toEqual(["a", "b"]);
		// An aborted waiter leaves the queue with the signal's reason.
		const busy = hold(registry, "p", 1, registry.snapshot("p", 1)!.limit);
		const controller = new AbortController();
		const queued = registry.acquire({ provider: "p", credentialId: 1 }, controller.signal) as Promise<AdaptivePermit>;
		controller.abort(new Error("cancelled"));
		await expect(queued).rejects.toThrow("cancelled");
		expect(registry.snapshot("p", 1)?.queued).toBe(0);
		for (const permit of busy) permit.release(SUCCESS);
	});

	test("Retry-After holds the throttled account until the hint passes", async () => {
		const registry = new AdaptiveConcurrency();
		const [permit] = hold(registry, "p", 1, 1);
		permit!.release({ kind: "overload", retryAfterMs: 80 });
		const startedAt = Date.now();
		const next = registry.acquire({ provider: "p", credentialId: 1 });
		expect(next).toBeInstanceOf(Promise);
		(await next).release(SUCCESS);
		expect(Date.now() - startedAt).toBeGreaterThanOrEqual(70);
		// A sibling account is not held by the throttled one.
		expect(registry.acquire({ provider: "p", credentialId: 2 })).not.toBeInstanceOf(Promise);
	});

	test("a 429 on one account never slows its siblings; lone requests throttled on half an org-limited pool lower the shared limit", () => {
		const registry = new AdaptiveConcurrency();
		const a = hold(registry, "mistral", 1, 4);
		const b = hold(registry, "mistral", 2, 4);
		// Account 1 had four requests running: a per-account limit, siblings unaffected.
		a[0]!.release(OVERLOAD);
		b[0]!.release(OVERLOAD);
		expect(registry.providerLimit("mistral")).toBeUndefined();
		expect(registry.accountLimit("mistral", 1)).toBe(2);
		for (const permit of [...a.slice(1), ...b.slice(1)]) permit.release(SUCCESS);
		// Requests alone on accounts 3 and 4 (half of four live keys) still throttled: the organisation's limit.
		const others = [...hold(registry, "mistral", 1, 2), ...hold(registry, "mistral", 2, 2)];
		const [lone3] = hold(registry, "mistral", 3, 1);
		const [lone4] = hold(registry, "mistral", 4, 1);
		lone3!.release(OVERLOAD);
		expect(registry.providerLimit("mistral")).toBeUndefined();
		lone4!.release(OVERLOAD);
		expect(registry.providerLimit("mistral")).toBe(3);
		for (const permit of others) permit.release(SUCCESS);
	});

	test("lone 429s on 2 of 8 accounts of a per-account provider never delay the other 6", () => {
		let now = 0;
		const registry = new AdaptiveConcurrency(() => now);
		// Eight live accounts (a parallel-subagent pool), one request each.
		const first = Array.from({ length: 8 }, (_, index) => hold(registry, "anthropic", index + 1, 1)[0]!);
		now = 1_000;
		first[0]!.release({ kind: "overload", retryAfterMs: 65_000 });
		now = 2_000;
		first[1]!.release({ kind: "overload", retryAfterMs: 65_000 });
		for (const permit of first.slice(2)) permit.release(SUCCESS);
		// Before the fix two lone 429s meant "organisation limit": provider halved to 1 and a 60 s provider cooldown.
		expect(registry.providerLimit("anthropic")).toBeUndefined();
		expect(registry.snapshot("anthropic")?.cooldownUntilMs).toBe(0);
		// Healthy accounts dispatch at once, several in flight together; the throttled ones wait out their Retry-After.
		const healthy = Array.from({ length: 6 }, (_, index) =>
			registry.acquire({ provider: "anthropic", credentialId: index + 3 }),
		);
		expect(healthy.every(permit => !(permit instanceof Promise))).toBe(true);
		const more = registry.acquire({ provider: "anthropic", credentialId: 3 });
		expect(more).not.toBeInstanceOf(Promise);
		expect(registry.acquire({ provider: "anthropic", credentialId: 1 })).toBeInstanceOf(Promise);
		for (const permit of [...healthy, more] as AdaptivePermit[]) permit.release(SUCCESS);
	});

	test("every live account of a per-account provider throttled alone is a shared limit", () => {
		let now = 0;
		const registry = new AdaptiveConcurrency(() => now);
		const permits = Array.from({ length: 3 }, (_, index) => hold(registry, "anthropic", index + 1, 1)[0]!);
		permits[0]!.release(OVERLOAD);
		permits[1]!.release(OVERLOAD);
		expect(registry.providerLimit("anthropic")).toBeUndefined();
		permits[2]!.release(OVERLOAD);
		expect(registry.providerLimit("anthropic")).toBe(1);
		// An account idle past the live window no longer counts as a healthy sibling.
		now = 120_000;
		const later = Array.from({ length: 2 }, (_, index) => hold(registry, "codex", index + 1, 1)[0]!);
		hold(registry, "codex", 3, 1)[0]!.release(SUCCESS);
		now = 200_000;
		const again = Array.from({ length: 2 }, (_, index) => hold(registry, "codex", index + 1, 1)[0]!);
		for (const permit of later) permit.release(SUCCESS);
		again[0]!.release(OVERLOAD);
		again[1]!.release(OVERLOAD);
		expect(registry.providerLimit("codex")).toBe(1);
	});

	test("an abort while queued at the account or the provider scope gives every slot back", async () => {
		const registry = new AdaptiveConcurrency();
		// Account 1 throttled to one slot, and held.
		const [held1, extra1] = hold(registry, "p", 1, 2);
		extra1!.release(OVERLOAD);
		const accountAbort = new AbortController();
		const atAccount = registry.acquire(
			{ provider: "p", credentialId: 1 },
			accountAbort.signal,
		) as Promise<AdaptivePermit>;
		expect(registry.snapshot("p", 1)?.queued).toBe(1);
		accountAbort.abort(new Error("stop at account"));
		await expect(atAccount).rejects.toThrow("stop at account");
		expect(registry.snapshot("p", 1)).toMatchObject({ inFlight: 1, queued: 0 });
		expect(registry.snapshot("p")).toMatchObject({ inFlight: 1, queued: 0 });
		// A keyless 429 (no account identity) halves the provider scope to the one slot account 1 holds.
		const keyless = registry.acquire({ provider: "p" }) as AdaptivePermit;
		keyless.release(OVERLOAD);
		expect(registry.providerLimit("p")).toBe(1);
		const providerAbort = new AbortController();
		const queued = registry.acquire({ provider: "p", credentialId: 2 }, providerAbort.signal);
		expect(queued).toBeInstanceOf(Promise);
		await Bun.sleep(1);
		expect(registry.snapshot("p")?.queued).toBe(1);
		// The account slot account 2 took while waiting on the provider is returned on abort.
		expect(registry.snapshot("p", 2)?.inFlight).toBe(1);
		providerAbort.abort(new Error("stop at provider"));
		await expect(queued).rejects.toThrow("stop at provider");
		expect(registry.snapshot("p", 2)).toMatchObject({ inFlight: 0, queued: 0 });
		expect(registry.snapshot("p")).toMatchObject({ inFlight: 1, queued: 0 });
		held1!.release(SUCCESS);
		expect(registry.snapshot("p")).toMatchObject({ inFlight: 0, queued: 0 });
		expect(registry.snapshot("p", 1)).toMatchObject({ inFlight: 0, queued: 0 });
	});

	test("classification: bare 429 throttles, explicit quota exhaustion does not, Retry-After is read", () => {
		expect(classifyAdaptiveOutcome("p", { stopReason: "stop" })).toEqual({ kind: "success" });
		expect(classifyAdaptiveOutcome("p", { stopReason: "error", errorStatus: 429, errorMessage: "429" }).kind).toBe(
			"overload",
		);
		expect(
			classifyAdaptiveOutcome("p", {
				stopReason: "error",
				errorStatus: 429,
				errorMessage: "Too many requests retry-after-ms=1500",
			}),
		).toEqual({ kind: "overload", retryAfterMs: 1500 });
		expect(
			classifyAdaptiveOutcome("p", {
				stopReason: "error",
				errorStatus: 429,
				errorMessage: "You have hit your usage limit. Try again in ~158 min.",
			}).kind,
		).toBe("neutral");
		expect(classifyAdaptiveOutcome("p", { stopReason: "error", errorStatus: 400, errorMessage: "bad" }).kind).toBe(
			"neutral",
		);
	});

	test("placement prefers the account with fewer requests in flight in this process", async () => {
		const store = new SqliteAuthCredentialStore(new Database(":memory:"));
		const storage = new AuthStorage(store, {
			usageProviderResolver: () => undefined,
			rankingStrategyResolver: () => undefined,
			loadBalance: { enabled: true },
		});
		try {
			await storage.credentials.set(
				"unit-inflight",
				Array.from({ length: 2 }, (_, index) => ({ type: "api_key" as const, key: `key-${index}` })),
			);
			const rows = store.listAuthCredentials("unit-inflight");
			// Two sessions, one per account; account 0's session has three requests running.
			const busyKey = await storage.keys.get("unit-inflight", "busy-session");
			const idleKey = await storage.keys.get("unit-inflight", "idle-session");
			expect(new Set([busyKey, idleKey]).size).toBe(2);
			const busyId = rows.find(row => (row.credential as { key?: string }).key === busyKey)!.id;
			const permits = hold(adaptiveConcurrency, "unit-inflight", busyId, 3);
			// Equal session counts; the in-flight requests decide.
			expect(await storage.keys.get("unit-inflight", "new-session")).toBe(idleKey);
			for (const permit of permits) permit.release(SUCCESS);
		} finally {
			storage.close();
		}
	});
});
