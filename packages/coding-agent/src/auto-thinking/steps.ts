import { createHash } from "node:crypto";
import type { Context, Effort, JsonValue, Message } from "@oh-my-pi/pi-ai";
import { modelPresetThinkingPolicy } from "../config/model-preset-execution";
import { autoThinkingObjectiveState, classifyDifficulty, type ClassifyDifficultyDeps } from "./classifier";
import {
	autoThinkingFallbackEffort,
	autoThinkingPolicyKey,
	autoThinkingPool,
	resolveAutoThinkingEffort,
} from "./policy";

export const AUTO_THINKING_TIMEOUT_MS = 4000;

/** Bounded controller evidence; the fingerprint below still covers the complete provider context. */
function stepMessage(message: Message): Record<string, JsonValue> {
	const content =
		typeof message.content === "string"
			? message.content
			: message.content
					.map(part => {
						if (part.type === "text") return part.text;
						if (part.type === "toolCall") return `${part.name} ${JSON.stringify(part.arguments)}`;
						return `[${part.type}]`;
					})
					.join("\n");
	return {
		role: message.role,
		...(message.role === "toolResult"
			? { tool: message.toolName, toolCallId: message.toolCallId, isError: message.isError }
			: {}),
		content: content.slice(-4000),
		contentTruncated: content.length > 4000,
	};
}

/** Why a step took its effort; recorded with the step so effort per step can be audited. */
export type AutoThinkingStepSource = "judge" | "cache" | "fallback" | "policy-changed" | "single";

export interface AutoThinkingStepDecision {
	effort: Effort;
	source: AutoThinkingStepSource;
	/** Step kind the decision was cached under (see {@link autoThinkingStepKind}). */
	kind: string;
}

/** Most step kinds one request revisits; the oldest kind is evicted beyond this. */
const STEP_KIND_CACHE_LIMIT = 64;

/**
 * What the next model step reacts to: the trailing tool-result batch (tool names and whether each failed), or
 * the role of the last message when no tool results trail. Steps of one kind under one request reuse a judgment.
 */
export function autoThinkingStepKind(context: Context): string {
	const tail = new Set<string>();
	for (let i = context.messages.length - 1; i >= 0; i--) {
		const message = context.messages[i]!;
		if (message.role !== "toolResult") break;
		tail.add(`${message.toolName}:${message.isError ? "error" : "ok"}`);
	}
	if (tail.size === 0) return context.messages.at(-1)?.role ?? "empty";
	return `tools:${[...tail].sort().join(",")}`;
}

/** Per-agent step controller: one judgment per step kind under the same request and policy. */
export class AutoThinkingStepController {
	readonly #byKind = new Map<string, Effort>();
	#previous: Effort | undefined;
	#lastDecision: AutoThinkingStepDecision | undefined;

	/** The latest step's effort and why it was chosen. */
	get lastDecision(): AutoThinkingStepDecision | undefined {
		return this.#lastDecision;
	}

	#decide(effort: Effort, source: AutoThinkingStepSource, kind: string): Effort {
		this.#previous = effort;
		this.#lastDecision = { effort, source, kind };
		return effort;
	}

	async resolve(
		context: Context,
		deps: ClassifyDifficultyDeps,
		onNotice: (message: string) => void,
		toolChoice?: unknown,
	): Promise<Effort | undefined> {
		deps.signal?.throwIfAborted();
		if (modelPresetThinkingPolicy(deps.settings)?.mode === "fixed") return undefined;
		// An empty strict pool must escape before the transient-controller failure handler.
		const pool = autoThinkingPool(deps);
		const kind = autoThinkingStepKind(context);
		if (pool.length === 0) return undefined;
		if (pool.length === 1) return this.#decide(pool[0]!, "single", kind);
		const policyKey = autoThinkingPolicyKey(deps);
		const latestUser = context.messages.findLast(message => message.role === "user");
		const request = latestUser
			? String(stepMessage(latestUser).content)
			: "Continue from the current tool results and next action.";
		const key = createHash("sha256")
			.update(
				JSON.stringify({
					request,
					kind,
					toolChoice,
					model: [deps.model.provider, deps.model.id, deps.model.api, deps.model.transport, deps.model.thinking],
					policy: policyKey,
					objective: autoThinkingObjectiveState(deps, pool),
				}),
			)
			.digest("hex");
		const cached = this.#byKind.get(key);
		if (cached !== undefined && pool.includes(cached)) return this.#decide(cached, "cache", kind);
		const recent = context.messages.slice(-8).map(stepMessage);
		const controller = new AbortController();
		const cancel = () => controller.abort(deps.signal?.reason);
		deps.signal?.addEventListener("abort", cancel, { once: true });
		const timer = setTimeout(() => controller.abort(), AUTO_THINKING_TIMEOUT_MS);
		let selected: Effort | undefined;
		let failed = false;
		try {
			selected = await classifyDifficulty(
				{
					request,
					stepState: {
						inputFingerprint: key,
						stepKind: kind,
						messageCount: context.messages.length,
						recent,
						availableTools: context.tools?.map(tool => tool.name) ?? [],
					},
				},
				{ ...deps, signal: controller.signal },
			);
			failed = selected === undefined;
		} catch {
			deps.signal?.throwIfAborted();
			failed = true;
		} finally {
			clearTimeout(timer);
			deps.signal?.removeEventListener("abort", cancel);
		}
		deps.signal?.throwIfAborted();
		const changed = autoThinkingPolicyKey(deps) !== policyKey;
		if (!changed && !failed && selected !== undefined) {
			const effort = resolveAutoThinkingEffort(deps, selected);
			if (effort === undefined) return undefined;
			if (this.#byKind.size >= STEP_KIND_CACHE_LIMIT) this.#byKind.delete(this.#byKind.keys().next().value!);
			this.#byKind.set(key, effort);
			return this.#decide(effort, "judge", kind);
		}
		// A failed or superseded judgment keeps the configured/previous effort and is not cached, so the next step retries.
		const effort = autoThinkingFallbackEffort(deps, this.#previous);
		if (effort === undefined) return undefined;
		onNotice(
			changed
				? `Auto-thinking policy changed during classification; using ${effort} from the current permitted pool.`
				: `Auto-thinking controller unavailable; using ${effort} (previous or configured effort) for this step.`,
		);
		return this.#decide(effort, changed ? "policy-changed" : "fallback", kind);
	}
}
