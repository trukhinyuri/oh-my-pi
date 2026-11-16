Regex: Rust, then PCRE2. `path`: `;`-separated file/dir/glob/URL; default `.`. Default case-sensitive, gitignore respected; `skip` paginates files within a captured native batch. `offset` continues native match batches only when the result supplies it; preserve the same pattern, scope, case and gitignore.
File-only selector: `src/foo.ts:50-100`. Literal `\n`/`\\n` enables cross-line.
Bare glob `*.ts` matches any depth; `dir/*.ts` only `dir`'s direct children (`dir/**/*.ts` recurses). A `!glob` entry excludes matching files and folders below the searched paths (`src;!**/*.test.ts`).
Byte previews link to artifacts containing all captured rows, not necessarily every source match. Follow each source-limit continuation separately (file page, per-file match, column, native batch); a captured-output artifact does not remove source limits. Continuations re-run the source and assume it has not changed.
`sourceLimitsAfter` pages the native incomplete-source index only when a result supplies that exact cursor; it does not move match results. Keep all original search arguments when following it. Exhausting this index does not mean the source was fully searched.
{{#if hasFind}}Behavior/unknown symbol → `find`; literals/regex → `grep`.{{/if}}
{{#if eagerDelegation}}Multi-round search MUST use {{#if scoutAvailable}}Task + scout{{else}}Task{{/if}}, not chained calls.{{/if}}
