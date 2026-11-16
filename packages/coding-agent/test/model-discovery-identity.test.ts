import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { resolveApiKeyOnce } from "@oh-my-pi/pi-ai/auth-retry";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import { ModelCatalogAuthorityError, ModelRegistry } from "../src/config/model-registry";
import { resolveModelScope } from "../src/config/model-resolver";

for (const scenario of ["missing-switch", "existing-switch", "logout", "inflight-switch", "inflight-logout"] as const) {
	test(`credential-scoped catalog rejects obsolete identity: ${scenario}`, async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "model-discovery-identity-"));
		const config = path.join(dir, "models.json");
		const cacheDbPath = path.join(dir, "models.db");
		if (scenario === "existing-switch") fs.writeFileSync(config, '{"providers":{}}');
		const auth = await AuthStorage.create(":memory:");
		const provider = "github-copilot";
		const keyA = "ghp_identity_fixture_a";
		const keyB = "ghp_identity_fixture_b";
		auth.keys.setRuntime(provider, keyA);
		for (const [key, id] of [
			[keyA, "identity-only-a"],
			[keyB, "identity-only-b"],
		]) {
			const model = buildModel({
				id,
				name: id,
				provider,
				api: "openai-completions",
				baseUrl: "https://fixture.invalid/v1",
				reasoning: false,
				input: ["text"],
				contextWindow: 32_768,
				maxTokens: 4_096,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			});
			writeModelCache(
				resolveModelCacheProviderId(provider, { apiKey: key }),
				Date.now(),
				[model],
				true,
				"",
				cacheDbPath,
			);
		}
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const registry = new ModelRegistry(auth, config, {
			cacheDbPath,
			fetch: async () => {
				entered.resolve();
				await release.promise;
				throw new Error("scripted offline");
			},
		});
		let running: Promise<void> | undefined;
		try {
			await registry.hydrateCredentialScopedModelCaches();
			const original = registry.find(provider, "identity-only-a");
			expect(original).toBeDefined();
			if (!original) throw new Error("fixture model missing");
			if (scenario.endsWith("switch") && !scenario.startsWith("inflight")) auth.keys.setRuntime(provider, keyB);
			if (scenario === "logout") auth.keys.removeRuntime(provider);
			running = registry.refresh("online");
			await entered.promise;
			if (scenario === "inflight-switch") {
				auth.keys.setRuntime(provider, keyB);
				await registry.refreshProvider(provider, "offline");
			}
			if (scenario === "inflight-logout") auth.keys.removeRuntime(provider);
			expect(registry.getAvailable().some(model => model.provider === provider && model.id === original.id)).toBe(
				false,
			);
			expect(await resolveModelScope([`${provider}/${original.id}`], registry)).toEqual([]);
			await expect(registry.getApiKey(original)).rejects.toBeInstanceOf(ModelCatalogAuthorityError);
			await expect(
				registry.getApiKeyWithCredentialForProvider(provider, undefined, { modelId: original.id }),
			).rejects.toBeInstanceOf(ModelCatalogAuthorityError);
			release.resolve();
			await running;
			const available = registry
				.getAvailable()
				.filter(model => model.provider === provider && model.id.startsWith("identity-only-"));
			expect(available.map(model => model.id)).toEqual(scenario.endsWith("switch") ? ["identity-only-b"] : []);
		} finally {
			release.resolve();
			await running;
			auth.close();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
}

for (const scenario of [
	"command-switch",
	"config-switch",
	"endpoint-switch",
	"shared-id",
	"command-inflight",
	"same-identity-clones",
] as const) {
	test(`captured model and resolver retain authority: ${scenario}`, async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "model-discovery-authority-"));
		const config = path.join(dir, "models.json");
		const cacheDbPath = path.join(dir, "models.db");
		const provider = "github-copilot";
		const keyA = "ghp_authority_fixture_a";
		const keyB = "ghp_authority_fixture_b";
		const command = scenario.startsWith("command");
		const endpoint = scenario === "endpoint-switch";
		const shared = scenario === "shared-id";
		const stable = scenario === "same-identity-clones";
		const auth = await AuthStorage.create(":memory:");
		let commandKey = keyA;
		if (shared || stable) auth.keys.setRuntime(provider, keyA);
		else
			fs.writeFileSync(
				config,
				JSON.stringify({
					providers: {
						[provider]: {
							apiKey: command ? "!fixture-command" : keyA,
							...(endpoint ? { baseUrl: "https://old.fixture.invalid" } : {}),
						},
					},
				}),
			);
		for (const [key, id, baseUrl] of [
			[keyA, "captured-only-a", "https://account-a.invalid/v1"],
			[keyB, shared ? "captured-only-a" : "captured-only-b", "https://account-b.invalid/v1"],
		]) {
			writeModelCache(
				resolveModelCacheProviderId(provider, {
					apiKey: key,
					...(endpoint && key === keyA ? { baseUrl: "https://old.fixture.invalid" } : {}),
				}),
				Date.now(),
				[
					buildModel({
						id,
						name: id,
						provider,
						api: "openai-completions",
						baseUrl,
						reasoning: false,
						input: ["text"],
						contextWindow: 32_768,
						maxTokens: 4_096,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					}),
				],
				true,
				"",
				cacheDbPath,
			);
		}
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const registry = new ModelRegistry(auth, config, {
			cacheDbPath,
			fetch: async () => {
				entered.resolve();
				await release.promise;
				throw new Error("scripted offline");
			},
		});
		// Model an already completed command cache; offline hydration must not execute a command.
		if (command)
			auth.keys.setResolver(
				async () => commandKey,
				undefined,
				async () => commandKey,
			);
		let running: Promise<void> | undefined;
		try {
			await registry.hydrateCredentialScopedModelCaches();
			const old = registry.find(provider, "captured-only-a");
			if (!old) throw new Error("fixture model missing");
			const resolver = registry.resolver(old);
			expect(await registry.getApiKey(old)).toBe(keyA);
			if (stable) {
				expect(await registry.getApiKey({ ...old })).toBe(keyA);
				expect(await resolveApiKeyOnce(registry.resolver(provider, { modelId: old.id }))).toBe(keyA);
				await expect(registry.getApiKey({ ...old, baseUrl: "https://retarget.invalid" })).rejects.toBeInstanceOf(
					ModelCatalogAuthorityError,
				);
				// omp-ng: a clone carries no binding and re-attests to the row the registry publishes now under the same
				// provider, id and endpoint (same account here), instead of failing as obsolete.
				expect(await registry.getApiKey(structuredClone(old))).toBe(keyA);
				const capture = registry.getModelRequestBinding(old);
				if (!capture) throw new Error("fixture capture missing");
				await expect(
					registry.getApiKeyWithCredentialForProvider(provider, undefined, {
						modelId: old.id,
						baseUrl: old.baseUrl,
						catalogBinding: { ...capture, authIdentity: undefined },
					}),
				).rejects.toBeInstanceOf(ModelCatalogAuthorityError);
			} else if (scenario === "command-switch") commandKey = keyB;
			else if (shared) auth.keys.setRuntime(provider, keyB);
			else if (!command) {
				const mtime = fs.statSync(config).mtimeMs;
				fs.writeFileSync(
					config,
					JSON.stringify({
						providers: {
							[provider]: {
								apiKey: endpoint ? keyA : keyB,
								...(endpoint ? { baseUrl: "https://new.fixture.invalid" } : {}),
							},
						},
					}),
				);
				fs.utimesSync(config, new Date(mtime + 2_000), new Date(mtime + 2_000));
			}
			running = registry.refresh(
				"online",
				scenario === "command-switch" ? { refreshCommandCredentials: true } : undefined,
			);
			await entered.promise;
			if (scenario === "command-inflight") {
				commandKey = keyB;
				await registry.refreshProvider(provider, "offline");
				expect(registry.getAvailable().some(model => model.id === "captured-only-b")).toBe(true);
			}
			if (stable) {
				expect(await registry.getApiKey(old)).toBe(keyA);
				expect(await resolveApiKeyOnce(resolver)).toBe(keyA);
			} else {
				await expect(registry.getApiKey(old)).rejects.toBeInstanceOf(ModelCatalogAuthorityError);
				await expect(resolveApiKeyOnce(resolver)).rejects.toBeInstanceOf(ModelCatalogAuthorityError);
			}
			release.resolve();
			await running;
			if (stable) {
				expect(await registry.getApiKey(old)).toBe(keyA);
				expect(await resolveApiKeyOnce(resolver)).toBe(keyA);
			} else {
				await expect(registry.getApiKey(old)).rejects.toBeInstanceOf(ModelCatalogAuthorityError);
				await expect(resolveApiKeyOnce(resolver)).rejects.toBeInstanceOf(ModelCatalogAuthorityError);
			}
			if (!stable && !endpoint) {
				const fresh = registry.find(provider, shared ? "captured-only-a" : "captured-only-b");
				if (!fresh) throw new Error("new account model missing");
				expect(await registry.getApiKey(fresh)).toBe(keyB);
			}
		} finally {
			release.resolve();
			await running;
			auth.close();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
}
