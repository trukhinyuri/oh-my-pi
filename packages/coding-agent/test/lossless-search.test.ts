import { expect, it } from "bun:test";
import { formatForLLM } from "@oh-my-pi/pi-coding-agent/web/search/index";
import { cfgWebSearchSnippetMaxChars } from "@oh-my-pi/pi-coding-agent/session/settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";

it("defaults to clipped snippets, citations, and three queries; zero preserves all", () => {
	const long = "x".repeat(300) + "END";
	const response = {
		provider: "none" as const,
		sources: [{ title: "source", url: "https://example.com", snippet: long }],
		citations: [{ title: "citation", url: "https://example.com", citedText: long }],
		searchQueries: [long, long, long, "fourth query"],
	};
	const normal = formatForLLM(response);
	expect(normal).not.toContain(long);
	expect(normal).not.toContain("fourth query");
	const unlimited = cfgWebSearchSnippetMaxChars.get(Settings.isolated({ "webSearch.snippetMaxChars": 0 }));
	const full = formatForLLM(response, [], unlimited);
	expect(full.match(/END/g)).toHaveLength(5);
	expect(full).toContain("fourth query");
});

it("a clipped result says how much was clipped and points at the source URLs", () => {
	// The default clip used to leave only a trailing "…" on each excerpt and
	// drop search queries past the third without counting them.
	const long = "x".repeat(300) + "END";
	const clipped = formatForLLM({
		provider: "none" as const,
		sources: [{ title: "source", url: "https://example.com/page", snippet: long }],
		citations: [{ title: "citation", url: "https://example.com/page", citedText: long }],
		searchQueries: ["one", "two", "three", "fourth query", "fifth query"],
	});

	expect(clipped).toContain("[2 more search queries not listed]");
	expect(clipped).toContain("[2 excerpts clipped at 240 chars (marked …). Read a source URL above for its full text]");
	expect(clipped).toContain("https://example.com/page");
});

it("an unclipped result carries no clip notice", () => {
	const whole = formatForLLM({
		provider: "none" as const,
		sources: [{ title: "source", url: "https://example.com/page", snippet: "short" }],
		searchQueries: ["one"],
	});

	expect(whole).not.toContain("clipped");
	expect(whole).not.toContain("not listed");
});
