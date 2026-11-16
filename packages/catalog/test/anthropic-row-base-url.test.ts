/**
 * First-party Anthropic rows carry the bare host the bundled rows use
 * (`https://api.anthropic.com`), whatever base the registry passes: a bundled
 * row's bare host, an earlier discovered row's `/v1`, or nothing before the
 * full catalog has loaded. A discovered row under `/v1` republished a model a
 * session had captured from the bundled row under another endpoint, and every
 * request of that session was refused as obsolete until it fell back to
 * another model. Discovery itself still requests `/v1/models` (#6563).
 */
import { describe, expect, it } from "bun:test";
import { anthropicModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";

const BUNDLED_BASE_URL = "https://api.anthropic.com";

function anthropicApi(modelsUrl: string, requested: string[]): FetchImpl {
	return async input => {
		const url = new URL(input instanceof Request ? input.url : input);
		requested.push(`${url.origin}${url.pathname}`);
		if (url.href === "https://catalog.stencil.so/models.json.zstd") return Response.json({});
		if (`${url.origin}${url.pathname}` !== modelsUrl) return new Response("not found", { status: 404 });
		return Response.json({
			data: [{ type: "model", id: "claude-test-row", display_name: "Claude Test Row" }],
			has_more: false,
		});
	};
}

describe("first-party Anthropic rows keep the bundled base URL", () => {
	for (const baseUrl of [undefined, BUNDLED_BASE_URL, `${BUNDLED_BASE_URL}/v1`, `${BUNDLED_BASE_URL}/v1/`]) {
		it(`with an API key and config base ${baseUrl ?? "absent"}`, async () => {
			const requested: string[] = [];
			const models = await anthropicModelManagerOptions({
				apiKey: "sk-ant-test",
				baseUrl,
				fetch: anthropicApi(`${BUNDLED_BASE_URL}/v1/models`, requested),
			}).fetchDynamicModels?.();

			expect(requested).toContain(`${BUNDLED_BASE_URL}/v1/models`);
			expect(models?.map(model => model.baseUrl)).toEqual([BUNDLED_BASE_URL]);
		});

		it(`with stored OAuth accounts and config base ${baseUrl ?? "absent"}`, async () => {
			const requested: string[] = [];
			const models = await anthropicModelManagerOptions({
				baseUrl,
				resolveAccounts: async () => [{ accessToken: "sk-ant-oat01-fixture", accountKey: "account-a" }],
				fetch: anthropicApi(`${BUNDLED_BASE_URL}/v1/models`, requested),
			}).fetchDynamicModels?.();

			expect(requested).toContain(`${BUNDLED_BASE_URL}/v1/models`);
			expect(models?.map(model => model.baseUrl)).toEqual([BUNDLED_BASE_URL]);
		});
	}

	it("keeps a custom endpoint's configured base, `/v1` included", async () => {
		const proxy = "https://proxy.example.test/anthropic/v1";
		const requested: string[] = [];
		const models = await anthropicModelManagerOptions({
			apiKey: "sk-ant-test",
			baseUrl: proxy,
			fetch: anthropicApi(`${proxy}/models`, requested),
		}).fetchDynamicModels?.();

		expect(requested).toContain(`${proxy}/models`);
		expect(models?.map(model => model.baseUrl)).toEqual([proxy]);
	});
});
