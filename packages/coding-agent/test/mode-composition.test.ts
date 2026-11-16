import { describe, expect, it } from "bun:test";
import { composeOverlayTools, overlayAdmission, type OverlayModeId } from "../src/modes/mode-composition";
import {
	applyModeSetPatch,
	EMPTY_MODE_SET,
	legacyModeOf,
	modeSetHasActiveGoal,
	readModeSet,
} from "../src/session/mode-set";
import type { ModeChangeEntry } from "../src/session/session-entries";
import type { Goal } from "@oh-my-pi/pi-tui/tools/goal";

const caps = { hasBuiltInTool: () => true, asyncEnabled: true, todoEnabled: true };
const goal: Goal = {
	id: "g",
	objective: "Ship",
	status: "active",
	revision: 0,
	tokensUsed: 0,
	timeUsedSeconds: 0,
	createdAt: 1,
	updatedAt: 1,
};
function legacy(mode: string, data?: Record<string, unknown>): ModeChangeEntry {
	return { type: "mode_change", id: "m", parentId: null, timestamp: "2026-11-01T00:00:00.000Z", mode, data };
}
const orders: OverlayModeId[][] = [
	["multitask", "psi", "goal"],
	["multitask", "goal", "psi"],
	["psi", "multitask", "goal"],
	["psi", "goal", "multitask"],
	["goal", "multitask", "psi"],
	["goal", "psi", "multitask"],
];

describe("mode composition contract", () => {
	it("has one compatibility table for every base/overlay pair", () => {
		for (const base of ["none", "plan", "vibe"] as const) {
			expect(
				["multitask", "psi", "goal", "loop"].map(overlay => overlayAdmission(base, overlay as OverlayModeId)),
			).toEqual(
				base === "none"
					? ["compose", "compose", "compose", "compose"]
					: base === "plan"
						? ["compose", "compose", "suspend", "compose"]
						: ["suspend", "suspend", "conflict", "compose"],
			);
		}
	});
	it("composes every order without losing psi eval or leaking released tools", () => {
		for (const order of orders) {
			expect(composeOverlayTools(["read", "read"], order, caps)).toEqual([
				"read",
				"task",
				"wait",
				"todo",
				"eval",
				"goal",
			]);
			for (const exits of orders) {
				const active = new Set(order);
				for (const overlay of exits) {
					active.delete(overlay);
					const tools = composeOverlayTools(["read"], active, caps);
					expect(tools.includes("eval")).toBe(active.has("psi"));
					expect(tools.includes("goal")).toBe(active.has("goal"));
					expect(tools.includes("task")).toBe(active.has("multitask") || active.has("psi"));
				}
				expect(composeOverlayTools(["read"], active, caps)).toEqual(["read"]);
			}
		}
	});
	it("respects settings and built-in ownership, preserves baseline order", () => {
		expect(composeOverlayTools(["write", "read"], [], caps)).toEqual(["write", "read"]);
		expect(composeOverlayTools(["read"], ["psi"], { ...caps, asyncEnabled: false, todoEnabled: false })).toEqual([
			"read",
			"task",
			"eval",
		]);
		expect(composeOverlayTools(["read"], ["psi"], { ...caps, hasBuiltInTool: () => false })).toEqual(["read"]);
	});
	it("maps all legacy snapshots, validating legacy payloads", () => {
		for (const mode of ["none", "unknown"]) expect(readModeSet(legacy(mode))).toEqual(EMPTY_MODE_SET);
		expect(readModeSet(legacy("plan", { planFilePath: "local://PLAN.md" })).base).toEqual({
			id: "plan",
			paused: false,
			planFilePath: "local://PLAN.md",
		});
		expect(readModeSet(legacy("plan_paused")).base).toEqual({ id: "plan", paused: true });
		for (const mode of ["vibe", "multitask", "psi"]) {
			const set = readModeSet(legacy(mode, { previousTools: ["read"] }));
			expect(set.baselineTools).toEqual(["read"]);
			if (mode === "vibe") expect(set.base).toEqual({ id: "vibe" });
			else expect(set.overlays).toEqual({ [mode]: {} });
			expect(readModeSet(legacy(mode, { previousTools: ["read", 1] })).baselineTools).toBeUndefined();
		}
		for (const mode of ["goal", "goal_paused"]) {
			expect(readModeSet(legacy(mode, { goal })).overlays.goal).toMatchObject({
				paused: mode === "goal_paused",
				goal,
			});
			expect(readModeSet(legacy(mode, { goal: {} })).overlays.goal).toBeUndefined();
		}
	});
	it("patches only named slots and projects legacy priority", () => {
		const initial = applyModeSetPatch(EMPTY_MODE_SET, {
			base: { id: "plan", paused: false },
			baselineTools: ["read"],
			overlays: { multitask: {}, psi: {}, goal: { paused: false, goal } },
		});
		expect(legacyModeOf(initial).mode).toBe("plan");
		const vibe = applyModeSetPatch(initial, { base: { id: "vibe" } });
		expect(legacyModeOf(vibe).mode).toBe("vibe");
		const baseOff = applyModeSetPatch(vibe, { base: { id: "none" } });
		expect(legacyModeOf(baseOff).mode).toBe("goal");
		expect(modeSetHasActiveGoal(baseOff)).toBe(true);
		expect(modeSetHasActiveGoal(applyModeSetPatch(baseOff, { overlays: { goal: { paused: true, goal } } }))).toBe(
			false,
		);
		const noGoal = applyModeSetPatch(baseOff, { overlays: { goal: null } });
		expect(legacyModeOf(noGoal)).toEqual({ mode: "multitask", data: { previousTools: ["read"] } });
		const noMultitask = applyModeSetPatch(noGoal, { overlays: { multitask: null } });
		expect(legacyModeOf(noMultitask).mode).toBe("psi");
		expect(applyModeSetPatch(noMultitask, { overlays: { psi: null }, baselineTools: null })).toEqual(EMPTY_MODE_SET);
		expect(initial.overlays.goal?.goal).toBe(goal);
		expect(initial.base.id).toBe("plan");
		expect(readModeSet({ ...legacy("none"), modes: initial })).toBe(initial);
	});
});
