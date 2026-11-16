/**
 * Model per persona, install and stage (spec §6):
 *   persona.models[install][stage] → settings `council.models.<install>.<stage>` → role default.
 * Resolution goes through omp's model resolver; calls go through packages/ai `completeSimple`.
 * I14: `salience` and `perception` must resolve to a loopback model (omp-local-llm or a local VLM).
 * §7: a persona's style-only LoRA adapter replaces the local `render` model only while its
 * certification record says `certified` for that adapter sha256 and persona version; otherwise the
 * base model answers and the reason is reported as degraded.
 */
import {
	type Api,
	type Context,
	type Model,
	retryTransientCompletion,
	type SimpleStreamOptions,
	streamSimple,
} from "@oh-my-pi/pi-ai";
import { parseThinkingLevel, toReasoningEffort } from "@oh-my-pi/pi-tui/thinking";
import { createAuxiliaryRequestPolicy, createPolicyCompletion } from "../auto-thinking/completion";
import type { ModelRegistry } from "../config/model-registry";
import { roleCandidatePool } from "../config/model-roles";
import {
	getModelMatchPreferences,
	type RoleChainCandidate,
	resolveModelRoleValue,
	resolveRoleChain,
} from "../config/model-resolver";
import type { Settings } from "../config/settings";
import { readCertification } from "./eval/certification";
import { cfgCouncilModelsLocal, cfgCouncilModelsMain } from "./settings";
import type { Install, ModelStage, Persona } from "./types";

type LlmPersona = Pick<Persona, "id" | "models"> & Partial<Pick<Persona, "version" | "adapter">>;

/** Name under which omp-local serves a persona's LoRA adapter (vLLM `--lora-modules <name>=<path>`). */
export function adapterServedModelId(persona: Pick<Persona, "id" | "adapter">): string | undefined {
	return persona.adapter ? `council-${persona.id}-${persona.adapter.sha256.slice(0, 12)}` : undefined;
}

export interface AdapterGate {
	/** Selector of the certified adapter for the `render` stage. */
	selector?: string;
	/** Why the adapter is not used although the persona has one. */
	degraded?: string;
}

/** Certification gate (§2, §7): the adapter is used only when certified for this sha256 and version. */
export async function adapterGate(persona: LlmPersona, install: Install, councilRoot: string): Promise<AdapterGate> {
	const adapter = persona.adapter;
	if (!adapter || adapter.install !== install) return {};
	const record = await readCertification(councilRoot, persona.id);
	const base = `adapter ${adapter.sha256.slice(0, 12)} of ${persona.id} not served, base model used`;
	if (!record) return { degraded: `${base}: no certification record` };
	if (record.status !== "certified") return { degraded: `${base}: certification ${record.status} (${record.reason})` };
	if (record.adapter?.sha256 !== adapter.sha256) return { degraded: `${base}: certified adapter is a different file` };
	if (persona.version !== undefined && record.personaVersion !== persona.version) {
		return { degraded: `${base}: certified for persona v${record.personaVersion}, persona is v${persona.version}` };
	}
	return { selector: `omp-local/${adapterServedModelId(persona)}` };
}

/** Role each stage falls back to when nothing is configured. `verdict2` has none: it is opt-in. */
export const STAGE_DEFAULT_ROLE: Record<ModelStage, string | undefined> = {
	extract: "smol",
	leak: "smol",
	verdict: "slow",
	verdict2: undefined,
	render: "default",
	chat: "default",
	salience: "tiny",
	perception: "vision",
	edd: "smol",
};

/** Role a stage is resolved and admitted under. */
function stageRole(stage: ModelStage): string {
	return STAGE_DEFAULT_ROLE[stage] ?? "default";
}

const LOCAL_ONLY_STAGES: Partial<Record<ModelStage, true>> = { salience: true, perception: true };
/** Stages that voice the persona: a certified style adapter replaces their model. */
const STYLED_STAGES: Partial<Record<ModelStage, true>> = { render: true, chat: true };

export interface ResolvedStageModel {
	model: Model<Api>;
	selector: string;
	thinkingLevel?: string;
}

export function isLoopbackModel(model: Pick<Model<Api>, "baseUrl">): boolean {
	try {
		const host = new URL(model.baseUrl).hostname.replace(/^\[|\]$/g, "");
		return host === "127.0.0.1" || host === "localhost" || host === "::1";
	} catch {
		return false;
	}
}

function configuredSelector(
	persona: Pick<Persona, "models">,
	install: Install,
	stage: ModelStage,
	settings: Settings,
): string | undefined {
	const fromPersona = persona.models[install]?.[stage]?.trim();
	if (fromPersona) return fromPersona;
	const configured = (install === "main" ? cfgCouncilModelsMain : cfgCouncilModelsLocal).get(settings)[stage]?.trim();
	return configured || undefined;
}

/** Explicit selector of a stage: its own (persona, then settings), then for `chat` the configured `render` one. */
function explicitSelector(
	persona: Pick<Persona, "models">,
	install: Install,
	stage: ModelStage,
	settings: Settings,
): string | undefined {
	return (
		configuredSelector(persona, install, stage, settings) ??
		(stage === "chat" ? configuredSelector(persona, install, "render", settings) : undefined)
	);
}

/**
 * Selector chosen for a stage before resolution, or undefined when the stage is unconfigured.
 * `chat` (a reply with no verdict) falls back to the configured `render` model before its role default.
 */
export function stageSelector(
	persona: Pick<Persona, "models">,
	install: Install,
	stage: ModelStage,
	settings: Settings,
	adapterSelector?: string,
): string | undefined {
	if (STYLED_STAGES[stage] && adapterSelector) return adapterSelector;
	const configured = explicitSelector(persona, install, stage, settings);
	if (configured) return configured;
	const role = STAGE_DEFAULT_ROLE[stage];
	return role ? `@${role}` : undefined;
}

/** One model a stage may run on, in attempt order. */
export interface StageCandidate extends ResolvedStageModel {
	/** `configured`: persona or `council.models.*`; `role`: the active preset's role chain for the stage. */
	source: "configured" | "role";
}

/**
 * Routes that failed recently, shared by every persona and stage: a provider that refuses (403, revoked
 * credential, quota) is skipped for a while instead of being retried first on every council call.
 */
const FAILED_ROUTE_TTL_MS = 10 * 60_000;
const failedRoutes = new Map<string, { at: number; error: string }>();

function routeKey(model: Pick<Model<Api>, "provider" | "id">): string {
	return `${model.provider}/${model.id}`;
}

export function markCouncilRouteFailed(modelId: string, error: string, now = Date.now()): void {
	failedRoutes.set(modelId, { at: now, error });
}

/** Why a route is being skipped, or undefined when it is usable. */
export function councilRouteFailure(modelId: string, now = Date.now()): string | undefined {
	const failure = failedRoutes.get(modelId);
	if (!failure) return undefined;
	if (now - failure.at > FAILED_ROUTE_TTL_MS) {
		failedRoutes.delete(modelId);
		return undefined;
	}
	return failure.error;
}

export function clearCouncilRouteFailures(): void {
	failedRoutes.clear();
}

/**
 * Every model a stage may run on, in attempt order: the explicit selector (persona, then settings) first, then the
 * active model preset's chain for the stage's role (primary and its fallbacks). A configured provider that is gone or
 * refuses therefore never takes the council down: the preset's strongest available model of that kind answers.
 * `verdict2` stays opt-in: without an explicit selector it has no candidates; with one, the `slow` chain backs it.
 * Local-only stages keep only loopback models (I14).
 */
export function stageCandidates(
	persona: Pick<Persona, "models">,
	install: Install,
	stage: ModelStage,
	settings: Settings,
	registry: ModelRegistry,
): StageCandidate[] {
	const explicit = explicitSelector(persona, install, stage, settings);
	const role = STAGE_DEFAULT_ROLE[stage] ?? (explicit ? "slow" : undefined);
	if (!explicit && !role) return [];
	const pool = roleCandidatePool(role ?? stageRole(stage), settings, registry);
	const out: StageCandidate[] = [];
	const seen = new Set<string>();
	const push = (model: Model<Api>, selector: string, thinkingLevel: unknown, source: StageCandidate["source"]) => {
		const key = routeKey(model);
		if (seen.has(key)) return;
		seen.add(key);
		if (LOCAL_ONLY_STAGES[stage] && !isLoopbackModel(model)) return;
		out.push({
			model,
			selector,
			thinkingLevel: typeof thinkingLevel === "string" ? thinkingLevel : undefined,
			source,
		});
	};
	if (explicit) {
		const resolved = resolveModelRoleValue(explicit, pool, {
			settings,
			matchPreferences: getModelMatchPreferences(settings),
		});
		if (resolved.model) push(resolved.model, explicit, resolved.thinkingLevel, "configured");
	}
	if (role) {
		let chain: RoleChainCandidate[] = [];
		try {
			chain = resolveRoleChain(role, settings, pool);
		} catch {
			// The active preset disables or lacks this role: only the explicit selector remains.
		}
		for (const candidate of chain) push(candidate.model, `@${role}`, candidate.thinkingLevel, "role");
	}
	return out;
}

/** First candidate not marked failed; when every route failed recently, the first candidate (it may be back). */
function pickCandidate(candidates: StageCandidate[], now = Date.now()): StageCandidate | undefined {
	return candidates.find(c => councilRouteFailure(routeKey(c.model), now) === undefined) ?? candidates[0];
}

export function resolveStageModel(
	persona: Pick<Persona, "models">,
	install: Install,
	stage: ModelStage,
	settings: Settings,
	registry: ModelRegistry,
	adapterSelector?: string,
): ResolvedStageModel | undefined {
	if (STYLED_STAGES[stage] && adapterSelector) {
		const resolved = resolveModelRoleValue(adapterSelector, roleCandidatePool(stageRole(stage), settings, registry), {
			settings,
			matchPreferences: getModelMatchPreferences(settings),
		});
		// An adapter is a specific served model: a fuzzy match onto another model must not stand in for it.
		if (!resolved.model || routeKey(resolved.model) !== adapterSelector) return undefined;
		return {
			model: resolved.model,
			selector: adapterSelector,
			thinkingLevel: typeof resolved.thinkingLevel === "string" ? resolved.thinkingLevel : undefined,
		};
	}
	const candidates = stageCandidates(persona, install, stage, settings, registry);
	const picked = pickCandidate(candidates);
	if (picked) return { model: picked.model, selector: picked.selector, thinkingLevel: picked.thinkingLevel };
	if (LOCAL_ONLY_STAGES[stage]) {
		const selector = stageSelector(persona, install, stage, settings);
		const resolved = selector
			? resolveModelRoleValue(selector, roleCandidatePool(stageRole(stage), settings, registry), { settings })
			: undefined;
		if (resolved?.model) {
			throw new Error(
				`council ${stage} model ${resolved.model.provider}/${resolved.model.id} is not local; perception and salience are pinned to loopback models (I14)`,
			);
		}
	}
	return undefined;
}

export interface StageRequest {
	system: string;
	user: string;
	maxTokens?: number;
	/** Fast utility calls (leak detector, salience, classifiers) skip reasoning. */
	fast?: boolean;
	signal: AbortSignal;
}

export interface StageResponse {
	text: string;
	modelId: string;
	/** Provider-reported tokens and cost of the call, when known (usage accounting of scheduled work). */
	usage?: { tokens: number; costUsd: number };
}

/** Stage-level text completion. The deliberation pipeline depends only on this interface. */
export interface CouncilLlm {
	complete(stage: ModelStage, request: StageRequest): Promise<StageResponse>;
	/** Text deltas as they arrive (render streams sentences to the user). */
	stream?(stage: ModelStage, request: StageRequest): AsyncIterable<string>;
	/** `provider/id` a stage resolves to, or undefined when unavailable (e.g. `verdict2` under local). */
	modelId(stage: ModelStage): string | undefined;
	/** Reason the persona runs below its configured setup (e.g. an uncertified adapter), if any. */
	degraded?(): Promise<string | undefined>;
}

export class RegistryCouncilLlm implements CouncilLlm {
	readonly #persona: LlmPersona;
	readonly #install: Install;
	readonly #settings: Settings;
	readonly #registry: ModelRegistry;
	readonly #councilRoot: string | undefined;
	readonly #cache = new Map<string, StageCandidate[]>();
	readonly #adapterCache = new Map<string, ResolvedStageModel | null>();
	#gate: Promise<AdapterGate> | undefined;
	#loadFailure: string | undefined;
	/** Last fallback per stage: which route failed and which one answered instead. */
	readonly #fallbacks = new Map<ModelStage, string>();

	constructor(
		persona: LlmPersona,
		install: Install,
		settings: Settings,
		registry: ModelRegistry,
		opts: { councilRoot?: string } = {},
	) {
		this.#persona = persona;
		this.#install = install;
		this.#settings = settings;
		this.#registry = registry;
		this.#councilRoot = opts.councilRoot;
	}

	/** Attempt order of a stage (explicit selector, then the preset's role chain). */
	candidates(stage: ModelStage): StageCandidate[] {
		let list = this.#cache.get(stage);
		if (!list) {
			list = stageCandidates(this.#persona, this.#install, stage, this.#settings, this.#registry);
			this.#cache.set(stage, list);
		}
		return list;
	}

	resolve(stage: ModelStage, adapterSelector?: string): ResolvedStageModel | undefined {
		if (STYLED_STAGES[stage] && adapterSelector) {
			const key = `${stage}\u0000${adapterSelector}`;
			if (!this.#adapterCache.has(key)) {
				this.#adapterCache.set(
					key,
					resolveStageModel(
						this.#persona,
						this.#install,
						stage,
						this.#settings,
						this.#registry,
						adapterSelector,
					) ?? null,
				);
			}
			return this.#adapterCache.get(key) ?? undefined;
		}
		const candidates = this.candidates(stage);
		if (candidates.length === 0) {
			// Surfaces the I14 refusal when only a remote model is configured for a local-only stage.
			return resolveStageModel(this.#persona, this.#install, stage, this.#settings, this.#registry);
		}
		return pickCandidate(candidates);
	}

	modelId(stage: ModelStage): string | undefined {
		const resolved = this.resolve(stage);
		return resolved ? routeKey(resolved.model) : undefined;
	}

	adapterStatus(): Promise<AdapterGate> {
		if (!this.#persona.adapter || !this.#councilRoot) return Promise.resolve({});
		this.#gate ??= adapterGate(this.#persona, this.#install, this.#councilRoot);
		return this.#gate;
	}

	async degraded(): Promise<string | undefined> {
		const reasons = [(await this.adapterStatus()).degraded ?? this.#loadFailure, ...this.#fallbacks.values()].filter(
			(reason): reason is string => reason !== undefined,
		);
		return reasons.length > 0 ? reasons.join("; ") : undefined;
	}

	/** Routes to try for a call: the certified adapter alone for a voicing stage, else the fallback chain. */
	async #routesForCall(stage: ModelStage): Promise<ResolvedStageModel[]> {
		if (STYLED_STAGES[stage]) {
			const gate = await this.adapterStatus();
			if (gate.selector) {
				const adapted = this.resolve(stage, gate.selector);
				if (adapted) return [adapted];
				this.#loadFailure = `certified adapter ${gate.selector} is not loaded in omp-local, base model used`;
			}
		}
		const candidates = this.candidates(stage);
		if (candidates.length === 0) {
			const only = this.resolve(stage);
			return only ? [only] : [];
		}
		const now = Date.now();
		const live = candidates.filter(c => councilRouteFailure(routeKey(c.model), now) === undefined);
		// Every route failed recently: try them all again rather than refuse outright.
		return live.length > 0 ? live : candidates;
	}

	/**
	 * Runs `attempt` on each route in order until one succeeds. A route that fails for any reason other than the
	 * caller's abort is marked failed for every council stage and the next route answers; the stage reports the
	 * fallback through `degraded()`. Only when every route fails does the call fail, naming each route's error.
	 */
	async #withFallback<T>(
		stage: ModelStage,
		signal: AbortSignal,
		attempt: (route: ResolvedStageModel) => Promise<T>,
	): Promise<T> {
		const routes = await this.#routesForCall(stage);
		if (routes.length === 0) {
			throw new Error(`council: no model resolves for stage "${stage}" (install ${this.#install})`);
		}
		const failures: string[] = [];
		for (const route of routes) {
			const id = routeKey(route.model);
			try {
				const result = await attempt(route);
				if (failures.length > 0) this.#fallbacks.set(stage, `${stage}: ${failures.join("; ")}; answered by ${id}`);
				else this.#fallbacks.delete(stage);
				return result;
			} catch (error) {
				if (signal.aborted) throw error;
				const message = error instanceof Error ? error.message : String(error);
				markCouncilRouteFailed(id, message);
				failures.push(`${id} failed (${message})`);
			}
		}
		throw new Error(`council ${stage}: every model route failed: ${failures.join("; ")}`);
	}

	async complete(stage: ModelStage, request: StageRequest): Promise<StageResponse> {
		return this.#withFallback(stage, request.signal, route => this.#completeOn(stage, route, request));
	}

	async #completeOn(stage: ModelStage, resolved: ResolvedStageModel, request: StageRequest): Promise<StageResponse> {
		const { model } = resolved;
		const sessionId = `council:${this.#persona.id}:${stage}`;
		const apiKey = await this.#registry.getApiKey(model, sessionId);
		if (!apiKey) throw new Error(`council: no credential for ${model.provider}/${model.id}`);
		const effort = toReasoningEffort(parseThinkingLevel(resolved.thinkingLevel));
		const complete = createPolicyCompletion({
			registry: this.#registry,
			settings: this.#settings,
			role: stageRole(stage),
		});
		const response = await retryTransientCompletion(
			() =>
				complete(
					model,
					{
						systemPrompt: [request.system],
						messages: [{ role: "user", content: request.user, timestamp: Date.now() }],
					},
					{
						apiKey: this.#registry.resolver(model, sessionId),
						sessionId,
						maxTokens: request.maxTokens,
						disableReasoning: request.fast === true,
						reasoning: request.fast ? undefined : effort,
						signal: request.signal,
					},
				),
			{ signal: request.signal, provider: model.provider },
		);
		if (response.stopReason === "error" || response.stopReason === "aborted") {
			throw new Error(`council ${stage} call failed: ${response.errorMessage ?? response.stopReason}`);
		}
		const text = response.content
			.map(block => (block.type === "text" ? block.text : ""))
			.join("")
			.trim();
		return {
			text,
			modelId: routeKey(model),
			usage: { tokens: response.usage.totalTokens, costUsd: response.usage.cost.total },
		};
	}

	async *stream(stage: ModelStage, request: StageRequest): AsyncIterable<string> {
		// A route may fail over only before its first delta: text already shown to the user is never replayed.
		let iterator: AsyncIterator<string> | undefined;
		let first: IteratorResult<string> | undefined;
		await this.#withFallback(stage, request.signal, async route => {
			const it = this.#streamOn(stage, route, request)[Symbol.asyncIterator]();
			first = await it.next();
			iterator = it;
		});
		if (!iterator || !first) return;
		for (let step = first; !step.done; step = await iterator.next()) yield step.value;
	}

	async *#streamOn(stage: ModelStage, resolved: ResolvedStageModel, request: StageRequest): AsyncIterable<string> {
		const { model } = resolved;
		const sessionId = `council:${this.#persona.id}:${stage}`;
		const apiKey = await this.#registry.getApiKey(model, sessionId);
		if (!apiKey) throw new Error(`council: no credential for ${model.provider}/${model.id}`);
		const effort = toReasoningEffort(parseThinkingLevel(resolved.thinkingLevel));
		const context: Context = {
			systemPrompt: [request.system],
			messages: [{ role: "user", content: request.user, timestamp: Date.now() }],
		};
		const options: SimpleStreamOptions = {
			apiKey: this.#registry.resolver(model, sessionId),
			sessionId,
			maxTokens: request.maxTokens,
			disableReasoning: request.fast === true,
			reasoning: request.fast ? undefined : effort,
			signal: request.signal,
		};
		const prepare = createAuxiliaryRequestPolicy({
			registry: this.#registry,
			settings: this.#settings,
			role: stageRole(stage),
		});
		const events = streamSimple(model, context, await prepare(model, context, options));
		for await (const event of events) {
			if (event.type === "text_delta") yield event.delta;
			else if (event.type === "error") {
				throw new Error(`council ${stage} stream failed: ${event.error.errorMessage ?? event.reason}`);
			}
		}
	}
}
