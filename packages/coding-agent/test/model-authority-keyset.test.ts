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

const provider = "mistral";
const modelId = "deepseek-v4-1-flash-1017";

interface Fixture {
	auth: AuthStorage;
	registry: ModelRegistry;
	authPath: string;
	/** Model ids the scripted Mistral catalog publishes; tests may drop one. */
	published: Set<string>;
	/** Bearers the scripted catalog was listed with, in order. */
	listings: string[];
}

function loginKey(index: number) {
	return { type: "api_key" as const, key: `vibe-key-${index}`, source: "login" as const };
}

/** A second process (`omp` login, Vibe sign-in) commits keys to the shared credential store. */
async function addKeysFromAnotherProcess(authPath: string, indices: readonly number[]): Promise<void> {
	const other = await AuthStorage.create(authPath);
	try {
		for (const index of indices) await other.credentials.upsert(provider, loginKey(index));
	} finally {
		other.close();
	}
}

async function withMistralRegistry(run: (fixture: Fixture & { dir: string }) => Promise<void>): Promise<void> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "model-authority-keyset-"));
	const authPath = path.join(dir, "agent.db");
	const auth = await AuthStorage.create(authPath);
	await auth.credentials.upsert(provider, loginKey(1));
	const published = new Set([modelId, "zai-glm-5-3"]);
	const listings: string[] = [];
	const registry = new ModelRegistry(auth, path.join(dir, "models.yml"), {
		cacheDbPath: path.join(dir, "models.db"),
		fetch: async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (!url.startsWith("https://api.mistral.ai/v1/models")) throw new Error("scripted offline");
			listings.push(new Headers(init?.headers).get("authorization") ?? "");
			return Response.json({
				object: "list",
				data: [...published].map(id => ({
					id,
					object: "model",
					created: 1_790_000_000,
					owned_by: "mistralai",
					max_context_length: 131_072,
					capabilities: { completion_chat: true, function_calling: true },
				})),
			});
		},
	});
	try {
		await registry.hydrateCredentialScopedModelCaches();
		await registry.refresh("online-if-uncached");
		await run({ auth, registry, authPath, published, listings, dir });
	} finally {
		auth.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

test("a running session keeps its model after more keys are added to the provider", async () => {
	await withMistralRegistry(async ({ registry, authPath }) => {
		const captured = registry.find(provider, modelId);
		if (!captured) throw new Error("fixture model missing");
		const replaced: unknown[] = [];
		const session = createReacquiringResolver(registry, captured, "session-a", Settings.isolated(), fresh => {
			replaced.push(fresh);
		});
		expect(await resolveApiKeyOnce(session)).toBe("vibe-key-1");

		await addKeysFromAnotherProcess(authPath, [2, 3, 4, 5, 6, 7, 8, 9, 10]);

		// The next turn is served: the provider is rediscovered under the new key set and the
		// same selector is reacquired, with no user-visible error and no manual refresh.
		expect(await resolveApiKeyOnce(session)).toStartWith("vibe-key-");
		expect(replaced).toHaveLength(1);
		const fresh = replaced[0] as typeof captured;
		expect([fresh.provider, fresh.id, fresh.baseUrl]).toEqual([captured.provider, captured.id, captured.baseUrl]);
		// The reacquired model holds a current binding: later requests (a fresh resolver, a
		// subagent spawned now) are served without another reacquisition.
		expect(await registry.getApiKey(fresh, "session-a")).toStartWith("vibe-key-");
		const later = registry.find(provider, modelId);
		if (!later) throw new Error("model dropped from catalog");
		expect(await registry.getApiKey(later, "subagent-b")).toStartWith("vibe-key-");
	});
});

test("a model the rediscovered catalog no longer publishes stays refused after a key change", async () => {
	await withMistralRegistry(async ({ registry, authPath, published }) => {
		const captured = registry.find(provider, modelId);
		if (!captured) throw new Error("fixture model missing");
		const session = createReacquiringResolver(registry, captured, "session-a", Settings.isolated());
		expect(await resolveApiKeyOnce(session)).toBe("vibe-key-1");

		published.delete(modelId);
		await addKeysFromAnotherProcess(authPath, [2, 3]);

		const refused = resolveApiKeyOnce(session);
		await expect(refused).rejects.toBeInstanceOf(ModelCatalogAuthorityError);
		await expect(refused).rejects.toThrow(`refresh discovery and reacquire the model: ${provider}/${modelId}`);
		expect(registry.find(provider, modelId)).toBeUndefined();
	});
});

test("a subagent spawned after the key change runs on the catalog row it picked before rediscovery", async () => {
	await withMistralRegistry(async ({ auth, registry, authPath, listings, dir }) => {
		await addKeysFromAnotherProcess(authPath, [2, 3, 4]);
		// Nothing has rediscovered Mistral yet: the row a new subagent picks still carries the
		// binding attested for the single original key.
		const picked = registry.find(provider, modelId);
		if (!picked) throw new Error("fixture model missing");
		const listedBefore = listings.length;
		const { session } = await createAgentSession({
			cwd: dir,
			agentDir: dir,
			authStorage: auth,
			modelRegistry: registry,
			model: picked,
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
			const key = await session.agent.getApiKey?.(captured);
			expect(await resolveApiKeyOnce(key)).toStartWith("vibe-key-");
			expect(session.model?.id).toBe(modelId);
			expect(await registry.getApiKey(session.model!, session.sessionId)).toStartWith("vibe-key-");
			// One rediscovery under the new key set served the reacquisition.
			expect(listings.length).toBe(listedBefore + 1);
		} finally {
			await session.dispose();
		}
	});
});
