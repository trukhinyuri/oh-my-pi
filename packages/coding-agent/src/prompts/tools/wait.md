Wait only when blocked with nothing else to do.
Blocks on background jobs/services you started, or on the answer to a question you sent this run.
Nothing you started running and no answer owed? Returns at once.
- MUST wait only on your own jobs/services, or rarely the answer to a question that blocks you.
- NEVER wait for another agent's progress or for messages nobody owes you.
- Result in, other jobs still running? SHOULD act on it before waiting again.
{{#if endTurn}}
- Nothing left but waiting on your own jobs/services or an owed reply? End your turn instead: each of their results and messages starts your next turn.
{{else}}
- A wait returned with nothing new and nothing else is left? Call `wait` right away with no other tool call: it then blocks up to {{longest}}.
{{/if}}
Results and messages auto-deliver. NEVER poll while work remains.
For a timer or retry cooldown, pass `until` (ISO 8601 with timezone) or `delayMs` (milliseconds), not both. Do not substitute `bash sleep` or an eval sleep.
Only a host that can wake this session after the turn ends schedules a non-holding wake: the result says "Wake scheduled"; then end the turn if nothing else is actionable instead of waiting again. One timer is pending per session: a new timed wait replaces it, and the result names the wake it replaced. Delays are clamped to 2147483647 ms. Timers are session-local, not persisted, and cancelled on abort, accepted user prompts/steers, context replacement or close. Asides and agent-authored input do not cancel them. A wake joins an in-flight turn without interrupting it; an idle wake respects host pause and turn-ownership rules.
Otherwise this call holds the current turn, interruptibly, for up to {{longest}} per call (retry.maxDelayMs 0 lifts that limit). A longer delay is never refused: the result says "Held … of the requested …" with the time left; with nothing else to do, call `wait` again with the `until` it names. A finished background job or a message ends a hold early. Do not end the turn instead of waiting when ending it closes the session. Print mode with --wait-async / async.printWake drains pending timers and their wake turns before exiting.
