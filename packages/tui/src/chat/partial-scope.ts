export interface PartialScopeWaiver {
	toolCallId: string;
	reason: string;
}

const PARTIAL_SCOPE_PREFIX = "[partial-scope:";
const INLINE_WAIVER_RE = /`?\[partial-scope:([^\]\r\n`]+)\]`?(?:[ \t]+|[ \t]*[:—–-][ \t]*)([^\r\n]+)/g;
const LIST_MARKER_PREFIX_RE = /^( {0,3})(?:[-+*]|\d{1,9}[.)])([ \t]+)/;
const DIRECTIVE_BODY_RE = /^`?\[partial-scope:([^\]\r\n`]+)\]`?(?:[ \t]*$|(?:[ \t]+|[ \t]*[:—–-][ \t]*)([^\r\n]*))$/;
const FENCE_LINE_RE = /^( *)(`{3,}|~{3,})(.*)$/;

function countLeadingSpaces(line: string): number {
	let i = 0;
	while (i < line.length && line.charCodeAt(i) === 32) i++;
	return i;
}

function stripOptionalListMarker(trimmedAfterSpaces: string): string {
	const bullet = /^(?:[-+*]|\d{1,9}[.)])[ \t]+/.exec(trimmedAfterSpaces);
	return bullet ? trimmedAfterSpaces.slice(bullet[0].length) : trimmedAfterSpaces;
}

function matchDirectiveBody(
	line: string,
	maxIndent: number,
): { matched: true; toolCallId: string; reason: string } | { matched: false } {
	const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
	const spaces = countLeadingSpaces(clean);
	if (spaces > maxIndent) return { matched: false };
	const afterIndent = clean.slice(spaces);
	if (afterIndent.startsWith("\t")) return { matched: false };
	const candidate = spaces <= 3 ? stripOptionalListMarker(afterIndent) : afterIndent;
	const match = DIRECTIVE_BODY_RE.exec(candidate);
	if (!match) return { matched: false };
	const toolCallId = (match[1] ?? "").trim();
	const reason = (match[2] ?? "").replace(/^[\s:—–-]+/, "").trim();
	return { matched: true, toolCallId, reason };
}

/**
 * Whether `line` (outside a Markdown code fence and not 4-space indented code) is a
 * standalone `[partial-scope:...]` directive line, or — on the trailing line while
 * streaming — an incomplete prefix of one (including an optional list marker or opening
 * inline-code backtick).
 */
export function isPartialScopeDirectiveLine(line: string, streamingLastLine = false, maxIndent = 3): boolean {
	const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
	if (matchDirectiveBody(clean, maxIndent).matched) return true;
	if (!streamingLastLine) return false;
	const spaces = countLeadingSpaces(clean);
	if (spaces > maxIndent) return false;
	const afterIndent = clean.slice(spaces);
	if (afterIndent.startsWith("\t")) return false;
	if (spaces <= 3 && /^(?:[-+*]|\d{1,9}[.)]?)[ \t]*$/.test(afterIndent)) return true;
	const candidate = spaces <= 3 ? stripOptionalListMarker(afterIndent) : afterIndent;
	if (candidate === "`") return true;
	const rest = candidate.startsWith("`") ? candidate.slice(1) : candidate;
	return rest.length > 0 && (PARTIAL_SCOPE_PREFIX.startsWith(rest) || rest.startsWith(PARTIAL_SCOPE_PREFIX));
}

interface MarkdownLineVisitor {
	streaming: boolean;
	onNonCodeLine(line: string, index: number, isLast: boolean, maxIndent: number): void;
	onCodeLine?(line: string, index: number): void;
}

function walkMarkdownLines(text: string, visitor: MarkdownLineVisitor): void {
	const lines = text.split("\n");
	const last = lines.length - 1;
	let inFence = false;
	let fenceChar = "";
	let fenceLen = 0;
	let fenceMaxIndent = 3;
	let listIndent = 0;
	let prevBlank = true;
	let inIndentedCode = false;

	for (let i = 0; i < lines.length; i++) {
		const rawLine = lines[i]!;
		const clean = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
		const trimmed = clean.trim();
		const spaces = countLeadingSpaces(clean);

		if (inFence) {
			const close = FENCE_LINE_RE.exec(clean);
			if (
				close &&
				close[1]!.length <= fenceMaxIndent &&
				close[2]![0] === fenceChar &&
				close[2]!.length >= fenceLen &&
				close[3]!.trim() === ""
			) {
				inFence = false;
				fenceChar = "";
				fenceLen = 0;
			}
			visitor.onCodeLine?.(rawLine, i);
			continue;
		}

		if (inIndentedCode) {
			if (trimmed === "") {
				visitor.onCodeLine?.(rawLine, i);
				continue;
			}
			const codeThreshold = listIndent + 4;
			const hasTabIndent = clean.slice(spaces).startsWith("\t") && spaces < codeThreshold;
			if (spaces >= codeThreshold || hasTabIndent) {
				visitor.onCodeLine?.(rawLine, i);
				continue;
			}
			inIndentedCode = false;
		}

		if (trimmed !== "") {
			const listMatch = LIST_MARKER_PREFIX_RE.exec(clean);
			if (listMatch) {
				listIndent = listMatch[0].length;
			} else if (listIndent > 0 && spaces < listIndent) {
				listIndent = 0;
			}
		}

		const maxIndent = listIndent + 3;
		const codeThreshold = listIndent + 4;
		const hasTabIndent = clean.slice(spaces).startsWith("\t") && spaces < codeThreshold;
		if (trimmed !== "" && prevBlank && (spaces >= codeThreshold || hasTabIndent)) {
			inIndentedCode = true;
			prevBlank = false;
			visitor.onCodeLine?.(rawLine, i);
			continue;
		}

		const open = FENCE_LINE_RE.exec(clean);
		if (open && open[1]!.length <= maxIndent) {
			const marker = open[2]!;
			const ch = marker[0]!;
			if (!(ch === "`" && open[3]!.includes("`"))) {
				inFence = true;
				fenceChar = ch;
				fenceLen = marker.length;
				fenceMaxIndent = maxIndent;
				prevBlank = false;
				visitor.onCodeLine?.(rawLine, i);
				continue;
			}
		}

		visitor.onNonCodeLine(rawLine, i, i === last, maxIndent);
		prevBlank = trimmed === "";
	}
}

/**
 * Extract valid `[partial-scope:TOOL_CALL_ID] <reason>` waivers outside Markdown code
 * fences and 4-space indented code blocks. By default (`allowInline: false`, used for
 * assistant text and thinking), only standalone/bulleted directive lines are accepted so
 * every waiving line in assistant prose is guaranteed to be stripped from display/stdout.
 * Structured `yield` string fields pass `allowInline: true`.
 */
const MARKER_RE = /`?\[partial-scope:([^\]\r\n`]+)\]`?/g;
/** What may sit between markers that share one reason: separators and "and"/"or" (English, Russian). */
const MARKER_JOINER_RE = /^(?:[\s,;&+:—–-]|and|or|и|или)*$/iu;

/**
 * Waivers from a run of markers that share the reason after the last of them, e.g.
 * `[partial-scope:a] [partial-scope:b] both read the same artifact` or `[partial-scope:a] and
 * [partial-scope:b]: reason`. Without this the first marker's reason swallowed every later marker,
 * so those ids stayed unresolved although the reason was disclosed. A marker with its own text keeps it.
 */
function waiversFromMarkers(text: string): PartialScopeWaiver[] {
	const markers = [...text.matchAll(MARKER_RE)];
	const waivers: PartialScopeWaiver[] = [];
	let sharedReason = "";
	for (let i = markers.length - 1; i >= 0; i--) {
		const match = markers[i]!;
		const end = (match.index ?? 0) + match[0].length;
		const next = markers[i + 1];
		const own = text.slice(end, next ? next.index : undefined);
		if (next === undefined || !MARKER_JOINER_RE.test(own)) {
			sharedReason = own.replace(/^[\s:—–-]+/, "").trim();
		}
		const toolCallId = (match[1] ?? "").trim();
		if (toolCallId && sharedReason) waivers.push({ toolCallId, reason: sharedReason });
	}
	return waivers.reverse();
}

export function extractPartialScopeWaivers(text: string, options?: { allowInline?: boolean }): PartialScopeWaiver[] {
	if (!text || !text.includes(PARTIAL_SCOPE_PREFIX)) return [];
	const allowInline = options?.allowInline === true;
	const waivers: PartialScopeWaiver[] = [];
	walkMarkdownLines(text, {
		streaming: false,
		onNonCodeLine(rawLine, _index, _isLast, maxIndent) {
			if (allowInline) {
				const clean = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
				// Inline waivers need whitespace or a separator after the marker, as before.
				INLINE_WAIVER_RE.lastIndex = 0;
				if (INLINE_WAIVER_RE.test(clean)) waivers.push(...waiversFromMarkers(clean));
				return;
			}
			const parsed = matchDirectiveBody(rawLine, maxIndent);
			if (parsed.matched && parsed.toolCallId && parsed.reason) {
				const clean = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
				const start = clean.indexOf(PARTIAL_SCOPE_PREFIX);
				const run = waiversFromMarkers(clean.slice(start > 0 && clean[start - 1] === "`" ? start - 1 : start));
				waivers.push(...(run.length > 0 ? run : [{ toolCallId: parsed.toolCallId, reason: parsed.reason }]));
			}
		},
	});
	return waivers;
}

/**
 * Strip standalone `[partial-scope:TOOL_CALL_ID] <reason>` directive lines outside
 * Markdown code fences (including list-indented CommonMark fences) and 4-space indented
 * code blocks so internal output-coverage metadata never leaks into user-visible prose.
 * Returns the input reference unchanged when nothing matches.
 */
export function stripPartialScopeDirectives(text: string, options?: { streaming?: boolean }): string {
	if (!text) return text;
	const streaming = options?.streaming === true;
	if (!text.includes(PARTIAL_SCOPE_PREFIX)) {
		if (!streaming) return text;
		const tailStart = text.lastIndexOf("\n") + 1;
		if (!isPartialScopeDirectiveLine(text.slice(tailStart), true, 12)) return text;
	}

	const kept: string[] = [];
	let removedAny = false;
	let removedSinceLastNonBlank = false;

	walkMarkdownLines(text, {
		streaming,
		onCodeLine(rawLine) {
			removedSinceLastNonBlank = false;
			kept.push(rawLine);
		},
		onNonCodeLine(rawLine, _index, isLast, maxIndent) {
			if (isPartialScopeDirectiveLine(rawLine, streaming && isLast, maxIndent)) {
				removedAny = true;
				removedSinceLastNonBlank = true;
				return;
			}
			const isBlank = rawLine.trim() === "";
			if (isBlank) {
				if (removedSinceLastNonBlank && kept.length > 0 && kept[kept.length - 1]!.trim() === "") {
					return;
				}
				if (kept.length === 0 && removedAny) {
					return;
				}
			} else {
				removedSinceLastNonBlank = false;
			}
			kept.push(rawLine);
		},
	});

	if (!removedAny) return text;
	if (removedSinceLastNonBlank) {
		while (kept.length > 0 && kept[kept.length - 1]!.trim() === "") {
			kept.pop();
		}
	}
	return kept.join("\n");
}
