/**
 * Anthropic lists some models (Claude Mythos) for some subscriptions only.
 * With several stored OAuth accounts, discovery reads every account's
 * `/v1/models` roster and records, on a model some account does not list, the
 * accounts that do, so a request for it can be sent through an account that
 * serves it instead of one that answers `404 not_found_error`. A model every
 * account lists records nothing and keeps ordinary rotation.
 */
import { describe, expect, it } from "bun:test";
import {
	type AnthropicAccount,
	anthropicModelManagerOptions,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";

const MODELS_URL = "https://api.anthropic.com/v1/models";
const DEFAULT_PAGE_SIZE = 20;

/** What the API answers one access token: its roster, an HTTP error status, or a dropped connection. */
type AccountAnswer = readonly string[] | number | "network-error";

interface AnthropicApiOptions {
	/** Largest page the API returns whatever `limit` asks for. */
	maxPageSize?: number;
	/** Collects the access token of every roster request. */
	rosterRequests?: string[];
}

/**
 * The `/v1/models` endpoint as OAuth clients see it: the roster follows the
 * bearer token, pages hold `limit` models (20 unless asked otherwise) and are
 * chained by `has_more` + `last_id`, and a token sent without the OAuth beta
 * is refused.
 */
function anthropicApi(answers: Record<string, AccountAnswer>, options: AnthropicApiOptions = {}): FetchImpl {
	return async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : input);
		if (url.href === "https://catalog.stencil.so/models.json.zstd") return Response.json({});
		if (`${url.origin}${url.pathname}` !== MODELS_URL) throw new Error(`Unexpected URL: ${url.href}`);
		const headers = new Headers(init?.headers);
		const accessToken = headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
		options.rosterRequests?.push(accessToken);
		const answer = answers[accessToken];
		if (answer === undefined || !headers.get("anthropic-beta")?.includes("oauth-2025-04-20")) {
			return Response.json({ type: "error", error: { type: "authentication_error" } }, { status: 401 });
		}
		if (answer === "network-error") throw new TypeError("fetch failed");
		if (typeof answer === "number") {
			return Response.json({ type: "error", error: { type: "api_error" } }, { status: answer });
		}
		const limit = Math.min(
			Number(url.searchParams.get("limit") ?? DEFAULT_PAGE_SIZE),
			options.maxPageSize ?? Number.POSITIVE_INFINITY,
		);
		const afterId = url.searchParams.get("after_id");
		const start = afterId === null ? 0 : answer.indexOf(afterId) + 1;
		const page = answer.slice(start, start + limit);
		return Response.json({
			data: page.map(id => ({ type: "model", id, display_name: id })),
			has_more: start + page.length < answer.length,
			first_id: page[0] ?? null,
			last_id: page.at(-1) ?? null,
		});
	};
}

function account(name: string, keyed = true): AnthropicAccount {
	const accessToken = `sk-ant-oat01-fixture-${name}`;
	return keyed ? { accessToken, accountKey: `account-${name}` } : { accessToken };
}

const ACCOUNT_A = account("a");
const ACCOUNT_B = account("b");
const ACCOUNT_C = account("c");
const COMMON = "claude-test-common";
const GATED = "claude-test-gated";

function discover(accounts: readonly AnthropicAccount[] | null, fetch: FetchImpl) {
	return anthropicModelManagerOptions({ resolveAccounts: async () => accounts, fetch }).fetchDynamicModels?.();
}

/** Account keys recorded per model id; `undefined` for a model with no recorded access. */
function accessByModel(models: readonly { id: string; accountAccess?: object }[] | null | undefined) {
	return Object.fromEntries(
		(models ?? []).map(model => [model.id, model.accountAccess && Object.keys(model.accountAccess).sort()]),
	);
}

describe("Anthropic per-account model discovery", () => {
	it("lists every account's models and restricts only the model some account lacks", async () => {
		const models = await discover(
			[ACCOUNT_A, ACCOUNT_B, ACCOUNT_C],
			anthropicApi({
				[ACCOUNT_A.accessToken]: [COMMON],
				[ACCOUNT_B.accessToken]: [COMMON, GATED],
				[ACCOUNT_C.accessToken]: [COMMON, GATED],
			}),
		);

		expect(accessByModel(models)).toEqual({
			[COMMON]: undefined,
			[GATED]: ["account-b", "account-c"],
		});
	});

	for (const failure of [429, 500, "network-error"] as const) {
		it(`keeps the previous catalog when one account's roster cannot be read (${failure})`, async () => {
			// A union without that account could not tell which models it lacks.
			const models = await discover(
				[ACCOUNT_A, ACCOUNT_B],
				anthropicApi({ [ACCOUNT_A.accessToken]: [COMMON, GATED], [ACCOUNT_B.accessToken]: failure }),
			);

			expect(models).toBeNull();
		});
	}

	for (const status of [401, 403]) {
		it(`skips an account the API refuses with ${status} and keeps the others' catalog`, async () => {
			const models = await discover(
				[ACCOUNT_A, ACCOUNT_B, ACCOUNT_C],
				anthropicApi({
					[ACCOUNT_A.accessToken]: status,
					[ACCOUNT_B.accessToken]: [COMMON, GATED],
					[ACCOUNT_C.accessToken]: [COMMON],
				}),
			);

			expect(accessByModel(models)).toEqual({ [COMMON]: undefined, [GATED]: ["account-b"] });
		});
	}

	it("keeps the previous catalog when the API refuses every account", async () => {
		const models = await discover(
			[ACCOUNT_A, ACCOUNT_B],
			anthropicApi({ [ACCOUNT_A.accessToken]: 401, [ACCOUNT_B.accessToken]: 403 }),
		);

		expect(models).toBeNull();
	});

	it("records no per-account access when an account has no identity", async () => {
		// Naming only the identified account on the gated model would keep its
		// requests off the unidentified account, which may serve it too.
		const unidentified = account("b", false);
		const models = await discover(
			[ACCOUNT_A, unidentified],
			anthropicApi({
				[ACCOUNT_A.accessToken]: [COMMON, GATED],
				[unidentified.accessToken]: [COMMON],
			}),
		);

		expect(accessByModel(models)).toEqual({ [COMMON]: undefined, [GATED]: undefined });
	});

	it("reads a roster longer than the API's default page", async () => {
		// The gated model sits past the 20 models an unqualified request returns.
		const roster = [...Array.from({ length: 24 }, (_, index) => `claude-test-filler-${index}`), GATED];
		const models = await discover(
			[ACCOUNT_A, ACCOUNT_B],
			anthropicApi({ [ACCOUNT_A.accessToken]: roster.slice(0, -1), [ACCOUNT_B.accessToken]: roster }),
		);

		expect(models).toHaveLength(roster.length);
		expect(accessByModel(models)[GATED]).toEqual(["account-b"]);
		expect(accessByModel(models)["claude-test-filler-23"]).toBeUndefined();
	});

	it("follows the page cursor when the API returns fewer models than asked", async () => {
		const roster = ["claude-test-1", "claude-test-2", "claude-test-3", "claude-test-4", GATED];
		const models = await discover(
			[ACCOUNT_A, ACCOUNT_B],
			anthropicApi(
				{ [ACCOUNT_A.accessToken]: roster.slice(0, -1), [ACCOUNT_B.accessToken]: roster },
				{ maxPageSize: 2 },
			),
		);

		expect(models?.map(model => model.id).sort()).toEqual([...roster].sort());
		expect(accessByModel(models)[GATED]).toEqual(["account-b"]);
	});

	it("keeps the previous catalog without asking the API when accounts cannot be resolved", async () => {
		const rosterRequests: string[] = [];
		const models = await discover(null, anthropicApi({}, { rosterRequests }));

		expect(models).toBeNull();
		expect(rosterRequests).toEqual([]);
	});
});
