import type { GlobToolDetails } from "@oh-my-pi/pi-tui/tools/glob";
import * as fs from "node:fs";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import * as natives from "@oh-my-pi/pi-natives";
import { formatGroupedPaths, hasFsCode, isEnoent, prompt, untilAborted } from "@oh-my-pi/pi-utils";
import { InternalUrlRouter, sessionResolveContext } from "../internal-urls";
import { InternalUrlFilesystem, type UrlFileStat } from "../internal-urls/url-filesystem";
import globDescription from "../prompts/tools/glob.md" with { type: "text" };
import { DEFAULT_MAX_BYTES } from "@oh-my-pi/pi-tui/tools/streaming-output";
import { sessionDelegationBias } from "../task/prompt-policy";
import { isScoutSpawnable } from "../task/spawn-policy";
import type { ToolSession } from ".";
import { resolveToolTier } from "./approval";
import { isFindEnabled } from "./jfind";
import {
	expandDelimitedPathEntries,
	formatPathRelativeToCwd,
	normalizePathLikeInput,
	parseFindPattern,
	partitionExistingPaths,
	resolveExplicitFindPatterns,
	resolveSearchBase,
	resolveSearchResultPath,
	searchPathTier,
} from "./path-utils";
import { searchApprovalCacheTargets } from "./search-approval-targets";
import { toPathList } from "@oh-my-pi/pi-tui/render/render-utils";
import { ToolAbortError, throwIfAborted } from "./tool-errors";
import { ToolError } from "@oh-my-pi/pi-tui/tools/tool-errors";
import { toolResult } from "./tool-result";

import { cfgTaskDisabledAgents } from "../task/settings";
import { cfgGlobDefaultLimit, cfgGlobMaxLimit } from "./settings";

const findSchema = type({
	"path?": "string",
	"hidden?": "boolean",
	"gitignore?": "boolean",
	"limit?": "number",
	"offset?": "number",
});

export type GlobToolInput = typeof findSchema.infer;

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 200;
const DEFAULT_GLOB_TIMEOUT_MS = 5000;
/** Largest result count the native glob takes (an unsigned 32-bit field). */
const MAX_NATIVE_RESULTS = 0xffff_ffff;
/**
 * How far path-ordered paging reaches: `offset + limit` stays at or below it.
 * A page is cut from the first `offset + limit + 1` matches of the scan, so
 * this bounds what one call reads and holds; a pattern with more matches is
 * paged by narrowing it (one subdirectory at a time).
 */
const MAX_PAGED_MATCHES = 100_000;

/**
 * Pluggable operations for the find tool.
 * Override these to delegate file search to remote systems (e.g., SSH).
 */
export interface GlobOperations {
	/** Check if path exists */
	exists: (absolutePath: string) => Promise<boolean> | boolean;
	/** Optional stat for distinguishing files vs directories. */
	stat?: (
		absolutePath: string,
	) => Promise<{ isFile(): boolean; isDirectory(): boolean }> | { isFile(): boolean; isDirectory(): boolean };
	/** Find files matching glob pattern. Returns relative paths. */
	glob: (pattern: string, cwd: string, options: GlobOperationsOptions) => Promise<string[]> | string[];
}

/** Search policy the tool resolved for this call, plus the cancellation signal. */
export interface GlobOperationsOptions {
	/** Globs the tool always excludes. */
	ignore: string[];
	/** Results the tool needs from this call: the caller's `offset` plus the page size, already clamped to the tool maximum. */
	limit: number;
	/** Include dotfiles. Resolved from the caller's `hidden`, defaulting to true. */
	hidden: boolean;
	/** Honour gitignore files. Resolved from the caller's `gitignore`, defaulting to true. */
	gitignore: boolean;
	/** Restrict matches to this entry type, including symlinks to that type. */
	fileType?: natives.FileType;
	/** Aborts when the caller cancels or when the tool's scan deadline expires.
	 * Backends are expected to stop on it; the tool does not wait for one that
	 * does not, but it still stops reporting at the deadline. */
	signal?: AbortSignal;
}

/**
 * Model-facing text for a scan that hit the tool deadline. Shared by the native
 * and custom backends so both describe the same failure the same way.
 */
function globTimeoutNotice(partialCount: number, timeoutMs: number): string {
	const seconds = timeoutMs % 1000 === 0 ? `${timeoutMs / 1000}` : (timeoutMs / 1000).toFixed(1);
	// Walk cost tracks directory-tree size, not pattern specificity: a
	// mtime-ranked scan cannot early-exit, so a "narrow" pattern over a
	// huge tree still times out. Say so instead of implying the pattern
	// was too broad.
	return partialCount > 0
		? `glob timed out after ${seconds}s; returning ${partialCount} partial matches — results are incomplete, scope to a deeper directory instead of retrying blindly`
		: `Glob timed out after ${seconds}s before finding any matches — the scan is incomplete, NOT proof of absence. The walk is bounded by directory size, not pattern width; scope the search to a deeper directory (e.g. \`sub/dir/*.ext\` instead of \`*.ext\` at a huge root).`;
}

export interface GlobToolOptions {
	/** Custom operations for find. Default: local filesystem + rg */
	operations?: GlobOperations;
	/** Remap slash-only paths to the session cwd before root-search validation. */
	rootPathAlias?: boolean;
	/** Glob backend (`natives.glob`). Override only in tests. */
	nativeGlob?: typeof natives.glob;
	/** Filesystem stat used before native scans. Override only in tests. */
	stat?: typeof fs.promises.stat;
	/** Native and user-facing scan timeout. Override only in tests. */
	timeoutMs?: number;
}

/** Concatenates per-root match lists in the order given, dropping a path a previous root already listed. */
function mergeInScanOrder(perTarget: ReadonlyArray<ReadonlyArray<{ path: string }>>): string[] {
	const seen = new Set<string>();
	const merged: string[] = [];
	for (const group of perTarget) {
		for (const entry of group) {
			if (seen.has(entry.path)) continue;
			seen.add(entry.path);
			merged.push(entry.path);
		}
	}
	return merged;
}

interface GlobTarget {
	searchPath: string;
	globPattern: string;
	hasGlob: boolean;
	directoryOnly?: boolean;
}

interface NativePreparedTarget {
	target: GlobTarget;
	result?: Array<{ path: string; mtime: number }>;
}

export class GlobTool implements AgentTool<typeof findSchema, GlobToolDetails> {
	readonly name = "glob";
	readonly approval = searchPathTier;
	/**
	 * `always-ask-cached` keys: the folders and files this glob searches, so a
	 * folder grant recorded by a `read` (or by a grep) covers a search inside it
	 * and a search rooted at one file shares that file's read grant. Roots report
	 * the walkable base `parseFindPattern` finds — no glob is expanded — and each
	 * costs a single stat; see {@link searchApprovalCacheTargets}.
	 */
	readonly approvalCacheTargets = (args: unknown): readonly string[] | undefined => {
		const a = args as { path?: string | string[] } | null | undefined;
		return searchApprovalCacheTargets(
			toPathList(a?.path),
			this.session.cwd,
			entry => parseFindPattern(entry).basePath,
			entry => {
				const { globPattern } = parseFindPattern(entry);
				// A bare pattern recurses (`*.ts` matches at any depth); only a one-segment pattern
				// under an explicit base (`dir/*.ts`) stays inside the folder's own entries.
				return globPattern === "" || globPattern.includes("**");
			},
		);
	};
	readonly loadMode = "essential";
	readonly label = "Glob";
	get description(): string {
		const hasFind = this.session.isToolActive?.("find") ?? isFindEnabled(this.session);
		const eagerDelegation = sessionDelegationBias(this.session) === "eager";
		const scoutAvailable = isScoutSpawnable(
			cfgTaskDisabledAgents.get(this.session.settings),
			this.session.getSessionSpawns?.() ?? "*",
		);
		// Every render input is a boolean; pack them so repeat reads skip the template render.
		const key = (hasFind ? 1 : 0) | (eagerDelegation ? 2 : 0) | (scoutAvailable ? 4 : 0);
		if (key !== this.#descriptionKey) {
			this.#description = prompt.render(globDescription, { hasFind, eagerDelegation, scoutAvailable });
			this.#descriptionKey = key;
		}
		return this.#description;
	}
	readonly parameters = findSchema;

	readonly strict = true;

	readonly #customOps?: GlobOperations;
	readonly #rootPathAlias: boolean;
	readonly #nativeGlob: typeof natives.glob;
	readonly #stat: typeof fs.promises.stat;
	readonly #timeoutMs: number;
	#descriptionKey = -1;
	#description = "";

	constructor(
		private readonly session: ToolSession,
		options?: GlobToolOptions,
	) {
		this.#customOps = options?.operations;
		this.#rootPathAlias = options?.rootPathAlias === true;
		this.#nativeGlob = options?.nativeGlob ?? natives.glob;
		this.#stat = options?.stat ?? fs.promises.stat;
		this.#timeoutMs = options?.timeoutMs ?? DEFAULT_GLOB_TIMEOUT_MS;
		if (!Number.isFinite(this.#timeoutMs) || this.#timeoutMs <= 0) {
			throw new TypeError("Glob timeout must be a positive number");
		}
	}

	async execute(
		_toolCallId: string,
		params: typeof findSchema.infer,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<GlobToolDetails>,
		_context?: AgentToolContext,
	): Promise<AgentToolResult<GlobToolDetails>> {
		const { path: pathInput, limit, offset, hidden, gitignore } = params;

		throwIfAborted(signal);
		// Preparation still rejects immediately on caller abort. Once every
		// filesystem stat has settled, detach this proxy before launching native
		// scans so execute can drain each worker through the real caller signal.
		// Custom operations receive the combined signal via GlobOperationsOptions,
		// but keep immediate caller-abort coverage for their entire execution.
		const preparationController = !this.#customOps?.glob && signal ? new AbortController() : undefined;
		const abortPreparation = (): void => preparationController?.abort();
		if (preparationController && signal) {
			signal.addEventListener("abort", abortPreparation, { once: true });
		}
		const immediateAbortSignal = this.#customOps?.glob ? signal : preparationController?.signal;
		const execution = untilAborted(immediateAbortSignal, async () => {
			const formatScopePath = (targetPath: string): string => formatPathRelativeToCwd(targetPath, this.session.cwd);
			const scopedPaths = toPathList(pathInput);
			const effectivePaths = scopedPaths.length > 0 ? scopedPaths : ["."];
			const internalRouter = InternalUrlRouter.instance();
			// Internal URLs resolve inside the native walk, bounded by the tier this call was approved at.
			const urlFilesystem = new InternalUrlFilesystem({
				context: sessionResolveContext(this.session, { signal, containSkillPaths: true }),
				tier: resolveToolTier(this, params),
			});
			const rawPatternInputs = this.#customOps
				? effectivePaths
				: await expandDelimitedPathEntries(effectivePaths, this.session.cwd, {
						splitter: parseFindPattern,
						mixedLocalPaths: urlFilesystem,
					});
			const rawPatterns = rawPatternInputs.map(input => normalizePathLikeInput(input).replace(/\\/g, "/"));
			const aliasResolvedPatterns = this.#rootPathAlias
				? rawPatterns.map(pattern => (/^\/+$/.test(pattern) ? "." : pattern))
				: rawPatterns;
			if (aliasResolvedPatterns.some(pattern => /^\/+$/.test(pattern))) {
				throw new ToolError("Searching from root directory '/' is not allowed");
			}
			const normalizedPatterns = aliasResolvedPatterns.map(pattern => internalRouter.normalize(pattern));
			if (normalizedPatterns.some(pattern => pattern.length === 0)) {
				throw new ToolError("`path` must contain non-empty globs or paths");
			}

			// Tolerate missing entries in a multi-path call: skip ones whose base
			// directory is gone, and only error if every entry is missing. Single
			// missing path keeps the original ENOENT semantics — the user explicitly
			// asked about that one path, so silent empty results would be misleading.
			let missingPaths: string[] = [];
			let effectivePatterns = normalizedPatterns;
			if (normalizedPatterns.length > 1 && !this.#customOps) {
				const partition = await partitionExistingPaths(
					normalizedPatterns,
					this.session.cwd,
					parseFindPattern,
					urlFilesystem,
				);
				if (partition.valid.length === 0) {
					throw new ToolError(`Path not found: ${partition.missing.join(", ")}`);
				}
				effectivePatterns = partition.valid;
				missingPaths = partition.missing;
			}

			const multiPattern = await resolveExplicitFindPatterns(effectivePatterns, this.session.cwd);
			const isSingle = !multiPattern;
			const targets: GlobTarget[] = multiPattern
				? multiPattern.targets.map(target => ({
						searchPath: target.basePath,
						globPattern: target.globPattern,
						hasGlob: target.hasGlob,
						directoryOnly: target.directoryOnly,
					}))
				: [
						(() => {
							const parsed = parseFindPattern(effectivePatterns[0] ?? ".");
							return {
								searchPath: resolveSearchBase(parsed.basePath, this.session.cwd),
								globPattern: parsed.globPattern,
								hasGlob: parsed.hasGlob,
								directoryOnly: parsed.directoryOnly,
							};
						})(),
					];
			const scopePath = multiPattern?.scopePath ?? formatScopePath(targets[0].searchPath);

			for (const target of targets) {
				if (target.searchPath === "/") {
					throw new ToolError("Searching from root directory '/' is not allowed");
				}
			}

			const defaultLimit = Math.max(1, Math.floor(cfgGlobDefaultLimit.get(this.session.settings) || DEFAULT_LIMIT));
			const maxLimit = Math.max(defaultLimit, Math.floor(cfgGlobMaxLimit.get(this.session.settings) || MAX_LIMIT));
			const requestedLimit = limit ?? defaultLimit;
			if (!Number.isFinite(requestedLimit) || requestedLimit <= 0) {
				throw new ToolError("Limit must be a positive number");
			}
			const effectiveLimit = Math.min(maxLimit, Math.max(1, Math.floor(requestedLimit)));
			// `offset` pages the whole match list in path order, so matches past the
			// hard cap stay reachable. Path order, not the newest-first ranking: a
			// file modified between two calls changes rank, which would repeat one
			// entry and skip another; its path does not move.
			const requestedOffset = offset ?? 0;
			if (!Number.isFinite(requestedOffset) || requestedOffset < 0) {
				throw new ToolError("Offset must be a non-negative whole number");
			}
			const pageOffset = Math.floor(requestedOffset);
			/** An explicit `offset` (0 included) asks for a page of the path-ordered list. */
			const pathOrdered = offset !== undefined;
			if (pathOrdered && pageOffset + effectiveLimit > MAX_PAGED_MATCHES) {
				throw new ToolError(
					`offset pages the first ${MAX_PAGED_MATCHES} matches in path order; offset=${pageOffset} with limit=${effectiveLimit} goes past that. Narrow the path or pattern (one subdirectory at a time) to page the rest`,
				);
			}
			// A request above the hard cap is silently reduced today; say so up
			// front so `limit=1000` no longer reads as "200 is all there is" (#13263).
			const clampNotice =
				requestedLimit > maxLimit
					? `Requested limit ${requestedLimit} clamped to the max of ${maxLimit}`
					: undefined;
			const includeHidden = hidden ?? true;
			const useGitignore = gitignore ?? true;
			const timeoutMs = this.#timeoutMs;
			const timeoutSignal = AbortSignal.timeout(timeoutMs);
			const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
			const formatMatchPath = (matchPath: string, base: string, fileType?: natives.FileType): string => {
				const hadTrailingSlash = matchPath.endsWith("/") || matchPath.endsWith("\\");
				return formatPathRelativeToCwd(resolveSearchResultPath(base, matchPath), this.session.cwd, {
					trailingSlash: fileType === natives.FileType.Dir || hadTrailingSlash,
				});
			};

			const missingPathsNote =
				missingPaths.length > 0 ? `Skipped missing paths: ${missingPaths.join(", ")}` : undefined;

			// `files` is the ranked list from the first match on. `exactTotal` says
			// the backend was asked for one match past the page, so "more exist" is
			// known; without it a full page only means more may exist.
			const buildResult = async (
				files: string[],
				opts?: {
					notice?: string;
					forceTruncated?: boolean;
					timedOut?: boolean;
					exactTotal?: boolean;
					/** The list keeps a custom backend's own order, so the next page is simply the next offset. */
					backendOrder?: boolean;
				},
			): Promise<AgentToolResult<GlobToolDetails>> => {
				const notice = opts?.notice;
				const forceTruncated = opts?.forceTruncated ?? false;
				if (files.length > 0 && pageOffset >= files.length) {
					const details: GlobToolDetails = {
						scopePath,
						fileCount: 0,
						files: [],
						truncated: forceTruncated,
						timedOut: opts?.timedOut || undefined,
						cwd: this.session.cwd,
						missingPaths: missingPaths.length > 0 ? missingPaths : undefined,
					};
					const parts = [
						`No more results: offset=${pageOffset} is past the last match (${files.length} ${opts?.timedOut ? "found before the timeout" : "total"})`,
					];
					if (notice) parts.push(notice);
					if (missingPathsNote) parts.push(missingPathsNote);
					return toolResult(details).text(parts.join("\n")).done();
				}
				if (files.length === 0) {
					const details: GlobToolDetails = {
						scopePath,
						fileCount: 0,
						files: [],
						truncated: forceTruncated,
						timedOut: opts?.timedOut || undefined,
						cwd: this.session.cwd,
						missingPaths: missingPaths.length > 0 ? missingPaths : undefined,
					};
					// A timed-out empty result is an incomplete scan, not a verified
					// absence — never emit the definitive "No files found" claim next
					// to a timeout notice (the two statements contradict each other).
					const parts = opts?.timedOut ? [] : ["No files found matching pattern"];
					if (notice) parts.push(notice);
					if (missingPathsNote) parts.push(missingPathsNote);
					// Zero results is useless regardless of notices: the follow-up
					// call has already corrected course by the time compaction runs.
					return toolResult(details).text(parts.join("\n")).useless().done();
				}

				const pageEnd = pageOffset + effectiveLimit;
				const limited = files.slice(pageOffset, pageEnd);
				const moreResults = opts?.exactTotal ? files.length > pageEnd : files.length >= pageEnd;
				const baseOutput = formatGroupedPaths(limited);
				// The next page must itself fit under the paging ceiling; past it the
				// way forward is a narrower pattern, and the page says so.
				const pagingEnds = pathOrdered && moreResults && !opts?.timedOut && pageEnd >= MAX_PAGED_MATCHES;
				const trailingNotes: string[] = [];
				if (notice) trailingNotes.push(notice);
				if (pagingEnds) {
					trailingNotes.push(
						`Path-ordered paging ends at ${MAX_PAGED_MATCHES} matches and more exist; narrow the path or pattern (one subdirectory at a time) to list the rest`,
					);
				}
				if (clampNotice) trailingNotes.push(clampNotice);
				if (missingPathsNote) trailingNotes.push(missingPathsNote);
				const rawOutput = trailingNotes.length > 0 ? `${baseOutput}\n\n${trailingNotes.join("\n")}` : baseOutput;

				const details: GlobToolDetails = {
					scopePath,
					fileCount: limited.length,
					files: limited,
					truncated: Boolean(forceTruncated || moreResults),
					timedOut: opts?.timedOut || undefined,
					resultLimitReached: moreResults ? effectiveLimit : undefined,
					cwd: this.session.cwd,
					missingPaths: missingPaths.length > 0 ? missingPaths : undefined,
				};

				// Cap the doubled suggestion at MAX_LIMIT; once the reached count
				// is already the cap there is no larger usable limit, so suppress
				// the advice rather than recommend a value that clamps back (#13263).
				// `offset` is the continuation that always works. A path-ordered page
				// names the next one; a newest-first page names offset 0, the start
				// of the path-ordered list that holds every match exactly once.
				// A scan that timed out names no continuation at all: its list is
				// partial, so an offset into it would repeat or skip entries on the
				// next call. The timeout notice says how to get a complete listing.
				const cappedSuggestion = Math.min(effectiveLimit * 2, maxLimit);
				const resultLimitInput =
					moreResults && !opts?.timedOut
						? {
								reached: effectiveLimit,
								suggestion: cappedSuggestion > effectiveLimit ? cappedSuggestion : null,
								...(pagingEnds ? {} : { nextOffset: pathOrdered || opts?.backendOrder ? pageEnd : 0 }),
							}
						: undefined;
				const resultBuilder = toolResult(details).limits({ resultLimit: resultLimitInput });
				const truncation = await resultBuilder.boundedText(rawOutput, {
					maxBytes: DEFAULT_MAX_BYTES,
					toolName: this.name,
					allocateArtifact: this.session.allocateOutputArtifact,
				});
				if (truncation.truncated) {
					details.truncated = true;
					details.truncation = truncation;
				}

				return resultBuilder.done();
			};

			// Walk each user path as its own root and run the globs concurrently.
			// Collapsing multiple paths to a shared base would force the walker to
			// traverse and stat every unrelated sibling under that ancestor; per-path
			// roots keep each scan bounded to exactly what the user asked for.
			if (this.#customOps?.glob) {
				const customOps = this.#customOps;
				let customTimedOut = false;
				// A custom backend is third-party code that may never settle and is
				// under no obligation to honour the signal, so never await one
				// outright: race every call against the tool deadline instead. The
				// detached operation keeps a settlement handler attached, so a late
				// rejection lands there instead of becoming an unhandled rejection
				// after we returned.
				//
				// An unanswered call resolves to `{ timedOut: true }` rather than to a
				// stand-in value. A stand-in is a lie the caller cannot see: reading
				// "the deadline fired" as "the path is absent" turned a slow `exists()`
				// into `Path not found: <root>`, telling the model a directory is gone
				// when the scan merely ran out of time. Absence and timeout are
				// different user-facing outcomes, so each call site decides.
				type CustomCall<T> = { timedOut: false; value: T } | { timedOut: true; value?: never };
				const runCustom = async <T>(operation: Promise<T>): Promise<CustomCall<T>> => {
					const settled = operation.then(
						value => ({ kind: "settled" as const, value }),
						(error: unknown) => ({ kind: "failed" as const, error }),
					);
					const ABORTED = Symbol("custom-glob-aborted");
					const { promise: aborted, resolve: resolveAborted } = Promise.withResolvers<typeof ABORTED>();
					const onAbort = (): void => resolveAborted(ABORTED);
					if (combinedSignal.aborted) resolveAborted(ABORTED);
					else combinedSignal.addEventListener("abort", onAbort, { once: true });
					try {
						const outcome = await Promise.race([settled, aborted]);
						if (outcome === ABORTED) {
							if (signal?.aborted) throw new ToolAbortError();
							customTimedOut = true;
							return { timedOut: true };
						}
						if (outcome.kind === "failed") throw outcome.error;
						return { timedOut: false, value: outcome.value };
					} finally {
						combinedSignal.removeEventListener("abort", onAbort);
					}
				};
				const perTarget = await Promise.all(
					targets.map(async target => {
						const exists = await runCustom(Promise.resolve(customOps.exists(target.searchPath)));
						if (exists.timedOut) return [] as string[];
						if (!exists.value) {
							if (isSingle) throw new ToolError(`Path not found: ${scopePath}`);
							return [] as string[];
						}
						if (!target.hasGlob && customOps.stat) {
							const stat = await runCustom(Promise.resolve(customOps.stat(target.searchPath)));
							if (stat.timedOut) return [] as string[];
							if (stat.value.isFile()) return [formatScopePath(target.searchPath)];
						}
						const fileType = target.directoryOnly ? natives.FileType.Dir : undefined;
						const results = await runCustom(
							Promise.resolve(
								customOps.glob(target.globPattern, target.searchPath, {
									ignore: ["**/node_modules/**", "**/.git/**"],
									limit: pageOffset + effectiveLimit,
									hidden: includeHidden,
									gitignore: useGitignore,
									fileType,
									signal: combinedSignal,
								}),
							),
						);
						if (results.timedOut) return [] as string[];
						return results.value.map(matchPath => formatMatchPath(matchPath, target.searchPath, fileType));
					}),
				);
				const seen = new Set<string>();
				const merged: string[] = [];
				for (const group of perTarget) {
					for (const entry of group) {
						if (seen.has(entry)) continue;
						seen.add(entry);
						merged.push(entry);
					}
				}
				if (customTimedOut) {
					// Roots that finished before the deadline still count: report them
					// as incomplete rather than throwing the partial work away.
					return buildResult(merged, {
						notice: globTimeoutNotice(merged.length, timeoutMs),
						forceTruncated: true,
						timedOut: true,
						backendOrder: true,
					});
				}
				return buildResult(merged, { backendOrder: true });
			}

			const preparedTargets: NativePreparedTarget[] = await Promise.all(
				targets.map(async target => {
					throwIfAborted(signal);
					let stat: UrlFileStat;
					if (internalRouter.canHandle(target.searchPath)) {
						// A URL failure carries its handler's diagnosis (`Artifact 9 not found. Available: 4`).
						stat = await urlFilesystem.stat(target.searchPath).catch((err: unknown) => {
							throw new ToolError(
								`Cannot glob ${target.searchPath}: ${err instanceof Error ? err.message : String(err)}`,
							);
						});
					} else {
						try {
							const hostStat = await this.#stat(target.searchPath);
							stat = {
								type: hostStat.isDirectory() ? "directory" : hostStat.isFile() ? "file" : "other",
								size: hostStat.size,
								mtimeMs: hostStat.mtimeMs,
							};
						} catch (err) {
							// ENAMETOOLONG can never name a real target; surface a clean
							// "Path not found" instead of leaking the raw errno (issue #7597).
							if (isEnoent(err) || hasFsCode(err, "ENAMETOOLONG")) {
								if (isSingle) throw new ToolError(`Path not found: ${scopePath}`);
								return { target, result: [] };
							}
							throw err;
						}
					}
					if (!target.hasGlob && stat.type === "file") {
						return {
							target,
							result: [{ path: formatScopePath(target.searchPath), mtime: stat.mtimeMs }],
						};
					}
					if (stat.type !== "directory") {
						if (isSingle) throw new ToolError(`Path is not a directory: ${target.searchPath}`);
						return { target, result: [] };
					}
					return { target };
				}),
			);
			const nativeScanPending = preparedTargets.some(prepared => prepared.result === undefined);
			if (nativeScanPending && preparationController && signal) {
				signal.removeEventListener("abort", abortPreparation);
			}
			throwIfAborted(signal);

			const onUpdateMatches: string[] = [];
			const onUpdateMtimes: number[] = [];
			const updateIntervalMs = 200;
			let lastUpdate = 0;
			const emitUpdate = () => {
				if (!onUpdate) return;
				const now = Date.now();
				if (now - lastUpdate < updateIntervalMs) return;
				lastUpdate = now;
				const details: GlobToolDetails = {
					scopePath,
					fileCount: onUpdateMatches.length,
					files: onUpdateMatches.slice(),
					truncated: false,
				};
				onUpdate({
					content: [{ type: "text", text: onUpdateMatches.join("\n") }],
					details,
				});
			};
			const streamed = new Set<string>();
			const makeOnMatch =
				(formatTargetMatch: (match: natives.GlobMatch) => string) =>
				(err: Error | null, match: natives.GlobMatch | null): void => {
					if (err || combinedSignal.aborted || !match?.path) return;
					const relativePath = formatTargetMatch(match);
					if (streamed.has(relativePath)) return;
					streamed.add(relativePath);
					onUpdateMatches.push(relativePath);
					onUpdateMtimes.push(match.mtime ?? 0);
					emitUpdate();
				};

			let timedOut = false;
			const runTarget = async (prepared: NativePreparedTarget): Promise<Array<{ path: string; mtime: number }>> => {
				if (prepared.result) return prepared.result;
				const { target } = prepared;
				// Native streams exactly the matches it returns; the streamed update and
				// the final list share one formatting pass per raw path (a path's file
				// type is fixed within one walk).
				const formattedPaths = new Map<string, string>();
				const formatTargetMatch = (match: natives.GlobMatch): string => {
					let formatted = formattedPaths.get(match.path);
					if (formatted === undefined) {
						formatted = formatMatchPath(match.path, target.searchPath, match.fileType);
						formattedPaths.set(match.path, formatted);
					}
					return formatted;
				};
				try {
					const result = await this.#nativeGlob(
						{
							pattern: target.globPattern,
							path: target.searchPath,
							fileType: target.directoryOnly ? natives.FileType.Dir : undefined,
							hidden: includeHidden,
							// One past the page proves whether more matches exist, so the
							// limit notice is never a false alarm on an exact fit. Without
							// the mtime ranking the scan returns matches in byte order of
							// their paths and cuts that list itself, so a path-ordered page
							// reads `offset + limit + 1` matches at most (never more than
							// MAX_PAGED_MATCHES + 1) and is sliced here in the scan's order.
							maxResults: Math.min((pathOrdered ? pageOffset : 0) + effectiveLimit + 1, MAX_NATIVE_RESULTS),
							sortByMtime: !pathOrdered,
							gitignore: useGitignore,
							// parseFindPattern explicitly prepends "**/" when the user's
							// pattern begins with a glob (so `*.ts` becomes `**/*.ts`).
							// Anything that arrives here without "**/" was scoped to a
							// single directory by the user (e.g. `dir/*`); disable the
							// native auto-recursion so `dir/*` does not silently match
							// `dir/sub/nested.ts`.
							recursive: false,
							followLinks: target.searchPath.startsWith("skill://"),
							signal: combinedSignal,
							timeoutMs,
							filesystem: urlFilesystem.shellFilesystem(),
						},
						// The scan reports matches only once it has finished, so a
						// preview adds nothing to a path-ordered page but a second copy
						// of a list that can run to MAX_PAGED_MATCHES entries.
						pathOrdered ? undefined : makeOnMatch(formatTargetMatch),
					);
					throwIfAborted(signal);
					const out: Array<{ path: string; mtime: number }> = [];
					for (const match of result.matches) {
						if (!match.path) continue;
						out.push({ path: formatTargetMatch(match), mtime: match.mtime ?? 0 });
					}
					return out;
				} catch (error) {
					const nativeAbort =
						error instanceof Error &&
						(error.name === "AbortError" || error.name === "TimeoutError" || error.message.includes("Aborted:"));
					if (nativeAbort) {
						if (
							!signal?.aborted &&
							(timeoutSignal.aborted || (error instanceof Error && error.message.includes("Aborted: Timeout")))
						) {
							timedOut = true;
							return [];
						}
						throw new ToolAbortError();
					}
					throw error;
				}
			};

			const settledTargets = await Promise.allSettled(preparedTargets.map(runTarget));
			const perTarget = settledTargets.map(result => {
				if (result.status === "rejected") throw result.reason;
				return result.value;
			});

			if (timedOut) {
				// Drain the partial matches accumulated during streaming and return them
				// instead of throwing — empty results after a multi-second wait force the
				// caller to retry blind, which is the worst possible outcome.
				if (pathOrdered) {
					// Only the roots that finished have matches; a root that timed out
					// contributes none. The list is partial, so no next offset is named.
					const partialPaths = mergeInScanOrder(perTarget);
					const timeoutNotice = globTimeoutNotice(partialPaths.length, timeoutMs);
					return buildResult(partialPaths, {
						notice: `${timeoutNotice}${timeoutNotice.endsWith(".") ? "" : "."} Offset paging needs a complete scan, so no next page is named: narrow the path or pattern and page again.`,
						forceTruncated: true,
						timedOut: true,
						exactTotal: true,
					});
				}
				const partial = onUpdateMatches.map((entry, index) => ({ p: entry, m: onUpdateMtimes[index] ?? 0 }));
				partial.sort((a, b) => b.m - a.m);
				const sortedPaths = partial.map(entry => entry.p);
				return buildResult(sortedPaths, {
					notice: globTimeoutNotice(sortedPaths.length, timeoutMs),
					forceTruncated: true,
					timedOut: true,
					exactTotal: true,
				});
			}

			if (pathOrdered) {
				// Each root's matches arrive in the scan's path order, already cut to
				// what this page needs. Keeping that order (roots in the order given)
				// makes a page a plain slice: no second sort over the list, and the
				// same slice boundaries on every call.
				return buildResult(mergeInScanOrder(perTarget), { exactTotal: true });
			}

			// Merge per-target results: native glob already ranks each target's own
			// matches by mtime and caps them at the limit, so a global mtime re-sort
			// plus dedup yields the correct top-N across all roots.
			const seen = new Set<string>();
			const merged: Array<{ path: string; mtime: number }> = [];
			for (const group of perTarget) {
				for (const entry of group) {
					if (seen.has(entry.path)) continue;
					seen.add(entry.path);
					merged.push(entry);
				}
			}
			merged.sort((a, b) => b.mtime - a.mtime);
			return buildResult(
				merged.map(entry => entry.path),
				{ exactTotal: true },
			);
		});
		return execution.finally(() => {
			signal?.removeEventListener("abort", abortPreparation);
		});
	}
}
