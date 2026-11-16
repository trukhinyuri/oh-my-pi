import { afterEach, describe, expect, it, vi } from "bun:test";
import { setUnpausedProviders } from "@oh-my-pi/pi-ai/oauth";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { resolveModelScope } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { logger } from "@oh-my-pi/pi-utils";

describe("resolveModelScope stale-pattern warnings", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});
	const registry = { getAvailable: () => [getBundledModel("anthropic", "claude-sonnet-4-5")!] };
	const misses = (warn: { mock: { calls: unknown[][] } }) =>
		warn.mock.calls
			.map(([message]) => String(message))
			.filter(message => message.startsWith("No models match pattern"));

	it("stays quiet for a disabled (dormant) provider's patterns", async () => {
		const settings = Settings.isolated({ disabledProviders: ["muse-code"] });
		const warn = vi.spyOn(logger, "warn");
		for (let i = 0; i < 5; i++) await resolveModelScope(["muse-code/muse-spark-1.3"], registry, undefined, settings);
		expect(misses(warn)).toEqual([]);
	});

	it("reports a real miss once per registry state, not on every scope rebuild", async () => {
		const settings = Settings.isolated();
		const warn = vi.spyOn(logger, "warn");
		const miss = 'No models match pattern "anthropic/claude-no-such-model-f1b"';
		for (let i = 0; i < 5; i++)
			await resolveModelScope(["anthropic/claude-no-such-model-f1b"], registry, undefined, settings);
		expect(misses(warn)).toEqual([miss]);

		// The model set changed (discovery settled, config reloaded): the miss is reported again, once.
		const grown = [
			getBundledModel("anthropic", "claude-sonnet-4-5")!,
			getBundledModel("anthropic", "claude-haiku-4-5")!,
		];
		const changing = { getAvailable: () => grown };
		await resolveModelScope(["anthropic/claude-no-such-model-f1b"], changing, undefined, settings);
		grown.pop();
		await resolveModelScope(["anthropic/claude-no-such-model-f1b"], changing, undefined, settings);
		await resolveModelScope(["anthropic/claude-no-such-model-f1b"], changing, undefined, settings);
		expect(misses(warn)).toEqual([miss, miss, miss]);

		// A fresh registry (worker mirror, new session) reports it on its own.
		await resolveModelScope(["anthropic/claude-no-such-model-f1b"], { ...registry }, undefined, settings);
		expect(misses(warn)).toHaveLength(4);
	});
});

describe("resolveModelScope paused-provider patterns", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		setUnpausedProviders([]);
	});

	it("names a paused provider once instead of warning about each of its patterns", async () => {
		const settings = Settings.isolated();
		const warn = vi.spyOn(logger, "warn");
		const registry = { getAvailable: () => [getBundledModel("anthropic", "claude-sonnet-4-5")!] };
		const patterns = [
			"google-antigravity/gemini-x-1",
			"google-antigravity/gemini-x-2",
			"google-antigravity/gemini-x-3",
		];
		await resolveModelScope(patterns, registry, undefined, settings);
		await resolveModelScope(patterns, registry, undefined, settings);
		const lines = warn.mock.calls.map(([message]) => String(message));
		expect(lines.filter(line => line.startsWith("No models match pattern"))).toEqual([]);
		expect(
			lines.filter(line => line.startsWith("Scope patterns name paused provider google-antigravity")),
		).toHaveLength(1);
	});

	it("treats an unpaused provider's unknown pattern as a real miss", async () => {
		setUnpausedProviders(["google-antigravity"]);
		const settings = Settings.isolated();
		const warn = vi.spyOn(logger, "warn");
		const registry = { getAvailable: () => [getBundledModel("anthropic", "claude-sonnet-4-5")!] };
		await resolveModelScope(["google-antigravity/gemini-typo-zz"], registry, undefined, settings);
		expect(warn.mock.calls.map(([m]) => String(m))).toContain(
			'No models match pattern "google-antigravity/gemini-typo-zz"',
		);
	});
});
