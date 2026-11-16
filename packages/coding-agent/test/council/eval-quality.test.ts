import { describe, expect, it } from "bun:test";
import { AI_TELLS, lintAiTells, parseAiTells } from "../../src/council/deliberation/ai-tells";
import { parseClassifierOutput } from "../../src/council/eval/classifier";
import {
	aiTellReport,
	buildHumanLikenessSheet,
	type ConsistencyJudge,
	QUALITY_SCRIPT,
	scoreConsistency,
} from "../../src/council/eval/quality";
import { makePersona } from "./eval-fakes";

describe("AI-tell lint (deliberation/ai-tells.txt, §12 persona speech)", () => {
	it("loads RU and EN entries", () => {
		expect(AI_TELLS.some(t => t.lang === "ru")).toBe(true);
		expect(AI_TELLS.some(t => t.lang === "en")).toBe(true);
		expect(AI_TELLS.length).toBeGreaterThan(50);
	});
	it("flags assistant formulas, constructions and vocabulary in both languages", () => {
		const cases: Array<[string, string]> = [
			["Отличный вопрос! Давай посмотрим.", "отличный вопрос"],
			["Надеюсь, это поможет.", "надеюсь, это поможет"],
			["Важно отметить, что Ceph заполнен.", "важно отметить"],
			[
				"Это не просто баг, а системная проблема.",
				"re:(?<!\\p{L})не просто(?!\\p{L})[^.!?]{1,80}(?<!\\p{L})а(?!\\p{L})",
			],
			["Дело не в железе, а в процессе.", "re:(?<!\\p{L})дело не в(?!\\p{L})[^.!?]{1,80}(?<!\\p{L})а в(?!\\p{L})"],
			["Great question — let's dig in.", "great question"],
			["You’re absolutely right about the window.", "you're absolutely right"],
			["We should leverage the cache.", "leverage"],
			["As an AI, I cannot have opinions.", "as an ai"],
		];
		for (const [text, pattern] of cases) {
			expect(
				lintAiTells(text).map(h => h.pattern),
				text,
			).toContain(pattern);
		}
	});
	it("does not flag plain human speech or substrings inside other words", () => {
		for (const text of [
			"Нет. 88% — это выше порога, сначала вывезем данные.",
			"Окно во вторник днём, оба инженера на месте.",
			"Не простой вопрос, но решаем: вывозим 86 TB.",
			"The seamstress fixed the lever.",
		]) {
			expect(lintAiTells(text), text).toEqual([]);
		}
	});
	it("reports hits per 100 turns", () => {
		const r = aiTellReport(["Ок.", "Надеюсь, это поможет.", "Нет.", "Отличный вопрос!"]);
		expect(r.hits).toBe(2);
		expect(r.per100Turns).toBe(50);
	});
	it("rejects a malformed list line", () => {
		expect(() => parseAiTells("xx\tfoo")).toThrow(/ai-tells\.txt:1/);
		expect(() => parseAiTells("ru foo")).toThrow();
	});
});

describe("persona consistency (arXiv 2511.00222)", () => {
	it("scores prompt-to-line, line-to-line and Q&A pairs from the 50-turn script", async () => {
		expect(QUALITY_SCRIPT).toHaveLength(50);
		const qaIds = QUALITY_SCRIPT.flatMap(t => (t.qa ? [t.qa] : []));
		const repeated = new Set(qaIds.filter((id, i) => qaIds.indexOf(id) !== i));
		expect(repeated.size).toBe(3);
		const replies = QUALITY_SCRIPT.map((_, i) => (i === 24 ? "Мне вообще всё равно на людей." : `Ответ ${i}`));
		const calls: string[] = [];
		const judge: ConsistencyJudge = {
			modelId: "test/judge",
			async judge(kind, _context, line) {
				calls.push(kind);
				return !line.includes("всё равно");
			},
		};
		const r = await scoreConsistency(makePersona(), QUALITY_SCRIPT, replies, judge);
		expect(r.promptToLine).toMatchObject({ k: 49, n: 50 });
		expect(r.lineToLine).toMatchObject({ k: 48, n: 49 });
		expect(r.qa).toMatchObject({ k: 2, n: 3 });
		expect(r.failures.map(f => f.turn)).toEqual([24, 24, 24]);
		expect(calls.filter(k => k === "qa")).toHaveLength(3);
	});
});

describe("blinded human-likeness sheet", () => {
	it("mixes persona and human lines under opaque ids and keeps the key separate", () => {
		const sheet = buildHumanLikenessSheet(
			[
				{ personaId: "anna", text: "Сначала замер." },
				{ personaId: "anna", text: "Нет, 88% — много." },
			],
			["Дим, спасибо, выручил!", "Ок, во вторник."],
			3,
		);
		expect(sheet.key).toHaveLength(4);
		expect(sheet.key.filter(k => k.source === "human")).toHaveLength(2);
		expect(sheet.markdown).not.toMatch(/anna|persona|human/);
		for (const k of sheet.key) expect(sheet.markdown).toContain(`| ${k.id} |`);
	});
});

describe("independent say classifier output schema", () => {
	it("maps 1-based options, undetermined and none; rejects out-of-range output", () => {
		expect(parseClassifierOutput('{"label":"option","option":2}', 3)).toBe(1);
		expect(parseClassifierOutput('Ответ: {"label": "undetermined"}', 3)).toBe("undetermined");
		expect(parseClassifierOutput('{"label":"none"}', 3)).toBe("none");
		expect(() => parseClassifierOutput('{"label":"option","option":4}', 3)).toThrow(/out of schema/);
		expect(() => parseClassifierOutput("no json", 3)).toThrow(/no JSON/);
	});
});
