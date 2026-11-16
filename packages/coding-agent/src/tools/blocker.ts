import type { AgentContext } from "@oh-my-pi/pi-agent-core";
import { getRetryAfterMsFromHeaders } from "@oh-my-pi/pi-ai/utils/retry-after";
import { parseHtmlForm } from "@oh-my-pi/pi-tui/html-form/parse";
import type { TodoPhase } from "@oh-my-pi/pi-tui/tools/todo";
import { isRecord } from "@oh-my-pi/pi-utils";

export type BlockerKind =
	| "rate_limit"
	| "quota"
	| "auth_required"
	| "human_verification"
	| "transport_detach"
	| "resource_lock"
	| "dependency_down"
	| "awaiting_human"
	| "timeout";

export interface BlockerRecord {
	kind: BlockerKind;
	scope: string;
	status?: number;
	resetAt?: number;
	retryAfterMs?: number;
	retrySafe: boolean;
	alternatives: string[];
	source: "adapter" | "protocol" | "classifier";
	// Policy telemetry: set by the session that records the blocker, carried unchanged by bridges.
	/** shouldWaitForBlocker's decision under the recording session's retry.maxDelayMs. */
	wait?: boolean;
	delayMs?: number;
	reason?: string;
	/** The recording host can keep this session open and start a turn when a scheduled wake fires. */
	wakeAfterTurn?: boolean;
	/** The blocked call held the recording session's critical path. */
	criticalPath?: boolean;
	/** On the critical path without a short wait: the agent compares alternative paths to the goal. */
	replanTriggered?: boolean;
	/** Questions the recording session's current task may still ask the user. */
	questionsLeft?: number;
}

const ALTERNATIVES: Record<BlockerKind, string[]> = {
	rate_limit: ["authenticated route", "other authorized credential", "defer"],
	quota: ["other authorized credential", "alternative service", "defer"],
	auth_required: ["authenticated route", "other authorized credential", "ask human"],
	human_verification: ["authorized API route", "ask human"],
	transport_detach: ["reconnect and inspect state", "alternative transport"],
	resource_lock: ["refresh snapshot or inspect lock owner", "independent work", "defer"],
	dependency_down: ["alternative service", "defer"],
	awaiting_human: ["independent work", "ask human"],
	timeout: ["background execution", "another approach", "inspect partial effects before retry"],
};

const HUMAN_VERIFICATION_SCOPE = "human:verification";

// Vendor-specific scope conventions are data, not branches in the recognizer.
const SCOPE_HEADERS = [
	{ header: "ratelimit-name", value: "unauthenticated_traffic_per_ip", scope: "ip:anonymous" },
	{ header: "ratelimit-name", value: "throttle_unauthenticated", scope: "ip:anonymous" },
	{ header: "ratelimit-name", value: "throttle_authenticated_api", scope: "account:api" },
	{ header: "ratelimit-name", value: "throttle_authenticated_web", scope: "account:web" },
	{ header: "x-ratelimit-resource", prefix: "api:" },
	{ header: "cf-mitigated", value: "challenge", scope: HUMAN_VERIFICATION_SCOPE },
] as const;

// A kind needs provenance: typed metadata, a leading HTTP response head, an API error envelope, an exact
// diagnostic of an omp tool, or the final error line of a known CLI. Text anywhere else never yields a blocker.

const STATUS_KINDS: Partial<Record<number, BlockerKind>> = {
	401: "auth_required",
	429: "rate_limit",
	502: "dependency_down",
	503: "dependency_down",
};

/** Exact `code` values of system errors, and `code`/`type` values of provider error envelopes. */
const CODE_KINDS: Record<string, BlockerKind> = {
	ETIMEDOUT: "timeout",
	ESOCKETTIMEDOUT: "timeout",
	ECONNREFUSED: "dependency_down",
	ENOTFOUND: "dependency_down",
	EHOSTUNREACH: "dependency_down",
	ENETUNREACH: "dependency_down",
	EAI_AGAIN: "dependency_down",
	insufficient_quota: "quota",
	rate_limit_error: "rate_limit",
	rate_limit_exceeded: "rate_limit",
	authentication_error: "auth_required",
	overloaded_error: "dependency_down",
};

/** Blocker kinds an adapter may name as an envelope `type`; kinds only omp itself observes (locks, detaches, awaiting a human) stay out. */
const ADAPTER_KINDS: Record<string, BlockerKind> = {
	rate_limit: "rate_limit",
	quota: "quota",
	auth_required: "auth_required",
	dependency_down: "dependency_down",
	timeout: "timeout",
	human_verification: "human_verification",
};

/** Longest adapter-reported retry delay taken as a retry time (one year). */
const MAX_ADAPTER_RETRY_SECONDS = 31_536_000;

/** Thrown error classes; a class shared with ordinary cancellation also needs omp's exact message. */
const ERROR_CLASSES: Array<[name: string, kind: BlockerKind, message?: RegExp]> = [
	["TimeoutError", "timeout"],
	["DebuggerDetachedError", "transport_detach"],
	["ToolAbortError", "transport_detach", /^Chrome detached omp from this tab\b/],
];

// The browser runs as an eval prelude; "browser" covers hosts that register it as its own tool.
const BROWSER_TOOLS = ["browser", "eval"];

/** Exact diagnostics of omp's own tools, accepted only from the tool that emits them. */
const TOOL_DIAGNOSTICS: Array<[tools: string[], line: "first" | "error", kind: BlockerKind, pattern: RegExp]> = [
	[["edit"], "first", "resource_lock", /^Edit rejected(?: for .+)?: file changed between read and edit\.$/],
	[["edit"], "first", "resource_lock", /^Hash mismatch: /],
	[BROWSER_TOOLS, "error", "transport_detach", /^Chrome detached omp from this tab\b/],
	[
		BROWSER_TOOLS,
		"error",
		"transport_detach",
		/^(?:Browser relay|OMP Browser Relay) (?:is )?(?:detached|disconnected)\b/,
	],
	[
		BROWSER_TOOLS,
		"error",
		"transport_detach",
		/^omp browser relay is serving at \S+ but its extension disconnected\b/,
	],
	[
		BROWSER_TOOLS,
		"error",
		"transport_detach",
		/(?:^|: )(?:Cannot attach to tab \S+ \(|Chrome refused to attach to the new tab: )/,
	],
];

interface Finding {
	kind?: BlockerKind;
	status?: number;
	message?: string;
}

const CURL_EXIT_KINDS: Record<string, BlockerKind> = {
	"6": "dependency_down",
	"7": "dependency_down",
	"28": "timeout",
};

/** Final error lines whose CLI prefix and format identify the failure; the line must end the output. */
const CLI_DIAGNOSTICS: Array<[RegExp, (match: RegExpExecArray) => Finding]> = [
	[
		/^curl: \((\d+)\) (.+)$/,
		([, code, reason]) =>
			code === "22" ? { status: httpStatus(RETURNED_ERROR.exec(reason)?.[1]) } : { kind: CURL_EXIT_KINDS[code] },
	],
	[
		/^fatal: unable to access '[^']+': (.+)$/,
		([, reason]) => ({ status: httpStatus(RETURNED_ERROR.exec(reason)?.[1]), kind: connectionKind(reason) }),
	],
	[
		/^fatal: (?:Authentication failed for|could not read (?:Username|Password) for) '[^']+'/,
		() => ({ kind: "auth_required" }),
	],
	[/^ssh: connect to host \S+ port \d+: (.+)$/, ([, reason]) => ({ kind: connectionKind(reason) })],
	[/^ssh: Could not resolve hostname \S+: .+$/, () => ({ kind: "dependency_down" })],
	[/^(?:[^\s@:]+@[^\s:]+: )?Permission denied \([\w,-]+\)\.$/, () => ({ kind: "auth_required" })],
	[/^(?:\{.*\})?gh: (.+) \(HTTP (\d{3})\)$/, ([, message, code]) => ({ status: httpStatus(code), message })],
	[/^HTTP (\d{3}): (.+) \(https?:\/\/[^\s)]+\)$/, ([, code, message]) => ({ status: httpStatus(code), message })],
	[/^GraphQL: (.+)$/, ([, message]) => ({ message })],
	[
		/^(?:gh: To use GitHub CLI in automation, set the GH_TOKEN environment variable|Alternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token)\.$/,
		() => ({ kind: "auth_required" }),
	],
	[
		/^omp-lease: .*\b(?:is held|held by|resource busy|holds its settings-write lock)\b/,
		() => ({ kind: "resource_lock" }),
	],
];

/** Entire failing outputs that are one diagnostic phrase and nothing else. */
const OUTPUT_PHRASES: Array<[BlockerKind, RegExp]> = [
	["timeout", /^(?:Error: )?(?:the )?(?:operation|request|connection) timed out\.?$/i],
	[
		"auth_required",
		/^(?:Error: )?(?:sign[ -]in(?: required| to continue)?|authentication required|bad credentials)[.!]?$/i,
	],
	["rate_limit", /^(?:Error: )?(?:(?:API )?rate limit exceeded|too many requests)[.!]?$/i],
	["dependency_down", /^(?:Error: )?service unavailable\.?$/i],
];

/** Reason phrases accepted after a bare `HTTP <status>` output. */
const REASON_PHRASES: Partial<Record<number, string>> = {
	401: "unauthorized",
	403: "forbidden",
	404: "not found",
	408: "request timeout",
	429: "too many requests",
	502: "bad gateway",
	503: "service unavailable",
	504: "gateway timeout",
};

/** Classifies only messages that an API error envelope or a CLI error line attributes to the failed request. */
const MESSAGE_KINDS: Array<[BlockerKind, RegExp]> = [
	["human_verification", /\bcaptcha\b|\bverify (?:that )?you are (?:a )?human\b|\bhuman verification\b/i],
	[
		"quota",
		/\binsufficient[_ ]quota\b|\bquota (?:exceeded|exhausted)\b|\bexceeded your (?:current )?quota\b|\b(?:usage|spending) limit (?:reached|exceeded)\b|\binsufficient credits\b/i,
	],
	["rate_limit", /\brate[ _-]?limit(?:ed|ing)?\b|\btoo many requests\b/i],
	[
		"auth_required",
		/\bbad credentials\b|\b(?:authentication|login) (?:required|failed)\b|\brequires authentication\b|\bunauthori[sz]ed\b/i,
	],
	["timeout", /\btimed out\b|\bdeadline exceeded\b/i],
	["dependency_down", /\bservice unavailable\b|\boverloaded\b/i],
];

/** Notices omp appends after a command's own output. */
const NOTICE_LINES = [
	/^Command exited with code -?\d+$/,
	/^Wall time: \d+(?:\.\d+)? seconds$/,
	/^\[raw output: artifact:\/\/\d+\]$/,
	/^\[Command timed out(?: after \d+ seconds)?\]$/,
	/^Timeout clamped to \d+s \(requested \d+s; .+\)\.$/,
	/^Ignored (?:timeout|async|ready): .+$/,
	/^Ran in a temporary shell while the session shell is busy with another command: .+$/,
	/^pty requested but unavailable in this environment; ran without a terminal$/,
];
const GIT_REMOTE_TRAILER =
	/(?:^|\n)fatal: Could not read from remote repository\.\n\nPlease make sure you have the correct access rights\nand the repository exists\.\s*$/;
const STACK_FRAME = /^ {4}at .+(?::\d+:\d+\)?|\(native\))$/;
const ERROR_CLASS_PREFIX = /^(?:[A-Za-z_$][\w$]*\.)*[A-Za-z_$][\w$]*(?:Error|Exception): /;
const HTTP_STATUS_LINE = /^HTTP\/(?:1\.[01]|2|3) (\d{3})(?: .*)?$/;
const HEADER_LINE = /^([!#$%&'*+.^`|~\w-]+):[ \t]*(.*?)[ \t]*$/;
const RETURNED_ERROR = /\bThe requested URL returned error: (\d{3})\b/;
const CLI_TOOLS: Record<string, true> = { bash: true, shell: true, curl: true, gh: true, ssh: true };
const TAIL_CHARS = 4096;

function finite(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** A blocker record an adapter or bridge attached: invalid required fields reject it, invalid telemetry is dropped. */
export function readBlockerRecord(value: unknown): BlockerRecord | undefined {
	if (!isRecord(value) || typeof value.kind !== "string" || !Object.hasOwn(ALTERNATIVES, value.kind)) return;
	if (typeof value.scope !== "string" || typeof value.retrySafe !== "boolean") return;
	if (!Array.isArray(value.alternatives) || !value.alternatives.every(item => typeof item === "string")) return;
	if (value.source !== "adapter" && value.source !== "protocol" && value.source !== "classifier") return;
	return {
		kind: value.kind as BlockerKind,
		scope: value.scope,
		retrySafe: value.retrySafe,
		alternatives: value.alternatives,
		source: value.source,
		...(finite(value.status) ? { status: value.status } : {}),
		...(finite(value.resetAt) ? { resetAt: value.resetAt } : {}),
		...(finite(value.retryAfterMs) ? { retryAfterMs: value.retryAfterMs } : {}),
		...(typeof value.wait === "boolean" ? { wait: value.wait } : {}),
		...(finite(value.delayMs) ? { delayMs: value.delayMs } : {}),
		...(typeof value.reason === "string" ? { reason: value.reason } : {}),
		...(typeof value.wakeAfterTurn === "boolean" ? { wakeAfterTurn: value.wakeAfterTurn } : {}),
		...(typeof value.criticalPath === "boolean" ? { criticalPath: value.criticalPath } : {}),
		...(typeof value.replanTriggered === "boolean" ? { replanTriggered: value.replanTriggered } : {}),
		...(finite(value.questionsLeft) && Number.isInteger(value.questionsLeft)
			? { questionsLeft: value.questionsLeft }
			: {}),
	};
}

function httpStatus(value: unknown): number | undefined {
	const status = typeof value === "string" && /^\d{3}$/.test(value) ? Number(value) : value;
	return typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
}

function connectionKind(reason: string): BlockerKind | undefined {
	if (/\btimed out\b|\btimeout was reached\b/i.test(reason)) return "timeout";
	if (
		/\b(?:could not resolve host|connection refused|could(?: not|n't) connect to server|no route to host|network is unreachable)\b/i.test(
			reason,
		)
	) {
		return "dependency_down";
	}
}

/** A whole JSON error body: message with documentation_url, an error object, or (failed calls only) a bare message. */
function apiErrorEnvelope(text: string, allowBareMessage: boolean): Record<string, unknown> | undefined {
	const json = text.trim();
	if (json.length > 32_768 || !json.startsWith("{") || !json.endsWith("}")) return;
	let body: unknown;
	try {
		body = JSON.parse(json);
	} catch {
		return;
	}
	if (!isRecord(body)) return;
	const error = body.error;
	const nested =
		isRecord(error) &&
		(typeof error.message === "string" ||
			typeof error.type === "string" ||
			typeof error.code === "string" ||
			typeof error.code === "number");
	const message = typeof body.message === "string";
	return nested || (message && (allowBareMessage || typeof body.documentation_url === "string")) ? body : undefined;
}

/** A leading curl `-i`/`-D -` response chain; the final response head must be header lines only, at least one. */
function httpHead(text: string): { status: number; headers: Record<string, string>; body: string } | undefined {
	let rest = text;
	let head: { status: number; headers: Record<string, string>; body: string } | undefined;
	for (let response = 0; response < 8; response++) {
		const blank = /\r?\n\r?\n/.exec(rest);
		const [statusLine, ...lines] = (blank ? rest.slice(0, blank.index) : rest).split(/\r?\n/);
		const status = httpStatus(HTTP_STATUS_LINE.exec(statusLine)?.[1]);
		if (status === undefined) break;
		const headers: Record<string, string> = {};
		for (const line of lines) {
			const header = HEADER_LINE.exec(line);
			if (!header) return;
			headers[header[1].toLowerCase()] = header[2];
		}
		rest = blank ? rest.slice(blank.index + blank[0].length) : "";
		head = { status, headers, body: rest };
	}
	return head && Object.keys(head.headers).length > 0 ? head : undefined;
}

/** A bare `HTTP <status>` output, optionally followed by that status's standard reason phrase. */
function bareHttpStatus(line: string): number | undefined {
	const match = /^HTTP (\d{3})(?: (.+))?$/.exec(line);
	const status = httpStatus(match?.[1]);
	const reason = match?.[2];
	if (status === undefined || (reason !== undefined && REASON_PHRASES[status] !== reason.toLowerCase())) return;
	return status;
}

/** Drop the notices omp appends after a command's own output (exit status, wall time, artifacts). */
function withoutToolNotices(text: string): string {
	let end = text.length;
	for (let notices = 0; notices < 16; notices++) {
		while (end > 0 && /\s/.test(text[end - 1])) end--;
		const start = text.lastIndexOf("\n", end - 1) + 1;
		if (!NOTICE_LINES.some(pattern => pattern.test(text.slice(start, end)))) break;
		end = start;
	}
	return text.slice(0, end);
}

/** The last output line, past git's remote-access trailer and JavaScript stack frames. */
function finalLine(text: string): string {
	const tail = text.length > TAIL_CHARS ? text.slice(-TAIL_CHARS) : text;
	const lines = tail.replace(/\r\n?/g, "\n").replace(GIT_REMOTE_TRAILER, "").trimEnd().split("\n");
	// A line cut by the tail window is not a line the CLI printed.
	if (tail.length < text.length) lines.shift();
	while (lines.length > 1 && STACK_FRAME.test(lines[lines.length - 1])) lines.pop();
	return lines.at(-1) ?? "";
}

type Origin = "details" | "thrown" | "envelope";

/** Assign a blocker kind only from evidence with provenance; ordinary output text never qualifies. */
export function inspectToolBlocker(input: {
	toolName: string;
	isError: boolean;
	text?: string;
	details?: unknown;
	error?: unknown;
}): BlockerRecord | undefined {
	const records: Array<{ record: Record<string, unknown>; origin: Origin }> = [];
	const visit = (value: unknown, origin: Origin, depth = 0): void => {
		if (!isRecord(value) || depth > 3 || records.some(entry => entry.record === value)) return;
		records.push({ record: value, origin });
		for (const key of ["details", "response", "cause", "error", "body"]) {
			// A thrown error's cause chain stays thrown; its response and details are metadata.
			visit(value[key], origin === "thrown" && key !== "cause" && key !== "error" ? "details" : origin, depth + 1);
		}
	};
	visit(input.details, "details");
	visit(input.error, "thrown");
	for (const { record } of records) {
		const adapter = readBlockerRecord(record.blocker);
		if (adapter) return adapter;
	}
	const timedOut = records.some(({ record }) => record.timedOut === true);
	// Set only by structural page probes (a challenge form or script), never parsed from output text.
	const humanVerification = records.some(
		({ record, origin }) => origin !== "envelope" && record.humanVerification === true,
	);
	const exitCode = records.find(({ record }) => typeof record.exitCode === "number")?.record.exitCode;
	const signal = records.find(({ record }) => typeof record.signal === "string")?.record.signal;
	const failed =
		input.isError ||
		input.error !== undefined ||
		timedOut ||
		(typeof exitCode === "number" && exitCode !== 0) ||
		!!signal;
	const headers: Record<string, string> = {};
	const typedKinds: BlockerKind[] = [];
	let status: number | undefined;
	let textKind: BlockerKind | undefined;
	let apiError = false;
	const inspectText = (value: unknown, protocol: boolean): void => {
		if (typeof value !== "string") return;
		// Leading blank lines go; indentation stays, so quoted diagnostics do not start a line.
		const text = withoutToolNotices(value).replace(/^(?:[ \t]*\r?\n)+/, "");
		if (!text) return;
		if (protocol) {
			const head = httpHead(text);
			if (head) {
				status ??= head.status;
				for (const [key, header] of Object.entries(head.headers)) headers[key] ??= header;
			}
			// The body of a successful response is document content, even when it quotes an API error.
			// Only a whole-output envelope counts: a JSON line after other output may be a printed fixture
			// (CLIs that fail over HTTP end with their own diagnostic line, handled by CLI_DIAGNOSTICS).
			const body = head?.body ?? text;
			const envelope = head && head.status < 400 ? undefined : apiErrorEnvelope(body, failed);
			if (envelope) {
				apiError = true;
				visit(envelope, "envelope");
				return;
			}
		}
		if (!failed) return;
		const single = text.includes("\n") ? undefined : text;
		if (protocol && single) status ??= bareHttpStatus(single);
		const final = finalLine(text);
		const lines = { first: text.split("\n", 1)[0].replace(/\r$/, ""), error: final.replace(ERROR_CLASS_PREFIX, "") };
		for (const [tools, line, toolKind, pattern] of TOOL_DIAGNOSTICS) {
			if (!tools.includes(input.toolName) || !pattern.test(lines[line])) continue;
			textKind ??= toolKind;
			return;
		}
		for (const [pattern, classify] of CLI_DIAGNOSTICS) {
			const match = pattern.exec(final);
			if (!match) continue;
			const finding = classify(match);
			status ??= finding.status;
			const message = finding.message;
			textKind ??=
				finding.kind ??
				(message === undefined
					? undefined
					: MESSAGE_KINDS.find(([, kindPattern]) => kindPattern.test(message))?.[0]);
			return;
		}
		// A bare phrase is a diagnostic only from a tool that reports its own failure, never from
		// shell stdout, which may print the same words from documents or tests.
		if (single && !Object.hasOwn(CLI_TOOLS, input.toolName) && input.toolName !== "eval") {
			textKind ??= OUTPUT_PHRASES.find(([, pattern]) => pattern.test(single))?.[0];
		}
	};
	inspectText(input.text, failed || Object.hasOwn(CLI_TOOLS, input.toolName));
	const thrownMessage =
		typeof input.error === "string" ? input.error : isRecord(input.error) ? input.error.message : undefined;
	if (thrownMessage !== input.text) inspectText(thrownMessage, true);
	for (const { record, origin } of records) {
		status ??=
			httpStatus(record.status) ??
			httpStatus(record.statusCode) ??
			(origin === "envelope" ? httpStatus(record.code) : undefined);
		const recordHeaders = record.headers;
		if (recordHeaders instanceof Headers)
			recordHeaders.forEach((value, key) => {
				headers[key] ??= value;
			});
		else if (isRecord(recordHeaders)) {
			for (const [key, value] of Object.entries(recordHeaders)) {
				if (typeof value === "string") headers[key.toLowerCase()] ??= value;
			}
		}
		for (const key of ["retry-after", "retry-after-ms"]) {
			if (typeof record[key] === "string" || finite(record[key])) headers[key] ??= String(record[key]);
		}
		// Adapters that describe their own blockers (e.g. agent-tools) send seconds under this envelope key.
		// A delay over a year is not a usable retry time; it is ignored rather than overflowing to Infinity.
		const retrySeconds = record.retry_after_seconds;
		if (
			origin === "envelope" &&
			finite(retrySeconds) &&
			retrySeconds > 0 &&
			retrySeconds <= MAX_ADAPTER_RETRY_SECONDS
		) {
			headers["retry-after"] ??= String(retrySeconds);
		}
		for (const key of origin === "envelope" ? ["code", "type"] : ["code"]) {
			const code = record[key];
			if (typeof code !== "string") continue;
			if (Object.hasOwn(CODE_KINDS, code)) typedKinds.push(CODE_KINDS[code]);
			// An adapter envelope may name omp's own blocker kind directly.
			else if (origin === "envelope" && key === "type" && Object.hasOwn(ADAPTER_KINDS, code))
				typedKinds.push(ADAPTER_KINDS[code]);
		}
		for (const [name, classKind, message] of origin === "thrown" ? ERROR_CLASSES : []) {
			if (record.name !== name) continue;
			if (!message || (typeof record.message === "string" && message.test(record.message)))
				typedKinds.push(classKind);
		}
		if (origin === "envelope" && typeof record.message === "string") {
			const message = record.message;
			textKind ??= MESSAGE_KINDS.find(([, pattern]) => pattern.test(message))?.[0];
		}
		for (const key of ["stdout", "stderr", "body"]) inspectText(record[key], true);
	}
	if (!failed && !humanVerification && !(status !== undefined && status >= 400) && !apiError) return;

	let kind: BlockerKind | undefined;
	if (timedOut || status === 408 || status === 504 || exitCode === 124 || signal === "SIGALRM") kind = "timeout";
	else if (humanVerification || headers["cf-mitigated"] === "challenge") kind = "human_verification";
	else kind = (status === undefined ? undefined : STATUS_KINDS[status]) ?? typedKinds[0];
	if (kind === "rate_limit" && (typedKinds.includes("quota") || textKind === "quota")) kind = "quota";
	const source: BlockerRecord["source"] = kind ? "protocol" : "classifier";
	kind ??= textKind;
	if (!kind) return;

	let scope = kind === "human_verification" && humanVerification ? HUMAN_VERIFICATION_SCOPE : `tool:${input.toolName}`;
	for (const rule of SCOPE_HEADERS) {
		const value = headers[rule.header];
		if (!value || !("value" in rule ? value === rule.value : /^[\w.-]{1,80}$/.test(value))) continue;
		scope = "scope" in rule ? rule.scope : rule.prefix + value;
		break;
	}
	const retryAfterMs = getRetryAfterMsFromHeaders(headers);
	const now = Date.now();
	const epochReset = headers["ratelimit-reset"] ? Number(headers["ratelimit-reset"]) * 1000 : Number.NaN;
	const datedReset = headers["ratelimit-resettime"] ? Date.parse(headers["ratelimit-resettime"]) : Number.NaN;
	const resetAt = Math.max(
		retryAfterMs === undefined ? 0 : now + retryAfterMs,
		finite(epochReset) ? epochReset : 0,
		finite(datedReset) ? datedReset : 0,
	);
	return {
		kind,
		scope,
		...(status !== undefined ? { status } : {}),
		...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
		...(resetAt > 0 ? { resetAt } : {}),
		retrySafe: kind === "rate_limit" || kind === "auth_required" || kind === "resource_lock",
		alternatives: [...ALTERNATIVES[kind]],
		source,
	};
}

/** Scheduling advice: the caller owns the single retry layer; this never sleeps. */
export function shouldWaitForBlocker(
	blocker: BlockerRecord,
	opts: { maxDelayMs: number; wakeAfterTurn?: boolean; now?: number },
): { wait: boolean; delayMs?: number; reason: string } {
	if (blocker.kind === "timeout")
		return { wait: false, reason: "Do not repeat the timed-out call; use background execution or another approach" };
	if (!blocker.retrySafe) return { wait: false, reason: "Retry safety is not established" };
	if (blocker.kind === "auth_required" || blocker.kind === "human_verification" || blocker.kind === "awaiting_human") {
		return { wait: false, reason: "Authentication or human action is required" };
	}
	if (blocker.resetAt === undefined && blocker.retryAfterMs === undefined)
		return { wait: false, reason: "No authoritative retry time" };
	const now = opts.now ?? Date.now();
	const delay = Math.max(0, blocker.retryAfterMs ?? 0, (blocker.resetAt ?? now) - now);
	// Matches retry.maxDelayMs: callers supply its setting (default 300000); 0 disables the cap.
	if (!Number.isFinite(delay) || !finite(opts.maxDelayMs) || (opts.maxDelayMs > 0 && delay > opts.maxDelayMs)) {
		return { wait: false, reason: "Defer: retry time exceeds retry.maxDelayMs" };
	}
	const jitterRoom = opts.maxDelayMs === 0 ? 1000 : Math.min(1000, Math.floor(opts.maxDelayMs - delay));
	return {
		wait: true,
		delayMs: delay + Math.floor(Math.random() * (jitterRoom + 1)),
		reason: opts.wakeAfterTurn
			? "Schedule one retry no earlier than resetAt; do not sleep in-session"
			: "Wait for delayMs in this turn, then retry once no earlier than resetAt; ending the turn cannot guarantee a wake",
	};
}

/** Questions one task may put to the user; every question of a batched `ask` call counts. */
export const TASK_QUESTION_BUDGET = 3;

const ASK_HUMAN = "ask human";
const REPORT_TO_HUMAN = "report to human in the final answer";
/** Marks the critical-chain item of a todo phase with two or more items. */
const CRITICAL_LINK = "◆";
/** Todo statuses that close an item, as in the todo tool. */
const CLOSED_TODO: Record<string, true> = { completed: true, abandoned: true };
/** Tools that record only the agent's own state (plan, scratchpad, memory notes); no goal waits on them. */
const HOUSEKEEPING_TOOLS: Record<string, true> = { todo: true, think: true, retain: true, learn: true };

/** Another call of the blocked call's batch. */
export interface BatchSibling {
	name: string;
	/** Settled with an error or a blocker; unset while the call still runs. */
	failed?: boolean;
}

/**
 * Whether a blocked call holds the session's critical path, decided from session state alone.
 *
 * 1. The turn waits on the call alone unless another call of its batch carries work and has not failed.
 *    Housekeeping calls (todo, think, memory notes) carry no work. A sibling still running counts as work,
 *    so when every call of a batch fails, the last one to settle holds the critical path.
 * 2. When the turn waits on the call alone, open todo items are the plan; an approved plan executes through
 *    them. The earliest phase with an open item gates every later phase, and its open `◆` item is the
 *    critical-chain link. The call is off the critical path when the link waits (pending) while
 *    another item of that phase is in progress: that work has slack, and the agent can turn to the link.
 *    A link in progress, a phase without an open link (flat lists need none), or no open item keeps the
 *    call on the critical path.
 */
export function isCriticalPathCall(state: {
	phases: readonly TodoPhase[];
	siblings: readonly BatchSibling[];
}): boolean {
	if (state.siblings.some(call => call.failed !== true && !Object.hasOwn(HOUSEKEEPING_TOOLS, call.name))) return false;
	const focus = state.phases.find(phase => phase.tasks.some(task => !Object.hasOwn(CLOSED_TODO, task.status)));
	const link = focus?.tasks.find(
		task => !Object.hasOwn(CLOSED_TODO, task.status) && task.content.includes(CRITICAL_LINK),
	);
	if (!focus || !link || link.status === "in_progress") return true;
	return !focus.tasks.some(task => task.status === "in_progress");
}

/**
 * Questions one `ask` call puts to the user: the named fields of its HTML form, or the entries of a
 * pre-form call's `questions` (sessions recorded before the ask tool took a form); never fewer than one.
 */
function askQuestionCount(args: unknown): number {
	if (!isRecord(args)) return 1;
	if (typeof args.html === "string") {
		const named = parseHtmlForm(args.html).fields.filter(field => field.name).length;
		return Math.max(1, named);
	}
	return Array.isArray(args.questions) && args.questions.length > 0 ? args.questions.length : 1;
}

/**
 * Questions the current task may still put to the user. The task starts at the last user message that opened
 * a run: steers, and asides delivered between a tool batch and the next model call, continue it. Each question
 * of an `ask` call that did not fail counts, and a session without `ask` has none. A prompt typed after a run
 * was cut off during its tools, and an approved plan executed with its planning history kept, continue the
 * earlier budget.
 */
export function taskQuestionsLeft(context: Pick<AgentContext, "messages" | "tools">): number {
	if (!context.tools?.some(tool => tool.name === "ask")) return 0;
	const { messages } = context;
	let start = 0;
	let afterToolResult = false;
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index];
		if (message.role === "toolResult") afterToolResult = true;
		else if (message.role === "assistant") afterToolResult = false;
		else if (message.role === "user" && !message.steering && !afterToolResult) start = index;
	}
	const failed = new Set<string>();
	for (let index = start; index < messages.length; index++) {
		const message = messages[index];
		if (message.role === "toolResult" && message.isError) failed.add(message.toolCallId);
	}
	let asked = 0;
	for (let index = start; index < messages.length; index++) {
		const message = messages[index];
		if (message.role !== "assistant") continue;
		for (const block of message.content) {
			if (block.type !== "toolCall" || block.name !== "ask" || failed.has(block.id)) continue;
			asked += askQuestionCount(block.arguments);
		}
	}
	return Math.max(0, TASK_QUESTION_BUDGET - asked);
}

/**
 * The blocker as the receiving session records it. Its own retry decision, critical-path reading and question
 * budget replace any telemetry a bridge carried from another session. A critical-path blocker without a short
 * wait triggers a re-plan, and "ask human" stays a listed route only while that re-plan may spend a question.
 */
export function planBlockerResponse(
	blocker: BlockerRecord,
	opts: { maxDelayMs: number; wakeAfterTurn?: boolean; criticalPath: boolean; questionsLeft: number; now?: number },
): BlockerRecord {
	const {
		wait: _wait,
		delayMs: _delayMs,
		reason: _reason,
		wakeAfterTurn: _wakeAfterTurn,
		criticalPath: _criticalPath,
		replanTriggered: _replanTriggered,
		questionsLeft: _questionsLeft,
		...core
	} = blocker;
	const decision = shouldWaitForBlocker(core, opts);
	const replanTriggered = opts.criticalPath && !decision.wait;
	const mayAsk = replanTriggered && opts.questionsLeft > 0;
	return {
		...core,
		...decision,
		wakeAfterTurn: opts.wakeAfterTurn === true,
		alternatives: mayAsk
			? core.alternatives
			: core.alternatives.map(route => (route === ASK_HUMAN ? REPORT_TO_HUMAN : route)),
		criticalPath: opts.criticalPath,
		replanTriggered,
		questionsLeft: opts.questionsLeft,
	};
}

/**
 * Plans each blocked job of one background delivery for the receiving session. The delivery's other jobs are
 * the blocked job's batch; a job that did not complete cleanly carries no work.
 */
export function planDeliveredBlockers<T extends { type?: string; status?: string; blocker?: BlockerRecord }>(
	jobs: readonly T[],
	opts: {
		phases: readonly TodoPhase[];
		maxDelayMs: number;
		wakeAfterTurn?: boolean;
		questionsLeft: number;
		now?: number;
	},
): T[] {
	return jobs.map((job, index) => {
		if (!job.blocker) return job;
		const siblings = jobs
			.filter((_, position) => position !== index)
			.map(sibling => ({
				name: sibling.type ?? "bash",
				failed: sibling.status !== "completed" || sibling.blocker !== undefined,
			}));
		const criticalPath = isCriticalPathCall({ phases: opts.phases, siblings });
		return { ...job, blocker: planBlockerResponse(job.blocker, { ...opts, criticalPath }) };
	});
}
