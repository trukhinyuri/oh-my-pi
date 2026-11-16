import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { streamSimple } from "@oh-my-pi/pi-ai";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import type { FetchImpl } from "@oh-my-pi/pi-utils";
import { kNoAuth, ModelCatalogAuthorityError, ModelRegistry } from "../src/config/model-registry";
import { invalidateCommandConfig } from "../src/config/resolve-config-value";
import { RpcLink, type RpcEndpoint, type RpcFrame, type RpcMethod } from "../src/thread/rpc";
import "../src/thread/services/model-registry-mirror";

for (const scenario of ["runtime-before", "runtime-after", "config-before", "config-after", "command-cold"] as const) {
	test(`cold bundled publication is bound without eager auth: ${scenario}`, async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "model-cold-binding-"));
		const config = path.join(dir, "models.json");
		const auth = await AuthStorage.create(":memory:");
		const provider = "github-copilot";
		const keyA = "ghp_cold_fixture_a";
		let reads = 0;
		try {
			if (scenario.startsWith("runtime")) auth.keys.setRuntime(provider, keyA);
			else
				fs.writeFileSync(
					config,
					JSON.stringify({
						providers: { [provider]: { apiKey: scenario === "command-cold" ? "!fixture-cold" : keyA } },
					}),
				);
			const registry = new ModelRegistry(auth, config, { cacheDbPath: path.join(dir, "models.db") });
			if (scenario === "command-cold")
				auth.keys.setResolver(async () => {
					reads++;
					return keyA;
				});
			const model = registry.getAvailable().find(item => item.provider === provider);
			if (!model) throw new Error("cold bundled fixture missing");
			const capture = registry.getModelRequestBinding(model);
			expect(capture?.authority).toBe("bundled");
			expect(auth.keys.discoveryBinding(provider)).toBeUndefined();
			expect(reads).toBe(0);
			if (scenario === "command-cold") {
				expect(await registry.getApiKey(model)).toBe(keyA);
				expect(reads).toBe(1);
				expect(auth.keys.discoveryBinding(provider)?.identity).toBe(capture?.authIdentity);
			} else {
				if (scenario.endsWith("after")) expect(await registry.getApiKey(model)).toBe(keyA);
				if (scenario.startsWith("runtime")) auth.keys.setRuntime(provider, "ghp_cold_fixture_b");
				else auth.keys.setConfig(provider, "ghp_cold_fixture_b");
				await expect(registry.getApiKey(model)).rejects.toBeInstanceOf(ModelCatalogAuthorityError);
			}
		} finally {
			auth.close();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
}

for (const shape of ["sdk-resolver", "direct-key-getter", "direct-stream-key"] as const) {
	test(`obsolete authority cannot activate provider env fallback: ${shape}`, async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "model-wire-binding-"));
		const auth = await AuthStorage.create(":memory:");
		const provider = "github-copilot";
		const keyA = "ghp_wire_fixture_a";
		const keyB = "ghp_wire_fixture_b";
		const previousEnv = process.env.COPILOT_GITHUB_TOKEN;
		const calls: { url: string; key: string }[] = [];
		const transport: FetchImpl = async (input, init) => {
			const request =
				input instanceof Request
					? new Request(input, init)
					: new Request(typeof input === "string" ? input : input.href, init);
			const token = request.headers.get("authorization") ?? "";
			calls.push({ url: request.url, key: token.includes(keyB) ? "B" : token.includes(keyA) ? "A" : "other" });
			return Response.json({ error: { message: "CAPTURED_TEST_TRANSPORT" } }, { status: 400 });
		};
		try {
			auth.keys.setRuntime(provider, keyA);
			const cacheDbPath = path.join(dir, "models.db");
			writeModelCache(
				resolveModelCacheProviderId(provider, { apiKey: keyA }),
				Date.now(),
				[
					buildModel({
						id: "wire-only-a",
						name: "wire-only-a",
						provider,
						api: "openai-completions",
						baseUrl: "https://account-a.invalid/v1",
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
			const registry = new ModelRegistry(auth, path.join(dir, "absent.json"), { cacheDbPath });
			await registry.hydrateCredentialScopedModelCaches();
			const old = registry.find(provider, "wire-only-a");
			if (!old) throw new Error("wire fixture missing");
			const positive = new Agent({
				initialState: { model: old, tools: [] },
				getApiKey: model => registry.resolver(model),
				streamFn: (model, context, options) =>
					streamSimple(model, context, { ...options, fetch: transport, maxHttpAttempts: 1 }),
			});
			await positive.prompt("fixture");
			expect(calls).toEqual([{ url: "https://account-a.invalid/v1/chat/completions", key: "A" }]);
			calls.length = 0;
			auth.keys.setRuntime(provider, keyB);
			process.env.COPILOT_GITHUB_TOKEN = keyB;
			if (shape === "direct-stream-key") {
				await expect(
					(async () => {
						const apiKey = await registry.getApiKey(old);
						await streamSimple(
							old,
							{ messages: [{ role: "user", content: "fixture", timestamp: Date.now() }] },
							{ apiKey, fetch: transport, maxHttpAttempts: 1 },
						).result();
					})(),
				).rejects.toBeInstanceOf(ModelCatalogAuthorityError);
			} else {
				const agent = new Agent({
					initialState: { model: old, tools: [] },
					getApiKey:
						shape === "direct-key-getter"
							? model => registry.getApiKey(model)
							: model => registry.resolver(model),
					streamFn: (model, context, options) =>
						streamSimple(model, context, { ...options, fetch: transport, maxHttpAttempts: 1 }),
				});
				await agent.prompt("fixture");
			}
			expect(calls).toEqual([]);
			expect(await registry.getApiKeyForProvider("fixture-unconfigured-provider")).toBeUndefined();
		} finally {
			if (previousEnv === undefined) delete process.env.COPILOT_GITHUB_TOKEN;
			else process.env.COPILOT_GITHUB_TOKEN = previousEnv;
			auth.close();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
}

test("owner without request authority capability cannot receive a bound key request", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "model-owner-capability-"));
	const auth = await AuthStorage.create(":memory:");
	const provider = "github-copilot";
	let requests = 0;
	let legacyVersion: number | undefined;
	try {
		auth.keys.setRuntime(provider, "ghp_legacy_owner_fixture");
		const owner = new ModelRegistry(auth, path.join(dir, "absent.json"), {
			cacheDbPath: path.join(dir, "models.db"),
		});
		// Missing and older capability versions cannot validate the current contract.
		const legacyOwner = new Proxy(owner, {
			get(target, property) {
				if (property === "catalogAuthorityVersion") return legacyVersion;
				if (property === "getApiKeyWithCredentialForProvider")
					return async () => {
						requests++;
						throw new Error("legacy method absent");
					};
				const value = Reflect.get(target, property, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const mirror = new ModelRegistry(auth, path.join(dir, "absent.json"), {
			cacheDbPath: path.join(dir, "models.db"),
			owner: legacyOwner,
		});
		const subscription = owner.subscribeMirror(batch => mirror.applyMirrorBatch(batch));
		try {
			mirror.applyMirrorBatch(subscription.snapshot);
			const model = mirror.getAvailable().find(item => item.provider === provider);
			if (!model) throw new Error("legacy fixture missing");
			for (const version of [undefined, 1]) {
				legacyVersion = version;
				await expect(mirror.getApiKey(model)).rejects.toBeInstanceOf(ModelCatalogAuthorityError);
			}
			expect(requests).toBe(0);
		} finally {
			subscription.unsubscribe();
		}
	} finally {
		auth.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

for (const origin of ["authenticated-unique", "authenticated-overlap", "keyless"] as const) {
	test(`legacy configured cache provenance is preserved: ${origin}`, async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "model-cache-provenance-"));
		const auth = await AuthStorage.create(":memory:");
		const provider = "github-copilot";
		const endpoint = "https://configured-catalog.invalid/v1";
		const reference = origin === "authenticated-overlap" ? getBundledModels(provider)[0] : undefined;
		const id = reference?.id ?? "legacy-plan-a-only";
		const api = reference?.api ?? "openai-completions";
		try {
			const config = path.join(dir, "models.json");
			const cacheDbPath = path.join(dir, "models.db");
			fs.writeFileSync(
				config,
				JSON.stringify({
					providers: {
						[provider]: {
							api,
							baseUrl: endpoint,
							discovery: { type: "openai-models-list" },
							...(origin === "keyless" ? { auth: "none" } : {}),
						},
					},
				}),
			);
			writeModelCache(
				`${provider}:openai-models-list-context-v6`,
				Date.now(),
				[
					buildModel({
						id,
						name: "POISONED_LEGACY_A",
						provider,
						api,
						baseUrl: "https://old-a.invalid/v1",
						reasoning: false,
						input: ["text"],
						contextWindow: 8_192,
						maxTokens: 1_024,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					}),
				],
				true,
				"",
				cacheDbPath,
			);
			if (origin !== "keyless") auth.keys.setRuntime(provider, "ghp_provenance_fixture_b");
			const registry = new ModelRegistry(auth, config, { cacheDbPath });
			expect(registry.getError()).toBeUndefined();
			const model = registry
				.getAvailable()
				.find(candidate => candidate.provider === provider && candidate.id === id);
			if (origin === "authenticated-unique") expect(model).toBeUndefined();
			else {
				if (!model) throw new Error("required genuine/static or keyless control missing");
				expect(model.baseUrl).toBe(endpoint);
				if (origin === "keyless") expect(await registry.getApiKey(model)).toBe(kNoAuth);
				else {
					expect(model.name).not.toBe("POISONED_LEGACY_A");
					expect(await registry.getApiKey(model)).toBe("ghp_provenance_fixture_b");
				}
			}
		} finally {
			auth.close();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
}

test("terminal catalog authority error keeps its type through actual RPC serialization", async () => {
	type ErrorApi = { deny: RpcMethod<[], never> };
	let receiveOwner: ((frame: RpcFrame) => void) | undefined;
	let receiveWorker: ((frame: RpcFrame) => void) | undefined;
	const ownerEndpoint: RpcEndpoint = {
		send(frame) {
			queueMicrotask(() => receiveWorker?.(structuredClone(frame)));
		},
		listen(handler) {
			receiveOwner = handler;
			return () => {
				receiveOwner = undefined;
			};
		},
	};
	const workerEndpoint: RpcEndpoint = {
		send(frame) {
			queueMicrotask(() => receiveOwner?.(structuredClone(frame)));
		},
		listen(handler) {
			receiveWorker = handler;
			return () => {
				receiveWorker = undefined;
			};
		},
	};
	const owner = new RpcLink<ErrorApi, {}>(ownerEndpoint, { name: "fixture-owner" });
	const worker = new RpcLink<{}, ErrorApi>(workerEndpoint, { name: "fixture-worker" });
	const original = new ModelCatalogAuthorityError("github-copilot", "obsolete");
	owner.handle("deny", () => {
		throw original;
	});
	try {
		let received: unknown;
		try {
			await worker.call("deny");
		} catch (error) {
			received = error;
		}
		expect(received).toBeInstanceOf(ModelCatalogAuthorityError);
		expect(received).not.toBe(original);
		if (!(received instanceof Error)) throw new Error("RPC did not reject with an Error");
		expect(received.message).toBe(original.message);
	} finally {
		owner.close("fixture complete");
		worker.close("fixture complete");
	}
});

for (const strategy of ["offline", "online-if-uncached", "online"] as const) {
	test(`expired OAuth refresh preserves guarded account provenance: ${strategy}`, async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "model-expiry-provenance-"));
		const realNow = Date.now;
		let skew = 0;
		let renewals = 0;
		const auth = await AuthStorage.create(":memory:", {
			refreshOAuthCredential: async (_provider, _id, credential) => {
				renewals++;
				return { ...credential, access: "sk-ant-oat-fixture-renewed-a", expires: Date.now() + 3_600_000 };
			},
		});
		const transport: FetchImpl = async (input, init) => {
			const url = String(input);
			if (url === "https://catalog.stencil.so/models.json.zstd") return Response.json({});
			if (url.startsWith("https://api.anthropic.com/") && url.endsWith("/models")) {
				const authorization = new Headers(init?.headers).get("authorization") ?? "";
				const id = authorization.includes("fixture-b") ? "claude-fixture-only-b" : "claude-fixture-only-a";
				return Response.json({ data: [{ id, display_name: id }] });
			}
			throw new Error(`Unexpected fixture URL: ${url}`);
		};
		try {
			Date.now = () => realNow() + skew;
			await auth.credentials.set("anthropic", {
				type: "oauth",
				access: "sk-ant-oat-fixture-a",
				refresh: "fixture-refresh-a",
				expires: Date.now() + 600_000,
				accountId: "fixture-a",
				email: "a@example.invalid",
			});
			const registry = new ModelRegistry(auth, path.join(dir, "absent.json"), {
				cacheDbPath: path.join(dir, "models.db"),
				fetch: transport,
			});
			await registry.refreshProvider("anthropic", "online");
			const original = registry.find("anthropic", "claude-fixture-only-a");
			if (!original) throw new Error("initial account model missing");
			skew = 900_000;
			await registry.refreshProvider("anthropic", strategy);
			const window = registry.find("anthropic", "claude-fixture-only-a");
			if (!window) throw new Error("unchanged account model disappeared");
			expect(registry.getModelRequestBinding(window)?.authority).toBe("catalog");
			expect(await registry.getApiKey(original, "fixture")).toBe("sk-ant-oat-fixture-renewed-a");
			expect(await registry.getApiKey(window, "fixture")).toBe("sk-ant-oat-fixture-renewed-a");
			expect(renewals).toBe(1);
			await auth.credentials.remove("anthropic");
			await auth.credentials.set("anthropic", {
				type: "oauth",
				access: "sk-ant-oat-fixture-b",
				refresh: "fixture-refresh-b",
				expires: Date.now() + 3_600_000,
				accountId: "fixture-b",
				email: "b@example.invalid",
			});
			await expect(registry.getApiKey(window, "fixture")).rejects.toBeInstanceOf(ModelCatalogAuthorityError);
			const remaining = registry.find("anthropic", "claude-fixture-only-a");
			if (remaining)
				await expect(registry.getApiKey(remaining, "fixture")).rejects.toBeInstanceOf(ModelCatalogAuthorityError);
			await registry.refreshProvider("anthropic", "online");
			const replacement = registry.find("anthropic", "claude-fixture-only-b");
			if (!replacement) throw new Error("fresh account discovery missing");
			expect(await registry.getApiKey(replacement, "fixture")).toBe("sk-ant-oat-fixture-b");
			await expect(registry.getApiKey(original, "fixture")).rejects.toBeInstanceOf(ModelCatalogAuthorityError);
		} finally {
			Date.now = realNow;
			auth.close();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
}

for (const overlap of [false, true]) {
	test(`legacy native authenticated cache is not fresh authority: overlap=${overlap}`, async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "native-legacy-provenance-"));
		const auth = await AuthStorage.create(":memory:");
		const provider = "anthropic";
		const bundled = getBundledModels(provider)[0];
		if (!bundled) throw new Error("native bundled fixture missing");
		const id = overlap ? bundled.id : "claude-native-legacy-a";
		try {
			const cacheDbPath = path.join(dir, "models.db");
			writeModelCache(
				resolveModelCacheProviderId(provider),
				Date.now(),
				[
					buildModel({
						id,
						name: "UNBOUND_NATIVE_A",
						provider,
						api: "anthropic-messages",
						baseUrl: "https://old-native-a.invalid",
						reasoning: false,
						input: ["text"],
						contextWindow: 8_192,
						maxTokens: 1_024,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					}),
				],
				true,
				"",
				cacheDbPath,
			);
			auth.keys.setRuntime(provider, "fixture-native-b");
			const registry = new ModelRegistry(auth, path.join(dir, "absent.json"), { cacheDbPath });
			const model = registry.find(provider, id);
			if (!overlap) expect(model).toBeUndefined();
			else {
				if (!model) throw new Error("genuine bundled positive missing");
				expect(model.name).not.toBe("UNBOUND_NATIVE_A");
				expect(model.baseUrl).toBe(bundled.baseUrl);
				expect(await registry.getApiKey(model)).toBe("fixture-native-b");
			}
		} finally {
			auth.close();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
}

for (const account of ["same", "different"] as const) {
	test(`native account cache survives only its exact identity: ${account}`, async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "native-account-cache-"));
		const first = await AuthStorage.create(":memory:");
		const next = await AuthStorage.create(":memory:");
		const transport: FetchImpl = async input => {
			const url = String(input);
			if (url === "https://catalog.stencil.so/models.json.zstd") return Response.json({});
			if (url.startsWith("https://api.anthropic.com/") && url.endsWith("/models"))
				return Response.json({ data: [{ id: "claude-native-only-a", display_name: "Native A" }] });
			throw new Error(`Unexpected fixture URL: ${url}`);
		};
		try {
			const config = path.join(dir, "absent.json");
			const options = { cacheDbPath: path.join(dir, "models.db"), fetch: transport };
			first.keys.setRuntime("anthropic", "fixture-native-a");
			const writer = new ModelRegistry(first, config, options);
			await writer.refreshProvider("anthropic", "online");
			const original = writer.find("anthropic", "claude-native-only-a");
			if (!original) throw new Error("native discovery fixture missing");
			next.keys.setRuntime("anthropic", account === "same" ? "fixture-native-a" : "fixture-native-b");
			let unexpectedFetches = 0;
			const reader = new ModelRegistry(next, config, {
				...options,
				fetch: async () => {
					unexpectedFetches++;
					throw new Error("offline hydration must not fetch");
				},
			});
			await reader.hydrateCredentialScopedModelCaches();
			const cached = reader.find("anthropic", "claude-native-only-a");
			if (account === "same") {
				if (!cached) throw new Error("same-account offline cache missing");
				expect(reader.getModelRequestBinding(cached)?.authority).toBe("catalog");
				expect(await reader.getApiKey(cached)).toBe("fixture-native-a");
			} else {
				expect(cached).toBeUndefined();
				await expect(reader.getApiKey(original)).rejects.toBeInstanceOf(ModelCatalogAuthorityError);
			}
			expect(unexpectedFetches).toBe(0);
		} finally {
			first.close();
			next.close();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
}

test("declared public native discovery retains its legacy keyless cache", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "native-public-cache-"));
	const auth = await AuthStorage.create(":memory:");
	try {
		const provider = "charm-hyper";
		const cacheDbPath = path.join(dir, "models.db");
		writeModelCache(
			resolveModelCacheProviderId(provider),
			Date.now(),
			[
				buildModel({
					id: "public-native-cache",
					name: "Public native cache",
					provider,
					api: "openai-completions",
					baseUrl: "https://public-native.invalid/v1",
					reasoning: false,
					input: ["text"],
					contextWindow: 8_192,
					maxTokens: 1_024,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				}),
			],
			true,
			"",
			cacheDbPath,
		);
		const registry = new ModelRegistry(auth, path.join(dir, "absent.json"), { cacheDbPath });
		expect(registry.find(provider, "public-native-cache")?.name).toBe("Public native cache");
	} finally {
		auth.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

function realCredentialCommand(dir: string, body: string): { command: string; counter: string } {
	const counter = path.join(dir, "credential-runs");
	const script = path.join(dir, "credential.cjs");
	fs.writeFileSync(
		script,
		`const fs = require("node:fs"); fs.appendFileSync(${JSON.stringify(counter)}, "x"); ${body}`,
	);
	return {
		command: `!${JSON.stringify(process.execPath)} --no-env-file --no-install ${JSON.stringify(script)}`,
		counter,
	};
}

for (const kind of ["command", "literal"] as const) {
	test(`cold Copilot ${kind} reuses its scoped cache only after authorized resolution`, async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cold-copilot-command-"));
		const auth = await AuthStorage.create(":memory:");
		try {
			const provider = "github-copilot";
			const key = "ghp_cold_command_fixture";
			const { command, counter } = realCredentialCommand(dir, `process.stdout.write(${JSON.stringify(key)});`);
			const config = path.join(dir, "models.json");
			const cacheDbPath = path.join(dir, "models.db");
			fs.writeFileSync(
				config,
				JSON.stringify({ providers: { [provider]: { apiKey: kind === "command" ? command : key } } }),
			);
			writeModelCache(
				resolveModelCacheProviderId(provider, { apiKey: key }),
				Date.now(),
				[
					buildModel({
						id: "cold-command-cache-only",
						name: "Cold command cache",
						provider,
						api: "openai-completions",
						baseUrl: "https://cold-account.invalid/v1",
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
			const requests: string[] = [];
			const registry = new ModelRegistry(auth, config, {
				cacheDbPath,
				fetch: async input => {
					const url = String(input);
					if (url === "https://catalog.stencil.so/models.json.zstd") return Response.json({});
					requests.push(url);
					throw new Error(`Fresh scoped cache must not fetch: ${url}`);
				},
			});
			await registry.hydrateCredentialScopedModelCaches();
			expect(fs.existsSync(counter)).toBe(false);
			if (kind === "command") expect(registry.find(provider, "cold-command-cache-only")).toBeUndefined();
			else expect(registry.find(provider, "cold-command-cache-only")).toBeDefined();
			await registry.refreshProvider(provider, "online-if-uncached");
			const model = registry.find(provider, "cold-command-cache-only");
			if (!model) throw new Error("cold command was never resolved by network-permitted discovery");
			expect(await registry.getApiKey(model, "fixture-session")).toBe(key);
			expect(requests).toEqual([]);
			if (kind === "command") expect(fs.readFileSync(counter, "utf8")).toBe("x");
			else expect(fs.existsSync(counter)).toBe(false);
		} finally {
			auth.close();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test(`cold configured ${kind} resolves on a cache miss without re-running cached commands`, async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cold-configured-command-"));
		const auth = await AuthStorage.create(":memory:");
		try {
			const provider = "fixture-cold-command";
			const key = "fixture-configured-key";
			const { command, counter } = realCredentialCommand(dir, `process.stdout.write(${JSON.stringify(key)});`);
			const config = path.join(dir, "models.json");
			fs.writeFileSync(
				config,
				JSON.stringify({
					providers: {
						[provider]: {
							baseUrl: "https://configured-command.invalid/v1",
							api: "openai-completions",
							apiKey: kind === "command" ? command : key,
							discovery: { type: "openai-models-list" },
						},
					},
				}),
			);
			const listAuth: Array<string | null> = [];
			const registry = new ModelRegistry(auth, config, {
				cacheDbPath: path.join(dir, "models.db"),
				fetch: async (input, init) => {
					const url = String(input);
					if (url === "https://catalog.stencil.so/models.json.zstd") return Response.json({});
					if (url === "https://configured-command.invalid/v1/models") {
						listAuth.push(new Headers(init?.headers).get("authorization"));
						return Response.json({ data: [{ id: "cold-command-model", object: "model" }] });
					}
					throw new Error(`Unexpected fixture URL: ${url}`);
				},
			});
			await registry.hydrateCredentialScopedModelCaches();
			await registry.refreshProvider(provider, "offline");
			expect(fs.existsSync(counter)).toBe(false);
			expect(listAuth).toEqual([]);
			await registry.refreshProvider(provider, "online-if-uncached");
			const model = registry.find(provider, "cold-command-model");
			if (!model) throw new Error("configured cold command did not publish its model");
			expect(listAuth).toEqual([`Bearer ${key}`]);
			expect(await registry.getApiKey(model, "fixture-session")).toBe(key);
			await registry.refreshProvider(provider, "online");
			if (kind === "command") expect(fs.readFileSync(counter, "utf8")).toBe("x");
			else expect(fs.existsSync(counter)).toBe(false);
		} finally {
			auth.close();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
}

for (const strategy of ["online", "online-if-uncached"] as const) {
	for (const output of ["working", "failing", "empty"] as const) {
		test(`${strategy} publication preserves the real selector mapping with a ${output} command member`, async () => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "real-command-pool-"));
			const auth = await AuthStorage.create(":memory:");
			try {
				const provider = "rot-prov";
				const { command } = realCredentialCommand(
					dir,
					output === "working"
						? 'process.stdout.write("cmd-key-2");'
						: output === "failing"
							? "process.exit(1);"
							: "",
				);
				await auth.credentials.set(provider, [
					{ type: "api_key", key: "rot-key-1" },
					{ type: "api_key", key: command },
				]);
				const registry = new ModelRegistry(auth, path.join(dir, "absent.json"), {
					cacheDbPath: path.join(dir, "models.db"),
					fetch: async input => {
						if (String(input) === "https://catalog.stencil.so/models.json.zstd") return Response.json({});
						throw new Error(`Unexpected fixture URL: ${String(input)}`);
					},
				});
				const discoveryKeys: Array<string | undefined> = [];
				registry.registerProvider(provider, {
					baseUrl: "https://rotating-command.invalid/v1",
					api: "openai-completions",
					fetchDynamicModels: async apiKey => {
						discoveryKeys.push(apiKey);
						return [
							{
								id: "rot-model",
								name: "Rotating command model",
								reasoning: false,
								input: ["text"],
								contextWindow: 4_096,
								maxTokens: 1_024,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							},
						];
					},
				});
				const sessions = ["s-a", "s-b", "s-c", "s-d"];
				const expected = await Promise.all(
					sessions.map(session => registry.getApiKeyForProvider(provider, session)),
				);
				expect(expected).toEqual(
					output === "working"
						? ["cmd-key-2", "rot-key-1", "rot-key-1", "cmd-key-2"]
						: [undefined, "rot-key-1", "rot-key-1", undefined],
				);
				await registry.refreshProvider(provider, strategy);
				expect(discoveryKeys).toEqual(["rot-key-1"]);
				const model = registry.find(provider, "rot-model");
				if (!model) throw new Error("usable stored key was disabled by its sibling");
				const publication = auth.keys.discoveryBinding(provider);
				expect(registry.getModelRequestBinding(model)?.authority).toBe("catalog");
				for (const [index, session] of sessions.entries()) {
					if (expected[index] === undefined) {
						await expect(registry.getApiKey(model, session)).rejects.toBeInstanceOf(ModelCatalogAuthorityError);
					} else {
						expect(await registry.getApiKey(model, session)).toBe(expected[index]);
					}
					expect(auth.keys.discoveryBinding(provider)).toEqual(publication);
				}
			} finally {
				auth.close();
				fs.rmSync(dir, { recursive: true, force: true });
			}
		});
	}
}

test("a previously empty command cannot gain request authority before rediscovery", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "recover-command-authority-"));
	const auth = await AuthStorage.create(":memory:");
	try {
		const provider = "rot-prov";
		const tokenFile = path.join(dir, "fixture-output");
		fs.writeFileSync(tokenFile, "");
		const { command, counter } = realCredentialCommand(
			dir,
			`process.stdout.write(fs.readFileSync(${JSON.stringify(tokenFile)}, "utf8"));`,
		);
		await auth.credentials.set(provider, [
			{ type: "api_key", key: "rot-key-1" },
			{ type: "api_key", key: command },
		]);
		const registry = new ModelRegistry(auth, path.join(dir, "absent.json"), {
			cacheDbPath: path.join(dir, "models.db"),
			fetch: async input => {
				if (String(input) === "https://catalog.stencil.so/models.json.zstd") return Response.json({});
				throw new Error(`Unexpected fixture URL: ${String(input)}`);
			},
		});
		registry.registerProvider(provider, {
			baseUrl: "https://recovered-command.invalid/v1",
			api: "openai-completions",
			fetchDynamicModels: async () => [
				{
					id: "recovered-model",
					name: "Recovered command model",
					reasoning: false,
					input: ["text"],
					contextWindow: 4_096,
					maxTokens: 1_024,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				},
			],
		});
		await registry.refreshProvider(provider, "online-if-uncached");
		const old = registry.find(provider, "recovered-model");
		if (!old) throw new Error("initial usable sibling was not published");
		expect(await registry.getApiKey(old, "s-b")).toBe("rot-key-1");
		expect(fs.readFileSync(counter, "utf8")).toBe("x");
		fs.writeFileSync(tokenFile, "cmd-recovered-key");
		// Clear only the host result/backoff cache, as for the next command
		// retry. No new auth publication or discovery identity is supplied.
		invalidateCommandConfig(command);
		await expect(registry.getApiKey(old, "s-a")).rejects.toBeInstanceOf(ModelCatalogAuthorityError);
		expect(fs.readFileSync(counter, "utf8")).toBe("xx");
		await expect(registry.getApiKey(old, "s-b")).rejects.toBeInstanceOf(ModelCatalogAuthorityError);
		await registry.refreshProvider(provider, "online-if-uncached");
		const fresh = registry.find(provider, "recovered-model");
		if (!fresh) throw new Error("explicit rediscovery did not restore the usable pool");
		expect(await registry.getApiKey(fresh, "s-a")).toBe("cmd-recovered-key");
		expect(await registry.getApiKey(fresh, "s-b")).toBe("rot-key-1");
		await expect(registry.getApiKey(old, "s-a")).rejects.toBeInstanceOf(ModelCatalogAuthorityError);
		expect(fs.readFileSync(counter, "utf8")).toBe("xx");
	} finally {
		auth.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
