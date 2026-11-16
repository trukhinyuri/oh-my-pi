# omp-ng

omp-ng is a fork of [oh-my-pi](https://github.com/can1357/oh-my-pi) that keeps
upstream's surface and changes behaviour only where the current code loses
something the user asked for. This page lists those changes, why each exists,
and how to tell whether it is still needed.

Nothing here is a feature upstream lacks by design. Each entry started as an
observed defect: a value the model never saw, a write that never landed, a wait
that returned early. The fork fixes the cause and adds a test that fails without
the fix.

## What differs from upstream

| Area | What the fork changes | Symptom it removes |
|---|---|---|
| Secret boundary | Real values are restored only at user-facing edges; every side request (judges, classifiers, rankers, advisors, one-off model calls) reads session text through the boundary; a tool call holding an unresolved placeholder is refused | A reply, a file or a command carried `[REDACTED:…]` instead of the value the user supplied, or a secret reached a model that only had to classify text |
| Tool output | Every truncation names a route to the rest — a file, a page range, a continuation — and the named route works | A cut result left the rest unreachable: the text said more existed, and nothing led to it |
| Retention (mnemopi) | A retain that never gets the bank lease is journaled, not dropped; a shutdown budget that cuts retention replays at the next open; one bad journal entry does not block the rest | A remembered fact silently disappeared after a shutdown or a lease conflict |
| Compaction | The native compaction request is sized by what it declares, in slices | The estimate was wrong by orders of magnitude, so the request could exceed the provider's limit or stall the loop |
| Wait | A timed wait always waits; it reschedules instead of refusing and holds in slices where no wake is possible | `wait` returned before its deadline |
| Mistral | Greedy sampling sends `top_p 1` | Greedy requests were rejected or sampled differently than asked |
| CLI stdin | A prompt given as an argument no longer waits forever on a stdin that never speaks; a zero stdin allowance does not race input already waiting | `omp -p "…"` hung until killed |
| Subagents | The secret boundary holds its spawning session weakly | A finished subagent kept its parent's session alive |

## Branch model

- `omp-ng` — stable. Builds and updates the installed `omp`.
- `main` — development. Changes land only through a green CI run.

Both are the same tree at a release; `main` moves ahead between releases.

## Verifying a claim

Every entry above has a test in the repository that fails on the pre-fix commit
and passes after it. `git log --oneline <upstream-base>..main` lists the commits;
each subject names the defect in one line.

## Upstream status

These changes are local to this fork. Before proposing any of them upstream,
check whether upstream already fixed the same defect — several were found by
reading upstream code, and a fix that lands twice is worse than none.

## What this fork does not do

- It does not publish npm packages or a Homebrew tap: those names belong to the
  upstream project.
- It does not upload builds to upstream's build service.
- It does not rewrite upstream history. Only commits this fork adds are subject
  to the hygiene gate in CI.
