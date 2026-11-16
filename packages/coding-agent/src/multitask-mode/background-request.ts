/**
 * Producer side of a Multitask background request (`/multitask fork`, `/bg`, `/tan`, the
 * background key). The data contract — `{ jobId, title, status, error? }` with `status` one of
 * `running | needs_input | completed | failed | cancelled` — is `BackgroundRequestContract` in
 * `@oh-my-pi/pi-tui/chat/background-request`; this package writes it to the dispatch message
 * details, to each job of the result message details and to the agent registry entry.
 */
import { backgroundRequestTitle } from "@oh-my-pi/pi-tui/chat/background-request";

/**
 * One short human title for a request: the first non-empty line of what the user typed (a skill
 * command as typed, never its expanded body), at most 60 characters.
 */
export function titleOfBackgroundRequest(typed: string): string {
	return backgroundRequestTitle({ title: typed });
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
