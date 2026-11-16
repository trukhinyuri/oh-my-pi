import { describe, expect, it } from "bun:test";
import { getBundledModel, getBundledModels } from "../src/models";

// Gemini 4 Carbon rows live in the compact models.json catalog. A merge that writes plain
// provider keys into the compact object (or drops the rows) never reaches getBundledModels().
describe("Gemini 4 Carbon bundled rows", () => {
	it("ships gemini-4-carbon on every Google-billed host next to Argon", () => {
		for (const provider of ["google", "google-antigravity", "google-vertex"] as const) {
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
			// Same introductory card as Argon, switching to list on 2026-12-01.
			const argon = getBundledModel(provider, "gemini-4-argon");
			expect(carbon.cost).toEqual(argon.cost);
		}
	});

	it("routes Antigravity Carbon efforts to the served -low/-medium/-high SKUs", () => {
		const carbon = getBundledModel("google-antigravity", "gemini-4-carbon");
		expect(carbon.requestModelId).toBe("gemini-4-carbon-low");
		expect(carbon.thinking?.effortRouting).toEqual({
			low: "gemini-4-carbon-low",
			medium: "gemini-4-carbon-medium",
			high: "gemini-4-carbon-high",
		});
	});
});
