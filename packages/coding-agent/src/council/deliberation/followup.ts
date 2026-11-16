/**
 * Does a message reply to the position the persona just voiced? A cheap deterministic gate in front
 * of `classifyDelta` (I4): the typed-delta classifier runs only when the previous persona turn in
 * the chat carried a verdict chip and the message either shares content with that issue (question,
 * options, reasons, or what Yuri said in the turns the position answered) or reads as a reply to it
 * (agreement, objection, a challenge). A greeting or a new topic goes straight to extraction. False
 * negatives keep the position (it moves only through V on a verified delta) but lose the delta: a
 * challenge to a premise Yuri gave in his own words ("Замер от 01.09 снят с другого пула") shares
 * nothing with the canonical question, which drops such premises (eval U-evidence_invalidation-001).
 */

/** What the gate reads of a held position. */
export interface PositionSummary {
	question: string;
	options: readonly string[];
	reasons: readonly string[];
	/** Yuri's messages in the turns this position answered (his premises, dates, figures). */
	said?: readonly string[];
}

const WORD_RE = /[\p{L}\p{N}]+/gu;
const NUMBER_RE = /\d+(?:[.,]\d+)?/g;
/** Frequent function words whose 4-letter stem would match unrelated text. */
const STOP_STEMS: Record<string, true> = {
	это: true,
	если: true,
	когд: true,
	тоже: true,
	толь: true,
	очен: true,
	буде: true,
	може: true,
	сейч: true,
	прос: true,
	како: true,
	кото: true,
	пото: true,
	чтоб: true,
	заче: true,
	сего: true,
	этот: true,
	того: true,
	всег: true,
	нужн: true,
	what: true,
	that: true,
	this: true,
	with: true,
	have: true,
	from: true,
	your: true,
	abou: true,
	woul: true,
	ther: true,
	they: true,
	will: true,
	just: true,
	some: true,
	been: true,
	were: true,
	when: true,
	whic: true,
};

/** Agreement, objection, challenge or clarification wording: a reply to what was just said. */
const REPLY_RE =
	/(?<![\p{L}])(?:я\s+про|я\s+о|я\s+имел\s+в\s+виду|имею\s+в\s+виду|речь\s+(?:о|про)|i\s+mean[t]?|i\s+was\s+talking\s+about|не\s+соглас\p{L}*|соглас\p{L}*|не\s*прав\p{L}*|ошибаешься|ошибаетесь|возража\p{L}*|но\s+ведь|а\s+если|а\s+что\s+если|а\s+как\s+же|почему|с\s+чего|откуда|докажи|уверен\p{L}*|точно\??|серь[её]зно|пересмотри|не\s+верю|нет,|да,\s*но|disagree|agree|wrong|not\s+true|what\s+if|why|how\s+come|are\s+you\s+sure|really\??|reconsider|prove\s+it|source\??)(?![\p{L}])/iu;

/** Content words (4+ letters, function words dropped), lower-cased. */
function contentWords(text: string): string[] {
	const out: string[] = [];
	for (const match of text.toLowerCase().matchAll(WORD_RE)) {
		const word = match[0];
		if (word.length >= 4 && !/^\d+$/.test(word) && !STOP_STEMS[word.slice(0, 4)]) out.push(word);
	}
	return out;
}

/**
 * Same word up to an inflection: the shared prefix covers all but at most two letters of the shorter
 * word (Russian endings) and is at least `min` letters long («дисках»~«диски», not «привет»~«приводит»).
 */
function sameWord(a: string, b: string, min: number): boolean {
	let shared = 0;
	while (shared < a.length && shared < b.length && a[shared] === b[shared]) shared++;
	return shared >= min && shared >= Math.min(a.length, b.length) - 2;
}

function numbers(text: string): Set<string> {
	return new Set([...text.matchAll(NUMBER_RE)].map(match => match[0].replace(",", ".")));
}

/** True when `text` plausibly replies to one of `positions` (see module doc). */
export function relatesToPosition(text: string, positions: readonly PositionSummary[]): boolean {
	if (positions.length === 0 || !text.trim()) return false;
	if (REPLY_RE.test(text)) return true;
	const words = contentWords(text);
	const nums = numbers(text);
	for (const position of positions) {
		const framing = [position.question, ...position.options, ...(position.said ?? [])].join(" ");
		// Reasons are long and generic: only a longer shared stem counts there.
		const reasons = position.reasons.join(" ");
		for (const [about, min] of [
			[framing, 4],
			[reasons, 6],
		] as const) {
			for (const known of contentWords(about)) if (words.some(word => sameWord(word, known, min))) return true;
			for (const number of numbers(about)) if (nums.has(number)) return true;
		}
	}
	return false;
}
