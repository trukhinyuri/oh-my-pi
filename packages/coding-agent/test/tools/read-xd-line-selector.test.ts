import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls/router";
import type { Tool, ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";

/** A doc topic long enough to page through. */
const TOPIC = Array.from({ length: 200 }, (_, index) => `browser doc line ${index + 1}`).join("\n");

function readTool(): ReadTool {
	const evalTool = { docTopics: () => ({ browser: TOPIC }) } as unknown as Tool;
	const session: ToolSession = {
		cwd: process.cwd(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
		getToolByName: name => (name === "eval" ? evalTool : undefined),
	};
	return new ReadTool(session);
}

function textOf(result: { content: ReadonlyArray<{ type: string; text?: string }> }): string {
	return result.content.map(entry => (entry.type === "text" ? (entry.text ?? "") : "")).join("\n");
}

describe("line selectors on xd:// reads", () => {
	it("returns the requested lines of a doc topic instead of looking up a topic named with the range", async () => {
		const text = textOf(await readTool().execute("range", { path: "xd://eval/browser:120-130" }));

		// The range and the few lines of context `read` shows around one, not the whole topic.
		expect(text).toContain("browser doc line 120");
		expect(text).toContain("browser doc line 130");
		expect(text).not.toContain("browser doc line 100\n");
		expect(text).not.toContain("browser doc line 150");
		expect(text).not.toContain("Unknown topic");
	});

	it("still reports an unknown topic by its own name", async () => {
		await expect(readTool().execute("missing", { path: "xd://eval/nothing:1-5" })).rejects.toThrow(
			"Unknown topic 'nothing' for eval",
		);
	});

	it("leaves a device URL as written where it is not read", () => {
		// Writes and searches split with `split`: a device name is never shortened there.
		const router = InternalUrlRouter.instance();
		expect(router.split("xd://eval/browser:120-130")).toEqual({ path: "xd://eval/browser:120-130" });
		expect(router.splitRead("xd://eval/browser:120-130")).toEqual({ path: "xd://eval/browser", sel: "120-130" });
	});
});
