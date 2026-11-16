/**
 * What an `async-result` delivery says about each of its jobs: the real
 * outcome (done, failed, cancelled) with its symbol and colour, and — for a
 * background request — the title it goes by. Shared by the transcript card,
 * its collapsed head and the notification, so they cannot disagree.
 */
import { theme } from "../theme";
import type { JobSnapshot } from "../tools/wait";
import type { OutputMeta } from "../tools/output-meta";
import {
	type BackgroundRequestContract,
	type BackgroundRequestStatus,
	backgroundRequestErrorLine,
	backgroundRequestStateName,
	backgroundRequestStatus,
	backgroundRequestTitle,
	isBackgroundRequestAgentId,
	isBackgroundRequestLabel,
	recallBackgroundRequestTitle,
	rememberBackgroundRequestTitle,
} from "./background-request";

/** One job of an `async-result` delivery, as its details carry it. */
export interface AsyncResultJobDetails extends BackgroundRequestContract {
	type?: JobSnapshot["type"];
	agentId?: string;
	label?: string;
	durationMs?: number;
	meta?: OutputMeta;
}

/** How one settled background job reads in the transcript: its real outcome, never a blanket "completed". */
export interface AsyncResultOutcome {
	/** `Background request failed`, `Background job completed`, … */
	heading: string;
	/** The request's title; undefined for an ordinary job. */
	title?: string;
	status: BackgroundRequestStatus;
	glyph: string;
	color: "success" | "error" | "warning";
	tone: "success" | "error" | "warning";
	/** One line on why it failed. */
	error?: string;
}

/** The outcome of one job in an `async-result` delivery (status absent reads as completed). */
export function asyncResultOutcome(job: AsyncResultJobDetails): AsyncResultOutcome {
	const isRequest =
		isBackgroundRequestAgentId(job.agentId) || isBackgroundRequestLabel(job.label) || job.title !== undefined;
	const status = backgroundRequestStatus(job.status);
	let title: string | undefined;
	if (isRequest) {
		title =
			job.title || job.label
				? backgroundRequestTitle({ title: job.title, label: job.label })
				: (recallBackgroundRequestTitle(job.jobId, job.agentId) ?? backgroundRequestTitle({}));
		rememberBackgroundRequestTitle(title, job.jobId, job.agentId);
	}
	// "done" is the state name every background-request surface uses; ordinary jobs keep "completed".
	const state = isRequest ? backgroundRequestStateName(status) : status === "running" ? "completed" : status;
	const heading = `Background ${isRequest ? "request" : "job"} ${state}`;
	const error = status === "failed" ? backgroundRequestErrorLine(job.error) : undefined;
	if (status === "failed")
		return { heading, title, status, glyph: theme.status.error, color: "error", tone: "error", error };
	if (status === "cancelled") {
		return { heading, title, status, glyph: theme.status.aborted, color: "warning", tone: "warning" };
	}
	return { heading, title, status, glyph: theme.status.success, color: "success", tone: "success" };
}

/** The jobs of an `async-result` message, whether it carries a batch or a single job's fields. */
export function asyncResultJobs(message: { details?: unknown }): AsyncResultJobDetails[] {
	const details = message.details as (AsyncResultJobDetails & { jobs?: AsyncResultJobDetails[] }) | undefined;
	if (details?.jobs && details.jobs.length > 0) return details.jobs;
	return [
		{
			jobId: details?.jobId,
			type: details?.type,
			status: details?.status,
			agentId: details?.agentId,
			label: details?.label,
			title: details?.title,
			error: details?.error,
			durationMs: details?.durationMs,
		},
	];
}
