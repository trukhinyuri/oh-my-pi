/**
 * Settings declared by the Operator Guard domain (see `config/registry.ts`).
 * Registered in `config/all-settings.ts`.
 */
import { combine, register, type SettingValueOf } from "../config/registry";

export const OPERATOR_GUARD_MODES = ["off", "card", "block"] as const;
export type OperatorGuardMode = (typeof OPERATOR_GUARD_MODES)[number];

export const OPERATOR_GUARD_SCOPES = ["every_message", "new_task"] as const;
export type OperatorGuardScope = (typeof OPERATOR_GUARD_SCOPES)[number];

export const OPERATOR_GUARD_SURFACE_POLICIES = ["card", "block", "permission", "audit", "exempt", "refuse"] as const;
export type OperatorGuardSurfacePolicy = (typeof OPERATOR_GUARD_SURFACE_POLICIES)[number];

export const OPERATOR_GUARD_EPISTEMIC_MODES = ["off", "tag", "critic"] as const;
export type OperatorGuardEpistemicMode = (typeof OPERATOR_GUARD_EPISTEMIC_MODES)[number];

const EMPTY_STRING_ARRAY: string[] = [];

export const cfgOperatorGuardMode = register({
	id: "operatorGuard.mode",
	type: "enum",
	values: OPERATOR_GUARD_MODES,
	default: "off",
	ui: {
		tab: "tasks",
		group: "Operator Guard",
		label: "Operator Guard Mode",
		description:
			"Core intake, irreversible-action, epistemic, and stopping guard: off, card (recommended intake card; untimed by default unless intakeTimeoutSeconds > 0), or block (explicit untimed confirmation).",
	},
});

export const cfgOperatorGuardScope = register({
	id: "operatorGuard.scope",
	type: "enum",
	values: OPERATOR_GUARD_SCOPES,
	default: "every_message",
	ui: {
		tab: "tasks",
		group: "Operator Guard",
		label: "Intake Trigger Scope",
		description:
			"Trigger intake before the first write/exec tool call after every operator message, or only on new tasks while short continuations stay unlocked.",
	},
});

export const cfgOperatorGuardIntakeTimeoutSeconds = register({
	id: "operatorGuard.intakeTimeoutSeconds",
	type: "number",
	default: 0,
	ui: {
		tab: "tasks",
		group: "Operator Guard",
		label: "Intake Card Timeout (s)",
		description:
			"Countdown in seconds before `card` mode auto-selects the recommended intake option (0 = untimed by default so cards never auto-close; `block` mode never auto-times out).",
	},
});

export const cfgOperatorGuardReconBudgetSeconds = register({
	id: "operatorGuard.reconBudgetSeconds",
	type: "number",
	default: 45,
	ui: {
		tab: "tasks",
		group: "Operator Guard",
		label: "Initial Recon Budget (s)",
		description:
			'Seconds after an operator message during which diagnostic `bash`/`eval` exploration may run before the agent must check in via `operator_guard(op="intake")` or `ask` (0 disables). Read-only tools are never budgeted.',
	},
});

export const cfgOperatorGuardBindAcceptanceToGoal = register({
	id: "operatorGuard.bindAcceptanceToGoal",
	type: "boolean",
	default: true,
	ui: {
		tab: "tasks",
		group: "Operator Guard",
		label: "Bind Acceptance Checks to Goal Runtime",
		description:
			"Automatically register executable acceptance checks from approved intake cards onto GoalRuntime when goal mode is enabled.",
	},
});

export const cfgOperatorGuardSubagentPolicy = register({
	id: "operatorGuard.subagentPolicy",
	type: "enum",
	values: OPERATOR_GUARD_SURFACE_POLICIES,
	default: "exempt",
});

export const cfgOperatorGuardHeadlessPolicy = register({
	id: "operatorGuard.headlessPolicy",
	type: "enum",
	values: OPERATOR_GUARD_SURFACE_POLICIES,
	default: "audit",
});

export const cfgOperatorGuardAcpPolicy = register({
	id: "operatorGuard.acpPolicy",
	type: "enum",
	values: OPERATOR_GUARD_SURFACE_POLICIES,
	default: "card",
});

export const cfgOperatorGuardRpcPolicy = register({
	id: "operatorGuard.rpcPolicy",
	type: "enum",
	values: OPERATOR_GUARD_SURFACE_POLICIES,
	default: "card",
});

export const cfgOperatorGuardEpistemicCheck = register({
	id: "operatorGuard.epistemicCheck",
	type: "enum",
	values: OPERATOR_GUARD_EPISTEMIC_MODES,
	default: "critic",
	ui: {
		tab: "tasks",
		group: "Operator Guard",
		label: "Epistemic Grounding & Evidence Check",
		description:
			"Verify derived numbers against computation tool outputs, check cited file:line quotes on disk, and run an independent critic on evidence tables.",
	},
});

export const cfgOperatorGuardMaxStepFailures = register({
	id: "operatorGuard.maxStepFailures",
	type: "number",
	default: 2,
	ui: {
		tab: "tasks",
		group: "Operator Guard",
		label: "Max Consecutive Step Failures",
		description:
			"Lock repeated failing mutations/commands on the same target after N failures until read-only inspection and root-cause diagnosis are recorded.",
	},
});

export const cfgOperatorGuardResearchSaturation = register({
	id: "operatorGuard.researchSaturation",
	type: "boolean",
	default: true,
	ui: {
		tab: "tasks",
		group: "Operator Guard",
		label: "Research Budget & Two-Search Saturation",
		description:
			"Enforce pre-search anchor lists, search call budgets, and novel-source saturation across independent search queries.",
	},
});

export const cfgOperatorGuardSaturationThreshold = register({
	id: "operatorGuard.saturationThreshold",
	type: "number",
	default: 0.2,
});

export const cfgOperatorGuardGoalsPaths = register({
	id: "operatorGuard.goalsPaths",
	type: "array",
	default: EMPTY_STRING_ARRAY,
});

export const cfgOperatorGuard = combine({
	mode: cfgOperatorGuardMode,
	scope: cfgOperatorGuardScope,
	intakeTimeoutSeconds: cfgOperatorGuardIntakeTimeoutSeconds,
	reconBudgetSeconds: cfgOperatorGuardReconBudgetSeconds,
	bindAcceptanceToGoal: cfgOperatorGuardBindAcceptanceToGoal,
	subagentPolicy: cfgOperatorGuardSubagentPolicy,
	headlessPolicy: cfgOperatorGuardHeadlessPolicy,
	acpPolicy: cfgOperatorGuardAcpPolicy,
	rpcPolicy: cfgOperatorGuardRpcPolicy,
	epistemicCheck: cfgOperatorGuardEpistemicCheck,
	maxStepFailures: cfgOperatorGuardMaxStepFailures,
	researchSaturation: cfgOperatorGuardResearchSaturation,
	saturationThreshold: cfgOperatorGuardSaturationThreshold,
	goalsPaths: cfgOperatorGuardGoalsPaths,
});

export type OperatorGuardSettings = SettingValueOf<typeof cfgOperatorGuard>;
