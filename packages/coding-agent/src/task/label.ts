/**
 * Tiny-model UI labels for spawned subagents.
 */
import { logger, prompt } from "@oh-my-pi/pi-utils";
import { cfgOffline } from "../config/auxiliary-model-policy";
import type { ModelRegistry } from "../config/model-registry";
import { resolveModelOverride } from "../config/model-resolver";
import type { Settings } from "../config/settings";
import taskLabelSystemPrompt from "../prompts/system/task-label.md" with { type: "text" };
import { generateSessionTitle } from "../utils/title-generator";

const TASK_LABEL_SYSTEM_PROMPT = prompt.render(taskLabelSystemPrompt);

/** True when a generated label is just the spawn handle, including `Name-2`. */
export function labelEchoesHandle(handle: string | undefined, label: string): boolean {
	if (!handle) return false;
	if (label.localeCompare(handle, undefined, { sensitivity: "accent" }) === 0) return true;
	const separator = handle.lastIndexOf("-");
	if (separator <= 0) return false;
	const prefix = handle.slice(0, separator);
	const suffix = handle.slice(separator + 1);
	return /^\d+$/.test(suffix) && prefix.localeCompare(label, undefined, { sensitivity: "accent" }) === 0;
}

/**
 * The parent session's secret boundary for text a subagent run sends to a
 * model of its own or stores, before the subagent's session exists.
 */
export interface TaskSecretBoundary {
	/** `AgentSession.redactForModel`: the form the parent's requests carry. */
	redactForModel?: (text: string) => string | Promise<string>;
	/** `AgentSession.redactForStorage`: a redacted value is named `[redacted]`. */
	redactForStorage?: (text: string) => string | Promise<string>;
}

/** Compresses a delegated assignment into a one-sentence UI label via the tiny title model — fired by the executor spawn path because the task wire schema no longer carries a `description`; null on empty input or failure. */
export async function generateTaskLabel(
	assignment: string,
	registry: ModelRegistry,
	settings: Settings,
	sessionId?: string,
	signal?: AbortSignal,
	parentActiveModelPattern?: string,
	parentActiveProvider?: string,
	boundary?: TaskSecretBoundary,
): Promise<string | null> {
	// The assignment is a tool argument of the parent, restored before the task
	// tool ran. The title model reads it as the parent's own model wrote it.
	const whole = assignment.trim();
	if (!whole) return null;
	try {
		// Awaited: on a worker thread the parent's boundary arrives as remote functions that answer asynchronously.
		const text = (await boundary?.redactForModel?.(whole)) ?? whole;
		if (!text) return null;
		const resolvedModel =
			cfgOffline.get(settings) && parentActiveModelPattern
				? resolveModelOverride([parentActiveModelPattern], registry, settings, { exactOnly: true }).model
				: undefined;
		const currentModel =
			resolvedModel && (!parentActiveProvider || resolvedModel.provider === parentActiveProvider)
				? resolvedModel
				: undefined;
		const label = await generateSessionTitle(
			text,
			registry,
			settings,
			sessionId,
			currentModel,
			undefined,
			TASK_LABEL_SYSTEM_PROMPT,
			signal,
		);
		if (!label || labelEchoesHandle(sessionId, label)) return null;
		// A label is stored and shown like a session title: a redacted value is named.
		return (await boundary?.redactForStorage?.(label)) ?? label;
	} catch (err) {
		logger.debug("task-label: generation failed", {
			titleSessionId: sessionId,
			error: err instanceof Error ? err.message : String(err),
		});
		return null;
	}
}
