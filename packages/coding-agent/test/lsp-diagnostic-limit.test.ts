import { describe, expect, it } from "bun:test";
import { limitDiagnosticMessages } from "@oh-my-pi/pi-coding-agent/lsp/diagnostics";
import type { SymbolInformation } from "@oh-my-pi/pi-coding-agent/lsp/types";
import { formatWorkspaceSymbolList } from "@oh-my-pi/pi-coding-agent/lsp/utils";

describe("limitDiagnosticMessages", () => {
	it("states how many diagnostics the cap dropped and names the call that lists them all", () => {
		const messages = Array.from({ length: 53 }, (_, i) => `a.ts:${i + 1}:1 error E${i}`);

		const limited = limitDiagnosticMessages(messages);

		expect(limited.slice(0, 50)).toEqual(messages.slice(0, 50));
		expect(limited).toHaveLength(51);
		expect(limited[50]).toContain("3 more diagnostics not shown (53 total)");
		expect(limited[50]).toContain("the lsp tool's diagnostics action on the file lists all of them");
	});

	it("returns a list within the cap unchanged", () => {
		const messages = Array.from({ length: 50 }, (_, i) => `a.ts:${i + 1}:1 error E${i}`);

		expect(limitDiagnosticMessages(messages)).toEqual(messages);
	});
});

describe("formatWorkspaceSymbolList", () => {
	it("lists every symbol past the old 200-entry cut", () => {
		// The symbols action used to keep 200 and end with "[…N symbols elided…]":
		// no argument could ask for the rest.
		const symbols: SymbolInformation[] = Array.from({ length: 230 }, (_, i) => ({
			name: `symbol${String(i).padStart(3, "0")}`,
			kind: 12,
			location: {
				uri: "file:///work/src/a.ts",
				range: { start: { line: i, character: 0 }, end: { line: i, character: 4 } },
			},
		}));

		const lines = formatWorkspaceSymbolList(symbols, "/work").split("\n");

		expect(lines).toHaveLength(230);
		expect(lines[229]).toContain("symbol229");
		expect(lines.join("\n")).not.toContain("elided");
	});
});
