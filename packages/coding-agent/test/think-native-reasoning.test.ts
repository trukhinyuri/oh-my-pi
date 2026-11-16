import { describe, expect, it } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { supportsExternalThinking } from "../src/tools/think";

const responses = buildModel({
	id: "reasoning-fixture",
	name: "Reasoning fixture",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://example.invalid/v1",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 16_384,
});

describe("external thinking requires a real native reasoning off mode", () => {
	it.each(["openai-responses", "azure-openai-responses", "openai-codex-responses"] as const)(
		"does not force %s lowest-effort models off",
		api => {
			const model: Model<typeof api> = {
				...responses,
				api,
				compat: { ...responses.compat, reasoningDisableMode: "lowest-effort" },
			};
			expect(supportsExternalThinking(model)).toBe(false);
		},
	);

	it("retains support for a Responses model that can actually disable reasoning", () => {
		expect(
			supportsExternalThinking({
				...responses,
				compat: { ...responses.compat, reasoningDisableMode: "none-effort" },
			}),
		).toBe(true);
	});
});
