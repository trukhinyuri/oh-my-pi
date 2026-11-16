import { register } from "../config/registry";

export const cfgPsiEnabled = register({
	id: "psi.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "tasks",
		group: "Modes",
		label: "Psi Foresight Mode",
		description: "Enable Ψ (Psi) scenario mode: exact inference on sourced causal models",
	},
});

export const cfgPsiRollouts = register({
	id: "psi.rollouts",
	type: "number",
	default: 100000,
	ui: {
		tab: "tasks",
		group: "Modes",
		label: "Psi Makespan MC Rollouts",
		description:
			"Monte Carlo (antithetic) rollouts for a Ψ scenario makespan; used only when every step has a sourced duration",
		condition: "psiModeEnabled",
		options: [
			{ value: "10000", label: "10,000 rollouts" },
			{ value: "50000", label: "50,000 rollouts" },
			{ value: "100000", label: "100,000 rollouts" },
		],
	},
});

export const cfgPsiAutoGatherEvsi = register({
	id: "psi.autoGatherEvsi",
	type: "boolean",
	default: true,
	ui: {
		tab: "tasks",
		group: "Modes",
		label: "Psi Grounding Probes Preference",
		description:
			"Stored in Psi mode state and shown by /psi status; probes for unsourced parameters run only via /psi gather or the overlay 'g' key",
		condition: "psiModeEnabled",
	},
});
