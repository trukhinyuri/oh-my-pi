import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { TruncatedText } from "@oh-my-pi/pi-tui";
import { TranscriptBlock } from "@oh-my-pi/pi-tui/chrome/transcript-container";
import { theme } from "@oh-my-pi/pi-tui/theme";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import type { AgentSessionEvent } from "../../session/agent-session-events";

export type AdvisorReviewEvent = Extract<AgentSessionEvent, { type: "advisor_review" }>;

/** One message-owned row, mutable only until its terminal review outcome arrives. */
export class AdvisorReviewStatus extends TranscriptBlock {
	#event: AdvisorReviewEvent;

	constructor(
		readonly message: AssistantMessage,
		event: AdvisorReviewEvent,
	) {
		super();
		this.#event = event;
		this.update(event);
	}

	update(event: AdvisorReviewEvent): void {
		this.#event = event;
		this.invalidate();
	}

	override invalidate(): void {
		const event = this.#event;
		let label = "Advisor reviewing…";
		if (event.phase === "end") {
			switch (event.outcome) {
				case "clean":
					label = event.revision ? "Advisor: checked after revision" : "Advisor: checked";
					break;
				case "continuing":
					label = "Advisor: concern — revising";
					break;
				case "notes":
					label = "Advisor: notes below";
					break;
				case "unchecked":
					label = `Advisor: not checked (${sanitizeText(event.reason).replace(/\s+/g, " ")})`;
					break;
				case "revised_unchecked":
					label = "Advisor: revised, not re-checked";
					break;
			}
		}
		this.disposeChildren();
		this.addChild(new TruncatedText(theme.fg("dim", label), 1, 0));
	}

	isTranscriptBlockFinalized(): boolean {
		return this.#event.phase === "end";
	}
}
