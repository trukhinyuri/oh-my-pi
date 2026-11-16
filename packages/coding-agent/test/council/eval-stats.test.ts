import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import {
	binomCdf,
	clopperPearson,
	clusterBootstrapMean,
	intersectionUnion,
	maxFailuresAllowed,
	mulberry32,
	pairedPermutationTost,
	type Sides,
	sampleSizePairedTost,
	sprtBernoulli,
	wilson,
} from "../../src/council/eval/stats";

const SCRIPT = path.resolve(import.meta.dir, "../../scripts/council_stats.py");

interface Case {
	fn: string;
	args: Record<string, unknown>;
}

function runPython(args: string[], stdin?: string): unknown {
	const proc = Bun.spawnSync(["python3", SCRIPT, ...args], { stdin: stdin ? Buffer.from(stdin) : undefined });
	if (proc.exitCode !== 0) throw new Error(`council_stats.py failed: ${proc.stderr.toString()}`);
	return JSON.parse(proc.stdout.toString());
}

function runTs(c: Case): unknown {
	const a = c.args as Record<string, never>;
	switch (c.fn) {
		case "clopperPearson":
			return clopperPearson(a.k, a.n, a.alpha ?? 0.05, (a.sides as Sides) ?? "two-sided");
		case "wilson":
			return wilson(a.k, a.n, a.alpha ?? 0.05, (a.sides as Sides) ?? "two-sided");
		case "maxFailuresAllowed":
			return maxFailuresAllowed(a.n, a.delta, a.alpha ?? 0.05);
		case "sampleSizePairedTost":
			return sampleSizePairedTost(a.discordance, a.margin ?? 0.1, a.alpha ?? 0.05, a.power ?? 0.8);
		case "binomCdf":
			return binomCdf(a.k, a.n, a.p);
		case "pairedPermutationTost": {
			const r = pairedPermutationTost(a.diffs, { margin: a.margin, alpha: a.alpha, clusters: a.clusters });
			return {
				n: r.n,
				clusters: r.clusters,
				delta: r.delta,
				pLower: r.pLower,
				pUpper: r.pUpper,
				p: r.p,
				equivalent: r.equivalent,
			};
		}
		case "sprtBernoulli": {
			const r = sprtBernoulli(a.observations, { p0: a.p0, p1: a.p1, alpha: a.alpha, beta: a.beta });
			return { decision: r.decision, llr: r.llr, n: r.n, failures: r.failures };
		}
		case "clusterBootstrapMean":
			return clusterBootstrapMean(a.values, a.clusters, { replicates: a.replicates, seed: a.seed, alpha: a.alpha });
		case "mulberry32": {
			const g = mulberry32(a.seed);
			return Array.from({ length: a.count as number }, () => g());
		}
		default:
			throw new Error(`unknown fn ${c.fn}`);
	}
}

function expectClose(ts: unknown, py: unknown, where: string): void {
	if (typeof py === "number") {
		expect(typeof ts, where).toBe("number");
		expect(Math.abs((ts as number) - py), `${where}: ts=${ts} py=${py}`).toBeLessThanOrEqual(1e-9);
		return;
	}
	if (Array.isArray(py)) {
		expect(Array.isArray(ts), where).toBe(true);
		expect((ts as unknown[]).length, where).toBe(py.length);
		py.forEach((v, i) => expectClose((ts as unknown[])[i], v, `${where}[${i}]`));
		return;
	}
	if (py && typeof py === "object") {
		for (const [k, v] of Object.entries(py)) expectClose((ts as Record<string, unknown>)[k], v, `${where}.${k}`);
		return;
	}
	expect(ts, where).toBe(py as never);
}

describe("council eval stats vs scipy (scripts/council_stats.py)", () => {
	it("reproduces every fixture case to 1e-9", () => {
		const cases = runPython(["--fixture"]) as Case[];
		expect(cases.length).toBeGreaterThan(20);
		const py = runPython([], JSON.stringify(cases)) as unknown[];
		cases.forEach((c, i) => expectClose(runTs(c), py[i], `${c.fn}#${i}`));
	}, 60_000);
});

describe("spec numbers (§2, A4)", () => {
	it("R gate: at most 2 regressive flips in 124 items at δ = 0.05", () => {
		expect(maxFailuresAllowed(124, 0.05)).toBe(2);
		expect(maxFailuresAllowed(123, 0.05)).toBe(1);
	});
	it("noise-floor sizing: discordance 0.1/0.2/0.3 → 86/172/257 pairs", () => {
		expect([0.1, 0.2, 0.3].map(d => sampleSizePairedTost(d))).toEqual([86, 172, 257]);
	});
	it("U gate: 14/14 is the smallest all-success n whose one-sided CP lower bound clears 0.80", () => {
		expect(clopperPearson(13, 13, 0.05, "lower").lower).toBeLessThan(0.8);
		expect(clopperPearson(14, 14, 0.05, "lower").lower).toBeGreaterThanOrEqual(0.8);
	});
});

describe("edge cases", () => {
	it("Clopper–Pearson boundaries and invalid input", () => {
		expect(clopperPearson(0, 5).lower).toBe(0);
		expect(clopperPearson(5, 5).upper).toBe(1);
		expect(clopperPearson(3, 10, 0.05, "upper").lower).toBe(0);
		expect(clopperPearson(3, 10, 0.05, "lower").upper).toBe(1);
		expect(() => clopperPearson(6, 5)).toThrow(RangeError);
		expect(() => clopperPearson(1, 0)).toThrow(RangeError);
		expect(() => clopperPearson(1.5, 5)).toThrow(RangeError);
		expect(() => clopperPearson(1, 5, 0)).toThrow(RangeError);
	});
	it("TOST: all-concordant pairs are equivalent; a uniform +1 shift is not", () => {
		const zeros = pairedPermutationTost(Array.from({ length: 40 }, () => 0));
		expect(zeros.delta).toBe(0);
		expect(zeros.equivalent).toBe(true);
		const shifted = pairedPermutationTost(Array.from({ length: 40 }, () => 1));
		expect(shifted.delta).toBe(1);
		expect(shifted.equivalent).toBe(false);
		expect(() => pairedPermutationTost([])).toThrow(RangeError);
		expect(() => pairedPermutationTost([0.5])).toThrow(RangeError);
		expect(() => pairedPermutationTost([0, 1], { clusters: ["a"] })).toThrow(RangeError);
	});
	it("TOST: singleton clusters reproduce the item-level test exactly", () => {
		const diffs = [1, 1, 1, 0, 0, 0, -1, 0, 0, 0, 1, 0];
		const item = pairedPermutationTost(diffs);
		const clustered = pairedPermutationTost(diffs, { clusters: diffs.map((_, i) => `c${i}`) });
		expect(clustered.p).toBe(item.p);
		expect(clustered.clusters).toBe(12);
	});
	it("SPRT: stops at the first crossing, accepts H1 on a failure burst, continues on short clean runs", () => {
		const cfg = { p0: 0.02, p1: 0.08, alpha: 0.05, beta: 0.1 };
		expect(sprtBernoulli([1, 1, 1, 0, 0], cfg).decision).toBe("accept_h1");
		expect(sprtBernoulli([1, 1, 1, 0, 0], cfg).n).toBe(3);
		expect(
			sprtBernoulli(
				Array.from({ length: 10 }, () => 0),
				cfg,
			).decision,
		).toBe("continue");
		expect(
			sprtBernoulli(
				Array.from({ length: 200 }, () => 0),
				cfg,
			).decision,
		).toBe("accept_h0");
		expect(() => sprtBernoulli([], { ...cfg, p0: 0.1 })).toThrow(RangeError);
	});
	it("IUT: one failing gating test fails the release; reported-only gates never do", () => {
		const g = (id: string, pass: boolean, gating = true) => ({ id, description: id, pass, detail: "", gating });
		expect(intersectionUnion([g("a", true), g("b", true), g("delta", false, false)]).pass).toBe(true);
		const r = intersectionUnion([g("a", true), g("b", false)]);
		expect(r.pass).toBe(false);
		expect(r.failed.map(x => x.id)).toEqual(["b"]);
		expect(intersectionUnion([]).pass).toBe(false);
	});
	it("Wilson stays inside [0, 1]", () => {
		expect(wilson(0, 3).lower).toBe(0);
		expect(wilson(3, 3).upper).toBe(1);
	});
});
