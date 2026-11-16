import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { MessageChannel } from "node:worker_threads";
import { AuthStorage, SqliteAuthCredentialStore, type UsageLimit, type UsageReport } from "@oh-my-pi/pi-ai";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import { ModelRegistry } from "../../src/config/model-registry";
import {
	getProviderInFlight,
	incrementProviderInFlight,
	resetProviderInFlightForTests,
} from "../../src/routing/capacity";
import { anthropicSlowModeLanes } from "../../src/session/anthropic-slow-mode";
import type { MainThreadLink } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import type { WorkerPeer } from "../../src/thread/services";
import { authService } from "../../src/thread/services/auth";
import type { AuthProbe, AuthTestGlobals } from "../fixtures/auth-service-worker";

const PROVIDER = "unit-oauth-thread";
const LANE = "cred:thread-test";

function oauthCredential(suffix: string) {
	return {
		type: "oauth" as const,
		access: `access-${suffix}`,
		refresh: `refresh-${suffix}`,
		expires: Date.now() + 60 * 60_000,
		accountId: `acc-${suffix}`,
		email: `${suffix}@example.com`,
	};
}

describe("auth thread service", () => {
	let tempDir = "";
	let store: SqliteAuthCredentialStore;
	let storage: AuthStorage;
	let registry: ModelRegistry;
	let worker: Worker | undefined;
	let link: MainThreadLink | undefined;
	let peer: WorkerPeer;
	let probe: AuthProbe;

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-auth-thread-"));
		store = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
		storage = new AuthStorage(store);
		vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (provider, credentials) => {
			const credential = credentials[provider];
			return credential ? { newCredentials: credential, apiKey: credential.access } : null;
		});
		const modelsPath = path.join(tempDir, "models.json");
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					"unit-mirror": {
						baseUrl: "https://unit-mirror.example.invalid/v1",
						api: "openai-completions",
						apiKey: "mirror-config-key",
						models: [{ id: "mirror-model", name: "Mirror Model" }],
					},
				},
			}),
		);
		registry = new ModelRegistry(storage, modelsPath, { cacheDbPath: path.join(tempDir, "models.db") });

		const spawned = new Worker(new URL("../fixtures/auth-service-worker.ts", import.meta.url).href, {
			type: "module",
		});
		worker = spawned;
		const channel = new MessageChannel();
		const counter = new SharedArrayBuffer(4);
		const { promise: ready, resolve: onReady } = Promise.withResolvers<void>();
		const readyListener = (event: MessageEvent): void => {
			if (event.data?.ready) {
				spawned.removeEventListener("message", readyListener);
				onReady();
			}
		};
		spawned.addEventListener("message", readyListener);
		spawned.postMessage({ sync: channel.port2, counter }, [channel.port2]);
		await ready;
		const mainLink: MainThreadLink = new RpcLink(
			{
				send: frame => spawned.postMessage(frame),
				listen: handler => {
					const listener = (event: MessageEvent<RpcFrame>): void => handler(event.data);
					spawned.addEventListener("message", listener);
					return () => spawned.removeEventListener("message", listener);
				},
			},
			{ name: "main↔auth-fixture", syncReplies: { port: channel.port1, counter: new Int32Array(counter) } },
		);
		link = mainLink;
		mainLink.handle("ping", nonce => nonce);
		peer = { threadId: "w1", link: mainLink };
		authService.installMain?.(peer);
		const { promise: probed, resolve: onProbe } = Promise.withResolvers<AuthProbe>();
		const test: AuthTestGlobals = { storage, ready: received => onProbe(received) };
		await mainLink.call("boot", { [authService.name]: authService.globals?.(peer), test });
		probe = await probed;
	});

	afterEach(async () => {
		link?.close("test done");
		link = undefined;
		await worker?.terminate();
		worker = undefined;
		anthropicSlowModeLanes.lane(LANE).reset();
		vi.restoreAllMocks();
		storage.close();
		await fs.rm(tempDir, { recursive: true, force: true });
	});

	async function storeAccounts(): Promise<{ a: number; b: number }> {
		await storage.credentials.set(PROVIDER, [oauthCredential("a"), oauthCredential("b")]);
		const [a, b] = storage.oauth.accounts(PROVIDER);
		if (!a || !b) throw new Error("expected two stored accounts");
		return { a: a.credentialId, b: b.credentialId };
	}

	it("hands the worker one canonical AuthStorage that resolves on the main instance", async () => {
		const { b } = await storeAccounts();
		expect(await probe.sameStorage(storage)).toBe(true);
		expect(storage.sessions.pin(PROVIDER, "pinned", b)).toBe(true);

		expect(await probe.key(PROVIDER, "pinned")).toBe("access-b");
		expect(await probe.accountId(PROVIDER, "pinned")).toBe("acc-b");
	});

	it("restricts main lookups with a worker lease until the worker unrestricts", async () => {
		const { a, b } = await storeAccounts();
		const handle = await probe.restrict(PROVIDER, "child", ["account:acc-b"]);

		expect(storage.sessions.permits(PROVIDER, "child", a)).toBe(false);
		expect(await storage.keys.get(PROVIDER, "child")).toBe("access-b");
		expect(await probe.key(PROVIDER, "child")).toBe("access-b");

		await probe.unrestrict(PROVIDER, "child", handle);
		expect(storage.sessions.permits(PROVIDER, "child", a)).toBe(true);
		expect(storage.sessions.permits(PROVIDER, "child", b)).toBe(true);
	});

	it("rebuilds main-thread auth errors by class in the worker", async () => {
		await storeAccounts();
		await probe.restrict(PROVIDER, "nowhere", ["account:acc-z"]);

		const outcome = await probe.keyError(PROVIDER, "nowhere");
		expect(outcome.missingApiKey).toBe(true);
		expect(outcome.message).toContain(`No API key for provider: ${PROVIDER}`);
	});

	it("releases every lease a worker holds when it exits", async () => {
		const { a } = await storeAccounts();
		await probe.restrict(PROVIDER, "orphan", ["account:acc-b"]);
		expect(storage.sessions.permits(PROVIDER, "orphan", a)).toBe(false);

		authService.onWorkerExit?.(peer, "crashed");
		expect(storage.sessions.permits(PROVIDER, "orphan", a)).toBe(true);
	});

	it("delivers main credential events to worker listeners until they unsubscribe", async () => {
		await probe.watchGenerations();
		await storeAccounts();
		// Frames to the worker are ordered: the listener call lands before this read.
		expect((await probe.generations()).at(-1)).toBe(storage.credentials.generation);

		await probe.unwatchGenerations();
		const seen = (await probe.generations()).length;
		await storage.credentials.remove(PROVIDER);
		expect((await probe.generations()).length).toBe(seen);
	});

	it("answers worker auth availability from one cached batch until main's credentials change", async () => {
		// Main lists stored providers once per batch.
		const batches = vi.spyOn(storage.credentials, "all");
		const keyless = vi.spyOn(storage.keys, "keyless");
		// The first lookup brings every bundled provider along with the asked one.
		expect(await probe.sourceKinds([PROVIDER, "anthropic", "openai"])).toHaveLength(3);
		expect(batches).toHaveBeenCalledTimes(1);
		const answered = new Set(keyless.mock.calls.map(([provider]) => provider));
		for (const provider of [PROVIDER, "anthropic", "openai"]) expect(answered.has(provider)).toBe(true);

		// A provider main did not list costs an answer of its own, not another batch.
		expect(await probe.sourceKinds([PROVIDER, "unit-other"])).toEqual([undefined, undefined]);
		expect(await probe.sourceKinds([PROVIDER, "unit-other", "anthropic"])).toHaveLength(3);
		expect(batches).toHaveBeenCalledTimes(1);

		// The generation bump reaches the worker before this probe call (frames are ordered).
		await storeAccounts();
		expect(await probe.sourceKinds([PROVIDER, "unit-other"])).toEqual(["oauth", undefined]);
		expect(batches).toHaveBeenCalledTimes(2);
	});

	it("resolves a worker's OAuth identity from main once main stores an account after the worker saw none", async () => {
		expect(await probe.accountId(PROVIDER, "pinned")).toBeUndefined();

		const { b } = await storeAccounts();
		expect(storage.sessions.pin(PROVIDER, "pinned", b)).toBe(true);
		expect(await probe.key(PROVIDER, "pinned")).toBe("access-b");
		expect(await probe.accountId(PROVIDER, "pinned")).toBe("acc-b");
	});

	it("mirrors the main ModelRegistry locally over the shared AuthStorage", async () => {
		const first = await probe.registry(registry);
		expect(first).toEqual({
			local: true,
			canonical: true,
			sharesAuth: true,
			hasModel: true,
			apiKey: "mirror-config-key",
		});
		expect((await probe.registry(registry)).canonical).toBe(true);
		// The mirror never clears or reinstalls the key config main's registry owns.
		expect(await storage.keys.get("unit-mirror")).toBe("mirror-config-key");
	});

	it("shares the main thread's slow-mode lane state", async () => {
		const observed = await probe.observeWrapUp(LANE);
		expect(observed).toEqual({ remoteLane: true, stage: "wrap_up" });
		expect(anthropicSlowModeLanes.lane(LANE).status()?.stage).toBe("wrap_up");
	});

	it("returns the usage-limit mark's free sibling ids to a worker", async () => {
		await storage.credentials.set(PROVIDER, [oauthCredential("a"), oauthCredential("b"), oauthCredential("c")]);
		const [a, b, c] = storage.oauth.accounts(PROVIDER);
		if (!a || !b || !c) throw new Error("expected three stored accounts");
		// Account b is out of quota for days; a just failed; only c can serve next.
		await storage.limits.markReached(PROVIDER, undefined, {
			credentialId: b.credentialId,
			modelId: "thread-model",
			retryAfterMs: 100 * 60 * 60_000,
			providerTimed: true,
		});

		const mark = await probe.markReached(PROVIDER, "worker-session", {
			credentialId: a.credentialId,
			modelId: "thread-model",
			retryAfterMs: 5 * 60 * 60_000,
			providerTimed: true,
		});
		expect(mark.switched).toBe(true);
		expect(mark.availableCredentialIds).toEqual([c.credentialId]);
		// Main persisted the block the worker's mark created.
		expect(storage.blocks.list([a.credentialId]).some(block => block.blockedUntilMs > Date.now())).toBe(true);
	});

	it("enforces * wildcard and !exclusion pools for a worker session and adopts accounts added on main", async () => {
		const { a, b } = await storeAccounts();
		storage.keys.setRuntime(PROVIDER, "runtime-key");
		const handle = await probe.restrict(PROVIDER, "worker-pooled", ["*", "!account:acc-a"]);

		expect(await probe.permits(PROVIDER, "worker-pooled", a)).toBe(false);
		expect(await probe.permits(PROVIDER, "worker-pooled", b)).toBe(true);
		expect(await probe.key(PROVIDER, "worker-pooled")).toBe("access-b");
		// Unrestricted sessions still use the runtime key.
		expect(await probe.key(PROVIDER, "worker-unpooled")).toBe("runtime-key");

		// A malformed restriction from the worker throws ConfigurationError and leaves the existing pool intact.
		const bad = await probe.restrictError(PROVIDER, "worker-pooled", ["!*"]);
		expect(bad.configurationError).toBe(true);
		expect(await probe.permits(PROVIDER, "worker-pooled", a)).toBe(false);
		expect(await probe.permits(PROVIDER, "worker-pooled", b)).toBe(true);

		// An account logged in on main after the worker installed its restriction is admitted live.
		await storage.credentials.upsert(PROVIDER, oauthCredential("c"));
		const c = storage.oauth.accounts(PROVIDER, "worker-pooled").find(account => account.accountId === "acc-c");
		if (!c) throw new Error("expected newly added account c");
		expect(await probe.permits(PROVIDER, "worker-pooled", c.credentialId)).toBe(true);
		await storage.credentials.disable(b, "test");
		expect(await probe.key(PROVIDER, "worker-pooled")).toBe("access-c");

		await probe.unrestrict(PROVIDER, "worker-pooled", handle);
		expect(await probe.permits(PROVIDER, "worker-pooled", a)).toBe(true);
	});

	it("evicts a worker subagent's inherited warm automatic pin when a sibling becomes drain-urgent", async () => {
		const hourMs = 60 * 60_000;
		const weekMs = 7 * 24 * hourMs;
		const windowLimit = (windowId: "5h" | "7d", used: number, resetHours: number): UsageLimit => ({
			id: `anthropic:${windowId}`,
			label: windowId,
			scope: { provider: "anthropic", windowId, shared: true },
			window: {
				id: windowId,
				label: windowId,
				durationMs: windowId === "5h" ? 5 * hourMs : weekMs,
				resetsAt: Date.now() + resetHours * hourMs,
			},
			amount: {
				unit: "percent",
				used: used * 100,
				limit: 100,
				remaining: 100 - used * 100,
				usedFraction: used,
				remainingFraction: 1 - used,
			},
			status: used >= 1 ? "exhausted" : used >= 0.9 ? "warning" : "ok",
		});
		const reports = new Map<string, UsageReport>();
		const setAnthropicUsage = (accountId: string, weekUsed: number, weekResetHours: number) => {
			reports.set(accountId, {
				provider: "anthropic",
				fetchedAt: Date.now(),
				limits: [windowLimit("5h", 0.1, 3), windowLimit("7d", weekUsed, weekResetHours)],
				metadata: { accountId },
			});
		};
		await storage.credentials.set("anthropic", [oauthCredential("a"), oauthCredential("b")]);
		storage.setAccountPolicies({
			accountPolicies: [
				{ provider: "anthropic", account: { accountId: "acc-a" }, priority: 10 },
				{ provider: "anthropic", account: { accountId: "acc-b" }, priority: 10 },
			],
			defaultReservePct: 0,
		});
		storage.usage.setProvider("anthropic", {
			id: "anthropic",
			fetchUsage: async params =>
				params.credential.accountId ? (reports.get(params.credential.accountId) ?? null) : null,
		});
		try {
			// Parent starts on acc-a; the worker child inherits that warm automatic pin.
			setAnthropicUsage("acc-a", 0.1, 168);
			setAnthropicUsage("acc-b", 0.5, 168);
			expect(await storage.keys.get("anthropic", "parent-session")).toBe("access-a");
			expect(await probe.inherit("parent-session", "worker-child")).toBeGreaterThanOrEqual(1);

			// Below the 2x hysteresis threshold (b u = 1.0 < 2 * a u = 1.2): worker keeps acc-a.
			setAnthropicUsage("acc-a", 0.5, 140); // u = 0.6
			setAnthropicUsage("acc-b", 0.5, 84); // u = 1.0
			await storage.usage.invalidate("anthropic");
			expect(await probe.key("anthropic", "worker-child")).toBe("access-a");

			// Once acc-b reaches u = 1.5 (>= 2 * 0.6 and >= 1.0, resetting >1h earlier), the worker
			// request evicts the warm automatic pin onto acc-b.
			setAnthropicUsage("acc-b", 0.1, 100.8); // u = 1.5
			await storage.usage.invalidate("anthropic");
			expect(await probe.key("anthropic", "worker-child")).toBe("access-b");
		} finally {
			storage.usage.removeProvider("anthropic");
		}
	});

	it("shares capacity-router in-flight counts across main and worker and releases worker-held slots on worker exit", async () => {
		resetProviderInFlightForTests();
		try {
			expect(getProviderInFlight("anthropic")).toBe(0);
			expect(await probe.inFlight("anthropic")).toBe(0);

			// Increment on main is visible inside the worker.
			const releaseMain = incrementProviderInFlight("anthropic");
			expect(getProviderInFlight("anthropic")).toBe(1);
			expect(await probe.inFlight("anthropic")).toBe(1);

			// Increment inside the worker is visible on main.
			const workerHandle1 = await probe.acquireInFlight("anthropic");
			const workerHandle2 = await probe.acquireInFlight("anthropic");
			expect(getProviderInFlight("anthropic")).toBe(3);
			expect(await probe.inFlight("anthropic")).toBe(3);

			// Releasing one slot in the worker and the main slot leaves 1 worker-held slot.
			await probe.releaseInFlight(workerHandle1);
			releaseMain();
			expect(getProviderInFlight("anthropic")).toBe(1);
			expect(await probe.inFlight("anthropic")).toBe(1);
			void workerHandle2;

			// Terminating the worker automatically releases its remaining in-flight slot via authService.onWorkerExit.
			authService.onWorkerExit?.(peer, "worker crashed");
			expect(getProviderInFlight("anthropic")).toBe(0);
		} finally {
			resetProviderInFlightForTests();
		}
	});

	it("adopts external SQLite credential changes when worker calls credentials.poll()", async () => {
		// Upstream pauses google-antigravity (#18341); this fixture models the user who turned it back on.
		oauthUtils.setUnpausedProviders(["google-antigravity"]);
		const externalWriter = await AuthStorage.create(path.join(tempDir, "agent.db"));
		try {
			expect(await probe.sourceKinds(["google-antigravity"])).toEqual([undefined]);

			await externalWriter.credentials.set("google-antigravity", oauthCredential("ext"));
			const changed = await probe.pollCredentials();
			expect(changed).toBe(true);
			expect(await probe.sourceKinds(["google-antigravity"])).toEqual(["oauth"]);
			expect(await probe.key("google-antigravity", "worker-session")).toBe("access-ext");
		} finally {
			oauthUtils.setUnpausedProviders([]);
			externalWriter.close();
		}
	});
});
