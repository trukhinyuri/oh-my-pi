import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { OAuthCredential } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

/**
 * A session or subagent placed on any account of a provider (an account pool, least-loaded
 * spreading, rotation) keeps the model its parent captured from the same current catalog.
 */

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
	vi.restoreAllMocks();
});

function oauth(suffix: string): OAuthCredential {
	return {
		type: "oauth",
		access: `access-${suffix}`,
		refresh: `refresh-${suffix}`,
		expires: Date.now() + 60 * 60_000,
		accountId: `account-${suffix}`,
		email: `${suffix}@example.com`,
		orgId: `org-${suffix}`,
	};
}

function setup(): { authStorage: AuthStorage; registry: ModelRegistry } {
	const tempDir = TempDir.createSync("@pi-authority-placement-");
	const authStorage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")), {
		loadBalance: { enabled: true },
	});
	const registry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
	cleanups.push(() => {
		authStorage.close();
		tempDir.removeSync();
	});
	return { authStorage, registry };
}

function captured(registry: ModelRegistry, provider: string, id: string) {
	const model = registry.find(provider, id);
	if (!model) throw new Error(`Expected ${provider}/${id} in the catalog`);
	return model;
}

describe("catalog authority across account placement", () => {
	it("serves a pooled subagent on account B the model its parent on account A captured", async () => {
		const { authStorage, registry } = setup();
		await authStorage.credentials.set("anthropic", [oauth("a"), oauth("b")]);
		const model = captured(registry, "anthropic", "claude-sonnet-4-5");
		const accountA = authStorage.oauth.accounts("anthropic").find(account => account.accountId === "account-a");
		if (!accountA) throw new Error("Expected account A");
		expect(authStorage.sessions.pin("anthropic", "parent", accountA.credentialId)).toBe(true);
		authStorage.sessions.restrict("anthropic", "child", ["email:b@example.com|org:org-b"]);

		expect(await registry.getApiKey(model, "parent")).toBe("access-a");
		expect(await registry.getApiKey(model, "child")).toBe("access-b");
		expect(await registry.getApiKey(model, "parent")).toBe("access-a");
	});

	it("serves a pooled subagent whose account is outside the branch that won the provider's attestation", async () => {
		const { authStorage, registry } = setup();
		await authStorage.credentials.set("anthropic", [oauth("a"), oauth("b")]);
		// An unrestricted lookup takes the launch key; a pooled session never does.
		authStorage.keys.setRuntime("anthropic", "runtime-key");
		// A refreshed catalog binds its rows to the attested account set.
		vi.spyOn(globalThis, "fetch").mockImplementation(
			(async () => new Response("offline", { status: 503 })) as unknown as typeof fetch,
		);
		await registry.refreshProvider("anthropic", "offline");
		const model = captured(registry, "anthropic", "claude-sonnet-4-5");
		expect(registry.getModelRequestBinding(model)?.authority).toBe("catalog");
		authStorage.sessions.restrict("anthropic", "child", ["email:b@example.com|org:org-b"]);

		expect(await registry.getApiKey(model, "parent")).toBe("runtime-key");
		expect(await registry.getApiKey(model, "child")).toBe("access-b");
		// The child's pick does not revoke the catalog the parent's captured model came from.
		expect(registry.find("anthropic", "claude-sonnet-4-5")).toBe(model);
		expect(await registry.getApiKey(model, "parent")).toBe("runtime-key");
	});

	it("reports an emptied pool as the pool failure, not as an obsolete catalog", async () => {
		const { authStorage, registry } = setup();
		await authStorage.credentials.set("anthropic", [oauth("a"), oauth("b")]);
		const model = captured(registry, "anthropic", "claude-sonnet-4-5");
		authStorage.sessions.restrict("anthropic", "child", ["email:b@example.com|org:org-b"]);
		expect(await registry.getApiKey(model, "child")).toBe("access-b");

		await authStorage.credentials.set("anthropic", [oauth("a")]);
		await expect(registry.getApiKey(model, "child")).rejects.toThrow("restricted to its OAuth account pool");
		// An unrestricted session is still served by the remaining account.
		expect(await registry.getApiKey(captured(registry, "anthropic", "claude-sonnet-4-5"), "parent")).toBe("access-a");
	});

	it("spreads sessions over OAuth accounts by load and serves each the same captured model", async () => {
		const { authStorage, registry } = setup();
		await authStorage.credentials.set("anthropic", [oauth("a"), oauth("b")]);
		const model = captured(registry, "anthropic", "claude-sonnet-4-5");

		const keys = [await registry.getApiKey(model, "parent"), await registry.getApiKey(model, "subagent")];
		expect(new Set(keys)).toEqual(new Set(["access-a", "access-b"]));
	});

	it("spreads sessions over a pool of API keys and serves each the same captured model", async () => {
		const { authStorage, registry } = setup();
		await authStorage.credentials.set("mistral", [
			{ type: "api_key", key: "mistral-key-1", source: "login" },
			{ type: "api_key", key: "mistral-key-2", source: "login" },
			{ type: "api_key", key: "mistral-key-3", source: "login" },
		]);
		const model = captured(registry, "mistral", "mistral-large-latest");

		const keys = [
			await registry.getApiKey(model, "parent"),
			await registry.getApiKey(model, "subagent-1"),
			await registry.getApiKey(model, "subagent-2"),
		];
		expect(new Set(keys)).toEqual(new Set(["mistral-key-1", "mistral-key-2", "mistral-key-3"]));
		expect(await registry.getApiKey(model, "parent")).toBe(keys[0]);
	});
});
