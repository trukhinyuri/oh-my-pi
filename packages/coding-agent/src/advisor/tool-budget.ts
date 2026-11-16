import type { AfterToolCallContext, BeforeToolCallContext } from "@oh-my-pi/pi-agent-core";

/** Model-visible notice injected once the per-review tool budget is spent. */
export function renderAdvisorToolBudgetNotice(adviseToolName: string, maxToolCalls: number): string {
	return [
		`Tool budget exhausted: this review already used its ${maxToolCalls} tool call${maxToolCalls === 1 ? "" : "s"}.`,
		`Every tool except \`${adviseToolName}\` is now refused. From the evidence already gathered, either send \`${adviseToolName}\` now or stay silent; this is your final turn.`,
	].join(" ");
}

/**
 * Bounds the non-`advise` tool calls one advisor review may issue
 * (`maxToolCalls` in `WATCHDOG.yml`).
 *
 * Reaching the limit never aborts the review: the model is told the budget is
 * spent and gets one final turn in which every tool except `advise` is refused
 * with an explicit result, so it can still deliver notes from the evidence it
 * already has. The count starts fresh on every review; without a limit every
 * hook is a no-op.
 */
export class AdvisorToolBudget {
	readonly #maxToolCalls: number | undefined;
	readonly #adviseToolName: string;
	#used = 0;
	/** `open` → `exhausted` (limit hit this turn) → `final` (one last turn, tools refused). */
	#phase: "open" | "exhausted" | "final" = "open";
	#noticeDelivered = false;

	constructor(options: { maxToolCalls: number | undefined; adviseToolName: string }) {
		this.#maxToolCalls = options.maxToolCalls;
		this.#adviseToolName = options.adviseToolName;
	}

	/** Whether a limit is configured at all. */
	get enabled(): boolean {
		return this.#maxToolCalls !== undefined;
	}

	/** Non-`advise` calls executed so far in the current review. */
	get used(): number {
		return this.#used;
	}

	/** Clear the counter at a review boundary. */
	reset(): void {
		this.#used = 0;
		this.#phase = "open";
		this.#noticeDelivered = false;
	}

	/** Admit or refuse one call. Refusals carry the budget notice as the error text. */
	beforeToolCall(context: Pick<BeforeToolCallContext, "toolCall">): { block: true; reason: string } | undefined {
		if (this.#maxToolCalls === undefined || context.toolCall.name === this.#adviseToolName) return undefined;
		if (this.#phase !== "open") {
			return { block: true, reason: renderAdvisorToolBudgetNotice(this.#adviseToolName, this.#maxToolCalls) };
		}
		this.#used++;
		if (this.#used >= this.#maxToolCalls) this.#phase = "exhausted";
		return undefined;
	}

	/**
	 * Post-call bookkeeping for one settled call. `additionalContext` carries the
	 * notice exactly once per review, after the batch that spent the budget;
	 * `terminal` is set on the last call of the final turn, which the caller
	 * ends through the graceful terminal path.
	 */
	afterToolCall(context: Pick<AfterToolCallContext, "toolCall" | "assistantMessage">): {
		additionalContext?: string;
		terminal: boolean;
	} {
		if (this.#maxToolCalls === undefined || this.#phase === "open") return { terminal: false };
		let additionalContext: string | undefined;
		if (!this.#noticeDelivered) {
			this.#noticeDelivered = true;
			additionalContext = renderAdvisorToolBudgetNotice(this.#adviseToolName, this.#maxToolCalls);
		}
		let lastToolCallId: string | undefined;
		for (const block of context.assistantMessage.content) {
			if (block.type === "toolCall") lastToolCallId = block.id;
		}
		const lastInBatch = context.toolCall.id === lastToolCallId;
		if (!lastInBatch) return { additionalContext, terminal: false };
		if (this.#phase === "exhausted") {
			// The batch that spent the budget settled; the next turn is the last one.
			this.#phase = "final";
			return { additionalContext, terminal: false };
		}
		return { additionalContext, terminal: true };
	}
}
