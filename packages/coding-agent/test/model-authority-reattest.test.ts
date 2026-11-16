import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolveApiKeyOnce } from "@oh-my-pi/pi-ai/auth-retry";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { createReacquiringResolver } from "../src/config/api-key-resolver";
import { ModelCatalogAuthorityError, ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { createAgentSession } from "../src/sdk";
import { SessionManager } from "../src/session/session-manager";

const provider = "anthropic";
const HOUR = 3_600_000;

function oauthAccount(index: number) {
	return {
		type: "oauth" as const,
		access: `oat-${index}`,
		refresh: `refresh-${index}`,
		expires: Date.now() + 4 * HOUR,
		email: `acct${index}@example.invalid`,
		accountId: `acct-${index}`,
		orgId: `org-${index}`,
	};
}

async function withAnthropicRegistry(
	run: (auth: AuthStorage, registry: ModelRegistry, dir: string) => Promise<void>,
): Promise<void> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "model-authority-reattest-"));
	const auth = await AuthStorage.create(":memory:");
	await auth.credentials.set(provider, [oauthAccount(0), oauthAccount(1)]);
	const registry = new ModelRegistry(auth, path.join(dir, "models.yml"), {
		cacheDbPath: path.join(dir, "models.db"),
		fetch: async input => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (!url.includes("api.anthropic.com")) throw new Error("scripted offline");
			return Response.json({
				data: [
					{
						id: "claude-fable-5-2",
						display_name: "Claude Fable 5.2",
						type: "model",
						created_at: "2026-01-01T00:00:00Z",
					},
					{
						id: "claude-opus-5-5",
						display_name: "Claude Opus 5.5",
						type: "model",
						created_at: "2026-01-01T00:00:00Z",
					},
				],
				has_more: false,
			});
		},
	});
	try {
		await registry.hydrateCredentialScopedModelCaches();
		await registry.refresh("online-if-uncached");
		await run(auth, registry, dir);
	} finally {
		auth.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

test("a captured model keeps working after its unchanged account set loses the published binding", async () => {
	await withAnthropicRegistry(async (auth, registry) => {
		const fable = registry.find(provider, "claude-fable-5-2");
		const opus = registry.find(provider, "claude-opus-5-5");
		if (!fable || !opus) throw new Error("fixture models missing");
		expect(registry.getModelRequestBinding(fable)?.authority).toBe("catalog");
		expect(await registry.getApiKey(fable, "session-a")).toStartWith("oat-");

		// A key resolution that finds no usable account (all blocked, a failed
		// refresh) drops the provider binding without any account-set change.
		auth.keys.invalidateDiscovery(provider);

		expect(await registry.getApiKey(fable, "session-a")).toStartWith("oat-");
		expect(await registry.getApiKey(opus, "session-a")).toStartWith("oat-");
		expect(auth.keys.discoveryBinding(provider)?.identity).toBe(registry.getModelRequestBinding(fable)?.authIdentity);
	});
});

test("a captured model is still refused once the account set behind its catalog changes", async () => {
	await withAnthropicRegistry(async (auth, registry) => {
		const fable = registry.find(provider, "claude-fable-5-2");
		if (!fable) throw new Error("fixture model missing");
		expect(await registry.getApiKey(fable, "session-a")).toStartWith("oat-");

		await auth.credentials.set(provider, [oauthAccount(0), oauthAccount(1), oauthAccount(2)]);

		await expect(registry.getApiKey(fable, "session-a")).rejects.toBeInstanceOf(ModelCatalogAuthorityError);
		await expect(
			registry.getApiKeyWithCredentialForProvider(provider, "session-a", {
				modelId: fable.id,
				baseUrl: fable.baseUrl,
				catalogBinding: registry.getModelRequestBinding(fable),
			}),
		).rejects.toBeInstanceOf(ModelCatalogAuthorityError);
	});
});

test("the owner of a refused captured model reacquires the model the new catalog publishes", async () => {
	await withAnthropicRegistry(async (auth, registry) => {
		const fable = registry.find(provider, "claude-fable-5-2");
		if (!fable) throw new Error("fixture model missing");

		await auth.credentials.set(provider, [oauthAccount(0), oauthAccount(1), oauthAccount(2)]);
		await registry.refresh("online");

		await expect(registry.getApiKey(fable, "session-a")).rejects.toBeInstanceOf(ModelCatalogAuthorityError);
		const fresh = await registry.reacquireCapturedModel(fable, Settings.isolated());
		if (!fresh) throw new Error("republished model not reacquired");
		expect(fresh).not.toBe(fable);
		expect([fresh.provider, fresh.id, fresh.baseUrl]).toEqual([fable.provider, fable.id, fable.baseUrl]);
		expect(await registry.getApiKey(fresh, "session-a")).toStartWith("oat-");

		// A long-lived owner's resolver serves the request with the reacquired model and reports it.
		const reacquired: unknown[] = [];
		const owned = createReacquiringResolver(registry, fable, "session-a", Settings.isolated(), model => {
			reacquired.push(model);
		});
		expect(await resolveApiKeyOnce(owned)).toStartWith("oat-");
		expect(reacquired).toEqual([fresh]);

		// A serialized pick carries no authority of its own: it adopts the row the current catalog
		// publishes under the same selector and base URL, as a fresh pick would.
		const serialized = JSON.parse(JSON.stringify(fable));
		const published = registry.find(provider, fable.id);
		if (!published) throw new Error("republished model missing");
		expect(registry.getModelRequestBinding(serialized)).toBe(registry.getModelRequestBinding(published));
		expect(
			await resolveApiKeyOnce(createReacquiringResolver(registry, serialized, "session-a", Settings.isolated())),
		).toStartWith("oat-");
		// A pick the current catalog does not publish at that endpoint acquires nothing and stays refused.
		const elsewhere = { ...serialized, baseUrl: "https://elsewhere.invalid" };
		expect(registry.getModelRequestBinding(elsewhere)).toBeNull();
		expect(await registry.reacquireCapturedModel(elsewhere, Settings.isolated())).toBeUndefined();
		await expect(
			resolveApiKeyOnce(createReacquiringResolver(registry, elsewhere, "session-a", Settings.isolated())),
		).rejects.toBeInstanceOf(ModelCatalogAuthorityError);
	});
});

test("a session keeps serving its model after the catalog behind it is republished", async () => {
	await withAnthropicRegistry(async (auth, registry, dir) => {
		const fable = registry.find(provider, "claude-fable-5-2");
		if (!fable) throw new Error("fixture model missing");
		const { session } = await createAgentSession({
			cwd: dir,
			agentDir: dir,
			authStorage: auth,
			modelRegistry: registry,
			model: fable,
			sessionManager: SessionManager.inMemory(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
		});
		try {
			const captured = session.model;
			if (!captured) throw new Error("session model missing");

			await auth.credentials.set(provider, [oauthAccount(0), oauthAccount(1), oauthAccount(2)]);
			await registry.refresh("online");
			await expect(registry.getApiKey(captured, session.sessionId)).rejects.toBeInstanceOf(
				ModelCatalogAuthorityError,
			);

			const key = await session.agent.getApiKey?.(captured);
			expect(await resolveApiKeyOnce(key)).toStartWith("oat-");
			expect(session.model).not.toBe(captured);
			expect(session.model?.id).toBe(captured.id);
			expect(await registry.getApiKey(session.model!, session.sessionId)).toStartWith("oat-");
		} finally {
			await session.dispose();
		}
	});
});
