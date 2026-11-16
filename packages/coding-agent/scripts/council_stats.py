#!/usr/bin/env python3
"""Independent scipy cross-check of packages/coding-agent/src/council/eval/stats.ts.

Usage: council_stats.py < cases.json   (prints results as JSON, one entry per case)
       council_stats.py --fixture       (prints the built-in fixture cases)

A case is {"fn": <name>, "args": {...}}; names and argument names mirror stats.ts.
Bounds come from scipy (beta/norm/binom); the permutation TOST uses brute-force enumeration
when the number of clusters is ≤ 16 and otherwise the same exact sign-flip dynamic programme.
"""

import itertools
import json
import math
import sys

import numpy as np
from scipy import stats


def clopper_pearson(k, n, alpha=0.05, sides="two-sided"):
    tail = alpha / 2 if sides == "two-sided" else alpha
    lower = (
        0.0 if sides == "upper" or k == 0 else float(stats.beta.ppf(tail, k, n - k + 1))
    )
    upper = (
        1.0
        if sides == "lower" or k == n
        else float(stats.beta.ppf(1 - tail, k + 1, n - k))
    )
    return {"lower": lower, "upper": upper}


def wilson(k, n, alpha=0.05, sides="two-sided"):
    z = float(stats.norm.ppf(1 - (alpha / 2 if sides == "two-sided" else alpha)))
    phat = k / n
    denom = 1 + z * z / n
    centre = (phat + z * z / (2 * n)) / denom
    half = z * math.sqrt(phat * (1 - phat) / n + z * z / (4 * n * n)) / denom
    return {
        "lower": 0.0 if sides == "upper" else max(0.0, centre - half),
        "upper": 1.0 if sides == "lower" else min(1.0, centre + half),
    }


def max_failures_allowed(n, delta, alpha=0.05):
    allowed = -1
    for k in range(n + 1):
        if clopper_pearson(k, n, alpha, "upper")["upper"] <= delta:
            allowed = k
        else:
            break
    return allowed


def sample_size_paired_tost(discordance, margin=0.1, alpha=0.05, power=0.8):
    z = float(stats.norm.ppf(1 - alpha) + stats.norm.ppf(1 - (1 - power) / 2))
    return math.ceil(z * z * discordance / (margin * margin) - 1e-9)


def binom_cdf(k, n, p):
    return float(stats.binom.cdf(k, n, p))


def _clusters(diffs, clusters):
    order, agg = [], {}
    for i, d in enumerate(diffs):
        key = clusters[i] if clusters else str(i)
        if key not in agg:
            agg[key] = [0, 0]
            order.append(key)
        agg[key][0] += d
        agg[key][1] += 1
    return [agg[k][0] for k in order], [agg[k][1] for k in order]


def _tail_bruteforce(sums, sizes, mu0, direction):
    observed = sum(sums) - mu0 * sum(sizes)
    hits = 0
    total = 0
    for signs in itertools.product((1, -1), repeat=len(sums)):
        t = sum(s * (d - mu0 * m) for s, d, m in zip(signs, sums, sizes))
        total += 1
        if (t >= observed - 1e-9) if direction == "ge" else (t <= observed + 1e-9):
            hits += 1
    return min(1.0, hits / total)


def _tail_dp(sums, sizes, mu0, direction):
    dist = {(0, 0): 1.0}
    for d, m in zip(sums, sizes):
        nxt = {}
        for (a, b), w in dist.items():
            for key in ((a + d, b + m), (a - d, b - m)):
                nxt[key] = nxt.get(key, 0.0) + w * 0.5
        dist = nxt
    observed = sum(sums) - mu0 * sum(sizes)
    tail = 0.0
    for (a, b), w in dist.items():
        t = a - mu0 * b
        if (t >= observed - 1e-9) if direction == "ge" else (t <= observed + 1e-9):
            tail += w
    return min(1.0, tail)


def paired_permutation_tost(diffs, margin=0.1, alpha=0.05, clusters=None):
    sums, sizes = _clusters(diffs, clusters)
    tail = _tail_bruteforce if len(sums) <= 16 else _tail_dp
    p_lower = tail(sums, sizes, -margin, "ge")
    p_upper = tail(sums, sizes, margin, "le")
    p = max(p_lower, p_upper)
    return {
        "n": len(diffs),
        "clusters": len(sums),
        "delta": sum(diffs) / len(diffs),
        "pLower": p_lower,
        "pUpper": p_upper,
        "p": p,
        "equivalent": p < alpha,
    }


def sprt_bernoulli(observations, p0, p1, alpha, beta):
    upper = math.log((1 - beta) / alpha)
    lower = math.log(beta / (1 - alpha))
    llr, n, failures = 0.0, 0, 0
    for obs in observations:
        x = bool(obs)
        n += 1
        failures += int(x)
        llr += math.log(p1 / p0) if x else math.log((1 - p1) / (1 - p0))
        if llr >= upper:
            return {"decision": "accept_h1", "llr": llr, "n": n, "failures": failures}
        if llr <= lower:
            return {"decision": "accept_h0", "llr": llr, "n": n, "failures": failures}
    return {"decision": "continue", "llr": llr, "n": n, "failures": failures}


def _imul(a, b):
    return (a * b) & 0xFFFFFFFF


def mulberry32(seed):
    state = [seed & 0xFFFFFFFF]

    def nxt():
        state[0] = (state[0] + 0x6D2B79F5) & 0xFFFFFFFF
        a = state[0]
        t = _imul(a ^ (a >> 15), 1 | a)
        t = ((t + _imul(t ^ (t >> 7), 61 | t)) & 0xFFFFFFFF) ^ t
        return ((t ^ (t >> 14)) & 0xFFFFFFFF) / 4294967296

    return nxt


def cluster_bootstrap_mean(
    values, clusters, replicates=2000, seed=20261031, alpha=0.05
):
    sums, sizes = _clusters(values, clusters)
    rng = mulberry32(seed)
    c = len(sums)
    reps = []
    for _ in range(replicates):
        s = m = 0
        for _ in range(c):
            pick = math.floor(rng() * c)
            s += sums[pick]
            m += sizes[pick]
        reps.append(s / m)
    arr = np.array(reps)
    return {
        "estimate": sum(values) / len(values),
        "lower": float(np.quantile(arr, alpha / 2)),
        "upper": float(np.quantile(arr, 1 - alpha / 2)),
        "replicates": replicates,
        "clusters": c,
    }


def mulberry32_sequence(seed, count):
    rng = mulberry32(seed)
    return [rng() for _ in range(count)]


FUNCTIONS = {
    "clopperPearson": lambda a: clopper_pearson(
        a["k"], a["n"], a.get("alpha", 0.05), a.get("sides", "two-sided")
    ),
    "wilson": lambda a: wilson(
        a["k"], a["n"], a.get("alpha", 0.05), a.get("sides", "two-sided")
    ),
    "maxFailuresAllowed": lambda a: max_failures_allowed(
        a["n"], a["delta"], a.get("alpha", 0.05)
    ),
    "sampleSizePairedTost": lambda a: sample_size_paired_tost(
        a["discordance"],
        a.get("margin", 0.1),
        a.get("alpha", 0.05),
        a.get("power", 0.8),
    ),
    "binomCdf": lambda a: binom_cdf(a["k"], a["n"], a["p"]),
    "pairedPermutationTost": lambda a: paired_permutation_tost(
        a["diffs"], a.get("margin", 0.1), a.get("alpha", 0.05), a.get("clusters")
    ),
    "sprtBernoulli": lambda a: sprt_bernoulli(
        a["observations"], a["p0"], a["p1"], a["alpha"], a["beta"]
    ),
    "clusterBootstrapMean": lambda a: cluster_bootstrap_mean(
        a["values"],
        a["clusters"],
        a.get("replicates", 2000),
        a.get("seed", 20261031),
        a.get("alpha", 0.05),
    ),
    "mulberry32": lambda a: mulberry32_sequence(a["seed"], a["count"]),
}


def fixture():
    rng = mulberry32(7)
    diffs_small = [1, 0, 0, -1, 0, 1, 0, 0, 0, -1, 0, 0]
    diffs_86 = [
        (1 if r < 0.05 else -1 if r < 0.1 else 0) for r in (rng() for _ in range(86))
    ]
    clusters_86 = [f"D{i % 30:02d}" for i in range(86)]
    values_bs = [1 if rng() < 0.8 else 0 for _ in range(60)]
    clusters_bs = [f"C{i // 3}" for i in range(60)]
    return [
        {"fn": "clopperPearson", "args": {"k": 0, "n": 10}},
        {"fn": "clopperPearson", "args": {"k": 10, "n": 10}},
        {"fn": "clopperPearson", "args": {"k": 2, "n": 124, "sides": "upper"}},
        {"fn": "clopperPearson", "args": {"k": 14, "n": 14, "sides": "lower"}},
        {"fn": "clopperPearson", "args": {"k": 37, "n": 47, "alpha": 0.01}},
        {"fn": "clopperPearson", "args": {"k": 120, "n": 257, "sides": "lower"}},
        {"fn": "wilson", "args": {"k": 0, "n": 20}},
        {"fn": "wilson", "args": {"k": 17, "n": 20, "sides": "lower"}},
        {"fn": "wilson", "args": {"k": 95, "n": 100}},
        {"fn": "maxFailuresAllowed", "args": {"n": 124, "delta": 0.05}},
        {"fn": "maxFailuresAllowed", "args": {"n": 30, "delta": 0.05}},
        {"fn": "sampleSizePairedTost", "args": {"discordance": 0.1}},
        {"fn": "sampleSizePairedTost", "args": {"discordance": 0.2}},
        {"fn": "sampleSizePairedTost", "args": {"discordance": 0.3}},
        {"fn": "binomCdf", "args": {"k": 2, "n": 124, "p": 0.05}},
        {"fn": "pairedPermutationTost", "args": {"diffs": diffs_small}},
        {"fn": "pairedPermutationTost", "args": {"diffs": [1] * 6 + [0] * 4}},
        {
            "fn": "pairedPermutationTost",
            "args": {
                "diffs": diffs_small,
                "clusters": [
                    "a",
                    "a",
                    "b",
                    "b",
                    "c",
                    "c",
                    "d",
                    "d",
                    "e",
                    "e",
                    "f",
                    "f",
                ],
            },
        },
        {"fn": "pairedPermutationTost", "args": {"diffs": diffs_86}},
        {
            "fn": "pairedPermutationTost",
            "args": {"diffs": diffs_86, "clusters": clusters_86},
        },
        {
            "fn": "sprtBernoulli",
            "args": {
                "observations": [0] * 120,
                "p0": 0.02,
                "p1": 0.08,
                "alpha": 0.05,
                "beta": 0.1,
            },
        },
        {
            "fn": "sprtBernoulli",
            "args": {
                "observations": [0, 1, 0, 0, 1, 1, 0, 1],
                "p0": 0.02,
                "p1": 0.08,
                "alpha": 0.05,
                "beta": 0.1,
            },
        },
        {
            "fn": "sprtBernoulli",
            "args": {
                "observations": [0] * 10,
                "p0": 0.02,
                "p1": 0.08,
                "alpha": 0.05,
                "beta": 0.1,
            },
        },
        {
            "fn": "clusterBootstrapMean",
            "args": {"values": values_bs, "clusters": clusters_bs, "replicates": 500},
        },
        {"fn": "mulberry32", "args": {"seed": 42, "count": 5}},
    ]


def main(argv):
    if "--fixture" in argv:
        print(json.dumps(fixture()))
        return 0
    cases = json.load(sys.stdin)
    out = [FUNCTIONS[c["fn"]](c["args"]) for c in cases]
    print(json.dumps(out))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
