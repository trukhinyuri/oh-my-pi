import type { Goal } from "@oh-my-pi/pi-tui/tools/goal";
import { isRecord } from "@oh-my-pi/pi-utils";
import { goalFromModeData } from "../goals/state";
import type { ModeChangeEntry } from "./session-entries";

/** A persisted overlay (multitask, psi) that vibe mode keeps armed but inactive. */
export interface PersistedOverlaySlot {
	suspendedBy?: "vibe";
}

/**
 * Every built-in mode at one point of a session: one base mode that owns the tool set, plus independent overlays.
 * Writers patch their own slot, so one mode never erases another.
 */
export interface SessionModeSet {
	base: { id: "none" } | { id: "plan"; paused: boolean; planFilePath?: string } | { id: "vibe" };
	overlays: {
		multitask?: PersistedOverlaySlot;
		psi?: PersistedOverlaySlot;
		goal?: { paused: boolean; goal: Goal };
	};
	/** Baseline tool names (the tool set with no mode applied) while any tool-affecting mode is on. */
	baselineTools?: string[];
}

/** `null` deletes a slot or the baseline; an absent key leaves it untouched. */
export interface SessionModeSetPatch {
	base?: SessionModeSet["base"];
	overlays?: {
		multitask?: PersistedOverlaySlot | null;
		psi?: PersistedOverlaySlot | null;
		goal?: SessionModeSet["overlays"]["goal"] | null;
	};
	baselineTools?: string[] | null;
}

export const EMPTY_MODE_SET: SessionModeSet = { base: { id: "none" }, overlays: {} };

function isStringList(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(name => typeof name === "string");
}

/**
 * Session files are user-editable and cross versions, so a stored `modes` is trusted only when it has the
 * expected shape; otherwise the entry's legacy `mode`/`data` projection is read instead.
 */
function isModeSet(value: unknown): value is SessionModeSet {
	if (!isRecord(value) || !isRecord(value.base) || !isRecord(value.overlays)) return false;
	const { base, overlays, baselineTools } = value;
	if (base.id === "plan") {
		if (typeof base.paused !== "boolean") return false;
		if (base.planFilePath !== undefined && typeof base.planFilePath !== "string") return false;
	} else if (base.id !== "none" && base.id !== "vibe") {
		return false;
	}
	for (const key of ["multitask", "psi"] as const) {
		if (overlays[key] !== undefined && !isRecord(overlays[key])) return false;
	}
	const goal = overlays.goal;
	if (goal !== undefined) {
		if (!isRecord(goal) || typeof goal.paused !== "boolean" || !isRecord(goal.goal)) return false;
		if (typeof goal.goal.id !== "string" || typeof goal.goal.objective !== "string") return false;
	}
	return baselineTools === undefined || isStringList(baselineTools);
}

/** A legacy entry holds a full snapshot of its time (old builds kept one mode), so it resets the set. */
function readLegacyModeSet(entry: ModeChangeEntry): SessionModeSet {
	const set: SessionModeSet = { base: { id: "none" }, overlays: {} };
	switch (entry.mode) {
		case "plan":
		case "plan_paused":
			set.base = { id: "plan", paused: entry.mode === "plan_paused" };
			if (typeof entry.data?.planFilePath === "string") set.base.planFilePath = entry.data.planFilePath;
			break;
		case "vibe":
			set.base = { id: "vibe" };
			break;
		case "multitask":
		case "psi":
			set.overlays[entry.mode] = {};
			break;
		case "goal":
		case "goal_paused": {
			const goal = goalFromModeData(entry.data);
			if (goal) set.overlays.goal = { paused: entry.mode === "goal_paused", goal };
			break;
		}
	}
	const previousTools = entry.data?.previousTools;
	if ((entry.mode === "vibe" || entry.mode === "multitask" || entry.mode === "psi") && isStringList(previousTools)) {
		set.baselineTools = previousTools.filter(name => name !== "goal");
	}
	return set;
}

export function readModeSet(entry: ModeChangeEntry): SessionModeSet {
	if (!isModeSet(entry.modes)) return readLegacyModeSet(entry);
	const goal = entry.modes.overlays.goal;
	if (!goal) return entry.modes;
	// Same integrity rules as a legacy goal entry: required fields, and an unverified `complete` resumes paused.
	const normalized = goalFromModeData({ goal: goal.goal });
	if (!normalized) return readLegacyModeSet(entry);
	if (normalized.status === goal.goal.status) return entry.modes;
	return { ...entry.modes, overlays: { ...entry.modes.overlays, goal: { paused: goal.paused, goal: normalized } } };
}

export function applyModeSetPatch(set: SessionModeSet, patch: SessionModeSetPatch): SessionModeSet {
	const next: SessionModeSet = { ...set, base: patch.base ?? set.base, overlays: { ...set.overlays } };
	for (const key of ["multitask", "psi", "goal"] as const) {
		const value = patch.overlays?.[key];
		if (value === null) delete next.overlays[key];
		else if (value !== undefined) Object.assign(next.overlays, { [key]: value });
	}
	if (patch.baselineTools === null) delete next.baselineTools;
	else if (patch.baselineTools !== undefined) next.baselineTools = [...patch.baselineTools];
	return next;
}

/** The single mode an older reader would see; the full set stays authoritative for readers of `modes`. */
export function legacyModeOf(set: SessionModeSet): { mode: string; data?: Record<string, unknown> } {
	if (set.base.id === "plan") {
		return { mode: set.base.paused ? "plan_paused" : "plan", data: { planFilePath: set.base.planFilePath } };
	}
	if (set.base.id === "vibe") return { mode: "vibe", data: { previousTools: set.baselineTools } };
	if (set.overlays.goal) {
		return { mode: set.overlays.goal.paused ? "goal_paused" : "goal", data: { goal: set.overlays.goal.goal } };
	}
	for (const overlay of ["multitask", "psi"] as const) {
		if (set.overlays[overlay]) return { mode: overlay, data: { previousTools: set.baselineTools } };
	}
	return { mode: "none" };
}

export function modeSetHasActiveGoal(set: SessionModeSet): boolean {
	return set.overlays.goal !== undefined && !set.overlays.goal.paused;
}
