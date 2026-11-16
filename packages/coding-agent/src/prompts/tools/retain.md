Store ≥1 fact in long-term memory for future sessions.

Use: durable, reusable knowledge—user preferences, project decisions, architectural choices; anything improving future responses. No ephemeral task state.

{{#if globalScope}}`scope: global` stores an item in the shared bank every project recalls; reserve it for cross-project preferences and facts.
{{/if}}Each item MUST be specific, self-contained: who, what, when, why. Batch related facts per call; deduplicated and consolidated.

Causal claims about external systems ("X counts against Y", "service Z blocks W") MUST include supporting evidence in the retained item or be retained as `Hypothesis: …`. Evidence is one of:
- Source: documentation URL with the relevant passage, a non-secret response header with its request context, or `file:line` showing the behavior.
- Observed check: what was tested, under which conditions, and the actual result. A claim labelled "verified" without that evidence is insufficient.

Separate the observation from its explanation. A 429 establishes the response received, not which quota was charged. Evidence MUST support the causal link; retain its service/route, account/session scope, and observation date rather than asserting a universal rule. NEVER store credentials or session tokens.

If useful to retain but unsupported, explicitly write `Hypothesis: …` and state the missing evidence or check. Recalled claims and repeated explanations remain hypotheses until supported; NEVER promote them to facts merely because they were stored before.
