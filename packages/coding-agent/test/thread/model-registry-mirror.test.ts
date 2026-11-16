import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type AuthStorage, type Context, type SimpleStreamOptions, streamSimple } from "@oh-my-pi/pi-ai";
import { setUnpausedProviders } from "@oh-my-pi/pi-ai/oauth";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { ModelRegistry, type ProviderConfigInput } from "../../src/config/model-registry";
import { authService, prewarmModelRegistryMirror } from "../../src/thread/services/auth";
import { type FetchSeen, scriptedFetch } from "../fixtures/model-registry-mirror-fetch";
import type { MirrorProbe, StreamRecord } from "../fixtures/model-registry-mirror-worker";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { type ServiceWorker, startServiceWorker } from "../helpers/service-worker";

const PROVIDER = "unit-runtime-mirror";
const SOURCE = "unit-runtime-mirror-extension";
const DYNAMIC_PROVIDER = "unit-dynamic-mirror";
const DYNAMIC_SOURCE = "unit-dynamic-mirror-extension";

type ModelDefinition = NonNullable<ProviderConfigInput["models"]>[number];

function modelDefinition(id: string): ModelDefinition {
	return {
		id,
		name: `Model ${id}`,
		reasoning: false,
		input: ["text"],
		cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 64_000,
		maxTokens: 4_096,
	};
}

/** Main-thread record of what the custom stream saw. */
interface StreamCalls {
	apiKeys: (string | undefined)[];
	aborted: boolean;
	/** `context.tools` of each request, when recorded. */
	tools?: Context["tools"][];
}

/** `fetch-*` models request this host's `/ok`, `/hold` or `/fail` through the stream's `fetch` option. */
const FETCH_PATHS: Record<string, string> = { "fetch-model": "/ok", "fetch-hold": "/hold", "fetch-fail": "/fail" };

/**
 * A custom `streamSimple` that exists only on the main thread: "hel" + "lo" then done;
 * `hold-model` waits for abort after "hel"; `throw-model` throws before streaming;
 * `fetch-*` models stream the response of a request made with `options.fetch`
 * (status line, then each body chunk), reporting a failure as `<error name>: <message>`.
 */
function mainOnlyStream(calls: StreamCalls): NonNullable<ProviderConfigInput["streamSimple"]> {
	return (model, context, options?: SimpleStreamOptions) => {
		if (model.id === "throw-model") throw new Error("scripted main-thread failure");
		calls.apiKeys.push(typeof options?.apiKey === "string" ? options.apiKey : undefined);
		calls.tools?.push(context.tools);
		const stream = new AssistantMessageEventStream();
		const message = (text: string, stopReason: "stop" | "aborted" | "error", errorMessage?: string) => ({
			role: "assistant" as const,
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: 0,
			content: [{ type: "text" as const, text }],
			stopReason,
			errorMessage,
		});
		const fetchPath = FETCH_PATHS[model.id];
		if (fetchPath) {
			const fetchImpl = options?.fetch;
			if (!fetchImpl) throw new Error(`${model.id} needs a fetch override`);
			void (async () => {
				stream.push({ type: "start", partial: message("", "stop") });
				let text = "";
				const delta = (chunk: string): void => {
					text += chunk;
					stream.push({ type: "text_delta", contentIndex: 0, delta: chunk, partial: message(text, "stop") });
				};
				try {
					const response = await fetchImpl(`https://fetch.example.invalid${fetchPath}`, {
						method: "POST",
						headers: { "x-probe": "from-provider" },
						body: "provider-payload",
						signal: options?.signal,
					});
					delta(`${response.status} ${response.statusText} ${response.headers.get("x-reply")};`);
					const body = response.body;
					if (!body) throw new Error("response has no body");
					const reader = body.getReader();
					const decoder = new TextDecoder();
					for (;;) {
						const { done, value } = await reader.read();
						if (done) break;
						delta(decoder.decode(value));
					}
					stream.push({ type: "done", reason: "stop", message: message(text, "stop") });
				} catch (error) {
					const name = error instanceof Error ? error.name : typeof error;
					const failure = `${name}: ${error instanceof Error ? error.message : String(error)}`;
					const aborted = options?.signal?.aborted === true;
					stream.push({
						type: "error",
						reason: aborted ? "aborted" : "error",
						error: message(text, aborted ? "aborted" : "error", failure),
					});
				}
			})();
			return stream;
		}
		void (async () => {
			stream.push({ type: "start", partial: message("", "stop") });
			await Promise.resolve();
			stream.push({ type: "text_delta", contentIndex: 0, delta: "hel", partial: message("hel", "stop") });
			if (model.id === "hold-model") {
				const signal = options?.signal;
				if (!signal) throw new Error("hold-model needs an abort signal");
				const { promise, resolve } = Promise.withResolvers<void>();
				if (signal.aborted) resolve();
				else signal.addEventListener("abort", () => resolve(), { once: true });
				await promise;
				calls.aborted = true;
				stream.push({ type: "error", reason: "aborted", error: message("hel", "aborted") });
				return;
			}
			await Promise.resolve();
			stream.push({ type: "text_delta", contentIndex: 0, delta: "lo", partial: message("hello", "stop") });
			stream.push({ type: "done", reason: "stop", message: message("hello", "stop") });
		})();
		return stream;
	};
}

function runtimeConfig(calls: StreamCalls): ProviderConfigInput {
	return {
		baseUrl: "https://unit-runtime-mirror.example.invalid/v1",
		api: "unit-runtime-mirror-api",
		apiKey: "runtime-literal-key",
		headers: { "x-runtime": "mirror" },
		streamSimple: mainOnlyStream(calls),
		models: [
			modelDefinition("runtime-model"),
			modelDefinition("hold-model"),
			modelDefinition("throw-model"),
			...Object.keys(FETCH_PATHS).map(modelDefinition),
		],
	};
}

describe("worker model registry mirror", () => {
	let dir = "";
	let authStorage: AuthStorage;
	let registry: ModelRegistry;
	let fixture: ServiceWorker<MirrorProbe>;
	let probe: MirrorProbe;

	beforeEach(async () => {
		dir = path.join(os.tmpdir(), `omp-registry-mirror-${Snowflake.next()}`);
		fs.mkdirSync(dir, { recursive: true });
		authStorage = createInMemoryAuthStorage();
		const modelsPath = path.join(dir, "models.yml");
		fs.writeFileSync(modelsPath, "providers: {}\n");
		registry = new ModelRegistry(authStorage, modelsPath, { cacheDbPath: path.join(dir, "models.db") });
		fixture = await startServiceWorker<MirrorProbe>(
			new URL("../fixtures/model-registry-mirror-worker.ts", import.meta.url),
			[authService],
		);
		probe = fixture.probe;
	});

	afterEach(async () => {
		setUnpausedProviders([]);
		await fixture.stop();
		registry.clearSourceRegistrations([SOURCE, DYNAMIC_SOURCE]);
		authStorage.close();
		removeSyncWithRetries(dir);
	});

	it("answers the model-switch auth pre-flight for a provider keyed on main", async () => {
		authStorage.keys.setRuntime("openai", "sk-main-runtime");
		expect(registry.hasConfiguredAuth(registry.find("openai", "gpt-4o-mini")!)).toBe(true);

		expect(await probe.hasConfiguredAuth(registry, "openai", "gpt-4o-mini")).toBe(true);
		expect(await probe.hasConfiguredAuth(registry, "openai", "gpt-4o-mini")).toBe(true);
	});

	/** Main batches changes per microtask; let that flush post them ahead of the next probe call. */
	async function flushToMirrors(): Promise<void> {
		await Promise.resolve();
	}

	it("re-runs a worker-cached `!command` header after main's credential refresh", async () => {
		const tokenFile = path.join(dir, "header-token.txt");
		fs.writeFileSync(tokenFile, "stale-header");
		fs.writeFileSync(
			path.join(dir, "models.yml"),
			JSON.stringify({
				providers: {
					"command-header-proxy": {
						baseUrl: "https://command-header-proxy.example.invalid/v1",
						api: "openai-completions",
						apiKey: "literal-key",
						headers: { "x-token": `!cat ${JSON.stringify(tokenFile)}` },
						models: [{ id: "command-header-model", name: "Command Header Model" }],
					},
				},
			}),
		);
		await registry.refresh("offline");
		await flushToMirrors();
		const workerHeader = async (): Promise<string | undefined> =>
			(await probe.resolveHeaders(registry, "command-header-proxy", "command-header-model"))?.["x-token"];
		expect(await workerHeader()).toBe("stale-header");

		fs.writeFileSync(tokenFile, "fresh-header");
		expect(await workerHeader()).toBe("stale-header");

		await registry.refresh("offline", { refreshCommandCredentials: true });
		await flushToMirrors();
		expect(await workerHeader()).toBe("fresh-header");
	});

	function mainProviderModels(provider: string): string {
		return JSON.stringify(registry.getAll("all").filter(model => model.provider === provider));
	}

	/** The fixture's `stream` probe, run in-process on main against main's registry. */
	async function streamOnMain(id: string, abortAfterDeltas?: number, withFetch?: boolean): Promise<StreamRecord> {
		const model = registry.find(PROVIDER, id);
		if (!model) throw new Error(`main has no ${PROVIDER}/${id}`);
		const controller = new AbortController();
		const fetched: FetchSeen[] = [];
		const stream = streamSimple(
			model,
			{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
			{
				apiKey: "worker-request-key",
				signal: controller.signal,
				fetch: withFetch ? scriptedFetch(fetched) : undefined,
			},
		);
		const events: string[] = [];
		let deltas = 0;
		for await (const event of stream) {
			events.push(event.type === "text_delta" ? `text_delta:${event.delta}` : event.type);
			if (event.type === "text_delta" && ++deltas === abortAfterDeltas) controller.abort();
		}
		const result = await stream.result();
		const text = result.content.map(part => (part.type === "text" ? part.text : "")).join("");
		return { events, stopReason: result.stopReason, text, errorMessage: result.errorMessage, fetched };
	}

	it("mirrors a provider main registers after the mirror was built, with identical models and its runtime key", async () => {
		// Build the mirror before main registers anything.
		expect(await probe.providerModels(registry, PROVIDER)).toBe("[]");

		registry.registerProvider(PROVIDER, runtimeConfig({ apiKeys: [], aborted: false }), SOURCE);
		await flushToMirrors();

		const mirrored = await probe.providerModels(registry, PROVIDER);
		expect(JSON.parse(mirrored)).toHaveLength(6);
		expect(mirrored).toBe(mainProviderModels(PROVIDER));
		expect(await probe.find(registry, PROVIDER, "runtime-model")).toBe(
			JSON.stringify(registry.find(PROVIDER, "runtime-model")),
		);
		expect(await probe.available(registry, PROVIDER, "runtime-model")).toBe(true);
		expect(await probe.apiKey(registry, PROVIDER)).toBe("runtime-literal-key");
	});

	it("streams a custom API defined only on main from the worker, including abort and failure", async () => {
		expect(await probe.providerModels(registry, PROVIDER)).toBe("[]");
		const calls: StreamCalls = { apiKeys: [], aborted: false };
		registry.registerProvider(PROVIDER, runtimeConfig(calls), SOURCE);
		await flushToMirrors();

		const inProcess = await streamOnMain("runtime-model");
		expect(inProcess).toMatchObject({ stopReason: "stop", text: "hello" });
		expect(inProcess.events).toContain("text_delta:lo");
		const fromWorker = await probe.stream(registry, PROVIDER, "runtime-model");
		expect(fromWorker).toEqual(inProcess);
		// Both requests ran the main thread's stream function.
		expect(calls.apiKeys).toEqual(["worker-request-key", "worker-request-key"]);

		const abortedInProcess = await streamOnMain("hold-model", 1);
		expect(abortedInProcess).toMatchObject({ stopReason: "aborted", text: "hel" });
		calls.aborted = false;
		expect(await probe.stream(registry, PROVIDER, "hold-model", 1)).toEqual(abortedInProcess);
		expect(calls.aborted).toBe(true);

		const failureMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
		const failure = await streamOnMain("throw-model").then(() => "resolved", failureMessage);
		expect(failure).toContain("scripted main-thread failure");
		// Settled by hand: `expect(…).rejects` waits without servicing the worker's messages.
		const workerFailure = await probe
			.stream(registry, PROVIDER, "throw-model")
			.then(() => "resolved", failureMessage);
		expect(workerFailure).toBe(failure);
	});

	it("streams a worker request whose tools carry class instances, handing main only their tool definitions", async () => {
		expect(await probe.providerModels(registry, PROVIDER)).toBe("[]");
		const calls: StreamCalls = { apiKeys: [], aborted: false, tools: [] };
		registry.registerProvider(PROVIDER, runtimeConfig(calls), SOURCE);
		await flushToMirrors();

		expect(await probe.streamWithTools(registry, PROVIDER, "runtime-model")).toMatchObject({
			stopReason: "stop",
			text: "hello",
		});
		// Main receives declaration fields only: no `session`, `label` or other live tool state.
		const sentKeys = calls.tools?.map(tools =>
			tools?.map(tool =>
				Object.entries(tool)
					.filter(([, value]) => value !== undefined)
					.map(([key]) => key)
					.sort(),
			),
		);
		expect(sentKeys).toEqual([[["description", "name", "parameters"]]]);
	});

	it("runs the worker's fetch override for a main-side custom API, streaming the response body back", async () => {
		expect(await probe.providerModels(registry, PROVIDER)).toBe("[]");
		registry.registerProvider(PROVIDER, runtimeConfig({ apiKeys: [], aborted: false }), SOURCE);
		await flushToMirrors();
		const request: FetchSeen = {
			url: "https://fetch.example.invalid/ok",
			method: "POST",
			probeHeader: "from-provider",
			body: "provider-payload",
		};

		const inProcess = await streamOnMain("fetch-model", undefined, true);
		expect(inProcess).toMatchObject({ stopReason: "stop", text: "201 Created from-fetch;chunk-1;chunk-2;" });
		expect(inProcess.fetched).toEqual([request]);
		// The request reached the worker's own fetch, and its streamed response came back in order.
		expect(await probe.stream(registry, PROVIDER, "fetch-model", undefined, true)).toEqual(inProcess);

		const failedInProcess = await streamOnMain("fetch-fail", undefined, true);
		expect(failedInProcess).toMatchObject({
			stopReason: "error",
			errorMessage: "TypeError: scripted network failure",
		});
		expect(await probe.stream(registry, PROVIDER, "fetch-fail", undefined, true)).toEqual(failedInProcess);

		// Abort after the first body chunk: the worker's body fails with the abort reason mid-stream.
		const abortedInProcess = await streamOnMain("fetch-hold", 2, true);
		expect(abortedInProcess).toMatchObject({ stopReason: "aborted", text: "201 Created from-fetch;chunk-1;" });
		expect(abortedInProcess.errorMessage).toStartWith("AbortError: ");
		expect(await probe.stream(registry, PROVIDER, "fetch-hold", 2, true)).toEqual(abortedInProcess);
	});

	it("adopts main's in-memory discovery results, including refreshes the worker asks main for", async () => {
		// Touch multi-provider availability before any full catalog snapshot so the
		// mirror populates #providerSetSnapshots, then verify discovery invalidates it.
		expect(await probe.available(registry, DYNAMIC_PROVIDER, "dyn-a")).toBe(false);
		let fetches = 0;
		registry.registerProvider(
			DYNAMIC_PROVIDER,
			{
				baseUrl: "https://unit-dynamic-mirror.example.invalid/v1",
				api: "openai-completions",
				apiKey: "dynamic-literal-key",
				fetchDynamicModels: async () => {
					fetches++;
					return fetches === 1 ? [modelDefinition("dyn-a")] : [modelDefinition("dyn-a"), modelDefinition("dyn-b")];
				},
			},
			DYNAMIC_SOURCE,
		);
		await registry.refreshRuntimeProviders("online");
		await flushToMirrors();

		expect(await probe.available(registry, DYNAMIC_PROVIDER, "dyn-a")).toBe(true);
		expect(await probe.available(registry, DYNAMIC_PROVIDER, "dyn-b")).toBe(false);

		// The refresh runs on main; its result reaches the mirror before the call resolves,
		// while the mirror is still on the lazy multi-provider snapshot path.
		await probe.refreshRuntimeProviders(registry);
		expect(fetches).toBe(2);
		expect(await probe.available(registry, DYNAMIC_PROVIDER, "dyn-b")).toBe(true);

		const second = await probe.providerModels(registry, DYNAMIC_PROVIDER);
		expect(JSON.parse(second)).toHaveLength(2);
		expect(second).toBe(mainProviderModels(DYNAMIC_PROVIDER));
	});

	it("drops providers main unregisters or whose extension source goes away", async () => {
		expect(await probe.providerModels(registry, PROVIDER)).toBe("[]");
		registry.registerProvider(PROVIDER, runtimeConfig({ apiKeys: [], aborted: false }), SOURCE);
		registry.registerProvider(
			DYNAMIC_PROVIDER,
			{
				baseUrl: "https://unit-dynamic-mirror.example.invalid/v1",
				api: "openai-completions",
				apiKey: "dynamic-literal-key",
				models: [modelDefinition("static-dyn")],
			},
			DYNAMIC_SOURCE,
		);
		await flushToMirrors();
		expect(await probe.find(registry, PROVIDER, "runtime-model")).toBeDefined();
		expect(await probe.find(registry, DYNAMIC_PROVIDER, "static-dyn")).toBeDefined();

		registry.unregisterProvider(PROVIDER);
		await flushToMirrors();
		expect(await probe.find(registry, PROVIDER, "runtime-model")).toBeUndefined();
		expect(await probe.providerModels(registry, PROVIDER)).toBe(mainProviderModels(PROVIDER));

		registry.syncExtensionSources([]);
		await flushToMirrors();
		expect(await probe.find(registry, DYNAMIC_PROVIDER, "static-dyn")).toBeUndefined();
	});

	it("keeps main the only source of runtime registrations", async () => {
		expect(await probe.registerLocally(registry, "unit-worker-local")).toBe(false);
		expect(registry.find("unit-worker-local", "worker-local-model")).toBeUndefined();
	});

	it("prewarms a worker's mirror that later changes still reach", async () => {
		await prewarmModelRegistryMirror(fixture.peer, registry);
		registry.registerProvider(PROVIDER, runtimeConfig({ apiKeys: [], aborted: false }), SOURCE);
		await flushToMirrors();
		expect(await probe.providerModels(registry, PROVIDER)).toBe(mainProviderModels(PROVIDER));
	});

	it("defers cold-cache special and standard provider scope warnings on a worker mirror until main's discovery settles", async () => {
		authStorage.keys.setRuntime("openai-codex", "codex-mirror-token");
		authStorage.keys.setRuntime("alibaba-token-plan", "sk-alibaba-mirror-token");
		const template = registry.find("alibaba-token-plan", "qwen3.8-max");
		expect(template).toBeDefined();
		const discovered = buildModel({ ...template!, id: "deepseek-v4.1-flash-1017", name: "DeepSeek V4.1 Flash" });
		const patterns = [
			"alibaba-token-plan/qwen3.8-max",
			"alibaba-token-plan/deepseek-v4.1-flash-1017",
			"alibaba-token-plan/no-such-model",
		];

		// Before main's initial refresh: both cold-cache providers are `idle` and pending on the mirror,
		// even for `openai-codex` before any lookup on the mirror.
		const codexBefore = await probe.discoveryPendingAndScope(registry, "openai-codex", [
			"openai-codex/no-such-codex-model",
		]);
		expect(codexBefore).toEqual({ status: "idle", pending: true, ids: [], warnings: [] });
		const alibabaBefore = await probe.discoveryPendingAndScope(registry, "alibaba-token-plan", patterns);
		expect(alibabaBefore).toEqual({ status: "idle", pending: true, ids: ["qwen3.8-max"], warnings: [] });

		// A separate same-account registry writes an authenticated cache, without
		// publishing a result to the worker's existing main registry.
		const seedAuth = createInMemoryAuthStorage();
		try {
			seedAuth.keys.setRuntime("alibaba-token-plan", "sk-alibaba-mirror-token");
			const writer = new ModelRegistry(seedAuth, path.join(dir, "models.yml"), {
				cacheDbPath: path.join(dir, "models.db"),
				fetch: async input => {
					const url = String(input);
					if (url === "https://catalog.stencil.so/models.json.zstd") return Response.json({});
					if (url.endsWith("/models"))
						return Response.json({ data: [template!, discovered].map(model => ({ id: model.id })) });
					throw new Error(`Unexpected fixture URL: ${url}`);
				},
			});
			await writer.refreshProvider("alibaba-token-plan", "online");
			expect(writer.find("alibaba-token-plan", discovered.id)?.id).toBe(discovered.id);
		} finally {
			seedAuth.close();
		}
		registry.refreshInBackground("offline");
		await registry.awaitInitialBackgroundRefresh();
		await flushToMirrors();

		const alibabaAfter = await probe.discoveryPendingAndScope(registry, "alibaba-token-plan", patterns);
		expect(alibabaAfter).toEqual({
			status: "cached",
			pending: false,
			ids: ["qwen3.8-max", "deepseek-v4.1-flash-1017"],
			warnings: ['No models match pattern "alibaba-token-plan/no-such-model"'],
		});
	});

	it("ends idle discovery pending on a worker mirror once a failed background refresh settles on main", async () => {
		authStorage.keys.setRuntime("alibaba-token-plan", "alibaba-mirror-fail-token");
		const patterns = ["alibaba-token-plan/qwen3.8-max", "alibaba-token-plan/genuine-typo"];

		const before = await probe.discoveryPendingAndScope(registry, "alibaba-token-plan", patterns);
		expect(before).toEqual({ status: "idle", pending: true, ids: ["qwen3.8-max"], warnings: [] });

		// Main's initial background refresh fails before any discovery pass updates states;
		// `initialRefreshSettled` must still flush to the mirror so the typo is reported.
		const spy = vi.spyOn(registry, "refresh").mockRejectedValueOnce(new Error("discovery offline"));
		try {
			registry.refreshInBackground();
			await registry.awaitInitialBackgroundRefresh();
			await flushToMirrors();
		} finally {
			spy.mockRestore();
		}

		const after = await probe.discoveryPendingAndScope(registry, "alibaba-token-plan", patterns);
		expect(after).toEqual({
			status: "idle",
			pending: false,
			ids: ["qwen3.8-max"],
			warnings: ['No models match pattern "alibaba-token-plan/genuine-typo"'],
		});
	});

	it("treats a cached provider as discovery-pending on a worker mirror while main's initial background refresh is in flight", async () => {
		authStorage.keys.setRuntime("github-copilot", "ghp_mirror_cached_token");
		const { headers: _headers, ...templateWithoutHeaders } = registry.find("github-copilot", "gpt-5.6-terra")!;
		const template = registry.find("github-copilot", "gpt-5.6-terra")!;
		const cachedExtra = buildModel({ ...templateWithoutHeaders, id: "cached-extra", name: "Cached Extra" });
		writeModelCache(
			resolveModelCacheProviderId("github-copilot", { apiKey: "ghp_mirror_cached_token" }),
			Date.now(),
			[template, cachedExtra],
			true,
			"",
			path.join(dir, "models.db"),
		);
		const cachedRegistry = new ModelRegistry(authStorage, path.join(dir, "models.yml"), {
			cacheDbPath: path.join(dir, "models.db"),
		});
		await cachedRegistry.hydrateCredentialScopedModelCaches();
		await flushToMirrors();
		const patterns = ["github-copilot/gpt-5.6-terra", "github-copilot/online-only-model"];

		// With no background refresh running on main, `cached` is final (embedder contract).
		const beforeRefresh = await probe.discoveryPendingAndScope(cachedRegistry, "github-copilot", patterns);
		expect(beforeRefresh).toEqual({
			status: "cached",
			pending: false,
			ids: ["gpt-5.6-terra"],
			warnings: ['No models match pattern "github-copilot/online-only-model"'],
		});

		// Start main's initial background refresh and hold it in flight: the mirror asks main via
		// `isBackgroundRefreshPending()`, so `cached` counts as pending until the refresh settles.
		const hold = Promise.withResolvers<void>();
		const spy = vi.spyOn(cachedRegistry, "refresh").mockImplementationOnce(() => hold.promise);
		try {
			cachedRegistry.refreshInBackground("offline");
			const inFlight = await probe.discoveryPendingAndScope(cachedRegistry, "github-copilot", patterns);
			expect(inFlight).toEqual({ status: "cached", pending: true, ids: ["gpt-5.6-terra"], warnings: [] });

			hold.resolve();
			await cachedRegistry.awaitInitialBackgroundRefresh();
			await flushToMirrors();
		} finally {
			spy.mockRestore();
		}

		const afterSettle = await probe.discoveryPendingAndScope(cachedRegistry, "github-copilot", patterns);
		expect(afterSettle).toEqual({
			status: "cached",
			pending: false,
			ids: ["gpt-5.6-terra"],
			warnings: ['No models match pattern "github-copilot/online-only-model"'],
		});
	});

	it("synchronizes selector suppressions, catalogRevision, and routeModels scope cache across discovery layer flushes", async () => {
		// Upstream pauses google-antigravity (#18341); this fixture models the user who turned it back on.
		setUnpausedProviders(["google-antigravity"]);
		authStorage.keys.setRuntime("anthropic", "k-anth");
		authStorage.keys.setRuntime("google-antigravity", "k-ag");
		const rev0 = await probe.catalogRevision(registry);

		// 1) Suppressing a selector on main flushes to the worker mirror and bumps its catalogRevision.
		registry.suppressSelector("anthropic/claude-opus-5-5:high", Date.now() + 60_000);
		await flushToMirrors();
		expect(await probe.isSelectorSuppressed(registry, "anthropic/claude-opus-5-5")).toBe(true);
		const rev1 = await probe.catalogRevision(registry);
		expect(rev1).toBeGreaterThan(rev0);

		// Worker routeModels sees the suppression on anthropic and routes to google-antigravity.
		const routedSuppressed = await probe.routeInWorker(registry, ["anthropic/claude-opus-5-5:high"]);
		expect(routedSuppressed.patterns[0]).toBe("google-antigravity/claude-opus-5-5:high");

		// 2) Clearing the suppression on main flushes to the worker mirror.
		registry.clearSuppressedSelector("anthropic/claude-opus-5-5:high");
		await flushToMirrors();
		expect(await probe.isSelectorSuppressed(registry, "anthropic/claude-opus-5-5")).toBe(false);

		// 3) Suppressing a selector from inside the worker mirror updates both the mirror and main.
		await probe.suppressSelector(registry, "google-antigravity/claude-opus-5-5:high", Date.now() + 60_000);
		await flushToMirrors();
		expect(registry.isSelectorSuppressed("google-antigravity/claude-opus-5-5")).toBe(true);
		expect(await probe.isSelectorSuppressed(registry, "google-antigravity/claude-opus-5-5")).toBe(true);

		await probe.clearSuppressedSelector(registry, "google-antigravity/claude-opus-5-5");
		await flushToMirrors();
		expect(registry.isSelectorSuppressed("google-antigravity/claude-opus-5-5")).toBe(false);
	});
});
