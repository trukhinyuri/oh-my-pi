import { register } from "../config/registry";

export const cfgGoalEnabled = register({
	id: "goal.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "tasks",
		group: "Modes",
		label: "Goal Mode",
		description: "Enable per-session goal mode and the hidden goal tool",
	},
});

export const cfgGoalStatusInFooter = register({
	id: "goal.statusInFooter",
	type: "boolean",
	default: true,
	ui: {
		tab: "tasks",
		group: "Modes",
		label: "Goal Status in Footer",
		description: "Show token budget alongside the goal indicator in the status line",
	},
});

const GOAL_CONTINUATION_MODES_DEFAULT: string[] = ["interactive"];

export const cfgGoalContinuationModes = register({
	id: "goal.continuationModes",
	type: "array",
	default: GOAL_CONTINUATION_MODES_DEFAULT,
	ui: {
		tab: "tasks",
		group: "Modes",
		label: "Goal Continuation Modes",
		description: 'Run modes where active goals may auto-continue between turns ("interactive", "rpc")',
	},
});

export const cfgGoalRequireChecks = register({
	id: "goal.requireChecks",
	type: "boolean",
	default: true,
	ui: {
		tab: "tasks",
		group: "Modes",
		label: "Require Goal Checks",
		description: "Require frozen checks before completing a goal",
	},
});
export const cfgGoalVerifier = register({
	id: "goal.verifier",
	type: "enum",
	values: ["required", "off"] as const,
	default: "required",
	ui: { tab: "tasks", group: "Modes", label: "Goal Verifier", description: "Require independent verification" },
});
export const cfgGoalVerifierModel = register({
	id: "goal.verifierModel",
	type: "string",
	default: "@verify",
	ui: {
		tab: "tasks",
		group: "Modes",
		label: "Goal Verifier Model",
		description: "Model selector for independent verification",
	},
});
export const cfgGoalUserAcceptance = register({
	id: "goal.userAcceptance",
	type: "enum",
	values: ["interactive", "always", "off"] as const,
	default: "interactive",
	ui: {
		tab: "tasks",
		group: "Modes",
		label: "Goal User Acceptance",
		description:
			"Require explicit user acceptance when a UI is available; without one, only checks from the objective or the user can complete a goal",
	},
});
export const cfgGoalCheckTimeoutSeconds = register({
	id: "goal.checkTimeoutSeconds",
	type: "number",
	default: 600,
	ui: {
		tab: "tasks",
		group: "Modes",
		label: "Goal Check Timeout",
		description: "Maximum seconds per acceptance check",
	},
});
