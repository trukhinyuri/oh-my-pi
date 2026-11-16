# Coordinator truth boundaries

## Preparation is not verification

`verifyOutwardText6Gate` is deterministic lint, not a semantic verifier. `stylePassed` reports the observed lexical/length checks; `semanticStatus` is `not_checked`. The aggregate `passed` does not become true from a source-age number or an `answersAskedQuestion` boolean. Actual claim coverage, answer relevance and ownership require independent source review.

`repairOutwardDraft` returns the exact original bytes with findings. It never strips metadata-like lines, greetings, sign-offs, Russian safety tails, uncertainty or prohibitions. Empty input remains empty. Length/style defects need human editing; no rewrite establishes source truth. Forecast suggestions preserve supplied text; an empty forecast request is an input error, not permission to synthesize facts.

`applyDecision.success` means a draft was prepared with passing style checks and permitted focus, **not** that it was typed into an external composer, fact-checked, approved or sent. Background snapshots and preparation remain available while another item holds visible focus. Refused focus returns no staged text and records no successful decision. CLI/ACP/Desktop show style and semantic status separately; Desktop does not stage an offline fallback after refusal.

Missing/invalid queue data is `unavailable`; a valid empty queue is `queue_empty`. No demo queue, target, draft or goal is adopted as live. An explicit `agentDir` is isolated; it never falls back to the user's home. Domain filtering can produce an empty queue. Status/fast-ack routes do not fabricate an item. Preparation requires a real target. `queueingSpeedupFactor`, baseline and response wait remain null without observations; the acknowledgment says only that a question was received, not that checks are executing. The situations command lists method definitions, not live pass rates.

Desktop starts without a selected draft or offline queue. Select/switch explicitly to load an item; load A/B/C or acknowledgment text explicitly before preparing the edited draft. Queue refresh never changes the foreground card, recipient or text. Async selection, verification and preparation responses are revision/request-bound; verification applies findings only, never returned rewrite text. Preparation sends the captured item/recipient/channel/target, and the backend rejects destination changes. Preparation does not insert into chat or an external composer. Tab and the former ghost suggestion leave composer text unchanged and show unknown probabilities.

Queue items with a valid ID are retained even without a title: display text comes from the item's title, summary, decision ask, matching brief title, then the exact ID. Preparation refusals distinguish focus lock, missing destination and style findings. Forecast consequence text reports unobserved outcomes rather than promising approval.

## Focus and send readback

Acquiring another item's focus never preempts the current item. Explicit human `user_skipped`, `user_cancelled` and `user_switched` actions must name the current locked item. `sent_verified` is not a public release reason. CLI `/coord park <currentItemId>` and `/coord switch <currentItemId>` release by user choice, not delivery. ACP `_omp/coordinator/release-focus` takes `{ itemId, reason }` with one of those user reasons; Desktop exposes Select/switch and Park controls. Park keeps the text but removes its staging destination.

ACP status includes the actual process focus lock. A reloaded/new Desktop renderer can explicitly Park that matching item even if it no longer exists in the queue; merely loading status or reopening the renderer does not release it. A stale displayed lock cannot release a different current lock.

A send completion requires a readback matching the staged item, exact target, SHA-256 draft bytes, and sending account. `senderId` and readback `authorId`/`accountId` use the same canonical identity (engine staging currently uses the relay email). The observation includes message ID, message text, sent timestamp, observation timestamp and composer text. Missing composer evidence is `null`, not empty. The message must postdate staging; the observation must postdate the message, not be in the future, and be no older than one minute when checked. Editing a staged draft invalidates the old binding. Manual sends use the same observed readback and need no caller confirmation boolean.

The ACP completion request is `{ itemId, readback }`. Legacy `userConfirmedSent` and `latestThreadMessageAuthorIsYuri` booleans do not unlock focus. The readback contract is a trusted adapter boundary: callers must supply actual provider/browser observations; structural validation does not authenticate a deliberately forged adapter payload. Provider fetches and external sending are not performed by this module.

## Telemetry and forecast evidence

The draft style score (`simulateReplyVariantsOutcomeForecast`, `pAccept`, `brier_score`) lives at `/coord style` and the ACP method `_omp/coordinator/style`; it is a text-style heuristic, not an outcome forecast. `/forecast` (aliases `/simulate`, `/прогноз`, `/исходы`) is the decision forecast: it routes to `skill://forecast`, whose Python engine produces the numbers (options, horizons, value of information). `/coord forecast` only says where each one lives.

Telemetry summaries contain only current-process events, isolated by agent-directory destination. SQLite retains event rows, but the in-memory summary is not a historical/restart aggregate. Counts start at zero; absent measurements/rates are `null` and rendered `not_checked`. Decision latency and UI frame latency are distinct event populations. HUD/prefetch duration does not count as either. Prefetch alone is not a cache-hit observation. No historical speedup or focus-efficiency estimate is asserted without an experiment.

`brierScore` and `confidenceInterval95` use explicit outcome observations, not lint, synthetic simulations, legacy `observed_outcome` values or high predicted probabilities. `corpusBrierScore` is a separate in-sample fixture score and is not live calibration. The Wilson interval describes the recipient's historical observed acceptance frequency, not certainty about the current draft's probability.

A logged forecast returns `predictionId`. Trusted human-outcome collection may call `recordDraftOutcomeObservation` with that ID, accepted/not-accepted outcome, source reference and observation time. It rejects missing references, unknown predictions, pre-prediction/future observations and duplicate outcomes. The new `coordinator_observed_outcomes` table separates these records from legacy inferred labels. This API records source-backed observations; it does not retrieve or independently authenticate the source. Production collectors must not label lint or simulated success as a human response.

## Regression commands for the integrator

Run the focused coordinator tests together after integration:

```sh
bun test packages/coding-agent/test/coordinator-mode.test.ts packages/coding-agent/test/coordinator-truth.test.ts
CHROMIUM_PATH=/usr/bin/chromium bun test packages/desktop/test/coordinator-boundaries.test.ts
```

The Desktop regression bundles the actual App/Composer and drives an isolated headless Chromium with an explicit fixture queue and the real ACP coordinator handlers. No external browser profile, provider or send is used. Run repository TypeScript checks after integration as well.
