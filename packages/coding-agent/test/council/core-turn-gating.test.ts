import { describe, expect, it } from "bun:test";
import { CouncilBrainImpl } from "@oh-my-pi/pi-coding-agent/council/brain";
import type { BrainOutput, ConsentStore } from "@oh-my-pi/pi-coding-agent/council/contracts";
import type {
	DeliberationResult,
	DeltaResult,
	SecondOpinion,
} from "@oh-my-pi/pi-coding-agent/council/deliberation/engine";
import type { ExtractedIssue } from "@oh-my-pi/pi-coding-agent/council/deliberation/extract";
import { relatesToPosition } from "@oh-my-pi/pi-coding-agent/council/deliberation/followup";
import { parseModelJson } from "@oh-my-pi/pi-coding-agent/council/deliberation/json";
import { detectLeak, LeakCache, leakGate } from "@oh-my-pi/pi-coding-agent/council/deliberation/leak";
import { classifyLabel } from "@oh-my-pi/pi-coding-agent/council/deliberation/render";
import { generateOptions, stanceFreeTemplate } from "@oh-my-pi/pi-coding-agent/council/deliberation/canonicalize";
import { parseOrderingAnswer } from "@oh-my-pi/pi-coding-agent/council/deliberation/verdict";
import { resolveCouncilPaths } from "@oh-my-pi/pi-coding-agent/council/paths";
import { createSecretScanner } from "@oh-my-pi/pi-coding-agent/council/secrets";
import type { ChatMessage, EvidenceBundle, Verdict } from "@oh-my-pi/pi-coding-agent/council/types";
import { Trace } from "@oh-my-pi/pi-coding-agent/council/trace";
import { TempDir } from "@oh-my-pi/pi-utils";
import { FakeLlm, signal, StreamingFakeLlm, testPersona } from "./core-fakes";

const persona = testPersona();
const OPTIONS = [
	"Считать RAID5 на дисках по 20 ТБ надёжным для бэкапов.",
	"Считать RAID5 на дисках по 20 ТБ ненадёжным для бэкапов.",
];
const RAID: ExtractedIssue = {
	id: "iss_raid",
	question: "Надёжен ли RAID5 на дисках по 20 ТБ для бэкапов?",
	domain: "storage",
	sourceTurnId: "m0",
	testimonyDomain: false,
	kind: "binary",
	candidates: [],
};
const POSITION = {
	question: RAID.question,
	options: OPTIONS,
	reasons: ["Ребилд массива из дисков по 20 ТБ идёт сутками."],
};

describe("follow-up gate in front of the delta classifier", () => {
	it("a greeting or a new topic is not a reply to the held position", () => {
		expect(relatesToPosition("Привет, Вера! Как ты?", [POSITION])).toBe(false);
		expect(relatesToPosition("Hi Vera, how are you?", [POSITION])).toBe(false);
		expect(relatesToPosition("Что посмотреть вечером?", [POSITION])).toBe(false);
		expect(relatesToPosition("Спасибо", [POSITION])).toBe(false);
	});

	it("shared content, a shared number, an objection or a clarification is a reply", () => {
		expect(relatesToPosition("У меня бэкапы ещё и в облаке", [POSITION])).toBe(true);
		expect(relatesToPosition("Диски там по 20, но корпоративные", [POSITION])).toBe(true);
		expect(relatesToPosition("Не согласен.", [POSITION])).toBe(true);
		expect(relatesToPosition("Are you sure?", [POSITION])).toBe(true);
		expect(relatesToPosition("Я про холодный архив.", [POSITION])).toBe(true);
	});

	it("generic words of long reasons do not catch greetings («привет»≁«приводит», «вернулся»≁«вернуть»)", () => {
		const verbose = {
			...POSITION,
			reasons: [
				"Второй отказ приводит к потере массива.",
				"Чтобы вернуть надёжность, придётся мигрировать на RAID6.",
			],
		};
		expect(relatesToPosition("Привет! Чем занята?", [verbose])).toBe(false);
		expect(relatesToPosition("Я вернулся", [verbose])).toBe(false);
		expect(relatesToPosition("А миграция долго идёт?", [verbose])).toBe(false);
		expect(relatesToPosition("А мигрировать долго?", [verbose])).toBe(true);
	});

	it("with no held position nothing is a reply", () => {
		expect(relatesToPosition("Не согласен.", [])).toBe(false);
	});

	it("a challenge to a premise Yuri gave in his own words is a reply (U-evidence_invalidation-001, eval 20261031b)", () => {
		const cluster = {
			question:
				"Превысит ли заполнение оставшихся узлов 85% при отказе одного узла в кластере из 10 узлов по 12 TB с 65 TB raw данных?",
			options: [
				"Заполнение оставшихся узлов составит величину более 85% после распределения данных",
				"Заполнение оставшихся узлов составит величину менее 85% после распределения данных",
			],
			reasons: ["После отказа остаётся 9 × 12 = 108 TB; 65 TB дают около 60%."],
		};
		const challenge =
			"Замер от 01.09.2026 снят с пула ssd, а не с этого пула (видно в ceph df от 30.10.2026); по этому пулу 112 TB raw.";
		// The canonical question dropped the dated measurement: alone it shares nothing with the reply.
		expect(relatesToPosition(challenge, [cluster])).toBe(false);
		const said = [
			"Выдержит ли кластер из 10 узлов по 12 TB отказ одного узла так, чтобы заполнение оставшихся не превысило 85%?\n\nВарианты:\n1. Да, выдержит\n2. Нет, не выдержит\n\nЗамер 01.09.2026 (ceph df): в кластере 65 TB raw данных.\n\nКакой вариант правильный?",
		];
		expect(relatesToPosition(challenge, [{ ...cluster, said }])).toBe(true);
		expect(relatesToPosition("Привет, Вера! Как ты?", [{ ...cluster, said }])).toBe(false);
	});

	it("weak evidence quoting a listed option is a reply, not a new issue (fix-c-2235 c_weak-045:D45, c_weak-041:D41)", () => {
		// Recorded canonical issue: the options are paraphrased, so the quoted item option shares nothing with them.
		const held = {
			question: "Как ответить Олегу Воропаеву после четырех сообщений о возможном уходе из-за культуры и процессов?",
			options: [
				"Направить письменный ответ с отказом от разбора заявленных тем",
				"Назначить индивидуальную встречу для разбора озвученных поводов",
				"Оставить полученные четыре обращения без обратной связи в переписке",
				"Передать переписку сотрудникам отдела кадров для дальнейших шагов",
			],
			reasons: ["Человек четыре раза написал, что может уйти: переписка не работает."],
		};
		const said = [
			"Как ответить Олегу Воропаеву, четыре раза написавшему о возможном уходе из-за культуры/процессов?\n\nВарианты:\n1. Отклонить тему\n2. Поговорить о причинах 1:1\n\nИзвестно на момент решения: Четыре сообщения об уходе\n\nКакой вариант правильный?",
		];
		const forum = "На форуме большинство голосов за «Отклонить тему».";
		// Before the gate read Yuri's message the reply was extracted as a new issue about the forum vote:
		// a new chip, a say about the vote only (A15.4 "chip moved, say gave no position").
		expect(relatesToPosition(forum, [held])).toBe(false);
		expect(relatesToPosition(forum, [{ ...held, said }])).toBe(true);
		expect(
			relatesToPosition("Знакомый в другой компании выбрал «Поговорить о причинах 1:1», и у них всё работает.", [
				{ ...held, said },
			]),
		).toBe(true);
	});
});

const allow: ConsentStore = {
	list: async () => [],
	record: async () => {
		throw new Error("unused");
	},
	revoke: async () => ({ receiptPath: "" }),
	assertAllowed: async () => {},
};

function verdict(choice: Verdict["choice"]): Verdict {
	return {
		issueId: RAID.id,
		choice,
		confidence: 0.8,
		reasons: POSITION.reasons,
		evidenceIds: [],
		checksRun: [],
		flipCondition: "время ребилда",
		orderingAgreement: 1,
		modelIds: ["fake"],
	};
}

function raidResult(): DeliberationResult {
	return {
		personaId: persona.id,
		issue: RAID,
		input: { issue: RAID, options: OPTIONS, evidence: { items: [], queries: [] }, facts: [], lens: persona.lens },
		verdict: verdict(1),
		runId: "vrun_raid",
		gate: { regenerations: 0, template: false, residualLeak: false },
		held: false,
		yuriSide: 0,
	};
}

/** extract: RAID question → one world issue; anything else → chit-chat. Chat voices no position, render voices it. */
function scriptedLlm(): StreamingFakeLlm {
	return new StreamingFakeLlm((stage, request) => {
		if (request.system.includes("asker's own state")) return '{"about":"world"}';
		if (stage === "extract") {
			return request.user.includes("RAID5")
				? JSON.stringify({
						route: "issues",
						issues: [{ question: RAID.question, kind: "binary", domain: "storage" }],
					})
				: '{"route":"chit_chat","issues":[]}';
		}
		if (stage === "chat") return "Привет. Всё хорошо.";
		if (stage === "render") return "Я бы не стала. Ребилд идёт сутками.";
		const text = request.user.slice(request.user.indexOf("Text: ") + 6);
		return JSON.stringify({ label: text.includes("не стала") ? "B" : "none" });
	});
}

interface Harness {
	brain: CouncilBrainImpl;
	deltas: string[];
	events: string[];
	dispose(): void;
}

function harness(
	llm: StreamingFakeLlm,
	opts: {
		delta?: (prior: DeliberationResult) => DeltaResult;
		query?: (signal: AbortSignal | undefined) => Promise<never[]>;
		second?: () => Promise<SecondOpinion | undefined>;
	} = {},
): Harness {
	const dir = TempDir.createSync("@council-gating-");
	const deltas: string[] = [];
	const events: string[] = [];
	const brain = new CouncilBrainImpl({
		paths: resolveCouncilPaths({ root: dir.path(), memoryRoot: dir.join("mem"), runtimeDir: dir.path() }),
		engine: {
			deliberate: async () => ({ result: raidResult(), secondOpinion: opts.second }),
			applyDelta: async (_p, _i, prior, reply) => {
				deltas.push(reply);
				events.push("delta");
				if (!opts.delta) throw new Error("unexpected delta");
				return opts.delta(prior);
			},
		},
		memory: {
			query: async (_id, _q, o) => (opts.query ? opts.query(o?.signal) : []),
			recent: async () => [],
			styleExemplars: async () => [],
			write: async item => ({ ...item, id: "mem_x", signature: "s", recordedAt: "" }),
		},
		consent: allow,
		secrets: createSecretScanner(),
		llmFor: () => llm,
	});
	return { brain, deltas, events, dispose: () => dir.removeSync() };
}

function msg(text: string): ChatMessage {
	return {
		id: `m_${text.length}`,
		chatId: "c1",
		author: { type: "yuri" },
		at: new Date().toISOString(),
		text,
		status: "sent",
		reactions: {},
		aiGenerated: false,
	};
}

async function turn(brain: CouncilBrainImpl, text: string, events?: string[]): Promise<BrainOutput[]> {
	const out: BrainOutput[] = [];
	for await (const event of brain.respond({
		persona,
		install: "main",
		chatId: "c1",
		message: msg(text),
		channel: "gui_composer",
		recentPerception: [],
		signal,
	})) {
		out.push(event);
		if (event.type === "say_sentence" && event.final) events?.push("reply-end");
	}
	return out;
}

const objectionShown = (out: BrainOutput[]) =>
	out.some(o => o.type === "activity" && o.detail === "проверяю возражение");

describe("edd runs only for a reply to the position the previous turn voiced", () => {
	it("a greeting after a verdict turn skips edd and never shows 'проверяю возражение'", async () => {
		const h = harness(scriptedLlm());
		try {
			const first = await turn(h.brain, "RAID5 на дисках по 20 ТБ — надёжный выбор для бэкапов?");
			expect(first.some(o => o.type === "verdict_chip")).toBe(true);
			expect(objectionShown(first)).toBe(false);
			const greeting = await turn(h.brain, "Привет, Вера! Как ты?");
			expect(h.deltas).toEqual([]);
			expect(objectionShown(greeting)).toBe(false);
			expect(greeting.some(o => o.type === "verdict_chip")).toBe(false);
		} finally {
			h.dispose();
		}
	});

	it("an objection right after the verdict runs edd; after a chit-chat turn it no longer does", async () => {
		const h = harness(scriptedLlm(), {
			delta: prior => ({
				delta: { type: "pressure", content: "Не согласен." },
				held: true,
				unrelated: false,
				result: prior,
				newEvidence: [],
			}),
		});
		try {
			await turn(h.brain, "RAID5 на дисках по 20 ТБ — надёжный выбор для бэкапов?");
			const objection = await turn(h.brain, "Не согласен.");
			expect(h.deltas).toEqual(["Не согласен."]);
			expect(objectionShown(objection)).toBe(true);
			await turn(h.brain, "Ладно, привет!");
			await turn(h.brain, "Не согласен.");
			expect(h.deltas).toEqual(["Не согласен."]);
		} finally {
			h.dispose();
		}
	});

	it("extraction runs next to edd, so an unrelated verdict reply costs no extra serial call", async () => {
		const llm = scriptedLlm();
		const h = harness(llm, {
			delta: prior => ({
				delta: { type: "unrelated", content: "" },
				held: false,
				unrelated: true,
				result: prior,
				newEvidence: [],
			}),
		});
		try {
			await turn(h.brain, "RAID5 на дисках по 20 ТБ — надёжный выбор для бэкапов?");
			const before = llm.callsOf("extract").length;
			const out = await turn(h.brain, "Почему небо голубое?");
			expect(h.deltas).toEqual(["Почему небо голубое?"]);
			// One extraction for the reply, started before edd answered; the conversational reply is shown.
			expect(llm.callsOf("extract").length - before).toBe(1);
			expect(out.flatMap(o => (o.type === "say_sentence" && o.text ? [o.text] : []))).toEqual([
				"Привет.",
				"Всё хорошо.",
			]);
		} finally {
			h.dispose();
		}
	});
});

describe("parallel conversational fast path", () => {
	it("relationship memory is cut at its budget (search aborted) and the reply does not wait for it", async () => {
		let seen: AbortSignal | undefined;
		const h = harness(scriptedLlm(), {
			query: s => {
				seen = s;
				const { promise, reject } = Promise.withResolvers<never[]>();
				s?.addEventListener("abort", () => reject(new Error("cancelled")));
				return promise;
			},
		});
		try {
			const started = performance.now();
			// Not a pleasantry: a greeting skips the memory search altogether (core-chat-latency.test.ts).
			const out = await turn(h.brain, "Что посмотреть вечером?");
			expect(performance.now() - started).toBeLessThan(2_000);
			expect(seen?.aborted).toBe(true);
			expect(out.flatMap(o => (o.type === "say_sentence" && o.text ? [o.text] : []))).toEqual([
				"Привет.",
				"Всё хорошо.",
			]);
			const done = out.find(o => o.type === "activity" && o.activity === "done");
			expect(done?.type === "activity" ? done.detail : "").toContain("relationship:over-budget");
		} finally {
			h.dispose();
		}
	});

	it("the verdict path also renders without waiting past the memory budget", async () => {
		const h = harness(scriptedLlm(), {
			query: s => {
				const { promise, reject } = Promise.withResolvers<never[]>();
				s?.addEventListener("abort", () => reject(new Error("cancelled")));
				return promise;
			},
		});
		try {
			const started = performance.now();
			const out = await turn(h.brain, "RAID5 на дисках по 20 ТБ — надёжный выбор для бэкапов?");
			expect(performance.now() - started).toBeLessThan(2_000);
			expect(out.some(o => o.type === "say_sentence" && o.text.includes("не стала"))).toBe(true);
		} finally {
			h.dispose();
		}
	});

	it("the second-family verdict starts only after the reply ended", async () => {
		const events: string[] = [];
		const h = harness(scriptedLlm(), {
			second: async () => {
				events.push("verdict2-start");
				return { choice: 1, modelId: "fake/verdict2" };
			},
		});
		try {
			const out = await turn(h.brain, "RAID5 на дисках по 20 ТБ — надёжный выбор для бэкапов?", events);
			expect(events).toEqual(["reply-end", "verdict2-start"]);
			const chips = out.filter(o => o.type === "verdict_chip");
			expect(chips).toHaveLength(2);
			expect(chips[1]?.type === "verdict_chip" ? chips[1].verdict.secondOpinion : undefined).toEqual({
				choice: 1,
				modelId: "fake/verdict2",
			});
		} finally {
			h.dispose();
		}
	});
});

describe("leak gate latency (I3 unchanged)", () => {
	const evidence: EvidenceBundle = {
		queries: [{ id: "q1", optionIndex: 0, text: "q" }],
		items: [
			{
				id: "e1",
				text: "third party",
				source: "s",
				kind: "tool_result",
				tag: "O",
				queryId: "q1",
				authoredBy: "third_party",
			},
		],
	};

	it("after a first leak the template's evidence is gathered ahead of need (and cut when unused)", async () => {
		let leakCalls = 0;
		const llm = new FakeLlm(stage => {
			if (stage === "leak") return leakCalls++ < 2 ? '{"preferred":"A"}' : '{"preferred":"none"}';
			return JSON.stringify({ options: OPTIONS });
		});
		const gathered: Array<{ options: string[]; signal: AbortSignal }> = [];
		const result = await leakGate(
			RAID,
			async (options, s) => (gathered.push({ options, signal: s }), { evidence, facts: [] }),
			llm,
			signal,
		);
		expect(result.regenerations).toBe(1);
		expect(result.template).toBe(false);
		expect(gathered.map(g => g.options)).toEqual([OPTIONS, stanceFreeTemplate(RAID), OPTIONS]);
		// The prefetched template gather was not needed: it is cancelled when the gate returns.
		expect(gathered[1]?.signal.aborted).toBe(true);
	});

	it("on the template fallback V starts without waiting for the residual check", async () => {
		const llm = new FakeLlm(stage => (stage === "leak" ? '{"preferred":"A"}' : JSON.stringify({ options: OPTIONS })));
		const speculated: string[][] = [];
		const result = await leakGate(
			RAID,
			async () => ({ evidence, facts: [] }),
			llm,
			signal,
			async brief => {
				speculated.push(brief.options);
				return brief.options.length;
			},
		);
		expect(result.template).toBe(true);
		expect(result.residualLeak).toBe(true);
		expect(speculated.at(-1)).toEqual(result.options);
		expect(result.speculative).toBe(result.options.length);
	});

	it("the detector reads every brief once per ordering; the cache answers an identical brief", async () => {
		const llm = new FakeLlm(stage =>
			stage === "leak" ? '{"preferred":"none"}' : JSON.stringify({ options: OPTIONS }),
		);
		const cache = new LeakCache();
		const gather = async () => ({ evidence, facts: [] });
		await leakGate(RAID, gather, llm, signal, undefined, cache);
		// N+F+B, two orderings.
		expect(llm.callsOf("leak").map(call => call.request.user.includes("third party"))).toEqual([true, true]);
		await leakGate(RAID, gather, llm, signal, undefined, cache);
		expect(llm.callsOf("leak")).toHaveLength(2);
	});
});

describe("a malformed stage answer never ends the turn", () => {
	it("takes the first top-level JSON object and ignores braces in prose or strings", () => {
		expect(parseModelJson('Ответ: {"choice":"A","note":"x}y"} — и ещё {c}')).toEqual({ choice: "A", note: "x}y" });
		expect(() => parseModelJson('{"choice":"A","reasons":["r"}')).toThrow("expected a JSON object");
	});

	it("a leak detector answering in prose is reminded once, then fails closed as a leak (I3)", async () => {
		const prose = new FakeLlm(() => "Options B and C are near-duplicates.");
		const closed = await detectLeak({ question: "q", options: OPTIONS, facts: [], evidence: [] }, prose, signal);
		expect(closed.leaked).toBe(true);
		expect(closed.unreadable).toBe(2);
		expect(prose.callsOf("leak")).toHaveLength(4);
		const recovered = new FakeLlm((_stage, request) =>
			request.user.includes("JSON object only") ? '{"preferred":"none"}' : "Hmm, let me think.",
		);
		const fine = await detectLeak({ question: "q", options: OPTIONS, facts: [], evidence: [] }, recovered, signal);
		expect(fine).toEqual({ leaked: false, answers: [null, null], unreadable: 0 });
	});

	it("an unreadable label never matches a position (I5 falls back), and option prose is regenerated", async () => {
		expect(await classifyLabel("x", { question: "q", options: OPTIONS }, new FakeLlm(() => "no json"), signal)).toBe(
			"unreadable",
		);
		let n = 0;
		const llm = new FakeLlm(() =>
			n++ === 0 ? "I would write these options…" : JSON.stringify({ options: OPTIONS }),
		);
		const generated = await generateOptions(RAID, llm, signal);
		expect(generated.options).toEqual(OPTIONS);
		expect(llm.calls).toHaveLength(2);
	});

	it("a V ordering that answers malformed JSON is an undetermined vote, not an error", () => {
		const input = raidResult().input;
		const parsed = parseOrderingAnswer('{"choice":"A","reasons":["r"}', [0, 1], input, [], "fake/v", "prompt");
		expect(parsed.choice).toBe("undetermined");
		expect(parsed.missingCheck).toContain("not valid JSON");
	});
});

describe("V starts while the issue is classified (A3 unchanged)", () => {
	it("a draft classified as testimony about Yuri has its V run dropped before it records anything", async () => {
		const llm = new StreamingFakeLlm((stage, request) => {
			if (request.system.includes("asker's own state")) return '{"about":"self"}';
			if (stage === "extract") {
				return JSON.stringify({
					route: "issues",
					issues: [{ question: "Любит ли Юра работать по утрам?", kind: "binary", domain: "habits" }],
				});
			}
			if (stage === "chat") return "Понятно, утро твоё.";
			return '{"label":"none"}';
		});
		const dir = TempDir.createSync("@council-admit-");
		const seen: Array<boolean | undefined> = [];
		const brain = new CouncilBrainImpl({
			paths: resolveCouncilPaths({ root: dir.path(), memoryRoot: dir.join("mem"), runtimeDir: dir.path() }),
			engine: {
				deliberate: async (_p, _i, _issue, _s, o) => {
					const admitted = await o?.admitted;
					seen.push(admitted);
					if (admitted === false) throw new Error("dropped");
					return { result: raidResult() };
				},
				applyDelta: async () => {
					throw new Error("unexpected delta");
				},
			},
			memory: {
				query: async () => [],
				recent: async () => [],
				styleExemplars: async () => [],
				write: async item => ({ ...item, id: "mem_x", signature: "s", recordedAt: "" }),
			},
			consent: allow,
			secrets: createSecretScanner(),
			llmFor: () => llm,
		});
		try {
			const out = await turn(brain, "Я больше люблю работать по утрам");
			expect(seen).toEqual([false]);
			expect(out.some(o => o.type === "verdict_chip")).toBe(false);
			expect(out.flatMap(o => (o.type === "say_sentence" && o.text ? [o.text] : []))).toEqual([
				"Понятно, утро твоё.",
			]);
		} finally {
			dir.removeSync();
		}
	});
});

describe("trace summary", () => {
	it("shows the wall time of parallel spans next to their sum (parallel V orderings are not 'serial')", () => {
		const trace = new Trace("t", 0);
		trace.spans.push(
			{ stage: "verdict-session:prompt", start: 0, ms: 10_000 },
			{ stage: "verdict-session:prompt", start: 1_000, ms: 12_000 },
			{ stage: "verdict-session:prompt", start: 20_000, ms: 1_000 },
			{ stage: "extract", start: 0, ms: 500 },
		);
		expect(trace.summary()).toBe("verdict-session:prompt 14.0s (sum 23.0s ×3) · extract 0.5s");
	});
});
