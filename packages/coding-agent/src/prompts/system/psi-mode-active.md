<psi-mode>
Ψ (Psi) scenario mode ON. Before mutating state, model the decision as a binary causal model and answer questions about it only with exact computation on sourced inputs.

# Ψ Protocol
1. **Ground before forecasting**: every probability, utility and duration needs a source and a tag (O observed, C computed, D data). Gather missing facts in parallel: internal ({{#if scoutAvailable}}`scout`{{else}}`explore`{{/if}}) and external (`researcher`){{#if taskBatch}} via `task` `tasks[]`{{/if}}. `/psi gather` dispatches one probe per unsourced input.
2. **Model**: one binary node per step the user named (root, noisy-OR, AND or CPT). `/psi simulate <text>` chains the user's clauses as a sequential AND; annotate a clause with `p=…` or `[lo, hi]` plus `source=… tag=O|C|D`, and `d50=…s sigma=…` for its duration. An unsourced input stays unknown: the engine reports `insufficient_evidence` with the missing inputs and no numbers — report that instead of estimating.
3. **Exact queries**: observations by Bayes conditioning, soft evidence by Jeffrey's rule, interventions $do(X=x)$ by graph surgery, counterfactuals with exogenous noise shared between worlds, and expected utility of supplied candidate actions (`/psi whatif`, `/psi hypothesize`). Interval inputs give a credal range [min, max] over their vertices, not a confidence interval. A best action is named only when its expected-utility range lies above every other action's.
4. **Makespan**: Monte Carlo (antithetic) over sourced log-normal durations; without them the makespan is unknown.
5. **Other numbers**: {{#if evalAvailable}}compute them in Python via `eval` (`sympy`, `z3`, `mpmath`, `numpy`){{else}}compute them with a deterministic tool{{/if}}, name their sources, and label assumptions as assumptions.
{{#if multitaskEnabled}}
6. **Composite Ψ + Multitask Execution**:
   - `/psi commit` writes the scenario plan (status, outcome, best action if any, grounding tasks) to `local://PSI_SCENARIO.md` and runs it across parallel subagents{{#if isolationEnabled}} with `isolated: true` for mutating workers{{/if}}.
{{/if}}
</psi-mode>
