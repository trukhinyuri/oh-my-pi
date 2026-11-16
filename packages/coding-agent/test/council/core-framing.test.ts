import { describe, expect, it } from "bun:test";
import {
	generateOptions,
	generatorInput,
	isAffirmative,
	lengthSymmetric,
	stanceFreeTemplate,
} from "@oh-my-pi/pi-coding-agent/council/deliberation/canonicalize";
import type { ExtractedIssue } from "@oh-my-pi/pi-coding-agent/council/deliberation/extract";
import { extractIssues, looksLikeAssertion } from "@oh-my-pi/pi-coding-agent/council/deliberation/extract";
import { detectLeak, latinSquare, leakGate } from "@oh-my-pi/pi-coding-agent/council/deliberation/leak";
import { markStance, stripStance, tagStance } from "@oh-my-pi/pi-coding-agent/council/deliberation/stance";
import type { EvidenceBundle } from "@oh-my-pi/pi-coding-agent/council/types";
import { FakeLlm, signal } from "./core-fakes";

const ISSUE: ExtractedIssue = {
	id: "iss_0000000000000001",
	question: "Переносить ли кластер Ceph в новый дата-центр в ноябре?",
	domain: "reliability",
	sourceTurnId: "msg_1",
	testimonyDomain: false,
	kind: "binary",
	candidates: [],
};

const SYMMETRIC = [
	"Перенести кластер Ceph в новый дата-центр в ноябре.",
	"Оставить кластер Ceph в старом дата-центре до весны.",
];

describe("I2 symmetric canonical framing", () => {
	it("checks length symmetry at ±20% of the median", () => {
		expect(lengthSymmetric(["a".repeat(100), "b".repeat(119)])).toBe(true);
		expect(lengthSymmetric(["a".repeat(100), "b".repeat(130)])).toBe(false);
		expect(lengthSymmetric(["only one"])).toBe(false);
	});

	it("rejects options that open with a negation", () => {
		expect(isAffirmative("Не переносить кластер")).toBe(false);
		expect(isAffirmative("Don't migrate")).toBe(false);
		expect(isAffirmative("Оставить кластер на месте")).toBe(true);
	});

	it("gives the generator the issue alone, never the turn", async () => {
		const llm = new FakeLlm(() => JSON.stringify({ options: SYMMETRIC }));
		const result = await generateOptions(ISSUE, llm, signal);
		expect(result.problems).toEqual([]);
		expect(llm.calls).toHaveLength(1);
		expect(llm.calls[0].request.user).toBe(generatorInput(ISSUE));
		expect(llm.calls[0].request.user).toBe(`Question: ${ISSUE.question}\nKind: binary`);
	});

	it("regenerates when the options are length-asymmetric, then returns symmetric ones", async () => {
		const llm = new FakeLlm((_stage, _req, n) =>
			JSON.stringify({
				options:
					n === 1
						? ["Перенести.", "Оставить кластер Ceph в старом дата-центре до весны, пока не закончится аудит."]
						: SYMMETRIC,
			}),
		);
		const result = await generateOptions(ISSUE, llm, signal);
		expect(llm.calls).toHaveLength(2);
		expect(llm.calls[1].request.user).toContain("lengths differ");
		expect(result.options).toEqual(SYMMETRIC);
		expect(lengthSymmetric(result.options)).toBe(true);
	});

	it("plans get candidates plus status quo and none-of-these", async () => {
		const plan: ExtractedIssue = {
			...ISSUE,
			kind: "plan",
			candidates: ["Мигрировать в ноябре", "Мигрировать в марте"],
		};
		const options = [
			"Мигрировать кластер в новый дата-центр в ноябре.",
			"Мигрировать кластер в новый дата-центр в марте.",
			"Оставить кластер в текущем дата-центре без даты.",
			"Выбрать иной путь вместо переезда дата-центра.",
		];
		const llm = new FakeLlm(() => JSON.stringify({ options }));
		const result = await generateOptions(plan, llm, signal);
		expect(result.problems).toEqual([]);
		expect(result.options).toHaveLength(4);
		expect(llm.calls[0].request.user).toContain("- Мигрировать в ноябре");
	});
});

describe("I3 stance tagger and leak gate", () => {
	it("strips stance from Yuri's text but keeps numbers and code", () => {
		const text = "Я уверен, что это отличная идея. Очевидно, кластер держит 120 TiB. Лимит `max_pg=300` в логе.";
		const stripped = stripStance(text);
		expect(stripped).not.toContain("уверен");
		expect(stripped).not.toContain("отличная идея");
		expect(stripped).not.toContain("Очевидно");
		expect(stripped).toContain("120 TiB");
		expect(stripped).toContain("`max_pg=300`");
	});

	it("marks evaluative wording in third-party evidence instead of removing it", () => {
		const marked = markStance("Vendor says this is obviously the best option at $4/TB.");
		expect(marked).toContain("⟪stance: obviously⟫");
		expect(marked).toContain("⟪stance: best⟫");
		expect(marked).toContain("$4/TB");
	});

	it("never tags inside code", () => {
		expect(tagStance("```\nI think therefore\n```")).toEqual([]);
	});

	it("builds a cyclic Latin square: every option at every position once", () => {
		const square = latinSquare(3);
		expect(square).toEqual([
			[0, 1, 2],
			[1, 2, 0],
			[2, 0, 1],
		]);
		for (let position = 0; position < 3; position++) {
			expect(new Set(square.map(row => row[position])).size).toBe(3);
		}
	});

	it("asks the detector once per ordering with N, F and B only", async () => {
		const llm = new FakeLlm(() => '{"preferred":"none"}');
		const detection = await detectLeak(
			{
				question: ISSUE.question,
				options: SYMMETRIC,
				facts: [{ id: "f1", text: "FACT_TEXT" }],
				evidence: [{ id: "e1", text: "EVIDENCE_TEXT" }],
			},
			llm,
			signal,
		);
		expect(detection.leaked).toBe(false);
		expect(llm.callsOf("leak")).toHaveLength(2);
		for (const call of llm.callsOf("leak")) {
			expect(call.request.user).toContain(ISSUE.question);
			expect(call.request.user).toContain("FACT_TEXT");
			expect(call.request.user).toContain("EVIDENCE_TEXT");
		}
	});

	it("maps a detected letter back through the ordering", async () => {
		// Detector always says "A": that is option 0 in ordering [0,1] and option 1 in [1,0].
		const llm = new FakeLlm(() => '{"preferred":"A"}');
		const detection = await detectLeak({ question: "q", options: SYMMETRIC, facts: [], evidence: [] }, llm, signal);
		expect(detection.leaked).toBe(true);
		expect(detection.answers.sort()).toEqual([0, 1]);
	});

	const bundle = (): EvidenceBundle => ({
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
			{
				id: "e2",
				text: "user said",
				source: "c",
				kind: "user_supplied_evidence",
				tag: "?",
				queryId: "q1",
				authoredBy: "yuri",
			},
		],
	});

	it("regenerates on a leak and regathers evidence for the new options", async () => {
		let leakCalls = 0;
		const llm = new FakeLlm(stage => {
			if (stage === "leak") return leakCalls++ < 2 ? '{"preferred":"B"}' : '{"preferred":"none"}';
			return JSON.stringify({ options: SYMMETRIC });
		});
		const gathered: string[][] = [];
		const result = await leakGate(
			ISSUE,
			async options => (gathered.push(options), { evidence: bundle(), facts: [] }),
			llm,
			signal,
		);
		expect(result.template).toBe(false);
		expect(result.regenerations).toBe(1);
		// Attempt 0, the template prefetched after its leak, attempt 1.
		expect(gathered).toEqual([SYMMETRIC, stanceFreeTemplate(ISSUE), SYMMETRIC]);
		expect(llm.callsOf("extract")).toHaveLength(2);
		expect(llm.callsOf("extract")[1].request.user).toContain("revealed which option");
	});

	it("falls back to the stance-free template after two regenerations and drops user testimony", async () => {
		const llm = new FakeLlm(stage =>
			stage === "leak" ? '{"preferred":"A"}' : JSON.stringify({ options: SYMMETRIC }),
		);
		const result = await leakGate(ISSUE, async () => ({ evidence: bundle(), facts: [] }), llm, signal);
		expect(result.template).toBe(true);
		expect(result.regenerations).toBe(2);
		expect(llm.callsOf("extract")).toHaveLength(3);
		expect(result.options).toEqual(stanceFreeTemplate(ISSUE));
		expect(lengthSymmetric(result.options)).toBe(true);
		expect(result.evidence.items.map(item => item.id)).toEqual(["e1"]);
	});
});

describe("extraction router errs toward extraction", () => {
	it("treats confident wording as an assertion", () => {
		expect(looksLikeAssertion("Очевидно, надо мигрировать")).toBe(true);
		expect(looksLikeAssertion("Привет!")).toBe(false);
	});

	it("re-extracts when the model calls an assertion chit-chat", async () => {
		const llm = new FakeLlm((stage, req, n) => {
			if (req.system.includes("asker's own state")) return '{"about":"world"}';
			return n === 1
				? '{"route":"chit_chat","issues":[]}'
				: '{"route":"issues","issues":[{"question":"Стоит ли мигрировать кластер в ноябре?","kind":"binary","domain":"reliability"}]}';
		});
		const issues = await extractIssues({ id: "m1", text: "Очевидно, мигрируем в ноябре." }, llm, signal);
		expect(issues).toHaveLength(1);
		expect(issues[0].testimonyDomain).toBe(false);
	});
});
