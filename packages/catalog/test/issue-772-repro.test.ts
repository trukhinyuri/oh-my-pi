import { describe, expect, it } from "bun:test";
import { loginXiaomi } from "@oh-my-pi/pi-ai/registry/oauth/xiaomi";
import { isExcludedModel } from "@oh-my-pi/pi-catalog/compat/behavior";
import { xiaomiModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { getBundledModels } from "../src/models";

const TOKEN_PLAN_SGP_HOST = "token-plan-sgp.xiaomimimo.com";
const STANDARD_HOST = "api.xiaomimimo.com";

describe("issue-772: Xiaomi MiMo token-plan (tp-) keys", () => {
	it("loginXiaomi validates tp- keys against the SGP token-plan host first", async () => {
		const seen: string[] = [];
		const fetchMock: FetchImpl = async input => {
			seen.push(String(input));
			return new Response("{}", { status: 200 });
		};

		await loginXiaomi({
			onAuth: () => {},
			onPrompt: async () => "tp-test-key",
			onProgress: () => {},
			fetch: fetchMock,
		});

		expect(seen).toHaveLength(1);
		const url = seen[0]!;
		expect(url).toContain(TOKEN_PLAN_SGP_HOST);
		expect(url).toContain("/chat/completions");
	});

	it("xiaomiModelManagerOptions discovers models from the SGP token-plan host when given a tp- key", async () => {
		const seen: string[] = [];
		const fetchMock: FetchImpl = async input => {
			seen.push(String(input));
			return new Response(JSON.stringify({ data: [] }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		};

		const opts = xiaomiModelManagerOptions({ apiKey: "tp-test-key", fetch: fetchMock });
		await opts.fetchDynamicModels?.();

		expect(seen.length).toBeGreaterThan(0);
		const url = seen[0]!;
		expect(url).toContain(TOKEN_PLAN_SGP_HOST);
		expect(url).toContain("/v1/models");
	});

	it("xiaomiModelManagerOptions still uses the standard host for sk- keys", async () => {
		const seen: string[] = [];
		const fetchMock: FetchImpl = async input => {
			seen.push(String(input));
			return new Response(JSON.stringify({ data: [] }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		};

		const opts = xiaomiModelManagerOptions({ apiKey: "sk-test-key", fetch: fetchMock });
		await opts.fetchDynamicModels?.();

		expect(seen.length).toBeGreaterThan(0);
		const url = seen[0]!;
		expect(url).toContain(STANDARD_HOST);
		expect(url).not.toContain(TOKEN_PLAN_SGP_HOST);
	});

	it("filters Xiaomi ASR and TTS-only models from discovery", async () => {
		const fetchMock: FetchImpl = async () =>
			new Response(
				JSON.stringify({
					data: [
						{ id: "mimo-v2.5-asr", name: "mimo-v2.5-asr" },
						{ id: "mimo-v2.5-tts", name: "mimo-v2.5-tts" },
						{ id: "mimo-v2.6-flash", name: "MiMo-V2.6-Flash" },
					],
				}),
				{
					status: 200,
					headers: { "content-type": "application/json" },
				},
			);

		const models = await xiaomiModelManagerOptions({
			apiKey: "sk-test-key",
			fetch: fetchMock,
		}).fetchDynamicModels?.();

		expect(models?.map(model => model.id)).toEqual(["mimo-v2.6-flash"]);
	});

	it.each([
		{ providerId: "xiaomi", apiKey: "sk-test-key" },
		{ providerId: "xiaomi-token-plan-sgp", apiKey: "tp-test-key", tokenPlanRegion: "sgp" as const },
	])("excludes only the exact retired V2.5 ids on $providerId", async config => {
		const ids = ["mimo-v2.5", "mimo-v2.5-pro", "mimo-v2.5-pro-ultraspeed", "mimo-v2.6-flash", "mimo-v2.6-pro"];
		const models = await xiaomiModelManagerOptions({
			...config,
			fetch: async () => Response.json({ data: ids.map(id => ({ id })) }),
		}).fetchDynamicModels?.();
		expect(models?.map(model => model.id)).toEqual(["mimo-v2.5-pro-ultraspeed", "mimo-v2.6-flash", "mimo-v2.6-pro"]);
	});

	it.each(["xiaomi-token-plan-ams", "xiaomi-token-plan-cn", "opencode-go"])(
		"does not extend the native/SGP retirement correction to %s",
		provider => {
			expect(isExcludedModel(provider, "mimo-v2.5")).toBe(false);
			expect(isExcludedModel(provider, "mimo-v2.5-pro")).toBe(false);
		},
	);

	it("does not bundle Xiaomi ASR-only models", () => {
		expect(getBundledModels("xiaomi").map(model => model.id)).not.toContain("mimo-v2.5-asr");
	});
});
