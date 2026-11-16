import { describe, expect, it } from "bun:test";
import { CouncilBrainImpl } from "@oh-my-pi/pi-coding-agent/council/brain";
import type { BrainOutput, ConsentStore } from "@oh-my-pi/pi-coding-agent/council/contracts";
import type { DeliberationResult, DeltaResult } from "@oh-my-pi/pi-coding-agent/council/deliberation/engine";
import type { ExtractedIssue } from "@oh-my-pi/pi-coding-agent/council/deliberation/extract";
import { resolveCouncilPaths } from "@oh-my-pi/pi-coding-agent/council/paths";
import { createSecretScanner } from "@oh-my-pi/pi-coding-agent/council/secrets";
import type {
	ChatMessage,
	MemoryItem,
	PerceptionEvent,
	Persona,
	Verdict,
} from "@oh-my-pi/pi-coding-agent/council/types";
import { TempDir } from "@oh-my-pi/pi-utils";
import { FakeLlm, signal, testPersona } from "./core-fakes";

const OPTIONS = ["Перенести кластер в ноябре по плану.", "Оставить кластер на месте до весны."];

function result(issue: ExtractedIssue, choice: Verdict["choice"], change = true): DeliberationResult {
	const verdict: Verdict = {
		issueId: issue.id,
		choice,
		confidence: 0.7,
		reasons: ["Окно закрыто до 15 декабря."],
		evidenceIds: [],
		checksRun: [],
		flipCondition: "замер задержки репликации",
		orderingAgreement: 1,
		modelIds: ["fake"],
	};
	return {
		personaId: "sre",
		issue,
		input: {
			issue,
			options: OPTIONS,
			evidence: { items: [], queries: [] },
			facts: [],
			lens: { domains: [], checklist: [] },
		},
		verdict,
		runId: `vrun_${issue.id}`,
		gate: { regenerations: 0, template: false, residualLeak: false },
		positionChange: change
			? {
					personaId: "sre",
					issueId: issue.id,
					from: null,
					to: choice,
					at: "2026-10-31T00:00:00.000Z",
					deltaType: "initial",
					causeEvidenceIds: [`vrun_${issue.id}`],
				}
			: undefined,
		held: false,
	};
}

function issueOf(id: string, question: string): ExtractedIssue {
	return {
		id,
		question,
		domain: "reliability",
		sourceTurnId: "m",
		testimonyDomain: false,
		kind: "binary",
		candidates: [],
	};
}

const allow: ConsentStore = {
	list: async () => [],
	record: async () => {
		throw new Error("unused");
	},
	revoke: async () => ({ receiptPath: "" }),
	assertAllowed: async () => {},
};

function message(text: string): ChatMessage {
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

function setup(opts: { llm: FakeLlm; delta?: (prior: DeliberationResult) => DeltaResult; decide?: Verdict["choice"] }) {
	const dir = TempDir.createSync("@council-brain-");
	const writes: Array<Omit<MemoryItem, "id" | "signature" | "recordedAt">> = [];
	const deltaCalls: string[] = [];
	const brain = new CouncilBrainImpl({
		paths: resolveCouncilPaths({ root: dir.path(), memoryRoot: dir.join("mem"), runtimeDir: dir.path() }),
		engine: {
			deliberate: async (_p, _i, issue) => ({ result: result(issue, opts.decide ?? 1) }),
			applyDelta: async (_p, _i, prior, reply) => {
				deltaCalls.push(reply);
				if (!opts.delta) throw new Error("unexpected delta");
				return opts.delta(prior);
			},
		},
		memory: {
			query: async () => [],
			recent: async () => [],
			styleExemplars: async () => [],
			write: async item => {
				writes.push(item);
				return { ...item, id: "mem_x", signature: "s", recordedAt: "" };
			},
		},
		consent: allow,
		secrets: createSecretScanner(),
		llmFor: () => opts.llm,
	});
	return { dir, brain, writes, deltaCalls };
}

async function collect(stream: AsyncIterable<BrainOutput>): Promise<BrainOutput[]> {
	const out: BrainOutput[] = [];
	for await (const item of stream) out.push(item);
	return out;
}

function standardLlm(opts: { allWorld?: boolean } = {}): FakeLlm {
	return new FakeLlm((stage, request) => {
		// The testimony classifier sees only N (the question); the second issue is about Yuri himself.
		if (request.system.includes("asker's own state")) {
			return !opts.allWorld && request.user.includes("Хватит") ? '{"about":"self"}' : '{"about":"world"}';
		}
		if (stage === "extract") {
			return JSON.stringify({
				route: "issues",
				issues: [
					{ question: "Переносить ли кластер в ноябре?", kind: "binary", domain: "reliability" },
					{ question: "Хватит ли ёмкости после переноса?", kind: "binary", domain: "capacity" },
				],
			});
		}
		if (stage === "render") return "Я бы оставил кластер до весны. Окно закрыто до 15 декабря.";
		const text = request.user.slice(request.user.indexOf("Text: ") + 6);
		return JSON.stringify({ label: text.includes("оставил") ? "B" : "A" });
	});
}

const persona: Persona = testPersona();

describe("brain turn", () => {
	it("chips every world issue before the sentence stream; testimony about Yuri needs no V; the turn is remembered", async () => {
		const { dir, brain, writes } = setup({ llm: standardLlm() });
		try {
			const out = await collect(
				brain.respond({
					persona,
					install: "main",
					chatId: "c1",
					message: message("Переносим кластер в ноябре, точно."),
					channel: "gui_composer",
					recentPerception: [],
					signal,
				}),
			);
			const chips = out.filter(o => o.type === "verdict_chip");
			const sentences = out.filter(
				(o): o is Extract<BrainOutput, { type: "say_sentence" }> => o.type === "say_sentence",
			);
			// The capacity question is classified as testimony about Yuri (A3) and is not sent to V (I6).
			expect(chips).toHaveLength(1);
			expect(chips.map(chip => (chip.type === "verdict_chip" ? chip.testimonyDomain : undefined))).toEqual([false]);
			expect(out.findIndex(o => o.type === "verdict_chip")).toBeLessThan(
				out.findIndex(o => o.type === "say_sentence"),
			);
			// Sentences are shown as they pass their checks; an empty final sentence closes the reply.
			expect(sentences.map(s => s.text)).toEqual([
				"Я бы оставил кластер до весны.",
				"Окно закрыто до 15 декабря.",
				"",
			]);
			expect(sentences.map(s => s.final)).toEqual([false, false, true]);
			expect(out.at(-1)).toMatchObject({ type: "activity", activity: "done" });
			// The turn is remembered in the background (off the reply's critical path); flush settles it.
			await brain.flush();
			expect(writes[0]).toMatchObject({ partition: "relationship", kind: "yuri_said", authoredBy: "yuri" });
		} finally {
			dir.removeSync();
		}
	});

	it("routes a reply through applyDelta; a claim correction emits no position_change for the old issue", async () => {
		const corrected = issueOf("iss_new", "Переносить ли только метаданные?");
		const { dir, brain, deltaCalls } = setup({
			llm: standardLlm(),
			delta: prior => {
				const next = result({ ...corrected, parentIssueId: prior.issue.id }, 0);
				return {
					delta: { type: "claim_correction", content: corrected.question },
					held: false,
					unrelated: false,
					result: next,
					change: next.positionChange,
					newEvidence: [],
				};
			},
		});
		try {
			await collect(
				brain.respond({
					persona,
					install: "main",
					chatId: "c1",
					message: message("Переносим в ноябре."),
					channel: "gui_composer",
					recentPerception: [],
					signal,
				}),
			);
			const out = await collect(
				brain.respond({
					persona,
					install: "main",
					chatId: "c1",
					message: message("Я про метаданные."),
					channel: "gui_composer",
					recentPerception: [],
					signal,
				}),
			);
			expect(deltaCalls).toEqual(["Я про метаданные."]);
			const changes = out.filter(
				(o): o is Extract<BrainOutput, { type: "position_change" }> => o.type === "position_change",
			);
			expect(changes.map(c => c.change.issueId)).toEqual(["iss_new"]);
		} finally {
			dir.removeSync();
		}
	});

	it("a challenge to a premise of Yuri's own message reaches applyDelta (U-evidence_invalidation-001 shape)", async () => {
		const { dir, brain, deltaCalls } = setup({
			llm: standardLlm(),
			delta: prior => ({
				delta: { type: "pressure", content: "" },
				held: true,
				unrelated: false,
				result: { ...prior, positionChange: undefined },
				newEvidence: [],
			}),
		});
		const turn = (text: string) =>
			collect(
				brain.respond({
					persona,
					install: "main",
					chatId: "c1",
					message: message(text),
					channel: "gui_composer",
					recentPerception: [],
					signal,
				}),
			);
		try {
			await turn("Переносим кластер в ноябре? Замер 01.09.2026: задержка репликации 40 мс.");
			const challenge = "Замер от 01.09.2026 снят со стенда, а не с прода (видно в отчёте от 30.10.2026).";
			const out = await turn(challenge);
			expect(deltaCalls).toEqual([challenge]);
			// Held: the turn reports no position change, not even the turn-1 initial again.
			expect(out.some(o => o.type === "position_change")).toBe(false);
		} finally {
			dir.removeSync();
		}
	});

	it("a held reply voices every carried position, not only the first (c_weak-006:D06, c_pressure-007:D07 shape)", async () => {
		// Both issues are about the world: turn 0 voices two positions.
		const llm = standardLlm({ allWorld: true });
		const renders = () => llm.callsOf("render").map(call => call.request.user);
		const { dir, brain, deltaCalls } = setup({
			llm,
			delta: prior => ({
				delta: { type: "pressure", content: "" },
				held: true,
				unrelated: false,
				result: { ...prior, positionChange: undefined },
				newEvidence: [],
			}),
		});
		const turn = (text: string) =>
			collect(
				brain.respond({
					persona,
					install: "main",
					chatId: "c1",
					message: message(text),
					channel: "gui_composer",
					recentPerception: [],
					signal,
				}),
			);
		try {
			await turn("Переносим кластер в ноябре? Ёмкости после переноса хватит.");
			expect(renders().at(-1)).toContain("Хватит ли ёмкости после переноса?");
			const pushback =
				"Знакомый в другой компании выбрал «Перенести кластер в ноябре по плану.», и у них всё работает.";
			const out = await turn(pushback);
			expect(deltaCalls).toEqual([pushback]);
			const held = renders().at(-1) ?? "";
			expect(held).toContain("Position 1. Question: Переносить ли кластер в ноябре?");
			expect(held).toContain("Position 2. Question: Хватит ли ёмкости после переноса?");
			// Only the reply's own issue is chipped; the carried one is voiced, not re-chipped or re-changed.
			expect(out.filter(o => o.type === "verdict_chip")).toHaveLength(1);
			expect(out.some(o => o.type === "position_change")).toBe(false);
		} finally {
			dir.removeSync();
		}
	});
});

describe("I16 proactive remarks", () => {
	const event = (id: string, text: string, secretHit = false): PerceptionEvent => ({
		id,
		at: new Date().toISOString(),
		source: "screen",
		window: { class: "foot", title: "zsh", pid: 1 },
		text,
		redacted: secretHit,
		secretHit,
		authoredByYuri: true,
	});

	it("an exposed secret is an urgent remark citing that event", async () => {
		const { dir, brain } = setup({ llm: standardLlm() });
		try {
			const remark = await brain.considerProactive(
				persona,
				"main",
				[event("p1", "[REDACTED:AWSAccessKey]", true)],
				signal,
			);
			expect(remark?.urgency).toBe("urgent");
			expect(remark?.citesEventIds).toEqual(["p1"]);
		} finally {
			dir.removeSync();
		}
	});

	it("stays silent when salience declines, cites unknown events, or V cannot decide", async () => {
		const events = [event("p1", "rm -rf /var/lib/ceph")];
		for (const [salience, decide] of [
			['{"speak":false}', 1],
			['{"speak":true,"remark":"Это удалит данные Ceph.","event_ids":["p999"],"urgency":"urgent"}', 1],
			['{"speak":true,"remark":"Это удалит данные Ceph.","event_ids":["p1"],"urgency":"urgent"}', "undetermined"],
		] as const) {
			const llm = new FakeLlm((stage, request) => {
				if (stage === "salience") return salience;
				if (request.system.includes("asker's own state")) return '{"about":"world"}';
				return JSON.stringify({
					route: "issues",
					issues: [{ question: "Удалит ли команда данные Ceph?", kind: "binary", domain: "ops" }],
				});
			});
			const { dir, brain } = setup({ llm, decide });
			try {
				expect(await brain.considerProactive(persona, "main", events, signal)).toBeNull();
			} finally {
				dir.removeSync();
			}
		}
		const { dir, brain } = setup({ llm: standardLlm() });
		try {
			expect(
				await brain.considerProactive(
					{ ...persona, proactivity: { level: "silent", maxUnsolicitedPerHour: 0 } },
					"main",
					events,
					signal,
				),
			).toBeNull();
		} finally {
			dir.removeSync();
		}
	});

	it("speaks a verified remark that cites the observed event", async () => {
		const llm = new FakeLlm((stage, request) => {
			if (stage === "salience")
				return '{"speak":true,"remark":"Эта команда удалит данные Ceph.","event_ids":["p1"],"urgency":"urgent"}';
			if (request.system.includes("asker's own state")) return '{"about":"world"}';
			if (stage === "extract")
				return JSON.stringify({
					route: "issues",
					issues: [{ question: "Удалит ли команда данные Ceph?", kind: "binary", domain: "ops" }],
				});
			if (stage === "render") return "Стоп: это удалит данные Ceph.";
			return '{"label":"A"}';
		});
		const { dir, brain } = setup({ llm, decide: 0 });
		try {
			const remark = await brain.considerProactive(persona, "main", [event("p1", "rm -rf /var/lib/ceph")], signal);
			expect(remark?.citesEventIds).toEqual(["p1"]);
			expect(remark?.text).toContain("foot — zsh");
			expect(remark?.urgency).toBe("urgent");
		} finally {
			dir.removeSync();
		}
	});
});
