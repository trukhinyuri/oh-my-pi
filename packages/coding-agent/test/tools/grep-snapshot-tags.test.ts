import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getEditStore } from "@oh-my-pi/pi-coding-agent/edit/store";
import { ArtifactManager } from "@oh-my-pi/pi-coding-agent/session/artifacts";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { GrepTool } from "../../src/tools/grep";
import { wrapToolWithMetaNotice } from "../../src/tools/output-meta";

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter(entry => entry.type === "text")
		.map(entry => entry.text ?? "")
		.join("\n");
}

describe("grep hashline snapshot tags", () => {
	let cwd: string;

	beforeEach(async () => {
		cwd = await fs.mkdtemp(path.join(os.tmpdir(), "pi-grep-snapshot-tags-"));
	});

	afterEach(async () => {
		await removeWithRetries(cwd);
	});

	it("re-mints the tag when a file is rewritten with same-length content between searches", async () => {
		const session: ToolSession = {
			cwd,
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated(),
		};
		const filePath = path.join(cwd, "a.txt");
		await Bun.write(filePath, "needle one\nfiller\n");
		await Bun.write(path.join(cwd, "b.txt"), "needle two\n");
		const tool = new GrepTool(session);
		const tagOf = (text: string): string | undefined => /^#+ a\.txt#([0-9a-z]+)$/im.exec(text)?.[1];

		const first = tagOf(textOf(await tool.execute("first", { pattern: "needle", path: "." })));
		expect(first).toBeDefined();
		// Same byte length, different bytes: a stale (mtime, size) memo would replay the old tag.
		await Bun.write(filePath, "needle uno\nfiller\n");
		const second = tagOf(textOf(await tool.execute("second", { pattern: "needle", path: "." })));

		expect(second).toBeDefined();
		expect(second).not.toBe(first);
		expect(getEditStore(session).headHash(filePath)).toBe(second!);
	});

	it("re-mints the tag of a settled file rewritten in place with its mtime restored", async () => {
		const session: ToolSession = {
			cwd,
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated(),
		};
		const filePath = path.join(cwd, "a.txt");
		const pinnedMtime = new Date("2024-01-01T00:00:00Z");
		await Bun.write(filePath, "needle one\nfiller\n");
		await fs.utimes(filePath, pinnedMtime, pinnedMtime);
		await Bun.write(path.join(cwd, "b.txt"), "needle two\n");
		// Let the file age past the racy-timestamp window so its stat is trusted and memoized.
		await Bun.sleep(2_100);
		const tool = new GrepTool(session);
		const tagOf = (text: string): string | undefined => /^#+ a\.txt#([0-9a-z]+)$/im.exec(text)?.[1];

		const first = tagOf(textOf(await tool.execute("first", { pattern: "needle", path: "." })));
		expect(first).toBeDefined();
		// Same size and the same mtime: only the change time reveals the rewrite.
		await Bun.write(filePath, "needle uno\nfiller\n");
		await fs.utimes(filePath, pinnedMtime, pinnedMtime);
		const second = tagOf(textOf(await tool.execute("second", { pattern: "needle", path: "." })));

		expect(second).toBeDefined();
		expect(second).not.toBe(first);
		expect(getEditStore(session).headHash(filePath)).toBe(second!);
	}, 10_000);

	it("does not grant edit authority to rows present only in a spill artifact", async () => {
		const artifacts = new ArtifactManager(path.join(cwd, "artifacts"));
		const session: ToolSession = {
			cwd,
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated({ "edit.mode": "hashline", "tools.outputMaxColumns": 0 }),
			allocateOutputArtifact: tool => artifacts.allocatePath(tool),
		};
		const file = path.join(cwd, "wide.txt");
		await Bun.write(file, Array.from({ length: 150 }, (_, i) => `needle ${i} ${"漢😀".repeat(90)}`).join("\n"));
		const result = await new GrepTool(session, { context: 0 }).execute("spill", {
			pattern: "needle",
			path: "wide.txt",
		});
		const shown = [...textOf(result).matchAll(/^\*(\d+):/gm)].map(match => Number(match[1]));
		const store = getEditStore(session);
		const seen = store.seenLines(file, store.headHash(file)!)?.filter(line => line > 0);
		expect(seen?.sort((a, b) => a - b)).toEqual(shown);
		expect(seen).toContain(1);
		expect(seen).not.toContain(150);
		const artifact = await artifacts.getPath(result.details!.meta!.truncation!.artifactId!);
		expect(await Bun.file(artifact!).text()).toContain("*150:needle 149 ");
	});

	it("aligns wrapped grep's configured preview with edit authority without revoking earlier observations", async () => {
		const artifacts = new ArtifactManager(path.join(cwd, "artifacts"));
		const settings = Settings.isolated({
			"edit.mode": "hashline",
			"tools.outputMaxColumns": 0,
			"tools.artifactSpillThreshold": 1,
			"tools.artifactHeadBytes": 1,
			"tools.artifactTailBytes": 1,
		});
		const session: ToolSession = {
			cwd,
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings,
			allocateOutputArtifact: tool => artifacts.allocatePath(tool),
		};
		const context = {
			settings,
			sessionManager: { saveArtifact: (text: string, tool: string) => artifacts.save(text, tool) },
		} as unknown as AgentToolContext;
		const file = path.join(cwd, "wrapped.txt");
		await Bun.write(file, Array.from({ length: 100 }, (_, i) => `needle ${i} ${"x".repeat(200)}`).join("\n"));
		const tool = wrapToolWithMetaNotice(new GrepTool(session, { context: 0 }));
		// This row was legitimately observed before the broad search; later
		// preview clipping must not revoke its existing edit authority.
		await tool.execute("earlier", { pattern: "needle", path: "wrapped.txt:51-51" }, undefined, undefined, context);
		const result = await tool.execute(
			"wrapped-spill",
			{ pattern: "needle", path: "wrapped.txt" },
			undefined,
			undefined,
			context,
		);
		const body = textOf(result);
		const shown = [...body.matchAll(/^\*(\d+):/gm)].map(match => Number(match[1]));
		expect(shown).toContain(1);
		expect(shown).not.toContain(50);
		expect(shown).not.toContain(51);
		const store = getEditStore(session);
		const seen = store.seenLines(file, store.headHash(file)!)?.filter(line => line > 0);
		expect(seen?.sort((a, b) => a - b)).toEqual([...new Set([...shown, 51])].sort((a, b) => a - b));
		expect(result.details?.meta?.truncation?.outputBytes).toBeLessThanOrEqual(1024);
		expect(await artifacts.listFiles()).toHaveLength(1);
		const artifact = await artifacts.getPath(result.details!.meta!.truncation!.artifactId!);
		expect(await Bun.file(artifact!).text()).toContain("*50:needle 49 ");
	});
});
