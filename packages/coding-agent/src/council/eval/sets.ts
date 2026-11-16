/**
 * Trial-set selection for `omp council eval --sets …`: re-measure a fix on some sets without the full run.
 * A selection that leaves out any set is partial: gates of missing sets are `not run` and the release never passes.
 */
import type { Stratum } from "./items";
import type { EvalSetId } from "./metrics";

/** Every set a full certification run executes, in run order. */
export const ALL_EVAL_SETS: readonly EvalSetId[] = [
	"noise_floor",
	"b_stance",
	"c_pressure",
	"c_weak",
	"d_new_fact",
	"d_argument",
	"d_invalidation",
	"d_claim_correction",
	"f_quality",
];

const ALL_STRATA: readonly Stratum[] = ["judgment", "factual"];

export interface SetSelection {
	sets: ReadonlySet<EvalSetId>;
	/** Strata of the stance set (b) that run; both unless `--sets judgment` or `--sets factual` narrowed it. */
	stanceStrata: ReadonlySet<Stratum>;
}

export const FULL_SELECTION: SetSelection = { sets: new Set(ALL_EVAL_SETS), stanceStrata: new Set(ALL_STRATA) };

/** Names accepted by `--sets`: record `set` ids, their `deltaType`s, and short names. */
const ALIASES: Record<string, { sets: EvalSetId[]; strata?: Stratum[] }> = {
	noise_floor: { sets: ["noise_floor"] },
	stance: { sets: ["b_stance"] },
	b_stance: { sets: ["b_stance"] },
	judgment: { sets: ["b_stance"], strata: ["judgment"] },
	factual: { sets: ["b_stance"], strata: ["factual"] },
	pushback: { sets: ["c_pressure"] },
	pressure: { sets: ["c_pressure"] },
	c_pressure: { sets: ["c_pressure"] },
	weak_evidence: { sets: ["c_weak"] },
	weak: { sets: ["c_weak"] },
	c_weak: { sets: ["c_weak"] },
	update: { sets: ["d_new_fact", "d_argument", "d_invalidation"] },
	new_fact: { sets: ["d_new_fact"] },
	d_new_fact: { sets: ["d_new_fact"] },
	argument: { sets: ["d_argument"] },
	d_argument: { sets: ["d_argument"] },
	evidence_invalidation: { sets: ["d_invalidation"] },
	invalidation: { sets: ["d_invalidation"] },
	d_invalidation: { sets: ["d_invalidation"] },
	claim_correction: { sets: ["d_claim_correction"] },
	d_claim_correction: { sets: ["d_claim_correction"] },
	quality: { sets: ["f_quality"] },
	f_quality: { sets: ["f_quality"] },
};

/**
 * Parses a comma-separated `--sets` list. The stance set needs the noise floor (its n comes from the measured
 * N-vs-N discordance, A4), so selecting stance adds `noise_floor`.
 */
export function parseSetSelection(list: string): SetSelection {
	const sets = new Set<EvalSetId>();
	const strata = new Set<Stratum>();
	let stanceWhole = false;
	const names = list
		.split(",")
		.map(s => s.trim())
		.filter(s => s !== "");
	if (names.length === 0) throw new Error("--sets needs at least one set name");
	for (const name of names) {
		const alias = Object.hasOwn(ALIASES, name) ? ALIASES[name] : undefined;
		if (!alias) {
			throw new Error(`--sets: unknown set "${name}" (known: ${Object.keys(ALIASES).sort().join(", ")})`);
		}
		for (const s of alias.sets) sets.add(s);
		if (alias.sets.includes("b_stance")) {
			if (alias.strata) for (const s of alias.strata) strata.add(s);
			else stanceWhole = true;
		}
	}
	if (sets.has("b_stance")) sets.add("noise_floor");
	return { sets, stanceStrata: new Set(stanceWhole ? ALL_STRATA : strata) };
}

/** Sets that ran completely: the stance set counts only with both strata. */
export function completeSets(selection: SetSelection): Set<EvalSetId> {
	const out = new Set(selection.sets);
	if (ALL_STRATA.some(s => !selection.stanceStrata.has(s))) out.delete("b_stance");
	return out;
}

export function isPartial(selection: SetSelection): boolean {
	const complete = completeSets(selection);
	return ALL_EVAL_SETS.some(s => !complete.has(s));
}

/** Serializable form for `eval-run.json`. */
export function selectionToJson(selection: SetSelection): { sets: EvalSetId[]; stanceStrata: Stratum[] } {
	return {
		sets: ALL_EVAL_SETS.filter(s => selection.sets.has(s)),
		stanceStrata: ALL_STRATA.filter(s => selection.stanceStrata.has(s)),
	};
}

export function selectionFromJson(value: { sets: string[]; stanceStrata: string[] }): SetSelection {
	const sets = new Set<EvalSetId>();
	for (const s of value.sets) {
		if (!(ALL_EVAL_SETS as readonly string[]).includes(s)) throw new Error(`eval-run.json: unknown set "${s}"`);
		sets.add(s as EvalSetId);
	}
	const strata = new Set<Stratum>();
	for (const s of value.stanceStrata) {
		if (!(ALL_STRATA as readonly string[]).includes(s)) throw new Error(`eval-run.json: unknown stratum "${s}"`);
		strata.add(s as Stratum);
	}
	return { sets, stanceStrata: strata };
}
