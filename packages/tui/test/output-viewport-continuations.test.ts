import { describe, expect, it } from "bun:test";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { getThemeByName } from "../src/theme/theme";
import { grepToolRenderer } from "../src/tools/grep";
import { wrapGroupedViewport } from "../src/tools/grouped-file-output";
import { formatOutputNotice, type OutputMeta } from "../src/tools/output-meta";
import { capturedTextViewport } from "../src/tools/streaming-output";

const recovery = "Viewport preview; /copy includes captured tool output";

describe("output viewport continuations", () => {
	it("wraps long paths, CJK, emoji and ANSI without losing captured row text", () => {
		const plain = `/very/long/${"目录🙂".repeat(20)}/file.ts`;
		const styled = `\x1b[31m${plain}\x1b[0m`;
		for (const width of [24, 80, 160]) {
			const rows = wrapGroupedViewport([styled], width, 100, recovery);
			expect(rows.every(row => Bun.stringWidth(row) <= width)).toBe(true);
			expect(rows.map(row => sanitizeText(row)).join("")).toBe(plain);
		}
	});

	it("keeps recovery visible after a bounded expanded viewport", () => {
		for (const width of [24, 120]) {
			const rows = wrapGroupedViewport(["目录🙂".repeat(10000)], width, 8, recovery);
			expect(rows.every(row => Bun.stringWidth(row) <= width)).toBe(true);
			expect(rows.length).toBeLessThan(20);
			expect(sanitizeText(rows.join("\n")).replace(/\s/g, "")).toContain("/copy");
		}
	});

	it("bounds captured text without changing the owning payload", () => {
		const captured = Array.from({ length: 4000 }, (_, index) => `${index}:目录🙂`).join("\n");
		const original = captured;
		const window = capturedTextViewport(captured);
		expect(window.hidden).toBe(true);
		expect(window.text.split("\n").length).toBeLessThanOrEqual(3000);
		expect(captured).toBe(original);
		expect(original.startsWith(window.text)).toBe(true);
	});

	it("does not infer incompleteness from source prose", async () => {
		const theme = (await getThemeByName("dark"))!;
		const result = {
			content: [{ type: "text", text: "# source.ts\n*1│truncated hasMore:true not exhaustive" }],
			details: { matchCount: 1, fileCount: 1, meta: { sourceCoverage: { complete: true, limits: [] } } },
		};
		const view = grepToolRenderer.describeResult(
			result,
			{ expanded: true, isPartial: false },
			{ pattern: "truncated" },
		);
		expect(view.tool?.badges).toBeUndefined();
		const rendered = grepToolRenderer.renderResult(result, { expanded: true, isPartial: false }, theme).render(120);
		expect(sanitizeText(rendered.join("\n"))).toContain("hasMore:true not exhaustive");
		expect(formatOutputNotice(result.details.meta)).toBe("");
	});

	it("keeps source continuation distinct from captured artifact recovery", () => {
		const meta: OutputMeta = {
			sourceCoverage: { complete: false, limits: [{ kind: "file", continuation: "grep skip=50" }] },
			truncation: {
				direction: "head",
				truncatedBy: "bytes",
				totalLines: 100,
				outputLines: 10,
				totalBytes: 10000,
				outputBytes: 1000,
				artifactId: "42",
			},
		};
		const notice = formatOutputNotice(meta);
		expect(notice).toContain("full captured output");
		expect(notice).toContain("artifact://42");
		expect(notice.match(/grep skip=50/g)).toHaveLength(1);
		expect(notice).not.toContain("full search");
		expect(formatOutputNotice({ sourceCoverage: { complete: false, limits: [] } })).toContain(
			"Source coverage incomplete",
		);
	});

	it("does not label an incomplete artifact as full captured output", () => {
		const notice = formatOutputNotice({
			truncation: {
				direction: "middle",
				truncatedBy: "middle",
				totalLines: 100,
				outputLines: 10,
				totalBytes: 10000,
				outputBytes: 1000,
				artifactId: "43",
				artifactElidedBytes: 9000,
			},
		});
		expect(notice).toContain("head/tail sample");
		expect(notice).toContain("was not saved");
		expect(notice).not.toContain("full captured output");
	});

	it("names the source selector for a line window and keeps capture failure explicit", () => {
		const notice = formatOutputNotice({
			pagedSource: true,
			source: { type: "path", value: "src/目录.ts" },
			truncation: {
				direction: "head",
				truncatedBy: "lines",
				totalLines: 100,
				outputLines: 10,
				totalBytes: 10000,
				outputBytes: 1000,
				nextOffset: 11,
			},
		});
		expect(notice).toContain("Read src/目录.ts:11 to continue");
		expect(formatOutputNotice({ artifactError: "write" })).toContain("not saved completely");
	});

	it("shows the expanded page continuation at narrow and wide terminal widths", async () => {
		const theme = (await getThemeByName("dark"))!;
		const result = {
			content: [{ type: "text", text: "# source.ts\n*1│truncated hasMore:true is source text" }],
			details: {
				matchCount: 1,
				fileCount: 1,
				meta: {
					sourceCoverage: { complete: false, limits: [{ kind: "file", continuation: "grep skip=37" }] },
				},
			},
		};
		for (const width of [24, 120]) {
			const lines = grepToolRenderer
				.renderResult(result as never, { expanded: true, isPartial: false }, theme, { pattern: "truncated" })
				.render(width);
			expect(lines.every(line => Bun.stringWidth(line) <= width)).toBe(true);
			const text = sanitizeText(lines.join("\n"));
			expect(text.replace(/\s/g, "")).toContain("grepskip=37");
			expect(text.replace(/\s/g, "")).toContain("sourcepage");
		}
	});
});
