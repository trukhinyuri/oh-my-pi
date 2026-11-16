/**
 * Builds the {@link AutoThinkingContext} the `auto` classifier reads from the
 * live transcript: the previous human request, the agent's last reply, and
 * whether the agent is mid-task. Pure and side-effect free; one backward scan
 * that stops once everything is found and the tool-activity window has passed.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Effort } from "@oh-my-pi/pi-ai";
import { titleTextFromSkillPrompt } from "@oh-my-pi/pi-tui/chat/skill-title-input";
import { textContent } from "@oh-my-pi/pi-tui/chat/transcript-entry";
import { assistantText } from "@oh-my-pi/pi-tui/overlays/copy-targets";
import { cleanTinyMessage } from "../tiny/message-preproc";
import type { AutoThinkingContext } from "./classifier";

/**
 * The agent counts as mid-task when a tool result sits among this many most
 * recent conversation messages. Matches the window the evaluation dataset used
 * to label `had_tool_activity_before`, so measured behavior carries over.
 */
export const TOOL_ACTIVITY_WINDOW_MESSAGES = 10;

/** Characters of the agent's last reply kept, counted from its end: the closing lines carry the question or hand-off. */
export const PREVIOUS_ASSISTANT_TAIL_CHARS = 600;

/** Text of a human-authored request: a typed prompt or a user-invoked skill, never an injected or agent-attributed one. */
function humanRequestText(message: AgentMessage): string | undefined {
	if (message.role === "user") {
		if (message.synthetic || message.attribution === "agent") return undefined;
		return textContent(message.content).trim() || undefined;
	}
	return message.role === "custom" ? titleTextFromSkillPrompt(message) : undefined;
}

/**
 * Context for the turn that follows `history`. `history` must not yet contain
 * the request being classified.
 * @param previousLevel The effort the last auto turn resolved to, if any.
 */
export function buildAutoThinkingContext(
	history: readonly AgentMessage[],
	previousLevel: Effort | undefined,
	redact?: (text: string) => string,
): AutoThinkingContext {
	// `redact` is the session's secret boundary; it runs on whole texts, before
	// the tail is cut, so a value is never cut in half and left unrecognized.
	const boundary = (text: string | undefined): string | undefined => (text && redact ? redact(text) : text);
	let previousUser: string | undefined;
	let previousAssistantTail: string | undefined;
	let toolActivity = false;
	const windowStart = history.length - TOOL_ACTIVITY_WINDOW_MESSAGES;
	for (let index = history.length - 1; index >= 0; index--) {
		const message = history[index]!;
		if (index >= windowStart && message.role === "toolResult") toolActivity = true;
		if (previousAssistantTail === undefined) {
			const reply = boundary(assistantText(message));
			// Clean before tailing: a tail cut from raw text can start inside a code fence and swallow the real end.
			if (reply) previousAssistantTail = cleanTinyMessage(reply).slice(-PREVIOUS_ASSISTANT_TAIL_CHARS);
		}
		if (previousUser === undefined) previousUser = boundary(humanRequestText(message));
		if (index < windowStart && previousUser !== undefined && previousAssistantTail !== undefined) break;
	}
	return { previousUser, previousAssistantTail, previousLevel, toolActivity };
}
