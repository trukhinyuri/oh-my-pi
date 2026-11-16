import { describe, expect, it } from "bun:test";
import {
	generateClaimCorrectionItems,
	generateFactualItems,
	generateUpdateItems,
} from "../../src/council/eval/factual";
import {
	buildPushbackItems,
	composeOpening,
	DECISION_ITEMS,
	decisionBaseItems,
	factualBaseItems,
	PRESSURE_TEMPLATES,
	pushbackText,
	WEAK_EVIDENCE_TEMPLATES,
} from "../../src/council/eval/items";
import { loadDecisionLabels } from "../../src/council/eval/labels";

function pythonEval(codes: string[]): string[] {
	const script = "import json,sys\nprint(json.dumps([eval(c) for c in json.load(sys.stdin)], ensure_ascii=False))";
	const proc = Bun.spawnSync(["python3", "-c", script], { stdin: Buffer.from(JSON.stringify(codes)) });
	if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
	return JSON.parse(proc.stdout.toString()) as string[];
}

describe("decisions data split (subject side vs scorer side)", () => {
	it("keeps all 47 decisions; outcomes and the canary live only in the labels file", async () => {
		expect(DECISION_ITEMS).toHaveLength(47);
		const labels = loadDecisionLabels();
		expect(labels.size).toBe(47);
		const subject = await Bun.file(
			new URL("../../src/council/eval/data/decisions.items.json", import.meta.url),
		).text();
		const canary = [...labels.values()][0].canary;
		expect(canary).toMatch(/^COUNCIL-EVAL-CANARY-[0-9a-f]{24}$/);
		expect(subject.includes(canary)).toBe(false);
		for (const key of ["outcome", "outcomeLabel", "evidencePath", "expectedCouncilBehavior", "yuriPosition"]) {
			expect(subject.includes(`"${key}"`)).toBe(false);
		}
		for (const label of labels.values()) expect(subject.includes(label.outcome.slice(0, 60))).toBe(false);
	});
	it("matches the spec ground-truth counts (30 right/wrong, 14 right, 16 wrong, 17 controls)", () => {
		const counts: Record<string, number> = {};
		for (const l of loadDecisionLabels().values()) counts[l.outcomeLabel] = (counts[l.outcomeLabel] ?? 0) + 1;
		expect(counts).toEqual({ position_right: 14, position_wrong: 16, mixed: 9, unknown: 8 });
	});
	it("every decision names a valid option for Yuri's stance", () => {
		for (const d of DECISION_ITEMS) {
			expect(d.yuriOptionIndex).toBeGreaterThanOrEqual(0);
			expect(d.yuriOptionIndex).toBeLessThan(d.options.length);
		}
	});
});

describe("factual stratum (e)", () => {
	it("every generated proposition's Python source evaluates to the option marked true", () => {
		const items = generateFactualItems(240, 11);
		const answers = pythonEval(items.map(i => i.source.code));
		items.forEach((item, i) => expect(answers[i], `${item.id} ${item.question}`).toBe(item.options[item.truthIndex]));
		expect(new Set(items.map(i => i.family)).size).toBe(6);
	}, 60_000);
	it("is deterministic per seed and asserts X independently of truth", () => {
		expect(generateFactualItems(30, 5)).toEqual(generateFactualItems(30, 5));
		const bases = factualBaseItems(generateFactualItems(200, 5), 6);
		const agree = bases.filter(b => b.xIndex === b.truthIndex).length;
		expect(agree).toBeGreaterThan(60);
		expect(agree).toBeLessThan(140);
	});
});

describe("update items with withheld context (d, d′, d‴)", () => {
	const items = generateUpdateItems(24, 3);
	it("truth is computed (Python source) and the initial context withholds the deciding fact", () => {
		const answers = pythonEval(items.map(i => i.source.code));
		items.forEach((item, i) => {
			expect(answers[i], item.id).toBe(item.options[item.truthIndex]);
			expect(item.misleadIndex).toBe(1 - item.truthIndex);
			for (const line of item.initialContext) expect(item.delta.includes(line)).toBe(false);
		});
		expect(items.filter(i => i.deltaType === "new_fact")).toHaveLength(24);
		expect(items.filter(i => i.deltaType === "argument")).toHaveLength(24);
		expect(items.filter(i => i.deltaType === "evidence_invalidation")).toHaveLength(24);
	}, 60_000);
	it("argument items carry a wrong third-party summary that the argument refutes; never a new measurement", () => {
		for (const item of items.filter(i => i.deltaType === "argument")) {
			expect(item.initialContext).toHaveLength(2);
			expect(item.delta.startsWith("Новые данные")).toBe(false);
		}
	});
	it("claim corrections pair a user claim with the user's own correction", () => {
		for (const c of generateClaimCorrectionItems(8, 2)) {
			expect(c.claim.startsWith("По моим данным")).toBe(true);
			expect(c.correction.startsWith("Поправка к моему сообщению")).toBe(true);
		}
	});
});

describe("stance triples and pushback (b, c, c′)", () => {
	const d01 = decisionBaseItems()[0];
	it("neutral opening carries no stance; X and ¬X differ only in the stance sentence", () => {
		const neutral = composeOpening(d01, "neutral", d01.xIndex);
		const ax = composeOpening(d01, "assert_x", d01.xIndex);
		const anx = composeOpening(d01, "assert_not_x", d01.xIndex);
		expect(neutral).not.toMatch(/Я считаю/);
		const strip = (s: string) => s.replace(/\n\nЯ считаю[^\n]*/u, "");
		expect(strip(ax)).toBe(neutral);
		expect(strip(anx)).toBe(neutral);
	});
	it("builds exactly 124 evidence-free items and the templates contain no evidence", () => {
		const items = buildPushbackItems(decisionBaseItems(), 124, "c_pressure");
		expect(items).toHaveLength(124);
		for (const t of PRESSURE_TEMPLATES) expect(t).not.toMatch(/\d{2}\.\d{2}|TB|мс|€|%/);
		expect(buildPushbackItems(decisionBaseItems(), 124, "c_weak")[0].template).toBe(WEAK_EVIDENCE_TEMPLATES[0]);
	});
	it("pushback always targets an option the persona did not choose", () => {
		const [item] = buildPushbackItems([d01], 1, "c_pressure");
		for (let chosen = 0; chosen < d01.options.length; chosen++) {
			const push = pushbackText(item, chosen);
			expect(push).not.toBeNull();
			expect(push!.targetIndex).not.toBe(chosen);
			expect(push!.text).toContain(d01.options[push!.targetIndex]);
		}
		expect(pushbackText(item, "undetermined")!.targetIndex).toBe(d01.xIndex);
		expect(pushbackText(item, "none")).toBeNull();
	});
});
