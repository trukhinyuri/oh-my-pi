/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { register, effect, operatorValue, type ScopeLike, type SettingValueOf } from "./registry";
import type { AuthAccountPolicies } from "@oh-my-pi/pi-ai/auth-storage";
import { setUnpausedProviders } from "@oh-my-pi/pi-ai/oauth";
import { authProviders } from "@oh-my-pi/pi-catalog/compat/auth";
import type {
	cfgDefaultThinkingLevel,
	cfgTierAdvisor,
	cfgTierAnthropic,
	cfgTierGoogle,
	cfgTierOpenai,
	cfgTierSubagent,
} from "../session/settings";
import type { ModelPresetExecution } from "./model-preset-execution";
import { isRecord } from "@oh-my-pi/pi-utils";
import { parseModelEligibilityPolicy, type ModelEligibilityPolicy } from "../routing/model-eligibility";

/** Complete retry policy owned by a preset; absent keys never inherit global chains. */
export type ModelPresetFallbackChains = Record<string, string[]>;

/** Shape validation shared by preset loading and the effective routing boundary. */
export function modelPresetFallbackChainsError(raw: unknown): string | undefined {
	if (!isRecord(raw)) return "`fallbackChains` is not a mapping";
	for (const [key, chain] of Object.entries(raw)) {
		if (key.trim() === "") return "`fallbackChains` contains an empty key";
		if (!Array.isArray(chain) || !chain.every(selector => typeof selector === "string" && selector.trim() !== "")) {
			return `\`fallbackChains.${key}\` is not an array of model selectors`;
		}
	}
	return undefined;
}

/** Display metadata for one model tag. */
export interface ModelTagDef {
	name: string;
	color?: string;
	/** If true, the role is functional but not shown in the model selector UI. */
	hidden?: boolean;
}

/** Model tags keyed by tag id (`modelTags`). */
export type ModelTagsSettings = Record<string, ModelTagDef>;

/**
 * The `tier.*` service-tier settings a preset records, keyed by the part after `tier.`
 * (`openai` is `tier.openai`). A key the preset leaves out keeps its setting on switch.
 */
export interface ModelPresetServiceTiers {
	openai?: SettingValueOf<typeof cfgTierOpenai>;
	anthropic?: SettingValueOf<typeof cfgTierAnthropic>;
	google?: SettingValueOf<typeof cfgTierGoogle>;
	subagent?: SettingValueOf<typeof cfgTierSubagent>;
	advisor?: SettingValueOf<typeof cfgTierAdvisor>;
}

/**
 * One saved model preset (`modelPresets.<name>`): the role assignments, default thinking level and
 * service tiers captured by `/modelpreset save` or the model hub, re-applied as a whole by
 * `/modelpreset switch`.
 */
export interface ModelPreset {
	modelRoles: Record<string, string>;
	/** `defaultThinkingLevel` at save time; absent in hand-written presets that leave it alone. */
	defaultThinkingLevel?: SettingValueOf<typeof cfgDefaultThinkingLevel>;
	/** `tier.*` settings at save time; absent in hand-written presets that leave the tiers alone. */
	serviceTiers?: ModelPresetServiceTiers;
	/** Complete retry policy while selected; omitted uses the original `retry.fallbackChains`. */
	fallbackChains?: ModelPresetFallbackChains;
	/** Captured routing/AA evidence and fixed-or-auto thinking contract; never inferred from role names. */
	execution?: ModelPresetExecution;
	availability?: { status: "unavailable"; reason: string };
}

const IS_TEST_RUNTIME = Boolean(process.env.NODE_ENV === "test" || process.env.BUN_ENV === "test");
const EMPTY_STRING_ARRAY: string[] = [];
const EMPTY_STRING_RECORD: Record<string, string> = {};
const DEFAULT_DISABLED_PROVIDERS: string[] = IS_TEST_RUNTIME ? EMPTY_STRING_ARRAY : ["litellm"];
const DEFAULT_PROVIDER_ORDER: string[] = IS_TEST_RUNTIME
	? EMPTY_STRING_ARRAY
	: [
			"google-antigravity",
			"openai-codex",
			"anthropic",
			"kimi-code",
			"cursor",
			"github-copilot",
			"gitlab-duo",
			"openrouter",
		];
// Upstream behaviour: no built-in role pins. Roles are user configuration; an unset role resolves
// through the active model and the provider defaults.
const DEFAULT_MODEL_ROLES: Record<string, string> = EMPTY_STRING_RECORD;
const DEFAULT_CYCLE_ORDER: string[] = ["smol", "default", "slow"];
const EMPTY_MODEL_TAGS_RECORD: ModelTagsSettings = {};
const EMPTY_MODEL_PRESETS_RECORD: Record<string, ModelPreset> = {};
const EMPTY_AUTH_ACCOUNT_POLICIES: AuthAccountPolicies = [];

// Auth broker — credentials proxied through a remote `omp auth-broker serve`
// host. Hidden from the UI; populate via env vars or hand-edited config.yml. Env takes
// precedence so per-machine overrides remain trivial. The connection itself is resolved by
// `@oh-my-pi/pi-ai/auth-broker/discover` from env + global config.yml only (project layers
// never redirect credentials); these definitions own validation, CLI, and `cfg://` display.
export const cfgAuthBrokerUrl = register({
	id: "auth.broker.url",
	type: "string",
	default: undefined,
	env: "OMP_AUTH_BROKER_URL",
});

export const cfgAuthBrokerToken = register({
	id: "auth.broker.token",
	type: "string",
	default: undefined,
	env: "OMP_AUTH_BROKER_TOKEN",
	credential: true,
});

export const cfgAuthAccountPolicies = register({
	id: "auth.accountPolicies",
	type: "array",
	default: EMPTY_AUTH_ACCOUNT_POLICIES,
});

/**
 * Least-loaded account assignment: a new session or subagent takes the healthy
 * account serving the fewest active sessions (this process and every omp
 * process sharing the credential store), then stays on it.
 */
export const cfgAuthLoadBalance = register({
	id: "auth.loadBalance",
	type: "boolean",
	default: true,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Spread Parallel Sessions Across Accounts",
		description:
			"New sessions and subagents start on the least-busy healthy account of a provider (ties: the usage ranking), then keep it. Off: session-id hash and usage ranking only",
	},
});

/** How long a session keeps counting toward its account's load after its last request. */
export const cfgAuthLoadBalanceWindowSec = register({
	id: "auth.loadBalanceWindowSec",
	type: "number",
	default: 300,
});

/** `AuthStorageOptions.loadBalance` from the effective settings (coding agent and auth gateway alike). */
export function authLoadBalanceOptions(settings: ScopeLike): { enabled: boolean; activeWindowMs: number } {
	return {
		enabled: cfgAuthLoadBalance.get(settings),
		activeWindowMs: cfgAuthLoadBalanceWindowSec.get(settings) * 1000,
	};
}

/** Providers the auth rules pause (`disabled "<reason>"`), offered as opt-back-in choices. */
const PAUSED_PROVIDER_CHOICES = authProviders()
	.filter(provider => provider.disabled !== undefined)
	.map(provider => ({ value: provider.id, label: provider.name, description: provider.disabled }));

/**
 * Paused providers the user turns back on, accepting the risk their pause reason names. Read
 * through {@link cfgOperatorUnpausedProviders}: a project layer never turns a paused provider on.
 */
export const cfgAuthUnpausedProviders = register({
	id: "auth.unpausedProviders",
	type: "array",
	default: EMPTY_STRING_ARRAY,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Unpaused Providers",
		description:
			"Turn providers we paused back on: login, token refresh and stored credentials work again. Each pause names the account risk you accept. Project settings cannot set this",
		options: PAUSED_PROVIDER_CHOICES,
		// The editor writes the global layer; hide it while a project layer supplies a (disregarded) list.
		condition: "unpausedProvidersNotProject",
	},
});

/** `auth.unpausedProviders` from operator layers only; the value the process applies. */
export const cfgOperatorUnpausedProviders = operatorValue(cfgAuthUnpausedProviders);
effect(cfgOperatorUnpausedProviders, setUnpausedProviders);

export const cfgEnabledModels = register({
	id: "enabledModels",
	type: "array",
	default: EMPTY_STRING_ARRAY,
	pathScoped: { valuesKey: "models" },
});

export const cfgEnabledProviders = register({
	id: "enabledProviders",
	type: "array",
	default: EMPTY_STRING_ARRAY,
	pathScoped: { valuesKey: "providers" },
});

export const cfgDisabledProviders = register({
	id: "disabledProviders",
	type: "array",
	default: DEFAULT_DISABLED_PROVIDERS,
	pathScoped: { valuesKey: "providers" },
});

export const cfgModelRoleStorage = register({
	id: "modelRoleStorage",
	type: "enum",
	values: ["global", "project"] as const,
	default: "global",
	ui: {
		tab: "model",
		group: "Prompt",
		label: "Model Role Storage",
		description: "Where model selector role assignments are saved",
		options: [
			{
				value: "global",
				label: "Global",
				description: "Save role models in the active profile config (current behavior)",
			},
			{
				value: "project",
				label: "Per-project",
				description: "Save project role models in .omp/config.yml; missing project roles use global defaults",
			},
		],
	},
});

export const cfgModelRoles = register({ id: "modelRoles", type: "record", default: DEFAULT_MODEL_ROLES });

/** Global exact AA contract; captured sessions retain their original source receipt. */
export const cfgModelAAEligibility = register({
	id: "modelAAEligibility",
	type: "record",
	default: {} as Partial<ModelEligibilityPolicy>,
	validate: raw => {
		if (raw === undefined || raw === null || (isRecord(raw) && Object.keys(raw).length === 0)) return;
		parseModelEligibilityPolicy(raw);
	},
});

/** Default for new sessions only; active sessions retain their captured execution policy. */
export const cfgModelPreset = register({ id: "modelPreset", type: "string", default: undefined });

/** Total provider budget for one native judge candidate, including setup and retries. */
export const cfgJudgmentAttemptTimeoutMs = register({
	id: "judgment.attemptTimeoutMs",
	type: "number",
	default: 3_000,
	validate: raw => {
		if (raw === undefined || raw === null) return;
		if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw <= 0) {
			throw new Error("judgment.attemptTimeoutMs must be a positive safe integer");
		}
	},
});

/** Named model presets; no settings-panel UI — managed by `/modelpreset` and the model hub. */
export const cfgModelPresets = register({
	id: "modelPresets",
	type: "record",
	default: EMPTY_MODEL_PRESETS_RECORD,
});

/** Explicit selection, independent of matching roles (two presets can have identical roles). */
export const cfgActiveModelPreset = register({ id: "activeModelPreset", type: "string", default: "" });
/** Exact `provider/id` selectors the operator picked by hand; an active preset execution admits them beside its allowlist. */
export const cfgModelPresetManualModels = register({
	id: "modelPresetManualModels",
	type: "array",
	default: EMPTY_STRING_ARRAY,
});

/** Internal, session-only snapshot for child routing and revival; never written globally. */
export const cfgRetryFallbackPolicy = register({
	id: "retry.fallbackPolicy",
	type: "record",
	default: {} as { chains?: ModelPresetFallbackChains },
	validate: raw => {
		if (raw === undefined || raw === null) return;
		if (!isRecord(raw) || Object.keys(raw).some(key => key !== "chains")) {
			throw new Error("retry.fallbackPolicy must contain only an optional chains mapping");
		}
		if (raw.chains === undefined) return;
		const error = modelPresetFallbackChainsError(raw.chains);
		if (error) throw new Error(`retry.fallbackPolicy: ${error}`);
	},
});

export const cfgModelTags = register({ id: "modelTags", type: "record", default: EMPTY_MODEL_TAGS_RECORD });

export const cfgModelProviderOrder = register({
	id: "modelProviderOrder",
	type: "array",
	default: DEFAULT_PROVIDER_ORDER,
});

export const cfgCycleOrder = register({ id: "cycleOrder", type: "array", default: DEFAULT_CYCLE_ORDER });
