Manage active goal-mode objective.

Single `op` field:
- `create`: starts goal; enables goal mode. Requires `objective`; optional positive `token_budget`. Only when no goal exists and none is paused.
- `get`: returns current active/paused goal and remaining token budget.
- `resume`: re-activates paused goal for continued work.
- `set_checks`: provide `checks` as executable shell commands proving the objective; freezes them once. Only the user may change frozen checks.
- `complete`: requires `evidence` mapping every success criterion to proof. The enforced checks, independent verifier and user acceptance must pass; fix the work when refused, never lower the bar.
- `drop`: provide a `reason`; only the user may explicitly approve dropping the goal. Without UI use `/goal drop`.

Paused goal from `get` → MUST `resume` before continuing work.
