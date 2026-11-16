import { expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { Tool, ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";

// #17631: the hint advised `path:A-B` on xd:// topics while their scheme passed the tail into the
// topic name. A read of xd:// now takes line selectors (read-xd-line-selector.test.ts), so the
// advice is given and can be followed.
it("suggests a line selector on a repeated xd:// read, which the scheme takes", async () => {
	const evalTool = { docTopics: () => ({ browser: "line 1\nline 2" }) } as unknown as Tool;
	const session: ToolSession = {
		cwd: process.cwd(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
		getToolByName: name => (name === "eval" ? evalTool : undefined),
	};
	const tool = new ReadTool(session);
	await tool.execute("first", { path: "xd://eval/browser" });
	await tool.execute("second", { path: "xd://eval/browser" });
	const result = await tool.execute("third", { path: "xd://eval/browser" });
	const text = result.content.map(entry => (entry.type === "text" ? entry.text : "")).join("\n");
	expect(text).toContain("identical output 3 times");
	expect(text).toContain("path:A-B");
	const narrowed = await tool.execute("fourth", { path: "xd://eval/browser:2-2" });
	const narrowedText = narrowed.content.map(entry => (entry.type === "text" ? entry.text : "")).join("\n");
	expect(narrowedText).toContain("line 2");
	expect(narrowedText).not.toContain("Unknown topic");
});
