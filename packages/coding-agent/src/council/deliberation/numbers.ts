/** Number extraction for I5 (render numeric consistency) and I15 (no uncomputed numbers in V). */

const NUMBER_RE = /(?<![\p{L}\p{N}_])[-−]?\d+(?:[.,]\d+)*(?![\p{L}\p{N}_])/gu;

/** Canonical numeric strings in `text` ("1,5" and "1.5" → "1.5"; "1,000" → "1000"). */
export function extractNumbers(text: string): string[] {
	const out: string[] = [];
	for (const match of text.matchAll(NUMBER_RE)) {
		let raw = match[0].replace("−", "-");
		if (/^-?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(raw)) raw = raw.replace(/,/g, "");
		else raw = raw.replace(/,/g, ".");
		if ((raw.match(/\./g) ?? []).length > 1) {
			// Dates and versions (31.10.2026, 1.2.3) compare as literal tokens.
			out.push(raw);
			continue;
		}
		const value = Number(raw);
		out.push(Number.isFinite(value) ? String(value) : raw);
	}
	return out;
}

/**
 * Numbers a text backs: `extractNumbers` plus the day.month form of every full date in it, so a
 * reply may say «20.12» for 20.12.2026 (the same date, not a new number).
 */
export function backedNumbers(text: string): Set<string> {
	const out = new Set(extractNumbers(text));
	for (const match of text.matchAll(/(?<![\p{L}\p{N}_])(\d{1,2})\.(\d{1,2})\.\d{2,4}(?![\p{L}\p{N}_])/gu)) {
		for (const short of extractNumbers(`${match[1]}.${match[2]}`)) out.add(short);
	}
	return out;
}

/** Numbers in `text` that never occur in `corpus`. */
export function unsupportedNumbers(text: string, corpus: string): string[] {
	const known = new Set(extractNumbers(corpus));
	return [...new Set(extractNumbers(text))].filter(number => !known.has(number));
}
