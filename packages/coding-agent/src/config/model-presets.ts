/**
 * Model presets: named snapshots of the role assignments (`modelRoles`),
 * thinking and service tiers, with an optional complete retry fallback policy.
 *
 * Presets persist to the global config (`modelPresets.<name>`); a project config
 * may also define presets, which are listed and applied but never copied into
 * the global file. Applying a preset writes roles the way the model hub does:
 * into the scope selected by `modelRoleStorage`, replacing `--model`/env runtime
 * role overrides like hub edits do. Roles still decided by another layer (a
 * `--config` overlay, a project config in global mode, or the global config in
 * project mode) are reported back instead of being silently kept.
 */
import type { Model } from "@oh-my-pi/pi-ai";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { AUTO_THINKING, type ConfiguredThinkingLevel, parseConfiguredThinkingLevel } from "@oh-my-pi/pi-tui/thinking";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { AgentSession } from "../session/agent-session";
import {
	cfgDefaultThinkingLevel,
	cfgRetryFallbackChains,
	cfgTierAdvisor,
	cfgTierAnthropic,
	cfgTierGoogle,
	cfgTierOpenai,
	cfgTierSubagent,
} from "../session/settings";
import { serviceTierSettingToTier } from "./service-tier";

/** Preset `serviceTiers` keys and the `tier.*` setting each one records, in apply order. */
const PRESET_SERVICE_TIER_SETTINGS = {
	openai: cfgTierOpenai,
	anthropic: cfgTierAnthropic,
	google: cfgTierGoogle,
	subagent: cfgTierSubagent,
	advisor: cfgTierAdvisor,
} as const;

type PresetServiceTierKey = keyof typeof PRESET_SERVICE_TIER_SETTINGS;

const PRESET_SERVICE_TIER_KEYS = Object.keys(PRESET_SERVICE_TIER_SETTINGS) as PresetServiceTierKey[];

function isPresetServiceTierKey(key: string): key is PresetServiceTierKey {
	return Object.hasOwn(PRESET_SERVICE_TIER_SETTINGS, key);
}
import {
	filterAvailableModelsByEnabledPatterns,
	pickDefaultAvailableModel,
	resolveModelRoleValue,
	resolveConfiguredModelPatterns,
} from "./model-resolver";
import { roleCandidatePool } from "./model-roles";
import type { ModelRegistry } from "./model-registry";
import {
	cfgActiveModelPreset,
	cfgEnabledModels,
	cfgModelPreset,
	cfgModelPresets,
	cfgModelRoles,
	cfgModelRoleStorage,
	modelPresetFallbackChainsError,
	type ModelPreset,
	type ModelPresetServiceTiers,
} from "./model-settings";
import {
	ModelPresetExecutionScope,
	boundModelPresetScope,
	getModelPresetExecutionScope,
	modelPresetExecutionSnapshot,
	parseModelPresetExecution,
	replaceModelPresetRoles,
	snapshotModelPresetRoles,
	unwrapModelPresetRegistry,
	updateModelPresetExecution,
	withGlobalModelEligibility,
	type ModelPresetExecution,
} from "./model-preset-execution";
import type { Settings, SettingProvenance } from "./settings";
import { cfgTaskAgentAccountPools, cfgTaskAgentModelOverrides } from "../task/settings";
import { getRetryFallbackChains } from "../session/retry-fallback-chains";

/** Preset names: a letter, then letters, digits, `-` or `_` (the model hub's role-name rule). */
const PRESET_NAME_PATTERN = /^[a-zA-Z][\w-]*$/;

export function isValidModelPresetName(name: string): boolean {
	return PRESET_NAME_PATTERN.test(name);
}

type PresetLookup = { kind: "found"; preset: ModelPreset } | { kind: "missing" } | { kind: "invalid"; reason: string };

/** Validate one raw `modelPresets` entry; hand-edited config can hold anything. */
function parseModelPreset(raw: unknown): ModelPreset | string {
	if (!isRecord(raw)) return "it is not a mapping";
	const roles = raw.modelRoles;
	if (!isRecord(roles)) return "`modelRoles` is missing or not a mapping";
	const modelRoles: Record<string, string> = {};
	for (const role of Object.keys(roles)) {
		const value = roles[role];
		if (typeof value !== "string" || value.trim() === "") return `role \`${role}\` is not a model selector`;
		modelRoles[role] = value;
	}
	const preset: ModelPreset = { modelRoles };
	const level = raw.defaultThinkingLevel;
	if (level !== undefined) {
		const thinking = typeof level === "string" ? parseConfiguredThinkingLevel(level) : undefined;
		if (thinking === undefined || !isDefaultThinkingLevel(thinking)) {
			return "`defaultThinkingLevel` is not a thinking level";
		}
		preset.defaultThinkingLevel = thinking;
	}
	const tiers = raw.serviceTiers;
	if (tiers !== undefined) {
		const parsed = parseServiceTiers(tiers);
		if (typeof parsed === "string") return parsed;
		preset.serviceTiers = parsed;
	}
	if (raw.execution !== undefined) {
		try {
			preset.execution = parseModelPresetExecution(raw.execution);
		} catch (error) {
			return errorMessage(error);
		}
		if (!modelRoles.default) return "`execution` requires an explicit default role";
		if (preset.execution.blockedRoles?.some(role => Object.hasOwn(modelRoles, role)))
			return "a blocked role is assigned a model";
	}
	if (raw.availability !== undefined) {
		if (
			!isRecord(raw.availability) ||
			raw.availability.status !== "unavailable" ||
			typeof raw.availability.reason !== "string" ||
			!raw.availability.reason.trim()
		)
			return "`availability` must contain unavailable status and a reason";
		preset.availability = { status: "unavailable", reason: raw.availability.reason };
	}
	if (raw.fallbackChains !== undefined) {
		const error = modelPresetFallbackChainsError(raw.fallbackChains);
		if (error) return error;
		preset.fallbackChains = raw.fallbackChains as NonNullable<ModelPreset["fallbackChains"]>;
	}
	return preset;
}

function parseServiceTiers(raw: unknown): ModelPresetServiceTiers | string {
	if (!isRecord(raw)) return "`serviceTiers` is not a mapping";
	const tiers: Record<string, unknown> = {};
	for (const key of Object.keys(raw)) {
		if (!isPresetServiceTierKey(key)) {
			return `\`serviceTiers.${key}\` is not one of ${PRESET_SERVICE_TIER_KEYS.join(", ")}`;
		}
		const setting = PRESET_SERVICE_TIER_SETTINGS[key];
		const value = raw[key];
		if (!setting.accepts(value)) {
			return `\`serviceTiers.${key}\` is not a valid \`${setting.id}\` value`;
		}
		tiers[key] = value;
	}
	return tiers as ModelPresetServiceTiers;
}

/** The recorded tier for `key`, or undefined when the preset leaves that setting alone. */
function presetServiceTier(tiers: ModelPresetServiceTiers, key: PresetServiceTierKey): string | undefined {
	return Object.hasOwn(tiers, key) ? tiers[key] : undefined;
}

/** The preset's recorded tier for `key`, unless its own execution sets that family: the execution tier wins. */
function recordedPresetServiceTier(preset: ModelPreset, key: PresetServiceTierKey): string | undefined {
	if (!preset.serviceTiers) return undefined;
	if (preset.execution?.serviceTiers && Object.hasOwn(preset.execution.serviceTiers, key)) return undefined;
	return presetServiceTier(preset.serviceTiers, key);
}

function isDefaultThinkingLevel(
	level: ConfiguredThinkingLevel,
): level is NonNullable<ModelPreset["defaultThinkingLevel"]> {
	return level === AUTO_THINKING || THINKING_EFFORTS.some(effort => effort === level);
}

/** Look a preset up whole from the highest layer owning its name — same-name entries never merge. */
export function getModelPreset(settings: Settings, name: string): PresetLookup {
	const owned = settings.getOwnedModelPreset(name);
	if (!owned) return { kind: "missing" };
	const parsed = parseModelPreset(owned.entry);
	return typeof parsed === "string" ? { kind: "invalid", reason: parsed } : { kind: "found", preset: parsed };
}

/** Saved preset names, sorted; names a `--config`/runtime `null` tombstone hides are left out. */
export function getModelPresetNames(settings: Settings): string[] {
	return Object.keys(cfgModelPresets.get(settings))
		.filter(name => settings.getOwnedModelPreset(name) !== undefined)
		.sort((a, b) => a.localeCompare(b));
}

/**
 * The explicitly selected preset while its effective roles/thinking/tiers match.
 * With no named selection, retain the legacy first-matching-name UI marker;
 * implicit matching alone never activates a preset fallback policy.
 */
export function findActiveModelPreset(settings: Settings): string | undefined {
	const selected = cfgActiveModelPreset.get(settings);
	const names = selected ? [selected] : getModelPresetNames(settings);
	return names.find(name => {
		const lookup = getModelPreset(settings, name);
		return lookup.kind === "found" && matchesModelPreset(settings, lookup.preset);
	});
}

/** Named-preset matching shared by the UI marker and effective fallback routing. */
export function matchesModelPreset(settings: Settings, preset: ModelPreset): boolean {
	const roles = settings.getModelRoles();
	const roleIds = Object.keys(roles).filter(role => roles[role]);
	if (preset.availability) return false;
	const execution = getModelPresetExecutionScope(settings)?.execution;
	if (
		canonicalProfile(withGlobalModelEligibility(settings, preset.execution, preset.modelRoles)) !==
		canonicalProfile(execution)
	)
		return false;
	const { modelRoles, defaultThinkingLevel, serviceTiers } = preset;
	if (defaultThinkingLevel !== undefined && defaultThinkingLevel !== cfgDefaultThinkingLevel.get(settings))
		return false;
	if (serviceTiers) {
		for (const key of PRESET_SERVICE_TIER_KEYS) {
			const tier = recordedPresetServiceTier(preset, key);
			if (tier !== undefined && tier !== PRESET_SERVICE_TIER_SETTINGS[key].get(settings)) return false;
		}
	}
	const presetIds = Object.keys(modelRoles);
	return (
		presetIds.length === roleIds.length &&
		presetIds.every(role => Object.hasOwn(roles, role) && roles[role] === modelRoles[role])
	);
}

/**
 * Save effective roles, thinking, tiers and any active preset policy as `name`.
 * Only this entry and the selected name are written globally; project presets
 * are never copied into the global file.
 *
 * @throws Error when `name` is not a valid preset name.
 */
export function saveModelPreset(settings: Settings, name: string): ModelPreset {
	if (!isValidModelPresetName(name)) {
		throw new Error(`Invalid preset name "${name}": use a letter, then letters, digits, - or _`);
	}
	const modelRoles: Record<string, string> = {};
	for (const [role, selector] of Object.entries(settings.getModelRoles())) {
		if (selector) modelRoles[role] = selector;
	}
	const serviceTiers: Record<string, string> = {};
	const fallbackChains = settings.getRetryFallbackPolicy();
	for (const key of PRESET_SERVICE_TIER_KEYS) serviceTiers[key] = PRESET_SERVICE_TIER_SETTINGS[key].get(settings);
	const preset: ModelPreset = {
		modelRoles,
		defaultThinkingLevel: cfgDefaultThinkingLevel.get(settings),
		serviceTiers: serviceTiers as ModelPresetServiceTiers,
	};
	const execution = getModelPresetExecutionScope(settings)?.execution;
	if (execution) preset.execution = execution;
	if (fallbackChains !== undefined) preset.fallbackChains = structuredClone(fallbackChains);
	cfgModelPresets.setEntry(settings, name, preset);
	cfgActiveModelPreset.set(settings, name);
	cfgActiveModelPreset.override(settings, name);
	return preset;
}

export type ModelPresetDeleteResult = "deleted" | "missing" | "project";

/**
 * Delete `name` from the global config. A preset only a project (or `--config`)
 * file defines is reported as `project`: it has to be removed from that file.
 * The same applies when another layer defines the same name: the global entry is
 * removed but the preset keeps listing, so `project` is reported instead of a
 * false `deleted`.
 */
export function deleteModelPreset(settings: Settings, name: string): ModelPresetDeleteResult {
	const global = settings.getGlobalSettings().modelPresets;
	if (isRecord(global) && Object.hasOwn(global, name)) {
		cfgModelPresets.setEntry(settings, name, undefined);
		return settings.getOwnedModelPreset(name) ? "project" : "deleted";
	}
	return settings.getOwnedModelPreset(name) ? "project" : "missing";
}

/**
 * Layer above global config that still defines preset `name`, if any — so a
 * global save can warn that the just-saved entry is shadowed and won't apply.
 */
export function modelPresetShadowOwner(
	settings: Settings,
	name: string,
): "runtime" | "overlay" | "project" | undefined {
	const owned = settings.getOwnedModelPreset(name);
	return owned && owned.source !== "global" ? owned.source : undefined;
}

const SOURCE_LABELS: Record<SettingProvenance, string> = {
	env: "environment",
	runtime: "command line",
	overlay: "--config file",
	project: "project config",
	global: "global config",
	default: "default",
};

/** Status line after saving `name`, naming the higher layer whose same-name preset still wins, if any. */
export function modelPresetSavedMessage(settings: Settings, name: string): string {
	const owner = modelPresetShadowOwner(settings, name);
	if (owner === undefined) return `Saved model preset "${name}"`;
	return `Saved model preset "${name}" to the global config, but the ${SOURCE_LABELS[owner]} still defines a preset of the same name, which takes precedence`;
}

/** Serialize default-role mutations with the model hub's assign/unassign paths. */
let modelRoleMutationTail: Promise<void> = Promise.resolve();
export async function acquireModelRoleMutation(): Promise<() => void> {
	const previous = modelRoleMutationTail;
	const { promise, resolve } = Promise.withResolvers<void>();
	modelRoleMutationTail = previous.then(() => promise);
	await previous;
	return resolve;
}

/** A role whose effective assignment differs from the preset after applying it. */
export interface ModelPresetShadowedRole {
	role: string;
	/** The preset's selector, or undefined when the preset leaves the role unset. */
	expected: string | undefined;
	/** The effective selector that won instead. */
	actual: string | undefined;
	source: SettingProvenance;
}

/** The preset's `defaultThinkingLevel` when a layer above global config still decides the setting. */
export interface ModelPresetShadowedThinking {
	expected: NonNullable<ModelPreset["defaultThinkingLevel"]>;
	/** The effective setting that won instead; the live session still uses `expected`. */
	actual: ModelPreset["defaultThinkingLevel"];
	source: SettingProvenance;
}

/** A `tier.*` setting the preset records when a layer above global config still decides it. */
export interface ModelPresetShadowedServiceTier {
	/** The setting id, e.g. `tier.openai`. */
	setting: string;
	expected: string;
	/** The effective value that won instead; for a model family the live session still uses `expected`. */
	actual: string;
	source: SettingProvenance;
}

export type ModelPresetSwitchResult =
	| {
			kind: "switched";
			model: Model;
			thinkingLevel: ConfiguredThinkingLevel | undefined;
			execution?: ModelPresetExecution;
			/** Roles another layer still decides; empty on a clean switch. */
			shadowed: ModelPresetShadowedRole[];
			/** Set when another layer still decides `defaultThinkingLevel`, so it returns on reload. */
			shadowedThinking: ModelPresetShadowedThinking | undefined;
			/** Recorded `tier.*` settings another layer still decides; empty on a clean switch. */
			shadowedServiceTiers: ModelPresetShadowedServiceTier[];
	  }
	| { kind: "missing" }
	| { kind: "invalid"; reason: string }
	/** Nothing was written: the preset's default model cannot be used right now. */
	| { kind: "unavailable"; reason: string }
	/** Roles were written but the live model could not be switched. */
	| { kind: "failed"; reason: string; shadowed: ModelPresetShadowedRole[] };

export type ModelPresetSession = Pick<
	AgentSession,
	"setModel" | "setThinkingLevel" | "setServiceTierFamily" | "getAvailableModels" | "scopedModels" | "modelRegistry"
> &
	Partial<
		Pick<
			AgentSession,
			"setModelPresetExecution" | "modelPresetExecution" | "model" | "thinkingLevel" | "serviceTierByFamily"
		>
	>;

function presetCandidates(settings: Settings, session: ModelPresetSession, preset: ModelPreset): Model[] {
	const target = unwrapModelPresetRegistry(session.modelRegistry);
	const execution = withGlobalModelEligibility(settings, preset.execution, preset.modelRoles);
	const scope = execution ? boundModelPresetScope(settings, execution) : undefined;
	const scoped = session.scopedModels.map(entry => entry.model);
	if (scoped.length > 0 && !getModelPresetExecutionScope(settings)?.active) {
		return scope ? scoped.filter(model => scope.allowsModel(model)) : scoped;
	}
	const available = target.getAvailable();
	const all = scope ? available.filter(model => scope.allowsModel(model)) : available;
	const patterns = cfgEnabledModels.get(settings);
	return patterns && patterns.length > 0
		? filterAvailableModelsByEnabledPatterns(all, patterns, settings, scope ?? new ModelPresetExecutionScope())
		: all;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * First authed model for a preset with no `default`, mirroring startup's automatic pick. The pick is
 * omp's own, so it keeps to the preset's policy and skips the operator's hand-picked admissions.
 */
function pickAutomaticDefault(
	settings: Settings,
	registry: ModelRegistry,
	candidates: Model[],
	preset: ModelPreset,
): Model | undefined {
	const execution = withGlobalModelEligibility(settings, preset.execution);
	const policy = execution ? boundModelPresetScope(settings, execution) : undefined;
	return pickDefaultAvailableModel(
		candidates.filter(
			candidate => registry.hasConfiguredAuth(candidate) && (!policy || policy.allowsAutomaticModel(candidate)),
		),
		provider => registry.hasConcreteAuth(provider),
	);
}

/**
 * Where `default` lands once the preset is written: its model and thinking selector.
 * Without an explicit `:level` on the selector, the preset's own `defaultThinkingLevel`
 * applies even when a higher layer still decides the setting — the switch is for this
 * session; the shadowing layer is reported separately.
 */
function resolveLiveDefault(
	settings: Settings,
	registry: ModelRegistry,
	candidates: Model[],
	preset: ModelPreset,
): { model: Model; thinkingLevel: ConfiguredThinkingLevel | undefined } | string {
	const roleValue = settings.getModelRole("default");
	const fallbackLevel =
		preset.defaultThinkingLevel ?? parseConfiguredThinkingLevel(cfgDefaultThinkingLevel.get(settings));
	if (!roleValue) {
		const model = pickAutomaticDefault(settings, registry, candidates, preset);
		return model ? { model, thinkingLevel: fallbackLevel } : "no model with configured credentials is available";
	}
	const resolved = resolveModelRoleValue(roleValue, candidates, {
		settings,
		role: "default",
		eligibilityScope: boundModelPresetScope(
			settings,
			withGlobalModelEligibility(settings, preset.execution, preset.modelRoles),
		),
	});
	if (!resolved.model) return `default model \`${roleValue}\` is not available`;
	if (!registry.hasConfiguredAuth(resolved.model)) {
		return `no credentials for ${resolved.model.provider}/${resolved.model.id}`;
	}
	return {
		model: resolved.model,
		thinkingLevel: resolved.explicitThinkingLevel ? resolved.thinkingLevel : fallbackLevel,
	};
}

/**
 * Write the preset's roles into the model hub's storage scope, clearing roles it leaves out,
 * then the thinking level and `tier.*` settings it records into the global config.
 */
export function writePresetRoles(settings: Settings, preset: ModelPreset): void {
	writePresetRoleAssignments(settings, preset);
	writePresetDefaults(settings, preset);
}

function writePresetRoleAssignments(settings: Settings, preset: ModelPreset): void {
	const project = cfgModelRoleStorage.get(settings) === "project";
	const roles = new Set([...Object.keys(settings.getModelRoles()), ...Object.keys(preset.modelRoles)]);
	if (project) {
		for (const role of roles) {
			const value = Object.hasOwn(preset.modelRoles, role) ? preset.modelRoles[role] : undefined;
			if (value !== undefined) settings.setProjectModelRole(role, value);
			else if (settings.getProjectModelRole(role) || settings.getModelRoleProvenance(role) === "runtime") {
				settings.clearProjectModelRole(role);
			}
		}
	} else {
		for (const role of roles) {
			if (Object.hasOwn(preset.modelRoles, role)) {
				settings.setModelRole(role, preset.modelRoles[role]);
				continue;
			}
			// Skip roles neither the global layer nor a runtime override owns:
			// deleting them would dirty the save queue without changing anything.
			if (settings.getGlobalModelRole(role) === undefined && settings.getModelRoleProvenance(role) !== "runtime") {
				continue;
			}
			settings.setModelRole(role, undefined);
		}
		if (preset.execution?.fallbackChains !== undefined) {
			cfgRetryFallbackChains.set(settings, structuredClone(preset.execution.fallbackChains));
		}
	}
}

/** The thinking level and the `tier.*` settings the preset records; families its execution sets stay the user's. */
function writePresetDefaults(settings: Settings, preset: ModelPreset): void {
	if (preset.defaultThinkingLevel !== undefined) {
		cfgDefaultThinkingLevel.set(settings, preset.defaultThinkingLevel);
	}
	for (const key of PRESET_SERVICE_TIER_KEYS) {
		const tier = recordedPresetServiceTier(preset, key);
		// `parseServiceTiers` checked the value against this setting's enum.
		if (tier !== undefined) PRESET_SERVICE_TIER_SETTINGS[key].set(settings, tier as never);
	}
}

/**
 * Synchronize unpinned session settings with the active `modelPreset` from disk
 * so live sessions and their subagents pick up preset switches immediately.
 */
export function syncSettingsModelPresetFromConfig(settings: Settings): boolean {
	const scope = getModelPresetExecutionScope(settings);
	if (scope?.pinned) return false;
	const selectedPreset = cfgModelPreset.get(settings);
	if (!selectedPreset) return false;
	const lookup = getModelPreset(settings, selectedPreset);
	if (lookup.kind !== "found" || lookup.preset.availability) return false;
	if (lookup.preset.execution) replaceModelPresetRoles(settings, lookup.preset.modelRoles);
	else cfgModelRoles.override(settings, { ...lookup.preset.modelRoles });
	if (lookup.preset.defaultThinkingLevel !== undefined) {
		cfgDefaultThinkingLevel.override(settings, lookup.preset.defaultThinkingLevel);
	}
	updateModelPresetExecution(settings, lookup.preset.execution ?? null, {
		pinned: false,
		presetName: selectedPreset,
		declaredRoles: lookup.preset.modelRoles,
	});
	return true;
}

function shadowedRoles(settings: Settings, preset: ModelPreset): ModelPresetShadowedRole[] {
	const effective = settings.getModelRoles();
	const roles = new Set([...Object.keys(effective), ...Object.keys(preset.modelRoles)]);
	const shadowed: ModelPresetShadowedRole[] = [];
	for (const role of [...roles].sort((a, b) => a.localeCompare(b))) {
		const expected = Object.hasOwn(preset.modelRoles, role) ? preset.modelRoles[role] : undefined;
		const actual = Object.hasOwn(effective, role) ? effective[role] || undefined : undefined;
		if (expected !== actual) {
			shadowed.push({ role, expected, actual, source: settings.getModelRoleProvenance(role) });
		}
	}
	return shadowed;
}

function shadowedThinking(settings: Settings, preset: ModelPreset): ModelPresetShadowedThinking | undefined {
	const expected = preset.defaultThinkingLevel;
	if (expected === undefined) return undefined;
	const actual = cfgDefaultThinkingLevel.get(settings);
	if (actual === expected) return undefined;
	return { expected, actual, source: cfgDefaultThinkingLevel.provenance(settings) };
}

function shadowedServiceTiers(settings: Settings, preset: ModelPreset): ModelPresetShadowedServiceTier[] {
	const shadowed: ModelPresetShadowedServiceTier[] = [];
	for (const key of PRESET_SERVICE_TIER_KEYS) {
		const expected = recordedPresetServiceTier(preset, key);
		if (expected === undefined) continue;
		const setting = PRESET_SERVICE_TIER_SETTINGS[key];
		const actual = setting.get(settings);
		if (actual !== expected)
			shadowed.push({ setting: setting.id, expected, actual, source: setting.provenance(settings) });
	}
	return shadowed;
}

/**
 * Apply preset `name`: persist its roles, thinking level and service tiers, then
 * switch the live session to the resulting default model, thinking level and
 * per-family tiers.
 *
 * The preset's own default is checked before anything is written, so a preset
 * whose model is gone leaves settings untouched. A live switch that still fails
 * afterwards is reported as `failed`, never as a completed switch.
 */
export async function applyModelPreset(
	settings: Settings,
	session: ModelPresetSession,
	name: string,
): Promise<ModelPresetSwitchResult> {
	const release = await acquireModelRoleMutation();
	try {
		return await applyModelPresetLocked(settings, session, name);
	} finally {
		release();
	}
}

/** Shared admission; SDK startup can validate only its requested role, while switches validate the whole preset. */
export function validateModelPresetExecution(
	settings: Settings,
	registry: ModelRegistry,
	preset: ModelPreset,
	requestedRole?: string,
): string | undefined {
	const execution = withGlobalModelEligibility(settings, preset.execution, preset.modelRoles);
	if (!execution) return undefined;
	if (preset.availability) return preset.availability.reason;
	const target = unwrapModelPresetRegistry(registry);
	const scope = boundModelPresetScope(settings, execution);
	// Declared fallback chains are automatic failover: the policy's own contract, without hand-picked admissions.
	const fallbackScope = new ModelPresetExecutionScope(execution);
	if (requestedRole !== undefined) {
		try {
			scope.assertRole(requestedRole);
		} catch (error) {
			return `role ${requestedRole}: ${errorMessage(error)}`;
		}
	}
	const roleLookup = { getModelRole: (id: string) => preset.modelRoles[id] };
	const validateSelector = (
		selector: string,
		role: string,
		eligibilityScope: ModelPresetExecutionScope = scope,
	): string | undefined => {
		const resolved = resolveModelRoleValue(selector, roleCandidatePool(role, settings, target), {
			settings,
			roleLookup,
			role,
			eligibilityScope,
		});
		if (!resolved.model) return `role ${role}: ${resolved.warning ?? `model ${selector} is not available`}`;
		try {
			eligibilityScope.tier(resolved.model);
			eligibilityScope.assertSelection(
				resolved.model,
				resolved.explicitThinkingLevel
					? resolved.thinkingLevel
					: (preset.defaultThinkingLevel ?? parseConfiguredThinkingLevel(cfgDefaultThinkingLevel.get(settings))),
				role,
			);
		} catch (error) {
			return `role ${role}: ${errorMessage(error)}`;
		}
		if (!target.hasConfiguredAuth(resolved.model)) return `role ${role}: no credentials for ${selector}`;
		return undefined;
	};
	for (const [role, selector] of Object.entries(preset.modelRoles)) {
		if (requestedRole !== undefined && role !== requestedRole) continue;
		if (execution.unavailableRoles?.[role]) continue;
		const patterns = execution.policy.aaIntelligence
			? resolveConfiguredModelPatterns(selector, roleLookup)
			: [selector];
		if (patterns.length === 0) return `role ${role}: empty model selection`;
		for (const pattern of patterns) {
			const error = validateSelector(pattern, role);
			if (error) return error;
		}
	}
	// Only a preset's own chains are a declared contract. The global AA contract (a preset without an
	// execution, or a session/subagent capture of that scope) carries the user's retry chains: those
	// stay best-effort targets that dispatch skips when unqualified, unresolvable or credential-less,
	// never a reason to refuse the preset.
	if (execution.policy.aaIntelligence && preset.execution?.origin !== "global") {
		for (const [key, selectors] of Object.entries(preset.execution?.fallbackChains ?? {})) {
			const role = key === requestedRole || Object.hasOwn(preset.modelRoles, key) ? key : "default";
			if (requestedRole !== undefined && role !== requestedRole) continue;
			if (execution.unavailableRoles?.[role]) continue;
			for (const selector of selectors) {
				const error = validateSelector(selector, role, fallbackScope);
				if (error) return `fallback ${key}: ${error}`;
			}
		}
	}
	return undefined;
}

/** Outcome of admitting a starting or resumed session's selection under the active preset scope. */
export interface ModelPresetSessionAdmission {
	model: Model;
	thinkingLevel: ConfiguredThinkingLevel | undefined;
	/** False only when nothing in the role's chain is admitted; requests are then refused per turn, never at start. */
	admitted: boolean;
	/** One line for the user when the selection changed or stays refused; undefined when admitted as is. */
	notice?: string;
}

const ADMISSION_EFFORTS: readonly string[] = ["off", ...THINKING_EFFORTS];

/** Closest admitted effort to `requested`, preferring the stronger side; the strongest admitted one without a request. */
function nearestAdmittedEffort(
	requested: ConfiguredThinkingLevel | undefined,
	allowed: readonly string[],
): ConfiguredThinkingLevel | undefined {
	const ranked = ADMISSION_EFFORTS.filter(effort => allowed.includes(effort));
	if (ranked.length === 0) return undefined;
	const index = requested === undefined ? -1 : ADMISSION_EFFORTS.indexOf(requested);
	if (index < 0) return ranked[ranked.length - 1] as ConfiguredThinkingLevel;
	const stronger = ranked.find(effort => ADMISSION_EFFORTS.indexOf(effort) >= index);
	return (stronger ?? ranked[ranked.length - 1]) as ConfiguredThinkingLevel;
}

/**
 * Admit the model and effort a session starts or resumes with. A selection the
 * scope refuses never ends the process: the same model at the nearest admitted
 * effort (stronger first) comes next, then the role's own selector, the
 * preset's declared fallbacks and the user's retry chain for that role, in
 * order. Only the role the session runs is checked, against its own kind.
 */
export function admitModelPresetSessionSelection(
	settings: Settings,
	registry: ModelRegistry,
	scope: ModelPresetExecutionScope,
	role: string,
	model: Model,
	thinkingLevel: ConfiguredThinkingLevel | undefined,
): ModelPresetSessionAdmission {
	const refusal = (target: Model, level: ConfiguredThinkingLevel | undefined): string | undefined => {
		try {
			scope.assertSelection(target, level, role);
			return undefined;
		} catch (error) {
			return errorMessage(error);
		}
	};
	const reason = refusal(model, thinkingLevel);
	if (reason === undefined) return { model, thinkingLevel, admitted: true };
	const efforts = (target: Model): readonly string[] => {
		try {
			return scope.allowedEfforts(target, role) ?? [];
		} catch {
			return [];
		}
	};
	const admitAt = (
		target: Model,
		level: ConfiguredThinkingLevel | undefined,
	): ConfiguredThinkingLevel | undefined | false => {
		if (refusal(target, level) === undefined) return level;
		const nearest = nearestAdmittedEffort(level, efforts(target));
		return nearest !== undefined && refusal(target, nearest) === undefined ? nearest : false;
	};
	const label = (target: Model, level: ConfiguredThinkingLevel | undefined) =>
		`${target.provider}/${target.id}${level ? `:${level}` : ""}`;
	const sameModel = admitAt(model, thinkingLevel);
	if (sameModel !== false)
		return {
			model,
			thinkingLevel: sameModel,
			admitted: true,
			notice: `Model preset admission: ${reason}; continuing on ${label(model, sameModel)}`,
		};
	const target = unwrapModelPresetRegistry(registry);
	const pool = roleCandidatePool(role, settings, target);
	const configured = settings.getModelRole(role);
	const own = new Set(configured ? resolveConfiguredModelPatterns(configured, settings) : []);
	const selectors = [
		...own,
		...(scope.execution?.fallbackChains?.[role] ?? []),
		...(getRetryFallbackChains(settings)[role] ?? []),
	];
	const seen = new Set<string>();
	for (const selector of selectors) {
		if (seen.has(selector)) continue;
		seen.add(selector);
		const resolved = resolveModelRoleValue(selector, pool, { settings, role, eligibilityScope: scope });
		if (!resolved.model || !target.hasConfiguredAuth(resolved.model)) continue;
		// The role's own selector may be a hand-picked model; fallback entries are omp's pick and keep to the policy.
		if (!own.has(selector) && !scope.allowsAutomaticModel(resolved.model, role)) continue;
		const level = admitAt(resolved.model, resolved.explicitThinkingLevel ? resolved.thinkingLevel : thinkingLevel);
		if (level === false) continue;
		return {
			model: resolved.model,
			thinkingLevel: level,
			admitted: true,
			notice: `Model preset admission: ${reason}; switched role ${role} to ${label(resolved.model, level)}`,
		};
	}
	return {
		model,
		thinkingLevel,
		admitted: false,
		notice: `Model preset admission: ${reason}; no admitted model for role ${role}, so requests are refused until the preset admits one (/model or /preset to change)`,
	};
}

async function applyModelPresetLocked(
	settings: Settings,
	session: ModelPresetSession,
	name: string,
): Promise<ModelPresetSwitchResult> {
	const lookup = getModelPreset(settings, name);
	if (lookup.kind !== "found") return lookup;
	const { preset } = lookup;
	if (preset.availability) return { kind: "unavailable", reason: preset.availability.reason };
	const execution = withGlobalModelEligibility(settings, preset.execution, preset.modelRoles);
	const targetRegistry = unwrapModelPresetRegistry(session.modelRegistry);
	if (execution) {
		if (!session.setModelPresetExecution)
			return { kind: "unavailable", reason: "host cannot apply a captured execution policy" };
		const unavailable = validateModelPresetExecution(settings, targetRegistry, preset);
		if (unavailable) return { kind: "unavailable", reason: unavailable };
	}
	const candidates = presetCandidates(settings, session, preset);

	const presetDefault = Object.hasOwn(preset.modelRoles, "default") ? preset.modelRoles.default : undefined;
	if (presetDefault) {
		// Resolve against the preset's own roles overlaid on the current ones:
		// a default written as an alias (`@slow`) must see the state the write
		// produces, not the current roles.
		const roleLookup = {
			getModelRole: (role: string) =>
				Object.hasOwn(preset.modelRoles, role) ? preset.modelRoles[role] : settings.getModelRole(role),
		};
		const resolved = resolveModelRoleValue(presetDefault, candidates, {
			settings,
			roleLookup,
			role: "default",
			eligibilityScope: boundModelPresetScope(settings, execution),
		});
		if (!resolved.model)
			return { kind: "unavailable", reason: `default model \`${presetDefault}\` is not available` };
		if (!targetRegistry.hasConfiguredAuth(resolved.model)) {
			return {
				kind: "unavailable",
				reason: `no credentials for ${resolved.model.provider}/${resolved.model.id}`,
			};
		}
	} else if (!pickAutomaticDefault(settings, targetRegistry, candidates, preset)) {
		// No `default` to apply and nothing to fall back to: refuse before writing.
		return { kind: "unavailable", reason: "no model with configured credentials is available" };
	}

	if (getModelPresetExecutionScope(settings)?.active) cfgDefaultThinkingLevel.clearOverride(settings);
	writePresetRoleAssignments(settings, preset);
	if (preset.execution) replaceModelPresetRoles(settings, preset.modelRoles);
	else cfgModelRoles.clearOverride(settings);
	const shadowed = shadowedRoles(settings, preset);

	const live = resolveLiveDefault(settings, targetRegistry, candidates, preset);
	if (typeof live === "string") return { kind: "failed", reason: live, shadowed };
	const previousExecution = session.modelPresetExecution;
	session.setModelPresetExecution?.(execution);
	// The live tiers under the incoming scope, before the preset's own family tiers: restoring them
	// before the scope swap back hands the outgoing policy the user's tiers it saved, not the preset's.
	const swappedTiers = { ...session.serviceTierByFamily };
	try {
		// The `tier.*` listeners follow the write a microtask later and never fire while a higher
		// layer still decides the value; the live session takes the preset's family tiers now,
		// like its thinking level. Subagent and advisor tiers are read at spawn. A family the
		// incoming execution owns keeps the execution's tier, which the scope switch already applied.
		for (const family of ["openai", "anthropic", "google"] as const) {
			const tier = recordedPresetServiceTier(preset, family);
			if (tier !== undefined) session.setServiceTierFamily(family, serviceTierSettingToTier(tier));
		}
		await session.setModel(live.model, "default", { persist: false });
	} catch (error) {
		// Families the preset sets are never owned by the incoming execution, so this cannot throw.
		for (const family of ["openai", "anthropic", "google"] as const) {
			if (recordedPresetServiceTier(preset, family) !== undefined)
				session.setServiceTierFamily(family, swappedTiers[family]);
		}
		session.setModelPresetExecution?.(previousExecution);
		return { kind: "failed", reason: errorMessage(error), shadowed };
	}
	writePresetDefaults(settings, preset);
	const thinkingShadow = shadowedThinking(settings, preset);
	const tierShadows = shadowedServiceTiers(settings, preset);
	// setModel re-applies the model's default or keeps the current level; the preset decides instead.
	// `:inherit` means "no explicit level": leave what setModel applied rather than clearing the session level.
	if (live.thinkingLevel !== undefined && live.thinkingLevel !== ThinkingLevel.Inherit) {
		session.setThinkingLevel(live.thinkingLevel);
	}
	cfgModelPreset.set(settings, name);
	const activeScope = getModelPresetExecutionScope(settings);
	if (activeScope) {
		activeScope.pinned = false;
		activeScope.presetName = name;
	}
	cfgActiveModelPreset.set(settings, name);
	cfgActiveModelPreset.override(settings, name);
	return {
		kind: "switched",
		model: live.model,
		thinkingLevel: live.thinkingLevel,
		execution: session.modelPresetExecution,
		shadowed,
		shadowedThinking: thinkingShadow,
		shadowedServiceTiers: tierShadows,
	};
}

function describeRoleValue(value: string | undefined): string {
	return value ?? "(unset)";
}

/** One line per role (then the thinking level and service tiers) the preset could not set, for status output. */
export function describeShadowedRoles(
	shadowed: readonly ModelPresetShadowedRole[],
	thinking?: ModelPresetShadowedThinking,
	tiers: readonly ModelPresetShadowedServiceTier[] = [],
): string[] {
	const lines = shadowed.map(
		entry =>
			`${entry.role}: ${describeRoleValue(entry.actual)} from ${SOURCE_LABELS[entry.source]} (preset: ${describeRoleValue(entry.expected)})`,
	);
	if (thinking) {
		lines.push(
			`defaultThinkingLevel: ${describeRoleValue(thinking.actual)} from ${SOURCE_LABELS[thinking.source]} (preset: ${thinking.expected})`,
		);
	}
	for (const tier of tiers) {
		lines.push(`${tier.setting}: ${tier.actual} from ${SOURCE_LABELS[tier.source]} (preset: ${tier.expected})`);
	}
	return lines;
}

/** True when the switch applied the whole preset: switched, with no role, thinking level or tier still decided elsewhere. */
export function isCleanModelPresetSwitch(result: ModelPresetSwitchResult): boolean {
	return (
		result.kind === "switched" &&
		result.shadowed.length === 0 &&
		result.shadowedThinking === undefined &&
		result.shadowedServiceTiers.length === 0
	);
}

/** Short summary of a switch outcome for status lines and command output. */
export function formatModelPresetSwitch(name: string, result: ModelPresetSwitchResult): string {
	switch (result.kind) {
		case "missing":
			return `Preset not found: ${name}`;
		case "invalid":
			return `Preset "${name}" is malformed: ${result.reason}`;
		case "unavailable":
			return `Preset "${name}" not applied: ${result.reason}`;
		case "failed":
			return `Preset "${name}" roles saved, but the model was not switched: ${result.reason}`;
		case "switched": {
			const thinking = result.thinkingLevel ? ` · ${result.thinkingLevel}` : "";
			const policy = result.execution
				? `; ${result.execution.policy.allowedModels ? `exact policy (${result.execution.policy.allowedModels.length} models)` : "exact AA policy"}, tiers ${JSON.stringify(result.execution.serviceTiers ?? {})}`
				: "";
			const model = `${result.model.provider}/${result.model.id}${thinking}${policy}`;
			const elsewhere = describeShadowedRoles(result.shadowed, result.shadowedThinking, result.shadowedServiceTiers);
			if (elsewhere.length === 0) return `Switched to preset "${name}" (${model})`;
			return `Switched to preset "${name}" (${model}); still set elsewhere: ${elsewhere.join("; ")}`;
		}
	}
}

function canonicalProfile(value: unknown): string {
	return JSON.stringify(value ?? null, (_key, item) =>
		item && typeof item === "object" && !Array.isArray(item)
			? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
			: item,
	);
}

/** Machine-readable effective profile shared by the TUI and ACP command. */
export function modelPresetReadback(settings: Settings, session: ModelPresetSession): string {
	return JSON.stringify(
		{
			active: findActiveModelPreset(settings) ?? null,
			defaultForNewSessions: cfgModelPreset.get(settings) ?? null,
			model: session.model ? `${session.model.provider}/${session.model.id}` : null,
			thinkingLevel: session.thinkingLevel,
			defaultThinkingLevel: cfgDefaultThinkingLevel.get(settings),
			...modelPresetExecutionSnapshot(settings),
			modelRoles: snapshotModelPresetRoles(settings),
			serviceTiers: session.serviceTierByFamily ?? {},
			agentModelOverrides: cfgTaskAgentModelOverrides.get(settings),
			agentAccountPools: cfgTaskAgentAccountPools.get(settings),
			fallbackChains: getRetryFallbackChains(settings),
		},
		null,
		2,
	);
}
