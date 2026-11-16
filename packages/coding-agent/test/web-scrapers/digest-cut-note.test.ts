import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { digestList, runDigestHandler } from "@oh-my-pi/pi-coding-agent/web/scrapers/types";
import { TempDir } from "@oh-my-pi/pi-utils";

function makeSession(cwd: string): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getArtifactsDir: () => path.join(cwd, "artifacts"),
		getSessionSpawns: () => null,
		allocateOutputArtifact: async toolType => ({
			id: "test",
			path: path.join(cwd, "artifacts", `test.${toolType}.log`),
		}),
		settings: Settings.isolated({ "fetch.enabled": true }),
	};
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map(block => block.text ?? "").join("\n");
}

describe("site digest cut notes", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("adds no note when the handler showed every item", async () => {
		const result = await runDigestHandler("https://example.test/pkg", async () => ({
			url: "https://example.test/pkg",
			finalUrl: "https://example.test/pkg",
			contentType: "text/markdown",
			method: "example",
			content: digestList(["a", "b"], 5, "versions").join(","),
			fetchedAt: "2026-01-01T00:00:00.000Z",
			truncated: false,
			notes: ["Fetched via example API"],
		}));

		expect(result?.notes).toEqual(["Fetched via example API"]);
	});

	it("a crate page that shows 5 of 12 versions names the API read that returns all 12", async () => {
		// Site digests keep the newest few entries by design. They used to drop
		// the rest without a word; the note now counts the cut and names the
		// request the digest was built from, which `:raw` returns whole.
		const versions = Array.from({ length: 12 }, (_, i) => ({
			num: `1.0.${11 - i}`,
			downloads: 10,
			created_at: "2026-01-01T00:00:00Z",
			license: "MIT",
			rust_version: null,
		}));
		const api = JSON.stringify({
			crate: {
				name: "demo",
				description: "Demo crate",
				downloads: 120,
				recent_downloads: 12,
				max_version: "1.0.11",
				repository: null,
				homepage: null,
				documentation: null,
				categories: [],
				keywords: [],
				created_at: "2026-01-01T00:00:00Z",
				updated_at: "2026-01-01T00:00:00Z",
			},
			versions,
		});
		vi.spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			return url === "https://crates.io/api/v1/crates/demo"
				? new Response(api, { headers: { "content-type": "application/json" } })
				: new Response("not found", { status: 404 });
		}) as typeof fetch);
		await using temp = await TempDir.create("@digest-cut-note-");
		const tool = new ReadTool(makeSession(temp.path()));

		const digest = textOf(await tool.execute("digest", { path: "https://crates.io/crates/demo" }));
		const route = digest.match(/Digest cut: versions 5 of 12 shown\. Uncut source: read (\S+:raw)/)?.[1];
		expect(route).toBe("https://crates.io/api/v1/crates/demo:raw");
		expect(digest).toContain("**1.0.11**");
		expect(digest).not.toContain("**1.0.0**");

		const raw = textOf(await tool.execute("raw", { path: route ?? "" }));
		for (const version of versions) expect(raw).toContain(`"num":"${version.num}"`);
	});
});
