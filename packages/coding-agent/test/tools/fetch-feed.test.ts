import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";

function makeSession(): ToolSession {
	const cwd = process.cwd();
	const artifactsDir = path.join(cwd, ".fetch-feed-artifacts");
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getArtifactsDir: () => artifactsDir,
		getSessionSpawns: () => null,
		allocateOutputArtifact: async toolType => ({ id: "test", path: path.join(artifactsDir, `test.${toolType}.log`) }),
		settings: Settings.isolated({ "fetch.enabled": true }),
	};
}

const RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
<title>Fluxer blog</title><link>https://example.test/</link><description>Channel</description>
<item><title>Mobile clients &amp; v2</title><link>https://example.test/rss-item</link><description><![CDATA[<p>Open source <b>mobile</b> apps.</p>]]></description><pubDate>Mon, 15 Jun 2026 12:00:00 +0000</pubDate></item>
</channel></rss>`;

const ATOM = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
<title>Atom title</title>
<entry><title>First entry</title><link href="https://example.test/atom-entry"/><updated>2026-06-15T12:00:00Z</updated><summary>Entry summary</summary></entry>
<entry><title>Second entry</title><content>Entry content</content></entry>
</feed>`;

describe("read URL RSS/Atom feeds (#15954)", () => {
	const servers: Bun.Server<undefined>[] = [];
	afterEach(() => {
		for (const server of servers) server.stop(true);
		servers.length = 0;
	});

	async function readFeed(body: string, contentType: string): Promise<string | undefined> {
		const server = Bun.serve({
			port: 0,
			fetch: () => new Response(body, { headers: { "content-type": contentType } }),
		});
		servers.push(server);
		const result = await new ReadTool(makeSession()).execute("call", {
			path: `http://127.0.0.1:${server.port}/feed.xml`,
		});
		expect(result.details?.method).toBe("feed");
		return result.content.find(block => block.type === "text")?.text;
	}

	it("renders RSS channel title, item title, date, description text, and <link> body", async () => {
		const text = await readFeed(RSS, "application/rss+xml");

		expect(text).toContain("# Fluxer blog\n");
		expect(text).toContain("## Mobile clients & v2\n*Mon, 15 Jun 2026 12:00:00 +0000*\n\nOpen source mobile apps.\n");
		expect(text).toContain("[Read more](https://example.test/rss-item)");
		expect(text).not.toContain("Untitled");
	});

	it("renders Atom feed title, entry dates, and summary with content fallback", async () => {
		const text = await readFeed(ATOM, "application/atom+xml");

		expect(text).toContain("# Atom title\n");
		expect(text).toContain(
			"## First entry\n*2026-06-15T12:00:00Z*\n\nEntry summary\n\n[Read more](https://example.test/atom-entry)",
		);
		expect(text).toContain("## Second entry\nEntry content\n");
		expect(text).not.toContain("Untitled");
	});

	it("states what the digest dropped and the :raw read returns the whole feed", async () => {
		// The digest keeps 10 items and 500 chars per body. It used to drop the
		// rest without a word, so a 12-item feed read as a 10-item one.
		const longBody = "x".repeat(600);
		const items = Array.from(
			{ length: 12 },
			(_, i) =>
				`<item><title>Item ${i + 1}</title><description>${i === 0 ? longBody : "short"}</description></item>`,
		).join("");
		const feed = `<?xml version="1.0"?><rss version="2.0"><channel><title>Long feed</title>${items}</channel></rss>`;
		const server = Bun.serve({
			port: 0,
			fetch: () => new Response(feed, { headers: { "content-type": "application/rss+xml" } }),
		});
		servers.push(server);
		const url = `http://127.0.0.1:${server.port}/feed.xml`;
		const tool = new ReadTool(makeSession());

		const digest = (await tool.execute("digest", { path: url })).content.find(block => block.type === "text")?.text;
		expect(digest).toContain(
			`[Feed digest: 2 of 12 items not shown; 1 item body cut at 500 chars. Read ${url}:raw for the full feed]`,
		);
		expect(digest).not.toContain("Item 12");

		const raw = (await tool.execute("raw", { path: `${url}:raw` })).content.find(
			block => block.type === "text",
		)?.text;
		expect(raw).toContain("<title>Item 12</title>");
		expect(raw).toContain(longBody);
	});

	it("a digest reached through a page's feed link names the feed URL, not the page", async () => {
		// The footer used to say "Read the URL with :raw". For a page that only
		// links its feed, `:raw` on the page returns HTML: the feed was never there.
		const items = Array.from(
			{ length: 12 },
			(_, i) =>
				`<item><title>Comment ${i + 1}</title><description>${"long comment body ".repeat(20)}</description></item>`,
		).join("");
		const feed = `<?xml version="1.0"?><rss version="2.0"><channel><title>Post comments</title>${items}</channel></rss>`;
		const page =
			'<!doctype html><html><head><title>Post</title><link rel="alternate" type="application/rss+xml" href="/posts/one/comments.xml"></head><body><main><h1>Post</h1><p>Short post.</p></main></body></html>';
		const server = Bun.serve({
			port: 0,
			fetch: request =>
				new URL(request.url).pathname === "/posts/one/comments.xml"
					? new Response(feed, { headers: { "content-type": "application/rss+xml" } })
					: new Response(page, { headers: { "content-type": "text/html" } }),
		});
		servers.push(server);
		const origin = `http://127.0.0.1:${server.port}`;
		const tool = new ReadTool(makeSession());

		const digest = await tool.execute("page", { path: `${origin}/posts/one` });
		expect(digest.details?.method).toBe("alternate-feed");
		const text = digest.content.find(block => block.type === "text")?.text ?? "";
		const route = text.match(/Read (\S+:raw) for the full feed\]/)?.[1];
		expect(route).toBe(`${origin}/posts/one/comments.xml:raw`);

		const raw = (await tool.execute("feed", { path: route ?? "" })).content.find(
			block => block.type === "text",
		)?.text;
		expect(raw).toContain("<title>Comment 12</title>");
	});

	it("adds no digest note when every item and body is shown whole", async () => {
		const text = await readFeed(RSS, "application/rss+xml");

		expect(text).not.toContain("Feed digest");
	});
});
