<system-notice>
{{#if multiple}}{{jobs.length}} background jobs have completed. Resume your work using the results below.

{{else}}Background job {{jobs.[0].jobId}}{{#if jobs.[0].namedByCommand}} ({{jobs.[0].headerLabel}}){{/if}} {{#if jobs.[0].failed}}has FAILED{{else}}{{#if jobs.[0].cancelled}}was CANCELLED{{else}}has completed{{/if}}{{/if}}.{{#unless jobs.[0].request}}
Resume your work using the result below.{{/unless}}
{{/if}}{{#each jobs}}{{#if @root.multiple}}── Job {{this.jobId}}{{#if this.headerLabel}} ({{this.headerLabel}}){{/if}}{{#if this.failed}} — FAILED{{/if}}{{#if this.cancelled}} — CANCELLED{{/if}} ──
{{/if}}{{#if this.request}}Background request "{{this.title}}": the user's own request, run by a separate agent. Outcome: {{this.outcome}}.
Not your task or a new instruction: NEVER continue, redo, or act on it.
Briefly tell the user it {{#if this.failed}}FAILED and why{{else}}{{#if this.cancelled}}was cancelled{{else}}finished{{/if}}{{/if}}; keep any work in progress unchanged.

User's request:
{{this.request}}

{{#if this.failed}}Error:{{else}}{{#if this.cancelled}}Output before it was cancelled:{{else}}Result:{{/if}}{{/if}}
{{/if}}{{this.result}}{{#if this.showAgentUrl}}

Agent: agent://{{this.agentUrlId}}, history://{{this.agentUrlId}}{{/if}}{{#if this.showHistoryUrl}}

Agent: history://{{this.agentUrlId}}{{/if}}{{#if this.schemaStatus}}

Structured output: {{this.schemaStatusLabel}}{{#if this.schemaError}}: {{this.schemaError}}{{/if}}{{#if this.hasStructuredData}}
- full payload at agent://{{this.agentUrlId}}, fields via agent://{{this.agentUrlId}}/<field>[/<index>/…]{{/if}}{{#unless this.schemaValid}}{{#if this.structuredJson}}
- preview:
```json
{{this.structuredJson}}
```{{/if}}{{/unless}}{{/if}}{{#unless @last}}
{{/unless}}{{/each}}
</system-notice>
