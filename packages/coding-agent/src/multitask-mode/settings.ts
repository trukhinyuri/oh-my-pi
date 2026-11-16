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

// Starting in Multitask is the interactive default. A protocol host (RPC, ACP) drives its own modes:
// it is pinned to the earlier value, so only its explicit request or configuration arms the overlay.
export const cfgMultitaskDefaultOnStartup = register({
	id: "multitask.defaultOnStartup",
	protocolDefault: ["rpc", "acp"],
	protocolDefaultValue: false,
	type: "boolean",
	default: true,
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

/**
 * What plain Enter does while a turn is running with Multitask on. `steer`
 * sends the message to the session the user is talking to (read at the next
 * action boundary, nothing running is cancelled). `background` is the earlier
 * behaviour: Enter starts a separate background request.
 */
export const cfgMultitaskEnterWhileBusy = register({
	id: "multitask.enterWhileBusy",
	type: "enum",
	values: ["steer", "background"] as const,
	default: "steer",
	ui: {
		tab: "tasks",
		group: "Modes",
		label: "Enter While Working in Multitask Mode",
		description:
			"steer: Enter sends the message to this session (read at the next action boundary). background: Enter starts a separate background request",
		condition: "multitaskModeEnabled",
	},
});

/** Cap on background requests (`/multitask fork`, `/bg`, the background key) running at once per session. */
export const cfgMultitaskMaxBackgroundRequests = register({
	id: "multitask.maxBackgroundRequests",
	type: "number",
	default: 8,
	ui: {
		tab: "tasks",
		group: "Modes",
		label: "Background Request Limit",
		description: "Maximum background requests running at once in one session",
		condition: "multitaskModeEnabled",
	},
});
