import { afterAll, beforeAll, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Api, AuthStorage, Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resolveModelRoleValue, resolveModelScope } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	buildSessionOptions,
	rebuildScopedModels,
	rebuildScopedModelsAfterDiscovery,
	resolveScopedModels,
	type ScopedModelSink,
	toSessionScopedModels,
} from "@oh-my-pi/pi-coding-agent/main";
import { createSetupHost } from "@oh-my-pi/pi-coding-agent/modes/setup";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AuthStorage as SessionAuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

function model(id: string): Model<Api> {
	return buildModel({
		id,
		name: id,
		api: "anthropic-messages",
		provider: "prov",
		baseUrl: "https://example.com",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8_192,
	});
}

/** Mutable stand-in for {@link ModelRegistry}: `available` grows to mimic provider discovery. */
class FakeRegistry {
	available: Model<Api>[];
	discoverableProviders = ["prov"];
	refreshCalls = 0;
	onRefresh: (() => void) | undefined;
	constructor(initial: Model<Api>[], onRefresh?: () => void) {
		this.available = initial;
		this.onRefresh = onRefresh;
	}
	getAvailable(): Model<Api>[] {
		return this.available;
	}
	getDiscoverableProviders(): string[] {
		return this.discoverableProviders;
	}
	async refresh(): Promise<void> {
		this.refreshCalls += 1;
		this.onRefresh?.();
	}
	async awaitBackgroundRefresh(): Promise<void> {
		this.onRefresh?.();
	}
}

class FakeSession implements ScopedModelSink {
	isDisposed = false;
	scopedModels: ReadonlyArray<{ model: Model; thinkingLevel?: ThinkingLevel }>;
	setCalls = 0;
	constructor(initial: ReadonlyArray<{ model: Model; thinkingLevel?: ThinkingLevel }>) {
		this.scopedModels = initial;
	}
	setScopedModels(scopedModels: Array<{ model: Model; thinkingLevel?: ThinkingLevel }>): void {
		this.setCalls += 1;
		this.scopedModels = scopedModels;
	}
}

async function startupScope(
	patterns: string[],
	registry: FakeRegistry,
	settings: Settings,
): Promise<Array<{ model: Model; thinkingLevel?: ThinkingLevel }>> {
	return toSessionScopedModels(await resolveModelScope(patterns, registry, undefined, settings), settings);
}

describe("rebuildScopedModelsAfterDiscovery", () => {
	it("adds an enabledModels model that only materializes after background discovery", async () => {
		const settings = Settings.isolated({ enabledModels: ["prov/a", "prov/b"] });
		const registry = new FakeRegistry([model("a")]);
		// Startup resolves the scope before discovery: `prov/b` is not yet available.
		const session = new FakeSession(await startupScope(["prov/a", "prov/b"], registry, settings));
		expect(session.scopedModels.map(s => s.model.id)).toEqual(["a"]);

		// Background discovery completes and populates the registry.
		registry.available = [model("a"), model("b")];
		await rebuildScopedModelsAfterDiscovery(session, parseArgs([]), registry, settings);

		expect(session.setCalls).toBe(1);
		expect(session.scopedModels.map(s => s.model.id)).toEqual(["a", "b"]);
	});

	it("leaves the scope untouched when discovery adds nothing matching", async () => {
		const settings = Settings.isolated({ enabledModels: ["prov/a", "prov/b"] });
		const registry = new FakeRegistry([model("a"), model("b")]);
		const session = new FakeSession(await startupScope(["prov/a", "prov/b"], registry, settings));
		const before = session.scopedModels;

		// A later discovery pass adds an unrelated, out-of-scope model.
		registry.available = [model("a"), model("b"), model("c")];
		await rebuildScopedModelsAfterDiscovery(session, parseArgs([]), registry, settings);

		expect(session.setCalls).toBe(0);
		expect(session.scopedModels).toBe(before);
	});

	it("activates a scope that resolved empty once background discovery finds its model", async () => {
		const settings = Settings.isolated({ enabledModels: ["prov/b"] });
		const registry = new FakeRegistry([model("a")]);
		// `prov/b` matches nothing at startup, so the session initially looks unscoped.
		const session = new FakeSession(await startupScope(["prov/b"], registry, settings));
		expect(session.scopedModels).toHaveLength(0);

		registry.available = [model("a"), model("b")];
		await rebuildScopedModelsAfterDiscovery(session, parseArgs([]), registry, settings);

		expect(session.setCalls).toBe(1);
		expect(session.scopedModels.map(s => s.model.id)).toEqual(["b"]);
	});

	it("re-resolves an explicit --models scope against the discovery-backed catalog", async () => {
		const settings = Settings.isolated();
		const registry = new FakeRegistry([model("a")]);
		const session = new FakeSession(await startupScope(["prov/a", "prov/b"], registry, settings));
		expect(session.scopedModels.map(s => s.model.id)).toEqual(["a"]);

		registry.available = [model("a"), model("b")];
		await rebuildScopedModelsAfterDiscovery(session, parseArgs(["--models", "prov/a,prov/b"]), registry, settings);

		expect(session.scopedModels.map(s => s.model.id)).toEqual(["a", "b"]);
	});

	it("skips the rebuild once the session is disposed", async () => {
		const settings = Settings.isolated({ enabledModels: ["prov/a", "prov/b"] });
		const registry = new FakeRegistry([model("a")]);
		const session = new FakeSession(await startupScope(["prov/a", "prov/b"], registry, settings));
		session.isDisposed = true;

		registry.available = [model("a"), model("b")];
		await rebuildScopedModelsAfterDiscovery(session, parseArgs([]), registry, settings);

		expect(session.setCalls).toBe(0);
		expect(session.scopedModels.map(s => s.model.id)).toEqual(["a"]);
	});

	it("defers cold-cache discovery-provider selectors until discovery, then resolves them", async () => {
		using dir = TempDir.createSync("@omp-scope-discovery-pending-");
		const auth = await SessionAuthStorage.create(path.join(dir.path(), "auth.db"));
		const warn = vi.spyOn(logger, "warn");
		try {
			auth.keys.setRuntime("alibaba-token-plan", "token-plan-startup-validation-token");
			const registry = new ModelRegistry(auth, path.join(dir.path(), "models.yml"));
			const template = registry.find("alibaba-token-plan", "qwen3.8-max");
			expect(template).toBeDefined();
			const discovered = buildModel({ ...template!, id: "deepseek-v4.1-flash-1017", name: "DeepSeek V4.1 Flash" });
			const patterns = [
				"alibaba-token-plan/qwen3.8-max",
				"alibaba-token-plan/deepseek-v4.1-flash-1017",
				"alibaba-token-plan/no-such-model",
			];
			const settings = Settings.isolated({
				enabledModels: patterns,
				modelRoles: { smol: "alibaba-token-plan/deepseek-v4.1-flash-1017:high" },
			});
			const unmatched = (selector: string) => `No models match pattern "${selector}"`;
			const warnings = () => warn.mock.calls.map(call => call[0]);

			// Cold cache: the static catalog has qwen3.8-max, discovery has not run yet.
			expect(registry.isProviderDiscoveryPending("alibaba-token-plan")).toBe(true);
			const session = new FakeSession(
				toSessionScopedModels(await resolveModelScope(patterns, registry, undefined, settings), settings),
			);
			expect(session.scopedModels.map(s => s.model.id)).toEqual(["qwen3.8-max"]);
			expect(resolveModelRoleValue("@smol", registry.getAvailable(), { settings }).model).toBeUndefined();
			expect(warnings()).not.toContain(unmatched("alibaba-token-plan/deepseek-v4.1-flash-1017"));
			expect(warnings()).not.toContain(unmatched("alibaba-token-plan/no-such-model"));

			// Discovery publishes the provider catalog; the real background refresh picks it up offline.
			// An authenticated endpoint's rows live under the identity its key attests and the
			// provider's configuration inputs (none here); a legacy unscoped row is quarantined.
			const bound = await auth.keys.peekWithBinding("alibaba-token-plan", { allowCommandExecution: false });
			if (!bound) throw new Error("Expected the runtime key to attest alibaba-token-plan discovery");
			const configIdentity = Bun.SHA256.hash(JSON.stringify([undefined, undefined, undefined]), "hex");
			writeModelCache(
				`${resolveModelCacheProviderId("alibaba-token-plan")}:auth:${bound.binding.cacheIdentity}:config:${configIdentity}`,
				Date.now(),
				[template!, discovered],
				true,
				"",
				path.join(dir.path(), "models.db"),
			);
			registry.refreshInBackground("offline");
			await rebuildScopedModelsAfterDiscovery(session, parseArgs([]), registry, settings);

			expect(registry.isProviderDiscoveryPending("alibaba-token-plan")).toBe(false);
			expect(session.scopedModels.map(s => s.model.id)).toEqual(["qwen3.8-max", "deepseek-v4.1-flash-1017"]);
			expect(resolveModelRoleValue("@smol", registry.getAvailable(), { settings }).model?.id).toBe(
				"deepseek-v4.1-flash-1017",
			);
			expect(warnings()).not.toContain(unmatched("alibaba-token-plan/deepseek-v4.1-flash-1017"));
			// A selector discovery never supplied is reported once discovery settled.
			expect(warnings().filter(message => message === unmatched("alibaba-token-plan/no-such-model"))).toHaveLength(
				1,
			);
		} finally {
			warn.mockRestore();
			auth.close();
		}
	});

	it("reports a pending-provider typo once a failed background refresh settles", async () => {
		using dir = TempDir.createSync("@omp-scope-discovery-failed-");
		const auth = await SessionAuthStorage.create(path.join(dir.path(), "auth.db"));
		const warn = vi.spyOn(logger, "warn");
		try {
			auth.keys.setRuntime("alibaba-token-plan", "token-plan-startup-validation-token");
			const registry = new ModelRegistry(auth, path.join(dir.path(), "models.yml"));
			const patterns = ["alibaba-token-plan/qwen3.8-max", "alibaba-token-plan/genuine-typo"];
			const settings = Settings.isolated({ enabledModels: patterns });
			const typoWarning = 'No models match pattern "alibaba-token-plan/genuine-typo"';

			const session = new FakeSession(
				toSessionScopedModels(await resolveModelScope(patterns, registry, undefined, settings), settings),
			);
			// Scope resolution materializes the cold catalog: the provider is `idle`.
			expect(registry.isProviderDiscoveryPending("alibaba-token-plan")).toBe(true);
			expect(warn.mock.calls.map(call => call[0])).not.toContain(typoWarning);

			// Discovery fails outright: the provider never leaves `idle`.
			vi.spyOn(registry, "refresh").mockRejectedValue(new Error("discovery offline"));
			registry.refreshInBackground();
			await rebuildScopedModelsAfterDiscovery(session, parseArgs([]), registry, settings);

			expect(registry.getProviderDiscoveryState("alibaba-token-plan")?.status).toBe("idle");
			expect(registry.isProviderDiscoveryPending("alibaba-token-plan")).toBe(false);
			expect(warn.mock.calls.filter(call => call[0] === typoWarning)).toHaveLength(1);
		} finally {
			warn.mockRestore();
			auth.close();
		}
	});

	it("still warns at once for unmatched selectors on providers without pending discovery", async () => {
		const warn = vi.spyOn(logger, "warn");
		try {
			const registry = Object.assign(new FakeRegistry([model("a")]), {
				isProviderDiscoveryPending: (provider: string) => provider === "pending",
			});
			await resolveModelScope(["prov/missing", "pending/missing"], registry, undefined, Settings.isolated());
			expect(warn.mock.calls.map(call => call[0])).toEqual(['No models match pattern "prov/missing"']);
		} finally {
			warn.mockRestore();
		}
	});
});

describe("rebuildScopedModels after login", () => {
	it("adds a newly available allowed model to the existing scope", async () => {
		const settings = Settings.isolated();
		const registry = new FakeRegistry([model("a")]);
		const session = new FakeSession(await startupScope(["prov/a", "prov/b"], registry, settings));

		registry.available = [model("a"), model("b")];
		await rebuildScopedModels(session, parseArgs(["--models", "prov/a,prov/b"]), registry, settings);

		expect(session.scopedModels.map(entry => entry.model.id)).toEqual(["a", "b"]);
	});

	it("keeps a newly available model outside the explicit CLI scope", async () => {
		const settings = Settings.isolated({ enabledModels: ["prov/*"] });
		const registry = new FakeRegistry([model("a")]);
		const session = new FakeSession(await startupScope(["prov/a"], registry, settings));

		registry.available = [model("a"), model("b")];
		await rebuildScopedModels(session, parseArgs(["--models", "prov/a"]), registry, settings);

		expect(session.scopedModels.map(entry => entry.model.id)).toEqual(["a"]);
	});

	it("uses the current enabledModels scope when no CLI scope is provided", async () => {
		const settings = Settings.isolated({ enabledModels: ["prov/a", "prov/b"] });
		const registry = new FakeRegistry([model("a")]);
		const session = new FakeSession(await startupScope(["prov/a"], registry, settings));

		registry.available = [model("a"), model("b")];
		await rebuildScopedModels(session, parseArgs([]), registry, settings);

		expect(session.scopedModels.map(entry => entry.model.id)).toEqual(["a", "b"]);
	});

	it("makes setup-discovered models selectable without changing the active model", async () => {
		const settings = Settings.isolated({ enabledModels: ["prov/*"] });
		const active = model("a");
		const refreshed: string[] = [];
		const registry = Object.assign(new FakeRegistry([active]), {
			async refreshProvider(this: FakeRegistry, provider: string) {
				refreshed.push(provider);
				this.available = [active, model("b")];
			},
		});
		const session = new FakeSession([{ model: active }]);
		const ctx = {
			settings,
			session: {
				model: active,
				modelRegistry: registry,
				refreshScopedModels: async () => {
					await rebuildScopedModels(session, parseArgs([]), registry, settings);
				},
			},
		};

		await createSetupHost(ctx as unknown as InteractiveModeContext).refreshProvider("prov");

		expect(session.scopedModels.map(entry => entry.model.id)).toEqual(["a", "b"]);
		expect(ctx.session.model).toBe(active);

		// An OAuth alias refreshes the provider its credential is stored under.
		await createSetupHost(ctx as unknown as InteractiveModeContext).refreshProvider("openai-codex-device");
		expect(refreshed).toEqual(["prov", "openai-codex"]);
	});
});

describe("resolveScopedModels", () => {
	it("refreshes a collapsed all-discovery --models scope before session model selection", async () => {
		const settings = Settings.isolated();
		const registry = new FakeRegistry([], () => {
			registry.available = [model("b")];
		});

		const scoped = await resolveScopedModels(parseArgs(["--models", "prov/b"]), registry, settings);

		expect(registry.refreshCalls).toBe(1);
		expect(scoped.map(entry => entry.model.id)).toEqual(["b"]);
	});
});

describe("buildSessionOptions --models scope selection", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;

	beforeAll(async () => {
		tempDir = await TempDir.create("@main-rebuild-scoped-models-");
		authStorage = createInMemoryAuthStorage();
	});

	afterAll(async () => {
		authStorage.close();
		await tempDir.remove();
	});

	function registry(): ModelRegistry {
		return new ModelRegistry(authStorage, tempDir.join("models.yml"));
	}

	it("defers a --models scope that resolved empty to the SDK modelPattern path", async () => {
		const parsed = parseArgs(["--models", "extprov/model-x,extprov/model-y"]);

		// Empty `scopedModels` mimics an all-extension scope: the provider is not
		// registered until createAgentSession, so nothing matched at startup.
		const options = await buildSessionOptions(parsed, [], SessionManager.inMemory(), registry(), Settings.isolated());

		expect(options.model).toBeUndefined();
		expect(options.modelPattern).toEqual(["extprov/model-x", "extprov/model-y"]);
		expect(options.scopedModels).toBeUndefined();
	});

	it("pins the first scoped model and sets no deferred pattern when the scope resolved", async () => {
		const parsed = parseArgs(["--models", "prov/a"]);
		const scoped = await resolveModelScope(["prov/a"], { getAvailable: () => [model("a")] }, undefined);

		const options = await buildSessionOptions(
			parsed,
			scoped,
			SessionManager.inMemory(),
			registry(),
			Settings.isolated(),
		);

		expect(options.modelPattern).toBeUndefined();
		expect(options.model?.id).toBe("a");
		expect(options.rebindModelAfterDiscovery).toBe(true);
		expect(options.scopedModels?.map(entry => entry.model.id)).toEqual(["a"]);
	});
});
