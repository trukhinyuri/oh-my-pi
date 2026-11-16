/**
 * Per-prompt difficulty classifier for the `auto` thinking level.
 *
 * Asks a {@link ChoiceQuestion} when multiple supported online tiers exist,
 * short-circuiting without a judge request when zero or one tier is available.
 * For task-spawned turns, it considers the delegator's `solutionSpace` alone.
 * It maps the selected level to a concrete {@link Effort} and clamps it into
 * the active model's supported range (never below {@link Effort.Low}).
 * The judge comes from the live `judge` role chain. A local on-device candidate
 * gets the coarser
 * `trivial|moderate|hard` question (3-class is more reliable
 * than 4-way ordinal on sub-2B models), mapped to `low|high|xhigh`.
 *
 * Throws on any failure (no judge, no key, unparseable output, abort/timeout);
 * the caller falls back to a concrete level and continues the turn.
 */
import type { AgentTelemetryConfig } from "@oh-my-pi/pi-agent-core";
import {
	type ChoiceQuestion,
	Effort,
	judgeQuestions,
	type JsonValue,
	type Model,
	renderQuestion,
} from "@oh-my-pi/pi-ai";
import {
	modelPresetAllowedEfforts,
	modelPresetEffortMetrics,
	modelPresetThinkingPolicy,
} from "../config/model-preset-execution";
import type { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";
import { type JudgmentUsage, resolveJudge, sharedJudgmentCache } from "../judgment";
import questionFile from "../prompts/judge/auto-thinking.json" with { type: "json" };
import { clampAutoThinkingEffort } from "@oh-my-pi/pi-tui/thinking";
import { preprocessTinyMessage } from "../tiny/message-preproc";

import { autoThinkingCeiling, autoThinkingPool, resolveAutoThinkingEffort } from "./policy";

/**
 * A cleaned request no longer than this (characters) is a continuation,
 * confirmation, or correction, not a new task ("продолжи", "да", "yes, go on").
 * 25 covers the measured short follow-ups without admitting a one-line task.
 */
export const CONTINUATION_MAX_REQUEST_CHARS = 25;
/** Characters of the previous human request shown to the judge. */
const PREVIOUS_REQUEST_MAX_CHARS = 400;
/** Characters of the agent's last message shown to the judge. */
const PREVIOUS_AGENT_MESSAGE_MAX_CHARS = 600;

type Level = "low" | "medium" | "high" | "xhigh" | "max";
type Bucket = "trivial" | "moderate" | "hard";

const LEVEL_EFFORT: Record<Level, Effort> = {
	low: Effort.Low,
	medium: Effort.Medium,
	high: Effort.High,
	xhigh: Effort.XHigh,
	max: Effort.Max,
};

const BUCKET_EFFORT: Record<Bucket, Effort> = {
	trivial: Effort.Low,
	moderate: Effort.High,
	hard: Effort.XHigh,
};

/**
 * The on-device bucket question, the effort ladder (levels by how open-ended
 * the problem is, `max` last), and the solution-space instructions, which
 * reuse the ladder's levels.
 */
const QUESTIONS = judgeQuestions(questionFile);

/** Questions for one classification input kind: on-device bucket, full ladder, full ladder with `max`. */
interface QuestionSet {
	bucket: ChoiceQuestion<Bucket>;
	level: ChoiceQuestion<Exclude<Level, "max">>;
	/** Offers `max`; used only when the target model exposes that tier. */
	levelWithMax: ChoiceQuestion<Level>;
}

/**
 * Build the question set for one input kind. Only the instructions differ
 * between kinds; every kind shares the ladder's levels and the bucket criteria.
 */
function buildQuestionSet(instructions: string, bucketInstructions: string): QuestionSet {
	const ladder: ChoiceQuestion<Level> = { ...QUESTIONS.level, instructions };
	const { max: _max, ...levels } = ladder.criteria;
	return {
		bucket: { ...QUESTIONS.bucket, instructions: bucketInstructions },
		level: { ...renderQuestion(ladder, {}), criteria: levels },
		levelWithMax: renderQuestion(ladder, { withMax: true }),
	};
}

function isLevel(label: string): label is Level {
	return Object.hasOwn(LEVEL_EFFORT, label);
}

/** The ladder question narrowed to the levels the target model supports. */
interface SupportedLevelQuestion {
	question: ChoiceQuestion;
	levels: Level[];
}

/** Keep the judge's choices aligned with the effort surface the target can use. */
function filterSupportedLevels(
	question: ChoiceQuestion<Level> | ChoiceQuestion<Exclude<Level, "max">>,
	supported: readonly Effort[],
): SupportedLevelQuestion {
	const criteria: Record<string, string | null> = {};
	const levels: Level[] = [];
	for (const [label, rubric] of Object.entries(question.criteria)) {
		if (!isLevel(label) || !supported.includes(LEVEL_EFFORT[label])) continue;
		criteria[label] = rubric;
		levels.push(label);
	}
	return { question: { ...question, criteria }, levels };
}

const REQUEST_QUESTIONS = buildQuestionSet(QUESTIONS.level.instructions, QUESTIONS.bucket.instructions);
const SOLUTION_SPACE_QUESTIONS = buildQuestionSet(
	QUESTIONS.solutionSpace.instructions,
	renderQuestion(QUESTIONS.solutionSpace, {}).instructions,
);

/**
 * What the session knows about the conversation before the request. Lets the
 * classifier read a short follow-up ("continue", "yes") as the work it continues.
 */
export interface AutoThinkingContext {
	/** The previous human request, uncapped; the classifier bounds it. */
	previousUser?: string;
	/** The tail of the agent's last reply, so the judge sees what is being confirmed or corrected. */
	previousAssistantTail?: string;
	/** Effort the previous auto turn resolved to. */
	previousLevel?: Effort;
	/** Whether the agent ran tools shortly before this request, i.e. is mid-task. */
	toolActivity?: boolean;
}

/** The turn to classify. */
export interface DifficultyInput {
	/** The prompt text the agent is about to act on. */
	request: string;
	/**
	 * Delegator's description of how open-ended the subtask is (task `solutionSpace` field).
	 * When non-blank it replaces `request` as the sole classification input.
	 */
	solutionSpace?: string;
	/** Conversation before `request`; ignored for `solutionSpace` turns. */
	context?: AutoThinkingContext;
	/** Current provider-bound step, including recent tool outcomes; disables the user-continuation shortcut. */
	stepState?: JsonValue;
}

export interface ClassifyDifficultyDeps {
	/** The session's secret boundary, applied to the judged state; see `JudgeDeps.redact`. */
	redact?: (text: string) => string;
	settings: Settings;
	registry: ModelRegistry;
	model: Model;
	sessionId?: string;
	signal?: AbortSignal;
	metadataResolver?: (provider: string) => Record<string, unknown> | undefined;
	onUsage?: (usage: JudgmentUsage) => void;
	telemetry?: AgentTelemetryConfig;
	thinkingLevelCeiling?: Effort;
	role?: string;
}

/** Apply the configured floor without admitting a tier outside the shared concrete-effort policy. */
export function applyAutoEffortFloor(
	effort: Effort,
	deps: Pick<ClassifyDifficultyDeps, "settings" | "model" | "thinkingLevelCeiling" | "role">,
): Effort {
	// Legacy callers use this for an explicit ultrathink Max as well.
	if (effort === Effort.Max && modelPresetAllowedEfforts(deps.settings, deps.model, deps.role) === undefined)
		return effort;
	return resolveAutoThinkingEffort(deps, effort) ?? effort;
}

/** Observed benchmark preferences, never a forecast or an invented weighted score. */
export function autoThinkingObjectiveState(deps: ClassifyDifficultyDeps, efforts: readonly Effort[]) {
	const policy = modelPresetThinkingPolicy(deps.settings);
	if (!policy?.objective) return undefined;
	const candidates = efforts.map(effort => ({
		effort,
		metrics: modelPresetEffortMetrics(deps.settings, deps.model, effort, deps.role),
	}));
	const comparable = candidates.every(
		({ metrics }) =>
			metrics !== undefined &&
			metrics.intelligenceIndexTimePerTaskSeconds !== undefined &&
			metrics.intelligenceIndexCostPerTaskUsd !== undefined,
	);
	const measured = candidates.map(candidate => {
		const m = candidate.metrics;
		const dominated =
			comparable &&
			m !== undefined &&
			candidates.some(other => {
				const o = other.metrics!;
				if (other === candidate) return false;
				return (
					o.intelligenceIndex >= m.intelligenceIndex &&
					o.intelligenceIndexTimePerTaskSeconds! <= m.intelligenceIndexTimePerTaskSeconds! &&
					o.intelligenceIndexCostPerTaskUsd! <= m.intelligenceIndexCostPerTaskUsd! &&
					(o.intelligenceIndex > m.intelligenceIndex ||
						o.intelligenceIndexTimePerTaskSeconds! < m.intelligenceIndexTimePerTaskSeconds! ||
						o.intelligenceIndexCostPerTaskUsd! < m.intelligenceIndexCostPerTaskUsd!)
				);
			});
		const row: Record<string, JsonValue> = { effort: candidate.effort };
		if (m !== undefined) {
			const observed: Record<string, JsonValue> = {};
			for (const [key, value] of Object.entries(m)) {
				if (value !== undefined) observed[key] = value;
			}
			row.metrics = observed;
		}
		if (comparable) row.pareto = !dominated;
		return row;
	});
	const instructions = {
		quality:
			"Choose adequate effort with quality headroom. Prefer stronger observed intelligence when it helps this task; do not treat benchmark scores as task-success probabilities.",
		balanced:
			"Choose adequate effort balancing observed intelligence, reference task time and intelligenceIndexCostPerTaskUsd. Prefer the three-dimensional nondominated candidates where comparable measurements exist. AA task cost is an API benchmark reference, not a subscription charge or a forecast for this task. No synthetic weights or guessed costs.",
		speed: "Choose the adequate eligible effort with the lowest observed intelligenceIndexTimePerTaskSeconds. This is reference benchmark task time, not tokens/second or a guaranteed/predicted latency for this request. Never sacrifice task adequacy or eligibility for speed.",
	};
	return { objective: policy.objective, instructions: instructions[policy.objective], candidates: measured };
}

/**
 * Deterministic continuation guard. A short follow-up ("продолжи", "да", "yes,
 * go on") issued while the agent is mid-task continues the work in flight, so it
 * keeps the level the previous turn resolved and costs no judge round trip.
 * Needs a cleaned request of at most {@link CONTINUATION_MAX_REQUEST_CHARS},
 * tool activity in the recent transcript, and a previous auto level. The kept
 * level is re-clamped to the model, the ceiling, and the floor.
 * @returns `undefined` when the guard does not apply.
 */
function continuationEffort(
	request: string,
	context: AutoThinkingContext | undefined,
	deps: ClassifyDifficultyDeps,
): Effort | undefined {
	if (context?.toolActivity !== true || context.previousLevel === undefined) return undefined;
	if (request.trim().length > CONTINUATION_MAX_REQUEST_CHARS) return undefined;
	return resolveAutoThinkingEffort(deps, context.previousLevel);
}

/**
 * Judge state for a user request. The request leads and is authoritative; the
 * previous request, the agent's last message, and whether the agent is mid-task
 * follow only when the session supplied `context`, so the judge can tell what a
 * short follow-up refers to.
 */
function requestState(request: string, context: AutoThinkingContext | undefined): Record<string, string> {
	const state: Record<string, string> = { request };
	if (context === undefined) return state;
	const previousUser = context.previousUser
		? preprocessTinyMessage(context.previousUser, PREVIOUS_REQUEST_MAX_CHARS)
		: "";
	if (previousUser) state.previous_request = previousUser;
	const previousAgent = context.previousAssistantTail
		? preprocessTinyMessage(context.previousAssistantTail, PREVIOUS_AGENT_MESSAGE_MAX_CHARS)
		: "";
	if (previousAgent) state.previous_agent_message = previousAgent;
	state.agent_mid_task = context.toolActivity ? "yes" : "no";
	return state;
}

/**
 * Classify `input` and return a concrete effort clamped to `deps.model`,
 * or `undefined` when the model has no controllable effort surface or no
 * supported effort under the active ceiling (auto has nothing to pick — the
 * caller falls back to its provisional auto level).
 * @throws when the backend cannot produce a usable classification.
 */
export async function classifyDifficulty(
	input: DifficultyInput,
	deps: ClassifyDifficultyDeps,
): Promise<Effort | undefined> {
	const pool = autoThinkingPool(deps);
	// Policy admission precedes both the no-op shortcuts and the judge's failure handling.
	if (pool.length === 1) return pool[0];
	const solutionSpace = input.solutionSpace?.trim();
	const request = solutionSpace ? undefined : preprocessTinyMessage(input.request);
	if (request !== undefined && input.stepState === undefined) {
		const continued = continuationEffort(request, input.context, deps);
		if (continued !== undefined) return continued;
	}
	const judge = resolveJudge({
		settings: deps.settings,
		registry: deps.registry,
		sessionModel: deps.model,
		// A strict AA policy's controller is its configured native judge: when that judge is unusable the step
		// reports the controller unavailable instead of letting the session's chat model decide in its place.
		requireConfiguredNative: modelPresetAllowedEfforts(deps.settings, deps.model, deps.role) !== undefined,
		sessionId: deps.sessionId,
		metadataResolver: deps.metadataResolver,
		purpose: "auto-thinking",
		redact: deps.redact,
		onUsage: deps.onUsage,
		telemetry: deps.telemetry,
		cache: sharedJudgmentCache(),
	});
	const state: Record<string, JsonValue> = solutionSpace
		? { solution_space: preprocessTinyMessage(solutionSpace) }
		: requestState(request ?? "", input.context);
	if (input.stepState !== undefined) state.current_step = input.stepState;
	const objective = autoThinkingObjectiveState(deps, pool);
	if (objective) state.auto_thinking_policy = objective;
	const questions = solutionSpace ? SOLUTION_SPACE_QUESTIONS : REQUEST_QUESTIONS;
	const options = { signal: deps.signal };
	const ceiling = autoThinkingCeiling(deps);
	const level = filterSupportedLevels(ceiling === Effort.Max ? questions.levelWithMax : questions.level, pool);
	if (objective)
		level.question = {
			...level.question,
			instructions: `${level.question.instructions}\n\nFollow auto_thinking_policy.instructions using only offered levels. Its metrics are observations, not guarantees of correctness or latency.`,
		};
	if (input.stepState !== undefined)
		level.question = {
			...level.question,
			instructions: `${level.question.instructions}\n\n${QUESTIONS.step.instructions}`,
		};
	const [onlyLevel, ...otherLevels] = level.levels;
	if (onlyLevel !== undefined && otherLevels.length === 0) return LEVEL_EFFORT[onlyLevel];
	if (onlyLevel === undefined) return pool[0];
	const classified = await judge.withCandidate(async (candidate, kind) => {
		// The 3-bucket local question cannot select `max`, so its ceiling stays at
		// XHigh whatever the setting says — otherwise a sparse ladder would snap its
		// `hard` bucket up to a tier it never chose.
		if (kind === "local") {
			const { answers } = await candidate.judge({ state, questions: { bucket: questions.bucket } }, options);
			return { effort: BUCKET_EFFORT[answers.bucket.choice], ceiling: Effort.XHigh };
		}
		if (otherLevels.length === 0) return { effort: LEVEL_EFFORT[onlyLevel], ceiling };
		const { answers } = await candidate.judge({ state, questions: { level: level.question } }, options);
		const chosen = level.levels.find(label => label === answers.level.choice);
		if (chosen === undefined) {
			throw new Error(`auto-thinking: judge chose unsupported level "${answers.level.choice}"`);
		}
		return { effort: LEVEL_EFFORT[chosen], ceiling };
	}, options);
	// Local bucket choices are unfiltered and may fall below every supported tier.
	// Passing the ceiling prevents snapping upward into an excluded tier.
	const legacyResolved = clampAutoThinkingEffort(deps.model, classified.effort, classified.ceiling);
	return legacyResolved === undefined ? undefined : resolveAutoThinkingEffort(deps, legacyResolved);
}
