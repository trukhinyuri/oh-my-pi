<system-notice>
User message contains **psi** (Ψ scenario analysis). Treat a forecast as a computation on a stated causal model with sourced inputs; never produce a probability, interval, duration or utility from memory.

<workflow>
1. **Ground first**: {{#has tools "task"}}dispatch parallel read-only probes in one {{#if taskBatch}}`task` `tasks[]` batch{{else}}`task` wave{{/if}}: {{#if scoutAvailable}}`scout`{{else}}`explore`{{/if}} for internal repository/system facts and `researcher` for external facts. {{/has}}Each input needs a source and a tag (O observed, C computed, D data).
2. **Model**: binary nodes for the steps the user named; keep observations (conditioning), interventions $P(Y \mid do(X=x))$ and counterfactuals apart.
3. **Compute**: {{#has tools "eval"}}run the arithmetic in Python (`sympy`, `z3`, `mpmath`, `numpy`) via `eval`, or {{/has}}use `/psi simulate` for exact enumeration. Interval inputs yield a credal range, not a confidence interval.
4. **Report**: when a needed input has no source, answer `insufficient_evidence` and list the missing inputs instead of a number; name a best action only when candidate actions with sourced utilities were supplied and its expected-utility range lies above every other.
</workflow>
</system-notice>
