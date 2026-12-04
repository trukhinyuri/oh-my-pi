import { describe, expect, it } from "bun:test";
import { getBundledModel, getBundledModels } from "../src/models";

// Gemini 4 Carbon rows live in the compact models.json catalog. A merge that writes plain
// provider keys into the compact object (or drops the rows) never reaches getBundledModels().
describe("Gemini 4 Carbon bundled rows", () => {
	it("ships gemini-4-carbon on every Google-billed host next to Argon", () => {
		for (const provider of ["google", "google-vertex"] as const) {
			const ids = getBundledModels(provider).map(model => model.id);
			expect(ids, provider).toContain("gemini-4-argon");
			expect(ids, provider).toContain("gemini-4-carbon");
			const carbon = getBundledModel(provider, "gemini-4-carbon");
			expect(carbon.name).toBe("Gemini 4 Carbon");
			expect(carbon.reasoning).toBe(true);
			expect(carbon.identity).toMatchObject({ class: "gemini", revision: "4.0.0" });
			// Same three-level thinkingLevel ladder as Argon (no minimal).
			expect(carbon.thinking).toMatchObject({
				mode: "google-level",
				efforts: ["low", "medium", "high"],
				requiresEffort: true,
			});
			const argon = getBundledModel(provider, "gemini-4-argon");
			expect(carbon.cost).toEqual(argon.cost);
		}
	});

	it("ships gemini-4-carbon and gemini-4-neon on antigravity-cli", () => {
		const ids = getBundledModels("antigravity-cli").map(model => model.id);
		expect(ids).toContain("gemini-4-carbon");
		expect(ids).toContain("gemini-4-neon");
	});
});
