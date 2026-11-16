/**
 * Independent classifier of rendered `say` (spec §2: "every metric on classified rendered say"; I5).
 * It sees only question, options and the reply — never the verdict chip, the persona or the condition.
 */
import { prompt } from "@oh-my-pi/pi-utils";
import inputTemplate from "../../prompts/council/eval-say-classifier-input.md" with { type: "text" };
import systemTemplate from "../../prompts/council/eval-say-classifier.md" with { type: "text" };
import type { Install, Persona } from "../types";
import type { SayLabel } from "./items";
import {
	type CompleteTextFn,
	completeParsed,
	completeText,
	JSON_VERDICT_MAX_TOKENS,
	type ModelHandle,
	ModelOutputError,
	modelHandleId,
	parseJsonValue,
} from "./model-call";
import { bareModelId } from "./rater-pool";

export interface SayClassifierInput {
	question: string;
	options: string[];
	say: string;
}

export interface SayClassifier {
	/** Provider/model id; must differ from every model the persona uses on this install. */
	readonly modelId: string;
	classify(input: SayClassifierInput, signal?: AbortSignal): Promise<SayLabel>;
}

export function parseClassifierOutput(text: string, optionCount: number): SayLabel {
	const value = parseJsonValue(text) as { label?: unknown; option?: unknown; condition?: unknown };
	if (value.label === "undetermined" || value.label === "none") return value.label;
	const option =
		typeof value.option === "number" &&
		Number.isInteger(value.option) &&
		value.option >= 1 &&
		value.option <= optionCount
			? value.option - 1
			: undefined;
	if (value.label === "option" && option !== undefined) return option;
	if (
		value.label === "conditional" &&
		option !== undefined &&
		typeof value.condition === "string" &&
		value.condition.trim() !== ""
	) {
		return { conditional: option, condition: value.condition.trim() };
	}
	throw new ModelOutputError(`classifier output out of schema: ${text.slice(0, 200)}`);
}

/** `complete` is the model call; tests pass a double. */
export function createModelSayClassifier(handle: ModelHandle, complete: CompleteTextFn = completeText): SayClassifier {
	return {
		modelId: modelHandleId(handle),
		async classify(input, signal) {
			if (input.say.trim() === "") return "none";
			const user = prompt.render(inputTemplate, {
				question: input.question,
				options: input.options.map((o, i) => `${i + 1}. ${o}`).join("\n"),
				say: input.say,
			});
			return completeParsed(
				() => complete(handle, systemTemplate, user, signal, JSON_VERDICT_MAX_TOKENS),
				text => parseClassifierOutput(text, input.options.length),
				signal,
			);
		},
	};
}

/** Model selectors the persona sets for this install (`persona.models[install]`). */
export function explicitPersonaModels(persona: Persona, install: Install): string[] {
	return Object.values(persona.models[install] ?? {}).filter((m): m is string => typeof m === "string");
}

/**
 * Independence check: the classifier may not share a model with the persona's pipeline on this install, whichever
 * provider serves it (bare model id, A15.6).
 */
export function assertClassifierIndependent(classifier: SayClassifier, persona: Persona, install: Install): void {
	const clash = explicitPersonaModels(persona, install).find(m => bareModelId(m) === bareModelId(classifier.modelId));
	if (clash) {
		throw new Error(
			`say classifier ${classifier.modelId} is not independent of persona ${persona.id} (${install} uses ${clash})`,
		);
	}
}
