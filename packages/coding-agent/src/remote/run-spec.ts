import * as fs from "node:fs";
import * as path from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils";
import { VERSION } from "@oh-my-pi/pi-utils/dirs";
import type { ConfiguredThinkingLevel, TaskEffort } from "@oh-my-pi/pi-tui/thinking";
import type {
	NestedRepoPatch,
	SingleResult,
	StructuredSubagentSchemaMode,
	StructuredSubagentSchemaSource,
} from "@oh-my-pi/pi-tui/tools/task";
import type { ExecutorOptions } from "../task/executor";
import type {
	AgentDefinition,
	SubagentEventPayload,
	SubagentLifecyclePayload,
	SubagentProgressPayload,
} from "../task/types";

/** Patches up to 768 KiB ride inline in the `result` JSONL frame; larger patches are fetched by path. */
export const INLINE_PATCH_MAX_BYTES = 768 * 1024;

export interface RemoteBaselinePayload {
	staged: string;
	unstaged: string;
	untrackedPatch: string;
}

export interface RemoteRunRepoInfo {
	repoKey: string;
	baseRef: string;
	baseSha?: string;
	baselinePatch?: string;
	baselinePatchPath?: string;
	baselinePatchSha?: string;
	baseline?: RemoteBaselinePayload;
	setupCommands?: string[];
	lockfileHash?: string;
	idempotent?: boolean;
	ompVersion?: string;
}

/**
 * Plain-JSON serializable subset of {@link ExecutorOptions} shipped to `omp worker --stdio`
 * over an SSH exec channel. Live main-thread handles (`costGate`, `getApiKey`, `asyncJobManager`,
 * `authStorage`, `modelRegistry`, `settings`, `eventBus`, `signal`, callbacks) never cross;
 * the remote worker supplies its own local services and resolves models through the tunnelled
 * auth-gateway when configured.
 */
export interface RemoteRunSpec {
	version: 1;
	ompVersion: string;
	id: string;
	index: number;
	agent: AgentDefinition;
	task: string;
	assignment?: string;
	context?: string;
	planReference?: { path: string; content: string };
	description?: string;
	parentToolCallId?: string;
	detached?: boolean;
	taskDepth?: number;
	modelOverride?: string | string[];
	modelRole?: string;
	modelRoute?: string;
	parentActiveModelPattern?: string;
	thinkingLevel?: ConfiguredThinkingLevel;
	effort?: TaskEffort;
	solutionSpace?: string;
	structured?: boolean;
	outputSchema?: unknown;
	outputSchemaMode?: StructuredSubagentSchemaMode;
	outputSchemaSource?: StructuredSubagentSchemaSource;
	outputSchemaOverridesAgent?: boolean;
	maxRuntimeMs?: number;
	enableLsp?: boolean;
	enableMCP?: boolean;
	restrictToolNames?: boolean;
	noContextFiles?: boolean;
	parentAgentId?: string;
	parentPromptCacheKey?: string;
	repoKey: string;
	baseRef: string;
	baseSha?: string;
	baselinePatch?: string;
	baselinePatchPath?: string;
	baselinePatchSha?: string;
	baseline?: RemoteBaselinePayload;
	setupCommands?: string[];
	lockfileHash?: string;
	idempotent: boolean;
}

export interface RemotePatchArtifact {
	inline?: string;
	path?: string;
	sha256: string;
	bytes: number;
}

export type RemoteWorkerInboundFrame =
	| { type: "run"; spec: RemoteRunSpec }
	| { type: "ping"; id: number; ts: number }
	| { type: "abort"; reason?: string };

export type RemoteWorkerOutboundFrame =
	| { type: "ready"; pid: number; pgid: number; ompVersion: string }
	| { type: "pong"; id: number; ts: number }
	| { type: "subagent_lifecycle"; payload: SubagentLifecyclePayload }
	| { type: "subagent_progress"; payload: SubagentProgressPayload }
	| { type: "subagent_event"; payload: SubagentEventPayload }
	| {
			type: "result";
			singleResult: SingleResult;
			patch: RemotePatchArtifact;
			nestedPatches: NestedRepoPatch[];
			retainedWorktree?: string;
	  }
	| { type: "error"; message: string; retainedWorktree?: string };

const IDEMPOTENT_SAFE_TOOLS: Record<string, true> = {
	read: true,
	grep: true,
	glob: true,
	find: true,
	lsp: true,
	write: true,
	edit: true,
	yield: true,
	report_finding: true,
	submit_result: true,
	todo: true,
};

/**
 * A remote run is idempotent (eligible for automatic re-placement on another host when its
 * worker is lost) only when:
 * - it has no parent-kernel `customTools` or `workPoolYieldItems`,
 * - `enableMCP` is not enabled, and
 * - its effective agent toolset is explicitly constrained to side-effect-free / worktree-local
 *   tools (never `bash`, `eval`, `ssh`, `browser`, `computer`, `web_search`, `github`, `task`, etc.).
 */
export function isRunSpecIdempotent(
	options: Pick<ExecutorOptions, "customTools" | "workPoolYieldItems" | "enableMCP"> & {
		agent?: Pick<AgentDefinition, "tools">;
	},
): boolean {
	if (options.customTools && options.customTools.length > 0) return false;
	if (options.workPoolYieldItems && options.workPoolYieldItems.length > 0) return false;
	if (options.enableMCP === true) return false;
	const tools = options.agent?.tools;
	if (!Array.isArray(tools) || tools.length === 0) return false;
	return tools.every(tool => typeof tool === "string" && Object.hasOwn(IDEMPOTENT_SAFE_TOOLS, tool.trim()));
}

function serializeAgentDefinition(agent: AgentDefinition): AgentDefinition {
	return {
		name: agent.name,
		description: agent.description,
		systemPrompt: agent.systemPrompt,
		...(agent.tools ? { tools: [...agent.tools] } : {}),
		...(agent.spawns !== undefined ? { spawns: Array.isArray(agent.spawns) ? [...agent.spawns] : agent.spawns } : {}),
		...(agent.model ? { model: [...agent.model] } : {}),
		...(agent.thinkingLevel !== undefined ? { thinkingLevel: agent.thinkingLevel } : {}),
		...(agent.output !== undefined ? { output: structuredClone(agent.output) } : {}),
		...(agent.blocking !== undefined ? { blocking: agent.blocking } : {}),
		...(agent.structured !== undefined ? { structured: agent.structured } : {}),
		...(agent.autoloadSkills ? { autoloadSkills: [...agent.autoloadSkills] } : {}),
		...(agent.readSummarize !== undefined ? { readSummarize: agent.readSummarize } : {}),
		...(agent.prewalk !== undefined ? { prewalk: agent.prewalk } : {}),
		...(agent.advisor !== undefined ? { advisor: agent.advisor } : {}),
		source: agent.source,
		...(agent.filePath !== undefined ? { filePath: agent.filePath } : {}),
	};
}

/** Construct a validated {@link RemoteRunSpec} from {@link ExecutorOptions} and repo sync metadata. */
export function buildRemoteRunSpec(options: ExecutorOptions, repoInfo: RemoteRunRepoInfo): RemoteRunSpec {
	const spec: RemoteRunSpec = {
		version: 1,
		ompVersion: repoInfo.ompVersion ?? VERSION,
		id: options.id,
		index: options.index,
		agent: serializeAgentDefinition(options.agent),
		task: options.task,
		...(options.assignment !== undefined ? { assignment: options.assignment } : {}),
		...(options.context !== undefined ? { context: options.context } : {}),
		...(options.planReference !== undefined ? { planReference: { ...options.planReference } } : {}),
		...(options.description !== undefined ? { description: options.description } : {}),
		...(options.parentToolCallId !== undefined ? { parentToolCallId: options.parentToolCallId } : {}),
		...(options.detached !== undefined ? { detached: options.detached } : {}),
		...(options.taskDepth !== undefined ? { taskDepth: options.taskDepth } : {}),
		...(options.modelOverride !== undefined
			? {
					modelOverride: Array.isArray(options.modelOverride) ? [...options.modelOverride] : options.modelOverride,
				}
			: {}),
		...(options.modelRole !== undefined ? { modelRole: options.modelRole } : {}),
		...(options.modelRoute !== undefined ? { modelRoute: options.modelRoute } : {}),
		...(options.parentActiveModelPattern !== undefined
			? { parentActiveModelPattern: options.parentActiveModelPattern }
			: {}),
		...(options.thinkingLevel !== undefined ? { thinkingLevel: options.thinkingLevel } : {}),
		...(options.effort !== undefined ? { effort: options.effort } : {}),
		...(options.solutionSpace !== undefined ? { solutionSpace: options.solutionSpace } : {}),
		...(options.structured !== undefined ? { structured: options.structured } : {}),
		...(options.outputSchema !== undefined ? { outputSchema: structuredClone(options.outputSchema) } : {}),
		...(options.outputSchemaMode !== undefined ? { outputSchemaMode: options.outputSchemaMode } : {}),
		...(options.outputSchemaSource !== undefined ? { outputSchemaSource: options.outputSchemaSource } : {}),
		...(options.outputSchemaOverridesAgent !== undefined
			? { outputSchemaOverridesAgent: options.outputSchemaOverridesAgent }
			: {}),
		...(options.maxRuntimeMs !== undefined ? { maxRuntimeMs: options.maxRuntimeMs } : {}),
		...(options.enableLsp !== undefined ? { enableLsp: options.enableLsp } : {}),
		...(options.enableMCP !== undefined ? { enableMCP: options.enableMCP } : {}),
		...(options.restrictToolNames !== undefined ? { restrictToolNames: options.restrictToolNames } : {}),
		...(options.noContextFiles !== undefined ? { noContextFiles: options.noContextFiles } : {}),
		...(options.parentAgentId !== undefined ? { parentAgentId: options.parentAgentId } : {}),
		...(options.parentPromptCacheKey !== undefined ? { parentPromptCacheKey: options.parentPromptCacheKey } : {}),
		repoKey: repoInfo.repoKey,
		baseRef: repoInfo.baseRef,
		...(repoInfo.baseSha !== undefined ? { baseSha: repoInfo.baseSha } : {}),
		...(repoInfo.baselinePatch !== undefined ? { baselinePatch: repoInfo.baselinePatch } : {}),
		...(repoInfo.baselinePatchPath !== undefined ? { baselinePatchPath: repoInfo.baselinePatchPath } : {}),
		...(repoInfo.baselinePatchSha !== undefined ? { baselinePatchSha: repoInfo.baselinePatchSha } : {}),
		...(repoInfo.baseline !== undefined ? { baseline: { ...repoInfo.baseline } } : {}),
		...(repoInfo.setupCommands !== undefined ? { setupCommands: [...repoInfo.setupCommands] } : {}),
		...(repoInfo.lockfileHash !== undefined ? { lockfileHash: repoInfo.lockfileHash } : {}),
		idempotent: repoInfo.idempotent ?? isRunSpecIdempotent(options),
	};
	return validateRemoteRunSpec(spec);
}

function assertNonEmptyString(value: unknown, field: string): asserts value is string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new Error(`Invalid RemoteRunSpec.${field}: expected a non-empty string.`);
	}
}

function assertOptionalString(value: unknown, field: string): void {
	if (value !== undefined && typeof value !== "string") {
		throw new Error(`Invalid RemoteRunSpec.${field}: expected a string.`);
	}
}

function assertOptionalBoolean(value: unknown, field: string): void {
	if (value !== undefined && typeof value !== "boolean") {
		throw new Error(`Invalid RemoteRunSpec.${field}: expected a boolean.`);
	}
}

/** Validate an unknown value as a {@link RemoteRunSpec}; throws a descriptive error on mismatch. */
export function validateRemoteRunSpec(value: unknown): RemoteRunSpec {
	if (!isRecord(value)) {
		throw new Error(`Invalid RemoteRunSpec: expected an object, got ${Bun.inspect(value)}.`);
	}
	if (value.version !== 1) {
		throw new Error(`Invalid RemoteRunSpec.version: expected 1, got ${Bun.inspect(value.version)}.`);
	}
	assertNonEmptyString(value.ompVersion, "ompVersion");
	assertNonEmptyString(value.id, "id");
	if (typeof value.index !== "number" || !Number.isSafeInteger(value.index) || value.index < 0) {
		throw new Error(`Invalid RemoteRunSpec.index: expected a non-negative integer.`);
	}
	if (!isRecord(value.agent)) {
		throw new Error(`Invalid RemoteRunSpec.agent: expected an AgentDefinition object.`);
	}
	assertNonEmptyString(value.agent.name, "agent.name");
	if (typeof value.agent.description !== "string") {
		throw new Error(`Invalid RemoteRunSpec.agent.description: expected a string.`);
	}
	if (typeof value.agent.systemPrompt !== "string") {
		throw new Error(`Invalid RemoteRunSpec.agent.systemPrompt: expected a string.`);
	}
	assertNonEmptyString(value.agent.source, "agent.source");
	assertNonEmptyString(value.task, "task");
	assertNonEmptyString(value.repoKey, "repoKey");
	assertNonEmptyString(value.baseRef, "baseRef");
	if (typeof value.idempotent !== "boolean") {
		throw new Error(`Invalid RemoteRunSpec.idempotent: expected a boolean.`);
	}
	assertOptionalString(value.assignment, "assignment");
	assertOptionalString(value.context, "context");
	assertOptionalString(value.description, "description");
	assertOptionalString(value.parentToolCallId, "parentToolCallId");
	assertOptionalBoolean(value.detached, "detached");
	assertOptionalString(value.modelRole, "modelRole");
	assertOptionalString(value.modelRoute, "modelRoute");
	assertOptionalString(value.parentActiveModelPattern, "parentActiveModelPattern");
	assertOptionalString(value.solutionSpace, "solutionSpace");
	assertOptionalBoolean(value.structured, "structured");
	assertOptionalBoolean(value.outputSchemaOverridesAgent, "outputSchemaOverridesAgent");
	assertOptionalBoolean(value.enableLsp, "enableLsp");
	assertOptionalBoolean(value.enableMCP, "enableMCP");
	assertOptionalBoolean(value.restrictToolNames, "restrictToolNames");
	assertOptionalBoolean(value.noContextFiles, "noContextFiles");
	assertOptionalString(value.parentAgentId, "parentAgentId");
	assertOptionalString(value.parentPromptCacheKey, "parentPromptCacheKey");
	assertOptionalString(value.baseSha, "baseSha");
	assertOptionalString(value.baselinePatch, "baselinePatch");
	assertOptionalString(value.baselinePatchPath, "baselinePatchPath");
	assertOptionalString(value.baselinePatchSha, "baselinePatchSha");
	if (value.baselinePatch !== undefined && value.baselinePatchPath !== undefined) {
		throw new Error(
			"Invalid RemoteRunSpec: cannot specify both inline baselinePatch and out-of-band baselinePatchPath.",
		);
	}
	if (value.baseline !== undefined && value.baselinePatchPath !== undefined) {
		throw new Error("Invalid RemoteRunSpec: cannot specify both inline baseline and out-of-band baselinePatchPath.");
	}
	assertOptionalString(value.lockfileHash, "lockfileHash");
	if (
		value.setupCommands !== undefined &&
		(!Array.isArray(value.setupCommands) || !value.setupCommands.every(cmd => typeof cmd === "string"))
	) {
		throw new Error(`Invalid RemoteRunSpec.setupCommands: expected a string array.`);
	}
	if (value.baseline !== undefined) {
		if (
			!isRecord(value.baseline) ||
			typeof value.baseline.staged !== "string" ||
			typeof value.baseline.unstaged !== "string" ||
			typeof value.baseline.untrackedPatch !== "string"
		) {
			throw new Error(`Invalid RemoteRunSpec.baseline: expected { staged, unstaged, untrackedPatch } strings.`);
		}
	}
	return value as unknown as RemoteRunSpec;
}

/** Validate and encode a {@link RemoteRunSpec} to JSON. */
export function encodeRemoteRunSpec(spec: RemoteRunSpec): string {
	return JSON.stringify(validateRemoteRunSpec(spec));
}

/** Decode and validate a JSON string or parsed object into a {@link RemoteRunSpec}. */
export function decodeRemoteRunSpec(raw: string | unknown): RemoteRunSpec {
	const parsed: unknown = typeof raw === "string" ? JSON.parse(raw) : raw;
	return validateRemoteRunSpec(parsed);
}

const ESCAPE_CHAR_BYTE: Record<string, number> = {
	a: 0x07,
	b: 0x08,
	t: 0x09,
	n: 0x0a,
	v: 0x0b,
	f: 0x0c,
	r: 0x0d,
	'"': 0x22,
	"\\": 0x5c,
	"/": 0x2f,
};

/**
 * Decode a C-quoted git diff path token (`"b/\056\056/escape.txt"`) or return an unquoted token.
 * Supports octal (`\056`), hex (`\x2e`), and standard C escape sequences.
 */
export function unquoteGitDiffPathToken(raw: string): { path?: string; error?: string } {
	const trimmed = raw.trim();
	if (!trimmed.startsWith('"')) {
		if (trimmed.includes('"')) {
			return { error: `Malformed quotes in remote patch path: ${raw}` };
		}
		const withoutTimestamp = trimmed.split("\t")[0]?.trim() ?? "";
		return { path: withoutTimestamp };
	}

	const bytes: number[] = [];
	let i = 1;
	let closedQuote = false;
	while (i < trimmed.length) {
		const ch = trimmed[i]!;
		if (ch === '"') {
			closedQuote = true;
			i++;
			break;
		}
		if (ch !== "\\") {
			const encoded = new TextEncoder().encode(ch);
			for (const b of encoded) bytes.push(b);
			i++;
			continue;
		}
		i++;
		if (i >= trimmed.length) {
			return { error: `Unterminated escape in remote patch path: ${raw}` };
		}
		const esc = trimmed[i]!;
		if (esc >= "0" && esc <= "7") {
			let oct = esc;
			i++;
			for (let k = 0; k < 2 && i < trimmed.length && trimmed[i]! >= "0" && trimmed[i]! <= "7"; k++, i++) {
				oct += trimmed[i]!;
			}
			bytes.push(Number.parseInt(oct, 8) & 0xff);
			continue;
		}
		if (esc === "x" || esc === "X") {
			const hex = trimmed.slice(i + 1, i + 3);
			if (!/^[0-9a-fA-F]{2}$/.test(hex)) {
				return { error: `Invalid hex escape in remote patch path: ${raw}` };
			}
			bytes.push(Number.parseInt(hex, 16));
			i += 3;
			continue;
		}
		const mapped = ESCAPE_CHAR_BYTE[esc];
		if (mapped !== undefined) {
			bytes.push(mapped);
			i++;
			continue;
		}
		const encoded = new TextEncoder().encode(esc);
		for (const b of encoded) bytes.push(b);
		i++;
	}

	if (!closedQuote) {
		return { error: `Unterminated quoted path in remote patch: ${raw}` };
	}
	const trailing = trimmed.slice(i).trim();
	if (trailing.length > 0 && !trimmed.slice(i).startsWith("\t")) {
		return { error: `Unexpected trailing characters after quoted path in remote patch: ${raw}` };
	}
	try {
		const decoded = new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes));
		return { path: decoded };
	} catch {
		return { error: `Invalid UTF-8 byte sequence in remote patch path: ${raw}` };
	}
}

function parseDiffGitHeaderTokens(rest: string): { tokens?: [string, string]; error?: string } {
	const trimmed = rest.trim();
	if (!trimmed) return { error: "Empty diff --git header in remote patch" };

	if (trimmed.startsWith('"')) {
		let i = 1;
		while (i < trimmed.length) {
			if (trimmed[i] === "\\") {
				i += 2;
				continue;
			}
			if (trimmed[i] === '"') {
				i++;
				break;
			}
			i++;
		}
		const first = trimmed.slice(0, i);
		const second = trimmed.slice(i).trim();
		if (!second) return { error: `Missing target path in diff --git header: ${rest}` };
		return { tokens: [first, second] };
	}

	if (trimmed.endsWith('"')) {
		const quoteStart = trimmed.indexOf(' "');
		if (quoteStart > 0) {
			return {
				tokens: [trimmed.slice(0, quoteStart).trim(), trimmed.slice(quoteStart + 1).trim()],
			};
		}
	}

	const mnemonicSep = / [abciwo]\//.exec(trimmed);
	if (mnemonicSep && mnemonicSep.index > 0) {
		return {
			tokens: [trimmed.slice(0, mnemonicSep.index).trim(), trimmed.slice(mnemonicSep.index + 1).trim()],
		};
	}

	const parts = trimmed.split(/\s+/);
	if (parts.length !== 2) {
		return { error: `Ambiguous unquoted paths in diff --git header: ${rest}` };
	}
	return { tokens: [parts[0]!, parts[1]!] };
}

function isGitProtectedSegment(segment: string): boolean {
	const lower = segment.toLowerCase();
	return lower === ".git" || lower.startsWith(".git.") || /^git~\d+$/i.test(lower);
}

function checkRepoPathSymlinks(repoRoot: string, segments: readonly string[], rawLabel: string): string | undefined {
	let realRoot: string;
	try {
		realRoot = fs.realpathSync(repoRoot);
	} catch {
		realRoot = path.resolve(repoRoot);
	}
	for (let i = 1; i <= segments.length; i++) {
		const candidate = path.join(realRoot, ...segments.slice(0, i));
		let stat: fs.Stats;
		try {
			stat = fs.lstatSync(candidate);
		} catch (err) {
			if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
				continue;
			}
			return `Failed to inspect path for remote patch (${rawLabel}): ${err instanceof Error ? err.message : String(err)}`;
		}
		if (stat.isSymbolicLink()) {
			return `Remote patch touches path traversing existing symlink: ${rawLabel}`;
		}
		if (i < segments.length && !stat.isDirectory()) {
			return `Remote patch parent path is not a directory: ${rawLabel}`;
		}
		try {
			const resolvedCandidate = fs.realpathSync(candidate);
			if (resolvedCandidate !== realRoot && !resolvedCandidate.startsWith(`${realRoot}${path.sep}`)) {
				return `Remote patch path resolves outside repository root: ${rawLabel}`;
			}
		} catch {
			// Path component disappeared concurrently; lstat check above already verified non-symlink.
		}
	}
	return undefined;
}

/**
 * Validate that a nested repository `relativePath` is a safe relative sub-path inside `repoRoot`
 * with no `..`, absolute prefix, `.git` segment, or symlink traversal.
 */
export function validateNestedRepoRelativePath(relativePath: string, repoRoot?: string): string | undefined {
	if (typeof relativePath !== "string" || !relativePath.trim()) {
		return "Nested repository relativePath must be a non-empty string";
	}
	if (/[\u0000-\u001f\u007f]/.test(relativePath) || relativePath.includes("\\")) {
		return `Nested repository relativePath contains invalid characters: ${relativePath}`;
	}
	if (relativePath.startsWith("/") || /^[A-Za-z]:/.test(relativePath)) {
		return `Nested repository relativePath must not be an absolute path: ${relativePath}`;
	}
	const segments = relativePath.split("/");
	for (const seg of segments) {
		if (!seg || seg === "." || seg === "..") {
			return `Nested repository relativePath contains path traversal (..) outside repository: ${relativePath}`;
		}
		if (isGitProtectedSegment(seg)) {
			return `Nested repository relativePath touches protected .git directory: ${relativePath}`;
		}
	}
	if (repoRoot) {
		const symlinkErr = checkRepoPathSymlinks(repoRoot, segments, relativePath);
		if (symlinkErr) return symlinkErr;
	}
	return undefined;
}

/**
 * Validate that a unified git diff touches only safe relative paths inside the repository root:
 * - unquotes C-quoted and octal/hex-escaped git paths (`"b/\056\056/..."`)
 * - checks `diff --git`, `---`, `+++`, `rename from/to`, and `copy from/to` headers
 * - rejects absolute paths, `..` traversal, `.git` segments, and symlink modes (`120000`)
 * - rejects multi-step directory/file collisions within the same patch
 * - when `repoRoot` is supplied, verifies no existing symlink is traversed on disk
 */
export function validatePatchPaths(
	patchText: string,
	repoRoot?: string,
	options: {
		/**
		 * The patch is this host's own `git diff` (a local isolated worktree), not a remote peer's: a real filename may
		 * hold control characters (git C-quotes them). NUL stays refused; every traversal/.git/symlink check still runs.
		 */
		localDiff?: boolean;
	} = {},
): string | undefined {
	if (!patchText.trim()) return undefined;
	const controlChars = options.localDiff ? /\u0000/ : /[\u0000-\u001f\u007f]/;

	const touchedFiles = new Set<string>();
	const checkPathToken = (rawToken: string, stripDiffPrefix: boolean): string | undefined => {
		if (!rawToken || rawToken === "/dev/null" || rawToken === "NUL") return undefined;
		const unquoted = unquoteGitDiffPathToken(rawToken);
		if (unquoted.error) return unquoted.error;
		const decoded = unquoted.path ?? "";
		if (!decoded || decoded === "/dev/null" || decoded === "NUL") return undefined;
		if (controlChars.test(decoded)) {
			return `Remote patch path contains control characters: ${rawToken}`;
		}
		const stripped = stripDiffPrefix && /^[abciwo]\//.test(decoded) ? decoded.slice(2) : decoded;
		if (!stripped) {
			return `Remote patch contains empty path: ${rawToken}`;
		}
		if (stripped.startsWith("/") || stripped.startsWith("\\") || /^[A-Za-z]:/.test(stripped)) {
			return `Remote patch touches absolute path outside repository: ${rawToken}`;
		}
		if (stripped.includes("\\")) {
			return `Remote patch contains invalid backslash path separator: ${rawToken}`;
		}
		const segments = stripped.split("/");
		for (const seg of segments) {
			if (!seg || seg === "." || seg === "..") {
				return `Remote patch contains path traversal outside repository: ${rawToken}`;
			}
			if (isGitProtectedSegment(seg)) {
				return `Remote patch touches protected .git path: ${rawToken}`;
			}
		}
		for (let i = 1; i < segments.length; i++) {
			const prefix = segments.slice(0, i).join("/");
			if (touchedFiles.has(prefix)) {
				return `Remote patch uses "${prefix}" as both a file and a directory prefix (${stripped})`;
			}
		}
		for (const existing of touchedFiles) {
			if (existing.startsWith(`${stripped}/`)) {
				return `Remote patch uses "${stripped}" as both a file and a directory prefix (${existing})`;
			}
		}
		touchedFiles.add(stripped);
		if (repoRoot) {
			const symlinkErr = checkRepoPathSymlinks(repoRoot, segments, stripped);
			if (symlinkErr) return symlinkErr;
		}
		return undefined;
	};

	const lines = patchText.split("\n");
	let hunkOldRemaining = 0;
	let hunkNewRemaining = 0;

	for (let idx = 0; idx < lines.length; idx++) {
		const line = lines[idx]!;
		const inHunk = hunkOldRemaining > 0 || hunkNewRemaining > 0;

		if (inHunk) {
			if (line.startsWith(" ")) {
				if (hunkOldRemaining > 0) hunkOldRemaining--;
				if (hunkNewRemaining > 0) hunkNewRemaining--;
				continue;
			}
			if (line.startsWith("+") && !line.startsWith("+++ ")) {
				if (hunkNewRemaining > 0) hunkNewRemaining--;
				continue;
			}
			if (line.startsWith("-") && !line.startsWith("--- ")) {
				if (hunkOldRemaining > 0) hunkOldRemaining--;
				continue;
			}
			if (line.startsWith("\\")) {
				continue;
			}
			if (line.startsWith("--- ") && !(lines[idx + 1]?.startsWith("+++ ") ?? false)) {
				if (hunkOldRemaining > 0) hunkOldRemaining--;
				continue;
			}
			if (line.startsWith("+++ ") && !(idx > 0 && (lines[idx - 1]?.startsWith("--- ") ?? false))) {
				if (hunkNewRemaining > 0) hunkNewRemaining--;
				continue;
			}
			hunkOldRemaining = 0;
			hunkNewRemaining = 0;
		}

		const hunkMatch = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
		if (hunkMatch) {
			hunkOldRemaining = hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
			hunkNewRemaining = hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;
			continue;
		}

		if (
			/^new (?:file )?mode 120000(?:\s|$)/.test(line) ||
			/^old mode 120000(?:\s|$)/.test(line) ||
			/^deleted file mode 120000(?:\s|$)/.test(line) ||
			/^index [0-9a-f]+\.\.[0-9a-f]+ 120000(?:\s|$)/i.test(line)
		) {
			return `Remote patch contains disallowed symlink mode (120000): ${line}`;
		}

		if (line.startsWith("diff --git ")) {
			const parsed = parseDiffGitHeaderTokens(line.slice("diff --git ".length));
			if (parsed.error) return parsed.error;
			for (const token of parsed.tokens ?? []) {
				const err = checkPathToken(token, true);
				if (err) return err;
			}
			continue;
		}

		if (
			line.startsWith("rename from ") ||
			line.startsWith("rename to ") ||
			line.startsWith("copy from ") ||
			line.startsWith("copy to ")
		) {
			const prefixLen = line.startsWith("rename from ")
				? "rename from ".length
				: line.startsWith("rename to ")
					? "rename to ".length
					: line.startsWith("copy from ")
						? "copy from ".length
						: "copy to ".length;
			const rawTarget = line.slice(prefixLen).trim();
			const err = checkPathToken(rawTarget, false);
			if (err) return err;
			continue;
		}

		if (line.startsWith("--- ") || line.startsWith("+++ ")) {
			const rawPath = line.slice(4).trim();
			const err = checkPathToken(rawPath, true);
			if (err) return err;
		}
	}
	return undefined;
}

function rewriteDiffTokenPrefix(rawToken: string, targetPrefix: "a" | "b"): string {
	const trimmed = rawToken.trim();
	if (!trimmed || trimmed === "/dev/null" || trimmed === "NUL") return rawToken;
	const tabIdx = rawToken.indexOf("\t");
	const pathPart = tabIdx >= 0 ? rawToken.slice(0, tabIdx) : rawToken;
	const suffixPart = tabIdx >= 0 ? rawToken.slice(tabIdx) : "";
	if (pathPart.startsWith('"') && /^[ciwo]\//.test(pathPart.slice(1))) {
		return `"${targetPrefix}/${pathPart.slice(3)}${suffixPart}`;
	}
	if (/^[ciwo]\//.test(pathPart)) {
		return `${targetPrefix}/${pathPart.slice(2)}${suffixPart}`;
	}
	return rawToken;
}

/**
 * Canonicalize git `diff.mnemonicPrefix` headers (`c/`, `i/`, `w/`, `o/`) in a unified diff
 * to standard `a/` and `b/` prefixes outside hunks so native `repo.applyPatch` succeeds
 * regardless of the user's or host's git config.
 */
export function canonicalizeGitPatchPrefixes(patchText: string): string {
	if (!patchText) return patchText;
	const lines = patchText.split("\n");
	let hunkOldRemaining = 0;
	let hunkNewRemaining = 0;
	let changed = false;

	for (let idx = 0; idx < lines.length; idx++) {
		const line = lines[idx]!;
		const inHunk = hunkOldRemaining > 0 || hunkNewRemaining > 0;
		if (inHunk) {
			if (line.startsWith(" ")) {
				if (hunkOldRemaining > 0) hunkOldRemaining--;
				if (hunkNewRemaining > 0) hunkNewRemaining--;
				continue;
			}
			if (line.startsWith("+") && !line.startsWith("+++ ")) {
				if (hunkNewRemaining > 0) hunkNewRemaining--;
				continue;
			}
			if (line.startsWith("-") && !line.startsWith("--- ")) {
				if (hunkOldRemaining > 0) hunkOldRemaining--;
				continue;
			}
			if (line.startsWith("\\")) {
				continue;
			}
			if (line.startsWith("--- ") && !(lines[idx + 1]?.startsWith("+++ ") ?? false)) {
				if (hunkOldRemaining > 0) hunkOldRemaining--;
				continue;
			}
			if (line.startsWith("+++ ") && !(idx > 0 && (lines[idx - 1]?.startsWith("--- ") ?? false))) {
				if (hunkNewRemaining > 0) hunkNewRemaining--;
				continue;
			}
			hunkOldRemaining = 0;
			hunkNewRemaining = 0;
		}

		const hunkMatch = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
		if (hunkMatch) {
			hunkOldRemaining = hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
			hunkNewRemaining = hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;
			continue;
		}

		if (line.startsWith("diff --git ")) {
			const parsed = parseDiffGitHeaderTokens(line.slice("diff --git ".length));
			if (parsed.tokens) {
				const left = rewriteDiffTokenPrefix(parsed.tokens[0], "a");
				const right = rewriteDiffTokenPrefix(parsed.tokens[1], "b");
				const rewritten = `diff --git ${left} ${right}`;
				if (rewritten !== line) {
					lines[idx] = rewritten;
					changed = true;
				}
			}
			continue;
		}

		if (line.startsWith("--- ")) {
			const rewritten = `--- ${rewriteDiffTokenPrefix(line.slice(4), "a")}`;
			if (rewritten !== line) {
				lines[idx] = rewritten;
				changed = true;
			}
			continue;
		}

		if (line.startsWith("+++ ")) {
			const rewritten = `+++ ${rewriteDiffTokenPrefix(line.slice(4), "b")}`;
			if (rewritten !== line) {
				lines[idx] = rewritten;
				changed = true;
			}
		}
	}

	return changed ? lines.join("\n") : patchText;
}

/**
 * Validate that a remote patch path requested for out-of-band fetch is an absolute `.patch`
 * file inside the remote work root (`OMP_REMOTE_WORK_DIR` or `~/.omp/remote-work`), with no
 * `..` traversal or `.git` segments.
 */
export function validateRemotePatchFetchPath(
	remotePath: string,
	customWorkRoot = process.env.OMP_REMOTE_WORK_DIR?.trim(),
): string | undefined {
	if (typeof remotePath !== "string" || !remotePath.trim()) {
		return "Remote patch fetch path must be a non-empty string";
	}
	if (/[\u0000-\u001f\u007f]/.test(remotePath) || remotePath.includes("\\")) {
		return `Remote patch fetch path contains invalid characters: ${remotePath}`;
	}
	if (!remotePath.startsWith("/")) {
		return `Remote patch fetch path must be an absolute path: ${remotePath}`;
	}
	const segments = remotePath.split("/");
	for (let i = 1; i < segments.length; i++) {
		const seg = segments[i]!;
		if (!seg || seg === "." || seg === ".." || isGitProtectedSegment(seg)) {
			return `Remote patch fetch path contains path traversal or disallowed segment: ${remotePath}`;
		}
	}
	const normalized = path.posix.normalize(remotePath);
	if (customWorkRoot && customWorkRoot.startsWith("/")) {
		const rootPrefix = `${path.posix.normalize(customWorkRoot).replace(/\/+$/, "")}/`;
		if (!normalized.startsWith(rootPrefix)) {
			return `Remote patch fetch path is outside remote staging directory / work root (${customWorkRoot}): ${remotePath}`;
		}
	} else if (!normalized.includes("/.omp/remote-work/")) {
		return `Remote patch fetch path is outside remote staging directory (.omp/remote-work): ${remotePath}`;
	}
	if (!remotePath.endsWith(".patch")) {
		return `Remote patch fetch path must end with .patch: ${remotePath}`;
	}
	return undefined;
}
