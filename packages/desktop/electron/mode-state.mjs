// ACP base modes and execution overlays are independent of slash-driven modes.
export function overlaysFromConfigOptions(configOptions = []) {
	return ["multitask", "psi"].filter(id => configOptions.some(option =>
		option.id === id && option.category === "_omp_overlay" && option.type === "boolean" && option.currentValue === true,
	));
}

export function applyModeUpdate(rt, update) {
	if (update.sessionUpdate === "current_mode_update") {
		rt.modes = { ...(rt.modes ?? { availableModes: [] }), currentModeId: update.currentModeId };
	} else if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
		rt.configOptions = update.configOptions;
	}
	return rt;
}

export function bootstrapModes(rt) {
	return {
		currentModeId: rt?.modes?.currentModeId === "plan" ? "plan" : "default",
		extendedMode: ["vibe", "goal", "loop"].includes(rt?.extendedMode) ? rt.extendedMode : "default",
		activeOverlays: overlaysFromConfigOptions(rt?.configOptions),
	};
}
