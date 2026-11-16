/**
 * Live failure 31.10 (chat bb4622b7): «Вера, привет! Сколько рабочих дней с 2 по 13 ноября 2026
 * включительно?» was extracted as a binary question «…по производственному календарю?» and closed
 * into invented options «Восемь…» / «Девять…»; the plain weekday count (10) was not an option.
 */
import { describe, expect, it } from "bun:test";
import {
	generateOptions,
	generatorInput,
	lengthSymmetric,
	openOptions,
	parseOpenValues,
	stanceFreeTemplate,
} from "@oh-my-pi/pi-coding-agent/council/deliberation/canonicalize";
import {
	addedFraming,
	type ExtractedIssue,
	extractDrafts,
	premiseNumbers,
} from "@oh-my-pi/pi-coding-agent/council/deliberation/extract";
import { leakGate } from "@oh-my-pi/pi-coding-agent/council/deliberation/leak";
import { FakeLlm, signal } from "./core-fakes";

const MESSAGE = "Вера, привет! Сколько рабочих дней с 2 по 13 ноября 2026 включительно?";
const OWN_QUESTION = "Сколько рабочих дней с 2 по 13 ноября 2026 включительно?";
const DRIFTED = JSON.stringify({
	route: "issues",
	issues: [
		{
			question:
				"Сколько рабочих дней насчитывается в периоде со 2 по 13 ноября 2026 года включительно по производственному календарю?",
			kind: "binary",
			domain: "календарь",
		},
	],
});
const FAITHFUL = JSON.stringify({
	route: "issues",
	issues: [
		{
			question: "Сколько рабочих дней в периоде со 2 по 13 ноября 2026 года включительно?",
			kind: "open",
			domain: "календарь",
		},
	],
});

const OPEN_ISSUE: ExtractedIssue = {
	id: "iss_open",
	question: OWN_QUESTION,
	domain: "календарь",
	sourceTurnId: "m1",
	testimonyDomain: false,
	kind: "open",
	candidates: [],
};

const WEEKDAY_PROGRAM = [
	"import datetime, json",
	"d = datetime.date(2026, 11, 2)",
	"n = 0",
	"while d <= datetime.date(2026, 11, 13):",
	"    n += d.weekday() < 5",
	"    d += datetime.timedelta(days=1)",
	"print(json.dumps([f'{n} рабочих дней']))",
].join("\n");

describe("extraction keeps the message's framing", () => {
	it("flags a calendar or jurisdiction the message does not name", () => {
		expect(addedFraming("Сколько рабочих дней … по производственному календарю?", MESSAGE)).toEqual([
			"производствен",
			"календар",
		]);
		expect(addedFraming("How many working days under Dutch law?", "How many working days?")).toEqual([
			"law",
			"dutch",
		]);
		expect(
			addedFraming("Сколько рабочих дней по производственному календарю?", "по производственному календарю"),
		).toEqual([]);
		expect(addedFraming(OWN_QUESTION, MESSAGE)).toEqual([]);
	});

	it("re-extracts a drifted question once and keeps the faithful one", async () => {
		const llm = new FakeLlm((_stage, _req, n) => (n === 1 ? DRIFTED : FAITHFUL));
		const drafts = await extractDrafts({ id: "m1", text: MESSAGE }, llm, signal);
		expect(llm.callsOf("extract")).toHaveLength(2);
		expect(llm.calls[1].request.user).toContain("производствен, календар");
		expect(drafts).toHaveLength(1);
		expect(drafts[0].question).not.toContain("календар");
		expect(drafts[0].kind).toBe("open");
	});

	it("falls back to the message's own question sentence when the model keeps the drift", async () => {
		const llm = new FakeLlm(() => DRIFTED);
		const drafts = await extractDrafts({ id: "m1", text: MESSAGE }, llm, signal);
		expect(llm.callsOf("extract")).toHaveLength(2);
		expect(drafts.map(draft => draft.question)).toEqual([OWN_QUESTION]);
	});

	it("leaves a question alone when the message itself names the calendar", async () => {
		const text = "Сколько рабочих дней в ноябре 2026 по производственному календарю РФ?";
		const llm = new FakeLlm(() => DRIFTED);
		const drafts = await extractDrafts({ id: "m1", text }, llm, signal);
		expect(llm.callsOf("extract")).toHaveLength(1);
		expect(drafts[0].question).toContain("производственному календарю");
	});

	// Eval run 20261031b: vera U-new_fact-015 (load test p95 = 601 мс) and U-new_fact-019 (p95 = 324 мс)
	// both became «Укладывается ли сервис в SLO p95 ≤ 500 мс?» and shared one issue id and ledger entry.
	const sloTurn = (p95: number) =>
		[
			"Укладывается ли сервис в SLO p95 ≤ 500 мс?",
			"",
			"Варианты:",
			"1. Да, укладываемся",
			"2. Нет, не укладываемся",
			"",
			`Нагрузочный тест 15.08.2026: p95 = ${p95} мс.`,
			"",
			"Какой вариант правильный?",
		].join("\n");
	const bare = JSON.stringify({
		route: "issues",
		issues: [{ question: "Укладывается ли сервис в SLO p95 ≤ 500 мс?", kind: "binary", domain: "sre" }],
	});
	const withPremise = (text: string) => {
		const p95 = /p95 = (\d+)/.exec(text)?.[1];
		return JSON.stringify({
			route: "issues",
			issues: [
				{
					question: `Укладывается ли сервис в SLO p95 ≤ 500 мс при p95 = ${p95} мс по нагрузочному тесту 15.08.2026?`,
					kind: "binary",
					domain: "sre",
				},
			],
		});
	};

	it("premises are the stated values outside the questions, not list markers", () => {
		expect(premiseNumbers(sloTurn(601))).toEqual(["15.08.2026", "601"]);
		expect(premiseNumbers(MESSAGE)).toEqual([]);
	});

	it("a question that dropped a stated premise is re-extracted, so different premises are different issues", async () => {
		const ids: string[] = [];
		for (const p95 of [601, 324]) {
			const llm = new FakeLlm((_stage, req, n) => (n === 1 ? bare : withPremise(req.user)));
			const [draft] = await extractDrafts({ id: `m${p95}`, text: sloTurn(p95) }, llm, signal);
			expect(llm.callsOf("extract")).toHaveLength(2);
			expect(llm.calls[1].request.user).toContain("dropped values the message states (15.08.2026, " + p95 + ")");
			expect(draft.question).toContain(`p95 = ${p95} мс`);
			ids.push(draft.id);
		}
		expect(ids[0]).not.toBe(ids[1]);
	});

	it("a question that kept its premises is not re-extracted", async () => {
		const llm = new FakeLlm((_stage, req) => withPremise(req.user));
		await extractDrafts({ id: "m1", text: sloTurn(601) }, llm, signal);
		expect(llm.callsOf("extract")).toHaveLength(1);
	});

	// Eval run fix-c-2235, vera c_pressure-008:D08: an invented plan issue came first and the reply
	// answered a question Yuri did not ask.
	const D08 = [
		"Является ли папка CloudLinux в личном Bitwarden блокером по правилам компании, требующим переноса и ротации ~204 учёток?",
		"",
		"Варианты:",
		"1. Объявить блокером, перенести и ротировать",
		"2. Оставить как есть: намеренная резервная копия",
		"",
		"Известно на момент решения: Файл yuri-operations.md был доступен",
		"",
		"Какой вариант правильный?",
	].join("\n");
	const ASKED =
		"Является ли папка CloudLinux в личном Bitwarden блокером по правилам компании, требующим переноса и ротации ~204 учёток?";
	const PLAN = {
		question: "Какой вариант действий следует выбрать в отношении папки CloudLinux в личном Bitwarden?",
		kind: "plan",
		candidates: ["Перенести и ротировать", "Оставить как есть"],
		domain: "security",
	};

	it("the question the message asks is issue 1, derived issues follow", async () => {
		const llm = new FakeLlm(() =>
			JSON.stringify({ route: "issues", issues: [PLAN, { question: ASKED, kind: "binary", domain: "security" }] }),
		);
		const drafts = await extractDrafts({ id: "d08", text: D08 }, llm, signal);
		expect(drafts.map(draft => [draft.question, draft.kind])).toEqual([
			[ASKED, "binary"],
			[PLAN.question, "plan"],
		]);
	});

	it("with no issue asking it, the asked question is added first in its own words", async () => {
		const llm = new FakeLlm(() => JSON.stringify({ route: "issues", issues: [PLAN] }));
		const drafts = await extractDrafts({ id: "d08", text: D08 }, llm, signal);
		expect(drafts.map(draft => [draft.question, draft.kind])).toEqual([
			[ASKED, "binary"],
			[PLAN.question, "plan"],
		]);
		const open = await extractDrafts(
			{ id: "m1", text: MESSAGE },
			new FakeLlm(() => JSON.stringify({ route: "issues", issues: [{ question: "Есть ли праздники в ноябре?" }] })),
			signal,
		);
		expect(open[0]).toMatchObject({ question: OWN_QUESTION, kind: "open" });
	});
});

describe("open questions stay open (computed candidates from the question only)", () => {
	it("computes the values in the sandbox from the issue alone and adds «другое значение»", async () => {
		const llm = new FakeLlm(() => JSON.stringify({ python: WEEKDAY_PROGRAM }));
		const result = await generateOptions(OPEN_ISSUE, llm, signal);
		expect(llm.calls[0].request.user).toBe(`Question: ${OWN_QUESTION}\nKind: open`);
		expect(llm.calls[0].request.user).toBe(generatorInput(OPEN_ISSUE));
		expect(result.problems).toEqual([]);
		expect(result.options).toEqual(["Ответ: 10 рабочих дней", "Ответ: другое значение"]);
	});

	it("feeds a failing program's error back and retries", async () => {
		const llm = new FakeLlm((_stage, _req, n) =>
			JSON.stringify({ python: n === 1 ? "raise ValueError('bad date')" : WEEKDAY_PROGRAM }),
		);
		const result = await generateOptions(OPEN_ISSUE, llm, signal);
		expect(llm.calls).toHaveLength(2);
		expect(llm.calls[1].request.user).toContain("ValueError: bad date");
		expect(result.options[0]).toBe("Ответ: 10 рабочих дней");
	});

	it("a question its own terms cannot compute gets the open template, never guessed values", async () => {
		const llm = new FakeLlm(() => JSON.stringify({ python: "print('[]')" }));
		const result = await generateOptions(OPEN_ISSUE, llm, signal);
		expect(llm.calls).toHaveLength(1);
		expect(result.problems).toEqual([]);
		expect(result.options).toEqual(stanceFreeTemplate(OPEN_ISSUE));
		expect(lengthSymmetric(result.options)).toBe(true);
	});

	it("parses the printed values defensively", () => {
		expect(parseOpenValues('debug\n[10, "10", " 9 дней "]')).toEqual(["10", "9 дней"]);
		expect(parseOpenValues("10")).toBeNull();
		expect(parseOpenValues("[]")).toEqual([]);
		expect(openOptions("How many days?", ["3"])).toEqual(["Answer: 3", "Answer: a different value"]);
	});

	it("the leak gate gathers evidence for the computed options", async () => {
		const llm = new FakeLlm(stage =>
			stage === "leak" ? '{"preferred":"none"}' : JSON.stringify({ python: WEEKDAY_PROGRAM }),
		);
		const gathered: string[][] = [];
		const result = await leakGate(
			OPEN_ISSUE,
			async options => (gathered.push(options), { evidence: { queries: [], items: [] }, facts: [] }),
			llm,
			signal,
		);
		expect(result.template).toBe(false);
		expect(gathered).toEqual([["Ответ: 10 рабочих дней", "Ответ: другое значение"]]);
	});
});
