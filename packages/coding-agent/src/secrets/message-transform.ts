import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type {
	AnthropicCompactionPayload,
	AssistantMessage,
	Context,
	ImageContent,
	Message,
	ProviderPayload,
	TextContent,
} from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { SessionContext } from "../session/session-context";
import type { SessionEntry } from "../session/session-entries";
import type { JsonValue, SecretObfuscator } from "./obfuscator";
import { collectJsonRegexSecretValues, mapJsonStrings } from "./placeholder-scan";
import {
	generatedPlaceholderPrefix,
	isGeneratedUnnamedPlaceholder,
	PLACEHOLDER_RE,
	SecretValueSet,
} from "./placeholder";

// ═══════════════════════════════════════════════════════════════════════════
// Display restore (inbound, persisted/provider → local display)
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Restore secret placeholders for local display. Only message kinds the model
 * itself authored from obfuscated context carry placeholders — assistant
 * content and the LLM-written branch/compaction summaries. User, developer, and
 * tool-result messages are persisted with their literal text, so operator-authored
 * placeholder-shaped text must survive untouched; those roles are never walked.
 */
export function deobfuscateSessionContext(
	sessionContext: SessionContext,
	obfuscator: SecretObfuscator | undefined,
): SessionContext {
	if (!obfuscator?.hasSecrets()) return sessionContext;
	const messages = deobfuscateAgentMessages(obfuscator, sessionContext.messages);
	return messages === sessionContext.messages ? sessionContext : { ...sessionContext, messages };
}

export function deobfuscateAgentMessages(obfuscator: SecretObfuscator, messages: AgentMessage[]): AgentMessage[] {
	const deob = (text: string): string => obfuscator.deobfuscate(text);
	let changed = false;
	const result = messages.map((message): AgentMessage => {
		switch (message.role) {
			case "assistant": {
				const content = deobfuscateAssistantContent(obfuscator, message.content);
				if (content === message.content) return message;
				changed = true;
				return { ...message, content };
			}
			case "branchSummary": {
				const summary = deob(message.summary);
				if (summary === message.summary) return message;
				changed = true;
				return { ...message, summary };
			}
			case "compactionSummary": {
				const summary = deob(message.summary);
				const shortSummary = message.shortSummary === undefined ? undefined : deob(message.shortSummary);
				const blocks = message.blocks === undefined ? undefined : deobfuscateTextBlocks(obfuscator, message.blocks);
				if (summary === message.summary && shortSummary === message.shortSummary && blocks === message.blocks) {
					return message;
				}
				changed = true;
				return { ...message, summary, shortSummary, blocks };
			}
			default:
				return message;
		}
	});
	return changed ? result : messages;
}

/**
 * Restore placeholders in assistant content: visible text and tool-call
 * arguments/intent/rawBlock. Thinking and signatures are opaque
 * provider-replay/hidden-reasoning data and pass through byte-identical.
 */
export function deobfuscateAssistantContent(
	obfuscator: SecretObfuscator,
	content: AssistantMessage["content"],
): AssistantMessage["content"] {
	if (!obfuscator.hasSecrets()) return content;
	const deob = (text: string): string => obfuscator.deobfuscate(text);
	let changed = false;
	const result = content.map((block): AssistantMessage["content"][number] => {
		if (block.type === "text") {
			const text = deob(block.text);
			if (text === block.text) return block;
			changed = true;
			return { ...block, text };
		}

		if (block.type === "toolCall") {
			const args = deobfuscateToolArguments(obfuscator, block.arguments);
			const intent = block.intent === undefined ? undefined : deob(block.intent);
			const rawBlock = block.rawBlock === undefined ? undefined : deob(block.rawBlock);
			if (args === block.arguments && intent === block.intent && rawBlock === block.rawBlock) return block;
			changed = true;
			return { ...block, arguments: args, intent, rawBlock };
		}
		return block;
	});
	return changed ? result : content;
}

/** One request to a helper model and the way back for what it writes. */
export interface RedactedRoundTrip {
	/** The text to send: `text` through the secret boundary. */
	outbound: string;
	/**
	 * The model's reply as the caller must act on it: the placeholders this
	 * redaction put into `outbound` replaced by their values. Undefined when
	 * the reply cannot be trusted — see {@link redactForRoundTrip}.
	 */
	restore(reply: string): string | undefined;
	/** False when no reply can be written back (see `oneWay`): the request is not worth sending. */
	readonly writable: boolean;
}

/** Consecutive tag characters that still identify a placeholder after a model mangled the rest of it. */
const TAG_FRAGMENT_LEN = 8;

/** Every {@link TAG_FRAGMENT_LEN}-character run of `token`'s tag, lower-cased; none for a tag too short to be told from text. */
function placeholderTagFragments(token: string): string[] {
	const body = token.slice(2, -2).replace(/:[ULCM]$/, "");
	const tag = body.slice(body.lastIndexOf("_") + 1).toLowerCase();
	const fragments: string[] = [];
	for (let start = 0; start + TAG_FRAGMENT_LEN <= tag.length; start++) {
		fragments.push(tag.slice(start, start + TAG_FRAGMENT_LEN));
	}
	return fragments;
}

function placeholderCounts(text: string): Map<string, number> {
	const counts = new Map<string, number>();
	if (!text.includes("$$")) return counts;
	for (const match of text.matchAll(new RegExp(PLACEHOLDER_RE.source, "g"))) {
		counts.set(match[0], (counts.get(match[0]) ?? 0) + 1);
	}
	return counts;
}

export interface RoundTripOptions {
	/**
	 * What to do when the redaction replaced a value one-way (mode `replace`), which no reply can undo.
	 * `refuse` (default): nothing is written back — for source files, where the replacement would stand in the
	 * value's place. `write`: the reply is written with the replacement — for prose a model rewrites anyway
	 * (memory files), where such a value is meant to stay out.
	 */
	oneWay?: "refuse" | "write";
}

/**
 * Redact `text` for a helper model whose reply is written back (a repaired
 * source region, a rewritten memory file), restoring in the reply only what
 * this redaction took out.
 *
 * A reply is not restored wholesale. Source text can hold a placeholder as a
 * literal — a transcript, a fixture — and the file must keep it: only tokens
 * that are in `outbound` and were not in `text` are replaced. The reply is
 * refused (`restore` returns undefined) when it is not safe to tell:
 * - it holds a token that `text` had as a literal and the redaction also
 *   added, so its occurrences cannot be told apart;
 * - after restoring, it still holds a token of the generated shape that
 *   `text` did not have, or a run of an added token's tag outside a token:
 *   a placeholder the model altered, which would otherwise be written out
 *   as junk;
 * - the redaction also changed `text` in a way its tokens do not undo (a
 *   value replaced one-way): every reply is refused, unless the caller
 *   chose `oneWay: "write"`.
 * When the redaction changed nothing, the reply is returned untouched.
 */
export function redactForRoundTrip(
	text: string,
	redact: (text: string) => string,
	restoreToken: (token: string) => string,
	options: RoundTripOptions = {},
): RedactedRoundTrip {
	const outbound = redact(text);
	// Nothing was redacted: the reply is the caller's to use exactly as it would without a boundary.
	if (outbound === text) return { outbound, writable: true, restore: reply => reply };
	const literal = placeholderCounts(text);
	const added = new Set<string>();
	const ambiguous = new Set<string>();
	for (const [token, count] of placeholderCounts(outbound)) {
		const before = literal.get(token) ?? 0;
		if (before === 0) added.add(token);
		else if (count > before) ambiguous.add(token);
	}
	// Tokens are the only part of a redaction that can be put back. A value replaced one-way (mode `replace`)
	// would come back in the reply as its replacement and be written out in the value's place, so a redaction
	// that restoring its own tokens does not undo is never written back.
	const invertible =
		options.oneWay === "write" ||
		ambiguous.size > 0 ||
		outbound.replace(new RegExp(PLACEHOLDER_RE.source, "g"), token =>
			added.has(token) ? restoreToken(token) : token,
		) === text;
	const tagFragments = [...added].flatMap(placeholderTagFragments);
	return {
		outbound,
		writable: invertible,
		restore(reply) {
			if (!invertible) return undefined;
			let restored = reply;
			if (reply.includes("$$")) {
				const tokens = new RegExp(PLACEHOLDER_RE.source, "g");
				let unsafe = false;
				restored = reply.replace(tokens, token => {
					if (ambiguous.has(token)) unsafe = true;
					if (!added.has(token)) return token;
					const value = restoreToken(token);
					if (value === token) unsafe = true;
					return value;
				});
				if (unsafe) return undefined;
				for (const token of placeholderCounts(restored).keys()) {
					const generated =
						generatedPlaceholderPrefix(token) !== undefined || isGeneratedUnnamedPlaceholder(token);
					if (generated && !literal.has(token)) return undefined;
				}
			}
			// A placeholder the model mangled out of its shape — a lost delimiter, another case, a cut tag —
			// still carries a run of its tag, and would be written out as junk in the value's place.
			if (tagFragments.length > 0) {
				const lower = restored.toLowerCase();
				for (const fragment of tagFragments) {
					if (lower.includes(fragment)) return undefined;
				}
			}
			return restored;
		},
	};
}

/**
 * `redacted` (text already in provider form) as it may outlive the process: a
 * value the obfuscator redacts is named `[redacted]`, and so is a placeholder
 * of its shape that no longer resolves. The result holds neither a value nor a
 * token.
 */
export function storageFormOfRedactedText(obfuscator: SecretObfuscator, redacted: string): string {
	if (!redacted.includes("$$")) return redacted;
	let stored = redacted.replace(new RegExp(PLACEHOLDER_RE.source, "g"), token =>
		obfuscator.deobfuscate(token) === token ? token : "[redacted]",
	);
	// A placeholder of ours that no longer resolves (written by an earlier
	// process) is as dead in a store as a live one.
	for (const token of obfuscator.unresolvedPlaceholders(stored)) stored = stored.replaceAll(token, "[redacted]");
	return stored;
}

/** The pair of redactions a run needs before any session of its own exists; see {@link secretBoundaryOf}. */
export interface ProcessSecretBoundary {
	redactForModel(text: string): string;
	redactForStorage(text: string): string;
}

/**
 * A secret boundary over one obfuscator, for a process that sends text to a
 * model or stores it before it has a session: a remote worker labelling the
 * assignment it was handed. Undefined when there is nothing to redact.
 */
export function secretBoundaryOf(obfuscator: SecretObfuscator | undefined): ProcessSecretBoundary | undefined {
	if (!obfuscator?.hasSecrets()) return undefined;
	const redactForModel = (text: string): string => obfuscator.obfuscate(text);
	return {
		redactForModel,
		redactForStorage: text => storageFormOfRedactedText(obfuscator, redactForModel(text)),
	};
}

/** What a user-facing edge needs from a session to restore placeholders in its copies. */
export interface SecretRestoringSession {
	/** The session's obfuscator; absent when secrets are off (and on test doubles). */
	readonly obfuscator?: SecretObfuscator;
}

/**
 * `text` as the session's user should read it: redaction placeholders replaced
 * by their values. For user-facing edges only — a terminal, the clipboard, a
 * host UI. The result is never stored, sent to a provider, summarised, retained
 * in memory or handed to another model: those keep the placeholder form.
 */
export function restoreTextForUser(session: SecretRestoringSession, text: string): string {
	const obfuscator = session.obfuscator;
	return obfuscator?.hasSecrets() ? obfuscator.deobfuscate(text) : text;
}

/** Copies of `messages` as the session's user should read them; see {@link restoreTextForUser}. */
export function restoreMessagesForUser(session: SecretRestoringSession, messages: AgentMessage[]): AgentMessage[] {
	const obfuscator = session.obfuscator;
	return obfuscator?.hasSecrets() ? deobfuscateAgentMessages(obfuscator, messages) : messages;
}

/**
 * `entry` as a transcript shows it: a copy with placeholders restored in
 * model-authored text (assistant content, compaction and branch summaries).
 * The stored entry keeps the provider-authored form.
 */
export function deobfuscateSessionEntry(obfuscator: SecretObfuscator, entry: SessionEntry): SessionEntry {
	if (entry.type === "message" && entry.message.role === "assistant") {
		const content = deobfuscateAssistantContent(obfuscator, entry.message.content);
		return content === entry.message.content ? entry : { ...entry, message: { ...entry.message, content } };
	}
	if (entry.type === "compaction") {
		const summary = obfuscator.deobfuscate(entry.summary);
		const shortSummary = entry.shortSummary === undefined ? undefined : obfuscator.deobfuscate(entry.shortSummary);
		return summary === entry.summary && shortSummary === entry.shortSummary
			? entry
			: { ...entry, summary, shortSummary };
	}
	if (entry.type === "branch_summary") {
		const summary = obfuscator.deobfuscate(entry.summary);
		return summary === entry.summary ? entry : { ...entry, summary };
	}
	return entry;
}

/** Copies of session `entries` as the session's user should read them; see {@link restoreTextForUser}. */
export function restoreEntriesForUser<T extends SessionEntry>(session: SecretRestoringSession, entries: T[]): T[] {
	const obfuscator = session.obfuscator;
	if (!obfuscator?.hasSecrets()) return entries;
	return entries.map(entry => deobfuscateSessionEntry(obfuscator, entry) as T);
}

/**
 * Restore placeholders in a compaction result on a copy made for a user-facing
 * edge. The summary is model-written from obfuscated context; the stored entry
 * keeps it as written.
 */
export function deobfuscateCompactionSummary<T extends { summary: string; shortSummary?: string }>(
	obfuscator: SecretObfuscator | undefined,
	result: T,
): T {
	if (!obfuscator?.hasSecrets()) return result;
	const summary = obfuscator.deobfuscate(result.summary);
	const shortSummary = result.shortSummary === undefined ? undefined : obfuscator.deobfuscate(result.shortSummary);
	if (summary === result.summary && shortSummary === result.shortSummary) return result;
	return { ...result, summary, shortSummary };
}

/**
 * Restore placeholders in model-authored argument values. Argument keys name
 * tool parameters and must remain unchanged.
 */
export function deobfuscateToolArguments(
	obfuscator: SecretObfuscator,
	args: Record<string, unknown>,
): Record<string, unknown> {
	if (!obfuscator.hasSecrets()) return args;
	return mapJsonStrings(args as JsonValue, s => obfuscator.deobfuscate(s)) as Record<string, unknown>;
}

/**
 * Placeholders left in restored tool arguments that this obfuscator generated
 * by shape and name but cannot resolve; see `SecretObfuscator.unresolvedPlaceholders`.
 */
export function unresolvedToolArgumentPlaceholders(
	obfuscator: SecretObfuscator,
	args: Record<string, unknown>,
): string[] {
	const found: string[] = [];
	mapJsonStrings(args as JsonValue, text => {
		for (const token of obfuscator.unresolvedPlaceholders(text)) if (!found.includes(token)) found.push(token);
		return text;
	});
	return found;
}

/**
 * What the model is told when a tool call is refused for an unresolved
 * placeholder. Run as written, the tool would act on the token's literal text
 * (a shell expands `$$` to its process id).
 */
export function unresolvedPlaceholderToolError(tokens: readonly string[]): string {
	const list = tokens.map(token => `\`${token}\``).join(", ");
	return [
		`Tool call not run: its arguments hold ${tokens.length === 1 ? "a redaction placeholder" : "redaction placeholders"} this session cannot resolve to a value: ${list}.`,
		"The value behind a placeholder is known only after this session has read it, and it has not (for example after a restart).",
		"Read the source of that value again — the file or command output it came from — so the session sees it, then repeat the call with the same placeholder. If you cannot find the source, ask the user for the value.",
		"If the token is meant as literal text (an example in a file, a quote from another transcript), write the call so it does not contain the whole token, for example split in two parts or described in words.",
	].join(" ");
}

/** Redact secrets inside a tool call's arguments (same JSON-walk exception as {@link deobfuscateToolArguments}). */
export function obfuscateToolArguments(
	obfuscator: SecretObfuscator,
	args: Record<string, unknown>,
	sharedRegexSecretValues?: ReadonlySet<string>,
): Record<string, unknown> {
	if (!obfuscator.hasSecrets()) return args;
	// `batch()` joins an outer batch when one is already open.
	return obfuscator.batch(() => {
		const regexSecretValues = sharedRegexSecretValues ?? collectJsonRegexSecretValues(obfuscator, args as JsonValue);
		return mapJsonStrings(args as JsonValue, s => obfuscator.obfuscate(s, regexSecretValues)) as Record<
			string,
			unknown
		>;
	});
}

/** Copy native replay containers only when a provider-visible plaintext field changes. */
function mapNativeArray(value: unknown, transform: (value: unknown) => unknown): unknown {
	if (!Array.isArray(value)) return value;
	let result: unknown[] | undefined;
	for (let index = 0; index < value.length; index++) {
		const next = transform(value[index]);
		if (next !== value[index]) {
			result ??= value.slice();
			result![index] = next;
		}
	}
	return result ?? value;
}

function mapNativeField(
	item: Record<string, unknown>,
	key: string,
	transform: (value: unknown) => unknown,
): Record<string, unknown> {
	const next = transform(item[key]);
	return next === item[key] ? item : { ...item, [key]: next };
}

/** Schema maps name properties/definitions; their keys are identifiers, not annotations. */
function mapNativeSchemaMap(value: unknown, transform: (text: string) => string): unknown {
	if (!isRecord(value)) return value;
	let mapped: Record<string, unknown> | undefined;
	for (const key in value) {
		if (!Object.hasOwn(value, key)) continue;
		// Legacy dependencies can contain property-name arrays instead of schemas.
		const next = Array.isArray(value[key]) ? value[key] : mapNativeSchema(value[key], transform);
		if (next !== value[key]) {
			mapped ??= { ...value };
			mapped[key] = next;
		}
	}
	return mapped ?? value;
}

/** Walk schema-valued positions, rewriting only descriptive annotations and examples. */
function mapNativeSchema(value: unknown, transform: (text: string) => string): unknown {
	if (!isRecord(value)) return value;
	let mapped: Record<string, unknown> | undefined;
	for (const key in value) {
		if (!Object.hasOwn(value, key)) continue;
		const child = value[key];
		let next: unknown;
		switch (key) {
			case "title":
			case "description":
			case "$comment":
			case "example":
			case "examples":
				next = mapJsonStrings(child as JsonValue, transform);
				break;
			case "properties":
			case "patternProperties":
			case "$defs":
			case "definitions":
			case "dependentSchemas":
			case "dependencies":
				next = mapNativeSchemaMap(child, transform);
				break;
			case "items":
			case "additionalItems":
			case "additionalProperties":
			case "unevaluatedItems":
			case "unevaluatedProperties":
			case "contains":
			case "propertyNames":
			case "not":
			case "if":
			case "then":
			case "else":
			case "contentSchema":
			case "allOf":
			case "anyOf":
			case "oneOf":
			case "prefixItems":
				next = Array.isArray(child)
					? mapNativeArray(child, schema => mapNativeSchema(schema, transform))
					: mapNativeSchema(child, transform);
				break;
			default:
				// Constraints (including enum/const), execution defaults and unknown
				// extensions are not prose. Rewriting them can invalidate tool inputs.
				continue;
		}
		if (next !== child) {
			mapped ??= { ...value };
			mapped[key] = next;
		}
	}
	return mapped ?? value;
}

/** Dynamic history definitions only; static request tools are intentionally outside this visitor. */
function mapNativeToolDefinition(value: unknown, transform: (text: string) => string): unknown {
	if (!isRecord(value)) return value;
	const text = (value: unknown): unknown => (typeof value === "string" ? transform(value) : value);
	switch (value.type) {
		case "function":
		case "tool_search":
			return mapNativeField(mapNativeField(value, "description", text), "parameters", schema =>
				mapNativeSchema(schema, transform),
			);
		case "namespace":
			return mapNativeField(mapNativeField(value, "description", text), "tools", tools =>
				mapNativeArray(tools, tool => mapNativeToolDefinition(tool, transform)),
			);
		case "custom":
			// Grammar definitions are executable validation controls, not prose.
			return mapNativeField(value, "description", text);
		case "mcp":
			// Connection credentials, endpoints and tool/approval selectors are transport controls.
			return mapNativeField(value, "server_description", text);
		case "shell":
			return mapNativeField(value, "environment", environment => {
				if (!isRecord(environment) || (environment.type !== "local" && environment.type !== "container_auto"))
					return environment;
				return mapNativeField(environment, "skills", skills =>
					mapNativeArray(skills, skill => {
						// Only descriptions are prose; references, paths and bundled bytes stay opaque.
						if (!isRecord(skill) || (environment.type === "container_auto" && skill.type !== "inline"))
							return skill;
						return mapNativeField(skill, "description", text);
					}),
				);
			});
		default:
			return value;
	}
}

/**
 * Responses history is a protocol, not arbitrary JSON. Only its plaintext slots
 * are walked; encrypted reasoning, IDs, tool names, images and file bytes stay
 * opaque. The same walk collects collisions and rewrites replay/preserve data.
 */
function mapNativeReplayItem(value: unknown, transform: (text: string) => string): unknown {
	if (!isRecord(value)) return value;
	const text = (value: unknown): unknown => (typeof value === "string" ? transform(value) : value);
	const content = (value: unknown): unknown =>
		typeof value === "string"
			? transform(value)
			: mapNativeArray(value, part => mapNativeReplayItem(part, transform));
	const args = (value: unknown): unknown => {
		if (typeof value !== "string") return mapJsonStrings(value as JsonValue, transform);
		let parsed: JsonValue;
		try {
			parsed = JSON.parse(value) as JsonValue;
		} catch {
			return transform(value);
		}
		const next = mapJsonStrings(parsed, transform);
		return next === parsed ? value : JSON.stringify(next);
	};
	switch (value.type) {
		case undefined:
			if (
				value.role !== "user" &&
				value.role !== "assistant" &&
				value.role !== "developer" &&
				value.role !== "system"
			)
				return value;
			return mapNativeField(value, "content", content);
		case "message":
			return mapNativeField(value, "content", content);
		case "input_text":
		case "output_text":
		case "summary_text":
		case "reasoning_text":
			return mapNativeField(value, "text", text);
		case "refusal":
			return mapNativeField(value, "refusal", text);
		case "reasoning":
			return mapNativeField(mapNativeField(value, "summary", content), "content", content);
		case "compaction":
		case "compaction_summary":
			return mapNativeField(value, "summary", content);
		case "function_call":
			// Nonempty encrypted argument metadata denotes opaque collaboration data.
			if (Array.isArray(value.encrypted_function_args) && value.encrypted_function_args.length > 0) return value;
			return mapNativeField(value, "arguments", args);
		case "file_search_call":
			return mapNativeField(
				mapNativeField(value, "queries", queries => mapNativeArray(queries, text)),
				"results",
				results =>
					mapNativeArray(results, result => {
						if (!isRecord(result)) return result;
						return mapNativeField(
							mapNativeField(mapNativeField(result, "text", text), "filename", text),
							"attributes",
							attributes => {
								if (!isRecord(attributes)) return attributes;
								// File-search attributes are a flat string/number/boolean map, not arbitrary JSON.
								let mapped: Record<string, unknown> | undefined;
								for (const key of Object.keys(attributes)) {
									const next = text(attributes[key]);
									if (next !== attributes[key]) {
										mapped ??= { ...attributes };
										mapped[key] = next;
									}
								}
								return mapped ?? attributes;
							},
						);
					}),
			);
		case "web_search_call":
			return mapNativeField(value, "action", action => {
				if (!isRecord(action)) return action;
				switch (action.type) {
					case "search":
						return mapNativeField(
							mapNativeField(
								mapNativeField(action, "queries", queries => mapNativeArray(queries, text)),
								"query",
								text,
							),
							"sources",
							sources =>
								mapNativeArray(sources, source =>
									isRecord(source) && source.type === "url" ? mapNativeField(source, "url", text) : source,
								),
						);
					case "open_page":
						return mapNativeField(action, "url", text);
					case "find_in_page":
						return mapNativeField(mapNativeField(action, "pattern", text), "url", text);
					default:
						return action;
				}
			});
		case "tool_search_call":
		case "mcp_approval_request":
			return mapNativeField(value, "arguments", args);
		case "tool_search_output":
		case "additional_tools":
			return mapNativeField(value, "tools", tools =>
				mapNativeArray(tools, tool => mapNativeToolDefinition(tool, transform)),
			);
		case "mcp_call":
			return mapNativeField(mapNativeField(mapNativeField(value, "arguments", args), "output", text), "error", text);
		case "custom_tool_call":
			return mapNativeField(value, "input", text);
		case "function_call_output":
		case "custom_tool_call_output":
		case "local_shell_call_output":
		case "apply_patch_call_output":
			return mapNativeField(value, "output", content);
		case "code_interpreter_call":
			return mapNativeField(mapNativeField(value, "code", text), "outputs", content);
		case "logs":
			return mapNativeField(value, "logs", text);
		case "computer_call":
			return mapNativeField(
				mapNativeField(value, "action", action => mapNativeReplayItem(action, transform)),
				"actions",
				content,
			);
		case "type":
			return mapNativeField(value, "text", text);
		case "shell_call":
		case "local_shell_call":
			return mapNativeField(value, "action", action => {
				if (!isRecord(action)) return action;
				let result = mapNativeField(action, "commands", commands => mapNativeArray(commands, text));
				result = mapNativeField(result, "command", command => mapNativeArray(command, text));
				result = mapNativeField(result, "env", env => mapJsonStrings(env as JsonValue, transform));
				return mapNativeField(result, "working_directory", text);
			});
		case "shell_call_output":
			return mapNativeField(value, "output", output =>
				mapNativeArray(output, part =>
					isRecord(part) ? mapNativeField(mapNativeField(part, "stdout", text), "stderr", text) : part,
				),
			);
		case "apply_patch_call":
			return mapNativeField(value, "operation", operation =>
				isRecord(operation) ? mapNativeField(mapNativeField(operation, "path", text), "diff", text) : operation,
			);
		case "mcp_list_tools":
			return mapNativeField(mapNativeField(value, "error", text), "tools", tools =>
				mapNativeArray(tools, tool => {
					if (!isRecord(tool)) return tool;
					return mapNativeField(
						mapNativeField(mapNativeField(tool, "description", text), "input_schema", schema =>
							mapNativeSchema(schema, transform),
						),
						"annotations",
						annotations => mapJsonStrings(annotations as JsonValue, transform),
					);
				}),
			);
		case "mcp_approval_response":
			return mapNativeField(value, "reason", text);
		default:
			return value;
	}
}

/** Collect native plaintext before any replay fields lose regex values through redaction. */
export function collectNativeReplayRegexSecretValues(
	obfuscator: SecretObfuscator,
	message: { providerPayload?: ProviderPayload; preserveData?: Record<string, unknown> },
	values: Set<string>,
): void {
	if (!obfuscator.hasSecrets()) return;
	const payload = message.providerPayload;
	const remote = message.preserveData?.openaiRemoteCompaction;
	if (payload?.type !== "openaiResponsesHistory" && !isRecord(remote)) return;
	const collectItem = (item: unknown): unknown =>
		mapNativeReplayItem(item, text => {
			for (const value of obfuscator.collectRegexSecretValuesForObfuscation(text)) values.add(value);
			return text;
		});
	if (payload?.type === "openaiResponsesHistory") mapNativeArray(payload.items, collectItem);
	if (isRecord(remote)) {
		if (payload?.type !== "openaiResponsesHistory" || remote.replacementHistory !== payload.items) {
			mapNativeArray(remote.replacementHistory, collectItem);
		}
		collectItem(remote.compactionItem);
	}
}

/** Re-obfuscate native replay and its next-compaction source with one collision set. */
export function obfuscateNativeReplay<
	T extends { providerPayload?: ProviderPayload; preserveData?: Record<string, unknown> },
>(obfuscator: SecretObfuscator, message: T, sharedRegexSecretValues: ReadonlySet<string>): T {
	if (!obfuscator.hasSecrets()) return message;
	const payload = message.providerPayload;
	const remote = message.preserveData?.openaiRemoteCompaction;
	if (payload?.type !== "openaiResponsesHistory" && !isRecord(remote)) return message;
	const transform = (text: string): string => obfuscator.obfuscate(text, sharedRegexSecretValues);
	const mapItem = (item: unknown): unknown => mapNativeReplayItem(item, transform);
	const items = payload?.type === "openaiResponsesHistory" ? mapNativeArray(payload.items, mapItem) : undefined;
	const providerPayload =
		payload?.type === "openaiResponsesHistory" && items !== payload.items
			? { ...payload, items: items as Array<Record<string, unknown>> }
			: payload;
	let preserveData = message.preserveData;
	if (isRecord(remote)) {
		const replacementHistory =
			payload?.type === "openaiResponsesHistory" && remote.replacementHistory === payload.items
				? items
				: mapNativeArray(remote.replacementHistory, mapItem);
		const compactionItem = mapItem(remote.compactionItem);
		if (replacementHistory !== remote.replacementHistory || compactionItem !== remote.compactionItem) {
			preserveData = {
				...preserveData,
				openaiRemoteCompaction: {
					...remote,
					replacementHistory,
					...(compactionItem !== remote.compactionItem ? { compactionItem } : {}),
				},
			};
		}
	}
	return providerPayload === payload && preserveData === message.preserveData
		? message
		: {
				...message,
				...(providerPayload !== payload ? { providerPayload } : {}),
				...(preserveData !== message.preserveData ? { preserveData } : {}),
			};
}

// ═══════════════════════════════════════════════════════════════════════════
// Outbound obfuscation (local → provider)
// ═══════════════════════════════════════════════════════════════════════════

type UserFacingMessage = Extract<Message, { role: "user" | "developer" | "toolResult" }>;

/** Obfuscate `text` blocks of a content array; image and other blocks pass through. */
function obfuscateTextBlocks(
	obfuscator: SecretObfuscator,
	content: (TextContent | ImageContent)[],
	sharedRegexSecretValues?: ReadonlySet<string>,
): (TextContent | ImageContent)[] {
	let changed = false;
	const result = content.map((block): TextContent | ImageContent => {
		if (block.type !== "text") return block;
		const text = obfuscator.obfuscate(block.text, sharedRegexSecretValues);
		if (text === block.text) return block;
		changed = true;
		return { ...block, text };
	});
	return changed ? result : content;
}

/** Restore placeholders in `text` blocks of a content array; image and other blocks pass through. */
function deobfuscateTextBlocks(
	obfuscator: SecretObfuscator,
	content: (TextContent | ImageContent)[],
): (TextContent | ImageContent)[] {
	let changed = false;
	const result = content.map((block): TextContent | ImageContent => {
		if (block.type !== "text") return block;
		const text = obfuscator.deobfuscate(block.text);
		if (text === block.text) return block;
		changed = true;
		return { ...block, text };
	});
	return changed ? result : content;
}

/**
 * Re-obfuscate assistant content before it returns to a provider after session
 * restoration, removing friendly prefixes made unsafe by this batch. A changed
 * thinking block loses its byte-bound replay signature, and so does a tool call
 * whose arguments changed: the Gemini `thoughtSignature` is an encrypted
 * attestation over the function call it rides on, so replaying obfuscated
 * arguments under a signature issued for the raw ones pairs a valid signature
 * with a payload it does not cover. `intent` and `rawBlock` are harness-side
 * fields the signed part never carries, so they keep it.
 * https://ai.google.dev/gemini-api/docs/thought-signatures
 */
function obfuscateAssistantContentForReplay(
	obfuscator: SecretObfuscator,
	content: AssistantMessage["content"],
	sharedRegexSecretValues: ReadonlySet<string>,
): AssistantMessage["content"] {
	const obfuscate = (text: string): string =>
		obfuscator.stripUnsafeFriendlyPlaceholderPrefixes(
			obfuscator.obfuscate(text, sharedRegexSecretValues),
			sharedRegexSecretValues,
		);
	let changed = false;
	const result = content.map((block): AssistantMessage["content"][number] => {
		if (block.type === "text") {
			const text = obfuscate(block.text);
			if (text === block.text) return block;
			changed = true;
			return { ...block, text };
		}
		if (block.type === "thinking") {
			const thinking = obfuscate(block.thinking);
			if (thinking === block.thinking) return block;
			changed = true;
			return { ...block, thinking, thinkingSignature: undefined };
		}
		if (block.type === "toolCall") {
			const args = mapJsonStrings(block.arguments as JsonValue, obfuscate) as Record<string, unknown>;
			const intent = block.intent === undefined ? undefined : obfuscate(block.intent);
			const rawBlock = block.rawBlock === undefined ? undefined : obfuscate(block.rawBlock);
			if (args === block.arguments && intent === block.intent && rawBlock === block.rawBlock) return block;
			changed = true;
			return args === block.arguments
				? { ...block, intent, rawBlock }
				: { ...block, arguments: args, intent, rawBlock, thoughtSignature: undefined };
		}
		return block;
	});
	return changed ? result : content;
}

/**
 * Harness file metadata riding on a natively-replayed compaction summary.
 * The provider converter emits it beside the verbatim block's retained tail, so it must pass
 * the same outbound boundary as the summary text it was split from. The
 * verbatim block content itself stays untouched: it must match the opaque
 * provider state replayed beside it.
 */
function anthropicCompactionPayload(message: Message): AnthropicCompactionPayload | undefined {
	if (message.role !== "user" && message.role !== "developer" && message.role !== "assistant") return undefined;
	const payload = message.providerPayload;
	return payload?.type === "anthropicCompaction" ? payload : undefined;
}

function anthropicCompactionFilesText(message: Message): string | undefined {
	const filesText = anthropicCompactionPayload(message)?.filesText;
	return typeof filesText === "string" && filesText.length > 0 ? filesText : undefined;
}

function obfuscateAnthropicCompactionFiles(
	obfuscator: SecretObfuscator,
	payload: AnthropicCompactionPayload,
	sharedRegexSecretValues: SecretValueSet,
): AnthropicCompactionPayload {
	const filesText =
		payload.filesText === undefined ? undefined : obfuscator.obfuscate(payload.filesText, sharedRegexSecretValues);
	let retainedChanged = false;
	const retainedFiles = payload.retainedFiles?.map(files => {
		const text = obfuscator.obfuscate(files.text, sharedRegexSecretValues);
		if (text === files.text) return files;
		retainedChanged = true;
		return { ...files, text };
	});
	if (filesText === payload.filesText && !retainedChanged) return payload;
	return { ...payload, filesText, retainedFiles };
}

function collectMessageRegexSecretValues(obfuscator: SecretObfuscator, messages: Message[]): SecretValueSet {
	const values = new SecretValueSet();
	const addText = (text: string | undefined): void => {
		if (text === undefined) return;
		for (const value of obfuscator.collectRegexSecretValuesForObfuscation(text)) {
			values.add(value);
		}
	};
	for (const message of messages) {
		// File metadata replayed beside a native compaction block carries the
		// same harness paths as the summary text, so its regex-secret values
		// join the shared set.
		const compactionFiles = anthropicCompactionFilesText(message);
		if (compactionFiles !== undefined) addText(compactionFiles);
		for (const files of anthropicCompactionPayload(message)?.retainedFiles ?? []) addText(files.text);
		if (message.role === "user" || message.role === "developer" || message.role === "assistant") {
			collectNativeReplayRegexSecretValues(obfuscator, message, values);
		}
		if (message.role === "assistant") {
			for (const block of message.content) {
				if (block.type === "text") addText(block.text);
				else if (block.type === "thinking") addText(block.thinking);
				else if (block.type === "toolCall") {
					for (const value of collectJsonRegexSecretValues(obfuscator, block.arguments as JsonValue)) {
						values.add(value);
					}
					addText(block.intent);
					addText(block.rawBlock);
				}
			}
			continue;
		}
		if (message.role !== "user" && message.role !== "toolResult" && message.role !== "developer") {
			continue;
		}
		const target = message as UserFacingMessage;
		if (typeof target.content === "string") {
			addText(target.content);
			continue;
		}
		for (const block of target.content) {
			if (block.type === "text") addText(block.text);
		}
	}
	return values;
}

/**
 * Redact secrets from outbound messages. User messages, tool results, and
 * developer messages of any attribution are obfuscated: agent-attributed
 * notices (background job results, hook and extension messages) carry command
 * text and output just like tool results do.
 * Assistant replay content is re-obfuscated too, because session restoration
 * expands keyed placeholders locally before the next provider request. Inline
 * image bytes are never walked.
 */
export function obfuscateMessages(obfuscator: SecretObfuscator, messages: Message[]): Message[] {
	if (!obfuscator.obfuscates()) return messages;
	return obfuscator.batch(() => obfuscateMessageBatch(obfuscator, messages));
}

/** Most redaction passes over one batch: a pass that mints nothing is final. */
const MAX_REDACTION_PASSES = 3;

function obfuscateMessageBatch(obfuscator: SecretObfuscator, messages: Message[]): Message[] {
	// A value is a known literal only once some message mints it. When a later
	// message does, an earlier one holding the same value outside the regex's
	// context went out raw: redact the batch again with the mint known.
	let result = messages;
	for (let pass = 0; pass < MAX_REDACTION_PASSES; pass++) {
		const revision = obfuscator.registryRevision;
		result = obfuscateMessagePass(obfuscator, messages);
		if (obfuscator.registryRevision === revision) break;
	}
	return result;
}

function obfuscateMessagePass(obfuscator: SecretObfuscator, messages: Message[]): Message[] {
	const sharedRegexSecretValues = collectMessageRegexSecretValues(obfuscator, messages);
	let changed = false;
	const result = messages.map((message): Message => {
		let current = message;
		const compactionPayload = anthropicCompactionPayload(current);
		if (compactionPayload !== undefined) {
			const providerPayload = obfuscateAnthropicCompactionFiles(
				obfuscator,
				compactionPayload,
				sharedRegexSecretValues,
			);
			if (providerPayload !== compactionPayload) {
				current = { ...current, providerPayload } as Message;
				changed = true;
			}
		}
		if (current.role === "user" || current.role === "developer" || current.role === "assistant") {
			const replay = obfuscateNativeReplay(obfuscator, current, sharedRegexSecretValues);
			if (replay !== current) {
				changed = true;
				current = replay;
			}
		}
		if (current.role !== "user" && current.role !== "toolResult" && current.role !== "developer") {
			if (current.role !== "assistant") return current;
			const content = obfuscateAssistantContentForReplay(obfuscator, current.content, sharedRegexSecretValues);
			if (content === current.content) return current;
			changed = true;
			return { ...current, content };
		}
		const target = current as UserFacingMessage;
		if (typeof target.content === "string") {
			const content = obfuscator.obfuscate(target.content, sharedRegexSecretValues);
			if (content === target.content) return current;
			changed = true;
			return { ...target, content } as Message;
		}
		const content = obfuscateTextBlocks(obfuscator, target.content, sharedRegexSecretValues);
		if (content === target.content) return current;
		changed = true;
		return { ...target, content } as Message;
	});
	return changed ? result : messages;
}

/**
 * Redact outbound provider context. Only conversation messages are rewritten;
 * the static system prompt and tool schemas pass through unchanged.
 */
export function obfuscateProviderContext(obfuscator: SecretObfuscator | undefined, context: Context): Context {
	if (!obfuscator?.obfuscates()) return context;
	const messages = obfuscateMessages(obfuscator, context.messages);
	return messages === context.messages ? context : { ...context, messages };
}
