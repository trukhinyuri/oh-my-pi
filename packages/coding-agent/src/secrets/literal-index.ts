/** Code units hashed from the head of every literal; no literal is shorter. */
export const LITERAL_INDEX_MIN_LENGTH = 8;

const BASE = 0x01000193;
/** `BASE ** (LITERAL_INDEX_MIN_LENGTH - 1)` in 32-bit arithmetic: the weight of the unit leaving the window. */
const LEAD_WEIGHT = (() => {
	let weight = 1;
	for (let i = 1; i < LITERAL_INDEX_MIN_LENGTH; i++) weight = Math.imul(weight, BASE);
	return weight;
})();
/** Bits of the filter that rules most text positions out without a map lookup. */
const FILTER_BITS = 20;

/** Hash of the {@link LITERAL_INDEX_MIN_LENGTH} code units of `text` starting at `at`. */
function headHash(text: string, at: number): number {
	let hash = 0;
	for (let i = 0; i < LITERAL_INDEX_MIN_LENGTH; i++) hash = (Math.imul(hash, BASE) + text.charCodeAt(at + i)) | 0;
	return hash;
}

/** One occurrence of an indexed literal in a scanned text. */
export interface LiteralMatch {
	start: number;
	end: number;
	literal: string;
}

/**
 * A growing set of literals that one pass over a text can test for and locate,
 * whatever the set's size. Adding a literal is constant time; nothing is
 * rebuilt. A text is scanned with a rolling hash over
 * {@link LITERAL_INDEX_MIN_LENGTH} code units: a bit filter rejects almost
 * every position, and a hit is confirmed against the literals that share that
 * head, longest first.
 */
export class LiteralIndex {
	readonly #filter = new Uint32Array(1 << (FILTER_BITS - 5));
	/** Head hash → literals with that head, longest first. */
	readonly #byHead = new Map<number, string[]>();
	readonly #known = new Set<string>();
	/** Every literal in the order it was added. */
	readonly #added: string[] = [];

	get size(): number {
		return this.#added.length;
	}

	/** Literals in the order they were added; index `n` onward are the ones added after the set held `n`. */
	get added(): readonly string[] {
		return this.#added;
	}

	has(literal: string): boolean {
		return this.#known.has(literal);
	}

	/** Add `literal`; false when it is too short to index or already present. */
	add(literal: string): boolean {
		if (literal.length < LITERAL_INDEX_MIN_LENGTH || this.#known.has(literal)) return false;
		this.#known.add(literal);
		this.#added.push(literal);
		const hash = headHash(literal, 0);
		const slot = hash >>> (32 - FILTER_BITS);
		this.#filter[slot >>> 5]! |= 1 << (slot & 31);
		const sameHead = this.#byHead.get(hash);
		if (sameHead === undefined) {
			this.#byHead.set(hash, [literal]);
		} else {
			let at = 0;
			while (at < sameHead.length && sameHead[at]!.length >= literal.length) at++;
			sameHead.splice(at, 0, literal);
		}
		return true;
	}

	/** Whether any indexed literal occurs in `text`. */
	occursIn(text: string): boolean {
		return this.#scan(text, true) !== undefined;
	}

	/**
	 * Occurrences in `text`, left to right and without overlap: at each start
	 * the longest literal wins, and the scan resumes after it.
	 */
	matches(text: string): LiteralMatch[] {
		return this.#scan(text, false) ?? [];
	}

	#scan(text: string, firstOnly: boolean): LiteralMatch[] | undefined {
		const length = text.length;
		if (this.#added.length === 0 || length < LITERAL_INDEX_MIN_LENGTH) return undefined;
		const filter = this.#filter;
		const shift = 32 - FILTER_BITS;
		const last = length - LITERAL_INDEX_MIN_LENGTH;
		let matches: LiteralMatch[] | undefined;
		let start = 0;
		let hash = headHash(text, 0);
		for (;;) {
			let found: string | undefined;
			const slot = hash >>> shift;
			if ((filter[slot >>> 5]! & (1 << (slot & 31))) !== 0) {
				const candidates = this.#byHead.get(hash);
				if (candidates !== undefined) {
					for (const literal of candidates) {
						if (text.startsWith(literal, start)) {
							found = literal;
							break;
						}
					}
				}
			}
			if (found !== undefined) {
				matches ??= [];
				matches.push({ start, end: start + found.length, literal: found });
				if (firstOnly) return matches;
				// Resume after the occurrence; the window is rebuilt there.
				start += found.length;
				if (start > last) return matches;
				hash = headHash(text, start);
				continue;
			}
			if (start >= last) return matches;
			hash =
				(Math.imul(hash - Math.imul(text.charCodeAt(start), LEAD_WEIGHT), BASE) +
					text.charCodeAt(start + LITERAL_INDEX_MIN_LENGTH)) |
				0;
			start++;
		}
	}
}
