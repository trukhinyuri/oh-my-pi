/**
 * Capacity-aware quality-preserving model routing settings.
 */
import { register } from "../config/registry";
import { isRecord } from "@oh-my-pi/pi-utils";

const EMPTY_QUALITY_OVERRIDES: Record<string, number> = {};

function validateQualityOverrides(raw: unknown): void {
	if (raw === undefined || raw === null) return;
	if (!isRecord(raw)) {
		throw new Error("routing.qualityOverrides must be a record mapping model selectors to numeric scores");
	}
	for (const [selector, value] of Object.entries(raw)) {
		if (typeof value !== "number" || !Number.isFinite(value)) {
			throw new Error(`routing.qualityOverrides["${selector}"] must be a finite number`);
		}
	}
}

export const cfgRoutingEnabled = register({
	id: "routing.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "model",
		group: "Capacity Routing",
		label: "Capacity-Aware Routing",
		description:
			"Route subagent spawns, session defaults, and pre-turn usage fallbacks across equivalent-quality models in connected subscription pools.",
	},
});

export const cfgRoutingExpandCandidates = register({
	id: "routing.expandCandidates",
	type: "boolean",
	default: true,
	ui: {
		tab: "model",
		group: "Capacity Routing",
		label: "Expand Pool Candidates",
		description:
			"Also consider every authenticated live-catalog model allowed by enabledModels whose quality meets the primary's minus routing.qualityTolerance.",
	},
});

export const cfgRoutingQualityTolerance = register({
	id: "routing.qualityTolerance",
	type: "number",
	default: 0,
	validate: raw => {
		if (raw === undefined || raw === null) return;
		if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
			throw new Error("routing.qualityTolerance must be a non-negative finite number");
		}
	},
	ui: {
		tab: "model",
		group: "Capacity Routing",
		label: "Quality Tolerance",
		description:
			"Maximum quality-score drop below the primary model admitted as an equivalent candidate (on the active source's scale; 0 requires equal or higher score).",
	},
});

export const cfgRoutingSwitchThreshold = register({
	id: "routing.switchThreshold",
	type: "number",
	default: 0.35,
	validate: raw => {
		if (raw === undefined || raw === null) return;
		if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > 1) {
			throw new Error("routing.switchThreshold must be a number between 0 and 1");
		}
	},
	ui: {
		tab: "model",
		group: "Capacity Routing",
		label: "Switch Hysteresis Threshold",
		description:
			"Keep the primary model unless it is ineligible or its capacity weight falls below this fraction of the best equivalent candidate's weight.",
	},
});

export const cfgRoutingUnknownCapacityWeight = register({
	id: "routing.unknownCapacityWeight",
	type: "number",
	default: 0.5,
	validate: raw => {
		if (raw === undefined || raw === null) return;
		if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
			throw new Error("routing.unknownCapacityWeight must be a non-negative finite number");
		}
	},
	ui: {
		tab: "model",
		group: "Capacity Routing",
		label: "Unknown Capacity Weight",
		description:
			"Baseline capacity weight assigned to authenticated candidates with unknown quota health (static or environment API keys).",
	},
});

export const cfgRoutingQualityTtlHours = register({
	id: "routing.qualityTtlHours",
	type: "number",
	default: 6,
	validate: raw => {
		if (raw === undefined || raw === null) return;
		if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
			throw new Error("routing.qualityTtlHours must be a positive finite number");
		}
	},
	ui: {
		tab: "model",
		group: "Capacity Routing",
		label: "Quality Cache TTL (Hours)",
		description: "Hours before cached Artificial Analysis quality data is revalidated in the background.",
	},
});

export const cfgRoutingCatalogRefreshMinutes = register({
	id: "routing.catalogRefreshMinutes",
	type: "number",
	default: 30,
	validate: raw => {
		if (raw === undefined || raw === null) return;
		if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
			throw new Error("routing.catalogRefreshMinutes must be a non-negative finite number");
		}
	},
	ui: {
		tab: "model",
		group: "Capacity Routing",
		label: "Catalog Refresh Interval (Minutes)",
		description:
			"Background catalog discovery interval in minutes for main processes (0 disables the periodic timer).",
	},
});

export const cfgRoutingQualityOverrides = register({
	id: "routing.qualityOverrides",
	type: "record",
	default: EMPTY_QUALITY_OVERRIDES,
	validate: validateQualityOverrides,
});
