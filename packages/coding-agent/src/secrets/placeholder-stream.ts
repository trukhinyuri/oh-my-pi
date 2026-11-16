import type { AssistantMessage, AssistantMessageEvent } from "@oh-my-pi/pi-ai";

/**
 * Scan position inside one candidate token `$$[NAME_]HASH[:C]$$`
 * (`PLACEHOLDER_RE`). `Text` is outside any candidate.
 */
const enum Scan {
	Text,
	/** One `$` seen. */
	Open,
	/** `$$` seen; reading NAME, `_`, HASH. */
	Body,
	/** `:` seen; a case hint letter must follow. */
	Hint,
	/** `:C` seen; only the closing `$$` may follow. */
	Hinted,
	/** First `$` of the closing pair seen. */
	Close,
}

/** Outcome of offering one more character to the candidate. */
const enum Step {
	/** The candidate cannot be a token. */
	Fail,
	/** Still a possible token. */
	More,
	/** The closing delimiter: the candidate is a whole token. */
	Whole,
}

const DOLLAR = 36;
const UNDERSCORE = 95;
const COLON = 58;
/** Shortest HASH `PLACEHOLDER_RE` accepts. */
const MIN_HASH_LENGTH = 4;

function isBodyChar(code: number): boolean {
	return (code >= 65 && code <= 90) || (code >= 48 && code <= 57);
}

function isCaseHint(code: number): boolean {
	return code === 85 || code === 76 || code === 67 || code === 77; // U L C M
}

/**
 * Restores redaction placeholders in text that arrives in pieces.
 *
 * Emits every character as soon as it cannot belong to a placeholder still
 * being received, and holds back only the trailing run that may yet complete
 * one (`$`, `$$NAME_AB12`, `$$AB12CD:L$`). The concatenation of everything
 * {@link push} and {@link flush} return equals `restore(whole text)`: tokens
 * are matched left to right without overlap, exactly as the one-shot
 * `String.replace(PLACEHOLDER_RE, …)` matches them.
 *
 * Cost is linear in the pushed text: one `indexOf` outside a candidate, one
 * step per character inside it. A candidate that turns out not to be a token
 * is re-scanned once from its second character, which is the only place a new
 * candidate can start.
 */
export class PlaceholderStreamRestorer {
	readonly #restore: (token: string) => string;
	#scan = Scan.Text;
	/** Raw text of the candidate being received. */
	#held = "";
	/** Characters in the current NAME or HASH run. */
	#run = 0;
	/** The candidate already holds its `_`. */
	#named = false;

	/** @param restore maps a complete token to its value, or returns it unchanged. */
	constructor(restore: (token: string) => string) {
		this.#restore = restore;
	}

	/** Raw text withheld so far; empty when nothing is pending. */
	get held(): string {
		return this.#held;
	}

	/** Feed the next piece; returns the text now safe to show. */
	push(delta: string): string {
		if (this.#scan === Scan.Text && !delta.includes("$")) return delta;
		return this.#feed(delta);
	}

	/** The text ended: release whatever is still held. It is not a token. */
	flush(): string {
		const held = this.#held;
		this.#held = "";
		this.#scan = Scan.Text;
		return held;
	}

	#feed(text: string): string {
		let out = "";
		let index = 0;
		while (index < text.length) {
			if (this.#scan === Scan.Text) {
				const next = text.indexOf("$", index);
				if (next < 0) return out + text.slice(index);
				out += text.slice(index, next);
				this.#held = "$";
				this.#scan = Scan.Open;
				index = next + 1;
				continue;
			}
			const step = this.#step(text.charCodeAt(index));
			if (step !== Step.Fail) {
				this.#held += text[index];
				index++;
				if (step === Step.Whole) {
					const token = this.#held;
					this.#held = "";
					this.#scan = Scan.Text;
					out += this.#restore(token);
				}
				continue;
			}
			// No token starts where the candidate did. Its first character is plain
			// text; the rest is scanned again, then this character with it.
			const candidate = this.#held;
			this.#held = "";
			this.#scan = Scan.Text;
			out += candidate[0];
			if (candidate.length > 1) out += this.#feed(candidate.slice(1));
		}
		return out;
	}

	/** Advance the candidate by one character. */
	#step(code: number): Step {
		switch (this.#scan) {
			case Scan.Open:
				if (code !== DOLLAR) return Step.Fail;
				this.#scan = Scan.Body;
				this.#run = 0;
				this.#named = false;
				return Step.More;
			case Scan.Body:
				if (isBodyChar(code)) {
					this.#run++;
					return Step.More;
				}
				if (code === UNDERSCORE) {
					if (this.#named || this.#run === 0) return Step.Fail;
					this.#named = true;
					this.#run = 0;
					return Step.More;
				}
				if (this.#run < MIN_HASH_LENGTH) return Step.Fail;
				if (code === COLON) {
					this.#scan = Scan.Hint;
					return Step.More;
				}
				if (code === DOLLAR) {
					this.#scan = Scan.Close;
					return Step.More;
				}
				return Step.Fail;
			case Scan.Hint:
				if (!isCaseHint(code)) return Step.Fail;
				this.#scan = Scan.Hinted;
				return Step.More;
			case Scan.Hinted:
				if (code !== DOLLAR) return Step.Fail;
				this.#scan = Scan.Close;
				return Step.More;
			case Scan.Close:
				return code === DOLLAR ? Step.Whole : Step.Fail;
			default:
				return Step.Fail;
		}
	}
}

interface StreamedBlock {
	restorer: PlaceholderStreamRestorer;
	/** Raw characters received as deltas. */
	consumed: number;
	/** Restored text shown so far. */
	text: string;
	/** `text` differs from the raw text received so far. */
	differs: boolean;
}

interface StreamUpdate {
	assistantMessageEvent: AssistantMessageEvent;
	message: AssistantMessage;
}

/** What a listener should receive for one provider stream event. */
export interface RestoredStreamEvent extends StreamUpdate {
	/** Extra `text_delta` to deliver first: text released when its block ended. */
	flushed?: StreamUpdate;
}

/**
 * Restores placeholders in one streaming assistant message for a consumer that
 * shows it to a user: one that builds the reply from `text_delta` events or
 * renders the partial message. The session's own event stream is not touched.
 *
 * Only answer text is restored. Thinking and tool-call deltas pass through as
 * the provider wrote them, matching the finished message (see
 * `deobfuscateAssistantContent`).
 *
 * The partial message a listener gets shows, per text block, exactly the
 * deltas delivered so far. The provider's own partial can run ahead of the
 * delta being handled (several stream events parsed from one network chunk),
 * and would otherwise show a placeholder its deltas have not reached yet.
 */
export class AssistantStreamRestorer {
	readonly #restore: (token: string) => string;
	readonly #blocks = new Map<number, StreamedBlock>();

	constructor(restore: (token: string) => string) {
		this.#restore = restore;
	}

	/**
	 * Map one provider stream event. Returns undefined when the event can go
	 * to listeners as it is, which is every event of a reply without `$`
	 * whose partial is in step with its deltas.
	 */
	apply(event: AssistantMessageEvent, message: AssistantMessage): RestoredStreamEvent | undefined {
		if (event.type === "done" || event.type === "error") return undefined;
		if (event.type === "text_delta") {
			const block = this.#block(event.contentIndex);
			const delta = block.restorer.push(event.delta);
			block.consumed += event.delta.length;
			block.text += delta;
			if (delta !== event.delta) block.differs = true;
			const shown = this.#shown(message);
			if (shown === message && delta === event.delta) return undefined;
			return { assistantMessageEvent: { ...event, delta, partial: shown }, message: shown };
		}
		if (event.type === "text_end") {
			const block = this.#blocks.get(event.contentIndex);
			const tail = block?.restorer.flush() ?? "";
			if (block && tail) block.text += tail;
			const shown = this.#shown(message);
			const content = block?.differs ? block.text : event.content;
			if (shown === message && !tail && content === event.content) return undefined;
			return {
				flushed: tail
					? {
							assistantMessageEvent: {
								type: "text_delta",
								contentIndex: event.contentIndex,
								delta: tail,
								partial: shown,
							},
							message: shown,
						}
					: undefined,
				assistantMessageEvent: { ...event, content, partial: shown },
				message: shown,
			};
		}
		const shown = this.#shown(message);
		if (shown === message) return undefined;
		return { assistantMessageEvent: { ...event, partial: shown }, message: shown };
	}

	/**
	 * The stream closed. Returns one `text_delta` per block that still held
	 * text because its `text_end` never arrived (an aborted stream). Each frame
	 * carries `message` as the user reads it once every block is flushed, so no
	 * frame shows a placeholder the stream could resolve.
	 */
	finish(message: AssistantMessage): StreamUpdate[] {
		const tails: Array<[contentIndex: number, tail: string]> = [];
		for (const [contentIndex, block] of this.#blocks) {
			const tail = block.restorer.flush();
			if (!tail) continue;
			block.text += tail;
			tails.push([contentIndex, tail]);
		}
		if (tails.length === 0) return [];
		const shown = this.#shown(message);
		return tails.map(([contentIndex, delta]) => ({
			assistantMessageEvent: { type: "text_delta", contentIndex, delta, partial: shown },
			message: shown,
		}));
	}

	#block(contentIndex: number): StreamedBlock {
		let block = this.#blocks.get(contentIndex);
		if (!block) {
			block = { restorer: new PlaceholderStreamRestorer(this.#restore), consumed: 0, text: "", differs: false };
			this.#blocks.set(contentIndex, block);
		}
		return block;
	}

	/**
	 * The partial message with every text block showing what its deltas have
	 * delivered. Returns `message` itself when that is already what it holds.
	 */
	#shown(message: AssistantMessage): AssistantMessage {
		let content: AssistantMessage["content"] | undefined;
		for (let index = 0; index < message.content.length; index++) {
			const part = message.content[index];
			if (part.type !== "text") continue;
			const block = this.#blocks.get(index);
			if (block ? !block.differs && part.text.length === block.consumed : part.text.length === 0) continue;
			content ??= message.content.slice();
			content[index] = { ...part, text: block ? block.text : "" };
		}
		return content ? { ...message, content } : message;
	}
}
