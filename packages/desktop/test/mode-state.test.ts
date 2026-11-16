import { describe, expect, it } from "bun:test";
import { applyModeUpdate, bootstrapModes, overlaysFromConfigOptions } from "../electron/mode-state.mjs";

const overlay = (id: string, currentValue: boolean) => ({
	id,
	type: "boolean",
	category: "_omp_overlay",
	currentValue,
});

describe("independent desktop mode state", () => {
	it("keeps extended mode when an ACP base update arrives", () => {
		for (const extendedMode of ["vibe", "goal", "loop"]) {
			const rt = { extendedMode, modes: { currentModeId: "default", availableModes: [] } };
			applyModeUpdate(rt, { sessionUpdate: "current_mode_update", currentModeId: "plan" });
			expect(rt.extendedMode).toBe(extendedMode);
			expect(rt.modes.currentModeId).toBe("plan");
		}
	});

	it("derives only enabled boolean overlays in the overlay category", () => {
		expect(
			overlaysFromConfigOptions([overlay("psi", true), overlay("multitask", true), overlay("unrecognized", true)]),
		).toEqual(["multitask", "psi"]);
		expect(
			overlaysFromConfigOptions([overlay("multitask", false), { ...overlay("psi", true), category: "mode" }]),
		).toEqual([]);
		expect(overlaysFromConfigOptions([{ ...overlay("psi", true), type: "select" }])).toEqual([]);
		expect(overlaysFromConfigOptions()).toEqual([]);
	});

	it("bootstraps base, extended mode and overlays independently", () => {
		const rt = { extendedMode: "goal", modes: { currentModeId: "plan" }, configOptions: [] };
		applyModeUpdate(rt, {
			sessionUpdate: "config_option_update",
			configOptions: [overlay("multitask", true), overlay("psi", true)],
		});
		expect(bootstrapModes(rt)).toEqual({
			currentModeId: "plan",
			extendedMode: "goal",
			activeOverlays: ["multitask", "psi"],
		});
		applyModeUpdate(rt, { sessionUpdate: "current_mode_update", currentModeId: "default" });
		expect(bootstrapModes(rt)).toEqual({
			currentModeId: "default",
			extendedMode: "goal",
			activeOverlays: ["multitask", "psi"],
		});
		applyModeUpdate(rt, { sessionUpdate: "config_option_update", configOptions: [overlay("psi", true)] });
		expect(bootstrapModes(rt).activeOverlays).toEqual(["psi"]);
		expect(bootstrapModes(undefined)).toEqual({
			currentModeId: "default",
			extendedMode: "default",
			activeOverlays: [],
		});
	});
});
