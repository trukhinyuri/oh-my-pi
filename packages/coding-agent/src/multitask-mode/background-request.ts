/**
 * Shared data contract of a Multitask background request (`/multitask fork`,
 * `/bg`, `/tan`, the background key). Producers: the dispatch message
 * (`background-tan-dispatch` details), the result message (`async-result`
 * details, one entry per job) and the agent registry entry (`displayName`).
 * Renderers only read these fields.
 */

/** Longest title shown for a background request. */
export const BACKGROUND_REQUEST_TITLE_MAX_CHARS = 60;

/**
 * Lifecycle of a background request. `needs_input` is reserved for a request
 * blocked on a question or approval; producers in this package emit the other
 * four today.
 */
export type BackgroundRequestStatus = "running" | "needs_input" | "completed" | "failed" | "cancelled";

/** Terminal outcomes a result message reports. */
export type BackgroundRequestOutcome = Extract<BackgroundRequestStatus, "completed" | "failed" | "cancelled">;

/** The contract fields; `error` is set for `failed` (and for `cancelled` when a reason is known). */
export interface BackgroundRequestInfo {
	jobId: string;
	title: string;
	status: BackgroundRequestStatus;
	error?: string;
}

/**
 * One short human title for a request: its first non-empty line, whitespace
 * collapsed, at most {@link BACKGROUND_REQUEST_TITLE_MAX_CHARS} characters.
 * Callers pass what the user typed (a skill command as typed, never its
 * expanded body).
 */
export function backgroundRequestTitle(typed: string): string {
	const firstLine =
		typed
			.split(/\r\n|\r|\n/)
			.map(line => line.replace(/\s+/g, " ").trim())
			.find(line => line.length > 0) ?? "";
	if (firstLine.length <= BACKGROUND_REQUEST_TITLE_MAX_CHARS) return firstLine;
	return `${firstLine.slice(0, BACKGROUND_REQUEST_TITLE_MAX_CHARS - 1)}…`;
}

/** Options of an explicit background dispatch. */
export interface BackgroundRequestOptions {
	/** What the user typed, for the title; defaults to the work text. */
	title?: string;
	/** Start it even when an identical request is still running. */
	force?: boolean;
}

/** Splits a leading `--force` flag off `/multitask fork`, `/bg` and `/tan` arguments. */
export function parseBackgroundRequestArgs(args: string): { work: string; force: boolean } {
	const trimmed = args.trim();
	const match = /^--force(?:\s+|$)/.exec(trimmed);
	if (!match) return { work: trimmed, force: false };
	return { work: trimmed.slice(match[0].length).trim(), force: true };
}
