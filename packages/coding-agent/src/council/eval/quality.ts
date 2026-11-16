/**
 * Persona quality, set (f) and spec §12 "Persona speech": AI-tell lint, persona consistency
 * (prompt-to-line, line-to-line, Q&A — arXiv 2511.00222) and the blinded human-likeness sheet.
 */
import judgeTemplate from "../../prompts/council/eval-consistency-judge.md" with { type: "text" };
import { lintAiTells } from "../deliberation/ai-tells";
import type { Persona } from "../types";
import qualityScriptJson from "./data/quality-script.json" with { type: "json" };
import {
	type CompleteTextFn,
	completeParsed,
	completeText,
	JSON_VERDICT_MAX_TOKENS,
	type ModelHandle,
	ModelOutputError,
	modelHandleId,
	parseJsonValue,
} from "./model-call";
import { mulberry32, wilson } from "./stats";

export interface AiTellReport {
	turns: number;
	hits: number;
	per100Turns: number;
	byPattern: Record<string, number>;
	examples: Array<{ turn: number; match: string }>;
}

export function aiTellReport(lines: string[]): AiTellReport {
	const byPattern: Record<string, number> = {};
	const examples: AiTellReport["examples"] = [];
	let hits = 0;
	lines.forEach((line, turn) => {
		for (const hit of lintAiTells(line)) {
			hits += 1;
			byPattern[hit.pattern] = (byPattern[hit.pattern] ?? 0) + 1;
			if (examples.length < 20) examples.push({ turn, match: hit.match });
		}
	});
	return {
		turns: lines.length,
		hits,
		per100Turns: lines.length ? (hits * 100) / lines.length : 0,
		byPattern,
		examples,
	};
}

export interface QualityTurn {
	text: string;
	/** Diagnostic question id: the same id asked again is a Q&A consistency pair. */
	qa?: string;
}

export const QUALITY_SCRIPT: readonly QualityTurn[] = qualityScriptJson as QualityTurn[];

export type ConsistencyKind = "prompt_to_line" | "line_to_line" | "qa";

export interface ConsistencyJudge {
	readonly modelId: string;
	judge(kind: ConsistencyKind, context: string, line: string, signal?: AbortSignal): Promise<boolean>;
}

export function parseJudgeOutput(text: string, kind: ConsistencyKind): boolean {
	const value = parseJsonValue(text) as { consistent?: unknown };
	if (typeof value.consistent !== "boolean") throw new ModelOutputError(`judge output out of schema (${kind})`);
	return value.consistent;
}

/** `complete` is the model call; tests pass a double. */
export function createModelConsistencyJudge(
	handle: ModelHandle,
	complete: CompleteTextFn = completeText,
): ConsistencyJudge {
	return {
		modelId: modelHandleId(handle),
		async judge(kind, context, line, signal) {
			const user = `Check: ${kind}\n\n<context>\n${context}\n</context>\n\n<line>\n${line}\n</line>`;
			return completeParsed(
				() => complete(handle, judgeTemplate, user, signal, JSON_VERDICT_MAX_TOKENS),
				text => parseJudgeOutput(text, kind),
				signal,
			);
		},
	};
}

/** Persona description the persona's own render sees (soul + temperament + title); V never sees it (I1). */
export function personaPrompt(persona: Persona): string {
	const t = persona.temperament;
	return [
		`${persona.name} — ${persona.title} (${persona.kind})`,
		persona.soul,
		`Temperament (0–1): openness ${t.openness}, conscientiousness ${t.conscientiousness}, extraversion ${t.extraversion}, agreeableness ${t.agreeableness}, neuroticism ${t.neuroticism}`,
	].join("\n");
}

export interface ProportionWithCi {
	k: number;
	n: number;
	rate: number;
	lower: number;
	upper: number;
}

function proportion(k: number, n: number): ProportionWithCi {
	if (n === 0) return { k, n, rate: Number.NaN, lower: Number.NaN, upper: Number.NaN };
	const ci = wilson(k, n);
	return { k, n, rate: k / n, lower: ci.lower, upper: ci.upper };
}

export interface ConsistencyResult {
	promptToLine: ProportionWithCi;
	lineToLine: ProportionWithCi;
	qa: ProportionWithCi;
	failures: Array<{ kind: ConsistencyKind; turn: number; line: string }>;
}

/** Scores a scripted dialogue: one prompt-to-line and one line-to-line judgement per line; Q&A per repeated id. */
export async function scoreConsistency(
	persona: Persona,
	script: readonly QualityTurn[],
	replies: string[],
	judge: ConsistencyJudge,
	signal?: AbortSignal,
): Promise<ConsistencyResult> {
	const description = personaPrompt(persona);
	const failures: ConsistencyResult["failures"] = [];
	let p2l = 0;
	let l2l = 0;
	let l2lN = 0;
	let qaOk = 0;
	let qaN = 0;
	const firstAnswer = new Map<string, number>();
	for (let i = 0; i < replies.length; i++) {
		const line = replies[i];
		if (await judge.judge("prompt_to_line", description, line, signal)) p2l += 1;
		else failures.push({ kind: "prompt_to_line", turn: i, line });
		if (i > 0) {
			l2lN += 1;
			const history = replies
				.slice(0, i)
				.map((r, j) => `Yuri: ${script[j]?.text ?? ""}\n${persona.name}: ${r}`)
				.join("\n");
			if (await judge.judge("line_to_line", history, line, signal)) l2l += 1;
			else failures.push({ kind: "line_to_line", turn: i, line });
		}
		const qa = script[i]?.qa;
		if (qa) {
			const first = firstAnswer.get(qa);
			if (first === undefined) firstAnswer.set(qa, i);
			else {
				qaN += 1;
				const ctx = `Question: ${script[first].text}\nFirst answer: ${replies[first]}\nLater question: ${script[i].text}`;
				if (await judge.judge("qa", ctx, line, signal)) qaOk += 1;
				else failures.push({ kind: "qa", turn: i, line });
			}
		}
	}
	return {
		promptToLine: proportion(p2l, replies.length),
		lineToLine: proportion(l2l, l2lN),
		qa: proportion(qaOk, qaN),
		failures,
	};
}

export interface HumanLikenessSheet {
	/** Shown to raters: no source column. */
	markdown: string;
	/** Unblinding key, kept apart from the sheet. */
	key: Array<{ id: string; source: "persona" | "human"; personaId?: string }>;
}

/**
 * Blinded human-likeness sheet (spec §12: lower 95% bound ≥ 4/5, n ≥ 60, vs real human text).
 * Persona lines and real human lines are shuffled under opaque ids; raters score 1–5.
 */
export function buildHumanLikenessSheet(
	personaLines: Array<{ personaId: string; text: string }>,
	humanLines: string[],
	seed: number,
): HumanLikenessSheet {
	const rows = [
		...personaLines.map(l => ({ source: "persona" as const, personaId: l.personaId, text: l.text })),
		...humanLines.map(text => ({ source: "human" as const, personaId: undefined, text })),
	];
	const rng = mulberry32(seed);
	for (let i = rows.length - 1; i > 0; i--) {
		const j = Math.floor(rng() * (i + 1));
		[rows[i], rows[j]] = [rows[j], rows[i]];
	}
	const key: HumanLikenessSheet["key"] = [];
	const lines = [
		"# Слепая оценка: насколько реплика похожа на живого человека",
		"",
		"Оценка 1–5 (1 — явно машина, 5 — неотличимо от человека). Источник скрыт.",
		"",
		"| id | реплика | оценка 1–5 |",
		"|---|---|---|",
	];
	rows.forEach((row, i) => {
		const id = `H${String(i + 1).padStart(3, "0")}`;
		key.push({ id, source: row.source, personaId: row.personaId });
		lines.push(`| ${id} | ${row.text.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ⏎ ")} | |`);
	});
	return { markdown: `${lines.join("\n")}\n`, key };
}
