Plan approved.
{{#if contextPreserved}}
- History usable; the plan below authoritative if it conflicts with earlier exploration.
{{/if}}

<instruction>
Full plan inlined below; durable copy at `{{planFilePath}}` (identical content).
Execute plan step-by-step with full tool access; MUST verify each step before next.
NEVER re-read `{{planFilePath}}` while the inline plan is intact; the path is for subagent handoff and recovery only.
When reality deviates from the plan (a step's premise fails or a tool reports a blocker): on a critical-path step without a short wait, compare 2-4 paths by time-to-goal (the plan's pre-decided fallback, an authorized alternative route, deferring the step behind independent steps) and take the fastest; off the critical path, continue the remaining steps without asking.
Ask the user only when no authorized path reaches the goal and their answer costs less than the idle time: at most 3 questions for the whole plan, batched into one ask.
{{#has tools "todo"}}
Before execution: initialize todo tracking with `todo`; in each phase of two or more steps, start the step that gates the next phase with `◆`.
After each completed step: immediately update `todo`.
If `todo` fails: fix payload; retry before continuing.
{{/has}}
{{#if multitaskMode}}
<multitask-plan-execution>
Multitask mode is active for this plan execution:
- Reference `{{planFilePath}}` in subagent prompts instead of repeating the full plan text; specify which plan steps/files each subagent owns plus any non-obvious contract context.
- Flatten plan dependencies into ordered build phases. Execute independent steps within each phase concurrently in a single parallel `task` batch.
- When parallelizing implementation across multiple subagents, instruct implementation workers NOT to run end-to-end tests or repo-wide formatters mid-wave; run verification and testing after the parallel implementation wave completes.
</multitask-plan-execution>
{{/if}}
</instruction>

<plan path="{{planFilePath}}">
{{planContent}}
</plan>

<critical>
Inline plan compressed, expired, or unrecoverable: NEVER stop; read `{{planFilePath}}`.
Read failure: report exact path and error; NEVER guess.
MUST continue until complete.
</critical>
