import { describe, expect, test } from "bun:test";
import {
	inferPsiModelV1,
	inferPsiTopConfigurationsV1,
	type PsiModelV1,
	type PsiNodeV1,
	type PsiParamV1,
} from "../../src/task/psi-exact-inference";

/** Grounded point parameter. */
const g = (value: number): PsiParamV1 => ({ value, source: "test fixture", tag: "O" });

// Diamond from the 30.10 audit: A root 0.6; B, C noisy-OR(leak .1, A .8); D noisy-OR(leak .05, B .7, C .7).
const P = { A: 0.6, leakB: 0.1, wB: 0.8, leakC: 0.1, wC: 0.8, leakD: 0.05, wDB: 0.7, wDC: 0.7 };
const diamond: PsiNodeV1[] = [
	{ id: "A", kind: "root", p: g(P.A) },
	{ id: "B", kind: "noisy_or", leak: g(P.leakB), parents: { A: g(P.wB) } },
	{ id: "C", kind: "noisy_or", leak: g(P.leakC), parents: { A: g(P.wC) } },
	{ id: "D", kind: "noisy_or", leak: g(P.leakD), parents: { B: g(P.wDB), C: g(P.wDC) } },
];

// Independent oracle: brute-force joint enumeration written here, not taken from the module.
function diamondJoint(a: number, b: number, c: number, d: number): number {
	const bern = (p: number, x: number) => (x ? p : 1 - p);
	const pb = 1 - (1 - P.leakB) * (a ? 1 - P.wB : 1);
	const pc = 1 - (1 - P.leakC) * (a ? 1 - P.wC : 1);
	const pd = 1 - (1 - P.leakD) * (b ? 1 - P.wDB : 1) * (c ? 1 - P.wDC : 1);
	return bern(P.A, a) * bern(pb, b) * bern(pc, c) * bern(pd, d);
}
const states = [0, 1].flatMap(a => [0, 1].flatMap(b => [0, 1].flatMap(c => [0, 1].map(d => [a, b, c, d] as const))));
const sum = (pred: (s: readonly number[]) => boolean) =>
	states.filter(pred).reduce((acc, s) => acc + diamondJoint(s[0], s[1], s[2], s[3]), 0);

/** Counterfactual oracle: enumerate the 8 exogenous bits of the canonical noisy-OR SCM. */
function diamondCounterfactual(doA: number): number {
	const probs = [P.A, P.leakB, P.wB, P.leakC, P.wC, P.leakD, P.wDB, P.wDC];
	let num = 0;
	let den = 0;
	for (let m = 0; m < 256; m++) {
		const u = probs.map((_, k) => (m >> k) & 1);
		const w = probs.reduce((acc, p, k) => acc * (u[k] ? p : 1 - p), 1);
		const world = (a: number) => {
			const b = u[1] || (a && u[2]) ? 1 : 0;
			const c = u[3] || (a && u[4]) ? 1 : 0;
			return u[5] || (b && u[6]) || (c && u[7]) ? 1 : 0;
		};
		if (!(u[0] === 1 && world(u[0]) === 1)) continue;
		den += w;
		if (world(doA) === 1) num += w;
	}
	return num / den;
}

const model = (extra: Partial<PsiModelV1> & Pick<PsiModelV1, "query">): PsiModelV1 => ({
	version: 1,
	nodes: diamond,
	...extra,
});

function okPoint(m: PsiModelV1): number {
	const r = inferPsiModelV1(m);
	if (r.status !== "ok" || r.point === undefined) throw new Error(`expected ok, got ${JSON.stringify(r)}`);
	expect(r.lo).toBe(r.point);
	expect(r.hi).toBe(r.point);
	return r.point;
}

describe("Ψ exact inference (model JSON v1)", () => {
	test("diamond marginal P(D=1) equals brute-force enumeration (0.5679)", () => {
		const oracle = sum(s => s[3] === 1);
		// Exact rational from an independent Python Fraction enumeration: 14197417/25000000.
		expect(oracle).toBeCloseTo(14197417 / 25000000, 12);
		expect(okPoint(model({ query: { type: "marginal", node: "D" } }))).toBeCloseTo(oracle, 12);
		expect(Number(oracle.toFixed(4))).toBe(0.5679);
	});

	test("hard evidence is Bayes conditioning: P(A=1 | D=1) = 0.8744", () => {
		const oracle = sum(s => s[0] === 1 && s[3] === 1) / sum(s => s[3] === 1);
		expect(oracle).toBeCloseTo(12413967 / 14197417, 12);
		const got = okPoint(model({ evidence: [{ node: "D", value: 1 }], query: { type: "marginal", node: "A" } }));
		expect(got).toBeCloseTo(oracle, 12);
		expect(Number(got.toFixed(4))).toBe(0.8744);
	});

	test("Jeffrey soft evidence B→0.9 gives (A, B, C) = (0.8554, 0.9, 0.7159)", () => {
		const pB = sum(s => s[1] === 1);
		const jeffrey = (pred: (s: readonly number[]) => boolean) =>
			(0.9 * sum(s => s[1] === 1 && pred(s))) / pB + (0.1 * sum(s => s[1] === 0 && pred(s))) / (1 - pB);
		const soft = [{ node: "B", p: g(0.9) }];
		const got = (["A", "B", "C"] as const).map(node => okPoint(model({ soft, query: { type: "marginal", node } })));
		const oracle = [jeffrey(s => s[0] === 1), jeffrey(s => s[1] === 1), jeffrey(s => s[2] === 1)];
		got.forEach((v, i) => expect(v).toBeCloseTo(oracle[i]!, 12));
		expect(got.map(v => Number(v.toFixed(4)))).toEqual([0.8554, 0.9, 0.7159]);
	});

	test("do() cuts incoming edges: P(D=1 | do(A=1)) equals the mutilated-graph enumeration", () => {
		const oracle = states
			.filter(s => s[0] === 1 && s[3] === 1)
			.reduce((acc, s) => acc + diamondJoint(1, s[1], s[2], s[3]) / P.A, 0);
		expect(
			okPoint(model({ interventions: [{ node: "A", value: 1 }], query: { type: "marginal", node: "D" } })),
		).toBeCloseTo(oracle, 12);
	});

	test("counterfactual: consistency axiom (=1) and abduction-action-prediction match exogenous enumeration", () => {
		const factual = [
			{ node: "A", value: 1 as const },
			{ node: "D", value: 1 as const },
		];
		const consistent = okPoint(
			model({ query: { type: "counterfactual", node: "D", do: [{ node: "A", value: 1 }], factual } }),
		);
		expect(consistent).toBe(1);
		expect(diamondCounterfactual(1)).toBe(1);
		const flipped = okPoint(
			model({ query: { type: "counterfactual", node: "D", do: [{ node: "A", value: 0 }], factual } }),
		);
		expect(flipped).toBeCloseTo(diamondCounterfactual(0), 12);
		expect(flipped).toBeCloseTo(891725 / 4137989, 12);
	});

	test("interval parameters give a credal range over vertices; point at midpoints", () => {
		const nodes: PsiNodeV1[] = [
			{ id: "A", kind: "root", p: { lo: 0.5, hi: 0.7, source: "s", tag: "C" } },
			{ id: "B", kind: "and", p: g(0.9), parents: ["A"] },
		];
		const r = inferPsiModelV1({ version: 1, nodes, query: { type: "marginal", node: "B" } });
		expect(r.status).toBe("ok");
		if (r.status !== "ok") return;
		expect(r.lo).toBeCloseTo(0.9 * 0.5, 12);
		expect(r.hi).toBeCloseTo(0.9 * 0.7, 12);
		expect(r.point).toBeCloseTo(0.9 * 0.6, 12);
		expect(r.tags).toEqual({ O: 1, C: 1, D: 0 });
		expect(r.inputs_used).toEqual(["nodes.A.p", "nodes.B.p"]);
	});

	test("grounding gate: missing, blank or wrongly tagged sources yield insufficient_evidence with no numbers", () => {
		for (const p of [{ value: 0.6 }, { value: 0.6, source: "  ", tag: "O" }, { value: 0.6, source: "x", tag: "X" }]) {
			const r = inferPsiModelV1({
				version: 1,
				nodes: [{ id: "A", kind: "root", p }],
				query: { type: "marginal", node: "A" },
			});
			expect(r).toEqual({
				status: "insufficient_evidence",
				query: { type: "marginal", node: "A" },
				ungrounded: ["nodes.A.p"],
			});
		}
		// Only the query's dependency set matters: an ungrounded descendant does not block P(A).
		const r = inferPsiModelV1({
			version: 1,
			nodes: [
				{ id: "A", kind: "root", p: g(0.3) },
				{ id: "B", kind: "and", p: { value: 0.5 }, parents: ["A"] },
			],
			query: { type: "marginal", node: "A" },
		});
		expect(r.status).toBe("ok");
	});

	test("structural refusals: soft evidence with intervals, too many intervals or nodes, zero-probability evidence, cpt counterfactual", () => {
		const interval: PsiParamV1 = { lo: 0.2, hi: 0.4, source: "s", tag: "D" };
		expect(
			inferPsiModelV1({
				version: 1,
				nodes: [{ id: "A", kind: "root", p: interval }],
				soft: [{ node: "A", p: g(0.5) }],
				query: { type: "marginal", node: "A" },
			}),
		).toEqual({
			status: "error",
			error: "interval parameters with soft evidence: vertex enumeration is not exact",
			field: "soft",
		});
		// Grounding gate precedes the interval rules: unsourced inputs mean no numbers, not an enumeration error.
		expect(
			inferPsiModelV1({
				version: 1,
				nodes: [{ id: "A", kind: "root", p: { lo: 0, hi: 1 } }],
				soft: [{ node: "A", p: g(0.5) }],
				query: { type: "marginal", node: "A" },
			}),
		).toEqual({ status: "insufficient_evidence", query: { type: "marginal", node: "A" }, ungrounded: ["nodes.A.p"] });

		const many: PsiNodeV1[] = Array.from({ length: 13 }, (_, i) => ({ id: `n${i}`, kind: "root", p: interval }));
		many.push({ id: "out", kind: "and", p: g(1), parents: many.map(n => n.id) });
		expect(inferPsiModelV1({ version: 1, nodes: many, query: { type: "marginal", node: "out" } })).toEqual({
			status: "error",
			error: "too many interval parameters for exact vertex enumeration (13 > 12)",
			field: "query",
		});

		const big: PsiNodeV1[] = Array.from({ length: 26 }, (_, i) => ({ id: `n${i}`, kind: "root", p: g(0.5) }));
		expect(inferPsiModelV1({ version: 1, nodes: big, query: { type: "marginal", node: "n0" } })).toEqual({
			status: "error",
			error: "26 nodes exceed the exact-enumeration limit of 25",
			field: "nodes",
		});

		expect(
			inferPsiModelV1({
				version: 1,
				nodes: [{ id: "A", kind: "root", p: g(0) }],
				evidence: [{ node: "A", value: 1 }],
				query: { type: "marginal", node: "A" },
			}),
		).toEqual({ status: "error", error: "evidence has zero probability", field: "evidence" });

		const cpt = inferPsiModelV1({
			version: 1,
			nodes: [
				{ id: "A", kind: "root", p: g(0.5) },
				{ id: "Y", kind: "cpt", parents: ["A"], table: { "0": g(0.2), "1": g(0.7) } },
			],
			query: {
				type: "counterfactual",
				node: "Y",
				do: [{ node: "A", value: 0 }],
				factual: [{ node: "Y", value: 1 }],
			},
		});
		expect(cpt).toEqual({
			status: "error",
			error: "cpt node has no structural mechanism ('Y' is needed in the counterfactual world)",
			field: "nodes.Y.kind",
		});

		expect(
			inferPsiModelV1({
				version: 1,
				nodes: [{ id: "a.b", kind: "root", p: g(0.5) }],
				query: { type: "marginal", node: "a.b" },
			}),
		).toMatchObject({ status: "error", field: "nodes.0.id" });
	});

	test("decision: EU per action by do(); best only when its EU range lies strictly above every other", () => {
		const nodes: PsiNodeV1[] = [
			{ id: "A", kind: "root", p: g(0.5) },
			{ id: "Y", kind: "noisy_or", leak: g(0.1), parents: { A: { lo: 0.6, hi: 0.8, source: "s", tag: "D" } } },
		];
		const actions = [
			{ name: "act", do: [{ node: "A", value: 1 as const }], utility: { "1": g(100), "0": g(-10) } },
			{ name: "wait", do: [{ node: "A", value: 0 as const }], utility: { "1": g(100), "0": g(0) } },
		];
		const r = inferPsiModelV1({ version: 1, nodes, query: { type: "decision", outcome: "Y", actions } });
		expect(r.status).toBe("ok");
		if (r.status !== "ok") return;
		const pAct = (w: number) => 1 - 0.9 * (1 - w);
		const euAct = (w: number) => pAct(w) * 100 + (1 - pAct(w)) * -10;
		expect(r.point).toBeUndefined();
		expect(r.actions![0]!.eu_lo).toBeCloseTo(euAct(0.6), 9);
		expect(r.actions![0]!.eu_hi).toBeCloseTo(euAct(0.8), 9);
		expect(r.actions![0]!.eu_point).toBeCloseTo(euAct(0.7), 9);
		expect(r.actions![1]!.eu_point).toBeCloseTo(0.1 * 100, 9);
		expect(r.best).toBe("act");

		const close = [
			actions[0]!,
			{ name: "wait", do: [{ node: "A", value: 0 as const }], utility: { "1": g(700), "0": g(0) } },
		];
		// wait: 0.1·700 = 70 lies inside act's range [euAct(0.6), euAct(0.8)] → no best.
		const r2 = inferPsiModelV1({ version: 1, nodes, query: { type: "decision", outcome: "Y", actions: close } });
		expect(r2.status === "ok" && r2.best).toBeNull();
	});

	test("top configurations are the enumerated joint posterior, ranked", () => {
		const r = inferPsiTopConfigurationsV1(model({ query: { type: "marginal", node: "D" } }), 16);
		expect(r.status).toBe("ok");
		if (r.status !== "ok") return;
		expect(r.items.length).toBe(16);
		for (const item of r.items) {
			const a = item.assignment;
			expect(item.point).toBeCloseTo(diamondJoint(a.A!, a.B!, a.C!, a.D!), 12);
		}
		const total = r.items.reduce((acc, i) => acc + i.point, 0);
		expect(total).toBeCloseTo(1, 12);
		for (let k = 1; k < r.items.length; k++) expect(r.items[k - 1]!.point).toBeGreaterThanOrEqual(r.items[k]!.point);
	});
});

/** One test per edge decision of 31.10 (semantics.md, section Errors); mirrors `ContractDecisions` in Python. */
describe("Ψ model contract: edge decisions shared with forecast_bn.py", () => {
	const err = (m: unknown, field: string, prefix: string) => {
		const r = inferPsiModelV1(m);
		expect(r).toMatchObject({ status: "error", field });
		expect(r.status === "error" && r.error.startsWith(prefix)).toBe(true);
	};

	test("D1: a cpt node whose value cannot differ between worlds is computed, not refused", () => {
		const nodes: PsiNodeV1[] = [
			{ id: "A", kind: "root", p: g(0.5) },
			{ id: "C", kind: "cpt", parents: ["A"], table: { "0": g(0.2), "1": g(0.7) } },
			{ id: "B", kind: "root", p: g(0.4) },
			{ id: "Y", kind: "noisy_or", leak: g(0.1), parents: { C: g(0.8), B: g(0.5) } },
		];
		const query = {
			type: "counterfactual" as const,
			node: "Y",
			do: [
				{ node: "A", value: 1 as const },
				{ node: "B", value: 0 as const },
			],
			factual: [{ node: "Y", value: 1 as const }],
		};
		// Oracle: under the global do(A=1), C is Bern(0.7) with one shared draw; do(B=0) leaves
		// Y_cf = L ∨ (C ∧ U_C). Enumerate C, B, L, U_C, U_B.
		let num = 0;
		let den = 0;
		for (let m = 0; m < 32; m++) {
			const [c, b, l, uc, ub] = [0, 1, 2, 3, 4].map(k => (m >> k) & 1);
			const w = [0.7, 0.4, 0.1, 0.8, 0.5].reduce((acc, p, k) => acc * ((m >> k) & 1 ? p : 1 - p), 1);
			if (!(l || (c && uc) || (b && ub))) continue;
			den += w;
			if (l || (c && uc)) num += w;
		}
		expect(num / den).toBeCloseTo(755 / 854, 15);
		expect(okPoint({ version: 1, nodes, interventions: [{ node: "A", value: 1 }], query })).toBeCloseTo(
			num / den,
			12,
		);
		// A do() that changes A needs C's mechanism in the counterfactual world: refused.
		err(
			{
				version: 1,
				nodes,
				interventions: [{ node: "A", value: 1 }],
				query: { ...query, do: [{ node: "A", value: 0 }] },
			},
			"nodes.C.kind",
			"cpt node has no structural mechanism",
		);
	});

	test("D2: factual [] is accepted and equals the interventional query P(Y | do)", () => {
		const cf = okPoint(
			model({ query: { type: "counterfactual", node: "D", do: [{ node: "A", value: 1 }], factual: [] } }),
		);
		const interventional = okPoint(
			model({ interventions: [{ node: "A", value: 1 }], query: { type: "marginal", node: "D" } }),
		);
		expect(cf).toBeCloseTo(interventional, 15);
		expect(cf).toBeCloseTo(sum(s => s[3] === 1 && s[0] === 1) / sum(s => s[0] === 1), 12);
	});

	test("D3: the same node twice in an assignment list is rejected at the second occurrence", () => {
		for (const value of [1, 0] as const) {
			const two = [
				{ node: "B", value: 1 as const },
				{ node: "B", value },
			];
			err(model({ evidence: two, query: { type: "marginal", node: "D" } }), "evidence.1.node", "duplicate node");
			err(
				model({ interventions: two, query: { type: "marginal", node: "D" } }),
				"interventions.1.node",
				"duplicate node",
			);
			err(
				model({ query: { type: "counterfactual", node: "D", do: two, factual: [] } }),
				"query.do.1.node",
				"duplicate node",
			);
			err(
				model({ query: { type: "counterfactual", node: "D", do: [{ node: "A", value: 0 }], factual: two } }),
				"query.factual.1.node",
				"duplicate node",
			);
			err(
				model({
					query: {
						type: "decision",
						outcome: "D",
						actions: [{ name: "a", do: two, utility: { "1": g(1), "0": g(0) } }],
					},
				}),
				"query.actions.0.do.1.node",
				"duplicate node",
			);
		}
		const soft = [
			{ node: "B", p: g(0.9) },
			{ node: "C", p: g(0.5) },
			{ node: "B", p: g(0.9) },
		];
		err(model({ soft, query: { type: "marginal", node: "D" } }), "soft.2.node", "duplicate node");
	});

	test("D4: node ids are non-empty, without '.', without leading or trailing whitespace", () => {
		for (const bad of ["", "a.b", " A", "A ", "A\t", "\u3000A", "\x1cA", "A\x85"]) {
			err(
				{
					version: 1,
					nodes: [
						{ id: "Z", kind: "root", p: g(0.5) },
						{ id: bad, kind: "root", p: g(0.5) },
					],
					query: { type: "marginal", node: "Z" },
				},
				"nodes.1.id",
				"must be a non-empty string without '.'",
			);
		}
		// U+FEFF is not whitespace for the contract (Python str.isspace), unlike JS trim(): accepted.
		okPoint({
			version: 1,
			nodes: [{ id: "A\ufeff", kind: "root", p: g(0.5) }],
			query: { type: "marginal", node: "A\ufeff" },
		});
	});

	test("D5: an unknown field anywhere is rejected at its full path", () => {
		const marginalD = { type: "marginal", node: "D" };
		const withNode = (k: number, patch: (n: Record<string, Record<string, unknown>>) => void) => {
			const nodes = structuredClone(diamond) as unknown as Record<string, Record<string, unknown>>[];
			patch(nodes[k]!);
			return { version: 1, nodes, query: marginalD };
		};
		const cases: Array<[unknown, string]> = [
			[{ version: 1, nodes: diamond, query: marginalD, note: 1 }, "note"],
			[withNode(0, n => Object.assign(n, { weight: 1 })), "nodes.A.weight"],
			[withNode(1, n => Object.assign(n.leak!, { note: "x" })), "nodes.B.leak.note"],
			// several unknown keys: the first in code-point order
			[withNode(0, n => Object.assign(n.p!, { b: 1, a: 1 })), "nodes.A.p.a"],
			[{ version: 1, nodes: diamond, evidence: [{ node: "B", value: 1, w: 1 }], query: marginalD }, "evidence.0.w"],
			[{ version: 1, nodes: diamond, soft: [{ node: "B", p: g(0.9), w: 1 }], query: marginalD }, "soft.0.w"],
			[
				{ version: 1, nodes: diamond, interventions: [{ node: "B", value: 1, w: 1 }], query: marginalD },
				"interventions.0.w",
			],
			[{ version: 1, nodes: diamond, query: { ...marginalD, given: [] } }, "query.given"],
			[
				{
					version: 1,
					nodes: diamond,
					query: {
						type: "decision",
						outcome: "D",
						actions: [{ name: "a", do: [], utility: { "1": g(1), "0": g(0), "2": g(0) } }],
					},
				},
				"query.actions.0.utility.2",
			],
		];
		for (const [m, field] of cases) err(m, field, "unknown field");
		// A property set to undefined does not survive JSON serialization: it is absent, not unknown.
		okPoint({
			...model({ query: { type: "marginal", node: "D" } }),
			evidence: undefined,
			note: undefined,
		} as PsiModelV1);
	});

	test("D6: error field paths follow forecast_bn.py", () => {
		const one = (node: Record<string, unknown>) => ({
			version: 1,
			nodes: [node],
			query: { type: "marginal", node: "A" },
		});
		err(
			{
				version: 1,
				nodes: [{ id: "A", kind: "root", p: g(0) }],
				query: {
					type: "counterfactual",
					node: "A",
					do: [{ node: "A", value: 1 }],
					factual: [{ node: "A", value: 1 }],
				},
			},
			"query.factual",
			"evidence has zero probability",
		);
		err(one({ id: "A", kind: "and", p: g(0.5), parents: ["A"] }), "nodes.A.parents", "node cannot be its own parent");
		// The first node in input order that lies ON a cycle (X is only downstream of it).
		err(
			{
				version: 1,
				nodes: [
					{ id: "X", kind: "and", p: g(0.5), parents: ["B"] },
					{ id: "B", kind: "and", p: g(0.5), parents: ["C"] },
					{ id: "C", kind: "and", p: g(0.5), parents: ["B"] },
				],
				query: { type: "marginal", node: "X" },
			},
			"nodes.B.parents",
			"cycle among nodes ['B', 'C']",
		);
		const ranges: Array<[PsiParamV1, string]> = [
			[g(1.1), "nodes.A.p.value"],
			[{ lo: -0.1, hi: 0.5, source: "s", tag: "O" }, "nodes.A.p.lo"],
			[{ lo: 0.1, hi: 1.5, source: "s", tag: "O" }, "nodes.A.p.hi"],
		];
		for (const [p, field] of ranges) err(one({ id: "A", kind: "root", p }), field, "probability must be in [0,1]");
		for (const ghost of [
			{ id: "B", kind: "and", p: g(0.5), parents: ["GHOST"] },
			{ id: "B", kind: "noisy_or", leak: g(0.1), parents: { GHOST: g(0.5) } },
		]) {
			err(
				{
					version: 1,
					nodes: [{ id: "A", kind: "root", p: g(0.5) }, ghost],
					query: { type: "marginal", node: "A" },
				},
				"nodes.B.parents",
				"unknown node id 'GHOST'",
			);
		}
		// 12 roots + a noisy-OR over them = 25 exogenous bits.
		const roots: PsiNodeV1[] = Array.from({ length: 12 }, (_, i) => ({ id: `R${i}`, kind: "root", p: g(0.5) }));
		const y: PsiNodeV1 = {
			id: "Y",
			kind: "noisy_or",
			leak: g(0.1),
			parents: Object.fromEntries(roots.map(r => [r.id, g(0.5)])),
		};
		err(
			{
				version: 1,
				nodes: [...roots, y],
				query: {
					type: "counterfactual",
					node: "Y",
					do: [{ node: "R0", value: 1 }],
					factual: [{ node: "Y", value: 1 }],
				},
			},
			"query",
			"25 exogenous bits exceed the limit of 22",
		);
		err(one({ id: "A", kind: "gate", p: g(0.5) }), "nodes.A.kind", "must be one of");
	});
});
