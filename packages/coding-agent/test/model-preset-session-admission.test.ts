import { Effort } from "@oh-my-pi/pi-ai";
import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	ModelPresetExecutionScope,
	withGlobalModelEligibility,
} from "@oh-my-pi/pi-coding-agent/config/model-preset-execution";
import { admitModelPresetSessionSelection } from "@oh-my-pi/pi-coding-agent/config/model-presets";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const SONNET = "anthropic/claude-sonnet-4-5";
const OPUS = "anthropic/claude-opus-4-5";
const HAIKU = "anthropic/claude-haiku-4-5";

function bundled(selector: string) {
	const slash = selector.indexOf("/");
	const model = getBundledModel(selector.slice(0, slash), selector.slice(slash + 1));
	if (!model) throw new Error(`Missing fixture model ${selector}`);
	return model;
}

const binding = (effort: string, score: number) => ({
	aaModelId: `fixture-${effort}`,
	aaSlug: `fixture-${effort}`,
	aaEffort: effort,
	wireEffort: effort,
	intelligenceIndex: score,
});

/** AA evidence: Sonnet only at high and xhigh, Opus below the gate, Haiku only at max. */
function aaSettings(extra: Record<string, unknown> = {}) {
	return Settings.isolated({
		modelAAEligibility: {
			version: 1,
			minimumExclusive: 50,
			snapshot: {
				id: "fixture-admission",
				fetchedAt: 1,
				sourceUrl: "https://artificialanalysis.ai/models",
				rawSha256: "d".repeat(64),
				rawArtifact: "fixture/admission.json",
				methodology: "fixture",
				referenceLabel: "fixture reference profile",
			},
			models: {
				[SONNET]: { high: binding("high", 55), xhigh: binding("xhigh", 57) },
				[OPUS]: { high: binding("high", 42) },
				[HAIKU]: { max: binding("max", 52) },
			},
		},
		...extra,
	});
}

describe("admitModelPresetSessionSelection", () => {
	const dirs: TempDir[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) dir.removeSync();
	});
	const fixture = (settings: Settings) => {
		const dir = TempDir.createSync("@pi-preset-admission-");
		dirs.push(dir);
		const auth = createInMemoryAuthStorage();
		auth.keys.setRuntime("anthropic", "test-key");
		const registry = new ModelRegistry(auth, path.join(dir.path(), "models.yml"));
		const execution = withGlobalModelEligibility(settings, undefined, { ...settings.getModelRoles() } as Record<
			string,
			string
		>);
		if (!execution) throw new Error("fixture must produce a global AA execution");
		return { registry, scope: new ModelPresetExecutionScope(execution) };
	};

	it("keeps an admitted selection without a notice", () => {
		const settings = aaSettings();
		const { registry, scope } = fixture(settings);
		const admission = admitModelPresetSessionSelection(
			settings,
			registry,
			scope,
			"default",
			bundled(SONNET),
			Effort.High,
		);
		expect(admission).toEqual({ model: bundled(SONNET), thinkingLevel: Effort.High, admitted: true });
	});

	it("moves a restored effort without evidence to the nearest stronger admitted effort", () => {
		const settings = aaSettings();
		const { registry, scope } = fixture(settings);
		const admission = admitModelPresetSessionSelection(
			settings,
			registry,
			scope,
			"default",
			bundled(SONNET),
			Effort.Medium,
		);
		expect(admission.admitted).toBe(true);
		expect(admission.model.id).toBe(bundled(SONNET).id);
		expect(admission.thinkingLevel).toBe(Effort.High);
		expect(admission.notice).toContain(`denies ${SONNET}:medium`);
		expect(admission.notice).toContain(`${SONNET}:high`);
	});

	it("walks the role's retry chain when the restored model has no admitted effort", () => {
		const settings = aaSettings({ "retry.fallbackChains": { default: [`${OPUS}:high`, `${SONNET}:xhigh`] } });
		const { registry, scope } = fixture(settings);
		const admission = admitModelPresetSessionSelection(
			settings,
			registry,
			scope,
			"default",
			bundled(OPUS),
			Effort.High,
		);
		expect(admission.admitted).toBe(true);
		expect(admission.model.id).toBe(bundled(SONNET).id);
		expect(admission.thinkingLevel).toBe(Effort.XHigh);
		expect(admission.notice).toContain(`switched role default to ${SONNET}:xhigh`);
	});

	it("keeps a hand-picked restored model, but never steps down onto one from a fallback chain", () => {
		const SONNET_46 = "anthropic/claude-sonnet-4-6";
		const settings = aaSettings({
			modelPresetManualModels: [OPUS],
			"retry.fallbackChains": { default: [`${OPUS}:high`, `${SONNET}:xhigh`] },
		});
		const { registry, scope } = fixture(settings);
		scope.bindSettings(settings);

		// The operator picked Opus by hand: the restored selection runs as chosen.
		expect(
			admitModelPresetSessionSelection(settings, registry, scope, "default", bundled(OPUS), Effort.High),
		).toEqual({ model: bundled(OPUS), thinkingLevel: Effort.High, admitted: true });

		// A denied restored model steps down past the hand-picked chain entry to the policy's own pick.
		const admission = admitModelPresetSessionSelection(
			settings,
			registry,
			scope,
			"default",
			bundled(SONNET_46),
			Effort.High,
		);
		expect(admission.admitted).toBe(true);
		expect(admission.model.id).toBe(bundled(SONNET).id);
		expect(admission.thinkingLevel).toBe(Effort.XHigh);
	});

	it("never throws when nothing in the chain is admitted", () => {
		const settings = aaSettings();
		const { registry, scope } = fixture(settings);
		const admission = admitModelPresetSessionSelection(
			settings,
			registry,
			scope,
			"default",
			bundled(OPUS),
			Effort.High,
		);
		expect(admission.admitted).toBe(false);
		expect(admission.model.id).toBe(bundled(OPUS).id);
		expect(admission.notice).toContain("no admitted model for role default");
	});
});
