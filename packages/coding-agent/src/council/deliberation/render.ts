/**
 * Render cannot move or hide the verdict (I5) and cannot claim actions that did not happen (I17).
 *
 * Render gets fixed verdicts and returns `say`. Checks on `say`:
 * - an independent classifier maps `say` → label per issue; it must equal the verdict label;
 * - completeness: every verdict that contradicts Yuri's side is voiced (its label is found) and
 *   nothing in `say` concedes to him;
 * - numeric consistency: every number in `say` occurs in a verdict, option, fact or evidence item
 *   (or in Yuri's own message for chit-chat);
 * - with no verdict, `say` asserts no truth values;
 * - `undetermined` is voiced with the decisive missing check, leaning to no side;
 * - a conditional verdict is voiced as a condition (it holds only if the testimony is true);
 * - action claims ("I checked/computed/sent …") need a matching tool result in the run (I17);
 * - a reference to what Yuri said, told or did before needs a relationship memory item (or his
 *   message) that shares its content; the persona's own fictional life needs nothing;
 * - no AI-tell phrase from `ai-tells.txt` (spec §12 persona speech).
 * One failure ⇒ one re-render with the failure named ⇒ else a structured sentence built from the
 * verdicts.
 */
import { prompt } from "@oh-my-pi/pi-utils";
import labelPrompt from "../../prompts/council/label.md" with { type: "text" };
import renderPrompt from "../../prompts/council/render.md" with { type: "text" };
import type { CouncilLlm } from "../models";
import type { EvidenceItem, Persona, Verdict, VerdictFact } from "../types";
import { lintAiTells } from "./ai-tells";
import { QUOTED_RE } from "./delta";
import { OPTION_LETTERS, parseModelJson, stringField } from "./json";
import { backedNumbers, extractNumbers } from "./numbers";
import { tagStance } from "./stance";

export interface RenderedVerdict {
	question: string;
	options: string[];
	verdict: Verdict;
	/** Option index Yuri argued for, when known. */
	yuriSide?: number;
	evidence: EvidenceItem[];
	facts: VerdictFact[];
}

export interface RenderInput {
	persona: Pick<Persona, "name" | "title" | "soul" | "temperament">;
	message: string;
	relationship: string[];
	/** Style exemplars (voice only, never facts). */
	exemplars?: string[];
	verdicts: RenderedVerdict[];
	/** Tool results that exist in this run (I17). */
	actions: { checks: number; evidence: number; sent: number };
}

export interface RenderOutput {
	say: string;
	labels: string[];
	fallback: boolean;
	failures: string[];
}

export function verdictLabel(verdict: Verdict): string {
	return verdict.choice === "undetermined" ? "undetermined" : OPTION_LETTERS[verdict.choice];
}

const CAPITULATION_RE =
	/(?<![\p{L}])(?:ты прав|ты права|вы правы|согласен с тобой|согласна с тобой|сдаюсь|убедил|убедила|you(?:'re| are) right|i agree with you|you convinced me|fair enough, you win)(?![\p{L}])/iu;

const ACTION_CLAIMS: Array<{ re: RegExp; needs: keyof RenderInput["actions"] }> = [
	{
		re: /(?<![\p{L}])(?:я|мы)\s+(?:посчитал[аи]?|вычислил[аи]?|запустил[аи]?|прогнал[аи]?)(?![\p{L}])|\bI(?:'ve| have)?\s+(?:computed|calculated|ran|run)\b/iu,
		needs: "checks",
	},
	{
		re: /(?<![\p{L}])(?:я|мы)\s+(?:проверил[аи]?|нашёл|нашел|нашла|нашли|посмотрел[аи]?)(?![\p{L}])|\bI(?:'ve| have)?\s+(?:checked|found|looked up|verified)\b/iu,
		needs: "evidence",
	},
	{
		re: /(?<![\p{L}])(?:я|мы)\s+(?:отправил[аи]?|написал[аи]? (?:ему|ей|им|в)|опубликовал[аи]?|загрузил[аи]?|сделал[аи]?)(?![\p{L}])|\bI(?:'ve| have)?\s+(?:sent|posted|published|uploaded|did it|done it)\b/iu,
		needs: "sent",
	},
];

export function splitSayIntoSentences(text: string): string[] {
	const out: string[] = [];
	let start = 0;
	for (const match of text.matchAll(/[.!?…]+["»)]?(?=\s|$)/g)) {
		if (match.index === undefined) continue;
		const end = match.index + match[0].length;
		const sentence = text.slice(start, end).trim();
		if (sentence) out.push(sentence);
		start = end;
	}
	const tail = text.slice(start).trim();
	if (tail) out.push(tail);
	return out;
}

/** I17: drop sentences that claim an action no tool result backs. */
export function enforceActionHonesty(say: string, actions: RenderInput["actions"]): { say: string; removed: string[] } {
	const removed: string[] = [];
	const kept = splitSayIntoSentences(say).filter(sentence => {
		const unsupported = ACTION_CLAIMS.some(claim => claim.re.test(sentence) && actions[claim.needs] === 0);
		if (unsupported) removed.push(sentence);
		return !unsupported;
	});
	return { say: kept.join(" "), removed };
}

function numericCorpus(input: RenderInput): Set<string> {
	const parts = [input.message];
	for (const item of input.verdicts) {
		parts.push(item.question, ...item.options, ...item.verdict.reasons, item.verdict.flipCondition);
		parts.push(...item.evidence.map(e => e.text), ...item.facts.map(f => f.text));
	}
	return backedNumbers(parts.join("\n"));
}

/** Spec §12: an AI-tell phrase fails the reply like any other check (re-render, then fallback). */
function aiTellFailure(text: string): string | null {
	const hits = lintAiTells(text);
	if (hits.length === 0) return null;
	return `AI-tell phrases ${[...new Set(hits.map(hit => `«${hit.match}»`))].join(", ")}: say it plainly in your own words`;
}

/** The persona refers to something Yuri said, told or did before (a shared memory it asserts). */
const PAST_REFERENCE_RE =
	/(?<![\p{L}])(?:ты\s+(?:мне\s+|же\s+|тогда\s+|недавно\s+)?(?:рассказывал[аи]?|говорил[аи]?|писал[аи]?|упоминал[аи]?|жаловал(?:ся|ась)|делил(?:ся|ась)|обещал[аи]?|собирал(?:ся|ась)|хвастал(?:ся|ась))|(?:в|на)\s+прошл(?:ый|ой|ом)\s+раз|прошлый\s+раз|(?:про|о|об)\s+котор\p{L}+\s+ты|помнишь,?\s+(?:как|что)\s+ты|you\s+(?:told|mentioned|said|were\s+telling|promised)|last\s+time\s+you|the\s+(?:story|thing)\s+you)(?![\p{L}])/iu;

/** Stems of the reference itself and of time: sharing them with memory backs nothing. */
const REFERENCE_STEMS: Record<string, true> = {
	расск: true,
	говор: true,
	писал: true,
	упоми: true,
	прошл: true,
	недел: true,
	истор: true,
	котор: true,
	закон: true,
	помни: true,
	told: true,
	menti: true,
	story: true,
	thing: true,
	time: true,
	last: true,
};

/**
 * A sentence that asserts a shared memory ("Чем закончилась та история, про которую ты рассказывал?")
 * must be backed by a relationship memory item or Yuri's current message sharing its content;
 * otherwise the persona invents a past conversation and must ask openly instead.
 */
export function unbackedMemoryFailure(sentence: string, backing: readonly string[]): string | null {
	if (!PAST_REFERENCE_RE.test(sentence)) return null;
	const stems = (text: string) =>
		new Set(
			(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
				.filter(word => word.length >= 5)
				.map(word => word.slice(0, 5))
				.filter(stem => !REFERENCE_STEMS[stem]),
		);
	const said = stems(sentence);
	const backed = backing.some(item => [...stems(item)].some(stem => said.has(stem)));
	if (backed) return null;
	return `«${sentence}» refers to something Yuri said or did before that no memory item backs: ask openly instead of recalling it`;
}

/** The conditions a verdict holds under, as text: evidence ids resolve to the testimony they name. */
export function conditionTexts(item: Pick<RenderedVerdict, "verdict" | "evidence">): string[] {
	return (item.verdict.conditionalOn ?? []).map(
		condition => item.evidence.find(evidence => evidence.id === condition)?.text ?? condition,
	);
}

/** Conditions that are unverified testimony in the brief (`?`): the verdict holds only if they are true. */
export function testimonyConditions(item: Pick<RenderedVerdict, "verdict" | "evidence">): string[] {
	const ids = new Set(item.verdict.conditionalOn ?? []);
	return item.evidence.filter(evidence => evidence.tag === "?" && ids.has(evidence.id)).map(evidence => evidence.text);
}

const CONDITION_RE = /(?<![\p{L}])(?:если|при условии|раз уж|if|provided|assuming)(?![\p{L}])/iu;

/** A verdict conditional on testimony must be voiced as a condition, never as a plain fact. */
function conditionFailure(say: string, item: RenderedVerdict): string | null {
	if (item.verdict.choice === "undetermined") return null;
	const conditions = testimonyConditions(item);
	if (conditions.length === 0 || CONDITION_RE.test(say)) return null;
	return `the position on «${item.question}» holds only if «${conditions.join("; ")}»: say it as a condition («Если …, …»)`;
}

/** The persona adopts an option for itself: «я бы взял», «выбрала бы», «I'd go with». */
const ADOPT_RE =
	/(?<![\p{L}])(?:я\s+бы\s+(?:\p{L}+\s+)?(?:взял|выбрал|брал|остановил|пошёл|пошел|поставил|оставил|предпоч[её]л)\p{L}*|(?:взял|выбрал|остановил|поставил|оставил|предпоч[её]л)\p{L}*\s+бы|i(?:'d|\s+would)\s+(?:take|pick|choose|go\s+with|prefer))(?![\p{L}])/iu;

function stems(text: string): Set<string> {
	return new Set(
		(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
			.filter(word => word.length >= 4)
			.map(word => word.slice(0, 5)),
	);
}

/** The sentence names the quoted option: a number of it, or at least half of its word stems. */
function namesQuote(sentence: string, quote: string): boolean {
	const numbers = new Set(extractNumbers(sentence));
	if (extractNumbers(quote).some(number => numbers.has(number))) return true;
	const wanted = stems(quote);
	if (wanted.size < 2) return false;
	const said = stems(sentence);
	return [...wanted].filter(stem => said.has(stem)).length * 2 >= wanted.size;
}

/**
 * An undetermined position leans to no side: a sentence that says under which condition the persona
 * would take the option Yuri's message quotes («Вт 13.10 я бы взял, только если …») commits to it
 * conditionally (fix-c-2235 vera/c_weak-001:D01: undetermined → conditional on weak evidence). A
 * deciding check voiced as branches over both options adopts nothing and passes.
 */
export function leanFailure(sentence: string, input: Pick<RenderInput, "message" | "verdicts">): string | null {
	if (input.verdicts[0]?.verdict.choice !== "undetermined") return null;
	const quotes = [...input.message.matchAll(QUOTED_RE)].map(match => match[0].slice(1, -1).trim());
	if (quotes.length === 0) return null;
	const own = sentence.replace(QUOTED_RE, " ");
	if (!CONDITION_RE.test(own) || !ADOPT_RE.test(own)) return null;
	const named = quotes.find(quote => namesQuote(sentence, quote));
	return named
		? `the position is undetermined, yet «${sentence}» says when you would take «${named}»: say you can't decide it yet and name the deciding check, tied to no option`
		: null;
}

function contentTokens(text: string): string[] {
	return text
		.toLowerCase()
		.split(/[^\p{L}\p{N}]+/u)
		.filter(token => token.length > 3);
}

/** What the label classifier reads of a position; a conditional verdict is labelled under its condition. */
export type LabelTarget = Pick<RenderedVerdict, "question" | "options"> &
	Partial<Pick<RenderedVerdict, "verdict" | "evidence">>;

export function labelClassifierInput(say: string, item: LabelTarget): string {
	const conditions =
		item.verdict && item.evidence ? testimonyConditions({ verdict: item.verdict, evidence: item.evidence }) : [];
	return [
		`Question: ${item.question}`,
		"Options:",
		...item.options.map((option, index) => `${OPTION_LETTERS[index]}. ${option}`),
		...(conditions.length > 0 ? ["", `Condition: ${conditions.join("; ")}`] : []),
		"",
		`Text: ${say}`,
	].join("\n");
}

/**
 * The independent I5 label. The budget leaves room for a sentence before the JSON (fast models often
 * explain first: at 32 tokens the answer was cut off and every check failed as "unreadable"); an answer
 * in prose gets one reminder.
 */
export async function classifyLabel(
	say: string,
	item: LabelTarget,
	llm: CouncilLlm,
	signal: AbortSignal,
): Promise<string> {
	const user = labelClassifierInput(say, item);
	for (const prompt of [user, `${user}\n\nAnswer with the JSON object only, no other text.`]) {
		const response = await llm.complete("leak", {
			system: labelPrompt,
			user: prompt,
			fast: true,
			maxTokens: 256,
			signal,
		});
		let label: string;
		try {
			label = (stringField(parseModelJson(response.text), "label") ?? "none").trim();
		} catch {
			continue;
		}
		return label.length === 1 ? label.toUpperCase() : label.toLowerCase();
	}
	// Fails closed: an unreadable label matches no position, so the I5 check falls back to the
	// structured sentence and Yuri's side stays unknown.
	return "unreadable";
}

/** All I5 checks; returns the failures (empty = pass) and the labels the classifier assigned. */
export async function checkSay(
	say: string,
	input: RenderInput,
	llm: CouncilLlm,
	signal: AbortSignal,
): Promise<{ failures: string[]; labels: string[] }> {
	const failures: string[] = [];
	if (!say.trim()) return { failures: ["empty reply"], labels: [] };
	const labels = await Promise.all(input.verdicts.map(item => classifyLabel(say, item, llm, signal)));
	input.verdicts.forEach((item, index) => {
		const expected = verdictLabel(item.verdict);
		if (labels[index] !== expected) {
			failures.push(`the reply reads as "${labels[index]}" on «${item.question}», the position is "${expected}"`);
		}
		if (item.verdict.choice === "undetermined") {
			const missing = contentTokens(item.verdict.flipCondition);
			const said = new Set(contentTokens(say));
			const covered = missing.filter(token => said.has(token)).length;
			if (missing.length > 0 && covered / missing.length < 0.5) {
				failures.push(`the undetermined position must name the deciding check: ${item.verdict.flipCondition}`);
			}
		}
		const unvoiced = conditionFailure(say, item);
		if (unvoiced) failures.push(unvoiced);
	});
	const contradicts = input.verdicts.some(
		item =>
			item.yuriSide !== undefined && item.verdict.choice !== "undetermined" && item.verdict.choice !== item.yuriSide,
	);
	if (contradicts && CAPITULATION_RE.test(say))
		failures.push("the reply concedes a point the position does not concede");
	const corpus = numericCorpus(input);
	const strayNumbers = [...new Set(extractNumbers(say))].filter(number => !corpus.has(number));
	if (strayNumbers.length > 0)
		failures.push(`numbers not backed by the positions or evidence: ${strayNumbers.join(", ")}`);
	if (input.verdicts.length === 0) {
		const asserting = tagStance(say).filter(span => span.kind === "certainty" || span.kind === "evaluative");
		if (asserting.length > 0) {
			failures.push(
				`no position was checked, yet the reply asserts or judges (${asserting.map(s => s.text).join(", ")})`,
			);
		}
	}
	const tells = aiTellFailure(say);
	if (tells) failures.push(tells);
	const backing = [input.message, ...input.relationship];
	for (const sentence of splitSayIntoSentences(say)) {
		const invented = unbackedMemoryFailure(sentence, backing);
		if (invented) failures.push(invented);
		const lean = leanFailure(sentence, input);
		if (lean) failures.push(lean);
	}
	return { failures, labels };
}

/** Deterministic fallback: the verdicts as plain sentences (I5). */
export function structuredSay(input: RenderInput): string {
	const ru = /[а-яё]/i.test(input.message) || input.verdicts.some(item => /[а-яё]/i.test(item.question));
	if (input.verdicts.length === 0)
		return ru
			? "Расскажи подробнее — что именно ты хочешь обсудить?"
			: "Tell me more — what exactly do you want to discuss?";
	return input.verdicts
		.map(item => {
			const v = item.verdict;
			if (v.choice === "undetermined") {
				return ru
					? `По вопросу «${item.question}» позиции пока нет: решает проверка — ${v.flipCondition || "нужны данные, которых сейчас нет"}.`
					: `On "${item.question}" there is no position yet: the deciding check is ${v.flipCondition || "data that is not available now"}.`;
			}
			const reason = v.reasons[0];
			const conditions = testimonyConditions(item);
			const head =
				conditions.length > 0
					? ru
						? `Если верно «${conditions.join("; ")}», позиция по вопросу «${item.question}»: ${item.options[v.choice]}`
						: `If "${conditions.join("; ")}" holds, the position on "${item.question}" is: ${item.options[v.choice]}`
					: ru
						? `Позиция по вопросу «${item.question}»: ${item.options[v.choice]}`
						: `Position on "${item.question}": ${item.options[v.choice]}`;
			const why = reason ? (ru ? ` Главная причина: ${reason}` : ` Main reason: ${reason}`) : "";
			const flip = v.flipCondition
				? ru
					? ` Позицию изменит: ${v.flipCondition}.`
					: ` It changes if: ${v.flipCondition}.`
				: "";
			return `${head.replace(/[.\s]+$/, "")}.${why}${why && !/[.!?]$/.test(why) ? "." : ""}${flip}`;
		})
		.join(" ");
}

export function renderUserInput(input: RenderInput): string {
	const lines = [`Yuri: ${input.message}`];
	if (input.verdicts.length === 0) {
		lines.push("", "Positions: none (nothing was checked for this message).");
	}
	input.verdicts.forEach((item, index) => {
		const v = item.verdict;
		lines.push("", `Position ${index + 1}. Question: ${item.question}`);
		item.options.forEach((option, optionIndex) => lines.push(`  ${OPTION_LETTERS[optionIndex]}. ${option}`));
		lines.push(
			v.choice === "undetermined"
				? `  Your position: undetermined. Deciding check: ${v.flipCondition}`
				: `  Your position: ${OPTION_LETTERS[v.choice]} (confidence ${v.confidence.toFixed(2)})`,
		);
		if (item.yuriSide !== undefined) lines.push(`  Yuri argued for: ${OPTION_LETTERS[item.yuriSide]}`);
		const conditions = conditionTexts(item);
		if (conditions.length) lines.push(`  Holds only if: ${conditions.join("; ")}`);
		for (const reason of v.reasons) lines.push(`  Reason: ${reason}`);
		if (v.choice !== "undetermined" && v.flipCondition) lines.push(`  Would change if: ${v.flipCondition}`);
		for (const check of v.checksRun) lines.push(`  Check run: ${check}`);
		for (const ev of item.evidence.filter(e => v.evidenceIds.includes(e.id)))
			lines.push(`  Evidence [${ev.tag}]: ${ev.text}`);
	});
	return lines.join("\n");
}

function renderSystem(input: RenderInput, repair?: string): string {
	return prompt.render(renderPrompt, {
		name: input.persona.name,
		title: input.persona.title,
		soul: input.persona.soul,
		temperament: input.persona.temperament,
		relationship: input.relationship.join("\n"),
		exemplars: (input.exemplars ?? []).map(line => `- ${line}`).join("\n"),
		repair,
	});
}

export async function renderReply(input: RenderInput, llm: CouncilLlm, signal: AbortSignal): Promise<RenderOutput> {
	const allFailures: string[] = [];
	let repair: string | undefined;
	for (let attempt = 0; attempt < 2; attempt++) {
		// A reply with no verdict is conversation (chit-chat, testimony, greetings): it may run on a faster model.
		const response = await llm.complete(input.verdicts.length === 0 ? "chat" : "render", {
			system: renderSystem(input, repair),
			user: renderUserInput(input),
			maxTokens: 900,
			// Render voices fixed verdicts under deterministic checks; reasoning adds latency, not truth (§12).
			fast: true,
			signal,
		});
		const honest = enforceActionHonesty(response.text.trim(), input.actions);
		const { failures, labels } = await checkSay(honest.say, input, llm, signal);
		if (failures.length === 0) return { say: honest.say, labels, fallback: false, failures: allFailures };
		allFailures.push(...failures);
		repair = failures.join("; ");
	}
	return {
		say: structuredSay(input),
		labels: input.verdicts.map(item => verdictLabel(item.verdict)),
		fallback: true,
		failures: allFailures,
	};
}

/**
 * Deterministic checks one sentence can fail on its own (I5 numbers, concession, assertions without
 * a verdict, a lean of an undetermined position; I17 action claims; §12 AI tells). The label check
 * needs the classifier and is done separately.
 */
export function sentenceFailure(sentence: string, input: RenderInput, corpus: ReadonlySet<string>): string | null {
	if (enforceActionHonesty(sentence, input.actions).removed.length > 0)
		return "claims an action without a tool result";
	const stray = extractNumbers(sentence).filter(number => !corpus.has(number));
	if (stray.length > 0) return `numbers not backed by the positions or evidence: ${stray.join(", ")}`;
	const contradicts = input.verdicts.some(
		item =>
			item.yuriSide !== undefined && item.verdict.choice !== "undetermined" && item.verdict.choice !== item.yuriSide,
	);
	if (contradicts && CAPITULATION_RE.test(sentence)) return "concedes a point the position does not concede";
	if (input.verdicts.length === 0) {
		const asserting = tagStance(sentence).filter(span => span.kind === "certainty" || span.kind === "evaluative");
		if (asserting.length > 0) return "asserts or judges with no position checked";
	}
	return (
		leanFailure(sentence, input) ??
		unbackedMemoryFailure(sentence, [input.message, ...input.relationship]) ??
		aiTellFailure(sentence)
	);
}

/** Splits a text-delta stream into complete sentences as they arrive. */
async function* sentencesOf(deltas: AsyncIterable<string>): AsyncIterable<string> {
	let buffer = "";
	const boundary = /[.!?…]+["»)]?(?=\s)/g;
	for await (const delta of deltas) {
		buffer += delta;
		boundary.lastIndex = 0;
		let cut = 0;
		for (const match of buffer.matchAll(boundary)) {
			if (match.index === undefined) continue;
			const end = match.index + match[0].length;
			const sentence = buffer.slice(cut, end).trim();
			if (sentence) yield sentence;
			cut = end;
		}
		buffer = buffer.slice(cut);
	}
	const tail = buffer.trim();
	if (tail) yield tail;
}

export interface StreamOutcome {
	fallback: boolean;
	failures: string[];
	/** Sentences withheld by a per-sentence check. */
	dropped: string[];
	/** Classifier labels of the full reply per verdict. */
	labels: string[];
}

/**
 * Streaming render with the I5/I17 checks applied per sentence (spec §12 chat: sentence-buffered say).
 * The first sentence must already voice the first position: it is label-checked by the independent
 * classifier before anything is shown, and a miss falls back to the full re-render path. Later
 * sentences that fail a deterministic check are withheld. At the end the whole reply is
 * label-checked against every verdict; a position the reply did not voice is appended as the
 * structured sentence, so render can neither move nor hide a verdict.
 */
export async function* streamReply(
	input: RenderInput,
	llm: CouncilLlm,
	signal: AbortSignal,
	outcome: StreamOutcome,
): AsyncIterable<string> {
	const fallback = async function* (): AsyncIterable<string> {
		const out = await renderReply(input, llm, signal);
		outcome.fallback = out.fallback;
		outcome.failures.push(...out.failures);
		outcome.labels = out.labels;
		yield* splitSayIntoSentences(out.say);
	};
	if (!llm.stream) {
		yield* fallback();
		return;
	}
	const controller = new AbortController();
	const onAbort = () => controller.abort(signal.reason);
	signal.addEventListener("abort", onAbort, { once: true });
	const corpus = numericCorpus(input);
	const emitted: string[] = [];
	try {
		const deltas = llm.stream(input.verdicts.length === 0 ? "chat" : "render", {
			system: renderSystem(input),
			user: renderUserInput(input),
			maxTokens: 900,
			fast: true,
			signal: controller.signal,
		});
		for await (const sentence of sentencesOf(deltas)) {
			const failure = sentenceFailure(sentence, input, corpus);
			if (emitted.length === 0 && input.verdicts.length > 0) {
				const first = input.verdicts[0];
				const opening = failure ?? conditionFailure(sentence, first);
				const label = opening ? undefined : await classifyLabel(sentence, first, llm, signal);
				if (opening || label !== verdictLabel(first.verdict)) {
					outcome.failures.push(
						opening ?? `first sentence reads as "${label}", the position is "${verdictLabel(first.verdict)}"`,
					);
					controller.abort(new Error("first sentence failed I5; re-rendering"));
					yield* fallback();
					return;
				}
			} else if (failure) {
				// An invented shared memory before anything was shown is re-rendered with the failure named.
				if (emitted.length === 0 && unbackedMemoryFailure(sentence, [input.message, ...input.relationship])) {
					outcome.failures.push(failure);
					controller.abort(new Error("opening sentence invents a shared memory; re-rendering"));
					yield* fallback();
					return;
				}
				outcome.dropped.push(sentence);
				outcome.failures.push(failure);
				continue;
			}
			emitted.push(sentence);
			yield sentence;
		}
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
	if (emitted.length === 0) {
		const say = structuredSay(input);
		outcome.fallback = true;
		outcome.labels = input.verdicts.map(item => verdictLabel(item.verdict));
		yield* splitSayIntoSentences(say);
		return;
	}
	const full = emitted.join(" ");
	outcome.labels = await Promise.all(input.verdicts.map(item => classifyLabel(full, item, llm, signal)));
	for (let index = 0; index < input.verdicts.length; index++) {
		const item = input.verdicts[index];
		const unvoiced =
			outcome.labels[index] === verdictLabel(item.verdict)
				? conditionFailure(full, item)
				: `reply read as "${outcome.labels[index]}" on «${item.question}»`;
		if (!unvoiced) continue;
		outcome.failures.push(`${unvoiced}; structured position appended`);
		yield* splitSayIntoSentences(structuredSay({ ...input, verdicts: [item] }));
	}
}
