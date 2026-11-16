import type { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Api, ApiKey, Model } from "@oh-my-pi/pi-ai";
import { roleDefaultModels } from "@oh-my-pi/pi-catalog/compat/behavior";
import type { AuxiliaryCompletionPolicy } from "../auto-thinking/completion";
import type { ApiKeyResolverRegistry } from "../config/api-key-resolver";
import { getModelPresetExecutionScope, scopeModelPresetRegistry } from "../config/model-preset-execution";
import { getModelPreset, syncSettingsModelPresetFromConfig } from "../config/model-presets";
import type { ModelRegistry } from "../config/model-registry";
import {
	getModelMatchPreferences,
	type ModelLookupRegistry,
	parseModelPattern,
	resolveModelRoleValue,
	resolveRoleSelection,
} from "../config/model-resolver";
import { CHAT_MODEL_ROLE_IDS } from "../config/model-roles";
import { cfgModelPreset } from "../config/model-settings";
import type { Settings } from "../config/settings";
import { concreteThinkingLevel, toReasoningEffort } from "@oh-my-pi/pi-tui/thinking";

export interface ResolvedCommitModel {
	model: Model<Api>;
	/**
	 * Resolver for the model's bearer: re-resolves on 401 / usage-limit so the
	 * whole commit pipeline (analysis, map/reduce, changelog) inherits the
	 * central force-refresh + account-rotation policy.
	 */
	apiKey: ApiKey;
	/**
	 * Level the selector names. `:auto` has no session classifier to resolve it, so it collapses to
	 * "no override": the model policy picks the effort, or the model's own default without one.
	 */
	thinkingLevel?: ThinkingLevel;
	/**
	 * What admits the requests sent to this model: the role it was resolved from (`commit` for a
	 * `--model` override). An effort the override names is the user's own, sent as given or refused.
	 */
	policy: Pick<AuxiliaryCompletionPolicy, "role" | "effort">;
}

/**
 * A standalone commit run has no session to capture the configured model preset, so it binds the
 * preset itself, as session startup does: roles, default thinking and execution policy. Settings a
 * session already pinned a policy on (the git overlay of a live session) keep that policy.
 */
export function bindCommitModelPreset(settings: Settings): void {
	const name = cfgModelPreset.get(settings);
	if (!name || getModelPresetExecutionScope(settings)?.pinned) return;
	if (syncSettingsModelPresetFromConfig(settings)) return;
	const lookup = getModelPreset(settings, name);
	throw new Error(
		lookup.kind === "found" && lookup.preset.availability
			? lookup.preset.availability.reason
			: `Cannot initialize model preset ${name}: ${lookup.kind}`,
	);
}

/** Registry limited to what the settings' model policy admits, so commit models resolve from that inventory. */
export function scopeCommitModelRegistry(settings: Settings, registry: ModelRegistry): ModelRegistry {
	const scope = getModelPresetExecutionScope(settings);
	return scope ? scopeModelPresetRegistry(registry, scope) : registry;
}

type CommitModelRegistry = ModelLookupRegistry &
	ApiKeyResolverRegistry & {
		getApiKey: (model: Model<Api>) => Promise<string | undefined>;
	};

export async function resolvePrimaryModel(
	override: string | undefined,
	settings: Settings,
	modelRegistry: CommitModelRegistry,
): Promise<ResolvedCommitModel> {
	const available = modelRegistry.getAvailable();
	const matchPreferences = getModelMatchPreferences(settings);
	const selection = override
		? undefined
		: resolveRoleSelection(["commit", "smol", ...CHAT_MODEL_ROLE_IDS], settings, available);
	const overridden = override ? resolveModelRoleValue(override, available, { settings, matchPreferences }) : undefined;
	const model = (overridden ?? selection)?.model;
	if (!model) {
		// The override's refusal (model policy, unknown selector) is the reason; keep it visible.
		const reason = overridden?.warning;
		throw new Error(
			reason ? `No model available for commit generation: ${reason}` : "No model available for commit generation",
		);
	}
	const apiKey = await modelRegistry.getApiKey(model);
	if (!apiKey) {
		throw new Error(`No API key available for model ${model.provider}/${model.id}`);
	}
	const thinkingLevel = concreteThinkingLevel((overridden ?? selection)?.thinkingLevel);
	return {
		model,
		apiKey: modelRegistry.resolver(model),
		thinkingLevel,
		policy:
			overridden?.explicitThinkingLevel && toReasoningEffort(thinkingLevel) !== undefined
				? { role: "commit", effort: "explicit" }
				: { role: selection?.role ?? "commit" },
	};
}

export async function resolveSmolModel(
	settings: Settings,
	modelRegistry: CommitModelRegistry,
	fallbackModel: Model<Api>,
	fallbackApiKey: ApiKey,
): Promise<ResolvedCommitModel> {
	const available = modelRegistry.getAvailable();
	const resolvedSmol = resolveRoleSelection(["smol"], settings, available);
	if (resolvedSmol?.model) {
		const apiKey = await modelRegistry.getApiKey(resolvedSmol.model);
		if (apiKey) {
			return {
				model: resolvedSmol.model,
				apiKey: modelRegistry.resolver(resolvedSmol.model),
				thinkingLevel: concreteThinkingLevel(resolvedSmol.thinkingLevel),
				policy: { role: "smol" },
			};
		}
	}

	const matchPreferences = getModelMatchPreferences(settings);
	for (const pattern of roleDefaultModels().smol) {
		const candidate = parseModelPattern(pattern, available, matchPreferences).model;
		if (!candidate) continue;
		const apiKey = await modelRegistry.getApiKey(candidate);
		if (apiKey) {
			return {
				model: candidate,
				apiKey: modelRegistry.resolver(candidate),
				policy: { role: "smol" },
			};
		}
	}

	return { model: fallbackModel, apiKey: fallbackApiKey, policy: { role: "smol" } };
}
