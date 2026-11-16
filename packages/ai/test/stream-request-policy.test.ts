import { describe, expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveSimpleRequestPolicy } from "../src/stream";

const common = {
	id: "policy-fixture",
	name: "Policy fixture",
	provider: "fixture",
	baseUrl: "https://example.invalid",
	reasoning: true,
	input: ["text" as const],
	contextWindow: 128000,
	maxTokens: 8192,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

describe("normalized request policy descriptor", () => {
	it("observes mandatory-reasoning normalization instead of treating off as an eligible no-reasoning request", () => {
		const model = buildModel({
			...common,
			api: "openai-responses",
			thinking: {
				mode: "effort",
				efforts: [Effort.High],
				requiresEffort: true,
			},
		});
		const descriptor = resolveSimpleRequestPolicy(model, { disableReasoning: true, disableServerSideFallback: true });
		expect(descriptor.effort).toBe(Effort.High);
		expect(descriptor.wireEffort).toBe("high");
		expect(descriptor.serverSideFallback).toBe(false);
	});
	it("reuses Google wire level and sibling model mapping", () => {
		const model = buildModel({
			...common,
			api: "google-gemini-cli",
			thinking: {
				mode: "google-level",
				efforts: [Effort.High],
				effortRouting: { high: "policy-fixture-high" },
			},
		});
		const descriptor = resolveSimpleRequestPolicy(model, { reasoning: Effort.High, disableServerSideFallback: true });
		expect(descriptor.effort).toBe(Effort.High);
		expect(descriptor.wireEffort).toBe("HIGH");
		expect(descriptor.wireModelId).toBe("policy-fixture-high");
	});
	it("uses the discovered Antigravity SKU level instead of its generic budget and observes account wire overrides", () => {
		const wireId = "claude-opus-5-5-high";
		const model = buildModel({
			...common,
			id: "claude-opus-5-5",
			provider: "google-antigravity",
			api: "google-gemini-cli",
			thinking: { mode: "budget", efforts: [Effort.High], effortRouting: { high: wireId } },
			antigravityWireProfiles: { [wireId]: { thinkingLevel: "HIGH" } },
		});
		const options = { reasoning: Effort.High, disableServerSideFallback: true };
		const predicted = resolveSimpleRequestPolicy(model, options);
		expect(predicted.wireEffort).toBe("HIGH");
		expect(predicted.thinkingBudget).toBeUndefined();
		const actual = resolveSimpleRequestPolicy(model, options, {
			model: wireId,
			request: { generationConfig: { thinkingConfig: { thinkingLevel: "MEDIUM" } } },
		});
		expect(actual.wireEffort).toBe("MEDIUM");
		expect(actual.thinkingBudget).toBeUndefined();
	});
	it("observes an Anthropic budget that actually disables thinking", () => {
		const model = buildModel({
			...common,
			api: "anthropic-messages",
			thinking: {
				mode: "budget",
				efforts: [Effort.High],
			},
		});
		const descriptor = resolveSimpleRequestPolicy(model, {
			reasoning: Effort.High,
			thinkingBudgets: { high: 0 },
			disableServerSideFallback: true,
		});
		expect(descriptor.effort).toBe("off");
		expect(descriptor.wireEffort).toBeUndefined();
	});
	it("refuses wrapper-owned normalization rather than attesting an unobserved wire regime", () => {
		const model = buildModel({
			...common,
			provider: "synthetic",
			api: "openai-completions",
			thinking: {
				mode: "effort",
				efforts: [Effort.High],
			},
		});
		expect(() => resolveSimpleRequestPolicy(model, { reasoning: Effort.High })).toThrow("Cannot attest");
	});
});
