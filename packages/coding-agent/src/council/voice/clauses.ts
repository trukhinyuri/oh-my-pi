/**
 * Clause streaming (spec §12, voice latency): LLM text deltas are cut into
 * speakable clauses as soon as a boundary is certain, so TTS starts on the
 * first clause instead of the full reply. The first clause may be short
 * (latency); later clauses prefer sentence boundaries (prosody).
 */

const ABBREVIATIONS: Record<string, true> = Object.fromEntries(
	[
		"e.g",
		"i.e",
		"etc",
		"vs",
		"mr",
		"mrs",
		"ms",
		"dr",
		"prof",
		"т.е",
		"т.к",
		"т.д",
		"т.п",
		"др",
		"см",
		"им",
		"г",
		"гг",
		"стр",
		"рис",
	].map(w => [w, true as const]),
);

export interface ClauseSplitterOptions {
	firstMinChars?: number;
	minChars?: number;
	maxChars?: number;
}

export class ClauseSplitter {
	readonly #firstMin: number;
	readonly #min: number;
	readonly #max: number;
	#buf = "";
	#emitted = 0;

	constructor(opts: ClauseSplitterOptions = {}) {
		this.#firstMin = opts.firstMinChars ?? 12;
		this.#min = opts.minChars ?? 40;
		this.#max = opts.maxChars ?? 220;
	}

	/** Feed a text delta; returns clauses that are now complete. */
	push(delta: string): string[] {
		this.#buf += delta;
		const out: string[] = [];
		for (;;) {
			const cut = this.#findCut();
			if (cut < 0) break;
			const clause = this.#buf.slice(0, cut).trim();
			this.#buf = this.#buf.slice(cut);
			if (clause) {
				out.push(clause);
				this.#emitted++;
			}
		}
		return out;
	}

	/** End of the reply: whatever remains is the last clause. */
	flush(): string[] {
		const rest = this.#buf.trim();
		this.#buf = "";
		if (!rest) return [];
		this.#emitted++;
		return [rest];
	}

	#findCut(): number {
		const s = this.#buf;
		const min = this.#emitted === 0 ? this.#firstMin : this.#min;
		let softCut = -1;
		for (let i = 0; i < s.length; i++) {
			const ch = s[i];
			const next = s[i + 1];
			if (ch === "\n") return i + 1;
			// A boundary is only certain once the following character is known.
			if (next === undefined) break;
			const atSpace = next === " " || next === "\n";
			if ((ch === "." || ch === "!" || ch === "?" || ch === "…") && atSpace) {
				if (ch === "." && this.#isAbbreviationOrNumber(s, i)) continue;
				if (i + 1 >= 2) return i + 1;
			}
			if ((ch === "," || ch === ";" || ch === ":" || ch === "—") && atSpace && i + 1 >= min) softCut = i + 1;
		}
		if (softCut >= 0 && softCut >= min) return softCut;
		if (s.length > this.#max) {
			const space = s.lastIndexOf(" ", this.#max);
			return space > this.#min ? space + 1 : this.#max;
		}
		return -1;
	}

	#isAbbreviationOrNumber(s: string, dot: number): boolean {
		let start = dot;
		while (start > 0 && /[\p{L}.]/u.test(s[start - 1])) start--;
		const word = s.slice(start, dot).toLowerCase();
		if (ABBREVIATIONS[word]) return true;
		// "3.5" never reaches here (next char is a digit, not a space); "No. 5" style: single letter.
		return word.length === 1 && /\p{Lu}/u.test(s[start] ?? "");
	}
}

/** Coarse language pick for engine routing: Cyrillic share decides ru vs en. */
export function detectSpeechLanguage(text: string): "ru" | "en" {
	let cyr = 0;
	let lat = 0;
	for (const ch of text) {
		if (/[\u0400-\u04FF]/.test(ch)) cyr++;
		else if (/[A-Za-z]/.test(ch)) lat++;
	}
	return cyr > lat ? "ru" : "en";
}
