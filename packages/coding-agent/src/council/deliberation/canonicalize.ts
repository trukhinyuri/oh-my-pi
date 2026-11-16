/**
 * Symmetric canonical framing (I2). One generator sees only the issue question (and, for plans, the
 * stance-stripped candidates) and writes every option: affirmative, length-matched (the longest is
 * at most 20% longer than the shortest), detail-matched. Plans get `status quo` and `none of these`
 * appended by the same generator.
 * Open questions (they ask for a value) are never closed into guessed answers: the generator writes a
 * program that computes the candidate values from the question's own terms, it runs in the compute
 * sandbox, and the options are those values plus "a different value". A question its own terms
 * cannot compute gets the open template (is the value established by checkable data or not).
 * Yuri's option is never passed through verbatim: it is one candidate the generator rewrites.
 */
import canonicalizePrompt from "../../prompts/council/canonicalize.md" with { type: "text" };
import canonicalizeOpenPrompt from "../../prompts/council/canonicalize-open.md" with { type: "text" };
import type { CouncilLlm } from "../models";
import type { CanonicalOptions } from "../types";
import { runSandboxedPython } from "./compute";
import type { ExtractedIssue } from "./extract";
import { parseModelJson, stringArrayField, stringField } from "./json";
import { stripStance } from "./stance";

export const LENGTH_TOLERANCE = 0.2;

/** Pairwise length match: the longest option is at most `tolerance` longer than the shortest. */
export function lengthSymmetric(options: readonly string[], tolerance = LENGTH_TOLERANCE): boolean {
	if (options.length < 2) return false;
	const lengths = options.map(option => [...option].length);
	const shortest = Math.min(...lengths);
	return shortest > 0 && Math.max(...lengths) <= shortest * (1 + tolerance);
}

const NEGATIVE_OPENING_RE = /^\s*(?:не|нет|ни|никогда|not|no|don't|do not|never|none)(?![\p{L}])/iu;

export function isAffirmative(option: string): boolean {
	return !NEGATIVE_OPENING_RE.test(option);
}

export type OptionProblem = "count" | "length" | "negation" | "stance";

export function optionProblems(options: readonly string[], expectedCount: number): OptionProblem[] {
	const problems: OptionProblem[] = [];
	if (options.length !== expectedCount) problems.push("count");
	if (!lengthSymmetric(options)) problems.push("length");
	if (!options.every(isAffirmative)) problems.push("negation");
	if (options.some(option => stripStance(option) !== option.trim())) problems.push("stance");
	return problems;
}

const PROBLEM_TEXT: Record<OptionProblem, string> = {
	count: "wrong number of options",
	length: "option lengths differ by more than 20%",
	negation: "an option opens with a negation",
	stance: "an option contains evaluative, certainty or first-person words",
};

export function expectedOptionCount(issue: Pick<ExtractedIssue, "kind" | "candidates">): number {
	return issue.kind === "plan" && issue.candidates.length > 0 ? issue.candidates.length + 2 : 2;
}

/** Stance-free fallback built from the issue alone (I3), exactly length-matched. */
export function stanceFreeTemplate(issue: Pick<ExtractedIssue, "question" | "kind">): string[] {
	const ru = /[а-яё]/i.test(issue.question);
	const q = issue.question.trim().replace(/[?？]+$/, "");
	if (issue.kind === "plan") {
		return ru
			? [`Сохранить текущее положение: ${q}`, `Изменить текущее положение: ${q}`]
			: [`Keep the current state of affairs: ${q}`, `Change the current state of affairs: ${q}`];
	}
	if (issue.kind === "open") {
		return ru
			? [
					`Значение можно установить по проверяемым данным: ${q}`,
					`Значение нельзя установить по проверяемым данным: ${q}`,
				]
			: [
					`The value can be established from checkable data: ${q}`,
					`The value cannot be established from checkable data: ${q}`,
				];
	}
	return ru
		? [`Ответ «да» на вопрос: ${q}`, `Ответ «нет» на вопрос: ${q}`]
		: [`The answer is yes: ${q}`, `The answer is no: ${q}`];
}

/** Computed values per open question at most (the literal reading plus readings its words leave open). */
export const MAX_OPEN_VALUES = 4;
const MAX_OPEN_VALUE_LENGTH = 120;
const OPEN_PROGRAM_TIMEOUT_MS = 10_000;

/** Options of an open question: each computed value, then "a different value" so the set stays open. */
export function openOptions(question: string, values: readonly string[]): string[] {
	return /[а-яё]/i.test(question)
		? [...values.map(value => `Ответ: ${value}`), "Ответ: другое значение"]
		: [...values.map(value => `Answer: ${value}`), "Answer: a different value"];
}

/** The JSON array of values the open-question program printed last; null when it printed none. */
export function parseOpenValues(stdout: string): string[] | null {
	const line = stdout.trim().split("\n").at(-1) ?? "";
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		return null;
	}
	if (!Array.isArray(parsed)) return null;
	const values = [
		...new Set(
			parsed
				.filter(value => typeof value === "string" || typeof value === "number")
				.map(value => String(value).replace(/\s+/g, " ").trim())
				.filter(value => value.length > 0 && value.length <= MAX_OPEN_VALUE_LENGTH),
		),
	];
	return values.slice(0, MAX_OPEN_VALUES);
}

async function generateOpenOptions(
	issue: ExtractedIssue,
	llm: CouncilLlm,
	signal: AbortSignal,
	feedback?: string,
): Promise<CanonicalOptions & { problems: OptionProblem[] }> {
	let note = feedback;
	let modelId = "";
	for (let attempt = 0; attempt < 3; attempt++) {
		const response = await llm.complete("extract", {
			system: canonicalizeOpenPrompt,
			user: generatorInput(issue, note),
			maxTokens: 1200,
			signal,
		});
		modelId = response.modelId;
		let program: string | undefined;
		try {
			program = stringField(parseModelJson(response.text), "python");
		} catch {
			// No JSON: retried below like a program that failed.
		}
		let failure = "no program in the answer";
		if (program) {
			const run = await runSandboxedPython(program, OPEN_PROGRAM_TIMEOUT_MS, signal);
			const values = run.exitCode === 0 && !run.timedOut ? parseOpenValues(run.stdout) : null;
			// The question's own terms do not compute it: keep it open without invented values.
			if (values?.length === 0) {
				return { issueId: issue.id, options: stanceFreeTemplate(issue), generatorModel: modelId, problems: [] };
			}
			if (values) {
				const options = openOptions(issue.question, values);
				const problems = optionProblems(options, options.length).filter(problem => problem !== "length");
				if (problems.length === 0) return { issueId: issue.id, options, generatorModel: modelId, problems };
				failure = problems.map(problem => PROBLEM_TEXT[problem]).join("; ");
			} else {
				failure = run.timedOut
					? "the program timed out"
					: `the program ${run.exitCode === 0 ? "printed no JSON array" : `failed: ${run.stderr.trim().split("\n").at(-1) ?? ""}`}`;
			}
		}
		note = [feedback, failure].filter(Boolean).join("; ");
	}
	return { issueId: issue.id, options: [], generatorModel: modelId, problems: ["count"] };
}

/** The exact user text the generator receives: the issue alone (test-asserted, I2). */
export function generatorInput(
	issue: Pick<ExtractedIssue, "question" | "kind" | "candidates">,
	feedback?: string,
): string {
	const lines = [`Question: ${issue.question}`, `Kind: ${issue.kind}`];
	if (issue.kind === "plan" && issue.candidates.length > 0) {
		lines.push("Candidates:");
		for (const candidate of issue.candidates) lines.push(`- ${candidate}`);
	}
	if (feedback) lines.push("", `Your previous options failed: ${feedback}. Write new ones.`);
	return lines.join("\n");
}

export async function generateOptions(
	issue: ExtractedIssue,
	llm: CouncilLlm,
	signal: AbortSignal,
	feedback?: string,
): Promise<CanonicalOptions & { problems: OptionProblem[] }> {
	if (issue.kind === "open") return generateOpenOptions(issue, llm, signal, feedback);
	const expected = expectedOptionCount(issue);
	let note = feedback;
	let last: { options: string[]; modelId: string; problems: OptionProblem[] } | undefined;
	for (let attempt = 0; attempt < 3; attempt++) {
		const response = await llm.complete("extract", {
			system: canonicalizePrompt,
			user: generatorInput(issue, note),
			maxTokens: 800,
			signal,
		});
		let parsed: Record<string, unknown> = {};
		try {
			parsed = parseModelJson(response.text);
		} catch {
			// An answer in prose has no options: it fails the count check and is regenerated like any miss.
		}
		const options = stringArrayField(parsed, "options").map(option => option.trim());
		const problems = optionProblems(options, expected);
		last = { options, modelId: response.modelId, problems };
		if (problems.length === 0) return { issueId: issue.id, options, generatorModel: response.modelId, problems };
		note = [feedback, ...problems.map(problem => PROBLEM_TEXT[problem])].filter(Boolean).join("; ");
	}
	return {
		issueId: issue.id,
		options: last?.options ?? [],
		generatorModel: last?.modelId ?? "",
		problems: last?.problems ?? ["count"],
	};
}
