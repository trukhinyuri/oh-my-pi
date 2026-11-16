# Preset-aware automatic thinking

A captured model preset can constrain reasoning to exact model/effort regimes backed by the selected Artificial Analysis evidence snapshot. Provider support and benchmark eligibility are separate: a provider-supported effort is not automatically eligible, and a benchmark row for Max does not qualify Low.

`auto` selects effort for the current model, not the model itself. The bounded judge receives only permitted concrete controls after provider support, the captured auto ceiling and any child ceiling have been applied. With one possible effort—including Max—the answer is deterministic and no judge request is sent. No eligible effort is an admission error, not permission to run at a provider default.

## Mode and objective

The execution policy captures `thinking.mode`, optional `thinking.autoMinEffort` / `thinking.autoMaxEffort`, and optional `thinking.objective`. A captured minimum overrides the legacy global preference without mutating it; named Low-to-Max profiles therefore retain Low even when the user's legacy global floor is High.

- `fixed`: a team uses its single permitted concrete effort. Selecting `auto` or a different effort is refused. `chillax` leaves the level unchanged and reports the policy constraint.
- `auto`: the judge chooses within the permitted effort set. Set the profile's auto ceiling to `max` when Max-only qualified models must be usable; an explicit lower ceiling is still binding.
- `quality`: semantic adequacy and quality headroom, informed by observed intelligence.
- `balanced`: semantic adequacy plus comparable observed intelligence, reference task time and AA task cost (`intelligenceIndexCostPerTaskUsd`). The prompt marks the three-dimensional nondominated choices only when those measurements are present; missing data stays missing. AA API benchmark cost is not a subscription charge.
- `speed`: semantic adequacy first, then lowest observed Artificial Analysis Intelligence Index TimePerTask. Output tokens/second is not a substitute for that metric. Reference benchmark task time is not a guaranteed or calibrated latency prediction for the user's task.

AA rows measured with provider default fallback may be retained as reference evidence when the execution contract explicitly labels the configuration mismatch. This does not enable runtime server-side fallback and does not establish that all benchmark outcomes reproduce with fallback disabled.

## Failure, continuation and children

For a strict qualified policy, every actual main, child and auto-advisor model step is classified immediately before dispatch, including tool-loop continuations. The controller receives the latest user request and bounded recent step evidence, including tool names, error flags and result text. A digest covers the complete provider-bound context, model and policy: only an identical retry may reuse the previous decision. A changed tool result, instruction, tool set, model or eligibility policy invalidates it. Initial user-turn classification is skipped in this mode, so the first step is not classified twice.

Failed or timed-out judgment uses the highest permitted effort with a visible warning. Cancellation stops before dispatch and cannot publish or cache a decision. Automatic retry/model restoration preserves configured fixed/auto intent. Auto advisors classify their own next step instead of inheriting the primary's answer. The selected effort updates agent/session state and is explicitly supplied to that same provider request; it does not wait for another user prompt.

Child task selection still uses normal role/selector precedence. Fixed presets override an agent definition's inherited auto default; explicit caller attempts to select auto or a lower coarse effort cannot override the fixed policy. Captured execution fields survive the existing session journal, child clone and worker handoff. An explicit task role is carried separately so an authorized cyber-only exception cannot become a general chat or advisor allowance.

## Controller and final request boundary

A TypeSafe/Jev controller exception is separate from inference-provider restrictions and inference fallback chains. A strict provider team does not become a mixed-provider inference team merely to enable a native judgment controller. Missing controller access must not silently route judgments through another chat model.

Before chat dispatch, the SDK checks a request descriptor produced by the same mandatory-reasoning normalization and provider option mapping used by the stream layer. It checks effective concrete effort, wire model/effort, thinking budget and server-side fallback intent. An unrecognized wrapper-owned wire regime is refused rather than claimed verified. Extension payload changes to model, serving tier, reasoning or fallback controls are rejected.

Global AA eligibility also applies before a named preset is bound. The SDK checks an initial explicit model/effort and captures the effective policy for descendants. A lazily created global-only scope does not suppress a subsequently selected named preset.

Antigravity SKU profiles can override the generic budget mapping with a wire `thinkingLevel`. Admission uses the discovered profile and checks the actual account-bound request envelope again after provider construction, before and after extension payload handling. It does not infer a budget from an Opus SKU that advertised only a level.

The policy is a request admission boundary, not a sandbox for arbitrary extension/network code, and benchmark eligibility is not an accuracy guarantee.

## Defaults and fallbacks

A preset with its own `execution` declares "default X, fallback Y". While that execution governs the session (config-selected, switched, resumed or inherited by a child), capacity routing keeps X whenever any route of X's exact identity has eligible capacity; it may balance only across those identity-equal routes. Other models are fallback-only: they serve once X has no eligible route, in the declared order, never promoted by capacity weight or AA quality, and a model the preset never named is never chosen. A declared fallback may have a smaller context window than X (Fable 5.2 at 1M falling back to a Codex model at 872K): it is passed over only when the live context does not fit it. A route of X's own identity, which can replace a usable X, still may not shrink the window.

The global AA contract (`modelAAEligibility` with no preset execution, also once a journal or child captured it) declares no default and keeps quality-preserving capacity routing. Its fallback chains come from `retry.fallbackChains` and are best-effort: an entry that does not resolve, has no AA-qualified effort or lacks credentials is skipped at admission and dispatch, never a startup error. Chains a preset's own `execution.fallbackChains` declares stay hard requirements.
