Capture reusable lessons in long-term memory; optionally mint/enhance a managed skill in the same call.

Use after solving insight likely to pay off again: a non-obvious fix, discovered project convention, or workflow that worked.

{{#if globalScope}}`scope: global` stores a lesson in the shared bank every project recalls; reserve it for cross-project lessons.
{{/if}}`skill` optional; provide only for a repeatable procedure worth codifying as `SKILL.md`, not a fact. Managed skills: isolated `~/.omp/agent/managed-skills`; surfaced as normal skills next session; NEVER touch user-authored skills. Frontmatter: generated from `name` and `description`.

Capture sparingly, specifically: one strong reusable lesson > several vague ones.

Causal claims about external systems ("X counts against Y", "service Z blocks W") MUST carry supporting evidence in the lesson or be written as `Hypothesis: …`. Evidence is one of:
- Source: documentation URL with the relevant passage, a non-secret response header with its request context, or `file:line` showing the behavior.
- Observed check: what was tested, under which conditions, and the actual result. Preserve the evidence, not merely "verified".

The evidence MUST support the causal link, not just a failure occurring afterward. A 429 alone does not establish which quota was charged. Keep conclusions scoped to the observed service, route, account/session, and time; NEVER generalize one observation into a permanent rule.

Without supporting evidence, phrase the claim as `Hypothesis: …`; include what remains unverified and the check that would settle it. A plausible explanation or earlier memory is not verification. Apply the same distinction to any managed skill produced from the lesson.
