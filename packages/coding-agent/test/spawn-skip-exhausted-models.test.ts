import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resolveModelOverrideWithAuthFallback } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";

/**
 * Spawn-time model choice over an ordered `task.agentModelOverrides` chain must
 * skip a candidate whose every entitled OAuth account is rate-limit blocked for
 * that model's quota scope, instead of starting the child on it and burning a
 * 429 per spawn. Judged from local credential/block state only.
 */

const HOUR_MS = 60 * 60 * 1000;
const ENTITLED = ["a1@example.com", "a2@example.com", "a3@example.com", "a4@example.com"];
const NON_ENTITLED = "a5@example.com";
// Stored first here; the stale-index regression below stores it last.
const ANTIGRAVITY_EMAILS = [NON_ENTITLED, ...ENTITLED];
const PATTERNS = ["google-antigravity/claude-opus-5-5:high", "anthropic/claude-opus-5-5:high"];

function chatModel(provider: string, extra: Partial<Model<Api>> = {}): Model<Api> {
	return {
		...buildModel({
			id: "claude-opus-5-5",
			name: "Claude Opus 5.5",
			api: "anthropic-messages",
			provider,
			baseUrl: "https://example.invalid",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 32_000,
		}),
		...extra,
	};
}

const antigravityModel = chatModel("google-antigravity", {
	accountAccess: Object.fromEntries(ENTITLED.map(email => [email, {}])),
});
const anthropicModel = chatModel("anthropic");
const openaiModel = chatModel("openai");

/** `expiresInMs` below the refresh skew makes the token need an exchange before use. */
function oauth(email: string, expiresInMs = HOUR_MS) {
	return {
		type: "oauth" as const,
		access: `access-${email}`,
		refresh: `refresh-${email}`,
		expires: Date.now() + expiresInMs,
		email,
		projectId: `project-${email}`,
	};
}

describe("spawn model choice skips exhausted candidates", () => {
	let store: SqliteAuthCredentialStore;
	let authStorage: AuthStorage;
	let registry: ModelRegistry;
	const settings = Settings.isolated();

	beforeEach(async () => {
		// Upstream pauses google-antigravity (#18341); these fixtures model the user who
		// turned it back on (`cfgOperatorUnpausedProviders`), the path its pool still serves.
		oauthUtils.setUnpausedProviders(["google-antigravity"]);
		store = await SqliteAuthCredentialStore.open(":memory:");
		// No usage provider: selection never fetches live quota reports.
		authStorage = new AuthStorage(store, { usageProviderResolver: () => undefined });
		await authStorage.credentials.set(
			"google-antigravity",
			ANTIGRAVITY_EMAILS.map(email => oauth(email)),
		);
		await authStorage.credentials.set("anthropic", [oauth("claude@example.com")]);
		registry = new ModelRegistry(authStorage, undefined, { ignoreLocalModelConfig: true });
		vi.spyOn(registry, "getAvailable").mockReturnValue([antigravityModel, anthropicModel]);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		authStorage.close();
		oauthUtils.setUnpausedProviders([]);
	});

	function block(provider: string, emails: readonly string[], blockScope: string): void {
		for (const row of authStorage.credentials.list(provider)) {
			const email = row.credential.type === "oauth" ? row.credential.email : undefined;
			if (email === undefined || !emails.includes(email)) continue;
			authStorage.blocks.upsert({
				credentialId: row.id,
				providerKey: `${provider}:oauth`,
				blockScope,
				blockedUntilMs: Date.now() + 5 * 24 * HOUR_MS,
			});
		}
	}

	async function resolve() {
		return resolveModelOverrideWithAuthFallback(PATTERNS, undefined, registry, settings, "child-1");
	}

	test("unblocked first candidate is kept", async () => {
		expect(registry.credentialAvailability(antigravityModel)).toBe("available");
		const result = await resolve();
		expect(result.model?.provider).toBe("google-antigravity");
		expect(result.thinkingLevel?.toString()).toBe("high");
	});

	test("first candidate with every entitled account blocked yields to the second", async () => {
		// a5 stays unblocked but is not entitled to the model (accountAccess). The
		// entitled tokens need no exchange, so selection serves a blocked entitled
		// account and never reaches a5.
		block("google-antigravity", ENTITLED, "counter:anthropic");
		expect(registry.credentialAvailability(antigravityModel)).toBe("exhausted");
		const probe = vi.spyOn(registry, "credentialAvailability");
		const result = await resolve();
		expect(result.model?.provider).toBe("anthropic");
		expect(result.thinkingLevel?.toString()).toBe("high");
		expect(result.authFallbackUsed).toBe(false);
		// Primary once, then the second candidate; the primary is not re-probed.
		expect(probe.mock.calls.map(([model]) => model.provider)).toEqual(["google-antigravity", "anthropic"]);
	});

	test("an entitled account that needs a token exchange lets the unblocked non-entitled account count", async () => {
		// Entitled tokens are expired, so selection must exchange them; a dead grant
		// fails every entitled account and the relaxed pass serves the unblocked a5.
		await authStorage.credentials.set("google-antigravity", [
			oauth(NON_ENTITLED),
			...ENTITLED.map(email => oauth(email, -HOUR_MS)),
		]);
		block("google-antigravity", ENTITLED, "counter:anthropic");
		expect(registry.credentialAvailability(antigravityModel)).toBe("available");
		const result = await resolve();
		expect(result.model?.provider).toBe("google-antigravity");

		const refresh = vi.spyOn(oauthUtils, "refreshOAuthToken").mockRejectedValue(new Error("invalid_grant"));
		const apiKey = await registry.getApiKey(antigravityModel, "child-1");
		expect(refresh).toHaveBeenCalled();
		expect(apiKey).toContain(`access-${NON_ENTITLED}`);
	});

	test("non-entitled account counts once every entitled account is disabled", async () => {
		block("google-antigravity", ENTITLED, "counter:anthropic");
		for (const row of authStorage.credentials.list("google-antigravity")) {
			const email = row.credential.type === "oauth" ? row.credential.email : undefined;
			if (email !== undefined && ENTITLED.includes(email))
				await authStorage.credentials.disable(row.id, "invalid_grant");
		}
		expect(registry.credentialAvailability(antigravityModel)).toBe("available");
		const result = await resolve();
		expect(result.model?.provider).toBe("google-antigravity");
	});

	test("every reachable account blocked leaves the model exhausted", async () => {
		await authStorage.credentials.set("google-antigravity", [
			oauth(NON_ENTITLED),
			...ENTITLED.map(email => oauth(email, -HOUR_MS)),
		]);
		block("google-antigravity", ANTIGRAVITY_EMAILS, "counter:anthropic");
		expect(registry.credentialAvailability(antigravityModel)).toBe("exhausted");
		const result = await resolve();
		expect(result.model?.provider).toBe("anthropic");
	});

	test("pool block state is read with one store call per availability check", () => {
		block("google-antigravity", ENTITLED, "counter:anthropic");
		const list = vi.spyOn(store, "listCredentialBlocks");
		const scopes = vi.spyOn(store, "getCredentialBlockScopes");
		const point = vi.spyOn(store, "getCredentialBlock");
		expect(registry.credentialAvailability(antigravityModel)).toBe("exhausted");
		expect(list).toHaveBeenCalledTimes(1);
		expect(scopes).not.toHaveBeenCalled();
		expect(point).not.toHaveBeenCalled();
	});

	test("a block on another quota counter does not exhaust the model", async () => {
		block("google-antigravity", ANTIGRAVITY_EMAILS, "counter:google");
		expect(registry.credentialAvailability(antigravityModel)).toBe("available");
		const result = await resolve();
		expect(result.model?.provider).toBe("google-antigravity");
	});

	test("one entitled account left unblocked keeps the first candidate", async () => {
		block("google-antigravity", ENTITLED.slice(0, 3), "counter:anthropic");
		const result = await resolve();
		expect(result.model?.provider).toBe("google-antigravity");
	});

	test("every candidate exhausted keeps the first so turn recovery owns the wait", async () => {
		block("google-antigravity", ANTIGRAVITY_EMAILS, "counter:anthropic");
		block("anthropic", ["claude@example.com"], "");
		expect(registry.credentialAvailability(anthropicModel)).toBe("exhausted");
		const result = await resolve();
		expect(result.model?.provider).toBe("google-antigravity");
	});

	test("an OAuth pool whose token exchange may fail is not exhausted while a login API key can serve", async () => {
		// The blocked OAuth token is expired: a dead grant disables it and the
		// unrestricted cascade falls through to the stored login key, which serves.
		await authStorage.credentials.set("anthropic", [
			oauth("claude@example.com", -HOUR_MS),
			{ type: "api_key", key: "sk-ant-login-key", source: "login" },
		]);
		block("anthropic", ["claude@example.com"], "");
		expect(registry.credentialAvailability(anthropicModel)).not.toBe("exhausted");

		vi.spyOn(oauthUtils, "refreshOAuthToken").mockRejectedValue(new Error("invalid_grant"));
		expect(await registry.getApiKey(anthropicModel, "child-1")).toBe("sk-ant-login-key");
	});

	test("a blocked OAuth token that needs no exchange keeps the model exhausted despite a login API key", async () => {
		// Selection serves the blocked token before any API key, so the key is unreachable.
		await authStorage.credentials.set("anthropic", [
			oauth("claude@example.com"),
			{ type: "api_key", key: "sk-ant-login-key", source: "login" },
		]);
		block("anthropic", ["claude@example.com"], "");
		expect(registry.credentialAvailability(anthropicModel)).toBe("exhausted");
	});

	test("a fresh account stored after dead entitled rows serves a spawn that has a parent fallback", async () => {
		// Replacing keeps the row of an account already stored; clear first so a5 lands last.
		await authStorage.credentials.set("google-antigravity", []);
		await authStorage.credentials.set("google-antigravity", [
			...ENTITLED.map(email => oauth(email, -HOUR_MS)),
			oauth(NON_ENTITLED),
		]);
		expect(
			authStorage.credentials
				.list("google-antigravity")
				.map(row => (row.credential.type === "oauth" ? row.credential.email : undefined)),
		).toEqual([...ENTITLED, NON_ENTITLED]);
		block("google-antigravity", ENTITLED, "counter:anthropic");
		expect(registry.credentialAvailability(antigravityModel)).toBe("available");

		const refresh = vi.spyOn(oauthUtils, "refreshOAuthToken").mockRejectedValue(new Error("invalid_grant"));
		const result = await resolveModelOverrideWithAuthFallback(
			PATTERNS,
			"anthropic/claude-opus-5-5",
			registry,
			settings,
			"child-1",
		);
		expect(refresh).toHaveBeenCalled();
		expect(result.model?.provider).toBe("google-antigravity");
		expect(result.authFallbackUsed).toBe(false);
	});

	describe("auth fallback over the ordered chain", () => {
		const CHAIN = ["anthropic/claude-opus-5-5", "google-antigravity/claude-opus-5-5", "openai/claude-opus-5-5"];

		beforeEach(async () => {
			vi.spyOn(registry, "getAvailable").mockReturnValue([anthropicModel, antigravityModel, openaiModel]);
			// anthropic: exhausted, its blocked token served without an exchange.
			block("anthropic", ["claude@example.com"], "");
			// google-antigravity: unblocked, so judged available, but every grant is dead.
			await authStorage.credentials.set(
				"google-antigravity",
				ANTIGRAVITY_EMAILS.map(email => oauth(email, -HOUR_MS)),
			);
			// openai: a stored key that serves.
			await authStorage.credentials.set("openai", [{ type: "api_key", key: "sk-openai-key" }]);
			vi.spyOn(oauthUtils, "refreshOAuthToken").mockRejectedValue(new Error("invalid_grant"));
		});

		test("an unauthenticated primary falls back to a servable entry before an exhausted one", async () => {
			expect(registry.credentialAvailability(anthropicModel)).toBe("exhausted");
			expect(registry.credentialAvailability(antigravityModel)).toBe("available");
			const result = await resolveModelOverrideWithAuthFallback(
				CHAIN,
				"anthropic/claude-opus-5-5",
				registry,
				settings,
				"child-1",
			);
			expect(result.model?.provider).toBe("openai");
			expect(result.authFallbackUsed).toBe(false);
		});

		test("an exhausted entry still beats the parent model when no entry can serve now", async () => {
			const result = await resolveModelOverrideWithAuthFallback(
				CHAIN.slice(0, 2),
				"openai/claude-opus-5-5",
				registry,
				settings,
				"child-1",
			);
			expect(result.model?.provider).toBe("anthropic");
			expect(result.authFallbackUsed).toBe(false);
		});
	});

	test("exact-only resolution also governs the fallback entries", async () => {
		// The primary has no credential. "claude-opus" names google-antigravity only
		// fuzzily, so an exact-only spawn takes it neither as a later entry nor as
		// the parent's model.
		await authStorage.credentials.set("anthropic", []);
		const result = await resolveModelOverrideWithAuthFallback(
			["anthropic/claude-opus-5-5", "claude-opus"],
			"claude-opus",
			registry,
			settings,
			"child-1",
			{ exactOnly: true },
		);
		expect(result.model?.provider).toBe("anthropic");
		expect(result.authFallbackUsed).toBe(false);
	});
});
