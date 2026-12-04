import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import { SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";

import { diskAuthFixture, oauthCredential } from "./helpers/uai1";

const PROVIDER = "unit-oauth-restrict";

function account(suffix: string) {
	return oauthCredential(suffix, { accountId: `acc-${suffix}`, email: `${suffix}@example.com` });
}

describe("AuthStorage session account restrictions", () => {
	const fixture = diskAuthFixture();
	const exchanged: string[] = [];
	beforeEach(() => {
		exchanged.length = 0;
		vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (provider, credentials) => {
			const credential = credentials[provider];
			if (credential) exchanged.push(credential.access);
			return credential ? { newCredentials: credential, apiKey: credential.access } : null;
		});
	});
	afterEach(() => vi.restoreAllMocks());

	test("serves only allowed accounts, over inherited and explicit pins", async () => {
		await fixture.auth.credentials.set(PROVIDER, [account("a"), account("b"), account("c")]);
		const [accountA, accountB] = fixture.auth.oauth.accounts(PROVIDER);
		if (!accountA || !accountB) throw new Error("expected stored accounts");
		expect(fixture.auth.sessions.pin(PROVIDER, "parent", accountB.credentialId)).toBe(true);
		expect(fixture.auth.sessions.inherit("parent", "child")).toBe(1);

		fixture.auth.sessions.restrict(PROVIDER, "child", ["account:acc-c"]);

		expect(fixture.auth.oauth.identity(PROVIDER, "child")?.accountId).toBe("acc-c");
		expect(await fixture.auth.keys.get(PROVIDER, "child")).toBe("access-c");
		expect(fixture.auth.sessions.pin(PROVIDER, "child", accountA.credentialId)).toBe(false);
		expect(await fixture.auth.keys.get(PROVIDER, "child")).toBe("access-c");
		// Excluded accounts are never ranked, refreshed, or exchanged for the child.
		expect(exchanged).toEqual(["access-c", "access-c"]);
		// The parent keeps its own pin; restrictions are per session.
		expect(await fixture.auth.keys.get(PROVIDER, "parent")).toBe("access-b");
	});

	test("skips a runtime key and stored API keys, and fails closed past a config key", async () => {
		await fixture.auth.credentials.set(PROVIDER, [account("a"), { type: "api_key", key: "stored-key" }]);
		fixture.auth.keys.setRuntime(PROVIDER, "runtime-key");

		fixture.auth.sessions.restrict(PROVIDER, "allowed", ["account:acc-a"]);
		const missing = fixture.auth.sessions.restrict(PROVIDER, "missing", ["account:acc-z"]);
		fixture.auth.sessions.restrict(PROVIDER, "empty", []);

		expect(await fixture.auth.keys.get(PROVIDER, "allowed")).toBe("access-a");
		// Metadata, usage attribution, and OAuth-access callers (web search) follow
		// the account the request uses, not the runtime key.
		expect(fixture.auth.oauth.identity(PROVIDER, "allowed")?.accountId).toBe("acc-a");
		expect((await fixture.auth.oauth.access(PROVIDER, "allowed"))?.accessToken).toBe("access-a");
		for (const sessionId of ["missing", "empty"]) {
			await expect(fixture.auth.keys.get(PROVIDER, sessionId)).rejects.toThrow(
				`No API key for provider: ${PROVIDER} (session ${sessionId} is restricted to its OAuth account pool`,
			);
		}
		expect(await fixture.auth.keys.get(PROVIDER, "unrestricted")).toBe("runtime-key");

		// The owner lifts a restriction when its session ends.
		fixture.auth.sessions.unrestrict(PROVIDER, "missing", missing);
		expect(await fixture.auth.keys.get(PROVIDER, "missing")).toBe("runtime-key");

		// A config key marks the provider's endpoint (often a proxy) as taking that
		// key: the pooled session fails rather than sending it an OAuth token.
		fixture.auth.keys.setConfig(PROVIDER, "config-key");
		await expect(fixture.auth.keys.get(PROVIDER, "allowed")).rejects.toThrow(
			"pooled OAuth tokens are never sent past it",
		);
		expect(await fixture.auth.oauth.access(PROVIDER, "allowed")).toBeUndefined();
		expect(fixture.auth.oauth.identity(PROVIDER, "allowed")).toBeUndefined();
		expect(await fixture.auth.keys.get(PROVIDER, "unrestricted")).toBe("runtime-key");
	});

	test("lifts a restriction only with the lease that installed it", async () => {
		await fixture.auth.credentials.set(PROVIDER, [account("a"), account("b")]);
		fixture.auth.keys.setRuntime(PROVIDER, "runtime-key");
		const stale = fixture.auth.sessions.restrict(PROVIDER, "session", ["account:acc-b"]);
		// A revived owner restricts the same session id again.
		const current = fixture.auth.sessions.restrict(PROVIDER, "session", ["account:acc-b"]);

		fixture.auth.sessions.unrestrict(PROVIDER, "session", stale);
		expect(await fixture.auth.keys.get(PROVIDER, "session")).toBe("access-b");

		fixture.auth.sessions.unrestrict(PROVIDER, "session", current);
		expect(await fixture.auth.keys.get(PROVIDER, "session")).toBe("runtime-key");
	});

	test("rotates only among allowed accounts", async () => {
		await fixture.auth.credentials.set(PROVIDER, [account("a"), account("b"), account("c")]);
		fixture.auth.sessions.restrict(PROVIDER, "session", ["account:acc-a", "account:acc-b"]);

		const allowedKeys = ["access-a", "access-b"];
		const first = await fixture.auth.keys.get(PROVIDER, "session");
		expect(allowedKeys).toContain(first ?? "");
		expect((await fixture.auth.limits.markReached(PROVIDER, "session", { retryAfterMs: 60_000 })).switched).toBe(
			true,
		);
		const second = await fixture.auth.keys.get(PROVIDER, "session");
		expect(allowedKeys).toContain(second ?? "");
		expect(second).not.toBe(first);

		// Account c is free, but outside the pool: no sibling is left to switch to,
		// and the last-resort pass retries a blocked allowed account instead.
		expect((await fixture.auth.limits.markReached(PROVIDER, "session", { retryAfterMs: 60_000 })).switched).toBe(
			false,
		);
		expect(allowedKeys).toContain((await fixture.auth.keys.get(PROVIDER, "session")) ?? "");
	});

	test("permits only allowed accounts for a restricted session", async () => {
		await fixture.auth.credentials.set(PROVIDER, [account("a"), account("b")]);
		const [accountA, accountB] = fixture.auth.oauth.accounts(PROVIDER);
		if (!accountA || !accountB) throw new Error("expected stored accounts");
		const lease = fixture.auth.sessions.restrict(PROVIDER, "session", ["account:acc-a"]);

		expect(fixture.auth.sessions.permits(PROVIDER, "session", accountA.credentialId)).toBe(true);
		expect(fixture.auth.sessions.permits(PROVIDER, "session", accountB.credentialId)).toBe(false);
		expect(fixture.auth.sessions.permits(PROVIDER, "unrestricted", accountB.credentialId)).toBe(true);

		fixture.auth.sessions.unrestrict(PROVIDER, "session", lease);
		expect(fixture.auth.sessions.permits(PROVIDER, "session", accountB.credentialId)).toBe(true);
	});

	test("keeps restrictions across a credential store replacement", async () => {
		fixture.auth.sessions.restrict(PROVIDER, "session", ["account:acc-b"]);
		const replacement = await SqliteAuthCredentialStore.open(
			path.join(path.dirname(fixture.dbPath), "replacement.db"),
		);
		await fixture.auth.replaceStore(replacement);
		await fixture.auth.credentials.set(PROVIDER, [account("a"), account("b")]);
		const [accountA] = fixture.auth.oauth.accounts(PROVIDER);
		if (!accountA) throw new Error("expected stored accounts");

		expect(fixture.auth.sessions.pin(PROVIDER, "session", accountA.credentialId)).toBe(false);
		expect(await fixture.auth.keys.get(PROVIDER, "session")).toBe("access-b");
	});

	test("an exclusion-only list admits an account added after the restriction was installed", async () => {
		await fixture.auth.credentials.set(PROVIDER, [account("a"), account("b")]);
		const [accountA, accountB] = fixture.auth.oauth.accounts(PROVIDER);
		if (!accountA || !accountB) throw new Error("expected stored accounts");
		fixture.auth.sessions.restrict(PROVIDER, "session", ["!account:acc-a"]);

		expect(await fixture.auth.keys.get(PROVIDER, "session")).toBe("access-b");
		expect(fixture.auth.sessions.permits(PROVIDER, "session", accountA.credentialId)).toBe(false);
		expect(fixture.auth.sessions.pin(PROVIDER, "session", accountA.credentialId)).toBe(false);

		// Disabling b leaves the excluded a as the only account: fail closed, never borrow it.
		expect(await fixture.auth.credentials.disable(accountB.credentialId, "test")).toBe(true);
		await expect(fixture.auth.keys.get(PROVIDER, "session")).rejects.toThrow(
			`No API key for provider: ${PROVIDER} (session session is restricted to its OAuth account pool and none of those accounts is available)`,
		);
		expect(exchanged).not.toContain("access-a");

		// An account logged in later is admitted without a new restrict call.
		await fixture.auth.credentials.upsert(PROVIDER, account("c"));
		expect(await fixture.auth.keys.get(PROVIDER, "session")).toBe("access-c");
		const accountC = fixture.auth.oauth.accounts(PROVIDER).find(entry => entry.accountId === "acc-c");
		if (!accountC) throw new Error("expected stored account c");
		expect(fixture.auth.sessions.permits(PROVIDER, "session", accountC.credentialId)).toBe(true);
		expect(fixture.auth.sessions.permits(PROVIDER, "session", accountA.credentialId)).toBe(false);
	});

	test("a mixed list is its listed accounts minus its exclusions, and an exclusion-only list still skips API keys", async () => {
		await fixture.auth.credentials.set(PROVIDER, [
			account("a"),
			account("b"),
			account("c"),
			{ type: "api_key", key: "stored-key" },
		]);
		const [accountA, accountB, accountC] = fixture.auth.oauth.accounts(PROVIDER);
		if (!accountA || !accountB || !accountC) throw new Error("expected stored accounts");
		fixture.auth.keys.setRuntime(PROVIDER, "runtime-key");
		// Listed b, excluded a: only b is admitted (c was never listed, a is excluded either way).
		fixture.auth.sessions.restrict(PROVIDER, "mixed", ["account:acc-b", "!account:acc-a"]);
		fixture.auth.sessions.restrict(PROVIDER, "exclusions", ["!account:acc-a", "!account:acc-b", "!account:acc-c"]);
		fixture.auth.sessions.restrict(PROVIDER, "empty", []);

		expect(await fixture.auth.keys.get(PROVIDER, "mixed")).toBe("access-b");
		expect(fixture.auth.sessions.permits(PROVIDER, "mixed", accountA.credentialId)).toBe(false);
		expect(fixture.auth.sessions.permits(PROVIDER, "mixed", accountB.credentialId)).toBe(true);
		expect(fixture.auth.sessions.permits(PROVIDER, "mixed", accountC.credentialId)).toBe(false);
		// Every account excluded: nothing is admitted, and no key of another kind steps in.
		for (const sessionId of ["exclusions", "empty"]) {
			await expect(fixture.auth.keys.get(PROVIDER, sessionId)).rejects.toThrow(
				`No API key for provider: ${PROVIDER} (session ${sessionId} is restricted to its OAuth account pool`,
			);
		}
		expect(await fixture.auth.keys.get(PROVIDER, "unrestricted")).toBe("runtime-key");
	});

	test("rejects a malformed entry instead of widening the session, and keeps the earlier restriction", async () => {
		await fixture.auth.credentials.set(PROVIDER, [account("a"), account("b")]);
		const [accountA, accountB] = fixture.auth.oauth.accounts(PROVIDER);
		if (!accountA || !accountB) throw new Error("expected stored accounts");
		fixture.auth.sessions.restrict(PROVIDER, "session", ["account:acc-a"]);

		const malformed: [list: string[], message: string][] = [
			[["!"], 'an exclusion needs an identity key after "!"'],
			[["! account:acc-a"], "has surrounding whitespace"],
			[["account:acc-a "], "has surrounding whitespace"],
			[["!!account:acc-a"], 'doubles the "!" prefix'],
			[[""], "an identity key must be non-empty"],
			[["account:acc-a", "!account:acc-a"], '"account:acc-a" is both listed and excluded'],
			[["!*"], 'cannot exclude the "*" wildcard'],
			[["*", "!*"], 'cannot exclude the "*" wildcard'],
			[[" *"], "has surrounding whitespace"],
			[["*", "account:acc-a", "!account:acc-a"], '"account:acc-a" is both listed and excluded'],
		];
		for (const [list, message] of malformed) {
			expect(() => fixture.auth.sessions.restrict(PROVIDER, "session", list)).toThrow(message);
			expect(() => fixture.auth.sessions.restrict(PROVIDER, "fresh", list)).toThrow(message);
		}
		// The earlier restriction stands; the session that never restricted stays unrestricted.
		expect(fixture.auth.sessions.permits(PROVIDER, "session", accountA.credentialId)).toBe(true);
		expect(fixture.auth.sessions.permits(PROVIDER, "session", accountB.credentialId)).toBe(false);
		expect(fixture.auth.sessions.permits(PROVIDER, "fresh", accountB.credentialId)).toBe(true);
	});

	test('"*" admits every stored account, including one added later, and still never falls through to API keys', async () => {
		await fixture.auth.credentials.set(PROVIDER, [account("a"), { type: "api_key", key: "stored-key" }]);
		fixture.auth.keys.setRuntime(PROVIDER, "runtime-key");
		fixture.auth.sessions.restrict(PROVIDER, "session", ["*"]);

		expect(await fixture.auth.keys.get(PROVIDER, "session")).toBe("access-a");
		await fixture.auth.credentials.upsert(PROVIDER, account("b"));
		for (const entry of fixture.auth.oauth.accounts(PROVIDER, "session")) {
			expect(fixture.auth.sessions.permits(PROVIDER, "session", entry.credentialId)).toBe(true);
		}
		expect(fixture.auth.oauth.accounts(PROVIDER, "session").map(entry => entry.accountId)).toEqual(["acc-a", "acc-b"]);

		// Both OAuth accounts gone: fail closed rather than use the stored or runtime key.
		for (const entry of fixture.auth.oauth.accounts(PROVIDER, "session")) {
			await fixture.auth.credentials.disable(entry.credentialId, "test");
		}
		await expect(fixture.auth.keys.get(PROVIDER, "session")).rejects.toThrow(
			`No API key for provider: ${PROVIDER} (session session is restricted to its OAuth account pool and none of those accounts is available)`,
		);
		expect(await fixture.auth.keys.get(PROVIDER, "unrestricted")).toBe("runtime-key");
	});

	test('the compat list ["*", "!k", a, b] admits a later account and never k', async () => {
		await fixture.auth.credentials.set(PROVIDER, [account("k"), account("a"), account("b")]);
		const [accountK, accountA, accountB] = fixture.auth.oauth.accounts(PROVIDER);
		if (!accountK || !accountA || !accountB) throw new Error("expected stored accounts");
		// Older builds read only the allow entries a and b; this build reads all-except-k.
		fixture.auth.sessions.restrict(PROVIDER, "session", ["*", "!account:acc-k", "account:acc-a", "account:acc-b"]);

		expect(fixture.auth.sessions.permits(PROVIDER, "session", accountK.credentialId)).toBe(false);
		expect(fixture.auth.sessions.permits(PROVIDER, "session", accountA.credentialId)).toBe(true);
		expect(fixture.auth.sessions.permits(PROVIDER, "session", accountB.credentialId)).toBe(true);
		expect(fixture.auth.sessions.pin(PROVIDER, "session", accountK.credentialId)).toBe(false);

		await fixture.auth.credentials.upsert(PROVIDER, account("c"));
		const accountC = fixture.auth.oauth.accounts(PROVIDER).find(entry => entry.accountId === "acc-c");
		if (!accountC) throw new Error("expected stored account c");
		expect(fixture.auth.sessions.permits(PROVIDER, "session", accountC.credentialId)).toBe(true);

		// Disable everything but k: k is still never served.
		for (const entry of [accountA, accountB, accountC]) {
			await fixture.auth.credentials.disable(entry.credentialId, "test");
		}
		await expect(fixture.auth.keys.get(PROVIDER, "session")).rejects.toThrow(
			"restricted to its OAuth account pool and none of those accounts is available",
		);
		expect(exchanged).not.toContain("access-k");
	});
});
