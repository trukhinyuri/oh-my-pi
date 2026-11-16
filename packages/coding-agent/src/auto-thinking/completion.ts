import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import {
	type Context,
	completeSimple,
	Effort,
	type Model,
	resolveSimpleRequestPolicy,
	type SimpleStreamOptions,
} from "@oh-my-pi/pi-ai";
import type { ApiKeyResolver } from "@oh-my-pi/pi-ai/auth-retry";
import {
	AUTO_THINKING,
	type ConfiguredThinkingLevel,
	resolveThinkingLevelForModel,
	toReasoningEffort,
} from "@oh-my-pi/pi-tui/thinking";
import { logger } from "@oh-my-pi/pi-utils";
import {
	assertModelPresetCredential,
	assertModelPresetRequest,
	getModelPresetExecutionScope,
	type ModelPresetExecutionScope,
	modelPresetAllowedEfforts,
	modelPresetExecutionSettings,
	modelPresetRequiresExactServing,
	modelPresetThinkingPolicy,
} from "../config/model-preset-execution";
import type { ModelRegistry } from "../config/model-registry";
import { resolveRoleChain } from "../config/model-resolver";
import { roleCandidatePool } from "../config/model-roles";
import type { Settings } from "../config/settings";
import type { ClassifyDifficultyDeps } from "./classifier";
import { fixedPresetThinkingLevel, resolveAutoThinkingEffort } from "./policy";
import { AutoThinkingStepController } from "./steps";

/**
 * How the effort of an auxiliary request is chosen once AA eligibility applies.
 * - `"policy"` (default): the preset's effort. Fixed: exactly it. Auto: one Jev decision, unless the role's own
 *   selector names a level.
 * - `"clamp"`: as `"policy"`, except that auto makes no Jev call: the caller's `reasoning`, clamped into the
 *   permitted pool, or the lowest permitted effort when it names none. For paths that must not wait on a classifier.
 * - `"explicit"`: the caller's `reasoning`/`disableReasoning` is the user's own choice. It is sent as given, never
 *   replaced or classified, and request admission refuses it when the policy does not permit it.
 */
export type AuxiliaryEffortMode = "policy" | "clamp" | "explicit";

export interface AuxiliaryCompletionPolicy {
	registry: ModelRegistry;
	/** Owner of the policy scope. A session-scoped registry knows its owner, which then takes precedence. */
	settings?: Settings;
	/** Role whose admission, thinking and serving policy governs the request. */
	role: string;
	/** Receives the usage of an auto-thinking decision, for callers that keep a ledger. */
	onUsage?: ClassifyDifficultyDeps["onUsage"];
	/** How the effort is chosen under AA eligibility; see {@link AuxiliaryEffortMode}. Default `"policy"`. */
	effort?: AuxiliaryEffortMode;
}

/** Without a policy scope the caller's options come back as given, so defined options in are always defined out. */
export interface AuxiliaryRequestPolicy {
	(model: Model, context: Context, options: SimpleStreamOptions): SimpleStreamOptions | Promise<SimpleStreamOptions>;
	(
		model: Model,
		context: Context,
		options?: SimpleStreamOptions,
	): SimpleStreamOptions | undefined | Promise<SimpleStreamOptions>;
}

/**
 * Policy for one auxiliary chat operation (title, memory, repair, ...). Build it once per operation, outside
 * any transient-retry loop, so that every attempt of the same request reuses a single auto-thinking decision.
 *
 * Without an active model-execution scope the caller's options come back unchanged and synchronously.
 * Under one, the request is admitted at dispatch like the session's own stream: role and model, credential
 * provenance, the serving tier only when the scope owns it, no server-side fallback, and, when AA eligibility
 * applies, the policy's effort (see {@link AuxiliaryEffortMode}) plus final-request admission.
 */
export function createAuxiliaryRequestPolicy(policy: AuxiliaryCompletionPolicy): AuxiliaryRequestPolicy {
	const { registry, role } = policy;
	const steps = new AutoThinkingStepController();

	/** What the policy or the role's own selector requires of thinking: `auto`, a level, or nothing. */
	function requiredThinking(settings: Settings, model: Model): ConfiguredThinkingLevel | undefined {
		const thinking = modelPresetThinkingPolicy(settings);
		if (thinking?.mode === "fixed") return fixedPresetThinkingLevel(settings, model, role);
		// An explicit selector level outranks the mode, as it does when a session picks its initial level.
		const selected = resolveRoleChain(role, settings, roleCandidatePool(role, settings, registry)).find(
			candidate => candidate.model.provider === model.provider && candidate.model.id === model.id,
		)?.thinkingLevel;
		return selected ?? (thinking?.mode === "auto" ? AUTO_THINKING : undefined);
	}

	/** Sets the policy's effort on `requested`. An explicit effort stays the caller's and is only admitted afterwards. */
	async function applyEffort(
		settings: Settings,
		model: Model,
		context: Context,
		options: SimpleStreamOptions | undefined,
		requested: SimpleStreamOptions,
	): Promise<void> {
		if (policy.effort === "explicit") return;
		const level = requiredThinking(settings, model);
		if (level !== AUTO_THINKING) {
			const pinned = resolveThinkingLevelForModel(model, level);
			if (pinned === undefined) return;
			requested.reasoning = toReasoningEffort(pinned);
			requested.disableReasoning = pinned === ThinkingLevel.Off;
			requested.forceReasoningOff = false;
			return;
		}
		const effort =
			policy.effort === "clamp"
				? resolveAutoThinkingEffort({ settings, model, role }, options?.reasoning ?? Effort.Minimal)
				: await steps.resolve(
						context,
						{
							settings,
							registry,
							model,
							role,
							sessionId: options?.sessionId,
							signal: options?.signal,
							onUsage: policy.onUsage,
						},
						message => logger.warn(message),
						options?.toolChoice,
					);
		options?.signal?.throwIfAborted();
		if (effort === undefined) return;
		requested.reasoning = effort;
		requested.disableReasoning = false;
		requested.forceReasoningOff = false;
	}

	async function admit(
		settings: Settings,
		scope: ModelPresetExecutionScope,
		model: Model,
		context: Context,
		options: SimpleStreamOptions | undefined,
	): Promise<SimpleStreamOptions> {
		options?.signal?.throwIfAborted();
		scope.assertRole(role);
		scope.assertModel(model);
		const requested: SimpleStreamOptions = { ...options, disableServerSideFallback: true, minimizeEffort: false };
		// AA admission alone does not own the user's serving tier; only an explicit family does.
		if (scope.ownsServiceTier(model)) {
			requested.serviceTier = scope.tier(model);
			requested.requireServiceTier = true;
		}
		const key = requested.apiKey;
		if (typeof key === "function") {
			const guarded: ApiKeyResolver = async request => {
				const resolution = await key(request);
				// Undefined after a rejected or aborted attempt is the owner's stop signal, not a credential.
				if (resolution === undefined && (request.error !== undefined || request.signal?.aborted)) return undefined;
				assertModelPresetCredential(settings, model, resolution);
				return resolution;
			};
			requested.apiKey = guarded;
		} else {
			assertModelPresetCredential(settings, model, key);
		}
		// Without AA eligibility there is no effort or request regime to enforce.
		if (modelPresetAllowedEfforts(settings, model, role) === undefined) return requested;

		await applyEffort(settings, model, context, options, requested);

		assertModelPresetRequest(settings, { ...resolveSimpleRequestPolicy(model, requested), role });
		const onPayload = requested.onPayload;
		requested.onPayload = async (payload, payloadModel, signal) => {
			signal?.throwIfAborted();
			options?.signal?.throwIfAborted();
			assertModelPresetRequest(settings, { ...resolveSimpleRequestPolicy(model, requested, payload), role });
			const replacement = await onPayload?.(payload, payloadModel, signal);
			options?.signal?.throwIfAborted();
			assertModelPresetRequest(settings, {
				...resolveSimpleRequestPolicy(model, requested, replacement ?? payload),
				role,
			});
			return replacement;
		};
		return requested;
	}

	return ((model: Model, context: Context, options?: SimpleStreamOptions) => {
		const settings = modelPresetExecutionSettings(registry) ?? policy.settings;
		if (!settings) {
			// A scoped registry whose owner is unknown cannot be admitted: never send it unchecked.
			if (modelPresetRequiresExactServing(registry)) {
				return Promise.reject(new Error("Auxiliary request cannot be admitted: no settings own the model policy"));
			}
			return options;
		}
		const scope = getModelPresetExecutionScope(settings);
		return scope?.active ? admit(settings, scope, model, context, options) : options;
	}) as AuxiliaryRequestPolicy;
}

/** Drop-in `completeSimple` for one auxiliary operation, admitted by {@link createAuxiliaryRequestPolicy}. */
export function createPolicyCompletion(policy: AuxiliaryCompletionPolicy): typeof completeSimple {
	const prepare = createAuxiliaryRequestPolicy(policy);
	return ((model, context, options) => {
		const request = prepare(model, context, options);
		return request instanceof Promise
			? request.then(prepared => completeSimple(model, context, prepared))
			: completeSimple(model, context, request);
	}) as typeof completeSimple;
}
