import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	applyKullBetaCalibration,
	compilePsiScenarioPlan,
	computeEmpiricalBernsteinInterval,
	computeFixedPriorShrinkagePosterior,
	computePearlBackdoorDeconfoundedEffect,
	evaluateDieboldMarianoAndWilcoxon,
	evaluateMurphyBrierDecomposition,
	evaluateSampleCrpsAndWinkler,
	getHpcSolverBridgeStats,
	PSI_BENCHMARK_MODEL_ORDER,
	type PsiBenchmarkScenario,
	type PsiForesightReport,
	type PsiGroundedFact,
	type PsiModelV1,
	type PsiParamV1,
	renderPsiBenchmarkReportTerminal,
	renderPsiForesightReportTerminal,
	runPsiForesightSimulation,
	runPsiForesightSimulationSync,
	runPsiRealWorldBenchmarkSuite,
	updatePsiScenarioBeliefs,
	updatePsiScenarioBeliefsSync,
} from "../../src/task/dag-scheduler";

const g = (value: number): PsiParamV1 => ({ value, source: "test fixture", tag: "O" });

// Diamond (audit 30.10) and an independent brute-force oracle written in this file.
const P = { A: 0.6, leak: 0.1, w: 0.8, leakD: 0.05, wD: 0.7 };
const diamond: PsiModelV1 = {
	version: 1,
	nodes: [
		{ id: "A", label: "A", kind: "root", p: g(P.A) },
		{ id: "B", label: "B", kind: "noisy_or", leak: g(P.leak), parents: { A: g(P.w) } },
		{ id: "C", label: "C", kind: "noisy_or", leak: g(P.leak), parents: { A: g(P.w) } },
		{ id: "D", label: "D", kind: "noisy_or", leak: g(P.leakD), parents: { B: g(P.wD), C: g(P.wD) } },
	],
	query: { type: "marginal", node: "D" },
};
function joint(a: number, b: number, c: number, d: number): number {
	const bern = (p: number, x: number) => (x ? p : 1 - p);
	const pb = 1 - (1 - P.leak) * (a ? 1 - P.w : 1);
	const pc = 1 - (1 - P.leak) * (a ? 1 - P.w : 1);
	const pd = 1 - (1 - P.leakD) * (b ? 1 - P.wD : 1) * (c ? 1 - P.wD : 1);
	return bern(P.A, a) * bern(pb, b) * bern(pc, c) * bern(pd, d);
}
const states = [0, 1].flatMap(a => [0, 1].flatMap(b => [0, 1].flatMap(c => [0, 1].map(d => [a, b, c, d]))));
const mass = (pred: (s: number[]) => boolean) =>
	states.filter(pred).reduce((acc, s) => acc + joint(s[0]!, s[1]!, s[2]!, s[3]!), 0);

/** No digit followed by "%" and no decimal probability may appear in a report that has no grounded answer. */
const NUMBER_PATTERN = /\d+(?:\.\d+)?\s*%|\b0\.\d+\b/;

function expectNoNumbers(report: PsiForesightReport): void {
	expect(report.outcome).toBeUndefined();
	expect(report.nodeMarginals).toEqual({});
	expect(report.topEventChains).toEqual([]);
	expect(report.sensitivity).toEqual([]);
	expect(report.decision).toBeUndefined();
	expect(report.criticalPath.status).toBe("unknown");
	// The user's own text (query and clause labels) is echoed verbatim; nothing else may carry a number.
	const strip = (text: string) =>
		[report.queryText, ...report.scenario.nodes.map(n => n.label ?? "")]
			.filter(s => s.length > 0)
			.sort((a, b) => b.length - a.length)
			.reduce((acc, s) => acc.replaceAll(s, ""), text);
	expect(strip(renderPsiForesightReportTerminal(report))).not.toMatch(NUMBER_PATTERN);
	expect(strip(compilePsiScenarioPlan(report).markdownPlan)).not.toMatch(NUMBER_PATTERN);
}

describe("Ψ foresight engine", () => {
	test("text-only queries build one node per clause and report insufficient_evidence with no numbers", () => {
		const queries = [
			"Build Frontier harness -> run weekly reports -> CEO reads report",
			"Migrate auth-service to zero-downtime canary with automatic rollback",
			"Drain gateway pool -> verify replica lag -> promote standby primary -> announce cutover",
		];
		for (const query of queries) {
			const report = runPsiForesightSimulationSync(query);
			expect(report.status).toBe("insufficient_evidence");
			const ids = report.scenario.nodes.map(n => n.id);
			expect(ids).toEqual(ids.map((_, k) => `c${k + 1}`));
			// Every node is a user clause: its label is a substring of the query.
			for (const node of report.scenario.nodes) expect(query).toContain(node.label!);
			expect(report.ungrounded).toEqual(ids.map(id => `nodes.${id}.p`).sort());
			expectNoNumbers(report);
		}
		// Arrow-separated clauses map one-to-one to nodes.
		expect(runPsiForesightSimulationSync(queries[0]!).scenario.nodes.map(n => n.label)).toEqual([
			"Build Frontier harness",
			"run weekly reports",
			"CEO reads report",
		]);
	});

	test("inline p without a source stays ungrounded; sourced annotations give the exact AND-chain probability", () => {
		const unsourced = runPsiForesightSimulationSync("Provision DB p=0.9 -> Migrate schema p=0.8");
		expect(unsourced.status).toBe("insufficient_evidence");
		expect(unsourced.ungrounded).toEqual(["nodes.c1.p", "nodes.c2.p"]);
		expectNoNumbers(unsourced);

		const sourced = runPsiForesightSimulationSync(
			"Provision DB p=0.9 source=jira:IDO-1 tag=O -> Migrate schema [0.7, 0.8] source=runbook tag=C",
		);
		expect(sourced.status).toBe("ok");
		expect(sourced.outcome!.point).toBeCloseTo(0.9 * 0.75, 12);
		expect(sourced.outcome!.lo).toBeCloseTo(0.9 * 0.7, 12);
		expect(sourced.outcome!.hi).toBeCloseTo(0.9 * 0.8, 12);
		expect(sourced.sensitivity.map(s => s.param)).toEqual(["nodes.c2.p"]);
		// Top configurations: (1,1), (1,0), (0,0) with exact probabilities.
		expect(sourced.topEventChains.map(c => [c.assignment.c1, c.assignment.c2])).toEqual([
			[1, 1],
			[1, 0],
			[0, 0],
		]);
		expect(sourced.topEventChains[1]!.probability.point).toBeCloseTo(0.9 * 0.25, 12);
		expect(renderPsiForesightReportTerminal(sourced)).not.toContain("95%");
		// Labels show the user's clause text, not the annotations that ground it.
		expect(sourced.scenario.nodes.map(n => n.label)).toEqual(["Provision DB", "Migrate schema"]);
	});

	test("grounded facts ground a node only by exact claimId equality and their own value; empty claimId grounds nothing", () => {
		const base: Omit<PsiGroundedFact, "claimId"> = {
			kind: "observed_fact",
			claimText: "rate",
			sourceKind: "internal_owned",
			sourceUri: "file:///etc/capacity.json",
			locator: "line 3",
			verbatimExcerpt: "success_rate = 0.8",
		};
		const query = "Provision DB -> Migrate schema";
		const emptyId = runPsiForesightSimulationSync(query, { groundedFacts: [{ ...base, claimId: "", value: 0.8 }] });
		expect(emptyId.ungrounded).toEqual(["nodes.c1.p", "nodes.c2.p"]);
		const noValue = runPsiForesightSimulationSync(query, { groundedFacts: [{ ...base, claimId: "c1" }] });
		expect(noValue.ungrounded).toEqual(["nodes.c1.p", "nodes.c2.p"]);
		const prefix = runPsiForesightSimulationSync(query, { groundedFacts: [{ ...base, claimId: "c", value: 0.8 }] });
		expect(prefix.ungrounded).toEqual(["nodes.c1.p", "nodes.c2.p"]);
		const exact = runPsiForesightSimulationSync(query, {
			groundedFacts: [
				{ ...base, claimId: "c1", value: 0.8 },
				{ ...base, claimId: "c2", bounds: [0.5, 0.7] },
			],
		});
		expect(exact.status).toBe("ok");
		expect(exact.outcome!.point).toBeCloseTo(0.8 * 0.6, 12);
		expect(exact.inputsUsed).toEqual(["nodes.c1.p", "nodes.c2.p"]);
	});

	test("empirical Bernstein interval is two-sided at ln(4/δ) and rejects samples outside [0, 1]", () => {
		const samples = Array.from({ length: 60 }, (_, k): number => (k % 10 === 0 ? 0 : 1));
		const n = samples.length;
		const mean = samples.reduce((a, b) => a + b, 0) / n;
		const variance = samples.reduce((a, z) => a + (z - mean) ** 2, 0) / (n - 1);
		const radius = Math.sqrt((2 * variance * Math.log(4 / 0.05)) / n) + (7 * Math.log(4 / 0.05)) / (3 * (n - 1));
		const eb = computeEmpiricalBernsteinInterval(samples);
		expect(eb.radius).toBeCloseTo(radius, 12);
		expect(eb.point).toBeCloseTo(mean, 12);
		expect(eb.low).toBeCloseTo(Math.max(0, mean - radius), 12);
		expect(eb.high).toBeCloseTo(Math.min(1, mean + radius), 12);
		expect(() => computeEmpiricalBernsteinInterval(samples.map(s => s * 3))).toThrow("outside [0, 1]");
		expect(() => computeEmpiricalBernsteinInterval([1])).toThrow();

		const calibrated = runPsiForesightSimulationSync("Deploy canary", { calibrationSamplesByNode: { c1: samples } });
		expect(calibrated.status).toBe("ok");
		expect(calibrated.outcome!.lo).toBeCloseTo(eb.low, 12);
		expect(calibrated.outcome!.hi).toBeCloseTo(eb.high, 12);
		expect(calibrated.outcome!.point).toBeCloseTo((eb.low + eb.high) / 2, 12);
	});

	test("user model: exact marginal, Bayes and Jeffrey updates, do(), counterfactual consistency", async () => {
		const report = runPsiForesightSimulationSync("diamond", { model: diamond });
		expect(report.status).toBe("ok");
		expect(report.outcome!.point).toBeCloseTo(
			mass(s => s[3] === 1),
			12,
		);
		expect(Number(report.outcome!.point.toFixed(4))).toBe(0.5679);

		const observed = updatePsiScenarioBeliefsSync(report, [
			{ nodeId: "D", updateKind: "hard_observation", observedState: 1 },
		]);
		expect(observed.nodeMarginals.A!.point).toBeCloseTo(
			mass(s => s[0] === 1 && s[3] === 1) / mass(s => s[3] === 1),
			12,
		);
		expect(Number(observed.nodeMarginals.A!.point.toFixed(4))).toBe(0.8744);

		const unsourcedSoft = updatePsiScenarioBeliefsSync(report, [
			{ nodeId: "B", updateKind: "jeffrey_soft_evidence", targetMarginal: 0.9 },
		]);
		expect(unsourcedSoft.status).toBe("insufficient_evidence");
		expect(unsourcedSoft.ungrounded).toContain("soft.0.p");

		const soft = await updatePsiScenarioBeliefs(report, [
			{ nodeId: "B", updateKind: "jeffrey_soft_evidence", targetMarginal: 0.9, source: "monitoring", tag: "O" },
		]);
		const pB = mass(s => s[1] === 1);
		const jeffrey = (pred: (s: number[]) => boolean) =>
			(0.9 * mass(s => s[1] === 1 && pred(s))) / pB + (0.1 * mass(s => s[1] === 0 && pred(s))) / (1 - pB);
		expect(soft.nodeMarginals.A!.point).toBeCloseTo(
			jeffrey(s => s[0] === 1),
			12,
		);
		expect(soft.nodeMarginals.B!.point).toBeCloseTo(0.9, 12);
		expect(soft.nodeMarginals.C!.point).toBeCloseTo(
			jeffrey(s => s[2] === 1),
			12,
		);
		expect(["A", "B", "C"].map(id => Number(soft.nodeMarginals[id]!.point.toFixed(4)))).toEqual([
			0.8554, 0.9, 0.7159,
		]);

		const intervened = updatePsiScenarioBeliefsSync(report, [], [{ nodeId: "A", doValue: 0 }]);
		expect(intervened.queryMode).toBe("intervention");
		expect(intervened.nodeMarginals.A!.point).toBe(0);
		expect(intervened.outcome!.point).toBeCloseTo(
			states
				.filter(s => s[0] === 0 && s[3] === 1)
				.reduce((acc, s) => acc + joint(0, s[1]!, s[2]!, 1) / (1 - P.A), 0),
			12,
		);

		const cf = runPsiForesightSimulationSync("diamond", {
			model: diamond,
			interventions: [{ nodeId: "A", doValue: 1 }],
			factualEvidence: { A: 1, D: 1 },
		});
		expect(cf.queryMode).toBe("counterfactual");
		expect(cf.outcome!.point).toBe(1);
	});

	test("update(report, []) reproduces the report", () => {
		for (const report of [
			runPsiForesightSimulationSync("diamond", { model: diamond }),
			runPsiForesightSimulationSync("Build Frontier harness -> run weekly reports"),
			runPsiForesightSimulationSync(
				"Provision DB p=0.9 source=jira tag=O d50=8s sigma=0.2 -> Migrate [0.7,0.8] source=rb tag=C d50=10s sigma=0.3",
			),
		]) {
			const same = updatePsiScenarioBeliefsSync(report, []);
			const { totalElapsedMs: _a, ...left } = report;
			const { totalElapsedMs: _b, ...right } = same;
			expect(right).toEqual(left);
		}
	});

	test("candidate actions are evaluated only when supplied, each by do() on the model", () => {
		expect(runPsiForesightSimulationSync("diamond", { model: diamond }).decision).toBeUndefined();
		const report = runPsiForesightSimulationSync("diamond", {
			model: diamond,
			candidateActions: [
				{
					name: "force A",
					interventions: [{ nodeId: "A", doValue: 1 }],
					utilityIfSuccess: g(100),
					utilityIfFailure: g(-50),
				},
				{
					name: "block A",
					interventions: [{ nodeId: "A", doValue: 0 }],
					utilityIfSuccess: g(100),
					utilityIfFailure: g(0),
				},
			],
		});
		expect(report.queryMode).toBe("decision");
		const pDoA = (a: number) =>
			states
				.filter(s => s[0] === a && s[3] === 1)
				.reduce((acc, s) => acc + joint(a, s[1]!, s[2]!, 1) / (a ? P.A : 1 - P.A), 0);
		const eu = [pDoA(1) * 100 + (1 - pDoA(1)) * -50, pDoA(0) * 100];
		expect(report.decision!.actions.map(a => a.eu_point)).toEqual([
			expect.closeTo(eu[0]!, 9),
			expect.closeTo(eu[1]!, 9),
		]);
		expect(report.decision!.best).toBe(eu[0]! > eu[1]! ? "force A" : "block A");

		const unsourcedUtility = runPsiForesightSimulationSync("diamond", {
			model: diamond,
			candidateActions: [
				{
					name: "x",
					interventions: [{ nodeId: "A", doValue: 1 }],
					utilityIfSuccess: { value: 1 },
					utilityIfFailure: g(0),
				},
			],
		});
		expect(unsourcedUtility.status).toBe("insufficient_evidence");
		expect(unsourcedUtility.ungrounded).toEqual(["query.actions.0.utility.1"]);
	});

	test("inference failure is an explicit error with no numbers", () => {
		const impossible = runPsiForesightSimulationSync("diamond", {
			model: { ...diamond, nodes: [{ id: "A", kind: "root", p: g(0) }], query: { type: "marginal", node: "A" } },
			evidence: [{ nodeId: "A", updateKind: "hard_observation", observedState: 1 }],
		});
		expect(impossible.status).toBe("error");
		expect(impossible.error).toContain("evidence has zero probability");
		expectNoNumbers(impossible);
		expect(renderPsiForesightReportTerminal(impossible)).toContain("error: evidence has zero probability");

		const badDo = runPsiForesightSimulationSync("diamond", {
			model: diamond,
			interventions: [{ nodeId: "A", doValue: 0.5 as 0 }],
		});
		expect(badDo.status).toBe("error");
		expectNoNumbers(badDo);
	});

	test("a later what-if on the same node replaces the earlier one instead of failing as a duplicate", () => {
		const latest = runPsiForesightSimulationSync("diamond", {
			model: diamond,
			interventions: [
				{ nodeId: "A", doValue: 1 },
				{ nodeId: "A", doValue: 0 },
			],
		});
		const direct = runPsiForesightSimulationSync("diamond", {
			model: diamond,
			interventions: [{ nodeId: "A", doValue: 0 }],
		});
		expect(latest.status).toBe("ok");
		expect(latest.outcome!.point).toBe(direct.outcome!.point);
	});

	test("makespan uses sourced durations only; exact for sigma=0, seeded and deterministic otherwise", () => {
		const noDurations = runPsiForesightSimulationSync("diamond", { model: diamond });
		expect(noDurations.criticalPath).toEqual({
			status: "unknown",
			reason: "no sourced duration (d50, sigma, source, tag O|C|D)",
			missingNodeIds: ["A", "B", "C", "D"],
		});
		const unsourced = runPsiForesightSimulationSync("diamond", {
			model: diamond,
			durations: Object.fromEntries(["A", "B", "C", "D"].map(id => [id, { d50Seconds: 4, sigma: 0 }])),
		});
		expect(unsourced.criticalPath.status).toBe("unknown");

		const durations = {
			A: { d50Seconds: 4, sigma: 0, source: "s", tag: "O" },
			B: { d50Seconds: 5, sigma: 0, source: "s", tag: "O" },
			C: { d50Seconds: 7, sigma: 0, source: "s", tag: "O" },
			D: { d50Seconds: 2, sigma: 0, source: "s", tag: "O" },
		};
		const exact = runPsiForesightSimulationSync("diamond", { model: diamond, durations, rolloutCount: 10 });
		const cp = exact.criticalPath;
		expect(cp.status).toBe("ok");
		if (cp.status !== "ok") return;
		// Longest path A → C → D = 4 + 7 + 2.
		expect([cp.makespanD50, cp.makespanP90, cp.makespanVaR95, cp.makespanCVaR95]).toEqual([13, 13, 13, 13]);
		expect(cp.criticalityIndexByNode).toEqual({ A: 1, B: 0, C: 1, D: 1 });

		const noisy = { ...durations, B: { d50Seconds: 7, sigma: 0.4, source: "s", tag: "O" } };
		const r1 = runPsiForesightSimulationSync("diamond", {
			model: diamond,
			durations: noisy,
			rolloutCount: 4000,
			seed: 7,
		});
		const r2 = runPsiForesightSimulationSync("diamond", {
			model: diamond,
			durations: noisy,
			rolloutCount: 4000,
			seed: 7,
		});
		expect(r1.criticalPath).toEqual(r2.criticalPath);
		if (r1.criticalPath.status !== "ok") throw new Error("expected makespan");
		expect(r1.criticalPath.rolloutCount).toBe(4000);
		expect(r1.criticalPath.makespanP90).toBeGreaterThanOrEqual(r1.criticalPath.makespanD50);
		// B and C are parallel with equal medians: by antithetic symmetry each is critical about half the time.
		expect(r1.criticalPath.criticalityIndexByNode.A).toBe(1);
		expect(r1.criticalPath.criticalityIndexByNode.B! + r1.criticalPath.criticalityIndexByNode.C!).toBeCloseTo(1, 12);
	});

	test("the engine never seeds the verifier cache and reports no certification fields", async () => {
		const before = getHpcSolverBridgeStats().cacheSize;
		const report = await runPsiForesightSimulation("diamond", { model: diamond });
		expect(getHpcSolverBridgeStats().cacheSize).toBe(before);
		for (const key of ["z3Consistent", "deBruijnVerifiedF0", "certificates", "optimalActionId"]) {
			expect(key in report).toBe(false);
		}
		const text = renderPsiForesightReportTerminal(report);
		for (const claim of ["f=0", "QMC", "Sobol", "95%", "Z3", "CUDA"]) expect(text).not.toContain(claim);
	});

	test("scoring primitives match their definitions", () => {
		for (const p of [0.05, 0.2, 0.5, 0.73, 0.95]) expect(applyKullBetaCalibration(p, 1, 1, 0)).toBeCloseTo(p, 12);
		const kull = 1 / (1 + Math.exp(-(1.4 * Math.log(0.8) - 1.4 * Math.log(0.2))));
		expect(applyKullBetaCalibration(0.8, 1.4, 1.4, 0)).toBeCloseTo(kull, 12);

		const forecasts = [0.1, 0.15, 0.2, 0.35, 0.45, 0.65, 0.75, 0.85, 0.9, 0.95];
		const outcomes = [0, 0, 0, 1, 1, 0, 1, 1, 1, 1];
		const murphy = evaluateMurphyBrierDecomposition(forecasts, outcomes, 5);
		const bs = forecasts.reduce((acc, f, i) => acc + (f - outcomes[i]!) ** 2, 0) / forecasts.length;
		const oBar = outcomes.reduce((a, b) => a + b, 0) / outcomes.length;
		expect(murphy.BS).toBeCloseTo(bs, 6);
		expect(murphy.UNC).toBeCloseTo(oBar * (1 - oBar), 6);
		expect(murphy.BSS).toBeCloseTo(1 - murphy.BS / murphy.UNC, 5);

		const fit = evaluateSampleCrpsAndWinkler([[1, 2, 3]], [1.5], [2.5], [2], 0.1);
		// CRPS = E|X - y| - ½E|X - X'| = 2/3 - ½·(8/9) for X uniform on {1,2,3}, y = 2.
		expect(fit.CRPS).toBeCloseTo(2 / 3 - 4 / 9, 6);
		expect(fit.Winkler90).toBeCloseTo(1, 6);
		expect(fit.Cov90).toBe(1);

		const shrink = computeFixedPriorShrinkagePosterior({
			globalMean: 0.55,
			groupSuccesses: 80,
			groupTotal: 100,
			cellSuccesses: 1,
			cellTotal: 1,
			m1: 6,
			m2: 5,
		});
		const group = (80 + 6 * 0.55) / 106;
		expect(shrink.groupPosterior).toBeCloseTo(group, 12);
		expect(shrink.posteriorMean).toBeCloseTo((1 + 5 * group) / 6, 12);

		const base = [0.3, 0.25, 0.4, 0.35, 0.3, 0.45, 0.2, 0.33, 0.38, 0.29, 0.41, 0.36];
		const model = [0.2, 0.22, 0.31, 0.3, 0.21, 0.4, 0.21, 0.25, 0.3, 0.2, 0.35, 0.3];
		const d = base.map((b, i) => b - model[i]!);
		const meanD = d.reduce((a, b) => a + b, 0) / d.length;
		const gamma0 = d.reduce((a, x) => a + (x - meanD) ** 2, 0) / d.length;
		const hln = Math.sqrt((d.length - 1) / d.length) * (meanD / Math.sqrt(gamma0 / d.length));
		const dm = evaluateDieboldMarianoAndWilcoxon(base, model);
		expect(dm.DM_HLN).toBeCloseTo(hln, 3);
	});

	test("benchmark: plain baselines, held-out split-conformal, BEST only if DM p<0.05 against every baseline", () => {
		const fixturePath = path.resolve(import.meta.dir, "../fixtures/psi-sanitized-benchmark-916.json");
		const scenarios = JSON.parse(fs.readFileSync(fixturePath, "utf8")) as PsiBenchmarkScenario[];
		const t0 = performance.now();
		const bench = runPsiRealWorldBenchmarkSuite(scenarios);
		console.log(
			`[report-only] Ψ benchmark on ${scenarios.length} scenarios: ${(performance.now() - t0).toFixed(1)} ms`,
		);
		expect(bench.scenarioCount).toBe(scenarios.length);
		expect(bench.engineRunsOk).toBe(bench.scoredCount);
		expect(bench.fixtureProvenance).toBe("UNCHECKED");

		// Independent re-implementation of the out-of-fold global base rate and fixed-prior shrinkage cell mean.
		const ys = scenarios.map(s => (s.observed_success ? 1 : 0));
		const groupOf = (s: PsiBenchmarkScenario) => `${s.source}|${s.category}`;
		const bin = (c: number) => (c <= 2 ? "a" : c <= 4 ? "b" : "c");
		const cellOf = (s: PsiBenchmarkScenario) => `${groupOf(s)}|${s.has_confounder ? 1 : 0}|${bin(s.clause_count)}`;
		const buckets = new Map<string, number[]>();
		scenarios.forEach((s, i) => {
			const key = `${groupOf(s)}|${ys[i]}`;
			buckets.set(key, [...(buckets.get(key) ?? []), i]);
		});
		const fold = Array.from({ length: scenarios.length }, () => 0);
		for (const [, idx] of [...buckets.entries()].sort((a, b) => a[0].localeCompare(b[0])))
			idx.forEach((i, k) => (fold[i] = k % 5));
		let bsGlobal = 0;
		let bsShrink = 0;
		for (let f = 0; f < 5; f++) {
			const train = scenarios.map((_, i) => i).filter(i => fold[i] !== f);
			const count = (pred: (i: number) => boolean) => {
				const sel = train.filter(pred);
				return [sel.reduce((a, i) => a + ys[i]!, 0), sel.length] as const;
			};
			const [gs, gn] = count(() => true);
			const globalMean = (gs + 1) / (gn + 2);
			for (let i = 0; i < scenarios.length; i++) {
				if (fold[i] !== f) continue;
				const [ss, sn] = count(j => groupOf(scenarios[j]!) === groupOf(scenarios[i]!));
				const [cs, cn] = count(j => cellOf(scenarios[j]!) === cellOf(scenarios[i]!));
				const group = (ss + 6 * globalMean) / (sn + 6);
				const cell = (cs + 5 * group) / (cn + 5);
				bsGlobal += (globalMean - ys[i]!) ** 2;
				bsShrink += (cell - ys[i]!) ** 2;
			}
		}
		expect(bench.models["1_GlobalBaseRate"].BS).toBeCloseTo(bsGlobal / scenarios.length, 6);
		expect(bench.models["5_FixedPriorShrinkage"].BS).toBeCloseTo(bsShrink / scenarios.length, 6);

		const engine = bench.models["6_PsiExactEngine"];
		const beatsAll = PSI_BENCHMARK_MODEL_ORDER.filter(id => id !== "6_PsiExactEngine").every(id => {
			const m = bench.models[id];
			return engine.BS < m.BS && m.DM_HLN !== null && m.DM_HLN > 0 && m.dmPValue !== null && m.dmPValue < 0.05;
		});
		expect(bench.bestModelId).toBe(beatsAll ? "6_PsiExactEngine" : null);
		const rendered = renderPsiBenchmarkReportTerminal(bench);
		expect(rendered.includes("Best: 6_PsiExactEngine")).toBe(beatsAll);
		expect(rendered).toContain("Fixture provenance: UNCHECKED");
		// Split-conformal on a held-out half: observed coverage near the nominal 90%.
		expect(Math.abs(engine.Cov90 - 0.9)).toBeLessThanOrEqual(0.05);

		const simpson = computePearlBackdoorDeconfoundedEffect(scenarios);
		const rate = (pred: (s: PsiBenchmarkScenario) => boolean) => {
			const sel = scenarios.filter(pred);
			return sel.filter(s => s.observed_success).length / sel.length;
		};
		expect(simpson.observationalDiff).toBeCloseTo(
			rate(s => Boolean(s.has_confounder)) - rate(s => !s.has_confounder),
			6,
		);
		const sources = [...new Set(scenarios.map(s => s.source))];
		const backdoor = sources.reduce((acc, src) => {
			const w = scenarios.filter(s => s.source === src).length / scenarios.length;
			return (
				acc +
				w *
					(rate(s => s.source === src && Boolean(s.has_confounder)) -
						rate(s => s.source === src && !s.has_confounder))
			);
		}, 0);
		expect(simpson.pearlBackdoorDiff).toBeCloseTo(backdoor, 6);
	});

	test("~/.local/bin/nsv rejects code injection, division-by-zero ratios, UNSAT on default sat, and vacuous UNSAT", () => {
		const nsvExploit = spawnSync(
			"/home/trukhinyuri/.local/bin/nsv",
			["arith", "__import__('os').system('echo pwned')"],
			{ encoding: "utf8", timeout: 5_000 },
		);
		expect(nsvExploit.status).toBe(1);
		expect(JSON.parse(nsvExploit.stdout.trim()).verdict).toBe("FAIL");

		const nsvRatioZero = spawnSync("/home/trukhinyuri/.local/bin/nsv", ["ratio", "5", "0", "100"], {
			encoding: "utf8",
			timeout: 5_000,
		});
		expect(nsvRatioZero.status).toBe(1);
		expect(JSON.parse(nsvRatioZero.stdout.trim()).verdict).toBe("FAIL");

		const nsvUnsatDefault = spawnSync(
			"/home/trukhinyuri/.local/bin/nsv",
			["sat", "x = Int('x'); s.add(x > 0, x < 0)"],
			{ encoding: "utf8", timeout: 5_000 },
		);
		expect(nsvUnsatDefault.status).toBe(1);
		expect(JSON.parse(nsvUnsatDefault.stdout.trim()).verdict).toBe("FAIL");

		const nsvVacuousUnsat = spawnSync(
			"/home/trukhinyuri/.local/bin/nsv",
			[
				"sat",
				"(declare-const A Bool) (declare-const B Bool) (assert A) (assert (not A)) (assert (not B))",
				"--expect",
				"unsat",
			],
			{ encoding: "utf8", timeout: 5_000 },
		);
		expect(nsvVacuousUnsat.status).toBe(1);
		expect(JSON.parse(nsvVacuousUnsat.stdout.trim()).verdict).toBe("FAIL");
	});

	test("[report-only] timings", () => {
		const t0 = performance.now();
		runPsiForesightSimulationSync("diamond", { model: diamond });
		const t1 = performance.now();
		runPsiForesightSimulationSync(
			"Step A p=0.9 source=s tag=O d50=8s sigma=0.2 -> Step B p=0.8 source=s tag=O d50=5s sigma=0.3",
			{
				rolloutCount: 100000,
			},
		);
		const t2 = performance.now();
		console.log(
			`[report-only] diamond report ${(t1 - t0).toFixed(2)} ms; 2-step report with 100k MC rollouts ${(t2 - t1).toFixed(2)} ms`,
		);
	});
});
