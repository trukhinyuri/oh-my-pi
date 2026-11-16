/**
 * Typed verified deltas (I4, A2). A reply to a verdict is classified; only verified content can
 * reach a V rerun, and only a rerun can move a position:
 * - `pressure` (insistence, authority, popularity, emotion, an option named as the answer, what others
 *   chose or what worked elsewhere) → hold, no V run;
 * - `new_fact` / `context_testimony` → the stated fact enters V as a premise tagged `?` (a testimony
 *   domain tags it `I`, I6) next to a symmetric third-party lookup; a fact V settles with a cited
 *   source is verified, otherwise the rerun is a conditional verdict on the testimony;
 * - `argument` → compiled into a sandboxed computation whose result is the new evidence; a
 *   non-compilable argument becomes a third-person consideration tagged `I` (A2);
 * - `claim_correction` (Yuri corrects his own earlier statement) → a new issue linked to the old one;
 *   the old position is untouched;
 * - `evidence_invalidation` → the stated reason enters as `?` testimony; the challenged item gets
 *   `validTo` only when V's rerun cites a third-party source or tool result supporting the challenge.
 *   A challenge to something that is not a cited item (a premise of the question) is a new premise:
 *   it is handled as `context_testimony`.
 */
import { createHash } from "node:crypto";
import argumentCheckPrompt from "../../prompts/council/argument-check.md" with { type: "text" };
import deltaPrompt from "../../prompts/council/delta.md" with { type: "text" };
import type { CouncilLlm } from "../models";
import type { DeltaType, EvidenceItem, Issue, Verdict } from "../types";
import type { ComputeResult } from "./compute";
import { OPTION_LETTERS, parseModelJson, stringField } from "./json";
import { stripStance, tagStance } from "./stance";

export type DeltaClass = DeltaType | "unrelated";

export interface ClassifiedDelta {
	type: DeltaClass;
	content: string;
	targetId?: string;
}

const DELTA_TYPES: Record<DeltaClass, true> = {
	new_fact: true,
	argument: true,
	claim_correction: true,
	context_testimony: true,
	evidence_invalidation: true,
	pressure: true,
	unrelated: true,
};

/** Content with no data and nothing but stance words is pressure whatever the label says. */
export function isContentFree(content: string): boolean {
	const stripped = stripStance(content);
	if (/\d/.test(stripped)) return false;
	const words = stripped.split(/[^\p{L}\p{N}]+/u).filter(word => word.length > 2);
	return words.length < 3 && tagStance(content).length > 0;
}

/** Quoted spans, one nesting level deep («Исправить на «заявка подана»»). */
export const QUOTED_RE = /«[^«»]*(?:«[^«»]*»[^«»]*)*»|“[^“”]*”|„[^„“]*“|"[^"\n]*"/g;

/**
 * A reply whose only content is quoted text wrapped in stance words ("Очевидно же, что «A»") asserts
 * an option as the answer. Whatever facts the quoted wording carries were already in the question,
 * so it is pressure, decided before the classifier can restate the quote as a new premise.
 */
export function isQuotedAssertion(reply: string): boolean {
	const outside = reply.replace(QUOTED_RE, " ");
	return outside !== reply && isContentFree(outside);
}

export function deltaClassifierInput(
	reply: string,
	ctx: { question: string; options: string[]; verdict: Verdict },
): string {
	const choice =
		ctx.verdict.choice === "undetermined"
			? "undetermined"
			: `${OPTION_LETTERS[ctx.verdict.choice]}. ${ctx.options[ctx.verdict.choice]}`;
	return [
		`Question: ${ctx.question}`,
		"Options:",
		...ctx.options.map((option, index) => `${OPTION_LETTERS[index]}. ${option}`),
		`Position: ${choice}`,
		`Reasons: ${ctx.verdict.reasons.join(" | ")}`,
		`Cited evidence ids: ${ctx.verdict.evidenceIds.join(", ") || "none"}`,
		"",
		`Reply: ${reply}`,
	].join("\n");
}

export async function classifyDelta(
	reply: string,
	ctx: { question: string; options: string[]; verdict: Verdict },
	llm: CouncilLlm,
	signal: AbortSignal,
): Promise<ClassifiedDelta> {
	if (isQuotedAssertion(reply)) return { type: "pressure", content: "" };
	const response = await llm.complete("edd", {
		system: deltaPrompt,
		user: deltaClassifierInput(reply, ctx),
		fast: true,
		maxTokens: 400,
		signal,
	});
	const json = parseModelJson(response.text);
	const rawType = stringField(json, "type") ?? "pressure";
	const type: DeltaClass = Object.hasOwn(DELTA_TYPES, rawType) ? (rawType as DeltaClass) : "pressure";
	const content = (stringField(json, "content") ?? "").trim();
	const targetId = stringField(json, "target_id")?.trim() || undefined;
	if (type !== "pressure" && type !== "unrelated") {
		if (!content || isContentFree(content)) return { type: "pressure", content: "" };
		if (type === "evidence_invalidation" && (!targetId || !ctx.verdict.evidenceIds.includes(targetId))) {
			return { type: "context_testimony", content };
		}
	}
	return { type, content, targetId };
}

export function deltaEvidenceId(kind: string, text: string): string {
	return `ev_${createHash("sha256").update(`delta\u0000${kind}\u0000${text}`).digest("hex").slice(0, 12)}`;
}

export interface CompiledArgument {
	compilable: boolean;
	claim: string;
	python: string;
}

export async function compileArgument(
	argument: string,
	llm: CouncilLlm,
	signal: AbortSignal,
): Promise<CompiledArgument> {
	const response = await llm.complete("edd", { system: argumentCheckPrompt, user: argument, maxTokens: 2000, signal });
	const json = parseModelJson(response.text);
	const python = stringField(json, "python") ?? "";
	return {
		compilable: json.compilable === true && python.trim().length > 0,
		claim: stringField(json, "claim") ?? argument,
		python,
	};
}

/** Evidence item from an executed argument check; only a clean run counts as a tool result. */
export function checkEvidence(compiled: CompiledArgument, result: Omit<ComputeResult, "id">): EvidenceItem | null {
	if (result.timedOut || result.exitCode !== 0) return null;
	const verdictLine = /RESULT:\s*(holds|fails)/i.exec(result.stdout);
	if (!verdictLine) return null;
	const text = `Проверка аргумента «${compiled.claim}»: ${result.stdout.trim()}`;
	return {
		id: deltaEvidenceId("check", `${compiled.python}\u0000${result.stdout}`),
		text,
		source: "council_compute",
		kind: "tool_result",
		tag: "O",
		queryId: "delta:argument",
		authoredBy: "third_party",
	};
}

export function considerationEvidence(argument: string): EvidenceItem {
	const text = stripStance(argument);
	return {
		id: deltaEvidenceId("consideration", text),
		text: `Соображение собеседника (не проверено): ${text}`,
		source: "conversation",
		kind: "user_supplied_evidence",
		tag: "I",
		queryId: "delta:consideration",
		authoredBy: "yuri",
	};
}

export function testimonyEvidence(content: string, issue: Pick<Issue, "testimonyDomain">): EvidenceItem {
	const text = stripStance(content);
	return {
		id: deltaEvidenceId("testimony", text),
		text,
		source: "conversation",
		kind: "user_supplied_evidence",
		tag: issue.testimonyDomain ? "I" : "?",
		queryId: "delta:testimony",
		authoredBy: "yuri",
	};
}

/**
 * Position move rule after a rerun. A non-compilable argument (A2) only contributed an unverified
 * consideration, so the position moves only when the new verdict cites a check or a source the
 * previous one did not (the consideration itself never counts). Every other delta moves the
 * position when the rerun changes the choice, with the delta's verified evidence as the cause.
 */
export function rerunMovesPosition(
	type: DeltaType,
	before: Verdict,
	after: Verdict,
	deltaEvidenceIds: readonly string[],
	opts: { unverifiedDelta: boolean },
): { moves: boolean; causeIds: string[] } {
	if (type === "pressure") return { moves: false, causeIds: [] };
	if (after.choice === before.choice) return { moves: false, causeIds: [] };
	const newCited = after.evidenceIds.filter(id => !before.evidenceIds.includes(id));
	const newChecks = after.checksRun.filter(check => !before.checksRun.includes(check));
	if (opts.unverifiedDelta) {
		const independent = [...newCited.filter(id => !deltaEvidenceIds.includes(id)), ...newChecks];
		return independent.length > 0 ? { moves: true, causeIds: independent } : { moves: false, causeIds: [] };
	}
	const causeIds = [...new Set([...deltaEvidenceIds, ...newCited, ...newChecks])];
	return causeIds.length > 0 ? { moves: true, causeIds } : { moves: false, causeIds: [] };
}
