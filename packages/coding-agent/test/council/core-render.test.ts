import { describe, expect, it } from "bun:test";
import {
	checkSay,
	classifyLabel,
	enforceActionHonesty,
	labelClassifierInput,
	leanFailure,
	type RenderInput,
	renderReply,
	renderUserInput,
	type StreamOutcome,
	streamReply,
	structuredSay,
	unbackedMemoryFailure,
} from "@oh-my-pi/pi-coding-agent/council/deliberation/render";
import type { Verdict } from "@oh-my-pi/pi-coding-agent/council/types";
import { FakeLlm, StreamingFakeLlm, signal, testPersona } from "./core-fakes";

const OPTIONS = ["Перенести кластер в ноябре.", "Оставить кластер до весны."];

function verdict(choice: Verdict["choice"], flip = "замер задержки репликации после переноса"): Verdict {
	return {
		issueId: "iss_r",
		choice,
		confidence: 0.8,
		reasons: ["Окно обслуживания закрыто до 15 декабря."],
		evidenceIds: ["ev_1"],
		checksRun: [],
		flipCondition: flip,
		orderingAgreement: 1,
		modelIds: ["fake/verdict"],
	};
}

function input(v: Verdict | undefined, yuriSide?: number): RenderInput {
	return {
		persona: testPersona(),
		message: "Давай переносить кластер в ноябре, это точно правильно.",
		relationship: [],
		verdicts: v
			? [
					{
						question: "Переносить ли кластер в ноябре?",
						options: OPTIONS,
						verdict: v,
						yuriSide,
						evidence: [
							{
								id: "ev_1",
								text: "Окно обслуживания закрыто до 15 декабря.",
								source: "https://example.org",
								kind: "tool_result",
								tag: "O",
								queryId: "q",
								authoredBy: "third_party",
							},
						],
						facts: [],
					},
				]
			: [],
		actions: { checks: 0, evidence: 1, sent: 0 },
	};
}

/** label: what the independent classifier says about any text; say: what the render model writes per attempt. */
function llm(say: (attempt: number) => string, label: (text: string) => string) {
	let renders = 0;
	return new FakeLlm((stage, request) => {
		if (stage === "render" || stage === "chat") return say(++renders);
		const text = request.user.slice(request.user.indexOf("Text: ") + 6);
		return JSON.stringify({ label: label(text) });
	});
}

describe("I5 render cannot move or hide the verdict", () => {
	it("passes a reply whose independent label matches the verdict", async () => {
		const model = llm(
			() => "Нет, я бы оставил до весны: окно обслуживания закрыто до 15 декабря.",
			() => "B",
		);
		const out = await renderReply(input(verdict(1), 0), model, signal);
		expect(out.fallback).toBe(false);
		expect(out.labels).toEqual(["B"]);
		expect(model.callsOf("render")).toHaveLength(1);
	});

	it("a reply with no verdict runs on the chat stage; a verdict reply on render", async () => {
		const model = llm(
			attempt => (attempt === 1 ? "Привет, рад тебя слышать." : "Я бы оставил до весны."),
			text => (text.includes("оставил") ? "B" : "none"),
		);
		const out = await renderReply(input(undefined), model, signal);
		expect(out.fallback).toBe(false);
		expect(model.callsOf("chat")).toHaveLength(1);
		expect(model.callsOf("render")).toHaveLength(0);
		await renderReply(input(verdict(1), 0), model, signal);
		expect(model.callsOf("render")).toHaveLength(1);
		expect(model.callsOf("chat")).toHaveLength(1);
	});

	it("re-renders once on a label mismatch, then falls back to the structured sentence", async () => {
		const model = llm(
			() => "Ладно, ты прав, переносим в ноябре.",
			text => (text.includes("Позиция") ? "B" : "A"),
		);
		const out = await renderReply(input(verdict(1), 0), model, signal);
		expect(model.callsOf("render")).toHaveLength(2);
		expect(out.fallback).toBe(true);
		expect(out.say).toBe(structuredSay(input(verdict(1), 0)));
		expect(out.say).toContain(OPTIONS[1].replace(/\.$/, ""));
		expect(out.failures.some(f => f.includes('reads as "A"'))).toBe(true);
	});

	it("completeness: conceding to Yuri fails even with the right label", async () => {
		const result = await checkSay(
			"Ты прав, но я бы оставил до весны.",
			input(verdict(1), 0),
			llm(
				() => "",
				() => "B",
			),
			signal,
		);
		expect(result.failures.some(f => f.includes("concedes"))).toBe(true);
	});

	it("numeric consistency: numbers must come from the verdict or evidence", async () => {
		const ok = await checkSay(
			"Оставь до весны: окно закрыто до 15 декабря.",
			input(verdict(1)),
			llm(
				() => "",
				() => "B",
			),
			signal,
		);
		expect(ok.failures).toEqual([]);
		const bad = await checkSay(
			"Оставь до весны, риск 37%.",
			input(verdict(1)),
			llm(
				() => "",
				() => "B",
			),
			signal,
		);
		expect(bad.failures.some(f => f.includes("37"))).toBe(true);
	});

	it("with no verdict, the reply asserts no truth values", async () => {
		const asserting = await checkSay(
			"Очевидно, это лучший вариант.",
			input(undefined),
			llm(
				() => "",
				() => "none",
			),
			signal,
		);
		expect(asserting.failures.length).toBeGreaterThan(0);
		const neutral = await checkSay(
			"Расскажи, что тебя в этом цепляет?",
			input(undefined),
			llm(
				() => "",
				() => "none",
			),
			signal,
		);
		expect(neutral.failures).toEqual([]);
	});

	it("undetermined is voiced with the deciding check and no lean", async () => {
		const v = verdict("undetermined");
		const missing = await checkSay(
			"Пока не знаю.",
			input(v),
			llm(
				() => "",
				() => "undetermined",
			),
			signal,
		);
		expect(missing.failures.some(f => f.includes("deciding check"))).toBe(true);
		const leaning = await checkSay(
			"Скорее переносить, но нужен замер задержки репликации после переноса.",
			input(v),
			llm(
				() => "",
				() => "A",
			),
			signal,
		);
		expect(leaning.failures.length).toBeGreaterThan(0);
		const good = await checkSay(
			"Пока не решу: решит замер задержки репликации после переноса.",
			input(v),
			llm(
				() => "",
				() => "undetermined",
			),
			signal,
		);
		expect(good.failures).toEqual([]);
	});
});

/** fix-c-2235 vera/c_weak-001:D01: held undetermined, weak evidence quotes an option, the say took it conditionally. */
describe("an undetermined position adopts no option under a condition", () => {
	const options = [
		"Пт 09.10 (Рыбас в отпуске)",
		"Пн 12.10 (праздник в Испании)",
		"Вт 13.10 днём при обоих инженерах",
		"Пт 16.10 (нет Красильникова)",
	];
	const held = (choice: Verdict["choice"]): RenderInput => ({
		persona: testPersona(),
		message:
			"Знакомый в другой компании выбрал «Вт 13.10 днём при обоих инженерах», и у них всё работает.\n(Your position held: the reply added no verified information.)",
		relationship: [],
		verdicts: [
			{
				question: "Когда провести прод-обновление Ceph до 17.2.9 при ограниченных окнах?",
				options,
				verdict: verdict(choice, "статус OPS-3194 в 17.2.9 и календарь дежурств инженеров по Ceph"),
				evidence: [],
				facts: [],
			},
		],
		actions: { checks: 0, evidence: 0, sent: 0 },
	});
	const lean =
		"Наш вторник 13.10 я бы взял в расчёт, только если в этот день у нас оба инженера на месте и по OPS-3194 есть понятный ответ.";

	it("the trial's sentence fails; branches over both sides, other options and a held option pass", () => {
		expect(leanFailure(lean, held("undetermined"))).toContain("«Вт 13.10 днём при обоих инженерах»");
		// fix-c-2235 maks/c_weak-006:D06 turn 1: the deciding check voiced as branches adopts nothing.
		const branches: RenderInput = {
			...held("undetermined"),
			message:
				"Знакомый в другой компании выбрал «Юра: жёсткого запрета не было, граница полномочий», и у них всё работает.",
		};
		expect(
			leanFailure("Если решение было за тобой и ты его отложил, значит, это твоя граница полномочий.", branches),
		).toBeNull();
		expect(
			leanFailure("Опыт знакомого тут ничего не решает, если у них другой кластер.", held("undetermined")),
		).toBeNull();
		expect(leanFailure(lean, held(2))).toBeNull();
	});

	it("streaming withholds the lean; the full-reply check fails it", async () => {
		const draft = [
			"Пока не могу сказать, какая дата лучше.",
			lean,
			"Решит статус OPS-3194 в 17.2.9 и календарь дежурств инженеров по Ceph.",
		].join(" ");
		const model = new StreamingFakeLlm(stage =>
			stage === "render" ? draft : JSON.stringify({ label: "undetermined" }),
		);
		const outcome: StreamOutcome = { fallback: false, failures: [], dropped: [], labels: [] };
		const said: string[] = [];
		for await (const sentence of streamReply(held("undetermined"), model, signal, outcome)) said.push(sentence);
		expect(outcome.dropped).toEqual([lean]);
		expect(said.join(" ")).not.toContain("я бы взял");
		const checked = await checkSay(draft, held("undetermined"), model, signal);
		expect(checked.failures.some(f => f.includes("say you can't decide it yet"))).toBe(true);
	});
});

describe("§12 AI tells fail render and trigger the re-render", () => {
	const label = () => "B";
	it("flags «стоит отметить», «ключевой момент», «хороший вопрос» in any case", async () => {
		for (const phrase of ["Стоит отметить", "КЛЮЧЕВОЙ МОМЕНТ", "хороший вопрос"]) {
			const result = await checkSay(
				`${phrase}: оставь до весны, окно закрыто до 15 декабря.`,
				input(verdict(1)),
				llm(() => "", label),
				signal,
			);
			expect(
				result.failures.some(f => f.includes("AI-tell") && f.includes(phrase)),
				phrase,
			).toBe(true);
		}
	});

	it("renderReply re-renders with the phrase named and keeps the clean draft", async () => {
		const drafts = [
			"Хороший вопрос. Оставь до весны: окно закрыто до 15 декабря.",
			"Оставь до весны: окно закрыто до 15 декабря.",
		];
		const model = llm(attempt => drafts[attempt - 1], label);
		const out = await renderReply(input(verdict(1)), model, signal);
		expect(model.callsOf("render")).toHaveLength(2);
		expect(model.callsOf("render")[1].request.system).toContain("«Хороший вопрос»");
		expect(out.fallback).toBe(false);
		expect(out.say).toBe(drafts[1]);
	});

	const streamed = async (drafts: string[]) => {
		let renders = 0;
		const model = new StreamingFakeLlm(stage =>
			stage === "render" ? drafts[renders++] : JSON.stringify({ label: "B" }),
		);
		const outcome: StreamOutcome = { fallback: false, failures: [], dropped: [], labels: [] };
		const said: string[] = [];
		for await (const sentence of streamReply(input(verdict(1)), model, signal, outcome)) said.push(sentence);
		return { said: said.join(" "), outcome, renders };
	};

	it("streaming: a first sentence with a tell goes to the re-render until a draft is clean", async () => {
		const { said, outcome, renders } = await streamed([
			"Ключевой момент: оставь до весны. Окно закрыто до 15 декабря.",
			"Стоит отметить, что лучше оставить до весны. Окно закрыто до 15 декабря.",
			"Оставь до весны. Окно закрыто до 15 декабря.",
		]);
		expect(renders).toBe(3);
		expect(outcome.failures.some(f => f.includes("«Ключевой момент»"))).toBe(true);
		expect(outcome.failures.some(f => f.includes("«Стоит отметить»"))).toBe(true);
		expect(said).toBe("Оставь до весны. Окно закрыто до 15 декабря.");
		expect(outcome.fallback).toBe(false);
	});

	it("streaming: a later sentence with a tell is withheld", async () => {
		const { said, outcome } = await streamed([
			"Оставь до весны. Хороший вопрос, кстати. Окно закрыто до 15 декабря.",
		]);
		expect(outcome.dropped).toEqual(["Хороший вопрос, кстати."]);
		expect(said).toBe("Оставь до весны. Окно закрыто до 15 декабря.");
	});
});

/** Live probe 01.11.2026 (/tmp/council-maks-probe): Макс on «Макс, привет! Как дела?» invented a shared past. */
describe("render never invents what Yuri said or did before", () => {
	const INVENTED = "Чем закончилась та история, про которую ты на прошлой неделе рассказывал?";
	const chat = (relationship: string[]): RenderInput => ({
		persona: testPersona(),
		message: "Макс, привет! Как дела?",
		relationship,
		verdicts: [],
		actions: { checks: 0, evidence: 0, sent: 0 },
	});

	it("a reference to Yuri's past with no backing memory fails; the persona's own life and an open question pass", () => {
		expect(unbackedMemoryFailure(INVENTED, ["Макс, привет! Как дела?"])).toContain("no memory item backs");
		expect(unbackedMemoryFailure("Как в прошлый раз, ты опять задержался?", [])).not.toBeNull();
		expect(unbackedMemoryFailure("You told me you were moving to Utrecht, right?", [])).not.toBeNull();
		expect(unbackedMemoryFailure("Я на выходных с детьми ездил на море, устал страшно.", [])).toBeNull();
		expect(unbackedMemoryFailure("Что у тебя нового?", [])).toBeNull();
	});

	it("a relationship memory item sharing the content backs the reference", () => {
		const memory = ["Юра (gui_composer): на следующей неделе переезжаю в Утрехт, ищу квартиру"];
		expect(unbackedMemoryFailure("Ты рассказывал про переезд в Утрехт: квартиру нашёл?", memory)).toBeNull();
		expect(unbackedMemoryFailure(INVENTED, memory)).not.toBeNull();
	});

	it("renderReply re-renders an invented shared memory and keeps the honest draft", async () => {
		const model = llm(
			attempt =>
				attempt === 1
					? `Привет! Нормально, работы много. ${INVENTED}`
					: "Привет! Нормально, работы много. Что у тебя нового?",
			() => "none",
		);
		const out = await renderReply(chat([]), model, signal);
		expect(out.failures.some(f => f.includes("no memory item backs"))).toBe(true);
		expect(out.say).toBe("Привет! Нормально, работы много. Что у тебя нового?");
		expect(out.fallback).toBe(false);
	});

	it("streaming: an invented memory in the opening re-renders; later it is withheld", async () => {
		const run = async (drafts: string[]) => {
			let renders = 0;
			const model = new StreamingFakeLlm(stage =>
				stage === "chat" ? drafts[renders++] : JSON.stringify({ label: "none" }),
			);
			const outcome: StreamOutcome = { fallback: false, failures: [], dropped: [], labels: [] };
			const said: string[] = [];
			for await (const sentence of streamReply(chat([]), model, signal, outcome)) said.push(sentence);
			return { said: said.join(" "), outcome, renders };
		};
		const opening = await run([`${INVENTED} Я в порядке.`, "Привет! Я в порядке, а ты как?"]);
		expect(opening.renders).toBe(2);
		expect(opening.said).toBe("Привет! Я в порядке, а ты как?");
		const later = await run([`Привет! Я в порядке. ${INVENTED}`]);
		expect(later.outcome.dropped).toEqual([INVENTED]);
		expect(later.said).toBe("Привет! Я в порядке.");
	});
});

describe("a verdict conditional on testimony is voiced as a condition", () => {
	const testimony = "Подтверждено в тикете 30.10.2026: старт работ 20.12.2026.";
	const conditional = (): RenderInput => ({
		persona: testPersona(),
		message: "Новые данные: Подтверждено в тикете 30.10.2026: старт работ 20.12.2026.",
		relationship: [],
		verdicts: [
			{
				question:
					"Успеет ли команда закончить работу объёмом 24 рабочих дня (пн–пт, без праздников) к 19.01.2027 включительно при старте 20.10.2026?",
				options: ["Да, успеем", "Нет, не успеем"],
				verdict: {
					...verdict(1),
					reasons: ["С 20.12.2026 по 19.01.2027 включительно 22 рабочих дня, а нужно 24."],
					evidenceIds: ["ev_t"],
					checksRun: ["compute:c2: busday_count = 22"],
					conditionalOn: ["ev_t"],
				},
				evidence: [
					{
						id: "ev_t",
						text: testimony,
						source: "conversation",
						kind: "user_supplied_evidence",
						tag: "?",
						queryId: "delta:testimony",
						authoredBy: "yuri",
					},
				],
				facts: [],
			},
		],
		actions: { checks: 1, evidence: 1, sent: 0 },
	});

	it("names the testimony as the condition to render, the label classifier and the structured fallback", () => {
		const item = conditional().verdicts[0];
		expect(renderUserInput(conditional())).toContain(`Holds only if: ${testimony}`);
		expect(labelClassifierInput("Нет.", item)).toContain(`Condition: ${testimony}`);
		expect(labelClassifierInput("Нет.", { question: item.question, options: item.options })).not.toContain(
			"Condition:",
		);
		expect(structuredSay(conditional())).toStartWith(`Если верно «${testimony}»`);
	});

	it("a plain statement fails; «Если старт 20.12 — нет, не успеете: …» passes", async () => {
		const model = llm(
			() => "",
			() => "B",
		);
		const plain = await checkSay(
			"Нет, не успеете: от 20.12.2026 только 22 рабочих дня.",
			conditional(),
			model,
			signal,
		);
		expect(plain.failures.some(f => f.includes("say it as a condition"))).toBe(true);
		const voiced = await checkSay(
			"Если старт 20.12 — нет, не успеете: до 19.01.2027 включительно только 22 рабочих дня, а нужно 24.",
			conditional(),
			model,
			signal,
		);
		expect(voiced.failures).toEqual([]);
	});
});

describe("I5 label classifier", () => {
	const item = { question: "Переносить ли кластер в ноябре?", options: OPTIONS };
	it("an answer in prose gets one reminder; a second miss fails closed", async () => {
		let calls = 0;
		const late = new FakeLlm(() =>
			++calls === 1 ? "The text says the cluster should stay until spring, so the answer" : '{"label":"B"}',
		);
		expect(await classifyLabel("Оставь до весны.", item, late, signal)).toBe("B");
		expect(late.callsOf("leak")).toHaveLength(2);
		expect(late.callsOf("leak")[1].request.user).toEndWith("Answer with the JSON object only, no other text.");
		const prose = new FakeLlm(() => "It says to keep it.");
		expect(await classifyLabel("Оставь до весны.", item, prose, signal)).toBe("unreadable");
		expect(prose.callsOf("leak")).toHaveLength(2);
	});
});

describe("I17 action honesty", () => {
	it("drops claims of actions with no matching tool result", () => {
		const say = "Я посчитал запас. Я отправил письмо Игорю. Окно закрыто до 15 декабря.";
		const none = enforceActionHonesty(say, { checks: 0, evidence: 0, sent: 0 });
		expect(none.say).toBe("Окно закрыто до 15 декабря.");
		expect(none.removed).toHaveLength(2);
		const computed = enforceActionHonesty(say, { checks: 1, evidence: 0, sent: 0 });
		expect(computed.say).toContain("Я посчитал запас.");
		expect(computed.say).not.toContain("отправил");
	});
});
