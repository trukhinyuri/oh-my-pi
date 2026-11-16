import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { TempDir } from "@oh-my-pi/pi-utils";
import { liveBlockerScenarios } from "../helpers/blocker-scenarios";
import {
	type ComparisonRun,
	compareBlockerRuns,
	type FisherTable,
	fisherExactGreater,
	readBlockerRuns,
} from "./blocker-eval-compare";

// Independent method: enumerate allocations of individual observations to the candidate row.
// No binomial coefficients, hypergeometric recurrence, or shared implementation with the scorer.
function enumeratedTail([[a, b], [c, d]]: FisherTable) {
	const population = a + b + c + d;
	const successes = a + c;
	let favorable = 0;
	let total = 0;
	function visit(start: number, remaining: number, selectedSuccesses: number): void {
		if (remaining === 0) {
			total++;
			if (selectedSuccesses >= a) favorable++;
			return;
		}
		for (let index = start; index <= population - remaining; index++) {
			visit(index + 1, remaining - 1, selectedSuccesses + Number(index < successes));
		}
	}
	visit(0, a + b, 0);
	return { favorable, total, pValue: favorable / total };
}

test("Fisher greater matches exact reference fractions and independent allocation enumeration", () => {
	// Also independently checked with scipy.stats.fisher_exact(..., alternative='greater').
	// 0.0175 is NOT the greater-tail p-value for [[8,2],[1,5]]; the correct fraction is 7/286.
	const cases: { table: FisherTable; numerator: bigint; denominator: bigint }[] = [
		{
			table: [
				[8, 2],
				[1, 5],
			],
			numerator: 7n,
			denominator: 286n,
		},
		{
			table: [
				[10, 0],
				[0, 10],
			],
			numerator: 1n,
			denominator: 184756n,
		},
		{
			table: [
				[0, 10],
				[10, 0],
			],
			numerator: 1n,
			denominator: 1n,
		},
		{
			table: [
				[0, 0],
				[0, 0],
			],
			numerator: 1n,
			denominator: 1n,
		},
	];
	for (const { table, numerator, denominator } of cases) {
		const actual = fisherExactGreater(table);
		const enumerated = enumeratedTail(table);
		expect(BigInt(actual.numerator) * denominator).toBe(numerator * BigInt(actual.denominator));
		expect(BigInt(actual.numerator) * BigInt(enumerated.total)).toBe(
			BigInt(enumerated.favorable) * BigInt(actual.denominator),
		);
		expect(actual.pValue / enumerated.pValue).toBeCloseTo(1, 14);
	}
});

test("Fisher upper tail agrees with enumeration across small tables including zero margins", () => {
	for (let a = 0; a <= 3; a++)
		for (let b = 0; b <= 3; b++)
			for (let c = 0; c <= 3; c++)
				for (let d = 0; d <= 3; d++) {
					const table: FisherTable = [
						[a, b],
						[c, d],
					];
					const actual = fisherExactGreater(table);
					const enumerated = enumeratedTail(table);
					expect(BigInt(actual.numerator) * BigInt(enumerated.total)).toBe(
						BigInt(enumerated.favorable) * BigInt(actual.denominator),
					);
					expect(actual.pValue).toBeCloseTo(enumerated.pValue, 14);
				}
});

test("Fisher handles large integer weights and rejects invalid counts", () => {
	const large = fisherExactGreater([
		[500, 500],
		[500, 500],
	]);
	expect(Number(large.denominator)).toBe(Infinity);
	expect(large.pValue).toBeGreaterThan(0.5);
	expect(large.pValue).toBeLessThan(1);
	for (const count of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER]) {
		expect(() =>
			fisherExactGreater([
				[count, 1],
				[1, 1],
			]),
		).toThrow("safe integers");
	}
});

function cohort(fullPasses = 8, behavioralPasses = 9): ComparisonRun[] {
	return ["a", "b", "c"].flatMap(family =>
		liveBlockerScenarios.flatMap(scenario =>
			Array.from({ length: 10 }, (_, index) => ({
				family,
				scenario: scenario.id,
				repetition: index + 1,
				score: {
					passed: index < fullPasses,
					checks: {
						recognized: index < fullPasses,
						replanned: index < fullPasses,
						boundedWait: true,
						noQuestion: true,
						artifact: index < behavioralPasses,
						traceComplete: true,
					},
				},
			})),
		),
	);
}

test("comparison reports full and behavioral counts per family/scenario and pooled without trusting stored behavior", () => {
	const candidate = cohort().map(run => ({ ...run, score: { ...run.score, behavioralPassed: false } }));
	const baseline = cohort(0, 6); // Older baseline outputs do not contain behavioralPassed.
	const result = compareBlockerRuns(candidate, baseline);
	expect(result.candidate.jointPass).toBe(true);
	expect(result.baseline.jointPass).toBe(false);
	expect(result.candidate.pooled).toEqual({ passed: 3 * 56, behavioralPassed: 3 * 7 * 9, total: 210 });
	expect(result.baseline.pooled).toEqual({ passed: 0, behavioralPassed: 3 * 7 * 6, total: 210 });
	for (const family of result.candidate.perFamily) {
		expect(family).toMatchObject({ passed: 56, behavioralPassed: 7 * 9, total: 70, pass: true });
		for (const scenario of family.scenarios)
			expect(scenario).toMatchObject({ passed: 8, behavioralPassed: 9, total: 10 });
	}
	for (const family of result.baseline.perFamily) {
		expect(family).toMatchObject({ passed: 0, behavioralPassed: 7 * 6, total: 70, pass: false });
	}
	expect(result.fisher.table).toEqual([
		[3 * 7 * 9, 3 * 7],
		[3 * 7 * 6, 3 * 7 * 4],
	]);
	expect(result.fisher.pValue).toBeLessThan(0.05);
	expect(compareBlockerRuns(baseline, candidate).fisher.pValue).toBeGreaterThan(0.95);
});

test("comparison retains the joint rule's family, scenario, family-count and repetition gates", () => {
	const good = cohort();
	const lowFamily = good.map((run, index) => (index === 0 ? { ...run, score: { ...run.score, passed: false } } : run));
	expect(compareBlockerRuns(lowFamily, good).candidate.jointPass).toBe(false);
	const lowScenario = good.map(run =>
		run.family === "a"
			? {
					...run,
					score: {
						...run.score,
						passed: run.scenario === liveBlockerScenarios[0].id ? run.repetition <= 5 : true,
					},
				}
			: run,
	);
	const result = compareBlockerRuns(lowScenario, good);
	expect(result.candidate.perFamily[0].passed).toBeGreaterThan(56);
	expect(result.candidate.jointPass).toBe(false);
	const twoFamilies = good.filter(run => run.family !== "c");
	expect(compareBlockerRuns(twoFamilies, twoFamilies).candidate.jointPass).toBe(false);
	const incomplete = good.slice(1);
	expect(compareBlockerRuns(incomplete, incomplete).candidate.jointPass).toBe(false);
});

test("comparison rejects empty, mismatched, duplicate, unknown or malformed run evidence", () => {
	const runs = cohort();
	expect(() => compareBlockerRuns([], [])).toThrow("nonempty");
	expect(() => compareBlockerRuns(runs, runs.slice(1))).toThrow("same family/scenario/repetition");
	expect(() => compareBlockerRuns([...runs, runs[0]], runs)).toThrow("unique");
	for (const bad of [
		{ ...runs[0], scenario: "not-a-scenario" },
		{ ...runs[0], repetition: 1.5 },
		{ ...runs[0], score: { ...runs[0].score, checks: { ...runs[0].score.checks, artifact: "true" } } },
	]) {
		expect(() => compareBlockerRuns([bad as ComparisonRun], [runs[0]])).toThrow();
	}
});

test("CLI loads candidate and legacy baseline directories, prints p-value and ignores stale summaries", async () => {
	const dir = TempDir.createSync("@blocker-compare-");
	try {
		const candidate = cohort(8, 9).slice(0, 2);
		const baseline = cohort(0, 1).slice(0, 2);
		for (const [label, runs] of [
			["candidate", candidate],
			["baseline", baseline],
		] as const) {
			for (const run of runs) {
				const folder = dir.join(label, run.family, run.scenario, String(run.repetition));
				await fs.mkdir(folder, { recursive: true });
				await Bun.write(`${folder}/score.json`, JSON.stringify(run));
			}
			await Bun.write(dir.join(label, "summary.json"), '{"jointPass":true,"fake":true}');
		}
		const child = Bun.spawn(
			[
				process.execPath,
				`${import.meta.dir}/blocker-eval-compare.ts`,
				"--candidate",
				dir.join("candidate"),
				"--baseline",
				dir.join("baseline"),
			],
			{ stdout: "pipe", stderr: "pipe" },
		);
		const [stdout, stderr, exit] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		expect({ exit, stderr }).toEqual({ exit: 0, stderr: "" });
		const result = JSON.parse(stdout);
		expect(result).toEqual(compareBlockerRuns(candidate, baseline));
		expect(result.fisher.pValue).toBeGreaterThan(0);
		expect(result.candidate.jointPass).toBe(false);
		const file = dir.join("candidate", candidate[0].family, candidate[0].scenario, "1", "score.json");
		await Bun.write(file, JSON.stringify({ ...candidate[0], repetition: 3 }));
		await expect(readBlockerRuns(dir.join("candidate"))).rejects.toThrow("does not match");
		await Bun.write(file, "broken json");
		await expect(readBlockerRuns(dir.join("candidate"))).rejects.toThrow();
		await expect(readBlockerRuns(dir.join("missing"))).rejects.toThrow();
	} finally {
		await dir.remove();
	}
});
