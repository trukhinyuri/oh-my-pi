import { describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ArtificialAnalysisClient, importAaFullSnapshot } from "@oh-my-pi/pi-coding-agent/routing/quality-index";
import type { AaSnapshotProvenance } from "@oh-my-pi/pi-coding-agent/routing/model-eligibility";

const receipt: AaSnapshotProvenance = {
	id: "full-source-fixture",
	fetchedAt: 123456,
	sourceUrl: "https://artificialanalysis.ai/models",
	rawSha256: "b".repeat(64),
	rawArtifact: "fixture/all-raw-benchmarks.json",
	methodology: "fixture-v5",
	referenceLabel: "AA reference profile; not a measured subscription route",
};
const full = () => ({
	models: [
		{
			id: "variant-high",
			slug: "example-model-high",
			name: "Example (High, Default Fallback)",
			release: { slug: "example-model" },
			effort: { slug: "high", label: "high", level: 40 },
			isReasoning: true,
			deprecated: false,
			intelligenceIndex: 50.4121935905389,
			headline: { outputSpeed: 99, timeToFirstToken: 12 },
			intelligenceIndexTimePerTask: 123,
			intelligenceIndexCostPerTask: { cost: { total: 0.125 } },
			price1mInputTokens: 2,
			price1mOutputTokens: 10,
			intelligenceIndexEvaluations: [{ slug: "future-benchmark", score: 0.7 }],
			capabilities: { engineering: 60 },
			futureNestedBenchmark: { lower: 0.6, upper: 0.8 },
		},
		{
			id: "variant-unknown",
			slug: "unscored-model",
			name: "Unscored",
			release: { slug: "unscored-model" },
			isReasoning: false,
			intelligenceIndex: null,
		},
	],
});
function model() {
	return buildModel({
		id: "example-model",
		name: "Example",
		provider: "fixture",
		api: "openai-completions",
		baseUrl: "https://example.test/v1",
		reasoning: true,
		thinking: { mode: "effort", efforts: [Effort.High, Effort.Max] },
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 8192,
	});
}

describe("complete AA import in the existing cache owner", () => {
	test("preserves exact identities, null scores, fresh headline metrics and raw-source provenance", () => {
		const raw = full();
		const original = JSON.stringify(raw);
		const payload = importAaFullSnapshot(raw, receipt);
		expect(payload.version).toBe(2);
		expect(payload.snapshot).toEqual(receipt);
		expect(payload.fetchedAt).toBe(receipt.fetchedAt);
		expect(payload.models).toHaveLength(2);
		expect(payload.models[0]).toMatchObject({
			id: "variant-high",
			releaseSlug: "example-model",
			effort: Effort.High,
			intelligenceIndex: 50.4121935905389,
			medianOutputTokensPerSecond: 99,
			medianTimeToFirstTokenSeconds: 12,
			intelligenceIndexTimePerTaskSeconds: 123,
			intelligenceIndexCostPerTaskUsd: 0.125,
			profileLabel: "Default Fallback",
			rawJsonPointer: "/models/0",
		});
		expect(payload.models[1].intelligenceIndex).toBeNull();
		expect(payload.models[1].intelligenceIndexCostPerTaskUsd).toBeNull();
		expect(payload.models[1].effort).toBe("off");
		expect(JSON.stringify(raw)).toBe(original);
		// Complete benchmark vectors remain in this exact raw artifact, not duplicated per provider.
		expect(payload.snapshot?.rawArtifact).toBe(receipt.rawArtifact);
	});

	test("rejects duplicate or malformed source identities before publishing", () => {
		const raw = full();
		expect(() => importAaFullSnapshot({ models: [raw.models[0], raw.models[0]] }, receipt)).toThrow("Duplicate");
		expect(() => importAaFullSnapshot({ models: [{ ...raw.models[0], id: undefined }] }, receipt)).toThrow("Invalid");
		expect(() => importAaFullSnapshot({ models: [] }, receipt)).toThrow("nonempty");
		expect(() => importAaFullSnapshot(raw, { ...receipt, rawSha256: "not-a-hash" })).toThrow("SHA-256");
	});

	test("imports and reloads without an API key, and never overwrites the import with the free API", async () => {
		using dir = TempDir.createSync("aa-full-import-");
		const cachePath = path.join(dir.path(), "artificial-analysis.json");
		const fetch = vi.fn(async () => Response.json({ data: [] }));
		const client = new ArtificialAnalysisClient({ cachePath, envKey: () => undefined, fetch, now: () => 999999 });
		await client.importCompleteSnapshot(full(), receipt);
		expect(client.getRow(model(), Effort.High)?.id).toBe("variant-high");
		expect(client.getRow(model(), Effort.Max)).toBeUndefined();
		expect(client.snapshotProvenance).toEqual(receipt);
		const before = await fs.readFile(cachePath, "utf8");
		await client.refreshInBackground();
		expect(fetch).not.toHaveBeenCalled();
		expect(await fs.readFile(cachePath, "utf8")).toBe(before);
		const reopened = new ArtificialAnalysisClient({ cachePath, envKey: () => undefined, fetch });
		await reopened.ensureDiskLoaded();
		expect(reopened.getRow(model(), Effort.High)?.effort).toBe(Effort.High);
		expect(reopened.snapshotProvenance?.id).toBe(receipt.id);
	});

	test("does not publish a partial page when rate-limit headers stop pagination", async () => {
		using dir = TempDir.createSync("aa-partial-pages-");
		const fetch = vi.fn(async () =>
			Response.json(
				{
					data: [
						{
							id: "new",
							name: "New (High)",
							slug: "example-model-high",
							evaluations: { artificial_analysis_intelligence_index: 70 },
						},
					],
					pagination: { has_more: true },
				},
				{ headers: { "x-ratelimit-remaining": "0", "retry-after": "60" } },
			),
		);
		const client = new ArtificialAnalysisClient({
			cachePath: path.join(dir.path(), "aa.json"),
			envKey: () => "fixture-key",
			fetch,
			now: () => 1000,
		});
		client.seedCache([{ id: "old", slug: "example-model-high", name: "Example (High)", intelligenceIndex: 51 }], 10);
		await client.refreshInBackground();
		expect(client.fetchedAt).toBe(10);
		expect(client.getRow(model(), Effort.High)?.id).toBe("old");
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	test("does not publish capped or empty-but-has-more pagination", async () => {
		using dir = TempDir.createSync("aa-incomplete-pages-");
		let page = 0;
		const fetch = vi.fn(async () => {
			page++;
			return Response.json({
				data: [{ id: `id-${page}`, name: `Row ${page}`, slug: `row-${page}`, evaluations: {} }],
				pagination: { has_more: true },
			});
		});
		const client = new ArtificialAnalysisClient({
			cachePath: path.join(dir.path(), "cap.json"),
			envKey: () => "fixture-key",
			fetch,
			now: () => 1000,
		});
		client.seedCache([{ id: "old", slug: "example-model-high", name: "Example (High)", intelligenceIndex: 51 }], 10);
		await client.refreshInBackground();
		expect(client.fetchedAt).toBe(10);
		const empty = new ArtificialAnalysisClient({
			cachePath: path.join(dir.path(), "empty.json"),
			envKey: () => "fixture-key",
			fetch: async () => Response.json({ data: [], pagination: { has_more: true } }),
			now: () => 1000,
		});
		empty.seedCache([{ id: "old", slug: "example-model-high", name: "Example (High)", intelligenceIndex: 51 }], 10);
		await empty.refreshInBackground();
		expect(empty.fetchedAt).toBe(10);
	});
});
