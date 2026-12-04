import type { Model, ServiceTier, ServiceTierByFamily } from "@oh-my-pi/pi-ai";
import { resolvedApiKeyBearer, type ApiKeyResolution, type ApiKeyResolver } from "@oh-my-pi/pi-ai/auth-retry";
import { ConfigurationError } from "@oh-my-pi/pi-ai/error";
import { realizesPriorityServiceTier, serviceTierFamily, shouldSendServiceTier } from "@oh-my-pi/pi-ai/types";
import { isRecord } from "@oh-my-pi/pi-utils";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { Effort, THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { AUTO_THINKING, type ConfiguredThinkingLevel } from "@oh-my-pi/pi-tui/thinking";
import {
	ModelEligibilityIndex,
	parseModelEligibilityPolicy,
	type ModelEligibilityEffort,
	type ModelEligibilityPolicy,
	type ModelEligibilitySpecialist,
	type ModelPresetEffortMetrics,
	type ModelPresetRequestDescriptor,
} from "../routing/model-eligibility";
export type { ModelPresetEffortMetrics, ModelPresetRequestDescriptor } from "../routing/model-eligibility";
import { type ApiKeyResolverModel, type ApiKeyResolverOptions, createApiKeyResolver } from "./api-key-resolver";
import type { ModelRegistry } from "./model-registry";
import { cfgModelAAEligibility, cfgModelPresetManualModels, cfgModelRoles } from "./model-settings";
import type { Settings } from "./settings";
import { isServiceTierForFamily } from "./service-tier";
import type { SessionManager } from "../session/session-manager";
import { cfgRetryFallbackChains } from "../session/settings";
import type {
	ServiceTierOpenAISettingValue,
	ServiceTierAnthropicSettingValue,
	ServiceTierGoogleSettingValue,
} from "./service-tier";

// Local integration marker: model-preset-execution-policy
export interface ModelPresetTierSettings {
	openai?: ServiceTierOpenAISettingValue;
	anthropic?: ServiceTierAnthropicSettingValue;
	google?: ServiceTierGoogleSettingValue;
	devin?: ServiceTierOpenAISettingValue;
}
export interface ModelPresetThinkingPolicy {
	mode: "fixed" | "auto";
	autoMinEffort?: Effort;
	autoMaxEffort?: Effort;
	objective?: "quality" | "balanced" | "speed";
}
export interface ModelPresetExecution {
	/**
	 * Set only on the global AA contract (`modelAAEligibility` without a preset execution) and kept
	 * through its captures (session journal, subagent inheritance, saved preset). Its `fallbackChains`
	 * mirror the user's retry settings: best-effort targets, not a declared "default X, fallback Y".
	 */
	origin?: "global";
	policy: {
		/** Absent only for an AA-only global scope: inventory identity stays unfiltered. */
		allowedModels?: string[];
		allowedProviders?: string[];
		freeOnly?: boolean;
		vettedFreeModels?: string[];
		aaIntelligence?: ModelEligibilityPolicy;
		/** Chat requests must use a provenance-bearing stored OAuth credential. */
		authKind?: "oauth";
	};
	fallbackChains?: Record<string, string[]>;
	serviceTiers?: ModelPresetTierSettings;
	agentServiceTiers?: Record<string, ModelPresetTierSettings>;
	blockedRoles?: string[];
	thinking?: ModelPresetThinkingPolicy;
	/** Explicitly unavailable optional roles retain their requested selector but never dispatch. */
	unavailableRoles?: Record<string, string>;
}

const exactSelector = (value: unknown): value is string =>
	typeof value === "string" && /^[\w.-]+\/[^\s*]+$/.test(value);
/** Policy identity of a fallback entry: itself when listed, else without its effort suffix. */
const fallbackIdentity = (selector: string, allowedModels: readonly string[] | undefined): string =>
	allowedModels?.includes(selector)
		? selector
		: selector.replace(/:(?:off|minimal|low|medium|high|xhigh|max|auto|inherit)$/, "");
function mapping(value: unknown, label: string): Record<string, unknown> {
	if (!isRecord(value)) throw new Error(`${label} must be a mapping`);
	return value;
}
function keys(value: Record<string, unknown>, allowed: string[], label: string): void {
	for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new Error(`Unknown ${label}.${key}`);
}
function selectors(value: unknown, label: string): string[] {
	if (!Array.isArray(value) || value.length > 512 || !value.every(exactSelector))
		throw new Error(`${label} requires at most 512 exact provider/model selectors`);
	return [...new Set(value)];
}
function tiers(value: unknown): ModelPresetTierSettings {
	const map = mapping(value, "serviceTiers");
	keys(map, ["openai", "anthropic", "google"], "serviceTiers");
	for (const [family, tier] of Object.entries(map)) {
		if (tier !== "none" && !isServiceTierForFamily(family, tier))
			throw new Error(`Unsupported ${family} service tier: ${String(tier)}`);
	}
	return { ...map } as ModelPresetTierSettings;
}

/** Parse hand-edited profiles fail-closed; no wildcard, pricing or country inference. */
export function parseModelPresetExecution(raw: unknown): ModelPresetExecution {
	const execution = mapping(raw, "execution");
	keys(
		execution,
		[
			"origin",
			"policy",
			"fallbackChains",
			"serviceTiers",
			"agentServiceTiers",
			"blockedRoles",
			"thinking",
			"unavailableRoles",
		],
		"execution",
	);
	if (execution.origin !== undefined && execution.origin !== "global")
		throw new Error("execution.origin must be global");
	const policy = mapping(execution.policy, "execution.policy");
	keys(
		policy,
		["allowedModels", "allowedProviders", "freeOnly", "vettedFreeModels", "aaIntelligence", "authKind"],
		"execution.policy",
	);
	const allowedModels =
		policy.allowedModels === undefined ? undefined : selectors(policy.allowedModels, "allowedModels");
	if (allowedModels?.length === 0) throw new Error("allowedModels must not be empty");
	if (!allowedModels && policy.aaIntelligence === undefined)
		throw new Error("allowedModels is required without an AA intelligence policy");
	if (!allowedModels && (policy.freeOnly !== undefined || policy.vettedFreeModels !== undefined))
		throw new Error("Free policy requires an exact allowedModels whitelist");
	if (policy.freeOnly !== undefined && typeof policy.freeOnly !== "boolean")
		throw new Error("freeOnly must be boolean");
	const result: ModelPresetExecution = { policy: { allowedModels } };
	if (execution.origin === "global") {
		if (policy.aaIntelligence === undefined) throw new Error("A global execution requires an AA intelligence policy");
		result.origin = "global";
	}
	if (policy.authKind !== undefined) {
		if (policy.authKind !== "oauth") throw new Error("execution.policy.authKind must be oauth");
		result.policy.authKind = "oauth";
	}
	if (policy.aaIntelligence !== undefined) {
		const eligibility = parseModelEligibilityPolicy(policy.aaIntelligence);
		const selectors = [
			...Object.keys(eligibility.models),
			...(eligibility.specialists?.map(item => item.selector) ?? []),
			...(eligibility.cyberException ? [eligibility.cyberException.selector] : []),
		];
		if (allowedModels && selectors.some(selector => !allowedModels.includes(selector)))
			throw new Error("AA intelligence policy escapes allowedModels");
		result.policy.aaIntelligence = eligibility;
	}
	if (execution.thinking !== undefined) {
		const thinking = mapping(execution.thinking, "execution.thinking");
		keys(thinking, ["mode", "autoMinEffort", "autoMaxEffort", "objective"], "execution.thinking");
		if (thinking.mode !== "fixed" && thinking.mode !== "auto")
			throw new Error("execution.thinking.mode must be fixed or auto");
		if (thinking.autoMinEffort !== undefined && !THINKING_EFFORTS.includes(thinking.autoMinEffort as Effort))
			throw new Error("execution.thinking.autoMinEffort must be a concrete effort");
		if (thinking.autoMaxEffort !== undefined && !THINKING_EFFORTS.includes(thinking.autoMaxEffort as Effort))
			throw new Error("execution.thinking.autoMaxEffort must be a concrete effort");
		if (
			thinking.autoMinEffort !== undefined &&
			thinking.autoMaxEffort !== undefined &&
			THINKING_EFFORTS.indexOf(thinking.autoMinEffort as Effort) >
				THINKING_EFFORTS.indexOf(thinking.autoMaxEffort as Effort)
		)
			throw new Error("execution.thinking auto floor exceeds its ceiling");
		if (thinking.objective !== undefined && !["quality", "balanced", "speed"].includes(String(thinking.objective)))
			throw new Error("execution.thinking.objective must be quality, balanced or speed");
		if (thinking.mode === "fixed" && (thinking.autoMinEffort !== undefined || thinking.autoMaxEffort !== undefined))
			throw new Error("A fixed thinking policy cannot configure auto bounds");
		if (thinking.mode === "fixed" && !result.policy.aaIntelligence)
			throw new Error("A fixed thinking policy requires explicit AA effort bindings");
		if (thinking.mode === "fixed" && (result.policy.aaIntelligence?.cyberException?.efforts.length ?? 0) > 1)
			throw new Error("A fixed thinking policy requires one cyber-exception effort");
		if (
			thinking.mode === "fixed" &&
			result.policy.aaIntelligence &&
			Object.values(result.policy.aaIntelligence.models).some(
				bindings => Object.values(bindings).filter(binding => binding && binding.intelligenceIndex > 50).length > 1,
			)
		)
			throw new Error("A fixed thinking policy requires one qualifying effort per model");
		result.thinking = Object.freeze({ ...thinking }) as unknown as ModelPresetThinkingPolicy;
	}
	if (execution.blockedRoles !== undefined) {
		if (
			!Array.isArray(execution.blockedRoles) ||
			execution.blockedRoles.length > 128 ||
			!execution.blockedRoles.every(r => typeof r === "string" && /^[\w.-]+$/.test(r))
		)
			throw new Error("blockedRoles must contain at most 128 exact role names");
		result.blockedRoles = [...new Set(execution.blockedRoles)];
	}
	if (execution.unavailableRoles !== undefined) {
		const unavailable = mapping(execution.unavailableRoles, "execution.unavailableRoles");
		const roles: Record<string, string> = Object.create(null);
		for (const [role, reason] of Object.entries(unavailable)) {
			if (!/^[\w.-]+$/.test(role) || role === "default")
				throw new Error("Only named non-default roles may be marked unavailable");
			if (typeof reason !== "string" || !reason.trim())
				throw new Error(`Unavailable role ${role} requires a reason`);
			roles[role] = reason;
		}
		result.unavailableRoles = roles;
	}
	if (policy.allowedProviders !== undefined) {
		if (
			!Array.isArray(policy.allowedProviders) ||
			!policy.allowedProviders.every(p => typeof p === "string" && /^[\w.-]+$/.test(p))
		)
			throw new Error("allowedProviders must contain provider ids");
		result.policy.allowedProviders = [...policy.allowedProviders];
		if (allowedModels?.some(s => !result.policy.allowedProviders!.includes(s.split("/")[0])))
			throw new Error("allowedModels escapes allowedProviders");
	}
	if (policy.freeOnly !== undefined) result.policy.freeOnly = policy.freeOnly;
	if (policy.vettedFreeModels !== undefined)
		result.policy.vettedFreeModels = selectors(policy.vettedFreeModels, "vettedFreeModels");
	if (policy.freeOnly && allowedModels?.some(s => !result.policy.vettedFreeModels?.includes(s)))
		throw new Error("Free policy requires every selector to be explicitly vetted; unknown billing is denied");
	if (execution.fallbackChains !== undefined) {
		result.fallbackChains = Object.create(null);
		const chains = mapping(execution.fallbackChains, "fallbackChains");
		if (Object.keys(chains).length > 128) throw new Error("fallbackChains has more than 128 entries");
		for (const [role, chain] of Object.entries(chains)) {
			if (!/^[\w:.-]+$/.test(role) && !exactSelector(role)) throw new Error(`Invalid fallback key ${role}`);
			if (
				!Array.isArray(chain) ||
				chain.length > 32 ||
				!chain.every(s => typeof s === "string" && exactSelector(fallbackIdentity(s, allowedModels)))
			)
				throw new Error(`Invalid fallback chain ${role}`);
			if (allowedModels && chain.some(s => !allowedModels.includes(fallbackIdentity(s, allowedModels))))
				throw new Error(`Fallback ${role} escapes allowedModels`);
			result.fallbackChains![role] = [...chain];
		}
	}
	if (execution.serviceTiers !== undefined) result.serviceTiers = tiers(execution.serviceTiers);
	if (execution.agentServiceTiers !== undefined) {
		result.agentServiceTiers = Object.create(null);
		const agents = mapping(execution.agentServiceTiers, "agentServiceTiers");
		if (Object.keys(agents).length > 128) throw new Error("agentServiceTiers has more than 128 entries");
		for (const [agent, value] of Object.entries(agents)) result.agentServiceTiers![agent] = tiers(value);
	}
	return result;
}

export function presetServiceTiers(
	execution: ModelPresetExecution | undefined,
	base?: ServiceTierByFamily,
): ServiceTierByFamily {
	const result: ServiceTierByFamily = { ...base };
	for (const [family, tier] of Object.entries(execution?.serviceTiers ?? {})) {
		if (tier === "none") delete result[family as keyof ServiceTierByFamily];
		else result[family as keyof ServiceTierByFamily] = tier;
	}
	return result;
}

/** One mutable holder per session; its snapshots are cloned at every inheritance boundary. */
export class ModelPresetExecutionScope {
	#execution: ModelPresetExecution | undefined;
	#eligibility: ModelEligibilityIndex | undefined;
	#ownerSettings: Settings | undefined;
	pinned = false;
	presetName: string | undefined = undefined;
	/** Roles the preset declares; a declared `web` role keeps its own route (no live chain adoption). */
	declaredRoles: Record<string, string> | undefined = undefined;
	/** Lazy global admission is not an explicit preset selection or inherited session binding. */
	globalOnly = false;
	constructor(execution?: ModelPresetExecution | null) {
		this.set(execution);
	}
	get ownerSettings(): Settings | undefined {
		return this.#ownerSettings;
	}
	bindSettings(settings: Settings): void {
		if (this.#ownerSettings && this.#ownerSettings !== settings)
			throw new Error("Model execution scope cannot be rebound to another session's settings");
		this.#ownerSettings = settings;
	}
	get execution(): ModelPresetExecution | undefined {
		return this.#execution ? structuredClone(this.#execution) : undefined;
	}
	get active(): boolean {
		return this.#execution !== undefined;
	}
	/**
	 * Installs a dynamic role's fallback chain ahead of the captured ones. An active scope
	 * serves these chains in place of `retry.fallbackChains`, so a role installed only there
	 * (a subagent's `subagent:<id>`) would fail over to nothing. Entries the policy cannot
	 * serve are dropped, as a captured chain may not name them.
	 */
	setFallbackChain(role: string, chain: readonly string[]): void {
		const execution = this.#execution;
		if (!execution) return;
		const allowedModels = execution.policy.allowedModels;
		const chains: Record<string, string[]> = Object.create(null);
		chains[role] = chain
			.filter(selector => {
				const identity = fallbackIdentity(selector, allowedModels);
				return exactSelector(identity) && (!allowedModels || allowedModels.includes(identity));
			})
			.slice(0, 32);
		for (const key in execution.fallbackChains) {
			if (key !== role) chains[key] = execution.fallbackChains[key];
		}
		execution.fallbackChains = chains;
	}
	/** A preset's own execution declares its default and fallbacks; the global AA contract declares neither. */
	get declaresFallbacks(): boolean {
		return this.#execution !== undefined && this.#execution.origin !== "global";
	}
	assertRole(role: string): void {
		if (this.#execution?.blockedRoles?.includes(role))
			throw new Error(`Model preset execution policy disables role ${role}`);
		const reason = this.#execution?.unavailableRoles?.[role];
		if (reason) throw new Error(`Model preset role ${role} is unavailable: ${reason}`);
	}
	set(execution?: ModelPresetExecution | null): void {
		this.#execution = execution ? parseModelPresetExecution(execution) : undefined;
		this.#eligibility = this.#execution?.policy.aaIntelligence
			? new ModelEligibilityIndex(
					this.#execution.policy.aaIntelligence,
					this.#execution.thinking?.mode === "auto" ? this.#execution.thinking.autoMaxEffort : undefined,
					this.#execution.thinking?.mode === "auto" ? this.#execution.thinking.autoMinEffort : undefined,
				)
			: undefined;
	}
	/** True for a selector the operator admitted by hand (`modelPresetManualModels`). Unbound scopes admit nothing. */
	#manual(provider: string, id: string | undefined): boolean {
		return (
			id !== undefined &&
			this.#ownerSettings !== undefined &&
			cfgModelPresetManualModels.get(this.#ownerSettings).includes(`${provider}/${id}`)
		);
	}
	/** True when the operator admitted this model by hand; such a model carries no AA effort contract. */
	manuallyAdmits(model: Model): boolean {
		return this.#manual(model.provider, model.id);
	}
	allowsSelector(provider: string, id: string | undefined): boolean {
		return this.#manual(provider, id) || this.#policyAllowsSelector(provider, id);
	}
	#policyAllowsSelector(provider: string, id: string | undefined): boolean {
		const policy = this.#execution?.policy;
		if (!policy) return true;
		if (!id) return false;
		const selector = `${provider}/${id}`;
		return (
			(!policy.allowedModels || policy.allowedModels.includes(selector)) &&
			(!policy.allowedProviders || policy.allowedProviders.includes(provider)) &&
			(!policy.freeOnly || Boolean(policy.vettedFreeModels?.includes(selector)))
		);
	}
	allowsProvider(provider: string): boolean {
		const policy = this.#execution?.policy;
		if (!policy) return true;
		const prefix = `${provider}/`;
		if (this.#ownerSettings && cfgModelPresetManualModels.get(this.#ownerSettings).some(s => s.startsWith(prefix)))
			return true;
		if (policy.allowedProviders && !policy.allowedProviders.includes(provider)) return false;
		if (!policy.allowedModels) return true;
		return policy.allowedModels.some(
			selector =>
				selector.startsWith(prefix) && (!policy.freeOnly || Boolean(policy.vettedFreeModels?.includes(selector))),
		);
	}
	/** Inventory identity remains restorable even when AA no longer admits future requests. */
	allowsInventoryModel(model: Model): boolean {
		// A hand-picked model is outside the preset's serving-tier contract: it serves at the tier it can.
		return this.#manual(model.provider, model.id) || this.#policyAllowsInventory(model);
	}
	#policyAllowsInventory(model: Model): boolean {
		if (!this.#policyAllowsSelector(model.provider, model.id)) return false;
		if (modelKind(model) !== "chat") return true;
		const family = serviceTierFamily(model);
		const value = family ? this.#execution?.serviceTiers?.[family] : undefined;
		if (!value || value === "none" || value === "auto") return true;
		return value === "priority" ? realizesPriorityServiceTier(value, model) : shouldSendServiceTier(value, model);
	}
	allowsModel(model: Model, role?: string): boolean {
		if (this.#roleDisabled(role)) return false;
		return this.#manual(model.provider, model.id) || this.allowsAutomaticModel(model, role);
	}
	/**
	 * {@link allowsModel} without the operator's hand-picked admissions: the policy's own contract, which
	 * failover and other picks omp makes by itself keep to.
	 */
	allowsAutomaticModel(model: Model, role?: string): boolean {
		if (this.#roleDisabled(role)) return false;
		if (!this.#policyAllowsInventory(model)) return false;
		if (!this.#eligibility) return true;
		// Role-aware dispatch is authoritative; keep the exact approved cyber identity discoverable.
		return (
			this.#eligibility.efforts(model, role).length > 0 ||
			(role === undefined &&
				!this.#execution?.unavailableRoles?.cyber &&
				this.#eligibility.isCyberException(model, "cyber"))
		);
	}
	#roleDisabled(role: string | undefined): boolean {
		return Boolean(
			role && (this.#execution?.blockedRoles?.includes(role) || this.#execution?.unavailableRoles?.[role]),
		);
	}
	get thinkingPolicy(): Readonly<ModelPresetThinkingPolicy> | undefined {
		return this.#execution?.thinking;
	}
	get unavailableRoles(): Readonly<Record<string, string>> | undefined {
		return this.#execution?.unavailableRoles;
	}
	get eligibilitySnapshot() {
		return this.#eligibility?.policy.snapshot;
	}
	allowedEfforts(model: Model, role?: string): readonly ModelEligibilityEffort[] | undefined {
		if (role) this.assertRole(role);
		if (this.#manual(model.provider, model.id)) return undefined;
		if (!this.#eligibility) return undefined;
		if (!this.allowsInventoryModel(model)) return [];
		return this.#eligibility.efforts(model, role);
	}
	effortMetrics(model: Model, effort: ModelEligibilityEffort, role?: string): ModelPresetEffortMetrics | undefined {
		if (this.#manual(model.provider, model.id)) return undefined;
		if (!this.allowsInventoryModel(model)) return undefined;
		return this.#eligibility?.metrics(model, effort, role);
	}
	assertEffort(model: Model, effort: ModelEligibilityEffort, role?: string): void {
		this.assertModel(model);
		if (role) this.assertRole(role);
		if (this.#manual(model.provider, model.id)) return;
		this.#eligibility?.assertEffort(model, effort, role);
	}
	assertSelection(model: Model, effort: ConfiguredThinkingLevel | undefined, role?: string): void {
		this.assertModel(model);
		if (role) this.assertRole(role);
		if (this.#manual(model.provider, model.id)) {
			if (effort === AUTO_THINKING && this.#execution?.thinking?.mode === "fixed")
				throw new Error("Fixed model preset rejects auto thinking");
			return;
		}
		const effectiveRole = role ?? "default";
		if (this.#eligibility) {
			if (this.#eligibility.isSpecialist(model, effectiveRole)) return;
			if (this.#eligibility.efforts(model, effectiveRole).length === 0)
				throw new Error(`No AA-qualified effort for ${model.provider}/${model.id} in role ${effectiveRole}`);
		}
		if (effort === AUTO_THINKING) {
			if (this.#execution?.thinking?.mode === "fixed") throw new Error("Fixed model preset rejects auto thinking");
			const allowed = this.allowedEfforts(model, effectiveRole);
			if (allowed !== undefined && allowed.length === 0)
				throw new Error(`No AA-qualified effort for ${model.provider}/${model.id}`);
			return;
		}
		if (effort !== undefined && effort !== "inherit")
			this.assertEffort(model, effort as ModelEligibilityEffort, effectiveRole);
	}
	assertRequest(target: ModelPresetRequestDescriptor): void {
		this.assertModel(target.model);
		if (target.role) this.assertRole(target.role);
		if (this.active && target.serverSideFallback === true)
			throw new Error("Model preset rejects server-side fallback");
		if (!this.#manual(target.model.provider, target.model.id)) this.#eligibility?.assertRequest(target);
	}
	requiresOAuth(model: Model): boolean {
		return (
			this.#execution?.policy.authKind === "oauth" &&
			modelKind(model) === "chat" &&
			!this.#manual(model.provider, model.id)
		);
	}
	assertCredential(model: Model, resolved: ApiKeyResolution): void {
		if (!this.requiresOAuth(model)) return;
		if (
			typeof resolved !== "object" ||
			resolved === null ||
			!resolved.oauthAccess ||
			!resolved.apiKey ||
			!Number.isSafeInteger(resolved.credentialId)
		) {
			throw new ConfigurationError(
				`Subscription-only policy requires an OAuth credential for ${model.provider}/${model.id}; API-key, environment and unprovenanced overrides are denied`,
			);
		}
	}
	assertSelector(provider: string, id: string | undefined): void {
		if (!this.allowsSelector(provider, id)) {
			throw new Error(`Model preset execution policy denies ${provider}/${id ?? "(unspecified)"}`);
		}
	}
	assertModel(model: Model): void {
		this.assertSelector(model.provider, model.id);
	}
	/** AA admission alone does not own the user's serving tier. Explicit "none" does. */
	ownsServiceTierFamily(family: keyof ServiceTierByFamily): boolean {
		return this.#execution?.serviceTiers !== undefined && Object.hasOwn(this.#execution.serviceTiers, family);
	}
	ownsServiceTier(model: Model): boolean {
		if (modelKind(model) !== "chat") return false;
		const family = serviceTierFamily(model);
		return family !== undefined && this.ownsServiceTierFamily(family);
	}
	tier(model: Model): ServiceTier | undefined {
		this.assertModel(model);
		// Serving-tier families describe chat transports; typed image/speech runners expose no such knob.
		if (modelKind(model) !== "chat") return undefined;
		const family = serviceTierFamily(model);
		const value = family ? this.#execution?.serviceTiers?.[family] : undefined;
		if (!value || value === "none") return undefined;
		if (
			value !== "auto" &&
			!(value === "priority" ? realizesPriorityServiceTier(value, model) : shouldSendServiceTier(value, model))
		) {
			if (this.#manual(model.provider, model.id)) return undefined;
			throw new Error(`Model preset requests unsupported tier ${value} for ${model.provider}/${model.id}`);
		}
		return value;
	}
}

export function assertModelPresetCredential(settings: Settings, model: Model, resolved: ApiKeyResolution): void {
	getModelPresetExecutionScope(settings)?.assertCredential(model, resolved);
}

export function modelPresetAllowedEfforts(
	settings: Settings,
	model: Model,
	role?: string,
): readonly ModelEligibilityEffort[] | undefined {
	return getModelPresetExecutionScope(settings)?.allowedEfforts(model, role);
}
export function assertModelPresetEffort(
	settings: Settings,
	model: Model,
	effort: ModelEligibilityEffort,
	role?: string,
): void {
	getModelPresetExecutionScope(settings)?.assertEffort(model, effort, role);
}
export function assertModelPresetSelection(
	settings: Settings,
	model: Model,
	effort: ConfiguredThinkingLevel | undefined,
	role?: string,
): void {
	getModelPresetExecutionScope(settings)?.assertSelection(model, effort, role);
}
export function assertModelPresetRequest(settings: Settings, target: ModelPresetRequestDescriptor): void {
	getModelPresetExecutionScope(settings)?.assertRequest(target);
}
/**
 * Record an operator's hand-picked model so an active preset execution admits it. Admission is needed
 * when any active policy among `policySettings` (the sessions the pick reaches; default `settings`)
 * denies the model; the selector is persisted in `settings`, which sessions and their subagents read
 * through. No-op when every policy already admits it; repeated picks never duplicate the entry.
 */
export function admitManualPresetModel(
	settings: Settings,
	model: Model,
	policySettings: readonly Settings[] = [settings],
): void {
	const denied = policySettings.some(candidate => {
		const scope = getModelPresetExecutionScope(candidate);
		return scope?.active === true && !scope.allowsModel(model);
	});
	if (!denied) return;
	const selector = `${model.provider}/${model.id}`;
	const admitted = cfgModelPresetManualModels.get(settings);
	if (admitted.includes(selector)) return;
	cfgModelPresetManualModels.set(settings, [...admitted, selector]);
}
/** True when the session's active policy admits `model` only because the operator picked it by hand. */
export function modelPresetManuallyAdmits(settings: Settings, model: Model): boolean {
	const scope = getModelPresetExecutionScope(settings);
	return scope?.active === true && scope.manuallyAdmits(model);
}
/**
 * A candidate execution's scope for validation and resolution, bound to `settings` so the operator's
 * hand-picked models (`modelPresetManualModels`) pass it exactly as they pass the live session scope.
 */
export function boundModelPresetScope(
	settings: Settings,
	execution?: ModelPresetExecution | null,
): ModelPresetExecutionScope {
	const scope = new ModelPresetExecutionScope(execution);
	scope.bindSettings(settings);
	return scope;
}
export function modelPresetEffortMetrics(
	settings: Settings,
	model: Model,
	effort: ModelEligibilityEffort,
	role?: string,
): ModelPresetEffortMetrics | undefined {
	return getModelPresetExecutionScope(settings)?.effortMetrics(model, effort, role);
}
export function modelPresetThinkingPolicy(settings: Settings): Readonly<ModelPresetThinkingPolicy> | undefined {
	return getModelPresetExecutionScope(settings)?.thinkingPolicy;
}
const settingsScopes = new WeakMap<Settings, ModelPresetExecutionScope>();
/** The user's own `retry.fallbackChains`, kept aside while a preset execution overrides the setting. */
const fallbackBaselines = new WeakMap<Settings, { chains: Record<string, string[]>; overridden: boolean }>();
const WEB_ROLE = "web";

/** The user's own `retry.fallbackChains`, also while a preset execution overrides the setting. */
export function userRetryFallbackChains(settings: Settings): Record<string, string[]> {
	return fallbackBaselines.get(settings)?.chains ?? cfgRetryFallbackChains.get(settings);
}

/**
 * Search runners the live AA contract admits for web search, by selector. Rows of another
 * kind or role, malformed rows, and rows naming a selector with chat bindings vouch for nothing.
 */
function liveWebSearchSpecialists(settings: Settings): Map<string, ModelEligibilitySpecialist> {
	const specialists = new Map<string, ModelEligibilitySpecialist>();
	const live = cfgModelAAEligibility.get(settings);
	const raw: unknown = live.specialists;
	if (!Array.isArray(raw)) return specialists;
	for (const item of raw) {
		if (!isRecord(item) || item.kind !== "search") continue;
		const selector = item.selector;
		const roles: unknown = item.roles;
		if (!exactSelector(selector) || !Array.isArray(roles) || !roles.includes(WEB_ROLE)) continue;
		if (!roles.every((role): role is string => typeof role === "string" && /^[\w.-]+$/.test(role))) continue;
		if (isRecord(live.models) && Object.hasOwn(live.models, selector)) continue;
		specialists.set(selector, { selector, kind: "search", roles: [...new Set(roles)] });
	}
	return specialists;
}

/**
 * Web-search failover follows live configuration, even under a captured execution. Search
 * runners are not chat models, so a capture that leaves `web` open adopts the `web` chain
 * entries configured since it was taken, after its own, together with the allowlist and
 * specialist rows that make them servable. A selector joins the allowlist only when the live
 * AA contract declares it a web search specialist and the capture's provider and billing
 * policy can hold it; chat bindings, efforts and every other role stay as captured.
 */
function withLiveWebSearch(
	settings: Settings,
	execution: ModelPresetExecution,
	declaredRoles?: Record<string, string>,
): ModelPresetExecution {
	if (execution.blockedRoles?.includes(WEB_ROLE) || execution.unavailableRoles?.[WEB_ROLE]) return execution;
	// A preset that declares its own `web` role owns that route: the live retry chain is a best-effort
	// default for captures that leave the role open, and appending it here would let a preset's search
	// silently fall back to engines its provider policy never admitted (2026-11-15: a Mistral team fell
	// through to Tavily). Only an open role adopts the live chain.
	if (declaredRoles?.[WEB_ROLE]) return execution;
	const liveChain: unknown = (fallbackBaselines.get(settings)?.chains ?? cfgRetryFallbackChains.get(settings))[
		WEB_ROLE
	];
	if (!Array.isArray(liveChain) || liveChain.length === 0) return execution;
	const { policy } = execution;
	const aaIntelligence = policy.aaIntelligence;
	const live = aaIntelligence ? liveWebSearchSpecialists(settings) : undefined;
	const allowed = policy.allowedModels ? new Set(policy.allowedModels) : undefined;
	const admitted: string[] = [];
	const specialists: ModelEligibilitySpecialist[] = [];
	const servingWeb = new Set<string>();
	for (const item of aaIntelligence?.specialists ?? []) {
		if (item.kind === "search" && item.roles.includes(WEB_ROLE)) servingWeb.add(item.selector);
	}
	const capturedChain = execution.fallbackChains?.[WEB_ROLE] ?? [];
	const chain = [...capturedChain];
	for (const entry of liveChain) {
		// Parser bounds: 32 entries per chain, 512 allowlisted selectors.
		if (chain.length >= 32) break;
		if (typeof entry !== "string" || chain.includes(entry)) continue;
		const identity = fallbackIdentity(entry, policy.allowedModels);
		if (!exactSelector(identity)) continue;
		const specialist = live?.get(identity);
		if (allowed && !allowed.has(identity)) {
			if (
				!specialist ||
				allowed.size >= 512 ||
				policy.allowedProviders?.includes(identity.split("/")[0]) === false ||
				(policy.freeOnly && !policy.vettedFreeModels?.includes(identity))
			)
				continue;
			allowed.add(identity);
			admitted.push(identity);
		}
		if (specialist && !servingWeb.has(identity)) {
			servingWeb.add(identity);
			specialists.push(specialist);
		}
		chain.push(entry);
	}
	if (chain.length === capturedChain.length) return execution;
	const merged: ModelPresetExecution = {
		...execution,
		policy: { ...policy },
		fallbackChains: { ...execution.fallbackChains, [WEB_ROLE]: chain },
	};
	if (policy.allowedModels && admitted.length > 0)
		merged.policy.allowedModels = [...policy.allowedModels, ...admitted];
	if (aaIntelligence && specialists.length > 0)
		merged.policy.aaIntelligence = {
			...aaIntelligence,
			specialists: [...(aaIntelligence.specialists ?? []), ...specialists],
		};
	return merged;
}

/** Reuse one global AA contract without turning catalog inventory into an allowlist. */
export function withGlobalModelEligibility(
	settings: Settings,
	execution?: ModelPresetExecution | null,
	declaredRoles?: Record<string, string>,
): ModelPresetExecution | undefined {
	if (execution?.policy.aaIntelligence) return withLiveWebSearch(settings, execution, declaredRoles);
	const raw = cfgModelAAEligibility.get(settings);
	if (Object.keys(raw).length === 0)
		return execution ? withLiveWebSearch(settings, execution, declaredRoles) : undefined;
	let aaIntelligence = parseModelEligibilityPolicy(raw);
	const allowedModels = execution?.policy.allowedModels;
	if (allowedModels) {
		const allowed = new Set(allowedModels);
		const exception = aaIntelligence.cyberException;
		aaIntelligence = {
			...aaIntelligence,
			models: Object.fromEntries(
				Object.entries(aaIntelligence.models).filter(([selector]) => allowed.has(selector)),
			),
			specialists: aaIntelligence.specialists?.filter(item => allowed.has(item.selector)),
			cyberException: exception && allowed.has(exception.selector) ? exception : undefined,
		};
	}
	return execution
		? withLiveWebSearch(settings, { ...execution, policy: { ...execution.policy, aaIntelligence } }, declaredRoles)
		: {
				origin: "global",
				policy: { aaIntelligence },
				fallbackChains: structuredClone(cfgRetryFallbackChains.get(settings)),
			};
}

export function getModelPresetExecutionScope(settings: Settings): ModelPresetExecutionScope | undefined {
	let scope = settingsScopes.get(settings);
	if (!scope) {
		const execution = withGlobalModelEligibility(settings);
		if (!execution) return undefined;
		scope = new ModelPresetExecutionScope(execution);
		scope.bindSettings(settings);
		scope.globalOnly = true;
		settingsScopes.set(settings, scope);
	}
	return scope;
}

/**
 * True while a preset's own execution governs the session (config-selected, switched, saved, resumed
 * or inherited by a subagent). Such a preset declares "default X, fallback Y": capacity routing may
 * move X between routes of the same identity, never onto Y while X has capacity. The global AA
 * contract declares no default and keeps quality-preserving capacity routing, also once a session
 * journal or a subagent has captured it (`globalOnly` is false there, `origin` still says global).
 * Distinct from `scope.pinned`, which only marks a session captured against later config-preset
 * switches: a config-selected preset is unpinned yet still declares its default.
 */
export function modelPresetExecutionPinsDefault(settings: Settings): boolean {
	return getModelPresetExecutionScope(settings)?.declaresFallbacks === true;
}

export const MODEL_PRESET_EXECUTION_ENTRY = "model_preset_execution";
export interface ModelPresetExecutionSnapshot {
	execution: ModelPresetExecution | null;
	modelRoles?: Record<string, string>;
}
export function snapshotModelPresetRoles(settings: Settings): Record<string, string> {
	const roles: Record<string, string> = Object.create(null);
	for (const [role, selector] of Object.entries(settings.getModelRoles())) {
		if (typeof selector === "string" && selector) roles[role] = selector;
	}
	return roles;
}

/** Record settings merge across layers: explicit empty selectors mask omitted inherited roles. */
export function replaceModelPresetRoles(settings: Settings, roles: Record<string, string>): void {
	const replacement: Record<string, string> = Object.create(null);
	for (const role of Object.keys(settings.getModelRoles())) replacement[role] = "";
	for (const [role, selector] of Object.entries(roles)) {
		if (selector) replacement[role] = selector;
	}
	cfgModelRoles.override(settings, replacement);
}
export function modelPresetExecutionSnapshot(settings: Settings): ModelPresetExecutionSnapshot {
	const execution = getModelPresetExecutionScope(settings)?.execution ?? null;
	return execution ? { execution, modelRoles: snapshotModelPresetRoles(settings) } : { execution };
}
export function readModelPresetExecution(manager: SessionManager): ModelPresetExecutionSnapshot | undefined {
	const entry = manager
		.getBranch()
		.findLast(entry => entry.type === "custom" && entry.customType === MODEL_PRESET_EXECUTION_ENTRY);
	if (!entry || entry.type !== "custom") return undefined;
	const data = mapping(entry.data, MODEL_PRESET_EXECUTION_ENTRY);
	const snapshot: ModelPresetExecutionSnapshot = {
		execution: data.execution === null ? null : parseModelPresetExecution(data.execution),
	};
	if (snapshot.execution && data.modelRoles !== undefined) {
		const roles = mapping(data.modelRoles, "captured modelRoles");
		if (!Object.values(roles).every(value => typeof value === "string"))
			throw new Error("Invalid captured modelRoles");
		snapshot.modelRoles = { ...roles } as Record<string, string>;
	}
	return snapshot;
}
export interface UpdateModelPresetExecutionOptions {
	pinned?: boolean;
	presetName?: string;
	/**
	 * Roles the preset itself declares. A declared `web` role owns its route, so the live retry web
	 * chain is not adopted for it; absent roles stay open and keep the live default.
	 */
	declaredRoles?: Record<string, string>;
}
export function updateModelPresetExecution(
	settings: Settings,
	execution?: ModelPresetExecution | null,
	options?: UpdateModelPresetExecutionOptions,
): void {
	let scope = settingsScopes.get(settings);
	if (!scope) {
		scope = new ModelPresetExecutionScope();
		settingsScopes.set(settings, scope);
	}
	scope.bindSettings(settings);
	const hadPresetFallbacks = fallbackBaselines.has(settings);
	if (execution && !hadPresetFallbacks)
		fallbackBaselines.set(settings, {
			chains: structuredClone(cfgRetryFallbackChains.get(settings)),
			overridden: cfgRetryFallbackChains.provenance(settings) === "runtime",
		});
	if (!execution && hadPresetFallbacks) {
		const baseline = fallbackBaselines.get(settings);
		if (baseline?.overridden) cfgRetryFallbackChains.override(settings, baseline.chains);
		else cfgRetryFallbackChains.clearOverride(settings);
		fallbackBaselines.delete(settings);
	}
	const declaredRoles = options?.declaredRoles ?? scope.declaredRoles;
	const effective = withGlobalModelEligibility(settings, execution, declaredRoles);
	scope.set(effective);
	scope.globalOnly = !execution && scope.active;
	scope.pinned = options?.pinned ?? execution !== undefined;
	scope.presetName = options?.presetName;
	scope.declaredRoles = execution ? declaredRoles : undefined;
	// The setting mirrors the chains the scope serves, the adopted web failover included.
	if (execution) cfgRetryFallbackChains.override(settings, effective?.fallbackChains ?? {});
}

export function modelPresetExecutionForAgent(
	execution: ModelPresetExecution | null | undefined,
	agent: string,
	retryRole?: string,
	retryChain?: string[],
): ModelPresetExecution | null {
	if (!execution) return null;
	const captured = parseModelPresetExecution(execution);
	const override = captured.agentServiceTiers?.[agent];
	if (override) captured.serviceTiers = { ...captured.serviceTiers, ...override };
	if (retryRole) captured.fallbackChains = { [retryRole]: retryChain ?? [], ...captured.fallbackChains };
	return captured;
}
const registryTargets = new WeakMap<ModelRegistry, ModelRegistry>();
const registryScopes = new WeakMap<ModelRegistry, ModelPresetExecutionScope>();
export function modelPresetExecutionSettings(registry: ModelRegistry): Settings | undefined {
	return registryScopes.get(registry)?.ownerSettings;
}
export function modelPresetRequestTier(registry: ModelRegistry, model: Model): ServiceTier | undefined {
	return registryScopes.get(registry)?.tier(model);
}
export function modelPresetOwnsServiceTier(registry: ModelRegistry, model: Model): boolean {
	return registryScopes.get(registry)?.ownsServiceTier(model) ?? false;
}
export function modelPresetRequiresExactServing(registry: ModelRegistry): boolean {
	return registryScopes.get(registry)?.active === true;
}
export function unwrapModelPresetRegistry(registry: ModelRegistry): ModelRegistry {
	return registryTargets.get(registry) ?? registry;
}

/** Session facade, following account-pools' private-field-safe registry binding pattern. */
export function scopeModelPresetRegistry(registry: ModelRegistry, scope: ModelPresetExecutionScope): ModelRegistry {
	const target = unwrapModelPresetRegistry(registry);
	const assertRequest = (provider: string, id: string | undefined) => {
		scope.assertSelector(provider, id);
		if (!scope.active) return;
		const model = id ? target.find(provider, id) : undefined;
		if (!model) throw new Error(`Model preset cannot validate request model ${provider}/${id}`);
		scope.tier(model);
		return model;
	};
	const getApiKey: ModelRegistry["getApiKey"] = async (model, id, options) => {
		assertRequest(model.provider, model.id);
		if (!scope.requiresOAuth(model)) return target.getApiKey(model, id, options);
		const resolved = await target.resolver(
			model,
			id,
		)({ lastChance: false, error: undefined, signal: options?.signal });
		scope.assertCredential(model, resolved);
		return resolvedApiKeyBearer(resolved);
	};
	const getApiKeyWithCredentialForProvider: ModelRegistry["getApiKeyWithCredentialForProvider"] = async (
		provider,
		id,
		options,
	) => {
		const model = assertRequest(provider, options?.modelId);
		const resolved = await target.getApiKeyWithCredentialForProvider(provider, id, options);
		if (model) scope.assertCredential(model, resolved);
		return resolved;
	};
	const scoped: Partial<ModelRegistry> = {
		getAll: ((kind?: Parameters<ModelRegistry["getAll"]>[0]) => {
			const models = target.getAll(kind);
			return scope.active ? models.filter(model => scope.allowsInventoryModel(model)) : models;
		}) as ModelRegistry["getAll"],
		getAvailable: ((kind?: Parameters<ModelRegistry["getAvailable"]>[0]) => {
			const models = target.getAvailable(kind);
			return scope.active ? models.filter(model => scope.allowsModel(model)) : models;
		}) as ModelRegistry["getAvailable"],
		getAvailableForProviders: ((
			providers: Parameters<ModelRegistry["getAvailableForProviders"]>[0],
			kind?: Parameters<ModelRegistry["getAvailableForProviders"]>[1],
		) => {
			const models = target.getAvailableForProviders(providers, kind);
			return scope.active ? models.filter(model => scope.allowsModel(model)) : models;
		}) as ModelRegistry["getAvailableForProviders"],
		getProviderModels: (provider => {
			const models = target.getProviderModels(provider);
			return scope.active ? models.filter(model => scope.allowsInventoryModel(model)) : models;
		}) as ModelRegistry["getProviderModels"],
		find: ((provider: string, modelId: string) => {
			const model = target.find(provider, modelId);
			return model && (!scope.active || scope.allowsInventoryModel(model)) ? model : undefined;
		}) as ModelRegistry["find"],
		hasProvider: (providerId: string) =>
			(!scope.active || scope.allowsProvider(providerId)) && target.hasProvider(providerId),
		hasConfiguredAuth: ((model: Model) =>
			(!scope.active || scope.allowsInventoryModel(model)) &&
			target.hasConfiguredAuth(model)) as ModelRegistry["hasConfiguredAuth"],
		hasConcreteAuth: (provider: string) =>
			(!scope.active || scope.allowsProvider(provider)) && target.hasConcreteAuth(provider),
		getApiKey,
		getApiKeyWithCredentialForProvider,
		getApiKeyForProvider: async (provider, id, options) => {
			const model = assertRequest(provider, options?.modelId);
			if (!model || !scope.requiresOAuth(model)) return target.getApiKeyForProvider(provider, id, options);
			return resolvedApiKeyBearer(await getApiKeyWithCredentialForProvider(provider, id, options));
		},
		getApiKeyAndHeaders: async model => {
			assertRequest(model.provider, model.id);
			if (scope.requiresOAuth(model)) {
				const apiKey = await getApiKey(model);
				if (apiKey === undefined)
					throw new ConfigurationError(`Missing subscription credential for ${model.provider}/${model.id}`);
				return { ok: true, apiKey, headers: await target.getProviderHeaders(model.provider) };
			}
			return target.getApiKeyAndHeaders(model);
		},
		resolver: ((model: string | ApiKeyResolverModel, optionsOrId?: ApiKeyResolverOptions | string) => {
			const options = typeof optionsOrId === "string" ? { sessionId: optionsOrId } : optionsOrId;
			const provider = typeof model === "string" ? model : model.provider;
			const modelId = typeof model === "string" ? options?.modelId : model.id;
			assertRequest(provider, modelId);
			if (typeof target.resolver === "function") {
				const inner = (
					target.resolver as (
						targetModel: string | ApiKeyResolverModel,
						targetOptions?: ApiKeyResolverOptions | string,
					) => ApiKeyResolver
				)(model, optionsOrId);
				return async req => {
					const requestModel = assertRequest(provider, modelId);
					const resolved = await inner(req);
					// Undefined on a rejected retry is the owner's stop signal, not a new auth candidate.
					if (resolved === undefined && (req.error !== undefined || req.signal?.aborted)) return resolved;
					if (requestModel) scope.assertCredential(requestModel, resolved);
					return resolved;
				};
			}
			return createApiKeyResolver(
				{
					getApiKeyWithCredentialForProvider,
					getModelAccountIds: (p, id) => target.getModelAccountIds(p, id),
					authStorage: target.authStorage,
				},
				provider,
				{ ...options, ...(typeof model === "string" ? {} : { baseUrl: model.baseUrl }), modelId },
			);
		}) as ModelRegistry["resolver"],
	};
	const bound = new Map<PropertyKey, unknown>();
	const protoProxy = new Proxy(target, {
		get(object, property) {
			const value: unknown = Reflect.get(object, property, object);
			if (typeof value !== "function") return value;
			if (!bound.has(property)) bound.set(property, value.bind(object));
			return bound.get(property);
		},
	});
	const facade = Object.assign(Object.create(protoProxy), scoped) as ModelRegistry;
	registryTargets.set(facade, target);
	registryScopes.set(facade, scope);
	return facade;
}
