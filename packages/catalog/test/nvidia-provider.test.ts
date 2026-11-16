import { describe, expect, it } from "bun:test";
import { isExcludedModel } from "@oh-my-pi/pi-catalog/compat/behavior";
import { nvidiaModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";

// NVIDIA's catalog labels these exact ids `usecase_text_to_embedding` and
// their model cards specify vector outputs rather than chat completions:
// https://build.nvidia.com/nvidia/nemotron-3-embed-1b.md
// https://build.nvidia.com/nvidia/nemotron-3_5-embed-1b.md
// https://build.nvidia.com/nvidia/nemotron-3_5-embed-8b.md
const EMBEDDING_IDS = ["nvidia/nemotron-3-embed-1b", "nvidia/nemotron-3.5-embed-1b", "nvidia/nemotron-3.5-embed-8b"];

describe("NVIDIA provider task classification", () => {
	it("excludes the reviewed embedding tasks without guessing from name tokens", async () => {
		const retainedIds = [
			"nvidia/future-embed-chat",
			"nvidia/nemotron-parse",
			"nvidia/riva-translate-4b-instruct",
			"vendor/future-chat",
		];
		let requestedUrl = "";
		let authorization = "";
		const options = nvidiaModelManagerOptions({
			apiKey: "test-key",
			fetch: async (input, init) => {
				requestedUrl = String(input);
				authorization = new Headers(init?.headers).get("Authorization") ?? "";
				return Response.json({
					data: [...EMBEDDING_IDS, ...retainedIds].map(id => ({ id, object: "model", owned_by: "nvidia" })),
				});
			},
		});
		const models = await options.fetchDynamicModels?.();
		expect(requestedUrl).toBe("https://integrate.api.nvidia.com/v1/models");
		expect(authorization).toBe("Bearer test-key");
		expect(models?.map(model => model.id)).toEqual(retainedIds);
		for (const id of EMBEDDING_IDS) {
			expect(isExcludedModel("nvidia", id)).toBe(true);
			expect(isExcludedModel("openrouter", id)).toBe(false);
		}
	});

	it("keeps the existing API-key gate", () => {
		expect(nvidiaModelManagerOptions().fetchDynamicModels).toBeUndefined();
	});
});
