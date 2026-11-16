import { describe, expect, test } from "bun:test";
import { handleSemanticScholar } from "../../src/web/scrapers/semantic-scholar";

// Grievances 167-173 (autoqa.db, 15.11.2026): the handler intercepted every
// semanticscholar.org URL, including the JSON API, and answered
// "Failed to extract paper ID" instead of letting the ordinary loader fetch it.
const API_URLS = [
	"https://api.semanticscholar.org/graph/v1/paper/search?query=transformer+attention",
	"https://api.semanticscholar.org/graph/v1/paper/204e3073870fae3d05bcbc2f6a8e263d9b72e776?fields=title,abstract",
	"https://api.semanticscholar.org/graph/v1/paper/batch",
	"https://api.semanticscholar.org/datasets/v1/release/latest",
	"https://api.semanticscholar.org/graph/v1/author/search?query=yoshua+bengio",
	"https://api.semanticscholar.org/graph/v1/paper/DOI:10.18653/v1/P19-1001",
];

describe("semantic scholar scraper", () => {
	test("hands every api.semanticscholar.org URL to the ordinary loader", async () => {
		for (const url of API_URLS) {
			expect(await handleSemanticScholar(url, 5_000)).toBeNull();
		}
	});

	test("still owns paper pages, which do carry a paper id", async () => {
		// A paper page must not be released to the loader: the handler builds a
		// richer result for it. Without network access the call fails, which is a
		// different outcome from the null that means "not mine".
		const result = await handleSemanticScholar(
			"https://www.semanticscholar.org/paper/Attention-is-All-you-Need-Vaswani-Shazeer/204e3073870fae3d05bcbc2f6a8e263d9b72e776",
			2_000,
		);
		expect(result).not.toBeNull();
	});

	test("ignores hosts that only look similar", async () => {
		expect(
			await handleSemanticScholar("https://example.com/paper/204e3073870fae3d05bcbc2f6a8e263d9b72e776", 5_000),
		).toBeNull();
	});
});
