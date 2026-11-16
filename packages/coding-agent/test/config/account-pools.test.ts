import { describe, expect, it } from "bun:test";
import {
	SessionAccountPoolScope,
	scopedModelRegistryPools,
	unwrapScopedModelRegistry,
	validateAgentAccountPools,
} from "@oh-my-pi/pi-coding-agent/config/account-pools";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type ExecutorOptions, subagentRunRequest } from "@oh-my-pi/pi-coding-agent/task/executor";
import { cfgTaskAgentAccountPools } from "@oh-my-pi/pi-coding-agent/task/settings";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

function oauthCredential(suffix: string) {
	return {
		type: "oauth" as const,
		access: `access-${suffix}`,
		refresh: `refresh-${suffix}`,
		expires: Date.now() + 60 * 60_000,
		accountId: `account-${suffix}`,
		email: `${suffix}@example.com`,
		orgId: `org-${suffix}`,
	};
}

describe("task.agentAccountPools", () => {
	it("keeps an empty provider list as a deny-all pool and lets null clear an agent", () => {
		expect(validateAgentAccountPools(undefined)).toEqual({});
		expect(validateAgentAccountPools(null)).toEqual({});
		expect(
			validateAgentAccountPools({
				reviewer: { anthropic: ["email:a@example.com|org:org-a"], "openai-codex": [] },
				cleared: null,
			}),
		).toEqual({ reviewer: { anthropic: ["email:a@example.com|org:org-a"], "openai-codex": [] } });
	});

	it("accepts exclusion entries, the * wildcard, and the mixed-version form", () => {
		const pools = {
			reviewer: {
				anthropic: ["!email:corp@example.com|org:org-corp"],
				"openai-codex": [
					"email:a@example.com|org:org-a",
					"email:b@example.com|org:org-b",
					"!email:c@example.com|org:org-c",
				],
				"google-antigravity": ["*"],
				// Read as all-except-corp here, and as the allow-list {a, b} by an older build that a
				// live config reload reaches, since "*" and "!…" match no account there.
				xai: ["*", "!email:corp@example.com", "email:a@example.com", "email:b@example.com"],
			},
		};
		expect(validateAgentAccountPools(pools)).toEqual(pools);
	});

	it("rejects every malformed level instead of widening the agent to all accounts", () => {
		const malformed: [unknown, string][] = [
			["reviewer", "Invalid task.agentAccountPools:"],
			[[], "Invalid task.agentAccountPools:"],
			[{ reviewer: ["email:a@example.com"] }, "Invalid task.agentAccountPools.reviewer:"],
			[{ reviewer: { anthropic: "email:a@example.com" } }, "Invalid task.agentAccountPools.reviewer.anthropic:"],
			[{ reviewer: { anthropic: null } }, "Invalid task.agentAccountPools.reviewer.anthropic:"],
			[
				{ reviewer: { anthropic: [""] } },
				"Invalid task.agentAccountPools.reviewer.anthropic: an identity key must be non-empty.",
			],
			[
				{ reviewer: { anthropic: [" email:a@example.com"] } },
				'Invalid task.agentAccountPools.reviewer.anthropic: " email:a@example.com" has surrounding whitespace.',
			],
			[{ reviewer: { anthropic: [42] } }, "Invalid task.agentAccountPools.reviewer.anthropic: expected a list"],
			[
				{ reviewer: { anthropic: ["!"] } },
				'Invalid task.agentAccountPools.reviewer.anthropic: an exclusion needs an identity key after "!".',
			],
			[
				{ reviewer: { anthropic: ["! email:a@example.com"] } },
				'Invalid task.agentAccountPools.reviewer.anthropic: "! email:a@example.com" has surrounding whitespace.',
			],
			[
				{ reviewer: { anthropic: ["!!email:a@example.com|org:org-a"] } },
				'Invalid task.agentAccountPools.reviewer.anthropic: "!!email:a@example.com|org:org-a" doubles the "!" prefix.',
			],
			[
				{ reviewer: { anthropic: ["email:a@example.com|org:org-a", "!email:a@example.com|org:org-a"] } },
				'Invalid task.agentAccountPools.reviewer.anthropic: "email:a@example.com|org:org-a" is both listed and excluded.',
			],
			[
				{ reviewer: { anthropic: ["!*"] } },
				'Invalid task.agentAccountPools.reviewer.anthropic: cannot exclude the "*" wildcard.',
			],
			[
				{ reviewer: { anthropic: ["*", "email:a@example.com|org:org-a", "!email:a@example.com|org:org-a"] } },
				'Invalid task.agentAccountPools.reviewer.anthropic: "email:a@example.com|org:org-a" is both listed and excluded.',
			],
			[
				{ reviewer: { anthropic: ["* "] } },
				'Invalid task.agentAccountPools.reviewer.anthropic: "* " has surrounding whitespace.',
			],
		];
		for (const [value, message] of malformed) {
			expect(() => validateAgentAccountPools(value)).toThrow(message);
		}
	});

	it("fails settings load on a malformed pool", async () => {
		await expect(
			Settings.loadIsolated({
				inMemory: true,
				overrides: { "task.agentAccountPools": { reviewer: { anthropic: "email:a@example.com" } } },
			}),
		).rejects.toThrow("Invalid task.agentAccountPools.reviewer.anthropic:");
	});

	it("keeps an agent named __proto__ restricted across settings layers", async () => {
		// YAML parses `__proto__` as an own key; layer merging and validation must keep it one.
		const tempDir = TempDir.createSync("@pi-account-pools-");
		try {
			const overlay = tempDir.join("overlay.yml");
			await Bun.write(overlay, "task:\n  agentAccountPools:\n    __proto__:\n      anthropic: []\n");
			const settings = await Settings.loadIsolated({
				inMemory: true,
				configFiles: [overlay],
				overrides: { "task.agentAccountPools": { reviewer: { anthropic: [] } } },
			});
			// Dispatch and revival read the pools through the validator.
			const pools = validateAgentAccountPools(cfgTaskAgentAccountPools.get(settings));
			expect(Object.getOwnPropertyDescriptor(pools, "__proto__")?.value).toEqual({ anthropic: [] });
			expect(pools.reviewer).toEqual({ anthropic: [] });
		} finally {
			tempDir.removeSync();
		}
	});

	it("serves an account logged in after an exclusion-only scope was created, never the excluded one", async () => {
		const authStorage = createInMemoryAuthStorage();
		try {
			await authStorage.credentials.set("anthropic", [oauthCredential("corp"), oauthCredential("a")]);
			const scope = new SessionAccountPoolScope(
				authStorage,
				{ anthropic: ["!email:corp@example.com|org:org-corp"] },
				"pooled",
			);
			try {
				expect(await authStorage.keys.get("anthropic", "pooled")).toBe("access-a");
				await authStorage.credentials.upsert("anthropic", oauthCredential("b"));
				const permitted = authStorage.oauth
					.accounts("anthropic")
					.filter(account => authStorage.sessions.permits("anthropic", "pooled", account.credentialId))
					.map(account => account.accountId);
				expect(permitted).toEqual(["account-a", "account-b"]);
				// Only the excluded account is left: the pooled session fails instead of borrowing it.
				for (const account of authStorage.oauth.accounts("anthropic")) {
					if (account.accountId !== "account-corp") {
						await authStorage.credentials.disable(account.credentialId, "test");
					}
				}
				await expect(authStorage.keys.get("anthropic", "pooled")).rejects.toThrow(
					"restricted to its OAuth account pool and none of those accounts is available",
				);
				expect(await authStorage.keys.get("anthropic", "unpooled")).toBe("access-corp");
			} finally {
				scope.release();
			}
		} finally {
			authStorage.close();
		}
	});

	it('the mixed-version list ["*", "!k", a, b] admits a later account and never k', async () => {
		const authStorage = createInMemoryAuthStorage();
		try {
			await authStorage.credentials.set("anthropic", [
				oauthCredential("k"),
				oauthCredential("a"),
				oauthCredential("b"),
			]);
			const scope = new SessionAccountPoolScope(
				authStorage,
				{
					anthropic: [
						"*",
						"!email:k@example.com|org:org-k",
						"email:a@example.com|org:org-a",
						"email:b@example.com|org:org-b",
					],
				},
				"pooled",
			);
			try {
				await authStorage.credentials.upsert("anthropic", oauthCredential("c"));
				const permitted = authStorage.oauth
					.accounts("anthropic")
					.filter(account => authStorage.sessions.permits("anthropic", "pooled", account.credentialId))
					.map(account => account.accountId);
				expect(permitted).toEqual(["account-a", "account-b", "account-c"]);
				for (const account of authStorage.oauth.accounts("anthropic")) {
					if (account.accountId !== "account-k")
						await authStorage.credentials.disable(account.credentialId, "test");
				}
				await expect(authStorage.keys.get("anthropic", "pooled")).rejects.toThrow(
					"restricted to its OAuth account pool and none of those accounts is available",
				);
			} finally {
				scope.release();
			}
		} finally {
			authStorage.close();
		}
	});

	it("unwraps a scoped parent registry for worker subagent requests while carrying its pools across", () => {
		const tempDir = TempDir.createSync("@pi-account-pools-worker-request-");
		const authStorage = createInMemoryAuthStorage();
		try {
			const baseRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
			const parentPools = { anthropic: ["*", "!email:corp@example.com|org:org-corp"] };
			const scope = new SessionAccountPoolScope(authStorage, parentPools, "parent-session");
			try {
				const scopedRegistry = scope.registry(baseRegistry);
				expect(unwrapScopedModelRegistry(scopedRegistry)).toBe(baseRegistry);
				expect(scopedModelRegistryPools(scopedRegistry)).toEqual(parentPools);

				// A child without its own pool entry inherits the parent's pools across
				// the worker request boundary, while its modelRegistry is unwrapped so the
				// worker reuses the single canonical mirror.
				const inherited = subagentRunRequest({
					cwd: tempDir.path(),
					agent: { name: "task", description: "task", systemPrompt: "test", source: "bundled" },
					task: "check",
					index: 0,
					id: "child-inherited",
					modelRegistry: scopedRegistry,
				} as ExecutorOptions);
				expect(inherited.options.modelRegistry).toBe(baseRegistry);
				expect(inherited.options.oauthAccountPools).toEqual(parentPools);

				// A child with its own pool entry keeps its own pools and still unwraps the registry.
				const childPools = { anthropic: ["!email:other@example.com|org:org-other"] };
				const overridden = subagentRunRequest({
					cwd: tempDir.path(),
					agent: { name: "reviewer", description: "reviewer", systemPrompt: "test", source: "bundled" },
					task: "check",
					index: 0,
					id: "child-overridden",
					modelRegistry: scopedRegistry,
					oauthAccountPools: childPools,
				} as ExecutorOptions);
				expect(overridden.options.modelRegistry).toBe(baseRegistry);
				expect(overridden.options.oauthAccountPools).toEqual(childPools);
			} finally {
				scope.release();
			}
		} finally {
			authStorage.close();
			tempDir.removeSync();
		}
	});
});
