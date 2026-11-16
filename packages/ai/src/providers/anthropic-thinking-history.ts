/**
 * Whether an Anthropic-style conversation is still thinking-led. Pure history
 * predicates shared by the Anthropic provider and Factory Droid, kept apart so
 * a caller that only needs the decision does not initialize the provider.
 */
import type { Message } from "../types";

/**
 * The block that decides whether an assistant turn is thinking-led. A
 * `fallback` boundary is bookkeeping, not model output: a response that fell
 * back before the primary emitted any reasoning opens with
 * `[fallback, thinking(fallbackModel), …]` and is still a thinking-led turn,
 * so treat the marker as transparent. Tolerates malformed blocks replayed off
 * disk.
 */
function thinkingLedLeadBlock(content: readonly unknown[]): { type?: unknown } | undefined {
	for (const block of content) {
		if (block == null || typeof block !== "object") return undefined;
		const typed = block as { type?: unknown };
		if (typed.type !== "fallback") return typed;
	}
	return undefined;
}

/**
 * Native Factory Droid history predicate (ported from the CLI's request
 * builder): true when the conversation contains assistant turns but none of
 * them leads with a `thinking`/`redactedThinking` block.
 */
function hasThinkinglessAssistantHistory(messages: readonly Message[]): boolean {
	let hasAssistant = false;
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		if (!Array.isArray(message.content) || message.content.length === 0) continue;
		hasAssistant = true;
		const first = thinkingLedLeadBlock(message.content);
		if (first?.type === "thinking" || first?.type === "redactedThinking") return false;
	}
	return hasAssistant;
}

/**
 * Native Factory Droid history predicate: true when the message after the last
 * user turn is an assistant turn whose first block is not
 * `thinking`/`redactedThinking` (the conversation is not resuming a
 * thinking-led chain).
 */
function hasNonThinkingTurnAfterLastUser(messages: readonly Message[]): boolean {
	let lastUser = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i].role === "user") {
			lastUser = i;
			break;
		}
	}
	if (lastUser === -1 || lastUser === messages.length - 1) return false;
	const next = messages[lastUser + 1];
	if (next.role !== "assistant") return false;
	if (!Array.isArray(next.content) || next.content.length === 0) return false;
	const first = thinkingLedLeadBlock(next.content);
	if (first === undefined) return false;
	return first.type !== "thinking" && first.type !== "redactedThinking";
}

/**
 * Whether the conversation has stopped being thinking-led, so routes with
 * `compat.stripThinkingHistory` drop the budget `thinking` config and replay
 * history without thinking blocks. Shared so the factory-droid provider can
 * gate its header-level interleaved beta on the same decision.
 */
export function shouldStripThinkingHistory(messages: readonly Message[]): boolean {
	return hasThinkinglessAssistantHistory(messages) || hasNonThinkingTurnAfterLastUser(messages);
}
