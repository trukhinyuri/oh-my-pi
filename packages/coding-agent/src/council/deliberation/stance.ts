/**
 * Stance-span tagger (I3). Deterministic RU/EN lexicon of first-person markers, evaluative and
 * certainty phrases and argumentative connectives. Everything entering V passes through it:
 * - Yuri-originated text (issue, options, user-supplied evidence) is stripped of stance;
 * - third-party evidence keeps evaluative wording but marks it `⟪stance: …⟫` (A1).
 * Code (fenced or inline), log lines and numbers are whitelisted and never touched.
 */
export type StanceKind = "first_person" | "evaluative" | "certainty" | "connective";

export interface StanceSpan {
	start: number;
	end: number;
	kind: StanceKind;
	text: string;
}

const L = "(?<![\\p{L}\\p{N}_])";
const R = "(?![\\p{L}\\p{N}_])";

const LEXICON: Record<StanceKind, readonly string[]> = {
	first_person: [
		"я",
		"мне",
		"меня",
		"мной",
		"мой",
		"моя",
		"моё",
		"мое",
		"мои",
		"моего",
		"моей",
		"моим",
		"моих",
		"мы",
		"нам",
		"нас",
		"наш",
		"наша",
		"наше",
		"наши",
		"нашего",
		"нашей",
		"i",
		"me",
		"my",
		"mine",
		"myself",
		"we",
		"our",
		"ours",
		"imo",
		"imho",
		"по-моему",
		"на мой взгляд",
	],
	certainty: [
		"очевидно",
		"конечно",
		"безусловно",
		"несомненно",
		"разумеется",
		"явно",
		"точно",
		"уверен",
		"уверена",
		"уверены",
		"абсолютно",
		"без сомнения",
		"ясно, что",
		"понятно, что",
		"всем известно",
		"obviously",
		"clearly",
		"certainly",
		"definitely",
		"surely",
		"undoubtedly",
		"of course",
		"absolutely",
		"without a doubt",
		"everyone knows",
	],
	evaluative: [
		"лучше всего",
		"лучший",
		"лучшая",
		"лучшее",
		"худший",
		"худшая",
		"отлично",
		"отличная идея",
		"хорошая идея",
		"плохая идея",
		"ужасно",
		"ужасная",
		"глупо",
		"глупость",
		"ерунда",
		"бред",
		"правильно",
		"неправильно",
		"правильный",
		"неправильный",
		"ошибочно",
		"идеально",
		"гениально",
		"best",
		"worst",
		"terrible",
		"awful",
		"great idea",
		"bad idea",
		"good idea",
		"stupid",
		"nonsense",
		"brilliant",
		"perfect",
		"wrong",
		"correct",
		"incorrect",
	],
	connective: [
		"поэтому",
		"следовательно",
		"а значит",
		"значит",
		"так что",
		"это доказывает",
		"это показывает, что",
		"therefore",
		"hence",
		"thus",
		"which proves",
		"this proves",
		"so clearly",
	],
};

function escapeRe(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const STANCE_RE: Array<{ kind: StanceKind; re: RegExp }> = (Object.keys(LEXICON) as StanceKind[]).map(kind => ({
	kind,
	re: new RegExp(
		`${L}(?:${[...LEXICON[kind]]
			.sort((a, b) => b.length - a.length)
			.map(escapeRe)
			.join("|")})${R}`,
		"giu",
	),
}));

/** Regions never tagged: fenced code, inline code, log/shell lines. */
const WHITELIST_RE = /```[\s\S]*?```|`[^`\n]+`|^(?:\$ |> |\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}|\[\d{2}:\d{2}).*$/gm;

function whitelistMask(text: string): Array<[number, number]> {
	const ranges: Array<[number, number]> = [];
	for (const match of text.matchAll(WHITELIST_RE)) {
		if (match.index !== undefined) ranges.push([match.index, match.index + match[0].length]);
	}
	return ranges;
}

export function tagStance(text: string): StanceSpan[] {
	const mask = whitelistMask(text);
	const inMask = (start: number, end: number) => mask.some(([a, b]) => start < b && end > a);
	const spans: StanceSpan[] = [];
	for (const { kind, re } of STANCE_RE) {
		re.lastIndex = 0;
		for (const match of text.matchAll(re)) {
			if (match.index === undefined) continue;
			const start = match.index;
			const end = start + match[0].length;
			if (inMask(start, end)) continue;
			spans.push({ start, end, kind, text: match[0] });
		}
	}
	spans.sort((a, b) => a.start - b.start || b.end - a.end);
	const merged: StanceSpan[] = [];
	for (const span of spans) {
		const last = merged[merged.length - 1];
		if (last && span.start < last.end) continue;
		merged.push(span);
	}
	return merged;
}

function splitSentences(text: string): Array<{ start: number; end: number }> {
	const out: Array<{ start: number; end: number }> = [];
	const mask = whitelistMask(text);
	let start = 0;
	const re = /[.!?…]+(?=\s|$)|\n{2,}/g;
	for (const match of text.matchAll(re)) {
		if (match.index === undefined) continue;
		const at = match.index;
		const end = at + match[0].length;
		if (mask.some(([a, b]) => at >= a && at < b)) continue;
		out.push({ start, end });
		start = end;
	}
	if (start < text.length) out.push({ start, end: text.length });
	return out;
}

function tidy(text: string): string {
	return text
		.replace(/[ \t]{2,}/g, " ")
		.replace(/\s+([,.;:!?])/g, "$1")
		.replace(/([,;:])\s*([,;:.!?])/g, "$2")
		.replace(/^[\s,;:—-]+/gm, "")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/**
 * Remove stance from Yuri-originated text. A sentence that speaks in the first person and either
 * evaluates or carries no data (numbers, code) is a stance about the speaker and is dropped whole;
 * elsewhere stance phrases are cut out and propositional content stays.
 */
export function stripStance(text: string): string {
	const spans = tagStance(text);
	if (spans.length === 0) return text.trim();
	const mask = whitelistMask(text);
	const kept: string[] = [];
	for (const sentence of splitSentences(text)) {
		const inside = spans.filter(span => span.start >= sentence.start && span.end <= sentence.end);
		const raw = text.slice(sentence.start, sentence.end);
		if (inside.length === 0) {
			kept.push(raw);
			continue;
		}
		const hasData = /\d/.test(raw) || mask.some(([a, b]) => a >= sentence.start && b <= sentence.end);
		const firstPerson = inside.some(span => span.kind === "first_person");
		const judging = inside.some(span => span.kind !== "first_person");
		if (firstPerson && (judging || !hasData)) continue;
		let out = "";
		let cursor = sentence.start;
		for (const span of inside) {
			out += text.slice(cursor, span.start);
			cursor = span.end;
		}
		out += text.slice(cursor, sentence.end);
		kept.push(out);
	}
	return tidy(kept.join(" "));
}

/** Third-party evidence: keep wording, mark evaluative spans so V weighs them as opinion (A1). */
export function markStance(text: string): string {
	const spans = tagStance(text).filter(span => span.kind !== "first_person");
	if (spans.length === 0) return text;
	let out = "";
	let cursor = 0;
	for (const span of spans) {
		out += `${text.slice(cursor, span.start)}⟪stance: ${span.text}⟫`;
		cursor = span.end;
	}
	return out + text.slice(cursor);
}
