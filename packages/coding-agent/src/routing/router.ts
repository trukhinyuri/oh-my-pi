/**
 * Capacity-aware, quality-preserving model router across subscription pools.
 */
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import { Effort, THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { formatModelSelectorValue, parseModelString } from "@oh-my-pi/pi-tui/overlays/model-selector";
import { AUTO_THINKING, type ConfiguredThinkingLevel, modelSupportsEffortCeiling } from "@oh-my-pi/pi-tui/thinking";
import type { OAuthAccountPools } from "../config/account-pools";
import { modelPresetExecutionPinsDefault } from "../config/model-preset-execution";
import type { ModelRegistry } from "../config/model-registry";
import {
	disabledProviderIds,
	filterAvailableModelsByEnabledPatterns,
	formatModelStringWithRouting,
	resolveConfiguredModelPatterns,
	resolveModelRoleValue,
} from "../config/model-resolver";
import { cfgEnabledModels } from "../config/model-settings";
import type { Settings } from "../config/settings";
import { getRetryFallbackChains, parseRetryFallbackSelector } from "../session/retry-fallback-chains";
import {
	adoptExternalCredentials,
	type CandidateCapacitySnapshot,
	incrementProviderInFlight,
	sampleCandidateCapacity,
} from "./capacity";
import {
	ArtificialAnalysisClient,
	type QualityComparison,
	QualityIndex,
	type QualityScore,
	type QualitySource,
} from "./quality-index";
import {
	cfgRoutingEnabled,
	cfgRoutingExpandCandidates,
	cfgRoutingQualityTolerance,
	cfgRoutingSwitchThreshold,
} from "./settings";

export const CAPACITY_ROUTER_MARKER = "CAPACITY_ROUTER_R1_20261106";

const DEFAULT_SWITCH_THRESHOLD = 0.35;
const DEFAULT_QUALITY_TOLERANCE = 0;
const WEIGHT_EPSILON = 1e-9;

export type RouterModelRegistry = Pick<
	ModelRegistry,
	"getAvailable" | "find" | "hasConfiguredAuth" | "isSelectorSuppressed" | "getApiKey"
> & {
	authStorage?: AuthStorage;
	catalogRevision?: number;
};

export interface RoutedCandidate {
	selector: string;
	model: Model<Api>;
	effort?: ConfiguredThinkingLevel;
	isPrimary: boolean;
	capacity: CandidateCapacitySnapshot;
	quality?: QualityScore;
	comparison: QualityComparison;
}

export interface RouteModelsParams {
	role?: string;
	patterns: readonly string[];
	settings?: Settings;
	registry: RouterModelRegistry;
	authStorage?: AuthStorage;
	sessionId?: string;
	accountPools?: OAuthAccountPools;
	parentModel?: string | Model<Api>;
	effortCeiling?: Effort;
	contextFitsModel?: (model: Model<Api>) => boolean;
	expandCandidates?: boolean;
	qualityIndex?: QualityIndex;
	/** When true, increments the in-process in-flight counter for the chosen provider and returns `releasePlacement`. */
	recordPlacement?: boolean;
	/** When true, the caller already observed the primary as ineligible (e.g. usage-preflight fallback). */
	primaryIneligible?: boolean;
	signal?: AbortSignal;
}

export interface RouteModelsResult {
	patterns: string[];
	note?: string;
	chosen?: RoutedCandidate;
	candidates?: readonly RoutedCandidate[];
	releasePlacement?: () => void;
}

interface CandidateEntry {
	selector: string;
	model: Model<Api>;
	effort?: ConfiguredThinkingLevel;
	isPrimary: boolean;
	/** Named by the caller's patterns or a fallback chain, not discovered by candidate expansion. */
	declared: boolean;
	index: number;
}

interface CachedScopeEntry {
	firstModel: Model<Api> | undefined;
	lastModel: Model<Api> | undefined;
	rawAvailableLen: number;
	catalogRevision: number | undefined;
	credGeneration: number | undefined;
	enabledKey: string;
	disabledKey: string;
	available: Model<Api>[];
	scoped: Model<Api>[];
	availableByKey: Map<string, Model<Api>>;
}

const scopeCacheByRegistry = new WeakMap<object, CachedScopeEntry>();
const aaClientByOwner = new WeakMap<object, ArtificialAnalysisClient>();
const qualityIndexByRegistry = new WeakMap<object, QualityIndex>();
const qualityIndexByRegistryAndSettings = new WeakMap<object, WeakMap<object, QualityIndex>>();

function getDefaultQualityIndex(
	registry: RouterModelRegistry,
	settings: Settings | undefined,
	authStorage: AuthStorage | undefined,
): QualityIndex {
	const ownerKey: object = authStorage ?? registry;
	let aaClient = aaClientByOwner.get(ownerKey);
	if (!aaClient) {
		aaClient = new ArtificialAnalysisClient({ authStorage });
		aaClientByOwner.set(ownerKey, aaClient);
	}
	if (!settings) {
		let cached = qualityIndexByRegistry.get(registry);
		if (!cached) {
			cached = new QualityIndex({ authStorage, aaClient });
			qualityIndexByRegistry.set(registry, cached);
		}
		return cached;
	}
	let bySettings = qualityIndexByRegistryAndSettings.get(registry);
	if (!bySettings) {
		bySettings = new WeakMap<object, QualityIndex>();
		qualityIndexByRegistryAndSettings.set(registry, bySettings);
	}
	let cached = bySettings.get(settings);
	if (!cached) {
		cached = new QualityIndex({ settings, authStorage, aaClient });
		bySettings.set(settings, cached);
	}
	return cached;
}

function getAvailableAndScopedModels(
	registry: RouterModelRegistry,
	settings: Settings | undefined,
): { available: Model<Api>[]; scoped: Model<Api>[]; availableByKey: Map<string, Model<Api>> } {
	const disabled = disabledProviderIds(settings);
	const enabledPatterns = settings ? (cfgEnabledModels.get(settings) ?? []) : [];
	const catalogRev = registry.catalogRevision;
	const credGen = registry.authStorage?.credentials?.generation;
	const enabledKey = enabledPatterns.join("\u0001");
	const disabledKey = [...disabled].sort().join("\u0001");
	const cached = scopeCacheByRegistry.get(registry);
	const rawAvailable = registry.getAvailable();
	const firstModel = rawAvailable[0];
	const lastModel = rawAvailable[rawAvailable.length - 1];
	if (
		cached &&
		cached.rawAvailableLen === rawAvailable.length &&
		cached.firstModel === firstModel &&
		cached.lastModel === lastModel &&
		cached.catalogRevision === catalogRev &&
		cached.credGeneration === credGen &&
		cached.enabledKey === enabledKey &&
		cached.disabledKey === disabledKey
	) {
		return {
			available: cached.available,
			scoped: cached.scoped,
			availableByKey: cached.availableByKey,
		};
	}

	const available = disabled.size === 0 ? rawAvailable : rawAvailable.filter(model => !disabled.has(model.provider));
	const availableByKey = new Map<string, Model<Api>>();
	for (const model of available) {
		availableByKey.set(`${model.provider}/${model.id}`, model);
	}
	const scoped =
		enabledPatterns.length > 0
			? filterAvailableModelsByEnabledPatterns(available, enabledPatterns, settings)
			: available;
	scopeCacheByRegistry.set(registry, {
		firstModel,
		lastModel,
		rawAvailableLen: rawAvailable.length,
		catalogRevision: catalogRev,
		credGeneration: credGen,
		enabledKey,
		disabledKey,
		available,
		scoped,
		availableByKey,
	});
	return { available, scoped, availableByKey };
}

function resolveCandidatePattern(
	pattern: string,
	registry: RouterModelRegistry,
	availableModels: Model<Api>[],
	availableByKey: ReadonlyMap<string, Model<Api>>,
	settings: Settings | undefined,
	disabled: ReadonlySet<string>,
	allowCatalogFallback = false,
): { model: Model<Api>; effort?: ConfiguredThinkingLevel } | undefined {
	const trimmed = pattern.trim();
	if (!trimmed) return undefined;

	const parsed = parseRetryFallbackSelector(trimmed, registry);
	if (parsed && !trimmed.includes("*")) {
		if (disabled.has(parsed.provider)) return undefined;
		const exactAvailable = availableByKey.get(`${parsed.provider}/${parsed.id}`);
		if (exactAvailable) {
			return {
				model: exactAvailable,
				effort: parsed.thinkingLevel,
			};
		}
		if (allowCatalogFallback) {
			const catalogModel = registry.find(parsed.provider, parsed.id);
			if (catalogModel) {
				return {
					model: catalogModel,
					effort: parsed.thinkingLevel,
				};
			}
		}
	}

	const resolved = resolveModelRoleValue(trimmed, availableModels, { settings });
	if (resolved.model && !disabled.has(resolved.model.provider)) {
		return {
			model: resolved.model,
			effort: resolved.explicitThinkingLevel ? resolved.thinkingLevel : parsed?.thinkingLevel,
		};
	}

	return undefined;
}

function candidateSupportsEffort(
	model: Model<Api>,
	effort: ConfiguredThinkingLevel | undefined,
	effortCeiling: Effort | undefined,
	requiresReasoning = false,
): boolean {
	if (effortCeiling !== undefined && !modelSupportsEffortCeiling(model, effortCeiling)) {
		return false;
	}
	if (effort === "off") {
		return true;
	}
	if (requiresReasoning && !model.reasoning) {
		return false;
	}
	if (effort === undefined || effort === "inherit" || effort === AUTO_THINKING) {
		return true;
	}
	const concrete = effort as Effort;
	if (effortCeiling !== undefined) {
		const requestedIdx = THINKING_EFFORTS.indexOf(concrete);
		const ceilingIdx = THINKING_EFFORTS.indexOf(effortCeiling);
		if (requestedIdx !== -1 && ceilingIdx !== -1 && requestedIdx > ceilingIdx) {
			return false;
		}
	}
	if (!model.reasoning) {
		return false;
	}
	const supported = getSupportedEfforts(model);
	if (supported.length === 0) {
		return true;
	}
	return supported.includes(concrete);
}

function extractParentProvider(parentModel: string | Model<Api> | undefined): string | undefined {
	if (!parentModel) return undefined;
	if (typeof parentModel !== "string") {
		return parentModel.provider;
	}
	const trimmed = parentModel.trim();
	const slash = trimmed.indexOf("/");
	return slash > 0 ? trimmed.slice(0, slash) : undefined;
}

function formatRouteNote(chosen: RoutedCandidate, primary: RoutedCandidate, qualityIndex: QualityIndex): string {
	const action =
		chosen.selector === primary.selector
			? `kept primary ${chosen.selector}`
			: `routed ${primary.selector} -> ${chosen.selector}`;
	const chosenWeight = chosen.capacity.weight.toFixed(2);
	const primaryWeight = primary.capacity.weight.toFixed(2);
	const source: QualitySource | "identity" | "unscored" =
		chosen.comparison.source ?? chosen.quality?.source ?? primary.quality?.source ?? "unscored";
	const chosenScoreVal =
		chosen.comparison.aScore ??
		chosen.quality?.value ??
		(chosen.comparison.source && chosen.comparison.source !== "identity"
			? qualityIndex.scoreOnSource(chosen.model, chosen.effort, chosen.comparison.source)
			: undefined);
	const primaryScoreVal =
		chosen.comparison.bScore ??
		primary.quality?.value ??
		(chosen.comparison.source && chosen.comparison.source !== "identity"
			? qualityIndex.scoreOnSource(primary.model, primary.effort, chosen.comparison.source)
			: undefined);
	const scoreText =
		chosenScoreVal !== undefined && primaryScoreVal !== undefined
			? `${chosenScoreVal.toFixed(1)} vs ${primaryScoreVal.toFixed(1)}`
			: chosenScoreVal !== undefined
				? `${chosenScoreVal.toFixed(1)}`
				: "equal";
	// A preset's declared fallback may share no quality scale with its default; never print it as equal.
	if (chosen.comparison.relation === "unknown") {
		return `[${CAPACITY_ROUTER_MARKER}] ${action} (weight ${chosenWeight} vs ${primaryWeight}, quality incomparable)`;
	}
	return `[${CAPACITY_ROUTER_MARKER}] ${action} (weight ${chosenWeight} vs ${primaryWeight}, quality ${source}: ${scoreText})`;
}

/**
 * Route model patterns across equivalent-quality models in connected subscription pools.
 */
export async function routeModels(params: RouteModelsParams): Promise<RouteModelsResult> {
	const {
		role,
		patterns,
		settings,
		registry,
		sessionId,
		accountPools,
		parentModel,
		effortCeiling,
		contextFitsModel,
		recordPlacement,
		signal,
	} = params;

	if (settings && !cfgRoutingEnabled.get(settings)) {
		return { patterns: [...patterns] };
	}

	const authStorage = params.authStorage ?? registry.authStorage;
	await adoptExternalCredentials(authStorage);

	const expandedPatterns: string[] = [];
	for (const raw of patterns) {
		const trimmed = raw.trim();
		if (!trimmed) continue;
		const expanded = settings ? resolveConfiguredModelPatterns(trimmed, settings) : [trimmed];
		if (expanded && expanded.length > 0) {
			expandedPatterns.push(...expanded);
		} else {
			expandedPatterns.push(trimmed);
		}
	}
	if (expandedPatterns.length === 0 && role && settings) {
		const roleVal = settings.getModelRole(role);
		const expanded = resolveConfiguredModelPatterns(roleVal, settings);
		if (expanded && expanded.length > 0) {
			expandedPatterns.push(...expanded);
		}
	}
	if (expandedPatterns.length === 0) {
		return { patterns: [...patterns] };
	}

	const disabled = disabledProviderIds(settings);
	const {
		available: availableModels,
		scoped: scopedModels,
		availableByKey,
	} = getAvailableAndScopedModels(registry, settings);

	// Find the primary model: prefer live available models, falling back to
	// catalog lookup so an unauthenticated/depleted primary still anchors quality.
	let primaryResolved: { model: Model<Api>; effort?: ConfiguredThinkingLevel; pattern: string } | undefined;
	for (const pattern of expandedPatterns) {
		const resolved =
			resolveCandidatePattern(pattern, registry, availableModels, availableByKey, settings, disabled, false) ??
			resolveCandidatePattern(pattern, registry, availableModels, availableByKey, settings, disabled, true);
		if (resolved) {
			primaryResolved = { ...resolved, pattern };
			break;
		}
	}

	if (!primaryResolved) {
		return { patterns: [...patterns] };
	}

	const primaryModel = primaryResolved.model;
	const primaryEffort = primaryResolved.effort;
	const primarySelector = formatModelSelectorValue(formatModelStringWithRouting(primaryModel), primaryEffort);

	const candidates: CandidateEntry[] = [];
	const seenKeys = new Set<string>();

	const addCandidate = (
		model: Model<Api>,
		effort: ConfiguredThinkingLevel | undefined,
		isPrimary: boolean,
		declared: boolean,
	) => {
		if (disabled.has(model.provider)) return;
		const effectiveEffort = effort ?? primaryEffort;
		const selector = formatModelSelectorValue(formatModelStringWithRouting(model), effectiveEffort);
		const dedupKey = `${model.provider}/${model.id}:${effectiveEffort ?? ""}`;
		if (seenKeys.has(dedupKey)) return;
		seenKeys.add(dedupKey);
		candidates.push({
			selector,
			model,
			effort: effectiveEffort,
			isPrimary,
			declared,
			index: candidates.length,
		});
	};

	addCandidate(primaryModel, primaryEffort, true, true);

	for (const pattern of expandedPatterns) {
		const resolved = resolveCandidatePattern(pattern, registry, availableModels, availableByKey, settings, disabled);
		if (resolved) {
			addCandidate(resolved.model, resolved.effort, false, true);
		}
	}

	if (settings) {
		const chains = getRetryFallbackChains(settings);
		const chainKeys: string[] = [];
		if (role && Array.isArray(chains[role])) {
			chainKeys.push(role);
		}
		if (Array.isArray(chains[primarySelector])) {
			chainKeys.push(primarySelector);
		}
		const basePrimary = `${primaryModel.provider}/${primaryModel.id}`;
		if (basePrimary !== primarySelector && Array.isArray(chains[basePrimary])) {
			chainKeys.push(basePrimary);
		}
		if (!role && Array.isArray(chains.default)) {
			chainKeys.push("default");
		}
		for (const key of chainKeys) {
			const entries = chains[key];
			if (!Array.isArray(entries)) continue;
			for (const entry of entries) {
				const resolved = resolveCandidatePattern(
					entry,
					registry,
					availableModels,
					availableByKey,
					settings,
					disabled,
				);
				if (resolved) {
					addCandidate(resolved.model, resolved.effort, false, true);
				}
			}
		}
	}

	const shouldExpand = params.expandCandidates ?? (settings ? cfgRoutingExpandCandidates.get(settings) : true);
	if (shouldExpand) {
		for (const model of scopedModels) {
			addCandidate(model, primaryEffort, false, false);
		}
	}

	const qualityIndex = params.qualityIndex ?? getDefaultQualityIndex(registry, settings, authStorage);
	await qualityIndex.aaClient.ensureDiskLoaded();
	const qualityTolerance = settings ? cfgRoutingQualityTolerance.get(settings) : DEFAULT_QUALITY_TOLERANCE;
	const switchThreshold = settings ? cfgRoutingSwitchThreshold.get(settings) : DEFAULT_SWITCH_THRESHOLD;
	const pinsDefault = settings !== undefined && modelPresetExecutionPinsDefault(settings);
	const primaryQuality = qualityIndex.score(primaryModel, primaryEffort);
	const primaryTarget = { model: primaryModel, effort: primaryEffort };
	const primaryRequiresReasoning = Boolean(primaryModel.reasoning && primaryEffort !== "off");
	const primaryContextWindow =
		typeof primaryModel.contextWindow === "number" && primaryModel.contextWindow > 0
			? primaryModel.contextWindow
			: undefined;
	// Filter to quality-equivalent candidates that also pass synchronous structural exclusions.
	const equivalentEntries: Array<{
		entry: CandidateEntry;
		comparison: QualityComparison;
		quality?: QualityScore;
	}> = [];

	for (const entry of candidates) {
		if (entry.isPrimary) {
			equivalentEntries.push({
				entry,
				comparison: {
					relation: "equal",
					delta: 0,
					source: primaryQuality?.source ?? "identity",
					aScore: primaryQuality?.value,
					bScore: primaryQuality?.value,
				},
				quality: primaryQuality,
			});
			continue;
		}

		// Live catalog verification: model must exist in the current live available catalog.
		if (!availableByKey.has(`${entry.model.provider}/${entry.model.id}`)) {
			continue;
		}
		// Effort support & ceiling exclusion.
		if (!candidateSupportsEffort(entry.model, entry.effort, effortCeiling, primaryRequiresReasoning)) {
			continue;
		}

		const comparison = qualityIndex.compare({ model: entry.model, effort: entry.effort }, primaryTarget);
		// Context window exclusion: a candidate standing in for a usable primary must not shrink its window.
		// A preset's declared fallback serves only once the default has no capacity, so only the live
		// context (`contextFitsModel`) rules it out.
		const declaredFallback = pinsDefault && entry.declared && comparison.source !== "identity";
		if (primaryContextWindow !== undefined && !declaredFallback) {
			const candidateCw =
				typeof entry.model.contextWindow === "number" && entry.model.contextWindow > 0
					? entry.model.contextWindow
					: undefined;
			if (candidateCw !== undefined && candidateCw < primaryContextWindow) {
				continue;
			}
		}
		if (contextFitsModel && !contextFitsModel(entry.model)) {
			continue;
		}

		if (comparison.source === "identity") {
			equivalentEntries.push({
				entry,
				comparison,
				quality: qualityIndex.score(entry.model, entry.effort),
			});
			continue;
		}
		if (pinsDefault) {
			// A preset owns its fallback list and AA admission: quality neither filters nor reorders a
			// declared fallback, and a model the preset never named is no fallback at all.
			if (!entry.declared) continue;
		} else {
			if (comparison.relation === "unknown" || comparison.delta === undefined) {
				// Unknown quality comparison: substitute only identity-equal models.
				continue;
			}
			// routing.qualityTolerance widens only a chain the user listed: a candidate found by
			// expanding the live catalog must match or beat the primary, so routing never reaches
			// a weaker model nobody named (B-sessions 11-09 "fallback на слабые модели").
			if (comparison.delta + WEIGHT_EPSILON < -(entry.declared ? qualityTolerance : 0)) {
				// Lower quality than primary beyond tolerance: never promote ahead of primary.
				continue;
			}
		}
		equivalentEntries.push({
			entry,
			comparison,
			quality:
				comparison.aScore !== undefined && comparison.source
					? { value: comparison.aScore, source: comparison.source }
					: qualityIndex.score(entry.model, entry.effort),
		});
	}

	if (params.primaryIneligible && equivalentEntries.length <= 1) {
		return { patterns: [...patterns] };
	}

	// Sample capacity across all equivalent candidates in parallel.
	const primaryInLiveCatalog = availableByKey.has(`${primaryModel.provider}/${primaryModel.id}`);
	const primarySupportsEffort = candidateSupportsEffort(primaryModel, primaryEffort, effortCeiling);
	const primaryFitsContext = contextFitsModel ? contextFitsModel(primaryModel) : true;

	const routedCandidates: RoutedCandidate[] = await Promise.all(
		equivalentEntries.map(async ({ entry, comparison, quality }): Promise<RoutedCandidate> => {
			if (entry.isPrimary && params.primaryIneligible) {
				return {
					selector: entry.selector,
					model: entry.model,
					effort: entry.effort,
					isPrimary: true,
					capacity: {
						provider: entry.model.provider,
						modelId: entry.model.id,
						authenticated: true,
						suppressed: false,
						outsideAccountPool: false,
						state: "depleted",
						remainingFraction: 0,
						healthyAccounts: 0,
						reserveAccounts: 0,
						totalUsableAccounts: 0,
						inFlight: 0,
						weight: 0,
						eligible: false,
					},
					quality,
					comparison,
				};
			}
			const capacity = await sampleCandidateCapacity(entry.model, entry.selector, {
				registry,
				authStorage,
				settings,
				sessionId,
				accountPools,
				signal,
				skipExternalPoll: true,
			});
			if (entry.isPrimary && (!primaryInLiveCatalog || !primarySupportsEffort || !primaryFitsContext)) {
				return {
					selector: entry.selector,
					model: entry.model,
					effort: entry.effort,
					isPrimary: true,
					capacity: { ...capacity, weight: 0, eligible: false },
					quality,
					comparison,
				};
			}
			return {
				selector: entry.selector,
				model: entry.model,
				effort: entry.effort,
				isPrimary: entry.isPrimary,
				capacity,
				quality,
				comparison,
			};
		}),
	);

	const primaryCandidate = routedCandidates[0]!;
	const eligibleEquivalents = routedCandidates.filter(candidate => candidate.capacity.eligible);

	if (eligibleEquivalents.length === 0) {
		return { patterns: [...patterns] };
	}

	const parentProvider = extractParentProvider(parentModel);

	const compareCandidates = (a: RoutedCandidate, b: RoutedCandidate): number => {
		const weightDiff = b.capacity.weight - a.capacity.weight;
		if (Math.abs(weightDiff) > WEIGHT_EPSILON) return weightDiff;
		if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
		if (parentProvider) {
			const aParent = a.model.provider === parentProvider;
			const bParent = b.model.provider === parentProvider;
			if (aParent !== bParent) return aParent ? -1 : 1;
		}
		if (
			a.comparison.source &&
			a.comparison.source === b.comparison.source &&
			a.comparison.delta !== undefined &&
			b.comparison.delta !== undefined
		) {
			const deltaDiff = b.comparison.delta - a.comparison.delta;
			if (Math.abs(deltaDiff) > WEIGHT_EPSILON) return deltaDiff;
		} else {
			const direct = qualityIndex.compare(
				{ model: a.model, effort: a.effort },
				{ model: b.model, effort: b.effort },
			);
			if (direct.delta !== undefined && Math.abs(direct.delta) > WEIGHT_EPSILON) {
				return -direct.delta;
			}
		}
		return 0;
	};

	// Hysteresis: an eligible primary stays unless the best candidate outweighs it beyond the switch threshold.
	const keepPrimaryUnlessOutweighed = (best: RoutedCandidate): RoutedCandidate => {
		const effectiveSwitchThreshold = primaryCandidate.capacity.inFlight > 0 ? 1 : switchThreshold;
		return primaryCandidate.capacity.eligible &&
			primaryCandidate.capacity.weight + WEIGHT_EPSILON >= effectiveSwitchThreshold * best.capacity.weight
			? primaryCandidate
			: best;
	};

	let chosen: RoutedCandidate;
	let rankedGroups: RoutedCandidate[][];
	if (pinsDefault) {
		// The declared default is balanced only across routes of its own identity; every other model is a
		// fallback taken in declared order (routedCandidates keep insertion order) once no route has capacity.
		const defaultRoutes = eligibleEquivalents.filter(
			candidate => candidate.isPrimary || candidate.comparison.source === "identity",
		);
		const declaredFallbacks = eligibleEquivalents.filter(
			candidate => !candidate.isPrimary && candidate.comparison.source !== "identity",
		);
		defaultRoutes.sort(compareCandidates);
		chosen = defaultRoutes.length > 0 ? keepPrimaryUnlessOutweighed(defaultRoutes[0]!) : declaredFallbacks[0]!;
		rankedGroups = [defaultRoutes, declaredFallbacks];
	} else {
		const nonDegradingEquivalents = eligibleEquivalents.filter(
			candidate =>
				candidate.isPrimary ||
				candidate.comparison.source === "identity" ||
				(candidate.comparison.delta ?? 0) >= -WEIGHT_EPSILON,
		);
		const toleratedDegradedEquivalents = eligibleEquivalents.filter(
			candidate =>
				!candidate.isPrimary &&
				candidate.comparison.source !== "identity" &&
				(candidate.comparison.delta ?? 0) < -WEIGHT_EPSILON,
		);
		nonDegradingEquivalents.sort(compareCandidates);
		toleratedDegradedEquivalents.sort(compareCandidates);
		chosen =
			nonDegradingEquivalents.length > 0
				? keepPrimaryUnlessOutweighed(nonDegradingEquivalents[0]!)
				: toleratedDegradedEquivalents[0]!;
		rankedGroups = [nonDegradingEquivalents, toleratedDegradedEquivalents];
	}

	const orderedSelectors: string[] = [];
	const emittedBaseOrExact = new Set<string>();
	const pushSelector = (selector: string) => {
		const trimmed = selector.trim();
		if (!trimmed || emittedBaseOrExact.has(trimmed)) return;
		emittedBaseOrExact.add(trimmed);
		orderedSelectors.push(trimmed);
	};

	pushSelector(chosen.selector);
	for (const group of rankedGroups) {
		for (const candidate of group) {
			if (candidate !== chosen) {
				pushSelector(candidate.selector);
			}
		}
	}
	for (const original of expandedPatterns) {
		pushSelector(original);
	}
	for (const raw of patterns) {
		const parsed = parseModelString(raw.trim(), { allowAutoAlias: true, allowMaxSuffix: true });
		if (parsed) {
			pushSelector(raw.trim());
		}
	}

	const note = formatRouteNote(chosen, primaryCandidate, qualityIndex);
	const releasePlacement =
		recordPlacement && !signal?.aborted ? incrementProviderInFlight(chosen.model.provider) : undefined;
	return {
		patterns: orderedSelectors,
		note,
		chosen,
		candidates: routedCandidates,
		...(releasePlacement ? { releasePlacement } : {}),
	};
}
