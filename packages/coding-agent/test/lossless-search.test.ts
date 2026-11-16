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
