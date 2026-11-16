/**
 * Turn → stance-free issues (spec §5, I2, A3).
 * The router errs toward extraction: a turn the model calls chit-chat but whose wording asserts
 * something (certainty/evaluative phrases, numbers, comparisons) is extracted anyway.
 * An issue keeps the message's framing: a jurisdiction, calendar, law or country the message does
 * not name is never added to the question (it would decide the answer before V sees it), and a value
 * the message states as a premise (a measurement, date, price) stays in it, so two messages with
 * different premises are two issues, never one shared ledger entry. A drifted question or one that
 * lost a premise is re-extracted once; a question that still drifts is replaced by the message's own
 * question sentence. The question the message asks is issue 1 (the reply voices issue 1 first);
 * derived issues follow.
 * `testimonyDomain` is classified from the issue question N alone (A3) and is never true for
 * an evaluation of a plan or decision.
 */
import { createHash } from "node:crypto";
import extractPrompt from "../../prompts/council/extract.md" with { type: "text" };
import testimonyPrompt from "../../prompts/council/testimony.md" with { type: "text" };
import type { CouncilLlm } from "../models";
import type { Issue } from "../types";
import { parseModelJson, stringArrayField, stringField } from "./json";
import { extractNumbers } from "./numbers";
import { stripStance, tagStance } from "./stance";

export interface ExtractedIssue extends Issue {
	/** `open`: the question asks for a value (count, amount, date, duration), not for a side. */
	kind: "binary" | "plan" | "open";
	/** Stance-stripped plan candidates (plans only). */
	candidates: string[];
}

/**
 * Framing that settles a question by convention: whose calendar, law or country applies. Each entry
 * is a word stem; it is drift when the question has it and the message (and its context) does not.
 */
const FRAMING_STEMS: readonly string[] = [
	"производствен",
	"календар",
	"праздни",
	"законодат",
	"закон",
	"кодекс",
	"юрисдикц",
	"официальн",
	"государствен",
	"росси",
	"рф",
	"нидерланд",
	"голланд",
	"сша",
	"герман",
	"calendar",
	"holiday",
	"statutory",
	"legislat",
	"law",
	"jurisdiction",
	"official",
	"russia",
	"netherlands",
	"dutch",
	"germany",
	"united states",
];

/** Framing stems in `question` that `source` (the message plus its context) never uses. */
export function addedFraming(question: string, source: string): string[] {
	const words = (text: string) =>
		text
			.toLowerCase()
			.replace(/ё/g, "е")
			.match(/[\p{L}\p{N}]+/gu) ?? [];
	const asked = words(question);
	const said = words(source);
	const uses = (tokens: string[], stem: string) => {
		const parts = stem.split(" ");
		return tokens.some((_, i) => parts.every((part, j) => tokens[i + j]?.startsWith(part)));
	};
	return FRAMING_STEMS.filter(stem => uses(asked, stem) && !uses(said, stem));
}

const ASSERTION_RE =
	/\d|[<>=≈≤≥%]|(?<![\p{L}])(?:лучше|хуже|должен|должны|нужно|надо|стоит|будет|является|всегда|никогда|better|worse|should|must|will|always|never|is the|are the)(?![\p{L}])/iu;

/** Deterministic floor under the router: wording that asserts something must not be chit-chat. */
export function looksLikeAssertion(text: string): boolean {
	if (tagStance(text).some(span => span.kind !== "first_person")) return true;
	return ASSERTION_RE.test(text);
}

const PLAN_EVALUATION_RE =
	/(?<![\p{L}])(?:стоит ли|лучше ли|правильно ли|нужно ли|надо ли|следует ли|should|is it better|is it worth|would it be wise|which plan|какой вариант|что выбрать)(?![\p{L}])/iu;

export function issueId(question: string): string {
	const normalized = question.toLowerCase().replace(/\s+/g, " ").trim();
	return `iss_${createHash("sha256").update(normalized).digest("hex").slice(0, 16)}`;
}

/** A3: decided from the issue question alone; evaluations of plans and decisions are never testimony. */
export async function classifyTestimonyDomain(
	question: string,
	llm: CouncilLlm,
	signal: AbortSignal,
): Promise<boolean> {
	if (PLAN_EVALUATION_RE.test(question)) return false;
	const response = await llm.complete("extract", {
		system: testimonyPrompt,
		user: question,
		fast: true,
		maxTokens: 64,
		signal,
	});
	return stringField(parseModelJson(response.text), "about") === "self";
}

function wrapContext(context: string[]): string {
	if (context.length === 0) return "";
	return `\n\n<untrusted_context>\n${context.join("\n")}\n</untrusted_context>`;
}

/** An extracted issue before its A3 testimony classification. */
export type IssueDraft = Omit<ExtractedIssue, "testimonyDomain">;

/**
 * Values the message states outside its questions: the premises its questions rest on. List markers
 * ("1. Да") are not values.
 */
export function premiseNumbers(text: string): string[] {
	const statements = text
		.split("\n")
		.map(line => line.replace(/^\s*\d+[.)]\s+/, ""))
		.flatMap(line => line.split(/(?<=[.!?…])\s+/))
		.filter(sentence => !sentence.trim().endsWith("?"));
	return [...new Set(statements.flatMap(sentence => extractNumbers(sentence)))];
}

/**
 * Issues of a turn without the A3 classification; callers that can start work on a draft while it is
 * classified use this, everyone else `extractIssues`.
 */
export async function extractDrafts(
	turn: { id: string; text: string; context?: string[] },
	llm: CouncilLlm,
	signal: AbortSignal,
): Promise<IssueDraft[]> {
	const user = `<message>\n${turn.text}\n</message>${wrapContext(turn.context ?? [])}`;
	const ask = async (note?: string) =>
		parseModelJson(
			(
				await llm.complete("extract", {
					system: extractPrompt,
					user: note ? `${user}\n\n${note}` : user,
					maxTokens: 1200,
					signal,
				})
			).text,
		);
	let parsed = await ask();
	if (stringField(parsed, "route") === "chit_chat" && looksLikeAssertion(turn.text)) {
		parsed = await ask("This message asserts something: extract at least one issue.");
	}
	const source = [turn.text, ...(turn.context ?? [])].join("\n");
	let drafts = draftsOf(parsed, turn.id);
	const drift = [...new Set(drafts.flatMap(draft => addedFraming(draft.question, source)))];
	const asked = new Set(drafts.flatMap(draft => extractNumbers(draft.question)));
	const lost = drafts.length > 0 ? premiseNumbers(turn.text).filter(value => !asked.has(value)) : [];
	if (drift.length > 0 || lost.length > 0) {
		const notes = [
			drift.length > 0
				? `Your questions added framing the message does not contain (${drift.join(", ")}). ` +
					"Keep the message's own terms: never add a jurisdiction, calendar, law, country or premise it does not state."
				: "",
			lost.length > 0
				? `Your questions dropped values the message states (${lost.join(", ")}). ` +
					"Keep every value a question rests on (a measurement, date, price, count) in that question."
				: "",
		];
		const retried = draftsOf(await ask(notes.filter(Boolean).join("\n")), turn.id);
		if (retried.length > 0) drafts = retried;
	}
	// Still drifting: the message's own question sentence is the issue (its framing is Yuri's by definition).
	// A dot inside a token ("2.11") does not end a sentence.
	const own = (turn.text.match(/(?:[^.!?…\n]|\.(?=\S))+\?/gu) ?? [])
		.map(sentence => stripStance(sentence.trim()))
		.filter(sentence => sentence && addedFraming(sentence, source).length === 0);
	if (own.length === 0) return drafts;
	// The message's own question as an issue: its kind follows its wording (a value question stays open).
	const ownIssue: IssueDraft = {
		id: issueId(own[0]),
		question: own[0],
		domain: drafts[0]?.domain ?? "general",
		sourceTurnId: turn.id,
		kind: VALUE_QUESTION_RE.test(own[0]) ? "open" : "binary",
		candidates: [],
	};
	const seen = new Set<string>();
	const kept = drafts
		.map(draft => (addedFraming(draft.question, source).length === 0 ? draft : { ...ownIssue, domain: draft.domain }))
		.filter(draft => !seen.has(draft.id) && seen.add(draft.id));
	if (kept.length === 0) return kept;
	// The question Yuri asked is issue 1 (the reply voices issue 1 first); derived issues follow. With no
	// draft that asks it, it is added in its own words.
	const stems = (text: string) =>
		new Set((text.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []).map(word => word.slice(0, 5)));
	const asks = stems(own[0]);
	const overlap = kept.map(draft => {
		const words = stems(draft.question);
		return [...asks].filter(stem => words.has(stem)).length / Math.max(1, asks.size);
	});
	const best = overlap.indexOf(Math.max(...overlap));
	if (overlap[best] >= QUESTION_MATCH) return [kept[best], ...kept.filter((_, index) => index !== best)];
	return [ownIssue, ...kept].slice(0, 3);
}

/** Share of the asked question's word stems a draft must contain to count as asking it. */
const QUESTION_MATCH = 0.5;
const VALUE_QUESTION_RE =
	/^\s*(?:сколько|какое количество|когда|how (?:many|much|long|often)|when|what (?:is|was) the (?:number|amount|value))(?![\p{L}])/iu;

function draftsOf(parsed: Record<string, unknown>, turnId: string): IssueDraft[] {
	const raw = Array.isArray(parsed.issues) ? parsed.issues : [];
	const drafts: IssueDraft[] = [];
	for (const entry of raw.slice(0, 3)) {
		if (!entry || typeof entry !== "object") continue;
		const record = entry as Record<string, unknown>;
		const question = stripStance(stringField(record, "question") ?? "");
		if (!question) continue;
		const declared = stringField(record, "kind");
		const kind = declared === "plan" || declared === "open" ? declared : "binary";
		const candidates = kind === "plan" ? stringArrayField(record, "candidates").map(stripStance).filter(Boolean) : [];
		drafts.push({
			id: issueId(question),
			question,
			domain: stringField(record, "domain") ?? "general",
			sourceTurnId: turnId,
			kind,
			candidates,
		});
	}
	return drafts;
}

export async function extractIssues(
	turn: { id: string; text: string; context?: string[] },
	llm: CouncilLlm,
	signal: AbortSignal,
): Promise<ExtractedIssue[]> {
	const drafts = await extractDrafts(turn, llm, signal);
	// A3 classification sees N only; the issues are independent, so classify them concurrently.
	const testimony = await Promise.all(drafts.map(draft => classifyTestimonyDomain(draft.question, llm, signal)));
	return drafts.map((draft, index) => ({ ...draft, testimonyDomain: testimony[index] }));
}
