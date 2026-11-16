/** Leading PCRE-style inline flag group, e.g. `(?i)` or `(?ims)`. */
const INLINE_FLAG_PREFIX = /^\(\?([a-z]+)\)/;

/** Inline flags that map cleanly onto native `RegExp` flags. */
const TRANSLATABLE_INLINE_FLAGS = /^[ims]+$/;

/**
 * Compile `pattern` with `flags`, translating a leading PCRE-style inline flag
 * group into native `RegExp` flags.
 *
 * JS/Bun `RegExp` rejects inline flag prefixes such as `(?i)`, which PCRE,
 * Python and Go accept, so `(?i)ready` would otherwise throw at compile time.
 * Only a *leading* group of `i`/`m`/`s` flags is translated, and its flags are
 * added to `flags`; anything else — mid-pattern groups, unsupported flags — is
 * passed through verbatim so the native error still surfaces for genuinely
 * invalid patterns.
 */
export function compileRegexWithInlineFlags(pattern: string, flags = ""): RegExp {
	const match = INLINE_FLAG_PREFIX.exec(pattern);
	if (match && TRANSLATABLE_INLINE_FLAGS.test(match[1])) {
		return new RegExp(pattern.slice(match[0].length), Array.from(new Set(flags + match[1])).join(""));
	}
	return new RegExp(pattern, flags);
}
