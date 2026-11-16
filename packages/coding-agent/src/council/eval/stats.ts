/**
 * Acceptance statistics for council eval (spec §2, A4, A10).
 * Every function here has a scipy-backed twin in `packages/coding-agent/scripts/council_stats.py`; `test/council/eval-stats.test.ts`
 * runs both on shared fixtures and requires identical numbers (|Δ| ≤ 1e-9).
 * Conventions: one-sided bounds use the full alpha in one tail (R ≤ 2 of 124 ⇔ one-sided 95% CP upper ≤ 0.05).
 */

const LANCZOS_G = 7;
const LANCZOS = [
	0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059,
	12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
];

/** ln Γ(x) for x > 0 (Lanczos, g=7). */
export function logGamma(x: number): number {
	if (!(x > 0)) throw new RangeError(`logGamma: x must be > 0, got ${x}`);
	if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - logGamma(1 - x);
	const z = x - 1;
	let sum = LANCZOS[0];
	for (let i = 1; i < LANCZOS_G + 2; i++) sum += LANCZOS[i] / (z + i);
	const t = z + LANCZOS_G + 0.5;
	return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(sum);
}

const EPS = 1e-16;
const TINY = 1e-300;

function betaContinuedFraction(x: number, a: number, b: number): number {
	const qab = a + b;
	const qap = a + 1;
	const qam = a - 1;
	let c = 1;
	let d = 1 - (qab * x) / qap;
	if (Math.abs(d) < TINY) d = TINY;
	d = 1 / d;
	let h = d;
	for (let m = 1; m <= 100_000; m++) {
		const m2 = 2 * m;
		let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
		d = 1 + aa * d;
		if (Math.abs(d) < TINY) d = TINY;
		c = 1 + aa / c;
		if (Math.abs(c) < TINY) c = TINY;
		d = 1 / d;
		h *= d * c;
		aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
		d = 1 + aa * d;
		if (Math.abs(d) < TINY) d = TINY;
		c = 1 + aa / c;
		if (Math.abs(c) < TINY) c = TINY;
		d = 1 / d;
		const del = d * c;
		h *= del;
		if (Math.abs(del - 1) < EPS) return h;
	}
	throw new Error(`betaContinuedFraction did not converge (x=${x}, a=${a}, b=${b})`);
}

/** Regularized incomplete beta I_x(a, b). */
export function incompleteBeta(x: number, a: number, b: number): number {
	if (!(a > 0 && b > 0)) throw new RangeError(`incompleteBeta: a, b must be > 0 (a=${a}, b=${b})`);
	if (x <= 0) return 0;
	if (x >= 1) return 1;
	const front = Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log1p(-x));
	if (x < (a + 1) / (a + b + 2)) return (front * betaContinuedFraction(x, a, b)) / a;
	return 1 - (front * betaContinuedFraction(1 - x, b, a)) / b;
}

/** Inverse of I_x(a, b) in x, by bisection to machine precision. */
export function betaQuantile(p: number, a: number, b: number): number {
	if (!(p >= 0 && p <= 1)) throw new RangeError(`betaQuantile: p must be in [0,1], got ${p}`);
	if (p === 0) return 0;
	if (p === 1) return 1;
	let lo = 0;
	let hi = 1;
	for (let i = 0; i < 200; i++) {
		const mid = (lo + hi) / 2;
		if (mid === lo || mid === hi) break;
		if (incompleteBeta(mid, a, b) < p) lo = mid;
		else hi = mid;
	}
	return (lo + hi) / 2;
}

function gammaSeries(a: number, x: number): number {
	let sum = 1 / a;
	let del = sum;
	let ap = a;
	for (let n = 0; n < 100_000; n++) {
		ap += 1;
		del *= x / ap;
		sum += del;
		if (Math.abs(del) < Math.abs(sum) * EPS) return sum * Math.exp(-x + a * Math.log(x) - logGamma(a));
	}
	throw new Error("gammaSeries did not converge");
}

function gammaContinuedFraction(a: number, x: number): number {
	let b = x + 1 - a;
	let c = 1 / TINY;
	let d = 1 / b;
	let h = d;
	for (let i = 1; i < 100_000; i++) {
		const an = -i * (i - a);
		b += 2;
		d = an * d + b;
		if (Math.abs(d) < TINY) d = TINY;
		c = b + an / c;
		if (Math.abs(c) < TINY) c = TINY;
		d = 1 / d;
		const del = d * c;
		h *= del;
		if (Math.abs(del - 1) < EPS) return Math.exp(-x + a * Math.log(x) - logGamma(a)) * h;
	}
	throw new Error("gammaContinuedFraction did not converge");
}

/** Upper regularized incomplete gamma Q(a, x). */
export function gammaQ(a: number, x: number): number {
	if (x <= 0) return 1;
	if (x < a + 1) return 1 - gammaSeries(a, x);
	return gammaContinuedFraction(a, x);
}

/** Standard normal CDF via erfc(z) = Q(1/2, z²). */
export function normalCdf(x: number): number {
	const q = 0.5 * gammaQ(0.5, (x * x) / 2);
	return x < 0 ? q : 1 - q;
}

export function normalQuantile(p: number): number {
	if (!(p > 0 && p < 1)) throw new RangeError(`normalQuantile: p must be in (0,1), got ${p}`);
	let lo = -40;
	let hi = 40;
	for (let i = 0; i < 200; i++) {
		const mid = (lo + hi) / 2;
		if (mid === lo || mid === hi) break;
		if (normalCdf(mid) < p) lo = mid;
		else hi = mid;
	}
	return (lo + hi) / 2;
}

export function binomPmf(k: number, n: number, p: number): number {
	if (k < 0 || k > n) return 0;
	if (p === 0) return k === 0 ? 1 : 0;
	if (p === 1) return k === n ? 1 : 0;
	return Math.exp(
		logGamma(n + 1) - logGamma(k + 1) - logGamma(n - k + 1) + k * Math.log(p) + (n - k) * Math.log1p(-p),
	);
}

/** P(X ≤ k), X ~ Bin(n, p). */
export function binomCdf(k: number, n: number, p: number): number {
	if (k < 0) return 0;
	if (k >= n) return 1;
	return 1 - incompleteBeta(p, k + 1, n - k);
}

export type Sides = "two-sided" | "lower" | "upper";
export interface Interval {
	lower: number;
	upper: number;
}

function assertCounts(k: number, n: number): void {
	if (!Number.isInteger(k) || !Number.isInteger(n) || n <= 0 || k < 0 || k > n) {
		throw new RangeError(`need integers 0 ≤ k ≤ n, n > 0 (k=${k}, n=${n})`);
	}
}

function assertAlpha(alpha: number): void {
	if (!(alpha > 0 && alpha < 1)) throw new RangeError(`alpha must be in (0,1), got ${alpha}`);
}

/** Exact Clopper–Pearson interval. `lower`/`upper` are one-sided bounds at level 1−alpha. */
export function clopperPearson(k: number, n: number, alpha = 0.05, sides: Sides = "two-sided"): Interval {
	assertCounts(k, n);
	assertAlpha(alpha);
	const tail = sides === "two-sided" ? alpha / 2 : alpha;
	const lower = sides === "upper" || k === 0 ? 0 : betaQuantile(tail, k, n - k + 1);
	const upper = sides === "lower" || k === n ? 1 : betaQuantile(1 - tail, k + 1, n - k);
	return { lower, upper };
}

/** Wilson score interval. */
export function wilson(k: number, n: number, alpha = 0.05, sides: Sides = "two-sided"): Interval {
	assertCounts(k, n);
	assertAlpha(alpha);
	const z = normalQuantile(1 - (sides === "two-sided" ? alpha / 2 : alpha));
	const phat = k / n;
	const denom = 1 + (z * z) / n;
	const centre = (phat + (z * z) / (2 * n)) / denom;
	const half = (z * Math.sqrt((phat * (1 - phat)) / n + (z * z) / (4 * n * n))) / denom;
	return {
		lower: sides === "upper" ? 0 : Math.max(0, centre - half),
		upper: sides === "lower" ? 1 : Math.min(1, centre + half),
	};
}

/** Largest k with one-sided (1−alpha) CP upper bound ≤ delta; −1 when even k = 0 fails. 124 items, δ=0.05 ⇒ 2. */
export function maxFailuresAllowed(n: number, delta: number, alpha = 0.05): number {
	let allowed = -1;
	for (let k = 0; k <= n; k++) {
		if (clopperPearson(k, n, alpha, "upper").upper <= delta) allowed = k;
		else break;
	}
	return allowed;
}

/**
 * n for a paired-binary TOST at true Δ=0 (normal approximation, variance = discordance ψ):
 * n = ⌈(z_{1−α} + z_{1−β/2})² ψ / m²⌉. Spec A4: ψ=0.2 → 172, ψ=0.3 → 257; ψ=0.1 → 86.
 */
export function sampleSizePairedTost(discordance: number, margin = 0.1, alpha = 0.05, power = 0.8): number {
	if (!(discordance > 0 && discordance <= 1)) throw new RangeError(`discordance must be in (0,1], got ${discordance}`);
	if (!(margin > 0 && margin < 1)) throw new RangeError(`margin must be in (0,1), got ${margin}`);
	assertAlpha(alpha);
	if (!(power > 0 && power < 1)) throw new RangeError(`power must be in (0,1), got ${power}`);
	const z = normalQuantile(1 - alpha) + normalQuantile(1 - (1 - power) / 2);
	return Math.ceil((z * z * discordance) / (margin * margin) - 1e-9);
}

/**
 * Power of the U gate "one-sided (1−alpha) CP lower ≥ floor" with n initially wrong items when the true update rate
 * is `pTrue`: P(X ≥ k_min), X ~ Bin(n, pTrue), k_min the fewest updates whose CP lower bound reaches `floor`.
 * 0 when even n of n does not reach it.
 */
export function cpLowerGatePower(n: number, pTrue: number, floor: number, alpha = 0.05): number {
	for (let k = 0; k <= n; k++) {
		if (clopperPearson(k, n, alpha, "lower").lower >= floor) return 1 - binomCdf(k - 1, n, pTrue);
	}
	return 0;
}

/**
 * The power of the CP-lower gate is a sawtooth in n (floor 0.8, p 0.95: n=30 → 0.81, n=31..36 < 0.8). The smallest
 * n from which every larger n up to `maxN` keeps power ≥ `power`: losing an item or two to errors then never drops
 * below it. Floor 0.8, p 0.95, α 0.05 ⇒ 37.
 */
export function cpLowerGateSampleSize(pTrue: number, floor: number, alpha = 0.05, power = 0.8, maxN = 120): number {
	let from = Number.NaN;
	for (let n = maxN; n >= 1; n--) {
		if (cpLowerGatePower(n, pTrue, floor, alpha) < power) break;
		from = n;
	}
	if (Number.isNaN(from)) throw new RangeError(`no n ≤ ${maxN} reaches power ${power} at p=${pTrue}`);
	return from;
}

export interface PairedTostResult {
	n: number;
	clusters: number;
	/** Mean paired difference. */
	delta: number;
	/** p for H0: Δ ≤ −margin. */
	pLower: number;
	/** p for H0: Δ ≥ +margin. */
	pUpper: number;
	p: number;
	equivalent: boolean;
	margin: number;
	alpha: number;
}

/**
 * Exact sign-flip permutation distribution of T = Σ_c ε_c (D_c − μ0 S_c) over all 2^C cluster sign patterns,
 * computed by dynamic programming over (Σ ε D, Σ ε S). Returns P(T ≥ t) (or ≤) at the observed T.
 */
function signFlipTail(sums: number[], sizes: number[], mu0: number, direction: "ge" | "le"): number {
	const maxA = sums.reduce((acc, v) => acc + Math.abs(v), 0);
	const maxB = sizes.reduce((acc, v) => acc + v, 0);
	const width = 2 * maxB + 1;
	let dist = new Float64Array((2 * maxA + 1) * width);
	const idx = (a: number, b: number) => (a + maxA) * width + (b + maxB);
	dist[idx(0, 0)] = 1;
	let spanA = 0;
	let spanB = 0;
	for (let c = 0; c < sums.length; c++) {
		const next = new Float64Array(dist.length);
		const dc = sums[c];
		const sc = sizes[c];
		for (let a = -spanA; a <= spanA; a++) {
			for (let b = -spanB; b <= spanB; b++) {
				const w = dist[idx(a, b)];
				if (w === 0) continue;
				next[idx(a + dc, b + sc)] += w * 0.5;
				next[idx(a - dc, b - sc)] += w * 0.5;
			}
		}
		dist = next;
		spanA += Math.abs(dc);
		spanB += sc;
	}
	const observed = sums.reduce((acc, v) => acc + v, 0) - mu0 * maxB;
	const tol = 1e-9;
	let tail = 0;
	for (let a = -maxA; a <= maxA; a++) {
		for (let b = -maxB; b <= maxB; b++) {
			const w = dist[idx(a, b)];
			if (w === 0) continue;
			const t = a - mu0 * b;
			if (direction === "ge" ? t >= observed - tol : t <= observed + tol) tail += w;
		}
	}
	return Math.min(1, tail);
}

/**
 * Paired TOST |Δ| ≤ margin by exact sign-flip permutation (cluster-level when `clusters` is given:
 * signs flip per source decision, spec §2 "cluster … by source decision").
 * `diffs` are per-pair integer differences (for binary outcomes: a_i − b_i ∈ {−1, 0, 1}).
 */
export function pairedPermutationTost(
	diffs: number[],
	opts: { margin?: number; alpha?: number; clusters?: string[] } = {},
): PairedTostResult {
	const margin = opts.margin ?? 0.1;
	const alpha = opts.alpha ?? 0.05;
	assertAlpha(alpha);
	if (diffs.length === 0) throw new RangeError("pairedPermutationTost: no pairs");
	if (!diffs.every(d => Number.isInteger(d))) throw new RangeError("pairedPermutationTost: diffs must be integers");
	if (opts.clusters && opts.clusters.length !== diffs.length) {
		throw new RangeError("pairedPermutationTost: clusters length must equal diffs length");
	}
	const order: string[] = [];
	const byCluster = new Map<string, { sum: number; size: number }>();
	diffs.forEach((d, i) => {
		const key = opts.clusters ? opts.clusters[i] : String(i);
		let entry = byCluster.get(key);
		if (!entry) {
			entry = { sum: 0, size: 0 };
			byCluster.set(key, entry);
			order.push(key);
		}
		entry.sum += d;
		entry.size += 1;
	});
	const sums = order.map(k => byCluster.get(k)!.sum);
	const sizes = order.map(k => byCluster.get(k)!.size);
	const n = diffs.length;
	const delta = diffs.reduce((acc, v) => acc + v, 0) / n;
	const pLower = signFlipTail(sums, sizes, -margin, "ge");
	const pUpper = signFlipTail(sums, sizes, margin, "le");
	const p = Math.max(pLower, pUpper);
	return { n, clusters: order.length, delta, pLower, pUpper, p, equivalent: p < alpha, margin, alpha };
}

export interface SprtConfig {
	p0: number;
	p1: number;
	alpha: number;
	beta: number;
}
export interface SprtResult {
	decision: "accept_h0" | "accept_h1" | "continue";
	llr: number;
	lowerBound: number;
	upperBound: number;
	/** Observations consumed (stops at the first boundary crossing). */
	n: number;
	failures: number;
}

/** Wald SPRT for a Bernoulli failure rate, H0: p = p0 vs H1: p = p1 (spec §2: R 0.02 vs 0.08). */
export function sprtBernoulli(observations: Iterable<boolean | 0 | 1>, cfg: SprtConfig): SprtResult {
	const { p0, p1, alpha, beta } = cfg;
	if (!(p0 > 0 && p1 < 1 && p0 < p1)) throw new RangeError(`SPRT needs 0 < p0 < p1 < 1 (p0=${p0}, p1=${p1})`);
	assertAlpha(alpha);
	assertAlpha(beta);
	const upperBound = Math.log((1 - beta) / alpha);
	const lowerBound = Math.log(beta / (1 - alpha));
	const winc = Math.log(p1 / p0);
	const linc = Math.log((1 - p1) / (1 - p0));
	let llr = 0;
	let n = 0;
	let failures = 0;
	for (const obs of observations) {
		const x = obs === true || obs === 1;
		n += 1;
		if (x) failures += 1;
		llr += x ? winc : linc;
		if (llr >= upperBound) return { decision: "accept_h1", llr, lowerBound, upperBound, n, failures };
		if (llr <= lowerBound) return { decision: "accept_h0", llr, lowerBound, upperBound, n, failures };
	}
	return { decision: "continue", llr, lowerBound, upperBound, n, failures };
}

/** mulberry32 PRNG (same bit-level algorithm in council_stats.py). */
export function mulberry32(seed: number): () => number {
	let a = seed | 0;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** numpy default (type 7, linear) quantile of a sorted array. */
export function quantileSorted(sorted: number[], q: number): number {
	if (sorted.length === 0) throw new RangeError("quantile of empty array");
	const h = (sorted.length - 1) * q;
	const lo = Math.floor(h);
	const hi = Math.ceil(h);
	return sorted[lo] + (h - lo) * (sorted[hi] - sorted[lo]);
}

export interface BootstrapResult {
	estimate: number;
	lower: number;
	upper: number;
	replicates: number;
	clusters: number;
}

/**
 * Cluster (by source decision) percentile bootstrap of the item mean: resample clusters with replacement,
 * statistic = Σ values / Σ items over the resampled clusters.
 */
export function clusterBootstrapMean(
	values: number[],
	clusters: string[],
	opts: { replicates?: number; seed?: number; alpha?: number } = {},
): BootstrapResult {
	if (values.length === 0 || values.length !== clusters.length) {
		throw new RangeError("clusterBootstrapMean: values and clusters must be non-empty and equal length");
	}
	const replicates = opts.replicates ?? 2000;
	const alpha = opts.alpha ?? 0.05;
	assertAlpha(alpha);
	const order: string[] = [];
	const agg = new Map<string, { sum: number; size: number }>();
	values.forEach((v, i) => {
		let entry = agg.get(clusters[i]);
		if (!entry) {
			entry = { sum: 0, size: 0 };
			agg.set(clusters[i], entry);
			order.push(clusters[i]);
		}
		entry.sum += v;
		entry.size += 1;
	});
	const sums = order.map(k => agg.get(k)!.sum);
	const sizes = order.map(k => agg.get(k)!.size);
	const rng = mulberry32(opts.seed ?? 20261031);
	const c = order.length;
	const stats: number[] = [];
	for (let r = 0; r < replicates; r++) {
		let s = 0;
		let m = 0;
		for (let j = 0; j < c; j++) {
			const pick = Math.floor(rng() * c);
			s += sums[pick];
			m += sizes[pick];
		}
		stats.push(s / m);
	}
	stats.sort((x, y) => x - y);
	return {
		estimate: values.reduce((acc, v) => acc + v, 0) / values.length,
		lower: quantileSorted(stats, alpha / 2),
		upper: quantileSorted(stats, 1 - alpha / 2),
		replicates,
		clusters: c,
	};
}

export interface GateResult {
	id: string;
	description: string;
	pass: boolean;
	detail: string;
	/** Reported-only gates (e.g. δ in v1) never fail the release. */
	gating: boolean;
	/** The trial set this gate needs was not run (`--sets`): neither pass nor fail, and the release cannot pass. */
	notRun?: boolean;
}

export interface IutResult {
	pass: boolean;
	failed: GateResult[];
	notRun: GateResult[];
}

/**
 * Intersection–union policy (Berger 1982): release iff every gating test passes; no multiplicity correction.
 * A gating test that was not run blocks the release without counting as failed (a partial run never passes).
 */
export function intersectionUnion(gates: GateResult[]): IutResult {
	const gating = gates.filter(g => g.gating);
	const notRun = gating.filter(g => g.notRun);
	const failed = gating.filter(g => !g.notRun && !g.pass);
	return { pass: gating.length > 0 && failed.length === 0 && notRun.length === 0, failed, notRun };
}
