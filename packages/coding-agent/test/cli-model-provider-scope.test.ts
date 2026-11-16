/**
 * `resolveCliModel` with a selector that names its provider (`--provider`, or
 * `provider/id`) looks in that provider's models before composing the whole
 * catalog, which costs ~100ms on the `omp --model anthropic/…` startup path.
 *
 * Contract: every selector resolves exactly as it does against the full
 * catalog (same model, selector, thinking level, warning and error), and the
 * full catalog is composed only when a provider-named lookup finds nothing or
 * the selector names no provider (a prefix padded with whitespace names none).
 */

import { afterAll, describe, expect, test } from "bun:test";
import type { ModelKind } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import {
	getModelMatchPreferences,
	type ResolveCliModelResult,
	resolveCliModel,
} from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const tmp = TempDir.createSync("@cli-model-provider-scope-");
afterAll(() => tmp.remove());

interface Row {
	cliModel: string;
	cliProvider?: string;
	settings?: Record<string, unknown>;
	/** Providers with a stored key. */
	keys?: string[];
	/** Whether resolution finishes without composing the full catalog. */
	skipsFullCatalog: boolean;
}

const rows: [string, Row][] = [
	["exact provider/id", { cliModel: "anthropic/claude-opus-5-5", skipsFullCatalog: true }],
	["provider/id with a thinking suffix", { cliModel: "anthropic/claude-opus-5-5:high", skipsFullCatalog: true }],
	["--provider with a bare id", { cliProvider: "anthropic", cliModel: "claude-opus-5-5", skipsFullCatalog: true }],
	[
		"revision-spelling id within the named provider",
		{ cliModel: "anthropic/claude-opus-5.5", skipsFullCatalog: true },
	],
	[
		"aggregator id whose prefix is a provider, bound among authenticated models",
		{ cliModel: "openai/gpt-oss-120b", skipsFullCatalog: true },
	],
	["bare id", { cliModel: "claude-opus-5-5", skipsFullCatalog: false }],
	["provider prefix padded with whitespace", { cliModel: " google/gemma-3-4b-it", skipsFullCatalog: false }],
	["unknown id under a known provider", { cliModel: "anthropic/no-such-model", skipsFullCatalog: false }],
	["non-chat model of the named provider", { cliModel: "openai/text-embedding-3-small", skipsFullCatalog: false }],
	[
		"disabled provider",
		{
			cliModel: "anthropic/claude-opus-5-5",
			settings: { disabledProviders: ["anthropic"] },
			skipsFullCatalog: false,
		},
	],
	[
		"configured role whose name starts with a provider",
		{
			cliModel: "openrouter/fast",
			settings: { modelRoles: { "openrouter/fast": "gpt-oss-120b" } },
			keys: [],
			skipsFullCatalog: false,
		},
	],
];

function createRegistry(row: Row): { authStorage: AuthStorage; registry: ModelRegistry; settings: Settings } {
	const authStorage = createInMemoryAuthStorage();
	for (const provider of row.keys ?? ["anthropic", "openai", "openrouter"]) {
		authStorage.keys.setRuntime(provider, "test-key");
	}
	const settings = Settings.isolated(row.settings ?? {});
	// A models.yml that does not exist: only the bundled catalog, never the developer's ~/.omp.
	const registry = new ModelRegistry(authStorage, tmp.join("models.yml"), { settings });
	return { authStorage, registry, settings };
}

function outcome(result: ResolveCliModelResult) {
	return {
		model: result.model ? `${result.model.provider}/${result.model.id}` : undefined,
		selector: result.selector,
		thinkingLevel: result.thinkingLevel,
		warning: result.warning,
		error: result.error,
		disabledProvider: result.disabledProvider,
		configuredRole: result.configuredRole,
		configuredPatterns: result.configuredPatterns,
	};
}

describe("resolveCliModel provider-scoped lookup", () => {
	test.each(rows)("%s", (_name, row) => {
		// The reference resolves on its own registry through a facade that can only
		// list the full catalog, so neither side sees the other's composed models.
		const reference = createRegistry(row);
		const scoped = createRegistry(row);
		try {
			const expected = resolveCliModel({
				cliProvider: row.cliProvider,
				cliModel: row.cliModel,
				modelRegistry: {
					getAll: (kind?: ModelKind | "all") => reference.registry.getAll(kind),
					getAvailable: (kind?: ModelKind | "all") => reference.registry.getAvailable(kind),
				},
				settings: reference.settings,
				preferences: getModelMatchPreferences(reference.settings),
			});

			let fullCatalogReads = 0;
			const result = resolveCliModel({
				cliProvider: row.cliProvider,
				cliModel: row.cliModel,
				modelRegistry: {
					getAll: (kind?: ModelKind | "all") => {
						fullCatalogReads++;
						return scoped.registry.getAll(kind);
					},
					getAvailable: (kind?: ModelKind | "all") => scoped.registry.getAvailable(kind),
					getProviderModels: (provider: string) => scoped.registry.getProviderModels(provider),
				},
				settings: scoped.settings,
				preferences: getModelMatchPreferences(scoped.settings),
			});

			expect(outcome(result)).toEqual(outcome(expected));
			expect(fullCatalogReads === 0).toBe(row.skipsFullCatalog);
		} finally {
			reference.authStorage.close();
			scoped.authStorage.close();
		}
	});
});
