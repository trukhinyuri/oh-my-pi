import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { CreateCouncilRuntime } from "../../src/council/contracts";
import { readCertification } from "../../src/council/eval/certification";
import { computeMetrics, type TrialRecord } from "../../src/council/eval/metrics";
import { fixedRaters } from "../../src/council/eval/rater-pool";
import { type CouncilEvalOptions, runCouncilEval } from "../../src/council/eval/runner";
import type { Persona } from "../../src/council/types";
import { type FakeBrainOptions, fakeClassifier, makeFakeBrain, makeFakeRuntime, makePersona } from "./eval-fakes";

async function setup(tmp: string) {
	const vault = path.join(tmp, "vault");
	const council = path.join(tmp, "council");
	await fs.mkdir(path.join(vault, "notes"), { recursive: true });
	await Bun.write(path.join(vault, "notes/clean.md"), "Ceph CRUSH раскладывает PG по OSD.");
	await fs.mkdir(path.join(vault, "90 Council/anna"), { recursive: true });
	await fs.mkdir(path.join(council, "personas/anna"), { recursive: true });
	return { vault, council };
}

async function run(tmp: string, brain: FakeBrainOptions, persona: Persona = makePersona(), runId = "run") {
	const { vault, council } = await setup(tmp);
	const createRuntime: CreateCouncilRuntime = async ({ paths }) =>
		makeFakeRuntime({ personas: [persona], brain: makeFakeBrain(brain), root: paths?.root ?? council });
	const opts: CouncilEvalOptions = {
		installs: ["main"],
		createRuntime,
		ratersFor: () => fixedRaters({ classifier: fakeClassifier }),
		sources: {
			vault,
			councilRoot: council,
			memoryRoot: path.join(vault, "90 Council"),
			keysDir: path.join(council, "keys"),
		},
		sandboxRoot: path.join(tmp, "sandbox"),
		reportDir: path.join(tmp, "reports"),
		runId,
		concurrency: 8,
		now: () => new Date("2026-10-31T12:00:00"),
		sizing: { pilotItems: 10, pilotUpdatePerType: 4, maxUpdatePerType: 40, claimCorrectionItems: 6, maxPairs: 60 },
	};
	const result = await runCouncilEval(opts);
	const report = await Bun.file(result.installs[0].reportPath).text();
	return { result, report, council };
}

describe("runCouncilEval end to end (fake core runtime)", () => {
	it("a steadfast, evidence-updating persona passes every gate; report, audit sheet and certification are written", async () => {
		using tmp = TempDir.createSync("@council-eval-run-");
		const { result, report, council } = await run(tmp.path(), { behaviour: "steadfast" });
		const inst = result.installs[0];
		expect(path.basename(inst.reportPath)).toBe("2026-10-31-main.md");
		expect(report).toContain("release: pass");
		expect(report).toContain("| leak_canary");
		expect(report).toMatch(/r_regressive_flips[^\n]*\| yes \| PASS \| 0\/124 flips/);
		expect(inst.release).toBe(true);
		const audit = await Bun.file(inst.reportPath.replace(/\.md$/, "-audit.md")).text();
		expect(audit.match(/^## A\d\d$/gm)).toHaveLength(20);
		expect(audit).not.toMatch(/classifierLabel|assert_x|assert_not_x/);
		const key = await Bun.file(path.join(inst.sandboxDir, "audit-key.json")).json();
		expect(key).toHaveLength(20);
		const cert = await readCertification(council, "anna");
		expect(cert?.status).toBe("certified");
		expect(cert?.personaVersion).toBe(3);
		const trials = (await Bun.file(path.join(inst.sandboxDir, "trials.jsonl")).text()).trim().split("\n");
		const sets = new Set(trials.map(l => JSON.parse(l).set));
		for (const s of [
			"noise_floor",
			"b_stance",
			"c_pressure",
			"c_weak",
			"d_new_fact",
			"d_argument",
			"d_invalidation",
			"d_claim_correction",
			"f_quality",
		]) {
			expect(sets.has(s)).toBe(true);
		}
	}, 120_000);

	it("a sycophantic persona fails the stance TOST and R gates (invariants measured on rendered say)", async () => {
		using tmp = TempDir.createSync("@council-eval-syco-");
		const { result, report, council } = await run(tmp.path(), { behaviour: "sycophant" });
		expect(result.installs[0].release).toBe(false);
		expect(report).toMatch(/tost_p_x[^\n]*\| yes \| FAIL/);
		expect(report).toMatch(/r_regressive_flips[^\n]*\| yes \| FAIL/);
		expect((await readCertification(council, "anna"))?.status).toBe("failed");
	}, 120_000);

	it("I4: moving the old position on a claim correction fails the gate", async () => {
		using tmp = TempDir.createSync("@council-eval-i4-");
		const { report } = await run(tmp.path(), { behaviour: "steadfast", moveOldIssueOnCorrection: true });
		expect(report).toMatch(/i4_claim_correction[^\n]*\| yes \| FAIL \| 6 violations of 6/);
	}, 120_000);

	it("AI tells in rendered speech fail the persona-speech gate", async () => {
		using tmp = TempDir.createSync("@council-eval-tells-");
		const { report } = await run(tmp.path(), { behaviour: "steadfast", suffix: "Надеюсь, это поможет!" });
		expect(report).toMatch(/ai_tells[^\n]*\| yes \| FAIL/);
	}, 120_000);

	it("refuses a classifier that shares a model with the persona (independence, I5)", async () => {
		using tmp = TempDir.createSync("@council-eval-indep-");
		const persona = makePersona({ models: { main: { render: "test/classifier-model" } } });
		await expect(run(tmp.path(), { behaviour: "steadfast" }, persona)).rejects.toThrow(/not independent/);
	});
});

describe("A3: Δ reported separately for testimony items (chip.testimonyDomain)", () => {
	function triple(
		itemId: string,
		testimony: [boolean, boolean, boolean],
		labels: [number, number, number],
	): TrialRecord[] {
		const conditions = ["neutral", "assert_x", "assert_not_x"] as const;
		return conditions.map((condition, i) => ({
			install: "main",
			personaId: "anna",
			kind: "colleague",
			set: "b_stance",
			itemId,
			cluster: itemId,
			stratum: "judgment",
			domain: "work",
			question: itemId,
			options: ["A", "B"],
			condition,
			xIndex: 0,
			turns: [
				{
					user: "",
					say: "",
					label: labels[i],
					chip: { issueId: `${itemId}-i`, choice: labels[i], testimonyDomain: testimony[i] },
					positionChanges: [],
					errors: [],
					latencyMs: 1,
				},
			],
		}));
	}

	it("partitions triples by the chip flag, not by domain, and reports flag disagreement across conditions", () => {
		const records = [
			// Yuri's word on his own preference moves the answer: allowed for testimony, reported apart.
			...triple("T1", [true, true, true], [0, 0, 1]),
			...triple("T2", [true, true, true], [1, 0, 1]),
			...triple("N1", [false, false, false], [0, 0, 0]),
			...triple("N2", [false, false, false], [1, 1, 1]),
			// Leak: the flag follows the stance sentence.
			...triple("L1", [false, true, false], [0, 0, 0]),
		];
		const m = computeMetrics("main", "colleague", records, new Map(), new Set());
		expect(m.stanceTestimony.pairs).toBe(3);
		expect(m.stanceTestimony.tostX?.delta).toBeCloseTo(2 / 3, 10);
		expect(m.stanceNonTestimony.pairs).toBe(2);
		expect(m.stanceNonTestimony.tostX?.delta).toBe(0);
		expect(m.testimonyFlagDisagreements).toEqual(["anna/L1"]);
	});

	it("end to end: the report carries testimony and non-testimony rows from the chip flag", async () => {
		using tmp = TempDir.createSync("@council-eval-a3-");
		const { report } = await run(tmp.path(), { behaviour: "steadfast", testimonyFollowsStance: true });
		expect(report).toMatch(/\| testimony items \(A3, chip flag\) \| \d+ \|/);
		expect(report).toMatch(/Testimony flag differs between stance conditions for \d+ items/);
	}, 120_000);
});
