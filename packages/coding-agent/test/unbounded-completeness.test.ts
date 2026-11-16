import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog";
import { dropProviderModels } from "../src/config/model-patch";
import { Settings } from "../src/config/settings";
import { resolveRelayUrlSelector } from "../src/tools/browser/relay/kind";
import { GlobTool } from "../src/tools/glob";
import { GrepTool } from "../src/tools/grep";
import { NAMED_ULTRACODE_SCHEMAS, normalizeSchema } from "../src/tools/jtd-to-json-schema";
import { ReadTool } from "../src/tools/read";

describe("unbounded completeness settings and helpers", () => {
	it("allows GlobTool to return more than 200 matches when glob.defaultLimit and glob.maxLimit are raised", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-unbounded-glob-"));
		try {
			await Promise.all(
				Array.from({ length: 220 }, (_, i) =>
					fs.writeFile(path.join(dir, `file-${String(i).padStart(3, "0")}.txt`), "x"),
				),
			);
			const defaultTool = new GlobTool({
				cwd: dir,
				hasUI: false,
				settings: Settings.isolated({}),
				getSessionFile: () => null,
				getSessionSpawns: () => null,
			});
			const capped = await defaultTool.execute("capped", { path: dir });
			expect(capped.details?.fileCount).toBe(200);

			const unboundedTool = new GlobTool({
				cwd: dir,
				hasUI: false,
				settings: Settings.isolated({ "glob.defaultLimit": 500, "glob.maxLimit": 500 }),
				getSessionFile: () => null,
				getSessionSpawns: () => null,
			});
			const full = await unboundedTool.execute("full", { path: dir });
			expect(full.details?.fileCount).toBe(220);
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("allows GrepTool to keep wide lines unclipped when tools.outputMaxColumns is 0", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-unbounded-grep-"));
		try {
			const wideLine = `MATCH_START_${"w".repeat(700)}_MATCH_END`;
			const filePath = path.join(dir, "wide.txt");
			await fs.writeFile(filePath, `${wideLine}\n`);

			const defaultTool = new GrepTool({
				cwd: dir,
				hasUI: false,
				settings: Settings.isolated({}),
				getSessionFile: () => null,
				getSessionSpawns: () => null,
			});
			const clipped = await defaultTool.execute("clipped", { pattern: "MATCH_START", path: filePath });
			const clippedText = clipped.content[0]?.type === "text" ? clipped.content[0].text : "";
			expect(clippedText).not.toContain("_MATCH_END");

			const unboundedTool = new GrepTool({
				cwd: dir,
				hasUI: false,
				settings: Settings.isolated({ "tools.outputMaxColumns": 0 }),
				getSessionFile: () => null,
				getSessionSpawns: () => null,
			});
			const full = await unboundedTool.execute("full", { pattern: "MATCH_START", path: filePath });
			const fullText = full.content[0]?.type === "text" ? full.content[0].text : "";
			expect(fullText).toContain("_MATCH_END");
			expect(full.details?.linesTruncated).toBeUndefined();
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("allows ReadTool to read more than 500 lines when read.defaultLimit is raised", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-unbounded-read-"));
		try {
			const filePath = path.join(dir, "long.txt");
			const lines = Array.from({ length: 620 }, (_, i) => `line-${i + 1}`);
			await fs.writeFile(filePath, `${lines.join("\n")}\n`);

			const defaultTool = new ReadTool({
				cwd: dir,
				hasUI: false,
				settings: Settings.isolated({}),
				getSessionFile: () => null,
				getSessionSpawns: () => null,
			});
			const capped = await defaultTool.execute("capped", { path: filePath });
			const cappedText = capped.content[0]?.type === "text" ? capped.content[0].text : "";
			expect(cappedText).not.toContain("line-620");

			const unboundedTool = new ReadTool({
				cwd: dir,
				hasUI: false,
				settings: Settings.isolated({
					"read.defaultLimit": 1000,
					"tools.artifactSpillThreshold": 500_000,
				}),
				getSessionFile: () => null,
				getSessionSpawns: () => null,
			});
			const full = await unboundedTool.execute("full", { path: filePath });
			const fullText = full.content[0]?.type === "text" ? full.content[0].text : "";
			expect(fullText).toContain("line-620");
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("resolves named ultracode schemas in normalizeSchema", () => {
		for (const name of Object.keys(NAMED_ULTRACODE_SCHEMAS)) {
			const result = normalizeSchema(name);
			expect(result.error).toBeUndefined();
			expect(result.normalized).toEqual(NAMED_ULTRACODE_SCHEMAS[name]);
		}
	});

	it("preserves overridden models in dropProviderModels when keepOverrides is provided", () => {
		const base = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const models: Model<Api>[] = [
			{ ...base, id: "kept-model", name: "Kept", provider: "openai" },
			{ ...base, id: "dropped-model", name: "Dropped", provider: "openai" },
		];
		const keepOverrides = new Map([["openai", new Map([["kept-model", { maxTokens: 8192 }]])]]);
		const filtered = dropProviderModels(models, new Set(["openai"]), {
			kind: "chat",
			keepOverrides,
		});
		expect(filtered.map(m => m.id)).toEqual(["kept-model"]);
	});

	it("resolves bare numeric port in resolveRelayUrlSelector", () => {
		expect(resolveRelayUrlSelector("20000")).toBe("http://127.0.0.1:20000");
		expect(resolveRelayUrlSelector("http://127.0.0.1:20001")).toBe("http://127.0.0.1:20001");
	});
});
