# wait

> Block until the next background result, peer message, or steering interrupt when there is no other work to do.

## Source

- Entry: `packages/coding-agent/src/tools/wait.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/wait.md`
- Job delivery: `packages/coding-agent/src/async/job-manager.ts`

## Input and availability

`wait` without arguments retains the blocking behavior below. It is an essential, read-approved, interruptible tool available when async jobs, peer messaging, or supervised services are enabled; it does not select a particular peer or job.

For a timed wait, pass exactly one of:

- `until`: an ISO 8601 timestamp with timezone, such as `2026-11-03T16:00:00+01:00`.
- `delayMs`: a finite, non-negative delay in milliseconds.

When the host declares that it can wake the session after a turn ends (the interactive TUI, RPC, or print mode with `--wait-async` / `async.printWake`), the call returns immediately with the scheduled time. End the turn if nothing else is actionable; do not wait on the timer with another call. A pending timer rejects a second timer even through another tool instance in the same session. Scheduled delays above 2147483647 ms are clamped and the returned time reflects the clamp; past timestamps wake on the next timer tick.

Otherwise the call holds the current turn, interruptibly, until the delay elapses. It refuses delays above `retry.maxDelayMs`, telling the caller to defer or report the blocked step; `0` disables that ceiling. This includes undeclared SDK hosts, subagent runs, plan mode, and clients that defer agent-initiated turns. A tool interrupt returns the earliest retry time and schedules no wake; other cancellations abort the hold.

The timer delivers an agent-attributed notice. It joins an in-flight turn without interrupting a tool, or wakes an idle session subject to user-interrupt and client turn-ownership rules. Timers are not persisted. Abort (including Esc/RPC abort), an accepted user-attributed non-aside prompt or steer/follow-up, context replacement (`/clear`, new/switch/branch), and teardown cancel pending timers and release their slots and drains. Asides, agent-authored input and rejected busy prompts do not cancel them. A timer remains future async work throughout delivery preflight. Its admission gate then transfers ownership atomically to the agent loop, removing the pending marker so the wake turn runs normal terminal hooks and RPC can report `session_settled`. A timer cancelled during preflight is retracted at that gate, without delivering a stale notice into the replacement task. `settleAsyncWork()` separately retains the delivery promise and keeps the process alive until the wake turn finishes. Thus print mode with `--wait-async` waits through the retry, subject to `--max-time`. Outside an explicit drain, timers remain unref'd.

## Blocking behavior (no arguments)

- Returns on the first settled caller-owned job or incoming peer message. Job results delivered by this call are consumed so no duplicate async-result follows.
- Each settled job's `Delivery:` line distinguishes four cases: already consumed by an earlier call; delivered by this call (the job was not settled when the call began); handed over by this snapshot, which superseded the job's queued completion push so no duplicate result follows; and a genuinely late result, which keeps the "not auto-delivered" wording and adds how long before the call it had finished. Entry state comes from `settledJobIds()` (membership, not a timestamp comparison), and `JobSnapshot.settledAtMs` carries the finish time.
- A steering/tool interrupt returns `Wait interrupted by message.` with `details.interrupted=true`; other aborts propagate. Handle the incoming notice before calling `wait` again.
- A no-argument blocking wait has no caller-selectable timeout: a wait with nothing new returns a still-running snapshot (`useless`) after a window that climbs 5s → 10s → 30s → 1m → 4m across back-to-back idle waits; any wait that returns news, or 60s away from `wait`, restarts it at 5s. A back-to-back wait that is the only tool call of its turn goes straight to 4m: an agent that answers an idle return with nothing but another `wait` has nothing else to do, so the early returns would only cost it requests. The top window stays inside a 5-minute prompt-cache lifetime, so an idle return still reads a warm cache in sessions without the cache warmer (every subagent). The elapsed line names the window spent and what to do once nothing else is left: the top-level interactive session (the TUI transcript), whose next turn every result and message starts, is told to end its turn; any other agent, to call `wait` again right away with no other tool call. From the second back-to-back idle wait on, an elapsed wait appends a `<system-notice>` with the time spent waiting, telling the agent to make progress on everything that does not need the result. Timed waits instead use `retry.maxDelayMs` as above.
- With no owned job or service running, `wait` blocks for a reply when the caller sent a direct message (not a broadcast) during its current run to an agent that has not answered it since and is still running. The agent answers with a direct message back (a woken subagent's relayed turn output included), or by settling a job of it the caller owns (its spawn job, or the job of a turn the caller's message woke), which delivers its result. Any incoming direct message (other than `agent://<id>?progress`) ends `wait`. An `agent://all` broadcast never settles the question: one arriving from an agent asked while `wait` is blocking for a reply interrupts that `wait` so a later `wait` keeps blocking for the direct reply, while broadcasts received earlier or from other agents do not end `wait` and reach the caller when it returns. It also ends, without an error, once no agent asked can still answer: each one finished its turn without replying, or is blocked on the caller (a `wait` only the caller's result can end, entered after the question; an inline `task` spawn of it; an untimed eval handle wait on it). A reply that cannot come is what would park both sides.
- An `agent://<id>?progress` message from an agent asked is not its answer and does not end `wait`: `wait` keeps blocking for that agent while it is still live (even idle), and from then on only a direct message answers — not an `agent://all` broadcast or a settled job of the turn that sent the progress.
- Otherwise returns immediately with “Nothing to wait for”, naming any agent asked that finished without replying or cannot reply before the caller finishes.
- With no owned jobs, a service finishing returns a notice directing the caller to `proc://` for status/output; with jobs, the call returns their current snapshot/result instead.
- Results and peer messages also auto-deliver without calling `wait`. Continue useful work instead of polling.
- If only a timer or retry cooldown remains, use `delayMs` or `until`. End the turn only after a wake was actually scheduled on a host that can deliver it; ending a single-shot session abandons the retry.
- Queued peer messages are checked first. Already-settled but undelivered owned jobs are returned without another wait. A wake already queued before execution still lets `wait` drain its message or owned job instead of being skipped; host-owned notices inject at the next boundary after the normal wait result. If a peer message wins a race with job completion, that job remains eligible for normal async delivery.
- Job waits emit progress snapshots every 500 ms when an update callback is present. Job results/snapshots use `details: { op: "wait", jobs: ... }`; peer-message results use the messaging result shape.
- A running subagent's row carries its latest progress, e.g. ``- `AcpSurface` [task] — <label> — 5h7m · 90 req · $18.40 · ctx 160K/1M · stage: <stage>``: run time, requests, cost, context fill, self-estimated completion and stage, whichever its progress record reports. Bash and eval rows, and task rows without a progress record, stay ``- `<id>` [<type>] — <label>``. `read proc://` and `read proc://<id>` show the same progress on running task rows.

## Related surfaces

- `read proc://` lists caller-visible jobs and project services; `read proc://<id>` inspects state/output without consuming delivery.
- `write proc://<id>/kill` cancels a job or owned subagent, or stops a service; send empty `content`. Bare `proc://<id>` writes send stdin only to a service, including empty input.
- `write agent://<id>` sends a peer message; `agent://all` broadcasts to visible live peers from the main agent only. Bare `read history://` discovers registered agent transcripts. The final result of a subagent is delivered to its parent automatically.
- Start supervised services with `bash` `name` and optional `ready`; inspect and control them through `proc://`.
