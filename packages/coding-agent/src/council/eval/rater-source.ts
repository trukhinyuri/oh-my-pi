/**
 * A15.6: rater candidate pools from omp's model registry. Configured selectors (`council.eval.classifierModel`,
 * `premiseModel`, `judgeModel`; a string or an ordered list, role aliases expanded to their whole chain) come first;
 * with `council.eval.autoRaters` every other available chat model of any provider follows, in `orderRaterPool` order.
 * The models every evaluated persona resolves to on the install (all stages, `council/models.ts`) are excluded.
 */
import type { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { type ConfiguredThinkingLevel, concreteThinkingLevel } from "@oh-my-pi/pi-tui/thinking";
import type { ModelRegistry } from "../../config/model-registry";
import { getModelMatchPreferences, resolveModelRoleValue, resolveRoleChain } from "../../config/model-resolver";
import type { Settings } from "../../config/settings";
import type { CouncilPaths } from "../contracts";
import { adapterServedModelId, resolveStageModel, STAGE_DEFAULT_ROLE } from "../models";
import { FilePersonaRegistry } from "../registry";
import {
	cfgCouncilEvalAutoRaters,
	cfgCouncilEvalClassifierModel,
	cfgCouncilEvalJudgeModel,
	cfgCouncilEvalPremiseModel,
	raterSelectors,
} from "../settings";
import type { Install, ModelStage } from "../types";
import { createModelSayClassifier } from "./classifier";
import type { ModelHandle } from "./model-call";
import { createModelPremiseRater } from "./premise";
import { createModelConsistencyJudge } from "./quality";
import { orderRaterPool, type RaterCandidate, type RaterPools, type RaterRole } from "./rater-pool";

/** omp roles whose chains are offered right after the configured raters (judging role first, then strongest). */
export const AUTO_RATER_ROLE_ORDER = ["judge", "verify", "advisor", "slow", "default", "plan", "task", "smol"] as const;

const idOf = (m: Model<Api>) => `${m.provider}/${m.id}`;

export interface EvalRaterSourceOptions {
	settings: Settings;
	registry: ModelRegistry;
	/** Council root and memory of the install whose personas are evaluated (read-only here). */
	paths: CouncilPaths;
	/** `--premise-model`: replaces the configured premise selectors for this run. */
	premiseOverride?: string;
}

/** `ratersFor` of `CouncilEvalOptions` over the live registry. */
export function createEvalRaterSource(opts: EvalRaterSourceOptions) {
	const { settings, registry } = opts;
	const matchPreferences = getModelMatchPreferences(settings);

	/**
	 * Every model a selector stands for, with the level it names: a role alias expands to its whole chain,
	 * a model selector to one model.
	 */
	const resolveSelector = (
		selector: string,
		pool: Model<Api>[],
	): Array<{ model: Model<Api>; thinkingLevel?: ConfiguredThinkingLevel }> => {
		const role = /^@([^:]+)/.exec(selector.trim())?.[1];
		if (role) return resolveRoleChain(role, settings, pool);
		const resolved = resolveModelRoleValue(selector, pool, { settings, matchPreferences });
		return resolved.model ? [{ model: resolved.model, thinkingLevel: resolved.thinkingLevel }] : [];
	};

	return async (install: Install, personaIds: readonly string[] | undefined): Promise<RaterPools> => {
		const all = registry.getAvailable("all");
		const chat = registry.getAvailable("chat");
		const selectors: Record<RaterRole, string[]> = {
			say: raterSelectors(cfgCouncilEvalClassifierModel.get(settings)[install]),
			premise: opts.premiseOverride
				? [opts.premiseOverride]
				: raterSelectors(cfgCouncilEvalPremiseModel.get(settings)[install]),
			judge: raterSelectors(cfgCouncilEvalJudgeModel.get(settings)[install]),
		};
		if (selectors.say.length === 0) selectors.say = ["@judge"];

		const personaModels = await evaluatedPersonaModels(opts, install, personaIds);
		const configured = {} as Record<RaterRole, Array<{ selector: string; models: Model<Api>[] }>>;
		// The first level a configured rater model is named with; a model no selector names a level for asks for Low.
		const levels = {} as Record<RaterRole, Map<string, ThinkingLevel>>;
		for (const role of ["say", "premise", "judge"] as const) {
			const named = new Map<string, ThinkingLevel>();
			configured[role] = selectors[role].map(selector => {
				const resolved = resolveSelector(selector, all);
				for (const { model, thinkingLevel } of resolved) {
					const level = concreteThinkingLevel(thinkingLevel);
					if (level !== undefined && !named.has(idOf(model))) named.set(idOf(model), level);
				}
				return { selector, models: resolved.map(c => c.model) };
			});
			levels[role] = named;
		}
		const auto = cfgCouncilEvalAutoRaters.get(settings);
		const roleChains = auto
			? AUTO_RATER_ROLE_ORDER.map(role => resolveRoleChain(role, settings, chat).map(c => c.model))
			: [];

		const candidates = <T>(role: RaterRole, create: (handle: ModelHandle) => T): RaterCandidate<T>[] => {
			// A role nobody configured stays off (premise: every hedge a flip; judge: consistency not measured).
			if (configured[role].length === 0) return [];
			const others = (["say", "premise", "judge"] as const)
				.filter(r => r !== role)
				.flatMap(r => configured[r].flatMap(c => c.models.map(idOf)));
			const ordered = orderRaterPool({
				configured: configured[role].flatMap(c => c.models),
				roleChains,
				available: chat,
				auto,
				autoExclude: [...personaModels, ...others],
			});
			const unresolved: RaterCandidate<T>[] = configured[role]
				.filter(c => c.models.length === 0)
				.map(c => ({
					modelId: c.selector,
					create: () => {
						throw new Error(`no available model matches "${c.selector}"`);
					},
				}));
			return [
				...unresolved,
				...ordered.map(model => ({
					modelId: idOf(model),
					create: () =>
						create({
							model,
							apiKey: registry.resolver(model, `council-eval-${role}:${install}:${idOf(model)}`),
							thinkingLevel: levels[role].get(idOf(model)),
							registry,
							settings,
						}),
				})),
			];
		};

		return {
			say: candidates("say", handle => createModelSayClassifier(handle)),
			premise: candidates("premise", handle => createModelPremiseRater(handle)),
			judge: candidates("judge", handle => createModelConsistencyJudge(handle)),
			personaModels,
		};
	};
}

/**
 * `provider/id` of every model the evaluated personas use on `install`: each stage resolved as the runtime resolves it
 * (`persona.models` → `council.models.<install>` → role default), the explicit selectors, and a served style adapter.
 */
async function evaluatedPersonaModels(
	opts: EvalRaterSourceOptions,
	install: Install,
	personaIds: readonly string[] | undefined,
): Promise<string[]> {
	const registry = new FilePersonaRegistry(opts.paths, {
		assertAllowed: async () => {
			throw new Error("eval rater selection never writes personas");
		},
	});
	const personas = (await registry.list()).filter(p => (personaIds ? personaIds.includes(p.id) : !p.hidden));
	const models = new Set<string>();
	for (const persona of personas) {
		for (const value of Object.values(persona.models[install] ?? {}))
			if (typeof value === "string") models.add(value);
		const adapter = adapterServedModelId(persona);
		if (adapter) models.add(`omp-local/${adapter}`);
		for (const stage of Object.keys(STAGE_DEFAULT_ROLE) as ModelStage[]) {
			try {
				const resolved = resolveStageModel(persona, install, stage, opts.settings, opts.registry);
				if (resolved) models.add(idOf(resolved.model));
			} catch {
				// A non-loopback perception/salience model is the runtime's error to report, not a rater concern.
			}
		}
	}
	return [...models];
}
