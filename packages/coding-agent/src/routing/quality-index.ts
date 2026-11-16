/**
 * Quality scoring and cross-provider comparison for capacity-aware routing.
 *
 * Quality sources in priority order:
 * 1. `routing.qualityOverrides` (`override` scale)
 * 2. Artificial Analysis Data API v2 free endpoint (`aa` scale, cached to
 *    `<agentDir>/cache/artificial-analysis.json`, stale-while-revalidate,
 *    single-flight, rate-limit and 401/403 aware)
 * 3. Bundled/discovered catalog `Model.int` via `catalogMetricsOf` (`catalog` scale)
 *
 * Scales are never mixed: `compare(a, b)` uses the highest-priority source that
 * scores both models, or returns `"unknown"` when no single source covers both.
 * Identity equality (`class/family/revision` at the same effort) always yields
 * `"equal"` regardless of score differences.
 */
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import { Effort, THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { bareModelId } from "@oh-my-pi/pi-catalog/identity";
import { catalogMetricsOf, type CatalogMetricsIndex } from "@oh-my-pi/pi-catalog/identity/metrics";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { AUTO_THINKING, type ConfiguredThinkingLevel } from "@oh-my-pi/pi-tui/thinking";
import { getAgentDir, isRecord, logger } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import { cfgRoutingQualityOverrides, cfgRoutingQualityTtlHours } from "./settings";
import { parseAaSnapshotProvenance, type AaSnapshotProvenance, type ModelEligibilityEffort } from "./model-eligibility";

export const AA_ATTRIBUTION = "Data from Artificial Analysis, artificialanalysis.ai";
export const AA_FREE_ENDPOINT = "https://artificialanalysis.ai/api/v2/language/models/free";
export const AA_PAGE_SIZE = 200;
const DEFAULT_AA_TTL_HOURS = 6;
const DEFAULT_RATE_LIMIT_BACKOFF_MS = 60 * 60 * 1000;

export type QualitySource = "override" | "aa" | "catalog";

export interface QualityScore {
	value: number;
	source: QualitySource;
}

export type QualityRelation = "better" | "equal" | "worse" | "unknown";

export interface QualityComparison {
	relation: QualityRelation;
	/** `score(a) - score(b)` on the shared source scale, or `0` for identity equality. */
	delta?: number;
	source?: QualitySource | "identity";
	aScore?: number;
	bScore?: number;
}

export interface ScoredModelTarget {
	model: Model<Api>;
	effort?: ConfiguredThinkingLevel;
}

export interface ArtificialAnalysisModelRow {
	id: string;
	name: string;
	slug: string;
	releaseDate?: string | null;
	intelligenceIndex: number | null;
	medianOutputTokensPerSecond?: number | null;
	medianTimeToFirstTokenSeconds?: number | null;
	/** Present only for a complete imported source; never inferred from a display-name alias. */
	releaseSlug?: string;
	effort?: ModelEligibilityEffort;
	isReasoning?: boolean;
	profileLabel?: string;
	deprecated?: boolean;
	intelligenceIndexTimePerTaskSeconds?: number | null;
	intelligenceIndexCostPerTaskUsd?: number | null;
	inputUsdPerMillion?: number | null;
	outputUsdPerMillion?: number | null;
	rawJsonPointer?: string;
}

export interface ArtificialAnalysisCacheFile {
	version: 1 | 2;
	attribution: string;
	fetchedAt: number;
	models: ArtificialAnalysisModelRow[];
	/** Version 2 is a complete imported source, refreshed explicitly rather than by the narrower free API. */
	snapshot?: AaSnapshotProvenance;
}

function finiteAaNumber(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Compact runtime projection. The receipt retains the full raw benchmark archive. */
export function importAaFullSnapshot(raw: unknown, provenance: AaSnapshotProvenance): ArtificialAnalysisCacheFile {
	const snapshot = parseAaSnapshotProvenance(provenance);
	if (!isRecord(raw) || !Array.isArray(raw.models) || raw.models.length === 0)
		throw new Error("Complete AA import requires a nonempty models array");
	const models: ArtificialAnalysisModelRow[] = [];
	const ids = new Set<string>();
	const slugs = new Set<string>();
	for (const [index, value] of raw.models.entries()) {
		if (
			!isRecord(value) ||
			typeof value.id !== "string" ||
			!value.id ||
			typeof value.slug !== "string" ||
			!value.slug ||
			typeof value.name !== "string" ||
			!value.name ||
			!isRecord(value.release) ||
			typeof value.release.slug !== "string" ||
			!value.release.slug ||
			typeof value.isReasoning !== "boolean"
		)
			throw new Error(`Invalid complete AA model at /models/${index}`);
		if (ids.has(value.id) || slugs.has(value.slug)) throw new Error(`Duplicate AA model identity ${value.id}`);
		ids.add(value.id);
		slugs.add(value.slug);
		const effortValue = isRecord(value.effort) ? value.effort.slug : undefined;
		const effort = !value.isReasoning
			? "off"
			: THINKING_EFFORTS.includes(effortValue as Effort)
				? (effortValue as Effort)
				: undefined;
		const headline = isRecord(value.headline) ? value.headline : undefined;
		const taskCost =
			isRecord(value.intelligenceIndexCostPerTask) && isRecord(value.intelligenceIndexCostPerTask.cost)
				? value.intelligenceIndexCostPerTask.cost.total
				: undefined;
		models.push({
			id: value.id,
			slug: value.slug,
			name: value.name,
			releaseSlug: value.release.slug,
			releaseDate: typeof value.releaseDate === "string" ? value.releaseDate : null,
			isReasoning: value.isReasoning,
			...(effort !== undefined ? { effort } : {}),
			...(typeof value.deprecated === "boolean" ? { deprecated: value.deprecated } : {}),
			...(/default fallback/i.test(value.name) ? { profileLabel: "Default Fallback" } : {}),
			intelligenceIndex: finiteAaNumber(value.intelligenceIndex),
			medianOutputTokensPerSecond: finiteAaNumber(headline?.outputSpeed),
			medianTimeToFirstTokenSeconds: finiteAaNumber(headline?.timeToFirstToken),
			intelligenceIndexTimePerTaskSeconds: finiteAaNumber(value.intelligenceIndexTimePerTask),
			intelligenceIndexCostPerTaskUsd: finiteAaNumber(taskCost),
			inputUsdPerMillion: finiteAaNumber(value.price1mInputTokens),
			outputUsdPerMillion: finiteAaNumber(value.price1mOutputTokens),
			rawJsonPointer: `/models/${index}`,
		});
	}
	return { version: 2, attribution: AA_ATTRIBUTION, fetchedAt: snapshot.fetchedAt, snapshot, models };
}

/**
 * Deterministic alias table from `aa-mapping.json` rules:
 * `base = model_id.toLowerCase().replace(/\./g, "-")` (provider prefix dropped),
 * then exact alias rewrites before effort suffix matching.
 */
const AA_BASE_SLUG_ALIASES: Readonly<Record<string, string>> = {
	"k3-1-pro": "kimi-k3-1-pro",
	"k3-1-pro-highspeed": "kimi-k3-1-pro",
	"grok-4-20-multi-agent-0309": "grok-4-20-0309",
	"grok-4-20-0309-reasoning": "grok-4-20-0309",
	"grok-build": "grok-build-0-1-06-16",
	"grok-build-0-1": "grok-build-0-1-06-16",
	"cursor-grok-4-7": "grok-4-7",
	"cursor-grok-4-6": "grok-4-6",
	"cursor-grok-4-5": "grok-4-5",
};

const EFFORT_LABELS: Readonly<Record<string, Effort>> = {
	low: Effort.Low,
	medium: Effort.Medium,
	high: Effort.High,
	xhigh: Effort.XHigh,
	max: Effort.Max,
};

const EFFORT_RANK: Readonly<Record<Effort, number>> = {
	[Effort.Minimal]: 1,
	[Effort.Low]: 2,
	[Effort.Medium]: 3,
	[Effort.High]: 4,
	[Effort.XHigh]: 5,
	[Effort.Max]: 6,
};

/**
 * Normalize an omp model id into its base Artificial Analysis slug.
 */
export function normalizeAaBaseSlug(modelId: string): string {
	const bare = bareModelId(modelId).trim().toLowerCase().replace(/\./g, "-");
	if (Object.hasOwn(AA_BASE_SLUG_ALIASES, bare)) {
		return AA_BASE_SLUG_ALIASES[bare]!;
	}
	if (bare.startsWith("cursor-grok-")) {
		return bare.slice("cursor-".length);
	}
	return bare;
}

/**
 * Canonical model identity slug across providers, stripping regional/vendor
 * prefixes and version/date suffixes after alias normalization.
 */
export function canonicalModelIdentitySlug(model: Model<Api>): string {
	const id = model.identity?.logicalId ?? model.id;
	return normalizeAaBaseSlug(id)
		.replace(/^(?:au|eu|global|in|jp|us-gov|us|apac)-anthropic-/, "")
		.replace(/^(?:global|us)-xai-/, "")
		.replace(/^anthropic-/, "")
		.replace(/^xai-/, "")
		.replace(/(?:-v\d+(?::\d+)?|@\w+|:\d+|-\d{8})$/, "");
}

/**
 * Parse the parenthesised effort label from an AA model display name, if any.
 *
 * Examples:
 * - `"Claude Opus 5.5 (Max, Default Fallback)"` -> `"max"`
 * - `"Gemini 4 Argon (High)"` -> `"high"`
 * - `"Grok 4.7 (Xhigh)"` -> `"xhigh"`
 * - `"Claude Opus 4.6 (Non-reasoning, High)"` -> `"high"`
 * - `"Kimi K3.1 Pro"` -> `undefined`
 * - `"Grok 4.20 0309 (Reasoning)"` -> `undefined`
 */
export function parseAaNameEffortLabel(name: string): Effort | undefined {
	const groups = name.match(/\(([^)]+)\)/g);
	if (!groups) return undefined;
	for (let i = groups.length - 1; i >= 0; i--) {
		const content = groups[i]!.slice(1, -1).toLowerCase();
		const tokens = content.split(/[,/\s]+/).filter(Boolean);
		for (const token of tokens) {
			if (token === "non-reasoning" || token === "reasoning" || token === "default" || token === "fallback") {
				continue;
			}
			const mapped = EFFORT_LABELS[token];
			if (mapped !== undefined) return mapped;
		}
	}
	return undefined;
}

/**
 * Determine effective thinking effort for `(model, effort)` from:
 * 1. Explicit `"off"` (or non-reasoning models without a baked effort identity)
 * 2. Baked catalog identity effort (`model.identity.effort`, clamped down if an
 *    explicit concrete effort is even lower)
 * 3. Explicit selection (`:auto` -> max supported effort or `thinking.defaultLevel`;
 *    concrete `Effort` passed through)
 * 4. Provider-declared `model.thinking.defaultLevel` when `effort` is `undefined`
 *    or `"inherit"`
 *
 * Returns `undefined` when effort is unspecified on a reasoning model that has
 * neither a baked `identity.effort` nor a provider-declared `thinking.defaultLevel`
 * (never assuming that bare means `max`).
 */
export function resolveEffortForScoring(
	model: Model<Api>,
	effort: ConfiguredThinkingLevel | undefined,
): Effort | "off" | undefined {
	if (effort === "off") {
		return "off";
	}
	const bakedEffort = model.identity?.effort;
	if (bakedEffort !== undefined) {
		return bakedEffort === "off" ? "off" : bakedEffort;
	}
	if (!model.reasoning) {
		return "off";
	}
	const supported = getSupportedEfforts(model);
	if (effort === AUTO_THINKING) {
		if (supported.length > 0) {
			return supported[supported.length - 1];
		}
		return model.thinking?.defaultLevel;
	}
	if (effort === undefined || effort === "inherit") {
		return model.thinking?.defaultLevel;
	}
	return effort as Effort;
}

/**
 * Numeric rank for a model's effective thinking effort (`off`=0, `minimal`=1 .. `max`=6),
 * or `undefined` when effective effort cannot be determined from identity, explicit
 * selection, or provider-declared default.
 */
export function effectiveEffortRank(
	model: Model<Api>,
	effort: ConfiguredThinkingLevel | undefined,
): number | undefined {
	const resolved = resolveEffortForScoring(model, effort);
	if (resolved === undefined) return undefined;
	if (!modelSupportsResolvedEffort(model, resolved)) return undefined;
	if (resolved === "off") return 0;
	return EFFORT_RANK[resolved];
}
/**
 * Resolve the AA row for `(model, effort)` from a map of AA rows keyed by slug.
 * Follows the deterministic rules in `aa-mapping.json`:
 * 1. `base = normalizeAaBaseSlug(model.id)`.
 * 2. `:auto` resolves to the model's max supported effort first.
 * 3. `minimal` is unmapped (AA publishes no minimal rows).
 * 4. `off` or `thinking: false` matches `<base>-non-reasoning` when present,
 *    else bare `<base>` if the model is non-reasoning and the bare row carries no effort label.
 * 5. `low | medium | high | xhigh`: `<base>-<effort>` if present; else bare `<base>`
 *    when its display-name label matches that effort OR when it carries no effort
 *    label at all (inferred single-row model such as `kimi-k3-1-pro`, `gemini-3-5-flash-lite`).
 * 6. `max` or `undefined` (default): bare `<base>` if its display-name label is `max`
 *    or carries no effort label; when `effort === undefined` and the model's max
 *    supported effort is e.g. `high` or `xhigh`, also admits bare `<base>` whose
 *    label matches that max effort (e.g. `google-antigravity/claude-opus-5-5` bare
 *    or `gemini-4-argon`).
 */
export function resolveAaRowForModel(
	model: Model<Api>,
	effort: ConfiguredThinkingLevel | undefined,
	bySlug: ReadonlyMap<string, ArtificialAnalysisModelRow>,
): ArtificialAnalysisModelRow | undefined {
	const base = normalizeAaBaseSlug(
		model.identity?.effort !== undefined ? (model.identity.logicalId ?? model.id) : model.id,
	);
	const resolvedEffort = resolveEffortForScoring(model, effort);

	if (resolvedEffort === Effort.Minimal) {
		return undefined;
	}
	if (resolvedEffort !== undefined && !modelSupportsResolvedEffort(model, resolvedEffort)) {
		return undefined;
	}
	// Imported rows carry exact source effort; never expand an unlabeled row across the ladder.
	const importedBase = bySlug.get(base);
	const importedEffort =
		resolvedEffort === undefined
			? undefined
			: bySlug.get(`${base}-${resolvedEffort === "off" ? "non-reasoning" : resolvedEffort}`);
	if (importedBase?.releaseSlug !== undefined || importedEffort?.releaseSlug !== undefined) {
		if (resolvedEffort === undefined) return undefined;
		if (importedEffort?.effort === resolvedEffort && !importedEffort.deprecated) return importedEffort;
		if (importedBase?.effort === resolvedEffort && !importedBase.deprecated) return importedBase;
		return undefined;
	}

	if (resolvedEffort === "off" || !model.reasoning) {
		const nonReasoning = bySlug.get(`${base}-non-reasoning`);
		if (nonReasoning) return nonReasoning;
		if (!model.reasoning) {
			const bare = bySlug.get(base);
			if (bare && parseAaNameEffortLabel(bare.name) === undefined) return bare;
		}
		return undefined;
	}

	if (
		resolvedEffort === Effort.Low ||
		resolvedEffort === Effort.Medium ||
		resolvedEffort === Effort.High ||
		resolvedEffort === Effort.XHigh
	) {
		const suffixed = bySlug.get(`${base}-${resolvedEffort}`);
		if (suffixed) return suffixed;
		const bare = bySlug.get(base);
		if (!bare) return undefined;
		const label = parseAaNameEffortLabel(bare.name);
		if (label === resolvedEffort || label === undefined) {
			return bare;
		}
		return undefined;
	}

	if (resolvedEffort === Effort.Max) {
		const suffixedMax = bySlug.get(`${base}-max`);
		if (suffixedMax) return suffixedMax;
		const bare = bySlug.get(base);
		if (!bare) return undefined;
		const label = parseAaNameEffortLabel(bare.name);
		if (label === Effort.Max || label === undefined) {
			return bare;
		}
		return undefined;
	}

	// `effort === undefined` on a reasoning model: check maxSupported suffix first
	// when capped below max, then bare row if its label is compatible with the model.
	const supported = getSupportedEfforts(model);
	const maxSupported = supported.length > 0 ? supported[supported.length - 1] : undefined;
	const supportsMax = supported.length === 0 || supported.includes(Effort.Max);
	if (maxSupported !== undefined && maxSupported !== Effort.Max) {
		const suffixed = bySlug.get(`${base}-${maxSupported}`);
		if (suffixed) return suffixed;
	}
	const bare = bySlug.get(base);
	if (bare) {
		const label = parseAaNameEffortLabel(bare.name);
		if (
			label === undefined ||
			(label === Effort.Max && supportsMax) ||
			(maxSupported !== undefined && label === maxSupported)
		) {
			return bare;
		}
	}
	return undefined;
}

function modelsShareBaseCatalogIdentity(a: Model<Api>, b: Model<Api>): boolean {
	if (a.provider === b.provider && a.id === b.id) return true;
	const idA = a.identity;
	const idB = b.identity;
	if (!idA || !idB) return false;
	if (!idA.class || idA.class === "unknown" || idA.class !== idB.class) return false;
	if ((idA.family ?? undefined) !== (idB.family ?? undefined)) return false;
	if (!idA.revision || idA.revision !== idB.revision) return false;
	if (canonicalModelIdentitySlug(a) !== canonicalModelIdentitySlug(b)) {
		return false;
	}
	return (idA.thinkingVariant ?? false) === (idB.thinkingVariant ?? false);
}

/**
 * True when two models have the same underlying catalog identity
 * (`class/family/revision`, canonical base slug, thinking-variant flag, and
 * baked `identity.effort`) so serving them from different providers at the
 * same effort delivers identical model quality.
 */
export function modelsShareCatalogIdentity(a: Model<Api>, b: Model<Api>): boolean {
	if (!modelsShareBaseCatalogIdentity(a, b)) return false;
	return (a.identity?.effort ?? undefined) === (b.identity?.effort ?? undefined);
}

function modelSupportsResolvedEffort(model: Model<Api>, effort: Effort | "off"): boolean {
	if (effort === "off") return true;
	if (model.identity?.effort !== undefined) {
		return model.identity.effort === effort;
	}
	if (!model.reasoning) return false;
	const supported = getSupportedEfforts(model);
	return supported.length === 0 || supported.includes(effort);
}

/**
 * Check whether two targets represent the same underlying model at the same
 * determined effective effort.
 */
export function targetsAreIdentityEqual(a: ScoredModelTarget, b: ScoredModelTarget): boolean {
	if (!modelsShareBaseCatalogIdentity(a.model, b.model)) return false;
	const effA = resolveEffortForScoring(a.model, a.effort);
	const effB = resolveEffortForScoring(b.model, b.effort);
	if (effA !== undefined && effB !== undefined) {
		if (effA !== effB) return false;
		return modelSupportsResolvedEffort(a.model, effA) && modelSupportsResolvedEffort(b.model, effB);
	}
	if (effA !== undefined || effB !== undefined) {
		return false;
	}
	return a.model.provider === b.model.provider && a.model.id === b.model.id;
}

export interface ArtificialAnalysisClientOptions {
	authStorage?: AuthStorage;
	cachePath?: string;
	fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
	now?: () => number;
	ttlHours?: () => number;
	envKey?: () => string | undefined;
}

/**
 * Non-blocking Artificial Analysis free-tier client with disk cache,
 * stale-while-revalidate, single-flight refresh, rate-limit backoff, and
 * 401/403 key-change gating.
 */
export class ArtificialAnalysisClient {
	readonly #options: ArtificialAnalysisClientOptions;
	#bySlug = new Map<string, ArtificialAnalysisModelRow>();
	#fetchedAt = 0;
	#snapshot: AaSnapshotProvenance | undefined;
	#diskLoaded = false;
	#diskLoadPromise: Promise<void> | null = null;
	#inFlight: Promise<void> | null = null;
	#disabledKey: string | null = null;
	#rateLimitedUntilMs = 0;
	#lastPolledGeneration = -1;
	constructor(options: ArtificialAnalysisClientOptions = {}) {
		this.#options = options;
	}

	get cachePath(): string {
		return this.#options.cachePath ?? path.join(getAgentDir(), "cache", "artificial-analysis.json");
	}

	get snapshotProvenance(): AaSnapshotProvenance | undefined {
		this.#ensureDiskLoadedSync();
		return this.#snapshot;
	}

	/** Explicit import; validation and atomic disk publication precede the in-memory swap. */
	async importCompleteSnapshot(raw: unknown, provenance: AaSnapshotProvenance): Promise<void> {
		const payload = importAaFullSnapshot(raw, provenance);
		// Finish an older free-API publication before replacing it with this explicit full import.
		await this.#inFlight;
		const tmpPath = `${this.cachePath}.tmp-${process.pid}-${crypto.randomUUID()}`;
		await fsp.mkdir(path.dirname(this.cachePath), { recursive: true });
		try {
			await fsp.writeFile(tmpPath, JSON.stringify(payload), "utf8");
			await fsp.rename(tmpPath, this.cachePath);
		} catch (error) {
			await fsp.unlink(tmpPath).catch(() => {});
			throw error;
		}
		this.#applyCachePayload(payload);
		this.#diskLoaded = true;
	}

	get fetchedAt(): number {
		this.#ensureDiskLoadedSync();
		return this.#fetchedAt;
	}

	get isInFlight(): boolean {
		return this.#inFlight !== null;
	}

	#now(): number {
		return this.#options.now ? this.#options.now() : Date.now();
	}

	#ttlMs(ttlHoursOverride?: number): number {
		const hours =
			ttlHoursOverride !== undefined
				? ttlHoursOverride
				: this.#options.ttlHours
					? this.#options.ttlHours()
					: DEFAULT_AA_TTL_HOURS;
		return Math.max(0.01, Number.isFinite(hours) ? hours : DEFAULT_AA_TTL_HOURS) * 60 * 60 * 1000;
	}
	/**
	 * Resolve the active AA API key in priority order:
	 * 1. `artificial-analysis` credential in AuthStorage (stored api_key or runtime/config override)
	 * 2. `ARTIFICIAL_ANALYSIS_API_KEY` environment variable
	 */
	resolveApiKeySync(): string | undefined {
		const auth = this.#options.authStorage;
		if (auth) {
			try {
				const stored = auth.credentials.get("artificial-analysis");
				if (stored?.type === "api_key" && stored.key.trim().length > 0) {
					return stored.key.trim();
				}
			} catch {
				// Ignore storage read failure and fall back to env.
			}
		}
		if (this.#options.envKey) {
			const custom = this.#options.envKey()?.trim();
			if (custom) return custom;
		}
		const envVal = process.env.ARTIFICIAL_ANALYSIS_API_KEY?.trim();
		return envVal || undefined;
	}

	async resolveApiKeyAsync(): Promise<string | undefined> {
		const auth = this.#options.authStorage;
		if (auth) {
			try {
				if (auth.credentials.generation !== this.#lastPolledGeneration) {
					await auth.credentials.poll();
					this.#lastPolledGeneration = auth.credentials.generation;
				}
			} catch {
				// Keep using in-memory pool when poll fails.
			}
			try {
				const stored = auth.credentials.get("artificial-analysis");
				if (stored?.type === "api_key" && stored.key.trim().length > 0) {
					return stored.key.trim();
				}
				const resolved = await auth.keys.get("artificial-analysis");
				if (resolved && resolved.trim().length > 0) {
					return resolved.trim();
				}
			} catch {
				// Fall through to env key.
			}
		}
		return this.resolveApiKeySync();
	}

	/**
	 * Warm the in-memory AA cache from disk asynchronously so the `routeModels`
	 * hot path never blocks on `fs.readFileSync`.
	 */
	async ensureDiskLoaded(): Promise<void> {
		if (this.#diskLoaded) return;
		if (this.#diskLoadPromise) return this.#diskLoadPromise;
		const promise = (async () => {
			try {
				const raw = await fsp.readFile(this.cachePath, "utf8");
				if (!this.#diskLoaded) {
					this.#diskLoaded = true;
					const parsed = JSON.parse(raw) as unknown;
					this.#applyCachePayload(parsed);
				}
			} catch {
				this.#diskLoaded = true;
			} finally {
				this.#diskLoadPromise = null;
			}
		})();
		this.#diskLoadPromise = promise;
		return promise;
	}

	#ensureDiskLoadedSync(): void {
		if (this.#diskLoaded) return;
		this.#diskLoaded = true;
		try {
			const raw = fs.readFileSync(this.cachePath, "utf8");
			const parsed = JSON.parse(raw) as unknown;
			this.#applyCachePayload(parsed);
		} catch {
			// Cache absent or unreadable; stays empty until first refresh.
		}
	}
	#applyCachePayload(parsed: unknown): void {
		if (!isRecord(parsed) || !Array.isArray(parsed.models) || (parsed.version !== 1 && parsed.version !== 2)) return;
		const snapshot = parsed.version === 2 ? parseAaSnapshotProvenance(parsed.snapshot) : undefined;
		const fetchedAt =
			typeof parsed.fetchedAt === "number" && Number.isFinite(parsed.fetchedAt) ? parsed.fetchedAt : 0;
		if (snapshot && fetchedAt !== snapshot.fetchedAt)
			throw new Error("Imported AA cache acquisition timestamp differs from its receipt");
		const next = new Map<string, ArtificialAnalysisModelRow>();
		const importedIds = snapshot ? new Set<string>() : undefined;
		for (const item of parsed.models) {
			if (!isRecord(item) || typeof item.slug !== "string" || !item.slug) {
				if (snapshot) throw new Error("Incomplete imported AA cache row");
				continue;
			}
			if (snapshot && next.has(item.slug)) throw new Error("Duplicate imported AA slug");
			if (importedIds) {
				if (typeof item.id !== "string" || importedIds.has(item.id))
					throw new Error("Duplicate or missing imported AA identity");
				importedIds.add(item.id);
			}
			const ii =
				typeof item.intelligenceIndex === "number" && Number.isFinite(item.intelligenceIndex)
					? item.intelligenceIndex
					: null;
			next.set(item.slug, {
				id: typeof item.id === "string" ? item.id : item.slug,
				name: typeof item.name === "string" ? item.name : item.slug,
				slug: item.slug,
				releaseDate: typeof item.releaseDate === "string" ? item.releaseDate : null,
				...(snapshot ? importedAaDetails(item) : {}),
				intelligenceIndex: ii,
				medianOutputTokensPerSecond:
					typeof item.medianOutputTokensPerSecond === "number" && Number.isFinite(item.medianOutputTokensPerSecond)
						? item.medianOutputTokensPerSecond
						: null,
				medianTimeToFirstTokenSeconds:
					typeof item.medianTimeToFirstTokenSeconds === "number" &&
					Number.isFinite(item.medianTimeToFirstTokenSeconds)
						? item.medianTimeToFirstTokenSeconds
						: null,
			});
		}
		if (next.size > 0) {
			this.#bySlug = next;
			this.#fetchedAt = fetchedAt;
			this.#snapshot = snapshot;
		}
	}

	/**
	 * Seed cache rows directly (for tests or preloaded snapshots).
	 */
	seedCache(rows: readonly ArtificialAnalysisModelRow[], fetchedAt = this.#now()): void {
		this.#diskLoaded = true;
		this.#snapshot = undefined;
		const next = new Map<string, ArtificialAnalysisModelRow>();
		for (const row of rows) {
			next.set(row.slug, row);
		}
		this.#bySlug = next;
		this.#fetchedAt = fetchedAt;
	}

	/**
	 * Look up a model's AA score synchronously from the warm/disk cache,
	 * triggering a background refresh when the cache is missing or stale.
	 * Never blocks on the network.
	 */
	getRow(
		model: Model<Api>,
		effort: ConfiguredThinkingLevel | undefined,
		ttlHoursOverride?: number,
	): ArtificialAnalysisModelRow | undefined {
		this.#ensureDiskLoadedSync();
		const key = this.resolveApiKeySync();
		if (!this.#snapshot && (!key || (this.#disabledKey !== null && this.#disabledKey === key))) return undefined;
		const now = this.#now();
		const isStale = this.#fetchedAt <= 0 || now - this.#fetchedAt >= this.#ttlMs(ttlHoursOverride);
		if (!this.#snapshot && isStale && now >= this.#rateLimitedUntilMs) {
			this.refreshInBackground();
		}
		if (this.#bySlug.size === 0) return undefined;
		const row = resolveAaRowForModel(model, effort, this.#bySlug);
		if (!row || row.intelligenceIndex === null || !Number.isFinite(row.intelligenceIndex)) {
			return undefined;
		}
		return row;
	}

	getScore(
		model: Model<Api>,
		effort: ConfiguredThinkingLevel | undefined,
		ttlHoursOverride?: number,
	): number | undefined {
		return this.getRow(model, effort, ttlHoursOverride)?.intelligenceIndex ?? undefined;
	}

	/**
	 * True when the loaded AA cache contains any row (bare or effort-suffixed)
	 * for `model`'s base slug.
	 */
	hasModelEntry(model: Model<Api>): boolean {
		this.#ensureDiskLoadedSync();
		const key = this.resolveApiKeySync();
		if (!this.#snapshot && (!key || (this.#disabledKey !== null && this.#disabledKey === key))) return false;
		if (this.#bySlug.size === 0) return false;
		const base = normalizeAaBaseSlug(
			model.identity?.effort !== undefined ? (model.identity.logicalId ?? model.id) : model.id,
		);
		if (this.#bySlug.has(base) || this.#bySlug.has(`${base}-non-reasoning`)) return true;
		for (const eff of THINKING_EFFORTS) {
			if (this.#bySlug.has(`${base}-${eff}`)) return true;
		}
		return false;
	}
	/**
	 * Trigger a single-flight background refresh if an AA key is available and
	 * not currently disabled or rate-limited.
	 */
	refreshInBackground(): Promise<void> {
		if (this.#inFlight) return this.#inFlight;
		const promise = this.#runRefresh()
			.catch(error => {
				logger.debug("Artificial Analysis background refresh failed", { error: String(error) });
			})
			.finally(() => {
				if (this.#inFlight === promise) {
					this.#inFlight = null;
				}
			});
		this.#inFlight = promise;
		return promise;
	}

	async #runRefresh(): Promise<void> {
		await this.ensureDiskLoaded();
		// A free-API refresh cannot overwrite full imported effort/profile evidence.
		if (this.#snapshot) return;
		const key = await this.resolveApiKeyAsync();
		if (!key) return;
		if (this.#disabledKey !== null && this.#disabledKey === key) {
			return;
		}
		const now = this.#now();
		if (now < this.#rateLimitedUntilMs) {
			return;
		}
		const fetchImpl = this.#options.fetch ?? globalThis.fetch;
		const collected: ArtificialAnalysisModelRow[] = [];
		let page = 1;
		const maxPages = 25;
		let complete = false;

		while (page <= maxPages) {
			const url = `${AA_FREE_ENDPOINT}?page=${page}&page_size=${AA_PAGE_SIZE}`;
			let response: Response;
			try {
				response = await fetchImpl(url, {
					method: "GET",
					headers: {
						"x-api-key": key,
						accept: "application/json",
					},
				});
			} catch (error) {
				// Offline / network failure: keep last good cache.
				logger.debug("Artificial Analysis fetch error; retaining last-good cache", { error: String(error) });
				return;
			}

			this.#recordRateLimitHeaders(response.headers);

			if (response.status === 401 || response.status === 403) {
				this.#disabledKey = key;
				return;
			}
			if (response.status === 429) {
				const retryAfterMs = parseRetryAfterMs(response.headers, this.#now());
				this.#rateLimitedUntilMs = this.#now() + (retryAfterMs ?? DEFAULT_RATE_LIMIT_BACKOFF_MS);
				return;
			}
			if (!response.ok) {
				return;
			}

			let body: unknown;
			try {
				body = await response.json();
			} catch {
				return;
			}
			if (!isRecord(body) || !Array.isArray(body.data)) {
				return;
			}

			for (const entry of body.data) {
				const parsed = parseAaFreeApiModel(entry);
				if (!parsed) return;
				collected.push(parsed);
			}

			const pagination = isRecord(body.pagination) ? body.pagination : undefined;
			const hasMore =
				pagination && typeof pagination.has_more === "boolean"
					? pagination.has_more
					: pagination &&
						typeof pagination.page === "number" &&
						typeof pagination.total_pages === "number" &&
						pagination.page < pagination.total_pages;

			if (!hasMore) {
				complete = true;
				break;
			}
			if (body.data.length === 0 || this.#now() < this.#rateLimitedUntilMs) return;
			page += 1;
		}

		if (!complete || collected.length === 0) {
			return;
		}

		if (this.#snapshot) return;
		const fetchedAt = this.#now();
		const next = new Map<string, ArtificialAnalysisModelRow>();
		for (const row of collected) {
			if (next.has(row.slug)) return;
			next.set(row.slug, row);
		}
		this.#bySlug = next;
		this.#fetchedAt = fetchedAt;

		const payload: ArtificialAnalysisCacheFile = {
			version: 1,
			attribution: AA_ATTRIBUTION,
			fetchedAt,
			models: collected,
		};
		try {
			const dir = path.dirname(this.cachePath);
			await fsp.mkdir(dir, { recursive: true });
			const tmpPath = `${this.cachePath}.tmp-${process.pid}-${fetchedAt}`;
			await fsp.writeFile(tmpPath, JSON.stringify(payload, null, 2), "utf8");
			await fsp.rename(tmpPath, this.cachePath);
		} catch (error) {
			logger.debug("Failed to persist Artificial Analysis cache", { error: String(error) });
		}
	}

	#recordRateLimitHeaders(headers: Headers): void {
		const remainingRaw = headers.get("x-ratelimit-remaining");
		const resetRaw = headers.get("x-ratelimit-reset");
		const retryAfterMs = parseRetryAfterMs(headers, this.#now());
		if (remainingRaw !== null) {
			const remaining = Number(remainingRaw);
			if (Number.isFinite(remaining) && remaining <= 0) {
				if (retryAfterMs !== undefined) {
					this.#rateLimitedUntilMs = this.#now() + retryAfterMs;
					return;
				}
				if (resetRaw !== null) {
					const resetSec = Number(resetRaw);
					if (Number.isFinite(resetSec) && resetSec > 0) {
						const resetMs = resetSec > 1e12 ? resetSec : resetSec * 1000;
						if (resetMs > this.#now()) {
							this.#rateLimitedUntilMs = resetMs;
							return;
						}
					}
				}
				this.#rateLimitedUntilMs = this.#now() + DEFAULT_RATE_LIMIT_BACKOFF_MS;
			}
		}
	}
}

function parseRetryAfterMs(headers: Headers, nowMs: number): number | undefined {
	const raw = headers.get("retry-after");
	if (!raw) return undefined;
	const trimmed = raw.trim();
	const seconds = Number(trimmed);
	if (Number.isFinite(seconds) && seconds >= 0) {
		return Math.max(1_000, Math.round(seconds * 1000));
	}
	const dateMs = Date.parse(trimmed);
	if (Number.isFinite(dateMs) && dateMs > nowMs) {
		return dateMs - nowMs;
	}
	return undefined;
}

function importedAaDetails(item: Record<string, unknown>): Partial<ArtificialAnalysisModelRow> {
	if (
		typeof item.id !== "string" ||
		!item.id ||
		typeof item.releaseSlug !== "string" ||
		!item.releaseSlug ||
		typeof item.isReasoning !== "boolean" ||
		typeof item.rawJsonPointer !== "string"
	)
		throw new Error("Invalid imported AA model metadata");
	if (item.effort !== undefined && item.effort !== "off" && !THINKING_EFFORTS.includes(item.effort as Effort))
		throw new Error("Invalid imported AA effort");
	return {
		releaseSlug: item.releaseSlug,
		isReasoning: item.isReasoning,
		...(item.effort !== undefined ? { effort: item.effort as ModelEligibilityEffort } : {}),
		...(typeof item.profileLabel === "string" ? { profileLabel: item.profileLabel } : {}),
		...(typeof item.deprecated === "boolean" ? { deprecated: item.deprecated } : {}),
		intelligenceIndexTimePerTaskSeconds: finiteAaNumber(item.intelligenceIndexTimePerTaskSeconds),
		intelligenceIndexCostPerTaskUsd: finiteAaNumber(item.intelligenceIndexCostPerTaskUsd),
		inputUsdPerMillion: finiteAaNumber(item.inputUsdPerMillion),
		outputUsdPerMillion: finiteAaNumber(item.outputUsdPerMillion),
		rawJsonPointer: item.rawJsonPointer,
	};
}

function parseAaFreeApiModel(raw: unknown): ArtificialAnalysisModelRow | undefined {
	if (!isRecord(raw) || typeof raw.slug !== "string" || !raw.slug.trim()) return undefined;
	const slug = raw.slug.trim();
	const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : slug;
	const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : slug;
	const releaseDate = typeof raw.release_date === "string" ? raw.release_date : null;
	const evaluations = isRecord(raw.evaluations) ? raw.evaluations : undefined;
	const rawIi = evaluations?.artificial_analysis_intelligence_index;
	const intelligenceIndex = typeof rawIi === "number" && Number.isFinite(rawIi) ? rawIi : null;
	const performance = isRecord(raw.performance) ? raw.performance : undefined;
	const rawTps = performance?.median_output_tokens_per_second;
	const medianOutputTokensPerSecond = typeof rawTps === "number" && Number.isFinite(rawTps) ? rawTps : null;
	const rawTtft = performance?.median_time_to_first_token_seconds;
	const medianTimeToFirstTokenSeconds = typeof rawTtft === "number" && Number.isFinite(rawTtft) ? rawTtft : null;
	return {
		id,
		name,
		slug,
		releaseDate,
		intelligenceIndex,
		medianOutputTokensPerSecond,
		medianTimeToFirstTokenSeconds,
	};
}

export interface QualityIndexOptions {
	settings?: Settings;
	authStorage?: AuthStorage;
	aaClient?: ArtificialAnalysisClient;
	catalogMetrics?: CatalogMetricsIndex;
}

/**
 * Quality index over overrides, Artificial Analysis live/cached scores, and
 * catalog `Model.int` scores.
 */
export class QualityIndex {
	readonly #settings?: Settings;
	readonly #aaClient: ArtificialAnalysisClient;
	readonly #catalogMetrics?: CatalogMetricsIndex;

	constructor(options: QualityIndexOptions = {}) {
		this.#settings = options.settings;
		this.#catalogMetrics = options.catalogMetrics;
		this.#aaClient =
			options.aaClient ??
			new ArtificialAnalysisClient({
				authStorage: options.authStorage,
				ttlHours: () => (this.#settings ? cfgRoutingQualityTtlHours.get(this.#settings) : DEFAULT_AA_TTL_HOURS),
			});
	}

	get aaClient(): ArtificialAnalysisClient {
		return this.#aaClient;
	}

	/**
	 * Highest-priority quality score available for `(model, effort)`, or
	 * `undefined` when unscored on every source.
	 */
	score(model: Model<Api>, effort?: ConfiguredThinkingLevel): QualityScore | undefined {
		const override = this.#scoreFromSource(model, effort, "override");
		if (override !== undefined) return { value: override, source: "override" };

		const aa = this.#scoreFromSource(model, effort, "aa");
		if (aa !== undefined) return { value: aa, source: "aa" };

		const catalog = this.#scoreFromSource(model, effort, "catalog");
		if (catalog !== undefined) return { value: catalog, source: "catalog" };

		return undefined;
	}

	/**
	 * Score `(model, effort)` on one specific source scale.
	 */
	scoreOnSource(
		model: Model<Api>,
		effort: ConfiguredThinkingLevel | undefined,
		source: QualitySource,
	): number | undefined {
		return this.#scoreFromSource(model, effort, source);
	}

	#scoreFromSource(
		model: Model<Api>,
		effort: ConfiguredThinkingLevel | undefined,
		source: QualitySource,
	): number | undefined {
		if (source === "override") {
			const overrides = this.#settings ? cfgRoutingQualityOverrides.get(this.#settings) : undefined;
			if (!overrides) return undefined;
			let hasAny = false;
			for (const _ in overrides) {
				hasAny = true;
				break;
			}
			if (!hasAny) return undefined;
			return resolveOverrideScore(overrides, model, effort);
		}
		if (source === "aa") {
			const ttlHours = this.#settings ? cfgRoutingQualityTtlHours.get(this.#settings) : undefined;
			return this.#aaClient.getScore(model, effort, ttlHours);
		}
		if (source === "catalog") {
			const direct = catalogMetricsOf(model)?.int;
			if (direct !== undefined) return direct;
			const indexed = this.#catalogMetrics?.resolve(model)?.int;
			if (indexed !== undefined && Number.isFinite(indexed)) return indexed;
			return undefined;
		}
		return undefined;
	}

	/**
	 * Compare two `(model, effort)` targets using a single shared quality source
	 * (scales are never mixed).
	 *
	 * Identity rule: the same underlying model id (`class/family/revision`)
	 * served by two providers at the same effort always compares as `"equal"`.
	 */
	compare(a: ScoredModelTarget, b: ScoredModelTarget): QualityComparison {
		if (targetsAreIdentityEqual(a, b)) {
			return {
				relation: "equal",
				delta: 0,
				source: "identity",
			};
		}

		const rankA = effectiveEffortRank(a.model, a.effort);
		const rankB = effectiveEffortRank(b.model, b.effort);
		const effortFloorSatisfied = rankA !== undefined && rankB !== undefined && rankA >= rankB;
		const overrides = this.#settings ? cfgRoutingQualityOverrides.get(this.#settings) : undefined;

		const aOverride = this.#scoreFromSource(a.model, a.effort, "override");
		const bOverride = this.#scoreFromSource(b.model, b.effort, "override");
		if (
			aOverride !== undefined &&
			bOverride !== undefined &&
			(effortFloorSatisfied ||
				(overrides !== undefined &&
					hasExplicitEffortOverride(overrides, a.model, a.effort) &&
					(rankB !== undefined || hasExplicitEffortOverride(overrides, b.model, b.effort))))
		) {
			const delta = aOverride - bOverride;
			const relation: QualityRelation = Math.abs(delta) < 1e-9 ? "equal" : delta > 0 ? "better" : "worse";
			return {
				relation,
				delta,
				source: "override",
				aScore: aOverride,
				bScore: bOverride,
			};
		}

		const ttlHours = this.#settings ? cfgRoutingQualityTtlHours.get(this.#settings) : undefined;
		const aRow = this.#aaClient.getRow(a.model, a.effort, ttlHours);
		const bRow = this.#aaClient.getRow(b.model, b.effort, ttlHours);
		const aAa = aRow?.intelligenceIndex ?? undefined;
		const bAa = bRow?.intelligenceIndex ?? undefined;
		if (aAa !== undefined && bAa !== undefined) {
			const sameAaRow = aRow!.slug === bRow!.slug;
			const oneSideEffortUnknown = (rankA === undefined) !== (rankB === undefined);
			if ((effortFloorSatisfied || !sameAaRow) && (!oneSideEffortUnknown || aAa < bAa)) {
				const delta = aAa - bAa;
				const relation: QualityRelation = Math.abs(delta) < 1e-9 ? "equal" : delta > 0 ? "better" : "worse";
				return {
					relation,
					delta,
					source: "aa",
					aScore: aAa,
					bScore: bAa,
				};
			}
		}

		const effA = resolveEffortForScoring(a.model, a.effort);
		const aaRejectedCandidateEffort =
			aAa === undefined &&
			effA !== undefined &&
			(bAa !== undefined || this.#aaClient.hasModelEntry(a.model)) &&
			this.#aaClient.hasModelEntry(a.model);

		if (effortFloorSatisfied && !aaRejectedCandidateEffort) {
			const aCatalog = this.#scoreFromSource(a.model, a.effort, "catalog");
			const bCatalog = this.#scoreFromSource(b.model, b.effort, "catalog");
			if (aCatalog !== undefined && bCatalog !== undefined) {
				const delta = aCatalog - bCatalog;
				const relation: QualityRelation = Math.abs(delta) < 1e-9 ? "equal" : delta > 0 ? "better" : "worse";
				return {
					relation,
					delta,
					source: "catalog",
					aScore: aCatalog,
					bScore: bCatalog,
				};
			}
		}

		return { relation: "unknown" };
	}
}

function hasExplicitEffortOverride(
	overrides: Readonly<Record<string, number>>,
	model: Model<Api>,
	effort: ConfiguredThinkingLevel | undefined,
): boolean {
	const resolvedEffort = resolveEffortForScoring(model, effort);
	if ((effort === undefined || effort === "inherit") && resolvedEffort === undefined) return false;
	const providerId = `${model.provider}/${model.id}`;
	const bareId = model.id;
	const keys: string[] = [];
	if (effort !== undefined && effort !== "inherit") {
		keys.push(`${providerId}:${effort}`, `${bareId}:${effort}`);
	}
	if (resolvedEffort !== undefined && resolvedEffort !== effort) {
		keys.push(`${providerId}:${resolvedEffort}`, `${bareId}:${resolvedEffort}`);
	}
	return keys.some(
		key => Object.hasOwn(overrides, key) && typeof overrides[key] === "number" && Number.isFinite(overrides[key]),
	);
}

function resolveOverrideScore(
	overrides: Readonly<Record<string, number>>,
	model: Model<Api>,
	effort: ConfiguredThinkingLevel | undefined,
): number | undefined {
	const providerId = `${model.provider}/${model.id}`;
	const bareId = model.id;
	const resolvedEffort = resolveEffortForScoring(model, effort);
	const keysToTry: string[] = [];
	if (effort !== undefined && effort !== "inherit") {
		keysToTry.push(`${providerId}:${effort}`);
	}
	if (resolvedEffort !== undefined && resolvedEffort !== effort) {
		keysToTry.push(`${providerId}:${resolvedEffort}`);
	}
	keysToTry.push(providerId);
	if (effort !== undefined && effort !== "inherit") {
		keysToTry.push(`${bareId}:${effort}`);
	}
	if (resolvedEffort !== undefined && resolvedEffort !== effort) {
		keysToTry.push(`${bareId}:${resolvedEffort}`);
	}
	keysToTry.push(bareId);

	for (const key of keysToTry) {
		if (Object.hasOwn(overrides, key)) {
			const val = overrides[key];
			if (typeof val === "number" && Number.isFinite(val)) {
				return val;
			}
		}
	}
	return undefined;
}
