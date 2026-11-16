import { describe, expect, it } from "bun:test";
import { getBundledModel, getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { DEFAULT_MODEL_PER_PROVIDER } from "@oh-my-pi/pi-catalog/provider-models";
import { buildModelProviderPriorityRank } from "@oh-my-pi/pi-catalog/identity/priority";
import { TempDir } from "@oh-my-pi/pi-utils";
import { pickDefaultAvailableModel, rolePriorityDefaults } from "../src/config/model-resolver";

/** Catalog role-defaults keep Argon behind the live defaults (behavior.kdl); settings no longer pin it. */
const ARGON = "google-antigravity/gemini-4-argon:high";
/** Antigravity is paused upstream (403 since 14.11): each role leads with a live default. */
const ROLE_HEADS = {
	smol: "claude-haiku-5-5",
	slow: "openai-codex/gpt-5.6-sol",
	judge: "typesafe/jev-1.14.0",
} as const;

function runLiveSettingsProbe(agentDir: string, cwd: string): Record<string, any> {
	const proc = Bun.spawnSync(
		[process.execPath, `${import.meta.dir}/fixtures/frontier-defaults-probe.ts`, agentDir, cwd],
		{
			cwd: process.cwd(),
			env: {
				...process.env,
				NODE_ENV: undefined,
				BUN_ENV: undefined,
				PI_TEST_RUNTIME: undefined,
				HOME: agentDir,
				XDG_CONFIG_HOME: `${agentDir}/.config`,
				XDG_DATA_HOME: `${agentDir}/.local/share`,
				XDG_CACHE_HOME: `${agentDir}/.cache`,
			},
		},
	);
	if (proc.exitCode !== 0) {
		throw new Error(`probe exited ${proc.exitCode}: ${proc.stderr.toString()}`);
	}
	return JSON.parse(proc.stdout.toString());
}

describe("Yuri Argon Frontier fork defaults", () => {
	it("places google-antigravity first in provider priority and sets its provider default to gemini-4-argon", () => {
		expect(DEFAULT_MODEL_PER_PROVIDER["google-antigravity"]).toBe("gemini-4-argon");
		const rank = buildModelProviderPriorityRank();
		expect(rank.get("google-antigravity")).toBe(0);
		expect(rank.get("google-antigravity")!).toBeLessThan(rank.get("openai-codex")!);
		for (const role of ["smol", "slow", "judge"] as const) {
			const defaults = rolePriorityDefaults(role);
			expect(defaults[0], role).toBe(ROLE_HEADS[role]);
			expect(defaults.indexOf(ARGON), role).toBeGreaterThan(0);
		}
		// Argon follows every named live default; only the generic role aliases come after it.
		expect(rolePriorityDefaults("smol").indexOf(ARGON)).toBeGreaterThan(
			rolePriorityDefaults("smol").indexOf("-mini"),
		);
		expect(rolePriorityDefaults("slow").indexOf(ARGON)).toBeGreaterThan(
			rolePriorityDefaults("slow").indexOf("opus-4.8"),
		);
		expect(rolePriorityDefaults("judge").indexOf(ARGON)).toBeLessThan(rolePriorityDefaults("judge").indexOf("@tiny"));
		expect(rolePriorityDefaults("image")[0]).toBe("google-antigravity/gemini-3-pro-image");
	});

	it("picks the startup default by the upstream provider-default rule, not a hard-coded Argon preference", () => {
		const antigravityArgon = getBundledModel("google-antigravity", "gemini-4-argon");
		const opus = getBundledModel("anthropic", "claude-opus-5-5");
		const codex = getBundledModel("openai-codex", "gpt-6.1-sol");

		// Antigravity was paused upstream and returns 403 since 14.11: a model at the end of the pool never jumps ahead.
		expect(pickDefaultAvailableModel([opus, codex, antigravityArgon])?.id).toBe(opus.id);
		expect(pickDefaultAvailableModel([opus, codex])?.id).toBe(opus.id);
	});

	it("seeds the live-runtime Settings base layer with Argon roles, fallback chains and subagent overrides, while honoring config.yml", async () => {
		const temp = TempDir.createSync("@pi-frontier-defaults-");
		try {
			const emptyAgent = temp.join("empty-agent");
			const work = temp.join("work");
			await Bun.write(`${emptyAgent}/config.yml`, "{}\n");
			await Bun.write(`${work}/.keep`, "");

			const fresh = runLiveSettingsProbe(emptyAgent, work);
			expect(fresh.defaultThinkingLevel).toBe("high");
			expect(fresh.disabledProviders).toEqual(["litellm"]);
			expect(fresh.modelProviderOrder[0]).toBe("google-antigravity");
			// Upstream behaviour: no built-in role pins, fallback chains or per-agent model/advisor chains.
			expect(fresh.modelRoles).toEqual({});
			expect(fresh.fallbackChains).toEqual({});
			expect(fresh.taskIsolationEnabled).toBe(true);
			expect(fresh.taskEnableEffort).toBe(true);
			expect(fresh.taskEnableLsp).toBe(true);
			expect(fresh.taskShowResolvedModelBadge).toBe(true);
			expect(fresh.taskMaxConcurrency).toBe(16);
			expect(fresh.taskAgentModelOverrides).toEqual({});
			expect(fresh.taskAgentAdvisor).toEqual({});
			expect(fresh.advisorEnabled).toBe(true);
			expect(fresh.advisorReviewMode).toBe("agent-end");

			// Every model selector in the default chains and overrides must name a real bundled model.
			const allSelectors = new Set<string>([
				...Object.values<string>(fresh.modelRoles).filter(s => !s.startsWith("web/")),
				...Object.values<string[]>(fresh.fallbackChains).flat(),
				...Object.values<string | string[]>(fresh.taskAgentModelOverrides).flat(),
				...Object.values<string>(fresh.taskAgentAdvisor),
			]);
			for (const selector of allSelectors) {
				const [provider, rawId] = selector.replace(/:[^/]*$/, "").split("/");
				const ids = getBundledModels(provider).map(m => m.id);
				expect(ids, selector).toContain(rawId);
			}

			// User config.yml overrides win over the base layer without wiping sibling keys.
			const customAgent = temp.join("custom-agent");
			await Bun.write(
				`${customAgent}/config.yml`,
				[
					"modelRoles:",
					"  smol: anthropic/claude-haiku-5-5",
					"task:",
					"  maxConcurrency: 8",
					"advisor:",
					"  enabled: false",
					"",
				].join("\n"),
			);
			const overridden = runLiveSettingsProbe(customAgent, work);
			expect(overridden.modelRoles.smol).toBe("anthropic/claude-haiku-5-5");
			expect(overridden.modelRoles.default).toBeUndefined();
			expect(overridden.taskMaxConcurrency).toBe(8);
			expect(overridden.taskIsolationEnabled).toBe(true);
			expect(overridden.advisorEnabled).toBe(false);
		} finally {
			temp.removeSync();
		}
	});
});
