import { describe, expect, it } from "bun:test";
import { limitDiagnosticMessages } from "@oh-my-pi/pi-coding-agent/lsp/diagnostics";

describe("limitDiagnosticMessages", () => {
	it("states how many diagnostics the cap dropped instead of ending the list silently", () => {
		const messages = Array.from({ length: 53 }, (_, i) => `a.ts:${i + 1}:1 error E${i}`);

		const limited = limitDiagnosticMessages(messages);

		expect(limited.slice(0, 50)).toEqual(messages.slice(0, 50));
		expect(limited).toHaveLength(51);
		expect(limited[50]).toContain("3 more diagnostics not shown (53 total)");
	});

	it("returns a list within the cap unchanged", () => {
		const messages = Array.from({ length: 50 }, (_, i) => `a.ts:${i + 1}:1 error E${i}`);

		expect(limitDiagnosticMessages(messages)).toEqual(messages);
	});
});
