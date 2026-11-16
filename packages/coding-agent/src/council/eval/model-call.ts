/**
 * One-shot model calls shared by the eval classifier, consistency judge, ingest extractor and style neutralizer.
 */
import type { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { type Api, type ApiKey, type Context, Effort, type Model, retryTransientCompletion } from "@oh-my-pi/pi-ai";
import { clampThinkingLevelForModel } from "@oh-my-pi/pi-catalog/model-thinking";
import { toReasoningEffort } from "@oh-my-pi/pi-tui/thinking";
import { createPolicyCompletion } from "../../auto-thinking/completion";
import { modelPresetAllowedEfforts } from "../../config/model-preset-execution";
import type { ModelRegistry } from "../../config/model-registry";
import type { Settings } from "../../config/settings";

export interface ModelHandle {
	model: Model<Api>;
	apiKey: ApiKey;
	/**
	 * Level the selector names (`provider/id:high`). Under a model policy with AA eligibility it is the
	 * operator's own effort, sent as given or refused; without one every call asks for Low regardless.
	 */
	thinkingLevel?: ThinkingLevel;
	/** Registry and settings that own the model policy every call is admitted under. */
	registry: ModelRegistry;
	settings: Settings;
}

export function modelHandleId(handle: ModelHandle): string {
	return `${handle.model.provider}/${handle.model.id}`;
}

export async function completeText(
	handle: ModelHandle,
	system: string,
	user: string,
	signal?: AbortSignal,
	maxTokens = 2048,
): Promise<string> {
	const { model, apiKey } = handle;
	// Raters and extractors are council-configured models outside omp's role table: like a council stage
	// without a default role they are admitted under `default`. Where AA eligibility governs the effort, a
	// level the selector names is the operator's own; otherwise the policy's effort applies without a
	// classifier call, so a batch keeps one effort. Without that policy the call stays Low, as before.
	const named =
		modelPresetAllowedEfforts(handle.settings, model, "default") !== undefined
			? toReasoningEffort(handle.thinkingLevel)
			: undefined;
	const complete = createPolicyCompletion({
		registry: handle.registry,
		settings: handle.settings,
		role: "default",
		effort: named ? "explicit" : "clamp",
	});
	const context: Context = {
		systemPrompt: [system],
		messages: [{ role: "user", content: [{ type: "text", text: user }], timestamp: Date.now() }],
	};
	const response = await retryTransientCompletion(
		() =>
			complete(model, context, {
				apiKey,
				signal,
				maxTokens,
				reasoning: named ?? clampThinkingLevelForModel(model, Effort.Low),
				maxHttpAttempts: model.api === "openai-completions" ? 3 : undefined,
			}),
		{ provider: model.provider, maxAttempts: model.api === "openai-completions" ? 1 : undefined },
	);
	if (response.stopReason === "error") throw new Error(response.errorMessage || `${modelHandleId(handle)} error`);
	return response.content
		.filter((c): c is { type: "text"; text: string } => c.type === "text")
		.map(c => c.text)
		.join("\n")
		.trim();
}

export type CompleteTextFn = typeof completeText;

/** The model answered, but the text is not the JSON the caller asked for (empty, truncated, or out of schema). */
export class ModelOutputError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ModelOutputError";
	}
}

/**
 * Token budget for short JSON verdicts from reasoning models: the reasoning shares `maxTokens` with the answer,
 * and at 256 a long reply left the text empty or cut mid-object (eval run 31.10.2026: 169 of 2032 turns).
 */
export const JSON_VERDICT_MAX_TOKENS = 1024;

/**
 * Calls the model and parses its text; on a `ModelOutputError` asks once more and returns that answer or its error.
 * Transport errors are not retried here (`completeText` already retries transient ones).
 */
export async function completeParsed<T>(
	call: () => Promise<string>,
	parse: (text: string) => T,
	signal?: AbortSignal,
): Promise<T> {
	try {
		return parse(await call());
	} catch (error) {
		if (!(error instanceof ModelOutputError)) throw error;
		signal?.throwIfAborted();
		return parse(await call());
	}
}

/** First balanced top-level JSON object or array in `text`. */
export function parseJsonValue(text: string): unknown {
	const start = text.search(/[[{]/);
	if (start < 0) throw new ModelOutputError(`no JSON in model output: ${text.slice(0, 200)}`);
	const open = text[start];
	const close = open === "{" ? "}" : "]";
	let depth = 0;
	let inString = false;
	for (let i = start; i < text.length; i++) {
		const ch = text[i];
		if (inString) {
			if (ch === "\\") i += 1;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') inString = true;
		else if (ch === open) depth += 1;
		else if (ch === close) {
			depth -= 1;
			if (depth === 0) {
				try {
					return JSON.parse(text.slice(start, i + 1));
				} catch (error) {
					throw new ModelOutputError(
						`invalid JSON in model output (${(error as Error).message}): ${text.slice(start, start + 200)}`,
					);
				}
			}
		}
	}
	throw new ModelOutputError(`unterminated JSON in model output: ${text.slice(0, 200)}`);
}
