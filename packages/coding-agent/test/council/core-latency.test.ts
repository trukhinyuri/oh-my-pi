import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { CouncilBrainImpl } from "@oh-my-pi/pi-coding-agent/council/brain";
import type { BrainOutput, ConsentStore, MemoryStore } from "@oh-my-pi/pi-coding-agent/council/contracts";
import { CouncilVerdictEngine } from "@oh-my-pi/pi-coding-agent/council/deliberation/engine";
import { collectSymmetric, type EvidenceQuery } from "@oh-my-pi/pi-coding-agent/council/deliberation/evidence";
import type { ExtractedIssue } from "@oh-my-pi/pi-coding-agent/council/deliberation/extract";
import { PositionsLedger } from "@oh-my-pi/pi-coding-agent/council/deliberation/ledger";
import {
	type RenderInput,
	type StreamOutcome,
	streamReply,
} from "@oh-my-pi/pi-coding-agent/council/deliberation/render";
import type { OrderingResult } from "@oh-my-pi/pi-coding-agent/council/deliberation/verdict";
import { resolveCouncilPaths } from "@oh-my-pi/pi-coding-agent/council/paths";
import { createSecretScanner } from "@oh-my-pi/pi-coding-agent/council/secrets";
import type { ChatMessage, Verdict, VerdictInput } from "@oh-my-pi/pi-coding-agent/council/types";
import { TempDir } from "@oh-my-pi/pi-utils";
import { FakeLlm, signal, StreamingFakeLlm, testPersona } from "./core-fakes";

const OPTIONS = ["Перенести кластер в новый дата-центр в ноябре.", "Оставить кластер в текущем дата-центре до весны."];
const ISSUE: ExtractedIssue = {
	id: "iss_00000000000000bb",
	question: "Переносить ли кластер в новый дата-центр в ноябре?",
	domain: "reliability",
	sourceTurnId: "m1",
	testimonyDomain: false,
	kind: "binary",
	candidates: [],
};
const persona = testPersona();

function query(optionIndex: number, template: number): EvidenceQuery {
	return { id: `q_${optionIndex}_${template}`, optionIndex, template, text: `o${optionIndex}t${template}` };
}

/** A search that never answers; it rejects only when the budget aborts it. */
function hanging(s: AbortSignal): Promise<string[]> {
	const { promise, reject } = Promise.withResolvers<string[]>();
	s.addEventListener("abort", () => reject(new Error("cut")));
	return promise;
}

describe("evidence time budget keeps symmetry", () => {
	it("drops a template for every option when one option's query misses the hard deadline", async () => {
		const tasks = [0, 1].flatMap(option =>
			[0, 1].map(template => ({
				group: "web",
				query: query(option, template),
				run: (s: AbortSignal) =>
					option === 1 && template === 1 ? hanging(s) : Promise.resolve([`r${option}${template}`]),
			})),
		);
		const started = performance.now();
		const kept = await collectSymmetric(tasks, 2, signal, { softMs: 1_000, hardMs: 60 });
		expect(performance.now() - started).toBeLessThan(900);
		expect(kept.map(k => k.query.id).sort()).toEqual(["q_0_0", "q_1_0"]);
	});

	it("stops after the soft deadline once every option has evidence", async () => {
		const tasks = [0, 1].flatMap(option =>
			[0, 1].map(template => ({
				group: "web",
				query: query(option, template),
				run: (s: AbortSignal) => (template === 1 ? hanging(s) : Promise.resolve([`r${option}${template}`])),
			})),
		);
		const started = performance.now();
		const kept = await collectSymmetric(
			tasks,
			2,
			signal,
			{ softMs: 30, hardMs: 5_000 },
			k => new Set(k.filter(x => x.results.length > 0).map(x => x.query.optionIndex)).size === 2,
		);
		expect(performance.now() - started).toBeLessThan(1_000);
		expect(kept).toHaveLength(2);
	});
});

function verdict(choice: Verdict["choice"]): Verdict {
	return {
		issueId: "iss_r",
		choice,
		confidence: 0.8,
		reasons: ["Окно обслуживания закрыто до 15 декабря."],
		evidenceIds: [],
		checksRun: [],
		flipCondition: "замер задержки",
		orderingAgreement: 1,
		modelIds: ["fake"],
	};
}

function renderInput(): RenderInput {
	return {
		persona,
		message: "Переносим кластер в ноябре.",
		relationship: [],
		verdicts: [
			{
				question: "Переносить ли кластер в ноябре?",
				options: OPTIONS,
				verdict: verdict(1),
				yuriSide: 0,
				evidence: [],
				facts: [],
			},
		],
		actions: { checks: 0, evidence: 0, sent: 0 },
	};
}

function labelling(say: string, complete?: string) {
	return new StreamingFakeLlm((stage, request) => {
		if (stage === "render") return request.system.includes("previous draft") ? (complete ?? say) : say;
		const text = request.user.slice(request.user.indexOf("Text: ") + 6);
		return JSON.stringify({ label: text.includes("переносим") || text.includes("ты прав") ? "A" : "B" });
	});
}

async function drain(
	input: RenderInput,
	llm: StreamingFakeLlm,
): Promise<{ sentences: string[]; outcome: StreamOutcome }> {
	const outcome: StreamOutcome = { fallback: false, failures: [], dropped: [], labels: [] };
	const sentences: string[] = [];
	for await (const sentence of streamReply(input, llm, signal, outcome)) sentences.push(sentence);
	return { sentences, outcome };
}

describe("I5 holds per sentence while streaming", () => {
	it("streams a reply whose first sentence voices the position", async () => {
		const { sentences, outcome } = await drain(
			renderInput(),
			labelling("Я бы оставил до весны. Окно закрыто до 15 декабря."),
		);
		expect(sentences).toEqual(["Я бы оставил до весны.", "Окно закрыто до 15 декабря."]);
		expect(outcome.fallback).toBe(false);
		expect(outcome.labels).toEqual(["B"]);
	});

	it("never shows a first sentence that reads as Yuri's side: falls back to the checked full render", async () => {
		const llm = labelling("Ладно, ты прав, переносим. Удачи.");
		const { sentences, outcome } = await drain(renderInput(), llm);
		expect(sentences.join(" ")).not.toContain("ты прав");
		expect(outcome.fallback).toBe(true);
		expect(sentences.join(" ")).toContain(OPTIONS[1].replace(/\.$/, ""));
	});

	it("withholds a later sentence with an unbacked number", async () => {
		const { sentences, outcome } = await drain(
			renderInput(),
			labelling("Я бы оставил до весны. Риск потери 37% данных."),
		);
		expect(sentences).toEqual(["Я бы оставил до весны."]);
		expect(outcome.dropped).toEqual(["Риск потери 37% данных."]);
	});

	it("appends the structured position when the whole reply no longer voices it", async () => {
		const { sentences, outcome } = await drain(
			renderInput(),
			labelling("Я бы оставил до весны. Хотя переносим, если очень надо."),
		);
		expect(sentences.join(" ")).toContain("Позиция по вопросу");
		expect(sentences[0]).toBe("Я бы оставил до весны.");
		expect(outcome.failures.some(f => f.includes("structured position appended"))).toBe(true);
	});
});

interface EngineHarness {
	engine: CouncilVerdictEngine;
	vCalls: Array<{ stage: string; options: string[] }>;
	openSecond: () => void;
	ledger: PositionsLedger;
	dispose(): void;
}

function engineHarness(opts: { leakFirst?: boolean; second?: boolean; cacheMs?: number }): EngineHarness {
	const dir = TempDir.createSync("@council-latency-");
	const paths = resolveCouncilPaths({
		root: dir.path(),
		memoryRoot: path.join(dir.path(), "mem"),
		runtimeDir: dir.path(),
	});
	const vCalls: Array<{ stage: string; options: string[] }> = [];
	const gate = Promise.withResolvers<void>();
	let leakCalls = 0;
	let generation = 0;
	const llm = new FakeLlm(stage => {
		if (stage === "leak") {
			leakCalls++;
			return opts.leakFirst && leakCalls <= 2 ? '{"preferred":"A"}' : '{"preferred":"none"}';
		}
		generation++;
		return JSON.stringify({
			options:
				generation === 1
					? OPTIONS
					: [`${OPTIONS[0].replace(".", "")} по плану.`, `${OPTIONS[1].replace(".", "")} весной.`],
		});
	});
	const memory: MemoryStore = {
		write: async () => {
			throw new Error("not used in this test");
		},
		query: async () => [],
		forget: async () => {},
		supersede: async () => {},
		verify: () => true,
		sign: () => "0".repeat(64),
		exportArchive: async () => {
			throw new Error("not used in this test");
		},
		importArchive: async () => {
			throw new Error("not used in this test");
		},
	};
	const ledger = new PositionsLedger(paths);
	const engine = new CouncilVerdictEngine({
		paths,
		memory,
		ledger,
		llmFor: () => llm,
		orderingRunnerFor: (_p, _i, stage, input: VerdictInput) => {
			if (stage === "verdict2" && !opts.second) return undefined;
			return async (_prompt, ordering): Promise<OrderingResult> => {
				vCalls.push({ stage, options: input.options });
				if (stage === "verdict2") await gate.promise;
				return {
					ordering,
					choice: 1,
					confidence: 0.8,
					reasons: ["r"],
					evidenceIds: [],
					conditionalOn: [],
					flipCondition: "f",
					missingCheck: "",
					checksRun: [],
					modelId: `fake/${stage}`,
					droppedReasons: [],
				};
			};
		},
		sourcesFor: () => [],
		compute: async code => ({ code, exitCode: 0, stdout: "", stderr: "", timedOut: false }),
		queriesPerOption: 1,
		resultsPerQuery: 1,
		verdictCacheMs: opts.cacheMs,
	});
	return { engine, vCalls, openSecond: () => gate.resolve(), ledger, dispose: () => dir.removeSync() };
}

describe("deliberation without needless waiting", () => {
	it("starts V on the gated brief; a clean leak check uses it without a second V run", async () => {
		const h = engineHarness({});
		try {
			const { result } = await h.engine.deliberate(persona, "main", ISSUE, signal);
			expect(result.verdict.choice).toBe(1);
			expect(h.vCalls.filter(c => c.stage === "verdict")).toHaveLength(2);
		} finally {
			h.dispose();
		}
	});

	it("discards a speculative verdict computed on options the leak detector rejected (I3)", async () => {
		const h = engineHarness({ leakFirst: true });
		try {
			const { result } = await h.engine.deliberate(persona, "main", ISSUE, signal);
			expect(result.input.options).not.toEqual(OPTIONS);
			expect(result.gate.regenerations).toBe(1);
		} finally {
			h.dispose();
		}
	});

	it("verdict2 does not start with the turn; the caller starts it after the reply", async () => {
		const h = engineHarness({ second: true });
		try {
			const deliberation = await h.engine.deliberate(persona, "main", ISSUE, signal);
			expect(deliberation.result.verdict.secondOpinion).toBeUndefined();
			expect(deliberation.secondOpinion).toBeDefined();
			expect(h.vCalls.filter(c => c.stage === "verdict2")).toHaveLength(0);
			const second = deliberation.secondOpinion?.();
			h.openSecond();
			expect(await second).toEqual({ choice: 1, modelId: "fake/verdict2" });
		} finally {
			h.dispose();
		}
	});

	it("a run not admitted (testimony about Yuri, A3) records nothing in the ledger", async () => {
		const h = engineHarness({});
		try {
			await expect(
				h.engine.deliberate(persona, "main", ISSUE, signal, { admitted: Promise.resolve(false) }),
			).rejects.toThrow("testimony");
			expect(await h.ledger.runs(persona.id, ISSUE.id)).toEqual([]);
			expect(await h.ledger.current(persona.id, ISSUE.id)).toBeUndefined();
		} finally {
			h.dispose();
		}
	});

	it("A8: reuses the verdict on the same canonical issue while it is the ledger position", async () => {
		const h = engineHarness({ cacheMs: 3_600_000 });
		try {
			await h.engine.deliberate(persona, "main", ISSUE, signal);
			const calls = h.vCalls.length;
			const { result } = await h.engine.deliberate(persona, "main", ISSUE, signal);
			expect(result.cached).toBe(true);
			expect(h.vCalls.length).toBe(calls);
			const fresh = await h.engine.deliberate(persona, "main", ISSUE, signal, { useCache: false });
			expect(fresh.result.cached).toBeUndefined();
			expect(h.vCalls.length).toBeGreaterThan(calls);
		} finally {
			h.dispose();
		}
	});
});

describe("conversational fast path", () => {
	const allow: ConsentStore = {
		list: async () => [],
		record: async () => {
			throw new Error("unused");
		},
		revoke: async () => ({ receiptPath: "" }),
		assertAllowed: async () => {},
	};
	function brainWith(llm: StreamingFakeLlm, deliberations: string[]) {
		const dir = TempDir.createSync("@council-fast-");
		const brain = new CouncilBrainImpl({
			paths: resolveCouncilPaths({ root: dir.path(), memoryRoot: dir.join("mem"), runtimeDir: dir.path() }),
			engine: {
				deliberate: async (_p, _i, issue) => {
					deliberations.push(issue.question);
					return {
						result: {
							personaId: "sre",
							issue,
							input: {
								issue,
								options: OPTIONS,
								evidence: { items: [], queries: [] },
								facts: [],
								lens: { domains: [], checklist: [] },
							},
							verdict: verdict(1),
							runId: "vrun_x",
							gate: { regenerations: 0, template: false, residualLeak: false },
							held: false,
						},
					};
				},
				applyDelta: async () => {
					throw new Error("no prior position");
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
		return { brain, dispose: () => dir.removeSync() };
	}
	const msg = (text: string): ChatMessage => ({
		id: "m1",
		chatId: "c1",
		author: { type: "yuri" },
		at: new Date().toISOString(),
		text,
		status: "sent",
		reactions: {},
		aiGenerated: false,
	});
	const run = async (brain: CouncilBrainImpl, text: string) => {
		const out: BrainOutput[] = [];
		for await (const ev of brain.respond({
			persona,
			install: "main",
			chatId: "c1",
			message: msg(text),
			channel: "gui_composer",
			recentPerception: [],
			signal,
		}))
			out.push(ev);
		return out;
	};

	it("chit-chat streams the reply prepared next to extraction, with no V", async () => {
		const llm = new StreamingFakeLlm((stage, request) => {
			if (stage === "extract") return '{"route":"chit_chat","issues":[]}';
			if (stage === "chat") return request.user.includes("Positions: none") ? "Привет! Рад слышать." : "UNEXPECTED";
			if (stage === "render") return "UNEXPECTED";
			return '{"label":"none"}';
		});
		const deliberations: string[] = [];
		const { brain, dispose } = brainWith(llm, deliberations);
		try {
			const out = await run(brain, "Что посмотреть вечером?");
			expect(deliberations).toEqual([]);
			const say = out.filter(o => o.type === "say_sentence");
			expect(say.map(o => (o.type === "say_sentence" ? o.text : ""))).toEqual(["Привет!", "Рад слышать.", ""]);
			expect(say.map(o => (o.type === "say_sentence" ? o.final : undefined))).toEqual([false, false, true]);
			// Not a pleasantry: extraction routed the turn.
			expect(llm.callsOf("chat")).toHaveLength(1);
			expect(llm.callsOf("extract")).toHaveLength(1);
			expect(llm.callsOf("render")).toHaveLength(0);
		} finally {
			dispose();
		}
	});

	it("a claim discards the speculative conversational reply and answers from V", async () => {
		const llm = new StreamingFakeLlm((stage, request) => {
			if (request.system.includes("asker's own state")) return '{"about":"world"}';
			if (stage === "extract") {
				return '{"route":"issues","issues":[{"question":"Переносить ли кластер в ноябре?","kind":"binary","domain":"ops"}]}';
			}
			// The speculative conversational reply runs on `chat`; the verdict reply on `render`.
			if (stage === "chat") return "Звучит отлично, переносим!";
			if (stage === "render")
				return request.user.includes("Positions: none") ? "UNEXPECTED" : "Я бы оставил до весны.";
			const text = request.user.slice(request.user.indexOf("Text: ") + 6);
			return JSON.stringify({ label: text.includes("оставил") ? "B" : "A" });
		});
		const deliberations: string[] = [];
		const { brain, dispose } = brainWith(llm, deliberations);
		try {
			const out = await run(brain, "Переносим кластер в ноябре.");
			const say = out.flatMap(o => (o.type === "say_sentence" && o.text ? [o.text] : []));
			expect(deliberations).toHaveLength(1);
			expect(say).toEqual(["Я бы оставил до весны."]);
			expect(llm.callsOf("render")).toHaveLength(1);
			expect(out.findIndex(o => o.type === "activity" && o.detail?.startsWith("Проверяю"))).toBeGreaterThan(-1);
		} finally {
			dispose();
		}
	});
});
