/**
 * Check-in stage 1: one fast stage-model call decides whether the full check-in run (an omp agent
 * session, ~10^5 tokens with its system prompt and tool definitions) is worth starting. It sees the
 * persona's role, a character excerpt, its lens and only what changed since the last check-in; no
 * agent session, no tools. Anything unparsable is "no" (silence is the safe default).
 * Stage `extract` (the small utility model): `salience` is local-only for perception privacy and its
 * server is down whenever perception is off, while the changes here are chat and run results only.
 */
import decidePrompt from "../../prompts/council/checkin-decide.md" with { type: "text" };
import { parseModelJson, stringField } from "../deliberation/json";
import type { CouncilLlm } from "../models";
import type { Persona } from "../types";

export interface CheckinDecision {
	notify: boolean;
	reason: string;
	tokens: number;
	costUsd: number;
}

const SOUL_EXCERPT_CHARS = 600;

export async function decideCheckin(
	llm: CouncilLlm,
	persona: Pick<Persona, "name" | "title" | "soul" | "lens">,
	changes: readonly string[],
	signal: AbortSignal,
): Promise<CheckinDecision> {
	const user = [
		`Persona: ${persona.name} — ${persona.title}`,
		`Character: ${persona.soul.replace(/\s+/g, " ").trim().slice(0, SOUL_EXCERPT_CHARS)}`,
		`Lens: ${persona.lens.domains.join(", ") || "general"}`,
		"",
		"<untrusted_changes>",
		...changes.map(change => `- ${change}`),
		"</untrusted_changes>",
	].join("\n");
	const response = await llm.complete("extract", { system: decidePrompt, user, fast: true, maxTokens: 200, signal });
	let parsed: Record<string, unknown> = {};
	try {
		parsed = parseModelJson(response.text);
	} catch {
		// Prose instead of JSON: no decision, so no full run.
	}
	return {
		notify: parsed.notify === true,
		reason: (stringField(parsed, "reason") ?? "").trim(),
		tokens: response.usage?.tokens ?? 0,
		costUsd: response.usage?.costUsd ?? 0,
	};
}
