import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { Settings } from "../../src/config/settings";
import { ArtifactManager } from "../../src/session/artifacts";
import type { ToolSession } from "../../src/tools";
import { GrepTool } from "../../src/tools/grep";
import { postProcessToolResult } from "../../src/tools/output-meta";
import { ReadTool } from "../../src/tools/read";
import { toolResult } from "../../src/tools/tool-result";

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter(block => block.type === "text")
		.map(block => block.text ?? "")
		.join("\n");
}

describe("captured output versus source coverage", () => {
	let cwd: string;
	let artifacts: ArtifactManager;
	let session: ToolSession;
	beforeEach(async () => {
		cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-lossless-output-"));
		artifacts = new ArtifactManager(path.join(cwd, "artifacts"));
		session = {
			cwd,
			hasUI: false,
			hasEditTool: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated({ "tools.outputMaxColumns": 0, "read.summarize.enabled": false }),
			allocateOutputArtifact: tool => artifacts.allocatePath(tool),
		};
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await fs.rm(cwd, { recursive: true, force: true });
	});

	it("preserves UTF-8 and CRLF bytes before preview clipping and protects continuation", async () => {
		const captured = Array.from({ length: 80 }, (_, i) => `${i} 漢字 😀\r\n`).join("");
		const suffix = "\n\nContinue with skip=20";
		const builder = toolResult();
		await builder.boundedText(captured, {
			maxBytes: 128,
			suffix,
			toolName: "grep",
			allocateArtifact: session.allocateOutputArtifact,
		});
		const result = builder.done();
		const artifact = await artifacts.getPath(result.details!.meta!.truncation!.artifactId!);
		expect(Buffer.from(await Bun.file(artifact!).arrayBuffer())).toEqual(Buffer.from(captured));
		expect(Buffer.byteLength(textOf(result))).toBeLessThanOrEqual(128);
		expect(textOf(result).endsWith(suffix)).toBe(true);
		expect(textOf(result)).not.toContain("\ufffd");
	});

	it("does not allocate at the exact byte boundary, but preserves the first extra multibyte character", async () => {
		for (const captured of ["漢😀", "漢😀é"]) {
			const builder = toolResult();
			await builder.boundedText(captured, {
				maxBytes: 7,
				toolName: "read",
				allocateArtifact: session.allocateOutputArtifact,
			});
			const result = builder.done();
			if (captured === "漢😀") expect(result.details?.meta?.truncation).toBeUndefined();
			else {
				const artifact = await artifacts.getPath(result.details!.meta!.truncation!.artifactId!);
				expect(await Bun.file(artifact!).text()).toBe(captured);
			}
		}
	});

	it("rejects a short artifact write without advertising full-output recovery", async () => {
		vi.spyOn(Bun, "write").mockResolvedValue(1);
		const builder = toolResult();
		await builder.boundedText("漢字😀".repeat(80), {
			maxBytes: 64,
			suffix: "\nContinue skip=20",
			toolName: "grep",
			allocateArtifact: session.allocateOutputArtifact,
		});
		const result = builder.done();
		expect(result.details?.meta?.artifactError).toBe("write");
		expect(result.details?.meta?.truncation?.artifactId).toBeUndefined();
		expect(await artifacts.listFiles()).toEqual([]);
		expect(textOf(result)).not.toContain("artifact://");
		expect(textOf(result)).toContain("Continue skip=20");
	});

	for (const tool of ["read", "bash", "eval", "task", "wait", "mcp"] as const) {
		it(`preserves the complete ${tool} text envelope at the shared final boundary`, async () => {
			const captured = "漢😀\r\n".repeat(10000);
			const context = {
				settings: session.settings,
				sessionManager: { saveArtifact: (text: string, type: string) => artifacts.save(text, type) },
			} as unknown as AgentToolContext;
			const result = await postProcessToolResult({ content: [{ type: "text", text: captured }] }, tool, context);
			const artifact = await artifacts.getPath(result.details!.meta.truncation.artifactId);
			expect(Buffer.from(await Bun.file(artifact!).arrayBuffer())).toEqual(Buffer.from(captured));
			expect(textOf(result).length).toBeLessThan(captured.length);
		});
	}

	it("never saves an already partial producer preview as a new full-output artifact", async () => {
		const saveArtifact = vi.fn(async () => "false-full-capture");
		const context = { settings: session.settings, sessionManager: { saveArtifact } } as unknown as AgentToolContext;
		const meta = {
			truncation: {
				direction: "tail" as const,
				truncatedBy: "bytes" as const,
				totalLines: 100000,
				totalBytes: 1000000,
				outputLines: 1,
				outputBytes: 60000,
			},
		};
		const result = await postProcessToolResult(
			{
				content: [{ type: "text", text: "preview".repeat(10000) }],
				details: { meta },
			},
			"bash",
			context,
		);
		expect(saveArtifact).not.toHaveBeenCalled();
		expect(result.details?.meta.truncation.artifactId).toBeUndefined();
		expect(result.details?.meta.truncation.totalBytes).toBe(1000000);
		expect(textOf(result)).not.toContain("false-full-capture");
	});

	it("keeps MCP raw payload on persistence failure and reports failure structurally", async () => {
		const captured = "漢😀".repeat(20000);
		const rawContent = [
			{ type: "text", text: captured },
			{ type: "resource", resource: { uri: "memory://doc", text: captured } },
		];
		const context = {
			settings: session.settings,
			sessionManager: {
				saveArtifact: async () => {
					throw new Error("disk full");
				},
			},
		} as unknown as AgentToolContext;
		const result = await postProcessToolResult(
			{
				content: [{ type: "text", text: captured }],
				details: { serverName: "test", mcpToolName: "read", rawContent },
			},
			"mcp",
			context,
		);
		expect(result.details?.meta.artifactError).toBe("write");
		expect(result.details?.meta.truncation.artifactId).toBeUndefined();
		expect(result.details?.rawContent).toEqual(rawContent);
		expect(textOf(result)).not.toContain("Read artifact://");
	});

	it("reconstructs every captured grep row beyond the byte preview without declaring a source cap", async () => {
		const lines = Array.from({ length: 150 }, (_, i) => `needle ${i} ${"漢😀".repeat(90)}`);
		await Bun.write(path.join(cwd, "wide.txt"), lines.join("\n"));
		const result = await new GrepTool(session, { context: 0 }).execute("wide", {
			pattern: "needle",
			path: "wide.txt",
		});
		expect(result.details?.meta?.sourceCoverage?.complete).toBe(true);
		const artifact = await artifacts.getPath(result.details!.meta!.truncation!.artifactId!);
		expect(await Bun.file(artifact!).text()).toBe(lines.map((line, i) => `*${i + 1}|${line}`).join("\n"));
		expect(textOf(result)).not.toContain("needle 149 ");
	});

	it("distinguishes file pagination from per-file match and column omissions", async () => {
		session.settings = Settings.isolated({
			"grep.fileLimit": 1,
			"grep.perFileMatches": 2,
			"grep.singleFileMatches": 2,
			"tools.outputMaxColumns": 32,
		});
		await Bun.write(
			path.join(cwd, "a.txt"),
			Array.from({ length: 4 }, (_, i) => `needle ${i} ${"漢😀".repeat(40)}`).join("\n"),
		);
		await Bun.write(path.join(cwd, "b.txt"), "needle b");
		const result = await new GrepTool(session, { context: 0 }).execute("caps", { pattern: "needle", path: "*.txt" });
		const limits = result.details!.meta!.sourceCoverage!.limits;
		expect(result.details?.meta?.sourceCoverage?.complete).toBe(false);
		expect(limits.map(limit => limit.kind)).toEqual(expect.arrayContaining(["file", "match", "column"]));
		const page = limits.find(limit => limit.kind === "file")!.continuation;
		const next = await new GrepTool(session, { context: 0 }).execute("next", JSON.parse(page.slice("grep ".length)));
		expect(next.details?.files).toEqual(["b.txt"]);
		const column = limits.find(limit => limit.kind === "column")!.continuation;
		const rawPath = JSON.parse(column.slice("read ".length));
		const raw = await new ReadTool(session).execute("raw", { path: rawPath });
		expect(textOf(raw)).toContain("漢😀".repeat(40));
	});

	it("continues native capped path-ordered search without claiming the first capture is exhaustive", async () => {
		session.settings = Settings.isolated({ "grep.totalCap": 2, "grep.fileLimit": 20, "tools.outputMaxColumns": 0 });
		for (let i = 0; i < 5; i++) await Bun.write(path.join(cwd, `f${i}.txt`), `needle ${i}`);
		const tool = new GrepTool(session, { context: 0 });
		let args: Parameters<GrepTool["execute"]>[1] = { pattern: "needle", path: "*.txt" };
		const files: string[] = [];
		for (let i = 0; i < 4; i++) {
			const result = await tool.execute(`native-${i}`, args);
			files.push(...(result.details?.files ?? []));
			const next = result.details?.meta?.sourceCoverage?.limits.find(limit => limit.kind === "native");
			if (!next) break;
			expect(result.details?.meta?.sourceCoverage?.complete).toBe(false);
			args = JSON.parse(next.continuation.slice("grep ".length));
		}
		expect(files).toEqual(["f0.txt", "f1.txt", "f2.txt", "f3.txt", "f4.txt"]);
	});

	it("reports an oversized zero-match prefix and supplies its first unseen line even for directory searches", async () => {
		const prefix = "x".repeat(4 * 1024 * 1024 - 1) + "\n";
		await Bun.write(path.join(cwd, "huge.txt"), prefix + "needle\nneedle");
		for (const scope of [".", "huge.txt"]) {
			const result = await new GrepTool(session, { context: 0 }).execute("prefix", {
				pattern: "needle\\nneedle",
				path: scope,
			});
			expect(result.details?.matchCount).toBe(0);
			expect(result.details?.meta?.sourceCoverage?.complete).toBe(false);
			expect(textOf(result)).not.toContain("No matches found");
			const continuation = result.details!.meta!.sourceCoverage!.limits.find(limit =>
				limit.continuation.includes("searched only byte window"),
			)!.continuation;
			expect(continuation).toContain("[0,4194304)");
			const selector = JSON.parse(continuation.slice("read ".length, continuation.indexOf("; native")));
			expect(selector).toBe("huge.txt:raw:2-");
			const raw = await new ReadTool(session).execute("unseen", { path: selector });
			expect(textOf(raw)).toContain("needle\nneedle");
		}
	});

	it("stores an oversized continuation index losslessly instead of flooding the preview", async () => {
		const limits = Array.from({ length: 1000 }, (_, i) => ({
			kind: "native" as const,
			continuation: `read ${JSON.stringify(`長い/😀/${i}.txt:raw:42-`)}`,
		}));
		const builder = toolResult().text("No matches in searched content");
		await builder.boundedSourceCoverage(
			{ complete: false, limits },
			{
				maxBytes: 256,
				toolName: "grep",
				allocateArtifact: session.allocateOutputArtifact,
				retry: 'grep {\"pattern\":\"needle\"}',
			},
		);
		const result = builder.done();
		const compact = result.details!.meta!.sourceCoverage!;
		expect(compact.complete).toBe(false);
		expect(compact.limits).toHaveLength(1);
		const id = /artifact:\/\/(\d+)/.exec(compact.limits[0].continuation)![1];
		const manifest = await artifacts.getPath(id);
		expect(await Bun.file(manifest!).text()).toBe(
			limits.map(limit => `${limit.kind}: ${limit.continuation}`).join("\n"),
		);
	});

	for (const count of [1023, 1024, 1025]) {
		it(`recovers all ${count} zero-hit oversized source identities through the public continuation route`, async () => {
			const root = path.join(cwd, "large");
			await fs.mkdir(root);
			const names = Array.from({ length: count }, (_, i) =>
				i === count - 1 ? "😀-tail.txt" : `f${String(i).padStart(4, "0")}.txt`,
			);
			// Sparse fixtures exercise the real source-size boundary without writing
			// gigabytes of data. The binary prefix produces no search matches.
			for (const name of names) {
				const file = path.join(root, name);
				await fs.writeFile(file, "");
				await fs.truncate(file, 4 * 1024 * 1024 + 1);
			}
			const tool = new GrepTool(session, { context: 0 });
			let args: Parameters<GrepTool["execute"]>[1] = { pattern: "needle", path: "large/*.txt" };
			const identities: string[] = [];
			let pages = 0;
			for (;;) {
				const result = await tool.execute("coverage-page", args);
				pages++;
				expect(result.details?.matchCount).toBe(0);
				expect(result.details?.meta?.sourceCoverage?.complete).toBe(false);
				const limits = result.details!.meta!.sourceCoverage!.limits;
				const index = limits.find(limit => limit.continuation.includes("captured source-limit continuations"));
				let manifest = limits.map(limit => `${limit.kind}: ${limit.continuation}`).join("\n");
				if (index) {
					const artifactId = /artifact:\/\/(\d+)/.exec(index.continuation)![1];
					const artifact = await artifacts.getPath(artifactId);
					manifest = await Bun.file(artifact!).text();
				}
				for (const match of manifest.matchAll(/^native: read ("(?:\\.|[^"])*"); native/gm)) {
					identities.push(JSON.parse(match[1]).replace(/:raw:\d+-$/, ""));
				}
				const next = /^native: grep (\{.*\})$/m.exec(manifest);
				if (!next) break;
				expect(pages).toBeLessThan(3);
				args = JSON.parse(next[1]);
				expect(args.sourceLimitsAfter).toBeString();
			}
			expect(new Set(identities)).toEqual(new Set(names.map(name => `large/${name}`)));
			expect(identities).toHaveLength(count);
			expect(pages).toBe(count > 1024 ? 2 : 1);
		}, 30_000);
	}
});
