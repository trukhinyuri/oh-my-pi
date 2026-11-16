import { Effort, type Model } from "@oh-my-pi/pi-ai";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import {
	AUTO_THINKING,
	type ConfiguredThinkingLevel,
	clampThinkingLevelToCeiling,
	parseEffort,
	resolveProvisionalAutoLevel,
	resolveThinkingLevelForModel,
} from "@oh-my-pi/pi-tui/thinking";
import {
	assertModelPresetEffort,
	modelPresetAllowedEfforts,
	modelPresetManuallyAdmits,
	modelPresetThinkingPolicy,
} from "../config/model-preset-execution";
import type { Settings } from "../config/settings";
import { cfgProvidersAutoThinkingMaxEffort, cfgProvidersAutoThinkingMinEffort } from "../session/settings";
import type { SessionManager } from "../session/session-manager";
import { EPHEMERAL_MODEL_CHANGE_ROLE, PREWALK_MODEL_CHANGE_ROLE } from "../session/session-entries";

export interface AutoThinkingPolicyDeps {
	settings: Settings;
	model: Model;
	thinkingLevelCeiling?: Effort;
	role?: string;
}

/** Policy errors are admission failures, not judge failures eligible for a best-effort fallback. */
export class AutoThinkingPolicyError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "AutoThinkingPolicyError";
	}
}

export function autoThinkingCeiling({ settings, thinkingLevelCeiling }: AutoThinkingPolicyDeps): Effort {
	const configured =
		modelPresetThinkingPolicy(settings)?.autoMaxEffort ??
		parseEffort(cfgProvidersAutoThinkingMaxEffort.get(settings)) ??
		Effort.XHigh;
	if (thinkingLevelCeiling === undefined) return configured;
	return THINKING_EFFORTS.indexOf(thinkingLevelCeiling) < THINKING_EFFORTS.indexOf(configured)
		? thinkingLevelCeiling
		: configured;
}

/** Captured minima override, rather than mutate, the user's legacy global preference. */
export function autoThinkingFloor(settings: Settings): Effort {
	return (
		modelPresetThinkingPolicy(settings)?.autoMinEffort ??
		parseEffort(cfgProvidersAutoThinkingMinEffort.get(settings)) ??
		Effort.Low
	);
}

/** Concrete local controls only; the shared eligibility facade owns local-to-wire AA matching. */
export function autoThinkingPool(deps: AutoThinkingPolicyDeps): readonly Effort[] {
	const { settings, model, role } = deps;
	if (modelPresetThinkingPolicy(settings)?.mode === "fixed") {
		throw new AutoThinkingPolicyError("This model preset fixes thinking effort; auto is not permitted.");
	}
	const allowed = modelPresetAllowedEfforts(settings, model, role);
	const supported = getSupportedEfforts(model);
	const aboveLow = supported.filter(level => THINKING_EFFORTS.indexOf(level) >= THINKING_EFFORTS.indexOf(Effort.Low));
	const ceilingIndex = THINKING_EFFORTS.indexOf(autoThinkingCeiling(deps));
	const pool = (aboveLow.length ? aboveLow : supported).filter(
		level => (allowed === undefined || allowed.includes(level)) && THINKING_EFFORTS.indexOf(level) <= ceilingIndex,
	);
	if (allowed !== undefined && pool.length === 0) {
		throw new AutoThinkingPolicyError(
			`No AA-qualified thinking effort is available for ${model.provider}/${model.id} under the active ceiling.`,
		);
	}
	// Legacy classification offered its supported ladder and applied the minimum after the answer.
	if (allowed === undefined) return pool;
	const floor = autoThinkingFloor(settings);
	const atFloor = pool.filter(level => THINKING_EFFORTS.indexOf(level) >= THINKING_EFFORTS.indexOf(floor));
	if (atFloor.length === 0 && modelPresetThinkingPolicy(settings)?.autoMinEffort !== undefined) {
		throw new AutoThinkingPolicyError(
			`No AA-qualified thinking effort is available for ${model.provider}/${model.id} under the captured minimum.`,
		);
	}
	return atFloor.length || pool.length === 0 ? atFloor : [pool[pool.length - 1]!];
}

/** Preserve a semantic preference only inside the eligible pool. Service failure passes no preference. */
export function resolveAutoThinkingEffort(deps: AutoThinkingPolicyDeps, preferred?: Effort): Effort | undefined {
	const eligible = autoThinkingPool(deps);
	const floorIndex = THINKING_EFFORTS.indexOf(autoThinkingFloor(deps.settings));
	const atFloor = eligible.filter(level => THINKING_EFFORTS.indexOf(level) >= floorIndex);
	const pool = atFloor.length || eligible.length === 0 ? atFloor : [eligible[eligible.length - 1]!];
	if (preferred === undefined) return pool[pool.length - 1];
	const rank = THINKING_EFFORTS.indexOf(preferred);
	return pool.findLast(level => THINKING_EFFORTS.indexOf(level) <= rank) ?? pool[0];
}

/**
 * The effort a step or turn takes when the controller cannot answer (failure, timeout, policy change) and
 * before the first classification: the agent's previous resolution when still eligible, otherwise the
 * model's configured provisional auto level inside the permitted pool. Never the pool's top by default —
 * an unavailable judge must not silently run every step at max.
 */
export function autoThinkingFallbackEffort(deps: AutoThinkingPolicyDeps, previous?: Effort): Effort | undefined {
	if (previous !== undefined && autoThinkingPool(deps).includes(previous)) return previous;
	return resolveAutoThinkingEffort(deps, resolveProvisionalAutoLevel(deps.model));
}

/** Stable across equivalent captures; a same-model preset/ceiling edit invalidates in-flight judgments too. */
export function autoThinkingPolicyKey(deps: AutoThinkingPolicyDeps): string {
	return JSON.stringify([
		autoThinkingPool(deps),
		modelPresetThinkingPolicy(deps.settings),
		autoThinkingFloor(deps.settings),
		deps.role,
	]);
}

export function fixedPresetThinkingLevel(settings: Settings, model: Model, role?: string): ThinkingLevel | undefined {
	if (modelPresetThinkingPolicy(settings)?.mode !== "fixed") return undefined;
	const allowed = modelPresetAllowedEfforts(settings, model, role);
	// A hand-picked model carries no AA effort to pin: it keeps the concrete level the operator chose.
	if (!allowed && modelPresetManuallyAdmits(settings, model)) return undefined;
	if (!allowed || allowed.length !== 1) {
		throw new AutoThinkingPolicyError(
			`Fixed preset requires one qualified effort for ${model.provider}/${model.id}.`,
		);
	}
	return allowed[0] === "off" ? ThinkingLevel.Off : allowed[0];
}

/** Validate configured pins after the normal model clamp; never silently turn a fixed team into auto. */
export function assertPresetThinkingSelection(
	settings: Settings,
	model: Model | undefined,
	level: ConfiguredThinkingLevel | undefined,
	role?: string,
	ceiling?: Effort,
): void {
	if (!model) return;
	const fixed = fixedPresetThinkingLevel(settings, model, role);
	if (level === AUTO_THINKING) {
		const manualUnderFixed =
			modelPresetThinkingPolicy(settings)?.mode === "fixed" && modelPresetManuallyAdmits(settings, model);
		if (fixed !== undefined || manualUnderFixed)
			throw new AutoThinkingPolicyError("This model preset fixes thinking effort; auto is not permitted.");
		// A bounded auto child needs one qualified effort under its ceiling: fail the spawn, not its first step.
		if (ceiling !== undefined) autoThinkingPool({ settings, model, role, thinkingLevelCeiling: ceiling });
		return;
	}
	const effective = resolveThinkingLevelForModel(model, level);
	if (fixed !== undefined && effective !== fixed) {
		throw new AutoThinkingPolicyError(
			`This model preset requires ${fixed} thinking for ${model.provider}/${model.id}.`,
		);
	}
	if (modelPresetAllowedEfforts(settings, model, role) === undefined) return;
	if (effective === undefined) {
		throw new AutoThinkingPolicyError(
			`A concrete AA-qualified effort is required for ${model.provider}/${model.id}.`,
		);
	}
	assertModelPresetEffort(settings, model, effective, role);
}

/**
 * A delegated child's thinking selection under the captured policy. A captured `auto` policy keeps the
 * child on its per-step controller: a concrete effort (caller hint, `:level` suffix or agent default)
 * becomes that controller's ceiling instead of pinning the child to it. A fixed policy, a policy
 * without a mode, and non-effort selectors (`auto`, `off`, `inherit`) pass through unchanged for
 * {@link assertPresetThinkingSelection} to judge.
 */
export function resolveChildThinkingSelection(
	settings: Settings,
	selected: ConfiguredThinkingLevel | undefined,
	ceiling: Effort | undefined,
): { thinkingLevel: ConfiguredThinkingLevel | undefined; thinkingLevelCeiling: Effort | undefined } {
	const effort = parseEffort(selected);
	if (effort === undefined || modelPresetThinkingPolicy(settings)?.mode !== "auto") {
		return { thinkingLevel: selected, thinkingLevelCeiling: ceiling };
	}
	const lower = ceiling !== undefined && THINKING_EFFORTS.indexOf(ceiling) < THINKING_EFFORTS.indexOf(effort);
	return { thinkingLevel: AUTO_THINKING, thinkingLevelCeiling: lower ? ceiling : effort };
}

/** Advisor and automatic model-hop controls share eligibility without enabling the difficulty classifier. */
export function resolvePresetFollowingEffort(
	settings: Settings,
	model: Model,
	preferred: ThinkingLevel | undefined,
	role?: string,
): ThinkingLevel | undefined {
	const fixed = fixedPresetThinkingLevel(settings, model, role);
	if (fixed !== undefined) return fixed;
	const allowed = modelPresetAllowedEfforts(settings, model, role);
	if (allowed === undefined) return resolveThinkingLevelForModel(model, preferred);
	if (preferred === ThinkingLevel.Off && allowed.includes("off")) return ThinkingLevel.Off;
	return resolveAutoThinkingEffort(
		{ settings, model, role },
		preferred === ThinkingLevel.Off || preferred === ThinkingLevel.Inherit ? undefined : preferred,
	);
}

/** Recover only an explicit workload role, never infer cyber permission from a model's name. */
export function modelPresetSessionRole(manager: SessionManager, initialRole?: string): string | undefined {
	if (initialRole) return initialRole;
	const latest = manager.getLastModelChangeRole({ skipEphemeral: true });
	if (!latest?.startsWith("subagent:")) return latest;
	const entry = manager
		.getBranch()
		.findLast(
			item =>
				item.type === "model_change" &&
				item.role !== EPHEMERAL_MODEL_CHANGE_ROLE &&
				item.role !== PREWALK_MODEL_CHANGE_ROLE &&
				!item.role?.startsWith("subagent:"),
		);
	return entry?.type === "model_change" ? (entry.role ?? "default") : undefined;
}

/**
 * Reconciles a non-explicit (session-restored or model/global-default) thinking selector
 * with the active preset/AA execution policy for `model`. Explicit caller overrides
 * (`--thinking`, `:effort` on `--model`, interactive `setThinkingLevel`) do not pass
 * through here and continue to fail closed in {@link assertModelPresetSelection} and
 * {@link assertPresetThinkingSelection}.
 */
export function reconcileRestoredPresetThinkingLevel(
	settings: Settings,
	model: Model | undefined,
	level: ConfiguredThinkingLevel | undefined,
	role?: string,
	ceiling?: Effort,
): ConfiguredThinkingLevel | undefined {
	if (!model) return level;
	const fixed = fixedPresetThinkingLevel(settings, model, role);
	if (fixed !== undefined) return fixed;
	const allowed = modelPresetAllowedEfforts(settings, model, role);
	if (allowed === undefined || allowed.length === 0) return level;
	if (level === AUTO_THINKING) return level;
	const clamped = clampThinkingLevelToCeiling(model, level, ceiling);
	const effective = resolveThinkingLevelForModel(model, clamped);
	if (
		effective !== undefined &&
		allowed.includes(effective) &&
		level !== undefined &&
		level !== ThinkingLevel.Inherit &&
		allowed.includes(level)
	) {
		return level;
	}
	if ((level === ThinkingLevel.Off || !model.reasoning) && allowed.includes("off")) {
		return ThinkingLevel.Off;
	}
	const supported = getSupportedEfforts(model);
	const maxIndex = ceiling === undefined ? THINKING_EFFORTS.length : THINKING_EFFORTS.indexOf(ceiling);
	const concreteAllowed = THINKING_EFFORTS.filter(
		effort => allowed.includes(effort) && supported.includes(effort) && THINKING_EFFORTS.indexOf(effort) <= maxIndex,
	);
	if (concreteAllowed.length === 0) {
		return allowed.includes("off") ? ThinkingLevel.Off : level;
	}
	const preferred = parseEffort(effective) ?? parseEffort(level);
	if (preferred === undefined) return concreteAllowed[concreteAllowed.length - 1];
	const floorIndex = THINKING_EFFORTS.indexOf(autoThinkingFloor(settings));
	const atFloor = concreteAllowed.filter(effort => THINKING_EFFORTS.indexOf(effort) >= floorIndex);
	const pool = atFloor.length > 0 ? atFloor : concreteAllowed;
	const rank = THINKING_EFFORTS.indexOf(preferred);
	return pool.findLast(effort => THINKING_EFFORTS.indexOf(effort) <= rank) ?? pool[0];
}
