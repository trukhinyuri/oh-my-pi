import { isRecord } from "@oh-my-pi/pi-utils";

/**
 * Exact inference for the Ψ forecast model JSON v1 (shared contract with `forecast_bn.py`).
 *
 * Every number returned here is either a sourced parameter or the result of exact enumeration:
 * - marginal / conditional queries: enumeration over the joint of the query's relevant nodes
 *   (ancestors of the query, evidence and soft nodes in the post-surgery graph);
 * - hard evidence: Bayes conditioning; soft evidence: Jeffrey's rule, applied in listed order;
 * - `do()`: graph surgery (the node becomes a constant, its incoming edges are cut);
 * - counterfactuals: abduction-action-prediction by enumerating the exogenous variables of the
 *   canonical SCM (root `X=U`, noisy-OR `X = L ∨ ⋁(X_j ∧ U_j)`, AND `X = S ∧ ⋀X_j`), sharing them
 *   between the factual and counterfactual worlds;
 * - parameters given as `[lo, hi]` produce a credal range `[min, max]` over all vertex combinations
 *   (never a "95%" interval); the point estimate uses interval midpoints.
 *
 * Grounding gate: a parameter is grounded iff it has a non-empty `source` and `tag ∈ {O, C, D}`.
 * If any parameter the query depends on is ungrounded, the result is `insufficient_evidence` and
 * carries no numbers.
 */

export type PsiParamTagV1 = "O" | "C" | "D";

export interface PsiParamV1 {
	value?: number;
	lo?: number;
	hi?: number;
	source?: string;
	tag?: string;
}

export interface PsiRootNodeV1 {
	id: string;
	label?: string;
	kind: "root";
	p: PsiParamV1;
}

export interface PsiNoisyOrNodeV1 {
	id: string;
	label?: string;
	kind: "noisy_or";
	leak: PsiParamV1;
	parents: Record<string, PsiParamV1>;
}

export interface PsiAndNodeV1 {
	id: string;
	label?: string;
	kind: "and";
	p: PsiParamV1;
	parents: string[];
}

export interface PsiCptNodeV1 {
	id: string;
	label?: string;
	kind: "cpt";
	parents: string[];
	table: Record<string, PsiParamV1>;
}

export type PsiNodeV1 = PsiRootNodeV1 | PsiNoisyOrNodeV1 | PsiAndNodeV1 | PsiCptNodeV1;

export interface PsiAssignmentV1 {
	node: string;
	value: 0 | 1;
}

export interface PsiSoftEvidenceV1 {
	node: string;
	p: PsiParamV1;
}

export interface PsiDecisionActionV1 {
	name: string;
	do: PsiAssignmentV1[];
	utility: { "1": PsiParamV1; "0": PsiParamV1 };
}

export type PsiQueryV1 =
	| { type: "marginal"; node: string }
	| { type: "counterfactual"; node: string; do: PsiAssignmentV1[]; factual: PsiAssignmentV1[] }
	| { type: "decision"; outcome: string; actions: PsiDecisionActionV1[] };

export interface PsiModelV1 {
	version: 1;
	nodes: PsiNodeV1[];
	evidence?: PsiAssignmentV1[];
	soft?: PsiSoftEvidenceV1[];
	interventions?: PsiAssignmentV1[];
	query: PsiQueryV1;
}

export interface PsiActionEuV1 {
	name: string;
	eu_point: number;
	eu_lo: number;
	eu_hi: number;
}

export interface PsiExactOkV1 {
	status: "ok";
	query: PsiQueryV1;
	/** Absent for decision queries (see `actions`). */
	point?: number;
	lo?: number;
	hi?: number;
	method: "exact_enumeration";
	inputs_used: string[];
	tags: Record<PsiParamTagV1, number>;
	actions?: PsiActionEuV1[];
	best?: string | null;
}

export interface PsiExactInsufficientV1 {
	status: "insufficient_evidence";
	query: PsiQueryV1;
	ungrounded: string[];
}

export interface PsiExactErrorV1 {
	status: "error";
	error: string;
	field?: string;
}

export type PsiExactResultV1 = PsiExactOkV1 | PsiExactInsufficientV1 | PsiExactErrorV1;

/** One joint configuration of the relevant nodes with its posterior probability range. */
export interface PsiConfigurationV1 {
	assignment: Record<string, 0 | 1>;
	point: number;
	lo: number;
	hi: number;
}

export interface PsiTornadoEntryV1 {
	param: string;
	atLo: number;
	atHi: number;
	swing: number;
}

export type PsiDetailResultV1<T> = { status: "ok"; items: T[] } | PsiExactInsufficientV1 | PsiExactErrorV1;

/** Maximum number of exogenous bits enumerated for a counterfactual. */
export const PSI_MAX_EXOGENOUS_BITS = 22;
/** Maximum number of nodes in a model handled by exact enumeration. */
export const PSI_MAX_MODEL_NODES = 25;
/** Maximum number of interval parameters handled by exact vertex enumeration. */
export const PSI_MAX_INTERVAL_PARAMS = 12;
/** Maximum number of relevant nodes for the full configuration table (`inferPsiTopConfigurationsV1`). */
export const PSI_MAX_CONFIGURATION_NODES = 22;

class PsiModelError extends Error {
	constructor(
		message: string,
		readonly field?: string,
	) {
		super(message);
	}
}

interface ParamRef {
	path: string;
	param: PsiParamV1;
}

interface CompiledNode {
	id: string;
	kind: PsiNodeV1["kind"];
	parents: number[];
	/** root/and: `p`; noisy_or: `leak`. */
	basePath?: string;
	/** noisy_or: one weight path per parent, aligned with `parents`. */
	weightPaths?: string[];
	/** cpt: path per parent-value key. */
	tablePaths?: Map<string, string>;
}

interface CompiledModel {
	nodes: CompiledNode[];
	index: Map<string, number>;
	topoRank: number[];
	params: Map<string, ParamRef>;
	evidence: Array<{ idx: number; value: 0 | 1 }>;
	soft: Array<{ idx: number; path: string }>;
	globalDo: Map<number, 0 | 1>;
	query: PsiQueryV1;
}

type Valuation = Map<string, number>;

/**
 * Whitespace for id, action-name and source checks: exactly the characters for which Python's
 * `str.isspace()` is true (`WHITESPACE` in `forecast_bn.py`); differs from JS `\s` / `trim()`.
 */
const WS = "[\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]";
const EDGE_WHITESPACE = new RegExp(`^${WS}|${WS}$`, "u");
const ONLY_WHITESPACE = new RegExp(`^${WS}*$`, "u");

const NODE_KINDS = ["root", "noisy_or", "and", "cpt"] as const;
const QUERY_TYPES = ["marginal", "counterfactual", "decision"] as const;
const NODE_FIELDS: Record<PsiNodeV1["kind"], readonly string[]> = {
	root: ["id", "label", "kind", "p"],
	noisy_or: ["id", "label", "kind", "leak", "parents"],
	and: ["id", "label", "kind", "p", "parents"],
	cpt: ["id", "label", "kind", "parents", "table"],
};
const NODE_REQUIRED: Record<PsiNodeV1["kind"], readonly string[]> = {
	root: ["p"],
	noisy_or: ["leak", "parents"],
	and: ["p", "parents"],
	cpt: ["parents", "table"],
};

/** Quotes an offending value for the error detail (the contract fixes the message prefix and field). */
function quote(x: unknown): string {
	return typeof x === "string" ? `'${x}'` : (JSON.stringify(x) ?? String(x));
}

/** Code-point order, as Python's `sorted()` on strings (not UTF-16 code-unit order). */
function compareCodePoints(a: string, b: string): number {
	let i = 0;
	let j = 0;
	while (i < a.length && j < b.length) {
		const x = a.codePointAt(i)!;
		const y = b.codePointAt(j)!;
		if (x !== y) return x - y;
		i += x > 0xffff ? 2 : 1;
		j += y > 0xffff ? 2 : 1;
	}
	return (i < a.length ? 1 : 0) - (j < b.length ? 1 : 0);
}

/** A property whose value is `undefined` is absent: it does not survive JSON serialization. */
function has(x: Record<string, unknown>, key: string): boolean {
	return Object.hasOwn(x, key) && x[key] !== undefined;
}

/** Present keys in code-point order: the order in which object keys are validated. */
function presentKeys(x: Record<string, unknown>): string[] {
	return Object.keys(x)
		.filter(k => x[k] !== undefined)
		.sort(compareCodePoints);
}

function obj(
	x: unknown,
	field: string,
	allowed: readonly string[],
	required: readonly string[] = [],
): Record<string, unknown> {
	if (!isRecord(x)) throw new PsiModelError("must be an object", field);
	const prefix = field === "$" ? "" : `${field}.`;
	for (const key of presentKeys(x)) {
		if (!allowed.includes(key)) throw new PsiModelError(`unknown field ${quote(key)}`, `${prefix}${key}`);
	}
	for (const key of required) {
		if (!has(x, key)) throw new PsiModelError("missing required field", `${prefix}${key}`);
	}
	return x;
}

function list(x: unknown, field: string): unknown[] {
	if (!Array.isArray(x)) throw new PsiModelError("must be a list", field);
	return x;
}

function num(x: unknown, field: string): number {
	if (typeof x !== "number") throw new PsiModelError("must be a number", field);
	if (!Number.isFinite(x)) throw new PsiModelError("must be finite", field);
	return x;
}

function binary(x: unknown, field: string): 0 | 1 {
	if (x !== 0 && x !== 1) throw new PsiModelError("must be the integer 0 or 1", field);
	return x === 1 ? 1 : 0;
}

function nodeRef(x: unknown, field: string, index: ReadonlyMap<string, number>): string {
	if (typeof x !== "string" || !index.has(x)) throw new PsiModelError(`unknown node id ${quote(x)}`, field);
	return x;
}

function parseParam(x: unknown, path: string, probability: boolean, params: Map<string, ParamRef>): string {
	const raw = obj(x, path, ["value", "lo", "hi", "source", "tag"]);
	const { source, tag } = raw;
	if (source !== undefined && source !== null && typeof source !== "string") {
		throw new PsiModelError("must be a string", `${path}.source`);
	}
	if (tag !== undefined && tag !== null && typeof tag !== "string") {
		throw new PsiModelError("must be a string", `${path}.tag`);
	}
	const hasValue = has(raw, "value");
	const hasLo = has(raw, "lo");
	const hasHi = has(raw, "hi");
	if (hasValue && (hasLo || hasHi)) throw new PsiModelError("give either value or lo/hi, not both", path);
	const param: PsiParamV1 = {};
	let checks: Array<[number, string]>;
	if (hasValue) {
		param.value = num(raw.value, `${path}.value`);
		checks = [[param.value, `${path}.value`]];
	} else if (hasLo && hasHi) {
		param.lo = num(raw.lo, `${path}.lo`);
		param.hi = num(raw.hi, `${path}.hi`);
		if (param.lo > param.hi) throw new PsiModelError("lo must be <= hi", path);
		checks = [
			[param.lo, `${path}.lo`],
			[param.hi, `${path}.hi`],
		];
	} else {
		throw new PsiModelError("needs value or both lo and hi", path);
	}
	if (probability) {
		for (const [v, f] of checks) if (v < 0 || v > 1) throw new PsiModelError("probability must be in [0,1]", f);
	}
	if (typeof source === "string") param.source = source;
	if (typeof tag === "string") param.tag = tag;
	params.set(path, { path, param });
	return path;
}

/** A list of `{node, value}`; the same node twice is rejected at the second occurrence. */
function assignments(
	x: unknown,
	field: string,
	index: ReadonlyMap<string, number>,
	allowEmpty = true,
): Array<{ idx: number; value: 0 | 1; node: string }> {
	const items = list(x, field);
	if (items.length === 0 && !allowEmpty) throw new PsiModelError("must not be empty", field);
	const out: Array<{ idx: number; value: 0 | 1; node: string }> = [];
	const seen = new Set<string>();
	items.forEach((item, i) => {
		const f = `${field}.${i}`;
		const a = obj(item, f, ["node", "value"], ["node", "value"]);
		const node = nodeRef(a.node, `${f}.node`, index);
		if (seen.has(node)) throw new PsiModelError(`duplicate node ${quote(node)}`, `${f}.node`);
		seen.add(node);
		out.push({ idx: index.get(node)!, value: binary(a.value, `${f}.value`), node });
	});
	return out;
}

/** Validates in the order of `forecast_bn.py` so both report the same first error and field. */
function compileModel(data: unknown): CompiledModel {
	const top = obj(
		data,
		"$",
		["version", "nodes", "evidence", "soft", "interventions", "query"],
		["version", "nodes", "query"],
	);
	if (top.version !== 1) throw new PsiModelError("must be 1", "version");
	const rawNodes = list(top.nodes, "nodes");
	if (rawNodes.length === 0) throw new PsiModelError("must not be empty", "nodes");
	if (rawNodes.length > PSI_MAX_MODEL_NODES) {
		throw new PsiModelError(
			`${rawNodes.length} nodes exceed the exact-enumeration limit of ${PSI_MAX_MODEL_NODES}`,
			"nodes",
		);
	}
	const index = new Map<string, number>();
	rawNodes.forEach((node, i) => {
		if (!isRecord(node)) throw new PsiModelError("must be an object", `nodes.${i}`);
		const id = node.id;
		if (typeof id !== "string" || id.length === 0 || id.includes(".") || EDGE_WHITESPACE.test(id)) {
			throw new PsiModelError("must be a non-empty string without '.' or surrounding spaces", `nodes.${i}.id`);
		}
		if (index.has(id)) throw new PsiModelError(`duplicate node id ${quote(id)}`, `nodes.${i}.id`);
		index.set(id, i);
	});
	const params = new Map<string, ParamRef>();
	const nodes: CompiledNode[] = (rawNodes as Record<string, unknown>[]).map(raw => {
		const id = raw.id as string;
		const base = `nodes.${id}`;
		const kind = raw.kind as PsiNodeV1["kind"];
		if (!(NODE_KINDS as readonly unknown[]).includes(kind)) {
			throw new PsiModelError(`must be one of ${NODE_KINDS.join(", ")}`, `${base}.kind`);
		}
		obj(raw, base, NODE_FIELDS[kind], ["id", "kind", ...NODE_REQUIRED[kind]]);
		if (has(raw, "label") && typeof raw.label !== "string") {
			throw new PsiModelError("must be a string", `${base}.label`);
		}
		let parentIds: string[] = [];
		if (kind === "noisy_or") {
			if (!isRecord(raw.parents)) {
				throw new PsiModelError("must be an object {parent_id: PARAM}", `${base}.parents`);
			}
			parentIds = presentKeys(raw.parents);
		} else if (kind === "and" || kind === "cpt") {
			const ids = list(raw.parents, `${base}.parents`);
			ids.forEach((pid, j) => {
				if (typeof pid !== "string") throw new PsiModelError("must be a node id string", `${base}.parents.${j}`);
			});
			parentIds = ids as string[];
			if (new Set(parentIds).size !== parentIds.length) {
				throw new PsiModelError("duplicate parent id", `${base}.parents`);
			}
		}
		for (const pid of parentIds) {
			if (!index.has(pid)) throw new PsiModelError(`unknown node id ${quote(pid)}`, `${base}.parents`);
			if (pid === id) throw new PsiModelError("node cannot be its own parent (cycle)", `${base}.parents`);
		}
		const parents = parentIds.map(pid => index.get(pid)!);
		switch (kind) {
			case "root":
				return { id, kind, parents, basePath: parseParam(raw.p, `${base}.p`, true, params) };
			case "and":
				return { id, kind, parents, basePath: parseParam(raw.p, `${base}.p`, true, params) };
			case "noisy_or": {
				const basePath = parseParam(raw.leak, `${base}.leak`, true, params);
				const weights = raw.parents as Record<string, unknown>;
				const weightPaths = parentIds.map(pid => parseParam(weights[pid], `${base}.parents.${pid}`, true, params));
				return { id, kind, parents, basePath, weightPaths };
			}
			case "cpt": {
				const table = raw.table;
				if (!isRecord(table)) throw new PsiModelError("must be an object", `${base}.table`);
				// Binary strings of equal length: ascending numeric order is the sorted order.
				const keys = Array.from({ length: 2 ** parents.length }, (_, m) =>
					parents.length === 0 ? "" : m.toString(2).padStart(parents.length, "0"),
				);
				for (const key of presentKeys(table)) {
					if (!keys.includes(key)) {
						throw new PsiModelError(
							`key must be a ${parents.length}-digit 0/1 string in parent order`,
							`${base}.table.${key}`,
						);
					}
				}
				const tablePaths = new Map<string, string>();
				for (const key of keys) {
					if (!has(table, key)) throw new PsiModelError("missing CPT row", `${base}.table.${key}`);
					tablePaths.set(key, parseParam(table[key], `${base}.table.${key}`, true, params));
				}
				return { id, kind, parents, tablePaths };
			}
		}
	});

	// Topological order (Kahn, always taking the ready node that comes first in the input).
	const indeg = nodes.map(n => n.parents.length);
	const children: number[][] = nodes.map(() => []);
	nodes.forEach((n, v) => {
		for (const u of n.parents) children[u]!.push(v);
	});
	const ready = indeg.flatMap((d, v) => (d === 0 ? [v] : []));
	const topoRank = nodes.map(() => -1);
	let rank = 0;
	while (ready.length > 0) {
		ready.sort((a, b) => a - b);
		const u = ready.shift()!;
		topoRank[u] = rank++;
		for (const v of children[u]!) {
			indeg[v]! -= 1;
			if (indeg[v] === 0) ready.push(v);
		}
	}
	if (rank !== nodes.length) {
		// Report the first node in input order that lies on a directed cycle (nodes that are
		// merely downstream of a cycle are not reported).
		const left = (v: number) => topoRank[v] === -1;
		const onCycle = (v: number): boolean => {
			const seen = new Set<number>();
			const stack = nodes[v]!.parents.filter(left);
			while (stack.length > 0) {
				const u = stack.pop()!;
				if (u === v) return true;
				if (seen.has(u)) continue;
				seen.add(u);
				stack.push(...nodes[u]!.parents.filter(left));
			}
			return false;
		};
		const cyclic = nodes.flatMap((n, v) => (left(v) && onCycle(v) ? [n.id] : []));
		throw new PsiModelError(
			`cycle among nodes [${cyclic.map(id => quote(id)).join(", ")}]`,
			`nodes.${cyclic[0]}.parents`,
		);
	}

	const evidence = has(top, "evidence")
		? assignments(top.evidence, "evidence", index).map(({ idx, value }) => ({ idx, value }))
		: [];
	const soft: Array<{ idx: number; path: string }> = [];
	if (has(top, "soft")) {
		const softNodes = new Set<string>();
		list(top.soft, "soft").forEach((item, i) => {
			const f = `soft.${i}`;
			const s = obj(item, f, ["node", "p"], ["node", "p"]);
			const node = nodeRef(s.node, `${f}.node`, index);
			if (softNodes.has(node)) throw new PsiModelError(`duplicate node ${quote(node)}`, `${f}.node`);
			softNodes.add(node);
			soft.push({ idx: index.get(node)!, path: parseParam(s.p, `${f}.p`, true, params) });
		});
	}
	const interventions = has(top, "interventions") ? assignments(top.interventions, "interventions", index) : [];
	const globalDo = new Map<number, 0 | 1>();
	for (const iv of interventions) globalDo.set(iv.idx, iv.value);

	const q = top.query;
	if (!isRecord(q) || !(QUERY_TYPES as readonly unknown[]).includes(q.type)) {
		throw new PsiModelError(`query.type must be one of ${QUERY_TYPES.join(", ")}`, "query.type");
	}
	if (q.type === "marginal") {
		obj(q, "query", ["type", "node"], ["node"]);
		nodeRef(q.node, "query.node", index);
	} else if (q.type === "counterfactual") {
		obj(q, "query", ["type", "node", "do", "factual"], ["node", "do", "factual"]);
		if (evidence.length > 0 || soft.length > 0) {
			throw new PsiModelError(
				"counterfactual query takes observations only in query.factual",
				evidence.length > 0 ? "evidence" : "soft",
			);
		}
		nodeRef(q.node, "query.node", index);
		assignments(q.do, "query.do", index, false);
		// `factual: []` is allowed: the query then equals the interventional P(node | do).
		assignments(q.factual, "query.factual", index);
	} else {
		obj(q, "query", ["type", "outcome", "actions"], ["outcome", "actions"]);
		nodeRef(q.outcome, "query.outcome", index);
		const actions = list(q.actions, "query.actions");
		if (actions.length === 0) throw new PsiModelError("must not be empty", "query.actions");
		const names = new Set<string>();
		actions.forEach((action, i) => {
			const f = `query.actions.${i}`;
			const a = obj(action, f, ["name", "do", "utility"], ["name", "do", "utility"]);
			const name = a.name;
			if (typeof name !== "string" || ONLY_WHITESPACE.test(name)) {
				throw new PsiModelError("must be a non-empty string", `${f}.name`);
			}
			if (names.has(name)) throw new PsiModelError(`duplicate action name ${quote(name)}`, `${f}.name`);
			names.add(name);
			assignments(a.do, `${f}.do`, index);
			const utility = obj(a.utility, `${f}.utility`, ["0", "1"], ["0", "1"]);
			parseParam(utility["1"], `${f}.utility.1`, false, params);
			parseParam(utility["0"], `${f}.utility.0`, false, params);
		});
	}

	return { nodes, index, topoRank, params, evidence, soft, globalDo, query: q as unknown as PsiQueryV1 };
}

function nodeParamPaths(node: CompiledNode): string[] {
	if (node.kind === "cpt") return [...node.tablePaths!.values()];
	return [node.basePath!, ...(node.weightPaths ?? [])];
}

function ancestors(c: CompiledModel, start: Iterable<number>, doMap: ReadonlyMap<number, 0 | 1>): Set<number> {
	const out = new Set<number>();
	const stack = [...start];
	while (stack.length > 0) {
		const v = stack.pop()!;
		if (out.has(v)) continue;
		out.add(v);
		if (doMap.has(v)) continue;
		for (const u of c.nodes[v]!.parents) stack.push(u);
	}
	return out;
}

function byTopo(c: CompiledModel, set: Iterable<number>): number[] {
	return [...set].sort((a, b) => c.topoRank[a]! - c.topoRank[b]!);
}

function mergeDo(
	base: ReadonlyMap<number, 0 | 1>,
	extra: readonly PsiAssignmentV1[],
	c: CompiledModel,
): Map<number, 0 | 1> {
	const out = new Map(base);
	for (const a of extra) out.set(c.index.get(a.node)!, a.value);
	return out;
}

export function isPsiParamGrounded(p: PsiParamV1): boolean {
	return (
		typeof p.source === "string" &&
		!ONLY_WHITESPACE.test(p.source) &&
		(p.tag === "O" || p.tag === "C" || p.tag === "D")
	);
}

function pointValuation(c: CompiledModel): Valuation {
	const vals: Valuation = new Map();
	for (const [path, { param }] of c.params) {
		vals.set(path, param.value !== undefined ? param.value : 0.5 * (param.lo! + param.hi!));
	}
	return vals;
}

/** P(X_i = 1 | parents) under the canonical mechanisms. */
function probOne(c: CompiledModel, i: number, parentValue: (j: number) => number, vals: Valuation): number {
	const node = c.nodes[i]!;
	switch (node.kind) {
		case "root":
			return vals.get(node.basePath!)!;
		case "and":
			return node.parents.every(j => parentValue(j) === 1) ? vals.get(node.basePath!)! : 0;
		case "noisy_or": {
			let off = 1 - vals.get(node.basePath!)!;
			node.parents.forEach((j, k) => {
				if (parentValue(j) === 1) off *= 1 - vals.get(node.weightPaths![k]!)!;
			});
			return 1 - off;
		}
		case "cpt": {
			const key = node.parents.map(j => String(parentValue(j))).join("");
			return vals.get(node.tablePaths!.get(key)!)!;
		}
	}
}

interface MarginalPlan {
	relevant: number[];
	pos: Map<number, number>;
	doMap: Map<number, 0 | 1>;
}

function marginalPlan(c: CompiledModel, targets: number[], doMap: Map<number, 0 | 1>): MarginalPlan {
	const start = [...targets, ...c.evidence.map(e => e.idx), ...c.soft.map(s => s.idx)];
	const relevant = byTopo(c, ancestors(c, start, doMap));
	const pos = new Map<number, number>();
	relevant.forEach((v, k) => pos.set(v, k));
	return { relevant, pos, doMap };
}

function planParamPaths(c: CompiledModel, plan: MarginalPlan): string[] {
	const out: string[] = [];
	for (const v of plan.relevant) {
		if (!plan.doMap.has(v)) out.push(...nodeParamPaths(c.nodes[v]!));
	}
	return out;
}

interface PosteriorTable {
	/** Normalized posterior over assignments of `keys` (bit k = node keys[k]). */
	table: Float64Array;
	bitOf: Map<number, number>;
}

/**
 * Exact posterior over the assignments of `keys` (which must contain every soft-evidence node):
 * enumerates the joint of `plan.relevant`, applies hard evidence (Bayes), then Jeffrey updates.
 */
function posteriorTable(
	c: CompiledModel,
	plan: MarginalPlan,
	keys: readonly number[],
	vals: Valuation,
): PosteriorTable {
	const keyList = [...new Set([...keys, ...c.soft.map(s => s.idx)])];
	const bitOf = new Map<number, number>();
	keyList.forEach((v, k) => bitOf.set(v, k));
	const table = new Float64Array(2 ** keyList.length);
	const n = plan.relevant.length;
	const keyPos = keyList.map(v => plan.pos.get(v)!);
	for (let mask = 0; mask < 2 ** n; mask++) {
		let prob = 1;
		for (const e of c.evidence) {
			if (((mask >>> plan.pos.get(e.idx)!) & 1) !== e.value) prob = 0;
		}
		for (let k = 0; k < n && prob > 0; k++) {
			const v = plan.relevant[k]!;
			const x = (mask >>> k) & 1;
			const fixed = plan.doMap.get(v);
			if (fixed !== undefined) {
				if (x !== fixed) prob = 0;
				continue;
			}
			const p1 = probOne(c, v, j => (mask >>> plan.pos.get(j)!) & 1, vals);
			prob *= x === 1 ? p1 : 1 - p1;
		}
		if (prob === 0) continue;
		let key = 0;
		keyPos.forEach((pos, k) => {
			key |= ((mask >>> pos) & 1) << k;
		});
		table[key]! += prob;
	}
	let z = 0;
	for (const w of table) z += w;
	if (!(z > 0)) throw new PsiModelError("evidence has zero probability", "evidence");
	for (let key = 0; key < table.length; key++) table[key]! /= z;
	c.soft.forEach((s, i) => {
		const bit = bitOf.get(s.idx)!;
		const p = vals.get(s.path)!;
		const current = [0, 0];
		for (let key = 0; key < table.length; key++) current[(key >>> bit) & 1]! += table[key]!;
		const target = [1 - p, p];
		for (const v of [0, 1]) {
			if (target[v]! > 0 && !(current[v]! > 0)) {
				throw new PsiModelError("evidence has zero probability for soft evidence", `soft.${i}`);
			}
		}
		for (let key = 0; key < table.length; key++) {
			const v = (key >>> bit) & 1;
			table[key] = target[v]! > 0 ? (table[key]! * target[v]!) / current[v]! : 0;
		}
	});
	return { table, bitOf };
}

function marginalOne(c: CompiledModel, plan: MarginalPlan, node: number, vals: Valuation): number {
	const { table, bitOf } = posteriorTable(c, plan, [node], vals);
	const bit = bitOf.get(node)!;
	let s = 0;
	for (let key = 0; key < table.length; key++) if ((key >>> bit) & 1) s += table[key]!;
	return s;
}

interface CounterfactualPlan {
	factualSet: number[];
	cfSet: number[];
	cfDo: Map<number, 0 | 1>;
	downstream: Set<number>;
	bits: Array<{ kind: "exo"; path: string; node: number; edge: number } | { kind: "cpt"; node: number }>;
	exoBitCount: number;
	paramPaths: string[];
	factual: Array<{ idx: number; value: 0 | 1 }>;
	queryNode: number;
}

function counterfactualPlan(c: CompiledModel): CounterfactualPlan {
	const q = c.query as Extract<PsiQueryV1, { type: "counterfactual" }>;
	const queryNode = c.index.get(q.node)!;
	const cfDo = mergeDo(c.globalDo, q.do, c);
	const factual = q.factual.map(a => ({ idx: c.index.get(a.node)!, value: a.value }));
	const cfSet = ancestors(c, [queryNode], cfDo);
	// Descendants of the counterfactual do-nodes in the counterfactual graph (excluding the do-nodes).
	const downstream = new Set<number>();
	const doOnly = [...cfDo.keys()].filter(v => !c.globalDo.has(v) || c.globalDo.get(v) !== cfDo.get(v));
	const stack = [...doOnly];
	while (stack.length > 0) {
		const u = stack.pop()!;
		c.nodes.forEach((n, v) => {
			if (!cfDo.has(v) && n.parents.includes(u) && !downstream.has(v)) {
				downstream.add(v);
				stack.push(v);
			}
		});
	}
	// The first refused node in topological order (the same order `forecast_bn.py` scans).
	for (const v of byTopo(c, cfSet)) {
		const node = c.nodes[v]!;
		if (node.kind === "cpt" && downstream.has(v) && !cfDo.has(v)) {
			throw new PsiModelError(
				`cpt node has no structural mechanism (${quote(node.id)} is needed in the counterfactual world)`,
				`nodes.${node.id}.kind`,
			);
		}
	}
	// Factual world: ancestors of the factual nodes plus counterfactual-relevant nodes that the
	// interventions do not touch (their values equal the factual ones).
	const factualStart = [...factual.map(f => f.idx), ...[...cfSet].filter(v => !downstream.has(v) && !cfDo.has(v))];
	const factualSet = ancestors(c, factualStart, c.globalDo);
	const mechanismNodes = new Set<number>();
	for (const v of factualSet) if (!c.globalDo.has(v)) mechanismNodes.add(v);
	for (const v of cfSet) if (!cfDo.has(v)) mechanismNodes.add(v);
	const bits: CounterfactualPlan["bits"] = [];
	let exoBitCount = 0;
	const paramPaths: string[] = [];
	for (const v of byTopo(c, mechanismNodes)) {
		const node = c.nodes[v]!;
		paramPaths.push(...nodeParamPaths(node));
		if (node.kind === "cpt") {
			bits.push({ kind: "cpt", node: v });
			continue;
		}
		bits.push({ kind: "exo", path: node.basePath!, node: v, edge: -1 });
		exoBitCount += 1;
		node.weightPaths?.forEach((path, k) => {
			bits.push({ kind: "exo", path, node: v, edge: k });
			exoBitCount += 1;
		});
	}
	return {
		factualSet: byTopo(c, factualSet),
		cfSet: byTopo(c, cfSet),
		cfDo,
		downstream,
		bits,
		exoBitCount,
		paramPaths,
		factual,
		queryNode,
	};
}

function counterfactualValue(c: CompiledModel, plan: CounterfactualPlan, vals: Valuation): number {
	const nBits = plan.bits.length;
	const bitOf = new Map<string, number>();
	const cptBit = new Map<number, number>();
	plan.bits.forEach((b, k) => {
		if (b.kind === "exo") bitOf.set(`${b.node}:${b.edge}`, k);
		else cptBit.set(b.node, k);
	});
	const mechanism = (v: number, world: Map<number, number>, mask: number): number => {
		const node = c.nodes[v]!;
		const bit = (edge: number) => (mask >>> bitOf.get(`${v}:${edge}`)!) & 1;
		switch (node.kind) {
			case "root":
				return bit(-1);
			case "and":
				return bit(-1) === 1 && node.parents.every(j => world.get(j) === 1) ? 1 : 0;
			case "noisy_or":
				if (bit(-1) === 1) return 1;
				return node.parents.some((j, k) => world.get(j) === 1 && bit(k) === 1) ? 1 : 0;
			case "cpt":
				return (mask >>> cptBit.get(v)!) & 1;
		}
	};
	let num = 0;
	let den = 0;
	for (let mask = 0; mask < 2 ** nBits; mask++) {
		let weight = 1;
		for (const b of plan.bits) {
			if (b.kind !== "exo") continue;
			const p = vals.get(b.path)!;
			weight *= (mask >>> bitOf.get(`${b.node}:${b.edge}`)!) & 1 ? p : 1 - p;
		}
		if (weight === 0) continue;
		const factualWorld = new Map<number, number>();
		for (const v of plan.factualSet) {
			const fixed = c.globalDo.get(v);
			if (fixed !== undefined) {
				factualWorld.set(v, fixed);
				continue;
			}
			const x = mechanism(v, factualWorld, mask);
			if (c.nodes[v]!.kind === "cpt") {
				const p1 = probOne(c, v, j => factualWorld.get(j)!, vals);
				weight *= x === 1 ? p1 : 1 - p1;
			}
			factualWorld.set(v, x);
		}
		if (weight === 0) continue;
		if (!plan.factual.every(f => factualWorld.get(f.idx) === f.value)) continue;
		const cfWorld = new Map<number, number>();
		for (const v of plan.cfSet) {
			const fixed = plan.cfDo.get(v);
			if (fixed !== undefined) cfWorld.set(v, fixed);
			else if (!plan.downstream.has(v)) cfWorld.set(v, factualWorld.get(v)!);
			else cfWorld.set(v, mechanism(v, cfWorld, mask));
		}
		den += weight;
		if (cfWorld.get(plan.queryNode) === 1) num += weight;
	}
	if (!(den > 0)) throw new PsiModelError("evidence has zero probability", "query.factual");
	return num / den;
}

interface PreparedQuery {
	c: CompiledModel;
	dependency: string[];
	/** Dependency parameters without a source and an O|C|D tag. */
	ungrounded: string[];
	intervals: string[];
	/** Evaluates the query (one number per output) at a valuation. */
	evaluate: (vals: Valuation) => number[];
	plans: MarginalPlan[];
}

function prepare(raw: unknown): PreparedQuery {
	const c = compileModel(raw);
	const q = c.query;
	const deps = new Set<string>();
	let evaluate: PreparedQuery["evaluate"];
	const plans: MarginalPlan[] = [];
	if (q.type === "marginal") {
		const target = c.index.get(q.node)!;
		const plan = marginalPlan(c, [target], new Map(c.globalDo));
		plans.push(plan);
		for (const p of planParamPaths(c, plan)) deps.add(p);
		evaluate = vals => [marginalOne(c, plan, target, vals)];
	} else if (q.type === "decision") {
		const outcome = c.index.get(q.outcome)!;
		const actionPlans = q.actions.map(action => marginalPlan(c, [outcome], mergeDo(c.globalDo, action.do, c)));
		q.actions.forEach((_, i) => {
			for (const p of planParamPaths(c, actionPlans[i]!)) deps.add(p);
			deps.add(`query.actions.${i}.utility.1`);
			deps.add(`query.actions.${i}.utility.0`);
		});
		plans.push(...actionPlans);
		evaluate = vals =>
			actionPlans.map((plan, i) => {
				const p1 = marginalOne(c, plan, outcome, vals);
				return (
					p1 * vals.get(`query.actions.${i}.utility.1`)! + (1 - p1) * vals.get(`query.actions.${i}.utility.0`)!
				);
			});
	} else {
		const plan = counterfactualPlan(c);
		if (plan.exoBitCount > PSI_MAX_EXOGENOUS_BITS) {
			throw new PsiModelError(
				`${plan.exoBitCount} exogenous bits exceed the limit of ${PSI_MAX_EXOGENOUS_BITS}`,
				"query",
			);
		}
		for (const p of plan.paramPaths) deps.add(p);
		evaluate = vals => [counterfactualValue(c, plan, vals)];
	}
	for (const s of c.soft) deps.add(s.path);
	const dependency = [...deps].sort();
	const intervals = dependency.filter(p => {
		const param = c.params.get(p)!.param;
		return param.value === undefined && param.lo! < param.hi!;
	});
	// Grounding gate first: when inputs are unsourced no numbers are computed, so the limits of
	// vertex enumeration below do not apply.
	const ungrounded = dependency.filter(p => !isPsiParamGrounded(c.params.get(p)!.param));
	if (ungrounded.length === 0) {
		if (c.soft.length > 0 && intervals.length > 0) {
			throw new PsiModelError("interval parameters with soft evidence: vertex enumeration is not exact", "soft");
		}
		if (intervals.length > PSI_MAX_INTERVAL_PARAMS) {
			throw new PsiModelError(
				`too many interval parameters for exact vertex enumeration (${intervals.length} > ${PSI_MAX_INTERVAL_PARAMS})`,
				"query",
			);
		}
	}
	return { c, dependency, ungrounded, intervals, evaluate, plans };
}

/** Evaluates `f` at the midpoint valuation and at every vertex of the interval parameters. */
function credal<T>(prep: PreparedQuery, f: (vals: Valuation) => T): { point: T; vertices: T[] } {
	const base = pointValuation(prep.c);
	const point = f(base);
	const vertices: T[] = [];
	const k = prep.intervals.length;
	for (let m = 0; m < 2 ** k; m++) {
		const vals = new Map(base);
		prep.intervals.forEach((path, j) => {
			const p = prep.c.params.get(path)!.param;
			vals.set(path, (m >>> j) & 1 ? p.hi! : p.lo!);
		});
		vertices.push(f(vals));
	}
	return { point, vertices };
}

function toError(err: unknown): PsiExactErrorV1 {
	if (err instanceof PsiModelError) {
		return err.field !== undefined
			? { status: "error", error: err.message, field: err.field }
			: { status: "error", error: err.message };
	}
	throw err;
}

/** Runs the query of a model JSON v1 exactly (see module doc). Never throws on invalid models. */
export function inferPsiModelV1(model: unknown): PsiExactResultV1 {
	let prep: PreparedQuery;
	try {
		prep = prepare(model);
	} catch (err) {
		return toError(err);
	}
	const query = prep.c.query;
	if (prep.ungrounded.length > 0) return { status: "insufficient_evidence", query, ungrounded: prep.ungrounded };
	let range: { point: number[]; vertices: number[][] };
	try {
		range = credal(prep, prep.evaluate);
	} catch (err) {
		return toError(err);
	}
	const lo = range.point.map((_, i) => Math.min(...range.vertices.map(v => v[i]!)));
	const hi = range.point.map((_, i) => Math.max(...range.vertices.map(v => v[i]!)));
	const tags: Record<PsiParamTagV1, number> = { O: 0, C: 0, D: 0 };
	for (const p of prep.dependency) tags[prep.c.params.get(p)!.param.tag as PsiParamTagV1] += 1;
	const base = {
		status: "ok" as const,
		query,
		method: "exact_enumeration" as const,
		inputs_used: prep.dependency,
		tags,
	};
	if (query.type !== "decision") {
		return { ...base, point: range.point[0]!, lo: lo[0]!, hi: hi[0]! };
	}
	const actions: PsiActionEuV1[] = query.actions.map((a, i) => ({
		name: a.name,
		eu_point: range.point[i]!,
		eu_lo: lo[i]!,
		eu_hi: hi[i]!,
	}));
	let top = 0;
	actions.forEach((a, i) => {
		if (a.eu_point > actions[top]!.eu_point) top = i;
	});
	const separated = actions.every((a, i) => i === top || actions[top]!.eu_lo > a.eu_hi);
	return { ...base, actions, best: separated ? actions[top]!.name : null };
}

/**
 * Posterior probability of every joint configuration of the relevant nodes of a marginal query,
 * ranked by point probability (exact enumeration; ranges over interval vertices).
 */
export function inferPsiTopConfigurationsV1(model: unknown, limit: number): PsiDetailResultV1<PsiConfigurationV1> {
	let prep: PreparedQuery;
	try {
		prep = prepare(model);
	} catch (err) {
		return toError(err);
	}
	if (prep.c.query.type !== "marginal")
		return { status: "error", error: "configurations need a marginal query", field: "query.type" };
	if (prep.ungrounded.length > 0) {
		return { status: "insufficient_evidence", query: prep.c.query, ungrounded: prep.ungrounded };
	}
	const plan = prep.plans[0]!;
	if (plan.relevant.length > PSI_MAX_CONFIGURATION_NODES) {
		return {
			status: "error",
			error: `too many relevant nodes for the configuration table (max ${PSI_MAX_CONFIGURATION_NODES})`,
			field: "nodes",
		};
	}
	let range: { point: Float64Array; vertices: Float64Array[] };
	try {
		range = credal(prep, vals => posteriorTable(prep.c, plan, plan.relevant, vals).table);
	} catch (err) {
		return toError(err);
	}
	const order = Array.from(range.point.keys())
		.filter(mask => range.point[mask]! > 0 || range.vertices.some(v => v[mask]! > 0))
		.sort((a, b) => range.point[b]! - range.point[a]! || a - b)
		.slice(0, Math.max(0, limit));
	return {
		status: "ok",
		items: order.map(mask => {
			const assignment: Record<string, 0 | 1> = {};
			plan.relevant.forEach((v, k) => {
				assignment[prep.c.nodes[v]!.id] = ((mask >>> k) & 1) as 0 | 1;
			});
			return {
				assignment,
				point: range.point[mask]!,
				lo: Math.min(...range.vertices.map(v => v[mask]!)),
				hi: Math.max(...range.vertices.map(v => v[mask]!)),
			};
		}),
	};
}

/**
 * One-way swing of a marginal or counterfactual query for every interval parameter it depends on:
 * the parameter at `lo` and at `hi`, all other parameters at their point values (exact).
 */
export function inferPsiTornadoV1(model: unknown): PsiDetailResultV1<PsiTornadoEntryV1> {
	let prep: PreparedQuery;
	try {
		prep = prepare(model);
	} catch (err) {
		return toError(err);
	}
	if (prep.c.query.type === "decision")
		return { status: "error", error: "tornado needs a probability query", field: "query.type" };
	if (prep.ungrounded.length > 0) {
		return { status: "insufficient_evidence", query: prep.c.query, ungrounded: prep.ungrounded };
	}
	try {
		const base = pointValuation(prep.c);
		const items = prep.intervals.map(path => {
			const p = prep.c.params.get(path)!.param;
			const atLo = prep.evaluate(new Map(base).set(path, p.lo!))[0]!;
			const atHi = prep.evaluate(new Map(base).set(path, p.hi!))[0]!;
			return { param: path, atLo, atHi, swing: atHi - atLo };
		});
		items.sort((a, b) => Math.abs(b.swing) - Math.abs(a.swing) || a.param.localeCompare(b.param));
		return { status: "ok", items };
	} catch (err) {
		return toError(err);
	}
}
