<skill-trigger-hint>
The user's message matches skills not loaded in this context. Read each before the first substantive tool call and follow it:
{{#each skills}}
- `skill://{{this}}`
{{/each}}
</skill-trigger-hint>
