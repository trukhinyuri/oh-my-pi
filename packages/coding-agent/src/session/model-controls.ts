import { type Agent, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type {
	Context,
	Model,
	ProviderSessionState,
	ServiceTier,
	ServiceTierByFamily,
	ServiceTierFamily,
} from "@oh-my-pi/pi-ai";
import {
	Effort,
	realizesPriorityServiceTier,
	resolveModelServiceTier,
	serviceTierFamily,
	shouldSendServiceTier,
} from "@oh-my-pi/pi-ai";
import {
	clearAnthropicFastModeFallback,
	isAnthropicFastModeFallbackDisabled,
} from "@oh-my-pi/pi-ai/providers/anthropic-state";
import { isFireworksFastModelId } from "@oh-my-pi/pi-catalog/fireworks-model-id";
import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { modelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { logger } from "@oh-my-pi/pi-utils";
import { applyAutoEffortFloor, classifyDifficulty } from "../auto-thinking/classifier";
import { buildAutoThinkingContext } from "../auto-thinking/context";
import { AUTO_THINKING_TIMEOUT_MS, AutoThinkingStepController } from "../auto-thinking/steps";
import {
	assertPresetThinkingSelection,
	autoThinkingFallbackEffort,
	autoThinkingPolicyKey,
	autoThinkingPool,
	fixedPresetThinkingLevel,
	resolveAutoThinkingEffort,
} from "../auto-thinking/policy";
import type { ModelRegistry } from "../config/model-registry";
import {
	getModelPresetExecutionScope,
	modelPresetAllowedEfforts,
	modelPresetThinkingPolicy,
	presetServiceTiers,
} from "../config/model-preset-execution";
import {
	filterAvailableModelsByEnabledPatterns,
	formatModelStringWithRouting,
	getModelMatchPreferences,
	type ResolvedModelRoleValue,
	resolveModelRoleValue,
} from "../config/model-resolver";
import { getKnownRoleIds } from "../config/model-roles";
import { buildServiceTierByFamily } from "../config/service-tier";
import type { Settings } from "../config/settings";
import { containsMagicKeyword } from "@oh-my-pi/pi-tui/prompt/magic-keywords";
import type { MagicKeywordId } from "../modes/magic-keywords";
import {
	AUTO_THINKING,
	automaticThinkingLevel,
	type ConfiguredThinkingLevel,
	clampAutoThinkingEffort,
	clampThinkingLevelToCeiling,
	resolveProvisionalAutoLevel,
	resolveThinkingLevelForModel,
	shouldDisableReasoning,
	toReasoningEffort,
} from "@oh-my-pi/pi-tui/thinking";
import type { EditModeSetting } from "../edit/settings";
import type { AgentSessionEvent } from "./agent-session-events";
import type { ModelCycleResult, ResolvedRoleModel, RoleModelCycle, RoleModelCycleResult } from "./agent-session-types";
import { formatRoleModelValue, resolveRoleModelFull } from "./role-models";
import { EPHEMERAL_MODEL_CHANGE_ROLE, PREWALK_MODEL_CHANGE_ROLE } from "./session-entries";
import type { SessionManager } from "./session-manager";

import {
	cfgDefaultThinkingLevel,
	cfgProvidersFireworksTier,
	cfgTierAnthropic,
	cfgTierGoogle,
	cfgTierOpenai,
} from "./settings";
import { cfgDisabledProviders, cfgEnabledModels } from "../config/model-settings";

/**
 * Whether `model` takes effort per message, so changing it mid-conversation keeps the cached prefix:
 * Anthropic per-message `output_config`, or OpenAI `configuration_update` items (standard reasoning mode only).
 */
function takesPerMessageEffort(model: Model): boolean {
	const { compat } = model;
	if (compat === undefined) return false;
	if ("supportsPerMessageEffort" in compat && compat.supportsPerMessageEffort === true) return true;
	return (
		"supportsConfigurationUpdate" in compat &&
		compat.supportsConfigurationUpdate === true &&
		model.reasoningMode !== "pro"
	);
}

/** A per-turn difficulty classification started ahead of the rest of prompt setup. */
export interface AutoThinkingClassification {
	/** The model the turn was judged against; a different active model at apply time makes the result stale. */
	readonly model: Model;
	/** Same-model policy changes invalidate a classification as well. */
	readonly policyKey: string;
	/** The classified effort, or `undefined` when the judge call failed, timed out, or was aborted. Never rejects. */
	readonly result: Promise<Effort | undefined>;
	/** Cancels the in-flight judge call when the turn no longer needs its result. */
	readonly cancel: () => void;
}

/**
 * Explicit thinking suffix of the first configured role that resolves to `model`
 * among `availableModels`; what a temporary picker applies when it selects that model.
 */
export function roleThinkingLevelForModel(
	settings: Settings,
	availableModels: Model[],
	model: Model,
): ConfiguredThinkingLevel | undefined {
	if (availableModels.length === 0) return undefined;
	const matchPreferences = getModelMatchPreferences(settings);
	for (const role of getKnownRoleIds(settings)) {
		const roleValue = settings.getModelRole(role);
		if (!roleValue) continue;
		const resolved = resolveModelRoleValue(roleValue, availableModels, { settings, matchPreferences });
		if (!resolved.explicitThinkingLevel || resolved.thinkingLevel === undefined || !resolved.model) continue;
		if (modelsAreEqual(resolved.model, model)) return resolved.thinkingLevel;
	}
	return undefined;
}

/**
 * Role-model cycle in `roleOrder` for a session running `currentModel` whose
 * newest recorded model change used `lastRole`; see {@link ModelControls.getRoleModelCycle}.
 */
export function resolveRoleModelCycle(
	settings: Settings,
	availableModels: Model[],
	currentModel: Model | undefined,
	lastRole: string | undefined,
	roleOrder: readonly string[],
): RoleModelCycle | undefined {
	if (availableModels.length === 0 || !currentModel) return undefined;
	const matchPreferences = getModelMatchPreferences(settings);
	const models: ResolvedRoleModel[] = [];
	for (const role of roleOrder) {
		const roleModelStr =
			role === "default"
				? (settings.getModelRole("default") ?? `${currentModel.provider}/${currentModel.id}`)
				: settings.getModelRole(role);
		if (!roleModelStr) continue;
		const resolved = resolveModelRoleValue(roleModelStr, availableModels, { settings, matchPreferences });
		if (!resolved.model) continue;
		models.push({
			role,
			model: resolved.model,
			thinkingLevel: resolved.thinkingLevel,
			explicitThinkingLevel: resolved.explicitThinkingLevel,
		});
	}
	if (models.length === 0) return undefined;

	// Trust the recorded role only while its resolved model still IS the
	// active model. A model switch through another surface (alt+m, retry
	// fallback, /model) or a role re-configuration leaves the recorded role
	// pointing at a model the session no longer runs; cycling from that
	// stale slot lands on the wrong neighbor and reads as a skipped entry.
	let currentIndex = lastRole ? models.findIndex(entry => entry.role === lastRole) : -1;
	if (currentIndex !== -1 && !modelsAreEqual(models[currentIndex].model, currentModel)) currentIndex = -1;
	if (currentIndex === -1) currentIndex = models.findIndex(entry => modelsAreEqual(entry.model, currentModel));
	if (currentIndex === -1) currentIndex = 0;
	return { models, currentIndex };
}

/**
 * Effective wire service tier for a request to `model` under the per-family
 * `tiers`. Fireworks models take the Priority serving path only when the
 * Providers › Fireworks Tier setting is `"priority"` (and never for `-fast`
 * variants, whose Fast serving path is mutually exclusive with Priority).
 */
export function serviceTierForModel(
	settings: Settings,
	model: Model,
	tiers: ServiceTierByFamily,
): ServiceTier | undefined {
	if (model.provider === "fireworks") {
		return cfgProvidersFireworksTier.get(settings) === "priority" && !isFireworksFastModelId(model.id)
			? "priority"
			: undefined;
	}
	return resolveModelServiceTier(tiers, model);
}

/** Capabilities borrowed from the owning AgentSession. */
export interface ModelControlsHost {
	/** The session's secret boundary for text sent to a model other than through its own requests. */
	redactForModel?(text: string): string;
	agent: Agent;
	settings: Settings;
	modelRegistry: ModelRegistry;
	sessionManager: SessionManager;
	providerSessionState: Map<string, ProviderSessionState>;
	model(): Model | undefined;
	modelRole?(): string | undefined;
	sessionId(): string;
	promptGeneration(): number;
	resolveActiveEditMode(): EditModeSetting;
	syncAfterModelChange(previousEditMode: EditModeSetting): Promise<void>;
	setModelWithProviderSessionReset(model: Model, selection?: "explicit" | "automatic"): Promise<void>;
	clearActiveRetryFallback(): void;
	clearInheritedProviderPromptCacheKey(): void;
	magicKeywordEnabled(keyword: MagicKeywordId): boolean;
	emit(event: AgentSessionEvent): void;
	emitSessionEvent(event: AgentSessionEvent): Promise<void>;
	emitNotice(level: "info" | "warning" | "error", message: string, source?: string): void;
}

/** Owns model selection, thinking effort, role cycling, and service tiers. */
export class ModelControls {
	readonly #host: ModelControlsHost;
	#scopedModels: Array<{ model: Model; thinkingLevel?: ThinkingLevel }>;
	#thinkingLevel: ThinkingLevel | undefined;
	/** Hard per-session effort ceiling (e.g. a task spawn's `task.maxEffort` cap); recovery paths re-clamp to it. */
	#thinkingLevelCeiling: Effort | undefined;
	#autoThinking = false;
	#autoResolvedLevel: Effort | undefined;
	readonly #stepThinking = new AutoThinkingStepController();
	#serviceTierByFamily: ServiceTierByFamily;

	constructor(
		host: ModelControlsHost,
		options: {
			scopedModels?: Array<{ model: Model; thinkingLevel?: ThinkingLevel }>;
			thinkingLevel?: ConfiguredThinkingLevel;
			thinkingLevelCeiling?: Effort;
			serviceTierByFamily?: ServiceTierByFamily;
		},
	) {
		this.#host = host;
		this.#scopedModels = options.scopedModels ?? [];
		this.#serviceTierByFamily = options.serviceTierByFamily ?? {};
		this.#thinkingLevelCeiling = options.thinkingLevelCeiling;
		this.restoreThinkingLevel(options.thinkingLevel);
	}

	get #model(): Model | undefined {
		return this.#host.model();
	}

	/** Effective metadata-clamped thinking level applied to the agent. */
	get thinkingLevel(): ThinkingLevel | undefined {
		return this.#thinkingLevel;
	}

	/** Hard per-session effort ceiling every thinking-level change is clamped to. */
	get thinkingLevelCeiling(): Effort | undefined {
		return this.#thinkingLevelCeiling;
	}

	/** Restore the recorded session bound before restoring its thinking selector. */
	restoreThinkingLevelCeiling(ceiling: Effort | undefined): void {
		this.#thinkingLevelCeiling = ceiling;
	}

	/** Configured selector, preserving `auto` while classification is active. */
	configuredThinkingLevel(): ConfiguredThinkingLevel | undefined {
		return this.#autoThinking ? AUTO_THINKING : this.#thinkingLevel;
	}

	/** Whether per-turn automatic thinking classification is enabled. */
	get isAutoThinking(): boolean {
		return this.#autoThinking;
	}

	/** Strict auto policies classify at the actual stream boundary, not twice on the initial user turn. */
	get usesStepAutoThinking(): boolean {
		const model = this.#model;
		return (
			this.#autoThinking &&
			model !== undefined &&
			modelPresetAllowedEfforts(this.#host.settings, model, this.#host.modelRole?.()) !== undefined
		);
	}

	async applyAutoThinkingStep(
		model: Model,
		context: Context,
		signal?: AbortSignal,
		toolChoice?: unknown,
	): Promise<Effort | undefined> {
		if (!this.usesStepAutoThinking || !this.#takesAutoThinkingLevel(model)) return undefined;
		const generation = this.#host.promptGeneration();
		const usageOwner = {
			sessionId: this.#host.sessionManager.getSessionId(),
			parentId: this.#host.sessionManager.getLeafId(),
		};
		const effort = await this.#stepThinking.resolve(
			context,
			{
				...this.#autoPolicyDeps(model),
				registry: this.#host.modelRegistry,
				sessionId: this.#host.sessionId(),
				signal,
				metadataResolver: provider => this.#host.agent.metadataForProvider(provider),
				onUsage: usage => {
					const entryId = this.#host.sessionManager.appendModelUsage(usage, usageOwner);
					if (entryId) usageOwner.parentId = entryId;
				},
				telemetry: this.#host.agent.telemetry,
			},
			message => this.#host.emitNotice("warning", message, "auto-thinking"),
			toolChoice,
		);
		signal?.throwIfAborted();
		if (generation !== this.#host.promptGeneration() || !modelsAreEqual(model, this.#model)) {
			throw new Error("Auto-thinking step superseded before model dispatch");
		}
		if (!this.#autoThinking) return toReasoningEffort(this.#thinkingLevel);
		if (effort !== undefined) {
			const decision = this.#stepThinking.lastDecision;
			logger.debug("auto-thinking: step effort", { effort, source: decision?.source, kind: decision?.kind });
			this.#resolveAutoThinkingLevel(effort, true);
		}
		return effort;
	}

	/** Last concrete effort selected by automatic classification. */
	get autoResolvedThinkingLevel(): Effort | undefined {
		return this.#autoResolvedLevel;
	}

	/** Models explicitly scoped to the session's cycle command, minus currently disabled providers and preset-denied models. */
	get scopedModels(): ReadonlyArray<{ model: Model; thinkingLevel?: ThinkingLevel }> {
		const disabledProviders = cfgDisabledProviders.get(this.#host.settings);
		const presetScope = getModelPresetExecutionScope(this.#host.settings);
		if (disabledProviders.length === 0 && !presetScope?.active) return this.#scopedModels;
		return this.#scopedModels.filter(
			scoped =>
				!disabledProviders.includes(scoped.model.provider) &&
				(!presetScope?.active || presetScope.allowsModel(scoped.model)),
		);
	}

	/** Models explicitly scoped to the session (`--models`/`enabledModels`), before provider and preset filtering. */
	get rawScopedModels(): ReadonlyArray<{ model: Model; thinkingLevel?: ThinkingLevel }> {
		return this.#scopedModels;
	}

	/**
	 * Replace the Ctrl+P cycle scope. Startup resolves the scope before background
	 * provider discovery runs; the CLI re-pushes the fuller list here once discovery
	 * completes so a newly-discovered `enabledModels` model joins the cycle and the
	 * scoped `/models` picker (issue #9220).
	 */
	setScopedModels(scopedModels: Array<{ model: Model; thinkingLevel?: ThinkingLevel }>): void {
		this.#scopedModels = scopedModels;
	}

	/** Live per-provider-family service-tier selection. */
	get serviceTierByFamily(): ServiceTierByFamily {
		return this.#serviceTierByFamily;
	}

	/** Restores thinking state from a transcript without persisting a new entry. */
	restoreThinkingLevel(level: ConfiguredThinkingLevel | undefined): void {
		if (level === undefined && this.#model)
			level = fixedPresetThinkingLevel(this.#host.settings, this.#model, this.#host.modelRole?.());
		assertPresetThinkingSelection(this.#host.settings, this.#model, level, this.#host.modelRole?.());
		const effective =
			level === AUTO_THINKING
				? this.#provisionalAutoThinkingLevel()
				: resolveThinkingLevelForModel(
						this.#model,
						clampThinkingLevelToCeiling(this.#model, level, this.#thinkingLevelCeiling),
					);
		if (level !== AUTO_THINKING)
			assertPresetThinkingSelection(this.#host.settings, this.#model, effective, this.#host.modelRole?.());
		this.#autoThinking = level === AUTO_THINKING;
		this.#autoResolvedLevel = undefined;
		this.#thinkingLevel = effective;
		this.#applyThinkingLevelToAgent(this.#thinkingLevel);
	}

	/** Restores an exact thinking snapshot after a failed session switch. */
	restoreThinkingSnapshot(level: ThinkingLevel | undefined, auto: boolean, resolved: Effort | undefined): void {
		assertPresetThinkingSelection(
			this.#host.settings,
			this.#model,
			auto ? AUTO_THINKING : level,
			this.#host.modelRole?.(),
		);
		if (auto && this.#model) {
			const pool = autoThinkingPool(this.#autoPolicyDeps(this.#model));
			if (level !== undefined && !pool.includes(level as Effort)) {
				level = pool[pool.length - 1];
				resolved = level as Effort | undefined;
			}
		}
		this.#thinkingLevel = level;
		this.#autoThinking = auto;
		this.#autoResolvedLevel = resolved;
		this.#applyThinkingLevelToAgent(level);
	}

	/** Restores service tiers without persisting a duplicate transcript entry. */
	restoreServiceTiers(tiers: ServiceTierByFamily): void {
		this.#serviceTierByFamily = tiers;
	}
	resolveRoleModel(role: string): Model | undefined {
		getModelPresetExecutionScope(this.#host.settings)?.assertRole(role);
		return resolveRoleModelFull(this.#host.settings, role, this.#host.modelRegistry.getAvailable(), this.#model)
			.model;
	}

	resolveRoleModelWithThinking(role: string): ResolvedModelRoleValue {
		getModelPresetExecutionScope(this.#host.settings)?.assertRole(role);
		return resolveRoleModelFull(this.#host.settings, role, this.#host.modelRegistry.getAvailable(), this.#model);
	}

	resolveTemporaryModelThinkingLevel(model: Model): ConfiguredThinkingLevel | undefined {
		return roleThinkingLevelForModel(this.#host.settings, this.#host.modelRegistry.getAvailable(), model);
	}

	async setModel(
		model: Model,
		role: string = "default",
		options?: {
			selector?: string;
			thinkingLevel?: ThinkingLevel;
			persist?: boolean;
		},
	): Promise<{ switched: boolean }> {
		getModelPresetExecutionScope(this.#host.settings)?.assertModel(model);
		getModelPresetExecutionScope(this.#host.settings)?.tier(model);
		const previousEditMode = this.#host.resolveActiveEditMode();
		if (!this.#host.modelRegistry.hasConfiguredAuth(model)) {
			throw new Error(`No API key for ${model.provider}/${model.id}`);
		}

		const targetModel = await this.#host.modelRegistry.refreshSelectedModelMetadata(model);

		this.#host.modelRegistry.clearSuppressedSelector(formatModelStringWithRouting(targetModel));
		this.#host.clearActiveRetryFallback();
		await this.#host.setModelWithProviderSessionReset(targetModel);
		this.#host.sessionManager.appendModelChange(`${targetModel.provider}/${targetModel.id}`, role);
		if (options?.persist) {
			this.#host.settings.setModelRole(
				role,
				formatRoleModelValue(
					this.#host.settings,
					this.#host.modelRegistry,
					role,
					targetModel,
					options.selector,
					options.thinkingLevel,
				),
			);
		}
		this.#host.settings.getStorage()?.recordModelUsage(`${targetModel.provider}/${targetModel.id}`);

		// Re-apply thinking for the newly selected model. Prefer the model's
		// configured defaultLevel; otherwise preserve the current level (or auto).
		this.#reapplyThinkingLevel(targetModel.thinking?.defaultLevel);
		await this.#host.syncAfterModelChange(previousEditMode);
		return { switched: true };
	}

	/**
	 * Set model temporarily (for this session only).
	 * Validates that a credential source is configured (synchronously, without
	 * refreshing OAuth or running command-backed key programs), saves to session
	 * log but NOT to settings.
	 * @throws Error if no API key available for the model
	 */
	async setModelTemporary(
		model: Model,
		thinkingLevel?: ConfiguredThinkingLevel,
		options?: { ephemeral?: boolean; prewalk?: boolean },
		selection: "explicit" | "automatic" = "explicit",
	): Promise<void> {
		const previousEditMode = this.#host.resolveActiveEditMode();
		if (!this.#host.modelRegistry.hasConfiguredAuth(model)) {
			throw new Error(`No API key for ${model.provider}/${model.id}`);
		}

		const targetModel = await this.#host.modelRegistry.refreshSelectedModelMetadata(model);

		this.#host.modelRegistry.clearSuppressedSelector(formatModelStringWithRouting(targetModel));
		this.#host.clearActiveRetryFallback();
		await this.#host.setModelWithProviderSessionReset(targetModel, selection);
		this.#host.sessionManager.appendModelChange(
			`${targetModel.provider}/${targetModel.id}`,
			options?.prewalk ? PREWALK_MODEL_CHANGE_ROLE : options?.ephemeral ? EPHEMERAL_MODEL_CHANGE_ROLE : "temporary",
		);
		this.#host.settings.getStorage()?.recordModelUsage(`${targetModel.provider}/${targetModel.id}`);

		// Apply explicit thinking level if given; otherwise prefer the model's
		// configured defaultLevel; otherwise re-clamp the current level (or auto).
		if (thinkingLevel !== undefined) {
			this.setThinkingLevel(thinkingLevel);
		} else {
			this.#reapplyThinkingLevel(targetModel.thinking?.defaultLevel);
		}
		await this.#host.syncAfterModelChange(previousEditMode);
	}

	/**
	 * Cycle to next/previous model.
	 * Uses scoped models (from --models flag) if available, otherwise all available models.
	 * @param direction - "forward" (default) or "backward"
	 * @returns The new model info, or undefined if only one model available
	 */
	async cycleModel(direction: "forward" | "backward" = "forward"): Promise<ModelCycleResult | undefined> {
		if (this.scopedModels.length > 0) {
			return this.#cycleScopedModel(direction);
		}
		return this.#cycleAvailableModel(direction);
	}

	/**
	 * Resolve the configured role models in the given order plus the index of
	 * the currently active one. Roles that have no configured model, or whose
	 * configured model is not currently available, are skipped. The `default`
	 * role falls back to the active model when no explicit assignment exists.
	 *
	 * Returns `undefined` only when there is no current model or no available
	 * models at all; an empty `models` array is never returned (callers should
	 * still guard on `models.length`).
	 */
	getRoleModelCycle(roleOrder: readonly string[]): RoleModelCycle | undefined {
		const availableModels = this.#host.modelRegistry.getAvailable();
		if (availableModels.length === 0 || !this.#model) return undefined;
		return resolveRoleModelCycle(
			this.#host.settings,
			availableModels,
			this.#model,
			this.#host.sessionManager.getLastModelChangeRole(),
			roleOrder,
		);
	}

	/**
	 * Apply a resolved role model as the active model without changing global
	 * settings. Shared with role cycling and the plan-approval model slider.
	 */
	async applyRoleModel(entry: ResolvedRoleModel): Promise<void> {
		await this.setModel(entry.model, entry.role);
		if (entry.explicitThinkingLevel && entry.thinkingLevel !== undefined) {
			this.setThinkingLevel(entry.thinkingLevel);
		}
	}

	/**
	 * Cycle through configured role models in a fixed order.
	 * Skips missing roles and changes only the active session model.
	 * @param roleOrder - Order of roles to cycle through (e.g., ["slow", "default", "smol"])
	 * @param direction - "forward" (default) or "backward"
	 */
	async cycleRoleModels(
		roleOrder: readonly string[],
		direction: "forward" | "backward" = "forward",
	): Promise<RoleModelCycleResult | undefined> {
		const cycle = this.getRoleModelCycle(roleOrder);
		if (!cycle || cycle.models.length <= 1) return undefined;

		const step = direction === "backward" ? -1 : 1;
		const next = cycle.models[(cycle.currentIndex + step + cycle.models.length) % cycle.models.length];

		await this.applyRoleModel(next);

		return { model: next.model, thinkingLevel: this.thinkingLevel, role: next.role };
	}

	async #getScopedModelsWithApiKey(): Promise<Array<{ model: Model; thinkingLevel?: ThinkingLevel }>> {
		const apiKeysByProvider = new Map<string, string | undefined>();
		const result: Array<{ model: Model; thinkingLevel?: ThinkingLevel }> = [];

		for (const scoped of this.scopedModels) {
			const provider = scoped.model.provider;
			let apiKey: string | undefined;
			if (apiKeysByProvider.has(provider)) {
				apiKey = apiKeysByProvider.get(provider);
			} else {
				apiKey = await this.#host.modelRegistry.getApiKeyForProvider(provider, this.#host.sessionId());
				apiKeysByProvider.set(provider, apiKey);
			}

			if (apiKey) {
				result.push(scoped);
			}
		}

		return result;
	}

	async #cycleScopedModel(direction: "forward" | "backward"): Promise<ModelCycleResult | undefined> {
		const previousEditMode = this.#host.resolveActiveEditMode();
		const scopedModels = await this.#getScopedModelsWithApiKey();
		if (scopedModels.length <= 1) return undefined;

		const currentModel = this.#model;
		let currentIndex = scopedModels.findIndex(sm => modelsAreEqual(sm.model, currentModel));

		if (currentIndex === -1) currentIndex = 0;
		const len = scopedModels.length;
		const nextIndex = direction === "forward" ? (currentIndex + 1) % len : (currentIndex - 1 + len) % len;
		const next = scopedModels[nextIndex];

		// Apply model
		this.#host.modelRegistry.clearSuppressedSelector(formatModelStringWithRouting(next.model));
		this.#host.clearActiveRetryFallback();
		await this.#host.setModelWithProviderSessionReset(next.model);
		this.#host.sessionManager.appendModelChange(`${next.model.provider}/${next.model.id}`);
		this.#host.settings.getStorage()?.recordModelUsage(`${next.model.provider}/${next.model.id}`);

		// Apply the scoped model's configured thinking level, preserving auto.
		this.setThinkingLevel(this.#autoThinking ? AUTO_THINKING : next.thinkingLevel);
		await this.#host.syncAfterModelChange(previousEditMode);

		return { model: next.model, thinkingLevel: this.thinkingLevel, isScoped: true };
	}

	async #cycleAvailableModel(direction: "forward" | "backward"): Promise<ModelCycleResult | undefined> {
		const previousEditMode = this.#host.resolveActiveEditMode();
		const availableModels = this.#host.modelRegistry.getAvailable();
		if (availableModels.length <= 1) return undefined;

		const currentModel = this.#model;
		let currentIndex = availableModels.findIndex(m => modelsAreEqual(m, currentModel));

		if (currentIndex === -1) currentIndex = 0;
		const len = availableModels.length;
		const nextIndex = direction === "forward" ? (currentIndex + 1) % len : (currentIndex - 1 + len) % len;
		const nextModel = availableModels[nextIndex];

		const apiKey = await this.#host.modelRegistry.getApiKey(nextModel, this.#host.sessionId());
		if (!apiKey) {
			throw new Error(`No API key for ${nextModel.provider}/${nextModel.id}`);
		}

		this.#host.modelRegistry.clearSuppressedSelector(formatModelStringWithRouting(nextModel));
		this.#host.clearActiveRetryFallback();
		await this.#host.setModelWithProviderSessionReset(nextModel);
		this.#host.sessionManager.appendModelChange(`${nextModel.provider}/${nextModel.id}`);
		this.#host.settings.getStorage()?.recordModelUsage(`${nextModel.provider}/${nextModel.id}`);
		// Re-apply the current thinking level (or auto) for the newly selected model
		this.#reapplyThinkingLevel();
		await this.#host.syncAfterModelChange(previousEditMode);

		return { model: nextModel, thinkingLevel: this.thinkingLevel, isScoped: false };
	}

	/**
	 * Get all available models with valid API keys, filtered by `enabledModels` when configured.
	 * See {@link filterAvailableModelsByEnabledPatterns} for supported pattern forms and limitations.
	 */
	getAvailableModels(): Model[] {
		const all = this.#host.modelRegistry.getAvailable();
		const patterns = cfgEnabledModels.get(this.#host.settings);
		if (!patterns || patterns.length === 0) return all;
		return filterAvailableModelsByEnabledPatterns(all, patterns, this.#host.settings);
	}

	// =========================================================================
	// Thinking Level Management
	// =========================================================================

	#applyThinkingLevelToAgent(level: ThinkingLevel | undefined): void {
		this.#host.agent.setThinkingLevel(toReasoningEffort(level));
		this.#host.agent.setDisableReasoning(shouldDisableReasoning(level));
	}

	#autoPolicyDeps(model: Model) {
		return {
			settings: this.#host.settings,
			model,
			thinkingLevelCeiling: this.#thinkingLevelCeiling,
			role: this.#host.modelRole?.(),
		};
	}

	#provisionalAutoThinkingLevel(): Effort | undefined {
		const model = this.#model;
		if (!model) return undefined;
		// Strict profiles must never dispatch an unqualified default during fallback/continuation.
		if (modelPresetAllowedEfforts(this.#host.settings, model, this.#host.modelRole?.()) !== undefined) {
			return autoThinkingFallbackEffort(this.#autoPolicyDeps(model));
		}
		return clampThinkingLevelToCeiling(model, resolveProvisionalAutoLevel(model), this.#thinkingLevelCeiling);
	}

	/**
	 * Set the thinking level. `auto` enables per-turn classification. Entering
	 * auto writes its provisional level plus `configured: "auto"` immediately,
	 * giving external readers an authoritative selection receipt before the next
	 * user turn. Later classifications persist only changed concrete resolutions.
	 */
	setThinkingLevel(level: ConfiguredThinkingLevel | undefined, persist: boolean = false): void {
		assertPresetThinkingSelection(this.#host.settings, this.#model, level, this.#host.modelRole?.());
		if (level === AUTO_THINKING) {
			const provisional = this.#provisionalAutoThinkingLevel();
			const wasAuto = this.#autoThinking;
			const previousLevel = this.#thinkingLevel;
			this.#autoThinking = true;
			this.#autoResolvedLevel = undefined;
			this.#thinkingLevel = provisional;
			if (!wasAuto) {
				this.#host.clearInheritedProviderPromptCacheKey();
			}
			this.#applyThinkingLevelToAgent(provisional);
			if (persist) {
				cfgDefaultThinkingLevel.set(this.#host.settings, AUTO_THINKING);
			}
			const isChanging = !wasAuto || previousLevel !== provisional;
			if (isChanging) {
				this.#host.sessionManager.appendThinkingLevelChange(provisional, AUTO_THINKING);
				this.#host.emit({ type: "thinking_level_changed", thinkingLevel: provisional, configured: AUTO_THINKING });
			}
			return;
		}

		const wasAuto = this.#autoThinking;
		const effectiveLevel = resolveThinkingLevelForModel(
			this.#model,
			clampThinkingLevelToCeiling(this.#model, level, this.#thinkingLevelCeiling),
		);
		assertPresetThinkingSelection(this.#host.settings, this.#model, effectiveLevel, this.#host.modelRole?.());
		this.#autoThinking = false;
		this.#autoResolvedLevel = undefined;
		// Leaving auto must persist even when the resolved effort is unchanged (e.g.
		// auto resolved to medium, then the user pins medium): otherwise the latest
		// session entry keeps `configured: "auto"` and resume re-enables auto.
		const isChanging = wasAuto || effectiveLevel !== this.#thinkingLevel;

		this.#thinkingLevel = effectiveLevel;
		this.#applyThinkingLevelToAgent(effectiveLevel);

		if (isChanging) {
			this.#host.clearInheritedProviderPromptCacheKey();
			this.#host.sessionManager.appendThinkingLevelChange(effectiveLevel, effectiveLevel);
			if (persist && effectiveLevel !== undefined && effectiveLevel !== ThinkingLevel.Off) {
				cfgDefaultThinkingLevel.set(this.#host.settings, effectiveLevel);
			}
			this.#host.emit({ type: "thinking_level_changed", thinkingLevel: effectiveLevel });
		}
	}

	/**
	 * Re-apply the active thinking selection after a model change. Preserves `auto`
	 * (re-clamping the provisional level to the new model); otherwise re-applies the
	 * preferred default or the current effective level.
	 */
	#reapplyThinkingLevel(preferredDefault?: ThinkingLevel): void {
		const fixed = this.#model
			? fixedPresetThinkingLevel(this.#host.settings, this.#model, this.#host.modelRole?.())
			: undefined;
		if (fixed !== undefined) {
			this.setThinkingLevel(fixed);
			return;
		}
		this.setThinkingLevel(
			this.#autoThinking
				? AUTO_THINKING
				: automaticThinkingLevel(this.#model, preferredDefault ?? this.#thinkingLevel),
		);
	}

	/** All selectable effort selectors for the active model, in cycle order. */
	getAvailableEffortSelectors(): ConfiguredThinkingLevel[] {
		if (!this.#model?.reasoning) return [];
		const fixed = fixedPresetThinkingLevel(this.#host.settings, this.#model, this.#host.modelRole?.());
		if (fixed !== undefined) return [fixed];
		const efforts = this.getAvailableThinkingLevels();
		const ceiling = this.#thinkingLevelCeiling;
		const selectable =
			ceiling === undefined
				? efforts
				: efforts.filter(level => THINKING_EFFORTS.indexOf(level) <= THINKING_EFFORTS.indexOf(ceiling));
		// Auto never opts an unverified model into thinking; only a concrete pick does.
		const allowed = modelPresetAllowedEfforts(this.#host.settings, this.#model, this.#host.modelRole?.());
		const off = allowed === undefined || allowed.includes("off") ? [ThinkingLevel.Off] : [];
		if (this.#model.thinking?.unverified) return [...off, ...selectable];
		// A fixed preset never offers auto, also for a model it admits only because the operator picked it.
		if (modelPresetThinkingPolicy(this.#host.settings)?.mode === "fixed") return [...off, ...selectable];
		return [...off, AUTO_THINKING, ...selectable];
	}

	/**
	 * Cycle to next thinking level: off → auto → minimal..max → off.
	 * @returns New selector, or undefined if model doesn't support thinking
	 */
	cycleThinkingLevel(): ConfiguredThinkingLevel | undefined {
		const levels = this.getAvailableEffortSelectors();
		if (levels.length === 0) return undefined;
		const configured = this.configuredThinkingLevel();
		const currentLevel = configured === ThinkingLevel.Inherit ? ThinkingLevel.Off : configured;
		const currentIndex = currentLevel ? levels.indexOf(currentLevel) : -1;
		const nextIndex = (currentIndex + 1) % levels.length;
		const nextLevel = levels[nextIndex];
		if (!nextLevel) return undefined;

		this.setThinkingLevel(nextLevel);
		return nextLevel;
	}

	/** Timeout (ms) for per-turn auto-thinking classification before falling back. */
	static readonly #AUTO_THINKING_TIMEOUT_MS = AUTO_THINKING_TIMEOUT_MS;

	/**
	 * Whether the active model takes a per-turn auto level at all: it must reason, be
	 * verified, and expose a controllable effort surface (devin-agent Cascade routes
	 * effort via sibling model ids, not a wire param, so it has nothing to pick).
	 */
	#takesAutoThinkingLevel(model: Model | undefined): model is Model {
		if (!model?.reasoning || model.thinking?.unverified) return false;
		return getSupportedEfforts(model).length > 0;
	}

	/** Whether {@link applyChillax} will settle this turn's effort, so classification must not run. */
	#chillaxApplies(promptText: string, model: Model): boolean {
		return (
			this.#host.magicKeywordEnabled("chillax") &&
			containsMagicKeyword(promptText, "chillax") &&
			takesPerMessageEffort(model)
		);
	}

	/**
	 * Start classifying this user turn ahead of the rest of prompt setup, so the judge
	 * call overlaps memory recall and `before_agent_start` instead of following them.
	 * The result is applied later by {@link applyAutoThinkingLevel}. Returns `undefined`
	 * when the turn needs no classification (model takes no auto level, `chillax`
	 * settles the effort, `ultrathink` bypasses the classifier); `applyAutoThinkingLevel`
	 * then re-derives the same decision. `signal` cancels the judge call alongside
	 * the classifier timeout.
	 */
	startAutoThinkingClassification(
		promptText: string,
		solutionSpace: string | undefined,
		signal: AbortSignal | undefined,
	): AutoThinkingClassification | undefined {
		const model = this.#model;
		if (!this.#takesAutoThinkingLevel(model) || this.#chillaxApplies(promptText, model)) return undefined;
		if (this.#host.magicKeywordEnabled("ultrathink") && containsMagicKeyword(promptText, "ultrathink"))
			return undefined;
		return this.#classifyAutoThinking(promptText, solutionSpace, model, signal);
	}

	/**
	 * Judge the turn's difficulty against `model`. The returned promise never rejects:
	 * a failed, timed-out, or aborted call resolves `undefined` so the caller falls
	 * back to the last classified or the provisional level.
	 */
	#classifyAutoThinking(
		promptText: string,
		solutionSpace: string | undefined,
		model: Model,
		signal: AbortSignal | undefined,
	): AutoThinkingClassification {
		// Admission errors must not be swallowed as transient Jev failures.
		const policyKey = autoThinkingPolicyKey(this.#autoPolicyDeps(model));
		const controller = new AbortController();
		const cancel = () => controller.abort();
		const timer = setTimeout(cancel, ModelControls.#AUTO_THINKING_TIMEOUT_MS);
		if (signal?.aborted) cancel();
		else signal?.addEventListener("abort", cancel, { once: true });
		const usageOwner = {
			sessionId: this.#host.sessionManager.getSessionId(),
			parentId: this.#host.sessionManager.getLeafId(),
		};
		// The classifier is another model, usually on another provider than the one
		// the turn itself goes to: the prompt as typed, and the transcript it reads,
		// reach it only through the session's secret boundary.
		const redact = (text: string): string => this.#host.redactForModel?.(text) ?? text;
		const result = classifyDifficulty(
			{
				request: redact(promptText),
				solutionSpace: solutionSpace === undefined ? undefined : redact(solutionSpace),
				// Task-spawned turns classify the delegator's solution space alone: no transcript context.
				// `agent.state.messages` holds only committed turns here, as it did after setup.
				context: solutionSpace?.trim()
					? undefined
					: buildAutoThinkingContext(this.#host.agent.state.messages, this.#autoResolvedLevel, redact),
			},
			{
				redact,
				settings: this.#host.settings,
				registry: this.#host.modelRegistry,
				model,
				thinkingLevelCeiling: this.#thinkingLevelCeiling,
				role: this.#host.modelRole?.(),
				sessionId: this.#host.sessionId(),
				signal: controller.signal,
				metadataResolver: provider => this.#host.agent.metadataForProvider(provider),
				onUsage: usage => {
					const entryId = this.#host.sessionManager.appendModelUsage(usage, usageOwner);
					if (entryId) usageOwner.parentId = entryId;
				},
				telemetry: this.#host.agent.telemetry,
			},
		)
			.catch((error: unknown) => {
				logger.debug("auto-thinking: classification failed; using fallback level", {
					error: error instanceof Error ? error.message : String(error),
				});
				return undefined;
			})
			.finally(() => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", cancel);
			});
		return { model, policyKey, result, cancel };
	}

	/**
	 * Classify the current user turn and set the effective thinking level for it.
	 * `solutionSpace` is a delegator's open-endedness description (task-spawned turns
	 * only); when non-blank it is classified instead of `promptText`.
	 * `started` is a classification of the same input begun earlier by
	 * {@link startAutoThinkingClassification}; it is consumed here instead of a second
	 * judge call, unless the active model changed meanwhile (its result then belongs to
	 * another ladder and the turn is classified again). Bounded by a timeout + abort;
	 * on failure it preserves the last classified level, or uses the provisional
	 * concrete level before the first resolution. Never throws into the turn, and
	 * never clears `#autoThinking`.
	 */
	async applyAutoThinkingLevel(
		promptText: string,
		generation: number,
		solutionSpace?: string,
		started?: AutoThinkingClassification,
	): Promise<void> {
		const model = this.#model;
		if (!this.#takesAutoThinkingLevel(model)) {
			started?.cancel();
			return;
		}
		const policyKey = autoThinkingPolicyKey(this.#autoPolicyDeps(model));

		let resolved: Effort | undefined;
		if (this.#host.magicKeywordEnabled("ultrathink") && containsMagicKeyword(promptText, "ultrathink")) {
			// The user explicitly asked for maximum thinking; bypass the classifier
			// (and the `providers.autoThinkingMaxEffort` ceiling) and jump straight
			// to the highest supported level for this model.
			started?.cancel();
			resolved =
				modelPresetAllowedEfforts(this.#host.settings, model, this.#host.modelRole?.()) === undefined
					? clampAutoThinkingEffort(model, Effort.Max)
					: resolveAutoThinkingEffort(this.#autoPolicyDeps(model));
		} else {
			let classification = started;
			if (classification && (classification.model !== model || classification.policyKey !== policyKey)) {
				classification.cancel();
				classification = undefined;
			}
			classification ??= this.#classifyAutoThinking(promptText, solutionSpace, model, undefined);
			resolved = await classification.result;
		}

		// Drop the result if the turn was aborted/superseded while classifying.
		if (this.#host.promptGeneration() !== generation || !this.#autoThinking) return;
		if (this.#model !== model || autoThinkingPolicyKey(this.#autoPolicyDeps(model)) !== policyKey) {
			const active = this.#model;
			if (this.#takesAutoThinkingLevel(active)) {
				const safe = autoThinkingFallbackEffort(this.#autoPolicyDeps(active), this.#autoResolvedLevel);
				if (safe !== undefined) {
					this.#resolveAutoThinkingLevel(safe);
					this.#host.emitNotice(
						"warning",
						`Auto-thinking policy changed during classification; using ${safe} from the current permitted pool.`,
						"auto-thinking",
					);
				}
			}
			return;
		}

		const strict = modelPresetAllowedEfforts(this.#host.settings, model, this.#host.modelRole?.()) !== undefined;
		const fallback = strict
			? autoThinkingFallbackEffort(this.#autoPolicyDeps(model), this.#autoResolvedLevel)
			: (this.#autoResolvedLevel ?? resolveProvisionalAutoLevel(model));
		if (resolved === undefined && fallback !== undefined) {
			this.#host.emitNotice(
				"warning",
				`Auto-thinking controller unavailable; using ${fallback} (previous or configured effort) for this turn.`,
				"auto-thinking",
			);
		}
		const floored = resolved ?? fallback;
		const effort = strict
			? resolveAutoThinkingEffort(this.#autoPolicyDeps(model), floored)
			: clampThinkingLevelToCeiling(
					model,
					floored === undefined ? undefined : applyAutoEffortFloor(floored, this.#autoPolicyDeps(model)),
					this.#thinkingLevelCeiling,
				);
		if (effort === undefined) return;
		this.#resolveAutoThinkingLevel(effort);
	}

	/**
	 * Apply a `chillax` keyword in `promptText`: drop effort to the model's
	 * lowest supported level from the next request on. Only models that take
	 * per-message effort qualify — they switch effort between steps without
	 * rewriting the cached prefix, so a steer relaxes the running turn. In auto
	 * mode the floor is this turn's resolution (later prompts reclassify); a
	 * pinned level is re-pinned lower, never raised, and off stays off.
	 * @returns Whether the keyword applied, so auto classification must not run for the turn.
	 */
	applyChillax(promptText: string): boolean {
		const model = this.#model;
		if (!model?.reasoning || model.thinking?.unverified || !this.#chillaxApplies(promptText, model)) return false;
		if (fixedPresetThinkingLevel(this.#host.settings, model, this.#host.modelRole?.()) !== undefined) {
			this.#host.emitNotice(
				"info",
				"The selected model preset fixes thinking effort; chillax did not change it.",
				"auto-thinking",
			);
			return true;
		}
		const floor =
			modelPresetAllowedEfforts(this.#host.settings, model, this.#host.modelRole?.()) === undefined
				? getSupportedEfforts(model)[0]
				: autoThinkingPool(this.#autoPolicyDeps(model))[0];
		if (floor === undefined) return false;
		if (this.#autoThinking) {
			this.#resolveAutoThinkingLevel(floor);
			return true;
		}
		const current = toReasoningEffort(this.#thinkingLevel);
		if (current !== undefined && THINKING_EFFORTS.indexOf(floor) < THINKING_EFFORTS.indexOf(current)) {
			this.setThinkingLevel(floor);
		}
		return true;
	}

	/**
	 * Publish `effort` as the turn's auto resolution. A per-turn resolution records only a changed level; a
	 * per-step resolution (`step`) is recorded every step, so the transcript shows the effort each step ran at.
	 */
	#resolveAutoThinkingLevel(effort: Effort, step = false): void {
		assertPresetThinkingSelection(this.#host.settings, this.#model, effort, this.#host.modelRole?.());
		// A strict step's first resolution records auto intent even at the provisional effort.
		const shouldPersistResolution =
			step || this.#thinkingLevel !== effort || (this.usesStepAutoThinking && this.#autoResolvedLevel === undefined);
		this.#autoResolvedLevel = effort;
		this.#thinkingLevel = effort;
		this.#applyThinkingLevelToAgent(effort);
		if (shouldPersistResolution) {
			this.#host.sessionManager.appendThinkingLevelChange(effort, AUTO_THINKING);
		}
		this.#host.emit({
			type: "thinking_level_changed",
			thinkingLevel: effort,
			configured: AUTO_THINKING,
			resolved: effort,
		});
	}

	/**
	 * True when the currently selected model's family is set to a fast tier —
	 * `priority`, or `ultrafast` on the OpenAI family — the `/fast` on/off state
	 * for the active model. Returns false when no model is selected or the
	 * model exposes no service-tier family (e.g. Fireworks, which has its own
	 * Providers › Fireworks Tier toggle).
	 *
	 * For "is a fast tier actually applied to the next request?" use
	 * {@link isFastModeActive} instead.
	 */
	isFastModeEnabled(): boolean {
		const family = this.#model ? serviceTierFamily(this.#model) : undefined;
		const tier = family ? this.#serviceTierByFamily[family] : undefined;
		return tier === "priority" || tier === "ultrafast";
	}

	/** True when the active model's OpenAI family is set to `ultrafast` (`/fast ultra`). */
	isUltrafastModeEnabled(): boolean {
		const model = this.#model;
		return (
			model !== undefined &&
			serviceTierFamily(model) === "openai" &&
			this.#serviceTierByFamily.openai === "ultrafast"
		);
	}

	/**
	 * True when a fast tier is actually realized on the wire for the currently
	 * selected model: `priority` (OpenAI/Google `service_tier`, direct Anthropic
	 * fast mode, or Fireworks priority), or `ultrafast` where the model offers
	 * it. Returns false for tiers the active model can't realize and when no
	 * model is selected.
	 */
	isFastModeActive(): boolean {
		const model = this.#model;
		if (!model || !this.#realizesFastTier(model, this.#serviceTierByFamily)) return false;
		return (
			model.provider !== "anthropic" || !isAnthropicFastModeFallbackDisabled(this.#host.providerSessionState, model)
		);
	}

	/**
	 * Whether a fresh session started on `model` would realize a fast tier from
	 * the configured `tier.*` settings, ignoring this session's `/fast` toggles.
	 * Feeds the next launch's startup status prepaint.
	 */
	isFastModeConfiguredFor(model: Model): boolean {
		const settings = this.#host.settings;
		const tiers = buildServiceTierByFamily(
			cfgTierOpenai.get(settings),
			cfgTierAnthropic.get(settings),
			cfgTierGoogle.get(settings),
		);
		return this.#realizesFastTier(model, tiers);
	}

	#realizesFastTier(model: Model, tiers: ServiceTierByFamily): boolean {
		const tier = serviceTierForModel(this.#host.settings, model, tiers);
		return tier === "ultrafast" ? shouldSendServiceTier(tier, model) : realizesPriorityServiceTier(tier, model);
	}

	/**
	 * Effective wire service-tier for a request to `model`. Fireworks models take
	 * the Priority serving path only when the Providers › Fireworks Tier setting
	 * is `"priority"` (and never for `-fast` variants, whose Fast serving path is
	 * mutually exclusive with Priority). Every other model resolves the live
	 * per-family tier map down to the entry for its family.
	 *
	 * An active model policy owns a family's tier only when its execution sets that
	 * family explicitly (`none` included). AA admission alone leaves the session's
	 * live `/fast` and `tier.*` selection in force.
	 */
	effectiveServiceTier(model: Model | undefined = this.#model): ServiceTier | undefined {
		if (!model) return undefined;
		const scope = getModelPresetExecutionScope(this.#host.settings);
		if (scope?.active) {
			// `tier` doubles as the admission check: a model the policy denies fails here, not at the provider.
			const owned = scope.tier(model);
			if (scope.ownsServiceTier(model)) return owned;
			// Typed (image/speech) runners expose no serving-tier knob under a policy.
			if (modelKind(model) !== "chat") return undefined;
		}
		return serviceTierForModel(this.#host.settings, model, this.#serviceTierByFamily);
	}

	/** The live per-family tier map, or `null` when empty (for session persistence). */
	serviceTierEntry(): ServiceTierByFamily | null {
		return Object.keys(this.#serviceTierByFamily).length > 0 ? this.#serviceTierByFamily : null;
	}

	/** Set one family's tier (or clear it with `undefined`); persists the change. */
	setServiceTierFamily(family: ServiceTierFamily, tier: ServiceTier | undefined): void {
		const scope = getModelPresetExecutionScope(this.#host.settings);
		if (scope?.ownsServiceTierFamily(family) && presetServiceTiers(scope.execution)[family] !== tier)
			throw new Error("The active model preset owns service tiers; switch or edit the preset first");
		if (this.#serviceTierByFamily[family] === tier) return;
		const next: ServiceTierByFamily = { ...this.#serviceTierByFamily };
		if (tier) next[family] = tier;
		else delete next[family];
		this.#applyServiceTierByFamily(next);
	}

	/** Replace the whole per-family tier map; persists + re-arms Anthropic fast mode. */
	#applyServiceTierByFamily(next: ServiceTierByFamily): void {
		// Re-arming Anthropic priority clears the per-session fast-mode auto-disable
		// so the next request actually carries `speed: "fast"` again.
		if (next.anthropic === "priority" && this.#serviceTierByFamily.anthropic !== "priority") {
			clearAnthropicFastModeFallback(this.#host.providerSessionState);
		}
		this.#serviceTierByFamily = next;
		this.#host.sessionManager.appendServiceTierChange(this.serviceTierEntry());
	}

	/**
	 * `/fast on|off` targets the family of the currently selected model: it sets
	 * (or clears) that family's `priority` tier. `off` also clears `ultrafast`.
	 * Returns `false` when the model has no service-tier family, or when it is an
	 * OpenAI-family model that cannot take `priority` (a Codex model whose
	 * discovered tier list omits it), so callers can report that fast mode is
	 * unavailable instead of claiming success.
	 */
	setFastMode(enabled: boolean): boolean {
		const model = this.#model;
		const family = model ? serviceTierFamily(model) : undefined;
		if (!model || !family) {
			this.#host.emitNotice(
				"info",
				"The current model has no service-tier control for /fast to toggle.",
				"priority",
			);
			return false;
		}
		if (!enabled) {
			const tier = this.#serviceTierByFamily[family];
			if (tier === "priority" || tier === "ultrafast") this.setServiceTierFamily(family, undefined);
			return true;
		}
		if (family === "openai" && !shouldSendServiceTier("priority", model)) {
			this.#host.emitNotice(
				"info",
				"The current model does not offer the priority (Fast) service tier.",
				"priority",
			);
			return false;
		}
		if (family === "anthropic" && this.#serviceTierByFamily.anthropic === "priority") {
			clearAnthropicFastModeFallback(this.#host.providerSessionState);
		}
		this.setServiceTierFamily(family, "priority");
		return true;
	}

	/**
	 * `/fast ultra` sets the OpenAI family to `ultrafast`. Enabling requires the
	 * active model to realize it (first-party OpenAI, or a Codex model whose
	 * discovery advertises the tier); otherwise the tier is left unchanged and
	 * `false` is returned. Disabling clears only an `ultrafast` selection.
	 */
	setUltrafastMode(enabled: boolean): boolean {
		const model = this.#model;
		if (!enabled) {
			if (this.#serviceTierByFamily.openai === "ultrafast") this.setServiceTierFamily("openai", undefined);
			return true;
		}
		if (!model || serviceTierFamily(model) !== "openai" || !shouldSendServiceTier("ultrafast", model)) {
			this.#host.emitNotice("info", "The current model does not offer the Ultrafast service tier.", "priority");
			return false;
		}
		this.setServiceTierFamily("openai", "ultrafast");
		return true;
	}

	toggleFastMode(): boolean {
		if (!this.setFastMode(!this.isFastModeEnabled())) return false;
		return this.isFastModeEnabled();
	}

	/**
	 * Get available thinking levels for current model.
	 */
	getAvailableThinkingLevels(): ReadonlyArray<Effort> {
		if (!this.#model) return [];
		const allowed = modelPresetAllowedEfforts(this.#host.settings, this.#model, this.#host.modelRole?.());
		const supported = getSupportedEfforts(this.#model);
		return allowed === undefined ? supported : supported.filter(effort => allowed.includes(effort));
	}
}
