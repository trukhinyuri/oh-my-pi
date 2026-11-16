export type BaseModeId = "none" | "plan" | "vibe";
export type OverlayModeId = "multitask" | "psi" | "goal" | "loop";
export type OverlayAdmission = "compose" | "suspend" | "conflict";

/** Base modes own tools; overlays only request additional capabilities. */
export function overlayAdmission(base: BaseModeId, overlay: OverlayModeId): OverlayAdmission {
	if (overlay === "goal" && base === "vibe") return "conflict";
	if (overlay === "goal" && base === "plan") return "suspend";
	if (base === "vibe" && (overlay === "multitask" || overlay === "psi")) return "suspend";
	return "compose";
}

export interface OverlayToolCaps {
	hasBuiltInTool(name: string): boolean;
	asyncEnabled: boolean;
	todoEnabled: boolean;
}

export const OVERLAY_TOOL_ORDER: readonly OverlayModeId[] = ["multitask", "psi", "goal", "loop"];

export function overlayToolAugmentations(overlay: OverlayModeId, caps: OverlayToolCaps): readonly string[] {
	if (overlay === "loop") return [];
	if (overlay === "goal") return ["goal"];
	const tools: string[] = [];
	if (caps.hasBuiltInTool("task")) tools.push("task");
	if (caps.asyncEnabled && caps.hasBuiltInTool("wait")) tools.push("wait");
	if (caps.todoEnabled && caps.hasBuiltInTool("todo")) tools.push("todo");
	if (overlay === "psi" && caps.hasBuiltInTool("eval")) tools.push("eval");
	return tools;
}

/** Canonical order makes activation and deactivation independent of their history. */
export function composeOverlayTools(
	baseline: readonly string[],
	requesting: Iterable<OverlayModeId>,
	caps: OverlayToolCaps,
): string[] {
	const enabled = new Set(baseline);
	const overlays = new Set(requesting);
	for (const overlay of OVERLAY_TOOL_ORDER) {
		if (!overlays.has(overlay)) continue;
		for (const tool of overlayToolAugmentations(overlay, caps)) enabled.add(tool);
	}
	return [...enabled];
}
