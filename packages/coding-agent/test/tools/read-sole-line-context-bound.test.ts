import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { resolveInlineByteCapBudget, wrapToolWithMetaNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { cfgToolsOutputMaxColumns } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

// Stray bytes decode to 3-byte U+FFFD: this 38.5 KB source line shows as ~73 KB under a
// 30k-column cap, so the page shows it alone even though its display exceeds the inline cap.
const STRAY_LINE = Buffer.concat([Buffer.from("z".repeat(8_500)), Buffer.alloc(30_000, 0xff)]);

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter(c => c.type === "text")
		.map(c => c.text ?? "")
		.join("\n");
}

describe("read bounds a sole decode-widened line's page", () => {
	let dir: string;
	let saved: string[];
	let settings: Settings;
	let read: (target: string) => Promise<{ text: string; artifactId?: string }>;

	beforeAll(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "read-sole-line-"));
		settings = Settings.isolated({ "edit.mode": "hashline", "read.summarize.enabled": false });
		cfgToolsOutputMaxColumns.set(settings, 30_000);
		const session: ToolSession = {
			cwd: dir,
			hasUI: false,
			getSessionFile: () => path.join(dir, "session.jsonl"),
			getSessionSpawns: () => "*",
			settings,
			enableLsp: false,
		};
		saved = [];
		const context = {
			settings,
			sessionManager: {
				saveArtifact: async (text: string) => {
					saved.push(text);
					return String(saved.length);
				},
			},
		} as unknown as AgentToolContext;
		const tool = wrapToolWithMetaNotice(new ReadTool(session));
		read = async target => {
			const result = await tool.execute(target, { path: target }, undefined, undefined, context);
			return { text: textOf(result), artifactId: result.details?.meta?.truncation?.artifactId };
		};
	});

	afterAll(async () => {
		await removeWithRetries(dir);
	});

	it("keeps the sole widened line inline with its continuation", async () => {
		const file = path.join(dir, "stray.txt");
		await fs.writeFile(file, Buffer.concat([STRAY_LINE, Buffer.from("\nnext\n")]));
		const { text, artifactId } = await read(file);
		expect(artifactId).toBeUndefined();
		expect(text).toContain(`1:${"z".repeat(8_500)}`);
		expect(text).toContain(":2 to continue");
	});

	it("spills when off-window block context rides on that line past the inline cap", async () => {
		// Line 2 closes the block line 1 opens, so reading from line 2 surfaces line 1 as context.
		const opener = `{ ${"c".repeat(20_000)}`;
		const file = path.join(dir, "stray-in-block.txt");
		await fs.writeFile(file, Buffer.concat([Buffer.from(`${opener}\n}`), STRAY_LINE, Buffer.from("\nnext\n")]));
		const before = saved.length;
		const { text, artifactId } = await read(`${file}:2`);
		// The whole page is recoverable from the artifact, and the inline result is bounded.
		expect(artifactId).toBe(String(before + 1));
		const page = saved[before];
		expect(page).toContain(`1:${opener}`);
		expect(page).toContain(`2:}${"z".repeat(8_500)}`);
		expect(Buffer.byteLength(text, "utf-8")).toBeLessThanOrEqual(resolveInlineByteCapBudget(settings));
		expect(text).toContain(`artifact://${artifactId}`);
	});
});
