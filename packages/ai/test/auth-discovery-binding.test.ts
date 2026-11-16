import { afterEach, expect, test } from "bun:test";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { registerOAuthProvider, unregisterOAuthProviders } from "@oh-my-pi/pi-ai/registry/oauth";

afterEach(() => {
	unregisterOAuthProviders("auth-discovery-binding-test");
});

test("discovery bindings use resolved credentials, not command text", async () => {
	const auth = await AuthStorage.create(":memory:");
	const provider = "binding-fixture-command";
	let key = "fixture-account-a";
	let calls = 0;
	const resolver = async () => {
		calls += 1;
		return key;
	};
	try {
		auth.keys.setResolver(resolver);
		auth.keys.setConfig(provider, "!fixture-command");
		expect(auth.keys.discoveryBinding(provider)).toBeUndefined();
		expect(calls).toBe(0);
		const first = await auth.keys.peekWithBinding(provider);
		if (!first) throw new Error("fixture resolution missing");
		expect(first.apiKey).toBe(key);
		expect(first.binding.identity).not.toContain(key);
		const generation = auth.credentials.generation;
		auth.keys.setResolver(resolver);
		auth.keys.setConfig(provider, "!fixture-command");
		expect(auth.credentials.generation).toBe(generation);
		expect(auth.keys.discoveryBinding(provider)).toEqual(first.binding);
		expect(calls).toBe(1);
		key = "fixture-account-b";
		expect(
			await auth.keys.get(provider, undefined, { expectedDiscoveryIdentity: first.binding.identity }),
		).toBeUndefined();
		expect(auth.keys.discoveryBinding(provider)).toBeUndefined();
		const next = await auth.keys.peekWithBinding(provider);
		if (!next) throw new Error("new fixture resolution missing");
		expect(next.binding.identity).not.toBe(first.binding.identity);
		expect(await auth.keys.get(provider, undefined, { expectedDiscoveryIdentity: next.binding.identity })).toBe(key);
	} finally {
		auth.close();
	}
});

test("invalidated in-flight resolution cannot publish an old binding", async () => {
	const auth = await AuthStorage.create(":memory:");
	const provider = "binding-fixture-inflight";
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let key = "fixture-a";
	try {
		auth.keys.setConfig(provider, "!fixture-inflight");
		auth.keys.setResolver(async () => {
			const captured = key;
			entered.resolve();
			await release.promise;
			return captured;
		});
		const first = auth.keys.peekWithBinding(provider);
		await entered.promise;
		key = "fixture-b";
		auth.keys.invalidateDiscovery(provider);
		release.resolve();
		expect(await first).toBeUndefined();
		expect((await auth.keys.peekWithBinding(provider))?.apiKey).toBe(key);
	} finally {
		release.resolve();
		auth.close();
	}
});

for (const identified of [true, false]) {
	test(`same-account OAuth renewal retains discovery authority: identified=${identified}`, async () => {
		const provider = "binding-fixture-oauth";
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		registerOAuthProvider({
			id: provider,
			name: provider,
			sourceId: "auth-discovery-binding-test",
			async login() {
				throw new Error("fixture login forbidden");
			},
			async refreshToken(credential) {
				entered.resolve();
				await release.promise;
				return {
					...credential,
					access: "fixture-access-renewed",
					refresh: "fixture-refresh-renewed",
					expires: Date.now() + 7_200_000,
				};
			},
			getApiKey(credential) {
				return credential.access;
			},
		});
		const auth = await AuthStorage.create(":memory:");
		try {
			await auth.credentials.set(provider, {
				type: "oauth",
				access: "fixture-access",
				refresh: "fixture-refresh",
				expires: Date.now() + 3_600_000,
				...(identified ? { email: "fixture@example.invalid", accountId: "fixture-account" } : {}),
			});
			const first = await auth.keys.peekWithBinding(provider);
			if (!first) throw new Error("fixture OAuth binding missing");
			const pending = auth.keys.getWithCredential(provider, "fixture-session", {
				forceRefresh: true,
				expectedDiscoveryIdentity: first.binding.identity,
			});
			await entered.promise;
			expect(auth.keys.discoveryBinding(provider)).toEqual(first.binding);
			release.resolve();
			expect((await pending)?.apiKey).toBe("fixture-access-renewed");
			expect(auth.keys.discoveryBinding(provider)).toEqual(first.binding);
		} finally {
			release.resolve();
			auth.close();
		}
	});
}

test("cold publication resolves lazily and locks its first effective identity", async () => {
	const auth = await AuthStorage.create(":memory:");
	const provider = "binding-fixture-cold";
	let calls = 0;
	try {
		auth.keys.setConfig(provider, "!fixture-cold");
		auth.keys.setResolver(async () => {
			calls++;
			return "fixture-cold-a";
		});
		const publication = auth.keys.discoveryPublication(provider);
		expect(publication?.resolved).toBe(false);
		expect(calls).toBe(0);
		const first = await auth.keys.getWithBinding(provider, "cold-session");
		expect(first?.binding.identity).toBe(publication?.identity);
		expect(first?.resolvedKey?.apiKey).toBe("fixture-cold-a");
		expect(calls).toBe(1);
		auth.keys.setRuntime(provider, "fixture-cold-b");
		expect(auth.keys.discoveryBinding(provider)).toBeUndefined();
		expect(auth.keys.discoveryPublication(provider)).toBeUndefined();
	} finally {
		auth.close();
	}
});

test("shadowed stored and configured keys do not revoke a winning runtime binding", async () => {
	const auth = await AuthStorage.create(":memory:");
	const provider = "binding-fixture-shadowed";
	try {
		auth.keys.setRuntime(provider, "fixture-winner");
		const first = await auth.keys.peekWithBinding(provider);
		expect(first?.apiKey).toBe("fixture-winner");
		auth.keys.setConfig(provider, "fixture-shadowed-config");
		await auth.credentials.set(provider, { type: "api_key", key: "!fixture-shadowed-stored" });
		auth.keys.invalidateDiscovery(provider, { commandsOnly: true });
		expect(auth.keys.discoveryBinding(provider)).toEqual(first?.binding);
		expect(await auth.keys.get(provider, undefined, { expectedDiscoveryIdentity: first?.binding.identity })).toBe(
			"fixture-winner",
		);
	} finally {
		auth.close();
	}
});

for (const targeted of [false, true]) {
	test(`stored command invalidation rejects its pending binding: targeted=${targeted}`, async () => {
		const auth = await AuthStorage.create(":memory:");
		const provider = "binding-fixture-stored-command";
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let key = "fixture-stored-a";
		let blocked = false;
		const invalidated: string[] = [];
		try {
			await auth.credentials.set(provider, { type: "api_key", key: "!fixture-stored-command" });
			auth.keys.setResolver(
				async () => {
					const captured = key;
					if (blocked) {
						entered.resolve();
						await release.promise;
					}
					return captured;
				},
				config => {
					invalidated.push(config);
				},
			);
			const first = await auth.keys.peekWithBinding(provider);
			expect(first?.apiKey).toBe("fixture-stored-a");
			blocked = true;
			const pending = auth.keys.peekWithBinding(provider);
			await entered.promise;
			key = "fixture-stored-b";
			auth.keys.invalidateDiscovery(targeted ? provider : undefined, { commandsOnly: true });
			release.resolve();
			expect(await pending).toBeUndefined();
			expect(auth.keys.discoveryBinding(provider)).toBeUndefined();
			expect(invalidated).toContain("!fixture-stored-command");
			blocked = false;
			const next = await auth.keys.peekWithBinding(provider);
			expect(next?.apiKey).toBe(key);
			expect(next?.binding.identity).not.toBe(first?.binding.identity);
		} finally {
			release.resolve();
			auth.close();
		}
	});
}

for (const mutation of ["runtime", "config"] as const) {
	test(`${mutation} preemption during pool adoption cannot publish the old env key`, async () => {
		const auth = await AuthStorage.create(":memory:");
		const previous = process.env.COPILOT_GITHUB_TOKEN;
		try {
			process.env.COPILOT_GITHUB_TOKEN = "ghp_preempt_fixture_a";
			const pending = auth.keys.peekWithBinding("github-copilot");
			if (mutation === "runtime") auth.keys.setRuntime("github-copilot", "ghp_preempt_fixture_b");
			else auth.keys.setConfig("github-copilot", "ghp_preempt_fixture_b");
			expect(await pending).toBeUndefined();
			expect(auth.keys.discoveryBinding("github-copilot")).toBeUndefined();
			expect((await auth.keys.peekWithBinding("github-copilot"))?.apiKey).toBe("ghp_preempt_fixture_b");
		} finally {
			if (previous === undefined) delete process.env.COPILOT_GITHUB_TOKEN;
			else process.env.COPILOT_GITHUB_TOKEN = previous;
			auth.close();
		}
	});
}

test("anonymous OAuth cache identity stays separate across stores with equal row ids", async () => {
	const first = await AuthStorage.create(":memory:");
	const second = await AuthStorage.create(":memory:");
	const provider = "github-copilot";
	try {
		for (const [auth, token] of [
			[first, "gho_fixture_a"],
			[second, "gho_fixture_b"],
		] as const) {
			await auth.credentials.set(provider, {
				type: "oauth",
				access: token,
				refresh: `refresh-${token}`,
				expires: Date.now() + 3_600_000,
			});
		}
		expect(first.credentials.list(provider)[0]?.id).toBe(second.credentials.list(provider)[0]?.id);
		const a = await first.keys.peekWithBinding(provider);
		const b = await second.keys.peekWithBinding(provider);
		if (!a || !b) throw new Error("anonymous Copilot binding missing");
		expect(JSON.parse(a.apiKey).token).toBe("gho_fixture_a");
		expect(JSON.parse(b.apiKey).token).toBe("gho_fixture_b");
		expect(a.binding.cacheIdentity).not.toBe(b.binding.cacheIdentity);
		expect(a.binding.identity).not.toBe(b.binding.identity);
		await first.credentials.remove(provider);
		expect(first.keys.discoveryBinding(provider)).toBeUndefined();
		await first.credentials.set(provider, {
			type: "oauth",
			access: "gho_fixture_c",
			refresh: "refresh-c",
			expires: Date.now() + 3_600_000,
		});
		const replacement = await first.keys.peekWithBinding(provider);
		expect(replacement?.binding.identity).not.toBe(a.binding.identity);
		expect(
			await first.keys.get(provider, undefined, { expectedDiscoveryIdentity: a.binding.identity }),
		).toBeUndefined();
	} finally {
		first.close();
		second.close();
	}
});

for (const identified of [false, true]) {
	test(`an expired non-refreshing peek preserves renewable OAuth authority: identified=${identified}`, async () => {
		const realNow = Date.now;
		let skew = 0;
		let commandCalls = 0;
		const auth = await AuthStorage.create(":memory:", {
			refreshOAuthCredential: async (_provider, _id, credential) => ({
				...credential,
				access: "sk-ant-oat-fixture-renewed",
				expires: Date.now() + 3_600_000,
			}),
		});
		try {
			Date.now = () => realNow() + skew;
			await auth.credentials.set("anthropic", {
				type: "oauth",
				access: "sk-ant-oat-fixture-original",
				refresh: "fixture-refresh",
				expires: Date.now() + 600_000,
				...(identified ? { accountId: "fixture-account", email: "fixture@example.invalid" } : {}),
			});
			auth.keys.setConfig("anthropic", "!shadowed-fallback", { fallback: true });
			auth.keys.setResolver(async () => {
				commandCalls++;
				return "fixture-shadowed-key";
			});
			const first = await auth.keys.peekWithBinding("anthropic");
			if (!first) throw new Error("initial OAuth authority missing");
			skew = 900_000;
			expect(await auth.keys.peekWithBinding("anthropic")).toBeUndefined();
			expect(auth.keys.discoveryBinding("anthropic")).toEqual(first.binding);
			expect(commandCalls).toBe(0);
			expect(
				await auth.keys.get("anthropic", "fixture", { expectedDiscoveryIdentity: first.binding.identity }),
			).toBe("sk-ant-oat-fixture-renewed");
			expect(auth.keys.discoveryBinding("anthropic")).toEqual(first.binding);
			expect(commandCalls).toBe(0);
		} finally {
			Date.now = realNow;
			auth.close();
		}
	});
}

for (const source of ["stored", "login"] as const) {
	for (const blocked of [false, true]) {
		test(`bound API-key pool preserves selector policy: source=${source}, blocked=${blocked}`, async () => {
			const provider = "binding-fixture-pool";
			const bound = await AuthStorage.create(":memory:");
			const plain = await AuthStorage.create(":memory:");
			try {
				for (const auth of [bound, plain]) {
					await auth.credentials.set(provider, [
						{
							type: "api_key",
							key: "fixture-pool-a",
							...(source === "login" ? { source: "login" } : {}),
						},
						{
							type: "api_key",
							key: "fixture-pool-b",
							...(source === "login" ? { source: "login" } : {}),
						},
						...(source === "login" ? [{ type: "api_key" as const, key: "!shadowed-stored" }] : []),
					]);
					auth.keys.setResolver(async value => {
						if (value.startsWith("!")) throw new Error("shadowed command must not resolve");
						return value;
					});
					if (blocked) {
						for (const row of auth.credentials.list(provider)) {
							await auth.limits.markReached(provider, "fixture-block", {
								credentialId: row.id,
								retryAfterMs: 60_000,
								providerTimed: true,
							});
						}
					}
				}
				const publication = await bound.keys.peekWithBinding(provider);
				if (!publication) throw new Error("API-key pool authority missing");
				await plain.keys.peek(provider);
				const selected = new Set<string>();
				for (const session of ["s-a", "s-b", "s-c", "s-d", "s-a"]) {
					const expected = await plain.keys.get(provider, session);
					const actual = await bound.keys.get(provider, session, {
						expectedDiscoveryIdentity: publication.binding.identity,
					});
					expect(actual).toBe(expected);
					if (!actual) throw new Error("existing selector lost its fallback");
					selected.add(actual);
				}
				if (!blocked) expect(selected.size).toBe(2);
				expect(bound.keys.discoveryBinding(provider)).toEqual(publication.binding);
				bound.sessions.restrict(provider, "restricted", []);
				await expect(
					bound.keys.get(provider, "restricted", { expectedDiscoveryIdentity: publication.binding.identity }),
				).rejects.toThrow();
				bound.keys.setRuntime(provider, "fixture-new-source");
				expect(
					await bound.keys.get(provider, "s-a", { expectedDiscoveryIdentity: publication.binding.identity }),
				).toBeUndefined();
			} finally {
				bound.close();
				plain.close();
			}
		});
	}
}

test("publication attests an unselected command before its first request, without TOFU", async () => {
	const provider = "binding-fixture-command-pool";
	const auth = await AuthStorage.create(":memory:");
	const plain = await AuthStorage.create(":memory:");
	const values = new Map([
		["!fixture-a", "fixture-a"],
		["!fixture-b", "fixture-b"],
	]);
	const calls: string[] = [];
	try {
		for (const storage of [auth, plain])
			await storage.credentials.set(provider, [
				{ type: "api_key", key: "!fixture-a" },
				{ type: "api_key", key: "!fixture-b" },
			]);
		auth.keys.setResolver(async reference => {
			calls.push(reference);
			return values.get(reference);
		});
		plain.keys.setResolver(async reference => reference.slice(1));
		const first = await auth.keys.peekWithBinding(provider);
		if (!first) throw new Error("command pool authority missing");
		await plain.keys.peek(provider);
		expect(calls).toEqual(["!fixture-a", "!fixture-b"]);
		values.set("!fixture-b", "fixture-b-changed-before-first-use");
		let denied = false;
		for (const session of ["first", "second", "third"]) {
			const expected = await plain.keys.get(provider, session);
			const actual = await auth.keys.get(provider, session, { expectedDiscoveryIdentity: first.binding.identity });
			if (expected === "fixture-b") {
				expect(actual).toBeUndefined();
				denied = true;
				break;
			}
			expect(actual).toBe("fixture-a");
		}
		expect(denied).toBe(true);
		expect(auth.keys.discoveryBinding(provider)).toBeUndefined();
		const replacement = await auth.keys.peekWithBinding(provider);
		expect(replacement?.binding.identity).not.toBe(first.binding.identity);
	} finally {
		auth.close();
		plain.close();
	}
});

test("cache-only pool publication never runs an unresolved command", async () => {
	const provider = "binding-fixture-cache-only-pool";
	const auth = await AuthStorage.create(":memory:");
	const cache = new Map<string, string>();
	let executions = 0;
	try {
		await auth.credentials.set(provider, [
			{ type: "api_key", key: "!fixture-a" },
			{ type: "api_key", key: "!fixture-b" },
		]);
		auth.keys.setResolver(
			async reference => {
				executions++;
				const value = reference.slice(1);
				cache.set(reference, value);
				return value;
			},
			reference => {
				cache.delete(reference);
			},
			async reference => cache.get(reference),
		);
		expect(await auth.keys.peekWithBinding(provider, { allowCommandExecution: false })).toBeUndefined();
		expect(executions).toBe(0);
		const first = await auth.keys.peekWithBinding(provider);
		if (!first) throw new Error("online command pool resolution missing");
		expect(executions).toBe(2);
		const cached = await auth.keys.peekWithBinding(provider, { allowCommandExecution: false });
		expect(cached?.binding).toEqual(first.binding);
		expect(executions).toBe(2);
		auth.keys.invalidateDiscovery(provider, { commandsOnly: true });
		expect(await auth.keys.peekWithBinding(provider, { allowCommandExecution: false })).toBeUndefined();
		expect(executions).toBe(2);
		const renewed = await auth.keys.peekWithBinding(provider);
		expect(renewed?.binding.identity).toBe(first.binding.identity);
	} finally {
		auth.close();
	}
});

for (const mutation of ["runtime", "membership", "invalidation"] as const) {
	test(`unselected in-flight pool command cannot cross ${mutation}`, async () => {
		const provider = "binding-fixture-pool-inflight";
		const auth = await AuthStorage.create(":memory:");
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		try {
			await auth.credentials.set(provider, [
				{ type: "api_key", key: "fixture-a" },
				{ type: "api_key", key: "!fixture-b" },
			]);
			auth.keys.setResolver(async reference => {
				if (reference !== "!fixture-b") return reference;
				entered.resolve();
				await release.promise;
				return "fixture-b";
			});
			const pending = auth.keys.peekWithBinding(provider);
			await entered.promise;
			if (mutation === "runtime") auth.keys.setRuntime(provider, "fixture-new-winner");
			else if (mutation === "membership") await auth.credentials.remove(provider);
			else auth.keys.invalidateDiscovery(provider, { commandsOnly: true });
			release.resolve();
			expect(await pending).toBeUndefined();
			expect(auth.keys.discoveryBinding(provider)).toBeUndefined();
		} finally {
			release.resolve();
			auth.close();
		}
	});
}

test("cache-only unknowns fail closed while resolved empty members preserve usable sessions", async () => {
	const provider = "binding-fixture-unknown-output";
	const auth = await AuthStorage.create(":memory:");
	let commandCalls = 0;
	try {
		await auth.credentials.set(provider, [
			{ type: "api_key", key: "fixture-a" },
			{ type: "api_key", key: "!unresolved" },
		]);
		auth.keys.setResolver(async reference => {
			if (reference !== "!unresolved") return reference;
			commandCalls++;
			return undefined;
		});
		expect(await auth.keys.peekWithBinding(provider, { allowCommandExecution: false })).toBeUndefined();
		expect(auth.keys.discoveryBinding(provider)).toBeUndefined();
		expect(commandCalls).toBe(0);
		const publication = await auth.keys.peekWithBinding(provider);
		if (!publication) throw new Error("usable sibling was disabled by an empty resolved command");
		expect(publication.apiKey).toBe("fixture-a");
		expect(commandCalls).toBe(1);
		let usable = false;
		for (const session of ["s-a", "s-b", "s-c", "s-d"]) {
			const expected = await auth.keys.get(provider, session);
			expect(
				await auth.keys.get(provider, session, { expectedDiscoveryIdentity: publication.binding.identity }),
			).toBe(expected);
			usable ||= expected === "fixture-a";
		}
		expect(usable).toBe(true);
		expect(auth.keys.discoveryBinding(provider)).toEqual(publication.binding);
	} finally {
		auth.close();
	}
});

for (const outcome of ["renewed", "failed"] as const) {
	test(`cold expired OAuth precedes fallback publication: ${outcome}`, async () => {
		let refreshes = 0;
		let fallbackCalls = 0;
		let cachedFallback: string | undefined;
		const auth = await AuthStorage.create(":memory:", {
			refreshOAuthCredential: async (_provider, _id, credential) => {
				refreshes++;
				if (outcome === "failed") throw new Error("fixture refresh unavailable");
				return { ...credential, access: "sk-ant-oat-cold-renewed", expires: Date.now() + 3_600_000 };
			},
		});
		try {
			await auth.credentials.set("anthropic", {
				type: "oauth",
				access: "sk-ant-oat-cold-expired",
				refresh: "fixture-refresh",
				expires: 1,
				accountId: "cold-account",
			});
			auth.keys.setConfig("anthropic", "!fixture-fallback", { fallback: true });
			auth.keys.setResolver(
				async () => {
					fallbackCalls++;
					cachedFallback = "fixture-fallback";
					return cachedFallback;
				},
				undefined,
				async () => cachedFallback,
			);
			expect(await auth.keys.peekWithBinding("anthropic")).toBeUndefined();
			expect(auth.keys.discoveryBinding("anthropic")).toBeUndefined();
			expect(refreshes).toBe(0);
			expect(fallbackCalls).toBe(0);
			const resolved = await auth.keys.getWithBinding("anthropic", "cold");
			if (!resolved) throw new Error("normal resolver did not establish its winning source");
			expect(refreshes).toBeGreaterThan(0);
			expect(resolved.apiKey).toBe(outcome === "renewed" ? "sk-ant-oat-cold-renewed" : "fixture-fallback");
			expect(fallbackCalls).toBe(outcome === "renewed" ? 0 : 1);
			const cached = await auth.keys.peekWithBinding("anthropic", {
				includeExpired: true,
				allowCommandExecution: false,
			});
			expect(cached?.binding).toEqual(resolved.binding);
			expect(cached?.apiKey).toBe(resolved.apiKey);
			expect(fallbackCalls).toBe(outcome === "renewed" ? 0 : 1);
		} finally {
			auth.close();
		}
	});
}
