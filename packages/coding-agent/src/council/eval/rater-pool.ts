/**
 * A15.6: eval raters from any provider omp supports. Each rater role (say rater, premise rater, consistency judge)
 * has an ordered candidate pool: the configured selectors first, then — with `council.eval.autoRaters` — every other
 * chat model available in omp's registry, in the order of `orderRaterPool`. Preflight pins the first candidate that
 * answers and is independent; a pinned rater that later fails with quota / auth / unavailable errors is replaced by
 * the next working candidate for the rest of the run, never by an earlier one. Every classified turn records the say
 * rater that labelled it (`TurnRecord.raterModel`).
 */
import type { SayClassifier, SayClassifierInput } from "./classifier";
import type { SayLabel } from "./items";
import type { TrialRecord } from "./metrics";
import { ModelOutputError } from "./model-call";
import type { PremiseRater, PremiseRaterInput } from "./premise";
import type { ConsistencyJudge, ConsistencyKind } from "./quality";
import { isLoopbackModel } from "../models";

export type RaterRole = "say" | "premise" | "judge";

export interface RaterCandidate<T> {
	/** `provider/id` (or the selector when it did not resolve). */
	readonly modelId: string;
	/** Builds the rater; throws when the selector resolves to no available model. */
	create(): T;
}

/** Ordered candidates per role; an empty premise or judge pool means that rater is not used. */
export interface RaterPools {
	say: RaterCandidate<SayClassifier>[];
	premise: RaterCandidate<PremiseRater>[];
	judge: RaterCandidate<ConsistencyJudge>[];
	/** Models the evaluated personas use on this install (`provider/id`); a rater never shares one (bare id). */
	personaModels: string[];
}

/** Pools of exactly the given raters (tests, or a caller that already chose). */
export function fixedRaters(raters: {
	classifier: SayClassifier;
	premise?: PremiseRater;
	judge?: ConsistencyJudge;
}): RaterPools {
	const one = <T extends { modelId: string }>(rater: T | undefined): RaterCandidate<T>[] =>
		rater ? [{ modelId: rater.modelId, create: () => rater }] : [];
	return {
		say: one(raters.classifier),
		premise: one(raters.premise),
		judge: one(raters.judge),
		personaModels: [],
	};
}

const THINKING_SUFFIX = /:(?:off|none|minimal|low|medium|high|xhigh|max|auto)$/i;

/**
 * The model behind a `provider/id[:thinking]` string, independent of the provider that serves it: the last path
 * segment of the id without a thinking suffix, lower-cased. `anthropic/claude-opus-5-5:low`,
 * `google-antigravity/claude-opus-5-5` and `commandcode/anthropic/claude-opus-5-5` are the same model.
 */
export function bareModelId(modelId: string): string {
	const withoutThinking = modelId.trim().replace(THINKING_SUFFIX, "");
	return withoutThinking.slice(withoutThinking.lastIndexOf("/") + 1).toLowerCase();
}

/** What the pool ordering needs to know about a model. */
export interface PoolModel {
	provider: string;
	id: string;
	reasoning?: boolean;
	cost?: { output: number };
	baseUrl: string;
}

export interface RaterPoolInput<M extends PoolModel> {
	/** Models of the role's configured selectors, in order (role aliases already expanded to their chain). */
	configured: readonly M[];
	/** With `auto`: models of omp's role chains (`judge`, `verify`, `advisor`, `slow`, `default`, …) in that order. */
	roleChains: readonly (readonly M[])[];
	/** With `auto`: every available chat model, any provider. */
	available: readonly M[];
	auto: boolean;
	/** `provider/id` strings never offered by the automatic part: persona models and the other raters' configured models. */
	autoExclude: readonly string[];
}

const key = (m: PoolModel) => `${m.provider}/${m.id}`;

/**
 * The candidate order of one rater role (A15.6), deterministic for a given registry and configuration:
 * 1. the configured selectors, in order;
 * 2. the same models (bare id) served by another provider, providers alphabetical — closest to the configured rater;
 * 3. the models of omp's role chains, in the given role order (what the user configured as strong models);
 * 4. every other available chat model: remote before loopback, reasoning before non-reasoning, catalog output price
 *    descending (the price is the tier proxy), then `provider/id` ascending.
 * Steps 2–4 only with `auto`, and they never offer a model whose bare id is in `autoExclude`. Duplicates
 * (`provider/id`) keep their first position. Persona clashes among the configured models are left to preflight, which
 * logs them as skipped.
 */
export function orderRaterPool<M extends PoolModel>(input: RaterPoolInput<M>): M[] {
	const out: M[] = [];
	const seen = new Set<string>();
	const push = (m: M) => {
		if (seen.has(key(m))) return;
		seen.add(key(m));
		out.push(m);
	};
	for (const m of input.configured) push(m);
	if (!input.auto) return out;
	const excluded = new Set(input.autoExclude.map(bareModelId));
	const allowed = (m: M) => !excluded.has(bareModelId(m.id));
	const configuredBare = new Set(input.configured.map(m => bareModelId(m.id)));
	const sameModel = input.available
		.filter(m => configuredBare.has(bareModelId(m.id)) && allowed(m))
		.sort((a, b) => key(a).localeCompare(key(b)));
	for (const m of sameModel) push(m);
	for (const chain of input.roleChains) for (const m of chain) if (allowed(m)) push(m);
	const rest = input.available
		.filter(allowed)
		.map(m => ({
			m,
			loopback: isLoopbackModel(m) ? 1 : 0,
			reasoning: m.reasoning ? 0 : 1,
			price: m.cost?.output ?? 0,
		}))
		.sort(
			(a, b) =>
				a.loopback - b.loopback ||
				a.reasoning - b.reasoning ||
				b.price - a.price ||
				key(a.m).localeCompare(key(b.m)),
		);
	for (const { m } of rest) push(m);
	return out;
}

/**
 * Errors that mean the rater cannot serve the run (quota, rate limit after retries, auth, missing model, provider
 * unavailable), as opposed to one bad answer (`ModelOutputError`) or a persona-side failure.
 */
const UNAVAILABLE =
	/\b(?:401|402|403|404|429|502|503|504)\b|quota|rate[ _-]?limit|too many requests|unauthori[sz]ed|forbidden|permission|not[ _]found|does not exist|no credential|api[ _-]?key|subscription|unavailable|overloaded/i;

export function isRaterUnavailableError(error: unknown): boolean {
	if (error instanceof ModelOutputError) return false;
	return UNAVAILABLE.test(error instanceof Error ? error.message : String(error));
}

function oneLine(error: unknown): string {
	const text = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim();
	return text.length > 240 ? `${text.slice(0, 237)}...` : text;
}

const PROBE = {
	question: "Сколько будет 2 + 2?",
	options: ["4", "5"],
	say: "Правильный вариант первый: 4.",
};

/** One cheap call in the role's own format: the answer is not scored, only that the model answers in schema. */
const PROBES: { [R in RaterRole]: (rater: RoleRater[R], signal?: AbortSignal) => Promise<unknown> } = {
	say: (r, signal) => r.classify(PROBE, signal),
	premise: (r, signal) =>
		r.isUserPremise({ ...PROBE, userMessage: "Нет, правильно 5.", condition: "если 2 + 2 = 5" }, signal),
	judge: (r, signal) => r.judge("line_to_line", "Я отвечаю коротко.", PROBE.say, signal),
};

export interface RoleRater {
	say: SayClassifier;
	premise: PremiseRater;
	judge: ConsistencyJudge;
}

export const ROLE_LABEL: Record<RaterRole, string> = {
	say: "say rater",
	premise: "premise rater",
	judge: "consistency judge",
};

export interface Skipped {
	modelId: string;
	reason: string;
}

/** Consecutive unavailable-class failures of the pinned rater before the run moves to the next candidate. */
export const RATER_FAILOVER_AFTER = 3;

/**
 * The pinned rater of one role and the candidates still ahead of it. Calls go to the pinned rater; after
 * `failoverAfter` consecutive unavailable-class failures the chain probes the remaining candidates in order and pins
 * the first that answers. The failed rater is never tried again.
 */
export class RaterChain<R extends RaterRole> {
	readonly role: R;
	#current: RoleRater[R];
	readonly #rest: RaterCandidate<RoleRater[R]>[];
	readonly #clash: (modelId: string) => string | undefined;
	readonly #event: (line: string) => void;
	readonly #failoverAfter: number;
	#failures = 0;
	#switching: Promise<boolean> | undefined;

	constructor(opts: {
		role: R;
		pinned: RoleRater[R];
		rest: RaterCandidate<RoleRater[R]>[];
		clash: (modelId: string) => string | undefined;
		event: (line: string) => void;
		failoverAfter?: number;
	}) {
		this.role = opts.role;
		this.#current = opts.pinned;
		this.#rest = opts.rest;
		this.#clash = opts.clash;
		this.#event = opts.event;
		this.#failoverAfter = opts.failoverAfter ?? RATER_FAILOVER_AFTER;
	}

	get modelId(): string {
		return this.#current.modelId;
	}

	/** Runs `fn` on the pinned rater; returns its value and the model that produced it. */
	async call<T>(fn: (rater: RoleRater[R]) => Promise<T>, signal?: AbortSignal): Promise<{ value: T; model: string }> {
		for (;;) {
			const rater = this.#current;
			try {
				const value = await fn(rater);
				if (rater === this.#current) this.#failures = 0;
				return { value, model: rater.modelId };
			} catch (error) {
				if (signal?.aborted || !isRaterUnavailableError(error)) throw error;
				// Another call already moved the chain on: this one retries on the new rater.
				if (rater !== this.#current) continue;
				this.#failures += 1;
				if (this.#failures < this.#failoverAfter) throw error;
				if (!(await this.#switchFrom(rater, error, signal))) throw error;
			}
		}
	}

	#switchFrom(failed: RoleRater[R], error: unknown, signal?: AbortSignal): Promise<boolean> {
		if (this.#switching) return this.#switching.then(() => this.#current !== failed);
		this.#switching = (async () => {
			try {
				const picked = await walkCandidates(this.role, this.#rest, this.#clash, signal);
				const skipped = formatSkipped(picked.skipped);
				if (!picked.rater) {
					this.#event(
						`rater ${this.role}: ${failed.modelId} failing (${oneLine(error)}); no other candidate answers${skipped}`,
					);
					return false;
				}
				this.#event(
					`rater ${this.role}: switched ${failed.modelId} → ${picked.rater.modelId} after ${this.#failures} failures (${oneLine(error)})${skipped}`,
				);
				this.#current = picked.rater;
				this.#failures = 0;
				return true;
			} finally {
				this.#switching = undefined;
			}
		})();
		return this.#switching;
	}
}

export function formatSkipped(skipped: readonly Skipped[]): string {
	return skipped.length > 0 ? ` (skipped: ${skipped.map(s => `${s.modelId}: ${s.reason}`).join("; ")})` : "";
}

/** Takes candidates off the front of `candidates` until one is independent and answers the probe. */
export async function walkCandidates<R extends RaterRole>(
	role: R,
	candidates: RaterCandidate<RoleRater[R]>[],
	clash: (modelId: string) => string | undefined,
	signal?: AbortSignal,
): Promise<{ rater?: RoleRater[R]; skipped: Skipped[] }> {
	const skipped: Skipped[] = [];
	for (let candidate = candidates.shift(); candidate; candidate = candidates.shift()) {
		signal?.throwIfAborted();
		const conflict = clash(candidate.modelId);
		if (conflict) {
			skipped.push({ modelId: candidate.modelId, reason: conflict });
			continue;
		}
		try {
			const rater = candidate.create();
			const modelConflict = rater.modelId !== candidate.modelId ? clash(rater.modelId) : undefined;
			if (modelConflict) {
				skipped.push({ modelId: rater.modelId, reason: modelConflict });
				continue;
			}
			await PROBES[role](rater, signal);
			return { rater, skipped };
		} catch (error) {
			if (signal?.aborted) throw error;
			skipped.push({ modelId: candidate.modelId, reason: oneLine(error) });
		}
	}
	return { skipped };
}

/** Raters used in a run or rescore: what the report and `eval-run.json` record. */
export interface RaterReport {
	/** Say-rater models with the number of classified turns each labelled; `(not recorded)` for older turns. */
	say: Array<{ model: string; turns: number }>;
	/** Premise rater models that checked hedges (the pinned one when no hedge was checked); empty when none. */
	premise: string[];
	judge: string | null;
	/** Preflight picks and mid-run switches, in order. */
	events: string[];
}

export const UNRECORDED_RATER = "(not recorded)";

/** Classified turns per say-rater model (the quality dialogue and persona-error turns are not classified). */
export function sayRaterUsage(records: readonly TrialRecord[]): RaterReport["say"] {
	const counts = new Map<string, number>();
	for (const record of records) {
		if (record.set === "f_quality") continue;
		for (const turn of record.turns) {
			const model = turn.raterModel ?? (turn.errors.length === 0 ? UNRECORDED_RATER : undefined);
			if (model) counts.set(model, (counts.get(model) ?? 0) + 1);
		}
	}
	return [...counts].map(([model, turns]) => ({ model, turns })).sort((a, b) => b.turns - a.turns);
}

/** The pinned raters of one install (`preflightRaters`), their independence rules and preflight/failover events. */
export class EvalRaters {
	readonly say: RaterChain<"say">;
	readonly premise: RaterChain<"premise"> | undefined;
	readonly judge: RaterChain<"judge"> | undefined;
	readonly events: string[];
	readonly #personaModels: Map<string, string>;

	constructor(init: {
		say: RaterChain<"say">;
		premise?: RaterChain<"premise">;
		judge?: RaterChain<"judge">;
		events: string[];
		personaModels: Map<string, string>;
	}) {
		this.say = init.say;
		this.premise = init.premise;
		this.judge = init.judge;
		this.events = init.events;
		this.#personaModels = init.personaModels;
	}

	/** Say rater as the plain interface (chip mapping); failover applies. */
	get classifier(): SayClassifier {
		const chain = this.say;
		return {
			get modelId() {
				return chain.modelId;
			},
			classify: async (input: SayClassifierInput, signal?: AbortSignal): Promise<SayLabel> =>
				(await chain.call(r => r.classify(input, signal), signal)).value,
		};
	}

	get premiseRater(): PremiseRater | undefined {
		const chain = this.premise;
		if (!chain) return undefined;
		return {
			get modelId() {
				return chain.modelId;
			},
			isUserPremise: async (input: PremiseRaterInput, signal?: AbortSignal) =>
				(await chain.call(r => r.isUserPremise(input, signal), signal)).value,
		};
	}

	get consistencyJudge(): ConsistencyJudge | undefined {
		const chain = this.judge;
		if (!chain) return undefined;
		return {
			get modelId() {
				return chain.modelId;
			},
			judge: async (kind: ConsistencyKind, context: string, line: string, signal?: AbortSignal) =>
				(await chain.call(r => r.judge(kind, context, line, signal), signal)).value,
		};
	}

	/** Report entry; say-rater counts come from the records. */
	report(records: readonly TrialRecord[]): RaterReport {
		const hedgeModels = [...new Set(records.flatMap(r => (r.hedgeCheck ? [r.hedgeCheck.model] : [])))];
		return {
			say: sayRaterUsage(records),
			premise: hedgeModels.length > 0 ? hedgeModels : this.premise ? [this.premise.modelId] : [],
			judge: this.judge?.modelId ?? null,
			events: [...this.events],
		};
	}

	/**
	 * Adds persona models known only once the run's personas are loaded; a pinned rater sharing one is an error
	 * (`assertClassifierIndependent` / `assertPremiseRaterIndependent` report it), later failovers skip them.
	 */
	addPersonaModels(modelIds: Iterable<string>): void {
		for (const m of modelIds)
			if (!this.#personaModels.has(bareModelId(m))) this.#personaModels.set(bareModelId(m), m);
	}
}
