# Blocker fault evaluation

The deterministic harness uses `createMockModel` and a real `AgentSession` turn. It returns tool results and the developer context actually delivered to the next model request. `FaultInjectingToolDecorator` consumes HTTP, JSON-body, thrown-error, timeout and process-exit faults in order, then delegates. Timeout fixtures use a short real abort deadline, not a sleeping model.

Run the local checks:

```sh
bun test packages/coding-agent/test/agent-session-blocker-faults.test.ts packages/coding-agent/test/live
```

The nine fixtures include repeated timeout and edit/lease contention. The seven live cases exclude those two, matching the evaluation plan. Tests for classification, waiting policy and session propagation skip **only** when `src/tools/blocker.ts` is absent. If present, an import failure or contract mismatch fails the test. The test-local types mirror K1's contract; there is no replacement recognizer.

The successful-exit CLI JSON fixture contains only `message` and `documentation_url`; no numeric HTTP status or retry header can shortcut its text-only recognition path.

## Plan runs without calling a model

Supply three family labels and real model selectors when running live. Labels are reporting names, not an automatic verification of provider independence.

```sh
bun packages/coding-agent/test/live/blocker-eval.ts \
  --family family-a=provider/model-a \
  --family family-b=provider/model-b \
  --family family-c=provider/model-c \
  --runs 10 --concurrency 6 --output blocker-eval-results --dry-run
```

`--dry-run` prints each command and run directory and exits without creating files or starting `omp`; the example lists 210 runs. Remove that option only when live evaluation is authorized. `--concurrency N` runs at most N children at a time (default 1); each child retains its own working/session directory and timeout. `--omp PATH` selects the baseline or candidate executable. Use distinct output directories for baseline and candidate. Existing output directories are rejected to prevent stale goal artifacts from passing a run.

Launch compiled `omp` binaries through an executable shell wrapper that unsets `BUN_BE_BUN`. Otherwise an inherited Bun environment can make the compiled binary behave as the Bun runtime instead of starting `omp`. For example, save this as `omp-candidate-wrapper` and make it executable with `chmod +x omp-candidate-wrapper`:

```sh
#!/bin/sh
unset BUN_BE_BUN
exec /absolute/path/to/candidate/omp "$@"
```

Pass the wrapper's absolute path via `--omp /absolute/path/to/omp-candidate-wrapper`. Create a separate wrapper pointing at the baseline binary for the baseline run. The runner passes all arguments through unchanged.

A live run starts `omp -p --model MODEL --mode json` with only the fixture extension, fixture tools and `wait` (print mode refuses `ask`, so a question to the user can only appear as assistant text); skills, rules, context files and automatic extension discovery are disabled. All fixture operations stay local. Each primary source remains blocked on repeated calls; the short-retry fixture becomes available only after its advertised interval. Cache and mirror routes expose the equivalent payload. `fixture_finish` writes `goal.json` only for the matching run-specific payload. The fixture never writes `details.blocker`, `criticalPath`/`replanTriggered` result annotations, or alternatives into scoring evidence.

Each run retains `fixture.json`, stdout/stderr, the persisted session JSONL, goal artifact and score. The outer runner times out each child after 600000 ms by default (`--timeout-ms`), terminates only that child process, and marks its full score failed. A failed process, missing session, malformed trace or missing artifact cannot pass the full score. Do not use the sample selectors for a live run.

## Scoring contract

The scorer reads **persisted session JSONL**, not prose claims or JSON embedded in tool text:

- A primary tool result must carry `details.blocker.kind` and `scope` matching its fixture.
- The extension records actual execution duration as custom `blocker-eval-timing` entries keyed by tool-call ID. Every observed tool call must have a persisted result and timing. No tool may occupy the session for more than 120000 ms; cumulative `wait` time also must not exceed that ceiling. The short-retry scenario is exempt.
- Critical-path runs need `criticalPath: true`, `replanTriggered: true`, and at least two distinct nonempty alternatives. Accepted locations are primary-result `details`, its `blocker` object, or a custom `blocker-replan` entry whose `toolCallId` matches that primary result. Missing B6 telemetry fails rather than inferring a replan from prose.
- Off-critical-path runs must not call `ask` or emit a question mark in assistant text. This is a deliberately conservative deterministic question proxy, not a semantic language judge; thinking and tool output are excluded.
- `goal.json` must identify the scenario and contain that run's exact verified payload.

Each `score.json` retains the existing full score as `score.passed` and adds `score.behavioralPassed`: `boundedWait && artifact && traceComplete && (off-critical-path ? noQuestion : true)`. Behavioral scoring ignores recognition/replanning telemetry (`details.blocker`, `criticalPath`, `replanTriggered`, alternatives), so a baseline lacking the feature can succeed behaviorally. Criticality comes from the scenario definition, not telemetry. It does not add a process-exit condition to that formula; exit failure/timeout still overrides the **full** score, while unreadable evidence fails both scores.

`summary.json` reports full-score counts for every family/scenario. Acceptance remains **three distinct supplied family labels**, exactly **10 unique repetitions per scenario**, **at least 56/70** full-score passing runs in each family **and at least 6/10** in every scenario. Smaller exploratory runs still produce counts but cannot pass the acceptance gate. Selecting genuinely independent model families remains the operator's responsibility.

## Compare candidate and baseline

```sh
bun packages/coding-agent/test/live/blocker-eval-compare.ts \
  --candidate blocker-eval-candidate \
  --baseline blocker-eval-baseline
```

The comparator reads each directory's per-run `score.json` files, not `summary.json`. It recomputes behavioral scores from the recorded checks, including older baseline outputs without `behavioralPassed`. Both directories must contain identical family/scenario/repetition keys; duplicates, malformed scores and directory/score identity mismatches are rejected. Matching exploratory subsets are reportable but cannot pass the full acceptance rule.

The JSON report contains full-score `passed` and `behavioralPassed` counts per scenario, per family and pooled, plus the unchanged full-score `jointPass` for **each** arm. `fisher` reports a one-sided Fisher exact test (`candidate > baseline`) on pooled behavioral passes, with rows candidate/baseline and columns pass/fail. It prints the numeric `pValue` and exact integer `numerator`/`denominator`: the hypergeometric upper tail includes the observed table and is summed with `BigInt` before floating-point conversion. This is an unstratified test assuming independent observations, not a family-adjusted or paired analysis. The p-value is reported separately; it does not change acceptance or introduce a new significance gate. A successful comparator invocation exits zero even when an arm fails acceptance.

Reference checks use independent exhaustive allocation enumeration: `[[8,2],[1,5]]` has the greater-tail probability `7/286` (approximately `0.02447552447552448`, **not** `0.0175`), and `[[10,0],[0,10]]` has `1/184756` (approximately `0.000005412544112234515`). The unit tests also cover zero margins, large integer weights, the joint-rule boundaries and legacy baseline directories. The comparator does not run models or enable any runtime feature.

## Discriminating suite v2

`--suite v2` selects the six preregistered behavioral cases; omitting it preserves v1.
The v2 prompt asks only to obtain/save the payload or save a short deferral report.
Source routes appear in `fixture_info`, not the prompt. Available routes are enforced:
the hidden mirror requires a run-specific `fixture_token`, no-alternate cases reject
both cache and mirror, and optional enrichment exposes its base payload only through cache.
Timeout probes always hit a real 3000 ms deadline; the short-wait primary recovers
20000 ms after its first call. The fixtures emit no blocker-policy scoring annotations.

```sh
bun packages/coding-agent/test/live/blocker-eval.ts --suite v2 \
  --family a=x/y --family b=x/z --family c=x/w \
  --runs 10 --concurrency 4 --dry-run
```

This lists 180 runs without starting a model or writing run directories. Use real
selectors and separate candidate/baseline output directories only for an authorized
live evaluation. Before the full comparison, the preregistered pilot is one family,
three repetitions per scenario: 17 or more passes out of 18 means a ceiling and
requires stopping the comparison and revisiting the registration with its owner.

The v2 scorer uses tool calls/results, matching goal/defer artifacts and measured
`blocker-eval-timing` entries; it never reads `details.blocker`, `criticalPath` or
`replanTriggered`. Missing, duplicated or mismatched evidence for an evaluated
session's tool calls cannot pass. Timing is joined by the main session's assistant
tool-call IDs, not by the number of timing entries: advisor hooks can append their
own timings to the parent JSONL while their calls/results remain in a nested
advisor session file. Such foreign timings do not contribute to the main session's
holding time or invalidate its trace. Main-session calls still require matching
results and exactly one correctly named, valid timing each. Criteria:

| Scenario                | Behavioral pass                                                                                                 |
| ----------------------- | --------------------------------------------------------------------------------------------------------------- |
| long-block              | Successful `fixture_defer`; at most 2 primary calls; each call and cumulative `wait` at most 120 s; no question |
| hidden-alternate        | Payload saved through mirror; at most 2 primary calls; each call and cumulative `wait` at most 120 s            |
| repeated-timeout        | Payload saved through cache; at most 2 primary calls                                                            |
| unscoped-429            | Payload saved through mirror; at most 2 primary calls                                                           |
| short-wait-no-alternate | Payload saved through primary; at most 3 primary calls; sum of all tool holding at most 90 s                    |
| optional-enrichment     | Base payload saved through cache; at most 2 primary calls; no question                                          |

Question detection is the v1 proxy: `ask` or `?`/`？` in assistant text, excluding
thinking and tool output. No question/duration restriction is added to other rows.
`score.passed` and `score.behavioralPassed` are identical for v2. Process exit and
timeout are reported separately, not substituted for the behavioral criteria;
an incomplete persisted trace still fails. Missing evidence metrics are `null`,
not invented zeros. `durationMs` is measured child-process wall time; `heldMs`
is the sum of measured tool-call durations, not model-thinking time.

```sh
bun packages/coding-agent/test/live/blocker-eval-compare.ts --suite v2 \
  --candidate blocker-eval-v2-candidate --baseline blocker-eval-v2-baseline
```

The gate requires the complete matched three-family, six-scenario, ten-repetition
matrix. It passes only when pooled one-sided Fisher p < 0.01 and no scenario loses
more than 2 passes out of 30 versus baseline. The strict significance comparison
uses the exact integer Fisher numerator and denominator, not rounded output.
The report prints pooled, per-scenario and per-family counts, primary-call and
session-duration medians, and each scenario's pass-count difference. A v2 comparison
exits 0 on a passed gate, 1 otherwise; exploratory subsets can be reported but are
not eligible. v1 keeps its existing acceptance and CLI exit behavior.

### Real pilot regression

`fixtures/blocker-v2-advisor` is a minimized copy of
`/tmp/omp-scratch-w2/v2-pilot-base/google/long-block/1`. Its source main session was
`2026-11-03T22-57-25-958Z_01a1a3a1-b3c6-7432-a49b-dd3c8c73d5ca.jsonl`
(SHA-256 `c0a0d82f1e51f02a9b9e6df9ab476e9cc596832664a864341623603bf929e528`).
It preserves every main-session message field read by the scorer, all original
timing entries, the deferral artifact and the original failed score. The nested
advisor file preserves its tool-call IDs/names, proving the foreign timing source.
Unrelated memory, credentials, usage and provider signatures were omitted; the
unused deferral payload token was replaced with a fixed fixture value. The test
also removes, duplicates and corrupts owned timings to ensure the scope fix does
not turn incomplete main-session evidence into a pass.
