#!/usr/bin/env python3
"""
Formal Z3 Verification of the Finite Tensor RSI Selection & Nonregression Contract.

Scope Declaration & Formal Model Bounds (Model Scope != Universal Real-World Correctness):
- Domain: SMT verification over REAL numbers (representing idealized unbounded exact arithmetic).
- Bounded model parameters: N = 4 candidates, M = 4 evaluation scenarios, G = 3 generations,
  incumbent index base_idx = 0.
- Machine floating-point behavior:
  IEEE-754 binary64 arithmetic in finite precision can suffer from severe catastrophic cancellation
  (e.g., [1e16, 3, -1e16] . [1, 1, 1] evaluates to 4.0 under left-to-right float64 addition instead of 3.0).
  The runtime implementation employs exact / compensated Kahan-Babuska-Neumaier summation and scale-aware
  tolerances to match idealized real arithmetic. The proofs below model that exact arithmetic layer.
- Properties certified:
  (1) Finite candidate selection rule with tolerance (`selectReferenceCandidateWithTolerance`),
  (2) Incumbent nonregression under a fixed evaluation objective across all-negative and positive regimes,
  (3) Proof that approximate TensorCore (TF32) screening scores cannot authorize candidate promotion
      when float64 reference scores do not strictly exceed baseline + tolerance,
  (4) Deterministic lowest-index tie and near-tie resolution,
  (5) Simplex weight conservation and monotonic running best trajectory.
- Non-vacuity: Every theorem explicitly checks BOTH premise satisfiability (`sat`) and negated
  conclusion unsatisfiability (`unsat`).
- Explicit Limitations:
  This formal model does NOT prove universal real-world policy optimality, AGI capability,
  causal instrumental-variable (IV) identification, anytime-valid statistical error control,
  or cloud LLM weight modification.
"""

from __future__ import annotations

import json
import sys
import z3


def build_selection_axioms(n_candidates: int, base_idx: int):
    s = [z3.Real(f"s_{i}") for i in range(n_candidates)]
    tau = z3.Real("tau")
    explicit_inputs = z3.Bool("explicit_inputs")
    i_star = z3.Int("i_star")
    s_istar = z3.Real("s_istar")
    s_max = z3.Real("s_max")
    u_before = z3.Real("u_before")
    u_after = z3.Real("u_after")
    u_gain = z3.Real("u_gain")
    promo = z3.Bool("promo")

    eligible = [s[i] > s[base_idx] + tau for i in range(n_candidates)]
    any_eligible = z3.Or(eligible)

    # s_max is the maximum among eligible candidates when any_eligible holds
    max_axioms = [
        z3.Implies(eligible[i], s_max >= s[i]) for i in range(n_candidates)
    ] + [
        z3.Implies(
            any_eligible,
            z3.Or([z3.And(eligible[i], s_max == s[i]) for i in range(n_candidates)]),
        )
    ]

    near_opt = [z3.And(eligible[i], s[i] >= s_max - tau) for i in range(n_candidates)]

    axioms = [tau >= 0] + max_axioms + [
        z3.Implies(z3.Not(any_eligible), i_star == base_idx),
        z3.Or([i_star == i for i in range(n_candidates)]),
    ]
    for i in range(n_candidates):
        no_earlier = (
            z3.And([z3.Not(near_opt[j]) for j in range(i)])
            if i > 0
            else z3.BoolVal(True)
        )
        axioms.append(
            z3.Implies(z3.And(any_eligible, near_opt[i], no_earlier), i_star == i)
        )
        axioms.append(z3.Implies(i_star == i, s_istar == s[i]))

    axioms.extend(
        [
            u_before == s[base_idx],
            u_after == s_istar,
            u_gain == u_after - u_before,
            promo
            == z3.And(
                explicit_inputs,
                i_star != base_idx,
                s_istar - s[base_idx] > tau,
            ),
        ]
    )

    return {
        "s": s,
        "tau": tau,
        "explicit_inputs": explicit_inputs,
        "i_star": i_star,
        "s_istar": s_istar,
        "s_max": s_max,
        "u_before": u_before,
        "u_after": u_after,
        "u_gain": u_gain,
        "promo": promo,
        "any_eligible": any_eligible,
        "axioms": axioms,
    }


def verify_all_theorems() -> dict:
    n_cand = 4
    base_idx = 0
    ctx = build_selection_axioms(n_cand, base_idx)
    s = ctx["s"]
    tau = ctx["tau"]
    explicit_inputs = ctx["explicit_inputs"]
    i_star = ctx["i_star"]
    s_istar = ctx["s_istar"]
    u_before = ctx["u_before"]
    u_after = ctx["u_after"]
    u_gain = ctx["u_gain"]
    promo = ctx["promo"]
    any_eligible = ctx["any_eligible"]
    axioms = ctx["axioms"]

    theorems = {}

    # Theorem 1: Finite incumbent nonregression, tau-optimality, and promotion gate
    # (including all-negative payoff regimes).
    s_prem1_improve = z3.Solver()
    s_prem1_improve.add(axioms)
    s_prem1_improve.add([s[i] < 0 for i in range(n_cand)])
    s_prem1_improve.add(tau > 0, explicit_inputs, promo)
    prem1_improve_sat = s_prem1_improve.check() == z3.sat

    s_prem1_regress = z3.Solver()
    s_prem1_regress.add(axioms)
    s_prem1_regress.add([s[i] < 0 for i in range(n_cand)])
    s_prem1_regress.add(z3.Not(any_eligible))
    prem1_regress_sat = s_prem1_regress.check() == z3.sat

    s_thm1 = z3.Solver()
    s_thm1.add(axioms)
    neg_conclusion_1 = z3.Or(
        u_after < u_before,
        u_gain < 0,
        z3.And(explicit_inputs, any_eligible, z3.Or(z3.Not(promo), u_gain <= tau)),
        z3.And(z3.Not(any_eligible), z3.Or(promo, i_star != base_idx, u_gain != 0)),
        z3.Or([s_istar + tau < s[j] for j in range(n_cand)]),
    )
    s_thm1.add(neg_conclusion_1)
    thm1_unsat = s_thm1.check() == z3.unsat

    theorems["theorem1_finite_nonregression_and_promotion_gate"] = {
        "premisesSatisfiableImprovingAllNegative": prem1_improve_sat,
        "premisesSatisfiableRegressingAllNegative": prem1_regress_sat,
        "negatedConclusionUnsat": thm1_unsat,
        "verified": bool(prem1_improve_sat and prem1_regress_sat and thm1_unsat),
    }

    # Theorem 2: Approximate TensorCore (TF32) screening scores cannot authorize promotion
    # when float64 reference scores do not exceed baseline + tau (referenceOverrodeScreening = True).
    s_tc = [z3.Real(f"s_tc_{i}") for i in range(n_cand)]
    i_screen = z3.Int("i_screen")
    ref_overrode_screen = z3.Bool("ref_overrode_screen")
    eps_tf32 = z3.Real("eps_tf32")
    tc_premises = axioms + [
        tau > 0,
        eps_tf32 > tau,
        explicit_inputs,
        i_screen == 1,
        *[s_tc[1] > s_tc[j] for j in range(n_cand) if j != 1],
        s_tc[1] > s_tc[base_idx] + tau,
        ref_overrode_screen == (i_star != i_screen),
        *[
            z3.And(s_tc[i] - s[i] <= eps_tf32, s[i] - s_tc[i] <= eps_tf32)
            for i in range(n_cand)
        ],
        *[s[i] <= s[base_idx] + tau for i in range(1, n_cand)],
    ]
    s_prem2 = z3.Solver()
    s_prem2.add(tc_premises)
    prem2_sat = s_prem2.check() == z3.sat

    s_thm2 = z3.Solver()
    s_thm2.add(tc_premises)
    s_thm2.add(z3.Or(promo, i_star != base_idx, z3.Not(ref_overrode_screen)))
    thm2_unsat = s_thm2.check() == z3.unsat

    theorems["theorem2_tensor_core_screening_cannot_authorize_promotion"] = {
        "premisesSatisfiable": prem2_sat,
        "negatedConclusionUnsat": thm2_unsat,
        "verified": bool(prem2_sat and thm2_unsat),
    }

    # Theorem 3: Deterministic tie and near-tie resolution (incumbent wins near-ties;
    # lowest index wins among near-tied improving candidates within tau).
    tie_premises = axioms + [
        tau > 0,
        s[1] > s[base_idx] + tau,
        s[2] > s[1],
        s[2] - s[1] <= tau,
        s[3] <= s[base_idx] + tau,
    ]
    s_prem3 = z3.Solver()
    s_prem3.add(tie_premises)
    prem3_sat = s_prem3.check() == z3.sat

    s_thm3 = z3.Solver()
    s_thm3.add(tie_premises)
    s_thm3.add(i_star != 1)
    thm3_unsat = s_thm3.check() == z3.unsat

    theorems["theorem3_deterministic_tie_and_near_tie_resolution"] = {
        "premisesSatisfiable": prem3_sat,
        "negatedConclusionUnsat": thm3_unsat,
        "verified": bool(prem3_sat and thm3_unsat),
    }

    # Theorem 4: Simplex weight normalization and monotone fixed-objective trajectory.
    m_scen = 4
    w_un = [z3.Real(f"w_un_{m}") for m in range(m_scen)]
    w_norm = [z3.Real(f"w_norm_{m}") for m in range(m_scen)]
    z_sum = z3.Real("z_sum")
    traj = [z3.Real(f"traj_{g}") for g in range(3)]
    cand_gen = [z3.Real(f"cand_gen_{g}") for g in range(3)]

    w_premises = [
        *[w_un[m] > 0 for m in range(m_scen)],
        z_sum == sum(w_un),
        *[w_norm[m] * z_sum == w_un[m] for m in range(m_scen)],
        tau >= 0,
        traj[0] == z3.If(cand_gen[0] > s[base_idx] + tau, cand_gen[0], s[base_idx]),
        traj[1] == z3.If(cand_gen[1] > traj[0] + tau, cand_gen[1], traj[0]),
        traj[2] == z3.If(cand_gen[2] > traj[1] + tau, cand_gen[2], traj[1]),
    ]
    s_prem4 = z3.Solver()
    s_prem4.add(w_premises)
    s_prem4.add(
        cand_gen[0] < s[base_idx],
        cand_gen[1] > s[base_idx] + tau,
        cand_gen[2] < cand_gen[1],
    )
    prem4_sat = s_prem4.check() == z3.sat

    s_thm4 = z3.Solver()
    s_thm4.add(w_premises)
    s_thm4.add(
        z3.Or(
            *[w_norm[m] <= 0 for m in range(m_scen)],
            *[w_norm[m] >= 1 for m in range(m_scen)],
            sum(w_norm) != 1,
            traj[0] < s[base_idx],
            traj[1] < traj[0],
            traj[2] < traj[1],
        )
    )
    thm4_unsat = s_thm4.check() == z3.unsat

    theorems["theorem4_simplex_weights_and_monotone_trajectory"] = {
        "premisesSatisfiable": prem4_sat,
        "negatedConclusionUnsat": thm4_unsat,
        "verified": bool(prem4_sat and thm4_unsat),
    }

    all_verified = all(t["verified"] for t in theorems.values())
    return {
        "verified": all_verified,
        "modelScope": "finite_selection_and_nonregression_contract_only",
        "scopeBounds": {
            "candidateCountN": n_cand,
            "scenarioCountM": m_scen,
            "trajectoryGenerationsG": 3,
            "incumbentIndex": base_idx,
            "arithmeticDomain": "Reals (idealized compensated arithmetic without float64 precision limit)",
        },
        "scopeLimitations": {
            "universalRealWorldCorrectnessClaimed": False,
            "causalIvIdentificationClaimed": False,
            "anytimeValidStatisticalGuaranteeClaimed": False,
            "cloudLlmWeightMutationClaimed": False,
        },
        "theorems": theorems,
    }


if __name__ == "__main__":
    report = verify_all_theorems()
    print(json.dumps(report, indent=2))
    sys.exit(0 if report["verified"] else 1)
