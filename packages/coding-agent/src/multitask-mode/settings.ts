import { register } from "../config/registry";

export const cfgMultitaskEnabled = register({
	id: "multitask.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "tasks",
		group: "Modes",
		label: "Multitask Mode",
		description: "Enable multitask mode to orchestrate multiple subagents in parallel",
	},
});

export const cfgMultitaskDefaultOnStartup = register({
	id: "multitask.defaultOnStartup",
	type: "boolean",
	default: false,
	ui: {
		tab: "tasks",
		group: "Modes",
		label: "Start in Multitask Mode",
		description: "Automatically enter multitask mode at the start of every new session",
		condition: "multitaskModeEnabled",
	},
});

export const cfgMultitaskAutoIsolate = register({
	id: "multitask.autoIsolate",
	type: "boolean",
	default: true,
	ui: {
		tab: "tasks",
		group: "Modes",
		label: "Auto-Isolate Parallel Writers in Multitask Mode",
		description:
			"Automatically run parallel mutating subagents in isolated worktrees when task.isolation.enabled is active",
		condition: "multitaskModeEnabled",
	},
});
