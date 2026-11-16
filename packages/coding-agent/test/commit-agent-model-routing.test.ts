import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, vi } from "bun:test";
import { AuthStorage, Effort, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { runAgenticCommit } from "@oh-my-pi/pi-coding-agent/commit/agentic";
import * as agentModule from "@oh-my-pi/pi-coding-agent/commit/agentic/agent";
import type { CommitAgentInput } from "@oh-my-pi/pi-coding-agent/commit/agentic/agent";
import type { CommitAgentState } from "@oh-my-pi/pi-coding-agent/commit/agentic/state";
import * as modelSelection from "@oh-my-pi/pi-coding-agent/commit/model-selection";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import type { VcsGitRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";

let authStorage: AuthStorage | undefined;

afterEach(() => {
	authStorage?.close();
	authStorage = undefined;
	vi.restoreAllMocks();
});

describe("agentic commit model routing", () => {
	it("runs the parent commit agent on the selected commit model", async () => {
		const primaryModel = getBundledModel("anthropic", "claude-opus-4-5");
		const smolModel = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!primaryModel || !smolModel) throw new Error("Expected bundled commit test models");

		authStorage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
		await authStorage.credentials.reload();
		vi.spyOn(Settings, "init").mockResolvedValue(Settings.isolated());
		vi.spyOn(ModelRegistry.prototype, "refresh").mockResolvedValue(undefined);
		vi.spyOn(sdkModule, "discoverAuthStorage").mockResolvedValue(authStorage);
		vi.spyOn(sdkModule, "discoverContextFiles").mockResolvedValue([]);
		vi.spyOn(sdkModule, "loadCliExtensionProviders").mockResolvedValue(undefined);
		vi.spyOn(modelSelection, "resolvePrimaryModel").mockResolvedValue({
			model: primaryModel,
			apiKey: "primary-key",
			thinkingLevel: Effort.High,
			policy: { role: "commit" },
		});
		vi.spyOn(modelSelection, "resolveSmolModel").mockResolvedValue({
			model: smolModel,
			apiKey: "smol-key",
			thinkingLevel: Effort.Minimal,
			policy: { role: "smol" },
		});
		vi.spyOn(vcs, "requireGit").mockReturnValue({
			changedFiles: async () => ["src/a.ts"],
			commitCreate: async () => "0123456789abcdef0123456789abcdef01234567",
			diffText: async () => "diff --git a/src/a.ts b/src/a.ts\n+export const value = 1;\n",
			numstat: async () => [{ path: "src/a.ts", added: 1, removed: 0 }],
		} as unknown as VcsGitRepo);
		const runSession = vi
			.spyOn(agentModule, "runCommitAgentSession")
			.mockImplementation(async (input: CommitAgentInput) => {
				const state: CommitAgentState = {
					proposal: {
						analysis: { type: "fix", scope: "test", details: [], issueRefs: [] },
						summary: "fixed model routing",
						warnings: [],
					},
				};
				await input.onComplete?.(state);
				return state;
			});

		await runAgenticCommit({
			noChangelog: true,
			push: false,
			dryRun: true,
			model: `${primaryModel.provider}/${primaryModel.id}`,
		});

		expect(runSession).toHaveBeenCalledWith(
			expect.objectContaining({ model: primaryModel, thinkingLevel: Effort.High }),
		);
	});

	it("resolves the commit model from the configured preset, never from the roles and models it excludes", async () => {
		const presetModel = getBundledModel("anthropic", "claude-sonnet-4-5");
		const excludedModel = getBundledModel("anthropic", "claude-opus-4-5");
		if (!presetModel || !excludedModel) throw new Error("Expected bundled commit test models");
		const selector = (model: { provider: string; id: string }) => `${model.provider}/${model.id}`;

		authStorage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
		await authStorage.credentials.reload();
		vi.spyOn(Settings, "init").mockResolvedValue(
			Settings.isolated({
				modelPreset: "team",
				// What the run would use without the preset.
				modelRoles: { commit: selector(excludedModel) },
				modelPresets: {
					team: {
						modelRoles: { default: selector(presetModel), commit: selector(presetModel) },
						execution: { policy: { allowedModels: [selector(presetModel)] } },
					},
				},
			}),
		);
		vi.spyOn(ModelRegistry.prototype, "refresh").mockResolvedValue(undefined);
		vi.spyOn(ModelRegistry.prototype, "getAvailable").mockReturnValue([excludedModel, presetModel]);
		vi.spyOn(ModelRegistry.prototype, "find").mockImplementation((_provider, id) =>
			id === presetModel.id ? presetModel : excludedModel,
		);
		vi.spyOn(ModelRegistry.prototype, "getApiKey").mockResolvedValue("key");
		vi.spyOn(sdkModule, "discoverAuthStorage").mockResolvedValue(authStorage);
		vi.spyOn(sdkModule, "discoverContextFiles").mockResolvedValue([]);
		vi.spyOn(sdkModule, "loadCliExtensionProviders").mockResolvedValue(undefined);
		vi.spyOn(vcs, "requireGit").mockReturnValue({
			changedFiles: async () => ["src/a.ts"],
			diffText: async () => "diff --git a/src/a.ts b/src/a.ts\n+export const value = 1;\n",
			numstat: async () => [{ path: "src/a.ts", added: 1, removed: 0 }],
		} as unknown as VcsGitRepo);
		const runSession = vi
			.spyOn(agentModule, "runCommitAgentSession")
			.mockImplementation(async (input: CommitAgentInput) => {
				const state: CommitAgentState = {
					proposal: {
						analysis: { type: "fix", scope: "test", details: [], issueRefs: [] },
						summary: "fixed model routing",
						warnings: [],
					},
				};
				await input.onComplete?.(state);
				return state;
			});

		await runAgenticCommit({ noChangelog: true, push: false, dryRun: true });
		expect(runSession).toHaveBeenCalledTimes(1);
		expect(runSession.mock.calls[0]?.[0].model).toBe(presetModel);

		// An override outside the preset is refused when it is resolved: no agent starts, no fallback commit is written.
		await expect(
			runAgenticCommit({ noChangelog: true, push: false, dryRun: true, model: selector(excludedModel) }),
		).rejects.toThrow("No model available for commit generation");
		expect(runSession).toHaveBeenCalledTimes(1);
	});
});
