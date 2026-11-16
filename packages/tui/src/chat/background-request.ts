/**
 * Background requests as the UI names and counts them: one title and one state
 * per request, shared by the status line, the chat cards, the Agent Hub and the
 * notifications. The producer (the fork controller) owns the data; this module
 * only reads it, and reads it defensively — a missing `title` falls back to the
 * job label, a missing `status` reads as completed.
 */
import { replaceTabs } from "../render/render-utils";

/** Lifecycle of one background request, as the data contract spells it. */
export type BackgroundRequestStatus = "running" | "needs_input" | "completed" | "failed" | "cancelled";

/**
 * The contract a background request carries in its dispatch and result
 * message details and in its agent-registry entry. Every field but `jobId` may
 * be absent in data written before the contract existed.
 */
export interface BackgroundRequestContract {
	jobId?: string;
	/** Short human title: the first line of the request, at most 60 characters. */
	title?: string;
	status?: BackgroundRequestStatus;
	/** Why it failed, when it did. */
	error?: string;
}

/** One background request, resolved for display. */
export interface BackgroundRequestView {
	jobId: string;
	/** Registry id of the agent running it, when known. */
	agentId?: string;
	title: string;
	status: BackgroundRequestStatus;
	error?: string;
	/** Settled, but its result has not reached the main conversation yet. */
	unread: boolean;
}

/** How many requests are in each state; `unread` counts settled ones not yet delivered. */
export interface BackgroundRequestCounts {
	working: number;
	needsInput: number;
	done: number;
	failed: number;
	cancelled: number;
	unread: number;
}

export const BACKGROUND_REQUEST_TITLE_MAX = 60;
/** Registry ids of the agents that run background requests start with this. */
const BACKGROUND_REQUEST_AGENT_PREFIX = "Tan-";
/** Job labels written before the contract carried a title start with this. */
const LEGACY_LABEL_PREFIX = /^\/tan\s+/;
const FALLBACK_TITLE = "background request";
const STATUSES: readonly BackgroundRequestStatus[] = ["running", "needs_input", "completed", "failed", "cancelled"];

/** Whether a registry id names the agent of a background request. */
export function isBackgroundRequestAgentId(id: string | undefined): boolean {
	return id?.startsWith(BACKGROUND_REQUEST_AGENT_PREFIX) === true;
}

/** Whether a job label was written for a background request before titles existed. */
export function isBackgroundRequestLabel(label: string | undefined): boolean {
	return label !== undefined && LEGACY_LABEL_PREFIX.test(label);
}

/** First non-empty line of `text`, on one line, cut to `max` characters with an ellipsis. */
function firstLine(text: string, max: number): string {
	const line =
		replaceTabs(text)
			.split(/\r\n|\r|\n/)
			.map(part => part.trim().replace(/\s+/g, " "))
			.find(part => part.length > 0) ?? "";
	return line.length <= max ? line : `${line.slice(0, max - 1)}…`;
}

/**
 * The one name a request goes by: its contract `title`, else the first line of
 * its request text, else the first line of its job label without the legacy
 * `/tan ` prefix.
 */
export function backgroundRequestTitle(source: { title?: unknown; work?: unknown; label?: unknown }): string {
	for (const candidate of [source.title, source.work]) {
		if (typeof candidate !== "string") continue;
		const title = firstLine(candidate, BACKGROUND_REQUEST_TITLE_MAX);
		if (title) return title;
	}
	if (typeof source.label === "string") {
		const title = firstLine(source.label.trim().replace(LEGACY_LABEL_PREFIX, ""), BACKGROUND_REQUEST_TITLE_MAX);
		if (title) return title;
	}
	return FALLBACK_TITLE;
}

/** A contract status, or `fallback` (completed) when the data carries none. */
export function backgroundRequestStatus(
	value: unknown,
	fallback: BackgroundRequestStatus = "completed",
): BackgroundRequestStatus {
	return STATUSES.includes(value as BackgroundRequestStatus) ? (value as BackgroundRequestStatus) : fallback;
}

/** The state name every surface shows for a status. */
export function backgroundRequestStateName(status: BackgroundRequestStatus): string {
	switch (status) {
		case "running":
			return "working";
		case "needs_input":
			return "needs input";
		case "completed":
			return "done";
		case "failed":
			return "failed";
		case "cancelled":
			return "cancelled";
	}
}

/** The error of a failed request on one line, or undefined when it has none. */
export function backgroundRequestErrorLine(error: unknown, max = 160): string | undefined {
	if (typeof error !== "string") return undefined;
	return firstLine(error, max) || undefined;
}

// Titles outlive the job rows they came from (a delivered job is evicted, its
// agent stays in the Agent Hub), so every surface that learns one records it.
const TITLE_MEMORY_LIMIT = 512;
const rememberedTitles = new Map<string, string>();

/** Agent id of a request from its fork transcript path (`…/<agentId>.jsonl`). */
export function backgroundRequestAgentIdFromSessionFile(sessionFile: string | undefined): string | undefined {
	const base = sessionFile?.split(/[\\/]/).pop();
	const id = base?.endsWith(".jsonl") ? base.slice(0, -6) : undefined;
	return isBackgroundRequestAgentId(id) ? id : undefined;
}

/** Record `title` under a request's job id and agent id so later lookups by either agree. */
export function rememberBackgroundRequestTitle(title: string, ...keys: (string | undefined)[]): void {
	if (!title || title === FALLBACK_TITLE) return;
	for (const key of keys) {
		if (!key) continue;
		rememberedTitles.delete(key);
		rememberedTitles.set(key, title);
	}
	while (rememberedTitles.size > TITLE_MEMORY_LIMIT) {
		const oldest = rememberedTitles.keys().next().value;
		if (oldest === undefined) break;
		rememberedTitles.delete(oldest);
	}
}

/** The title recorded for a job id or agent id, if any surface has seen one. */
export function recallBackgroundRequestTitle(...keys: (string | undefined)[]): string | undefined {
	for (const key of keys) {
		const title = key ? rememberedTitles.get(key) : undefined;
		if (title) return title;
	}
	return undefined;
}

/** Test hook: forget every recorded title. */
export function resetBackgroundRequestTitles(): void {
	rememberedTitles.clear();
}

/** The registry fields a request is read from. */
export interface BackgroundRequestAgentLike {
	id: string;
	displayName?: string;
	status: "running" | "idle" | "parked" | "aborted";
	/** The contract, once the producer writes it to the registry entry. */
	backgroundRequest?: BackgroundRequestContract;
	/**
	 * Set by the registry while this agent waits for the user's answer to a prompt relayed to the main
	 * session (an approval or a question). A running request that carries it is shown as needing input.
	 */
	needsInput?: unknown;
}

/** The job-manager fields a request is read from. */
export interface BackgroundRequestJobLike {
	id: string;
	type: string;
	status?: string;
	label?: string;
	agentId?: string;
	title?: string;
	error?: string;
}

/** Whether a registry entry is a background request. */
export function isBackgroundRequestAgent(ref: BackgroundRequestAgentLike): boolean {
	return ref.backgroundRequest !== undefined || isBackgroundRequestAgentId(ref.id);
}

/**
 * The request a registry entry stands for, or undefined when it is an ordinary
 * agent. Without a contract the registry status decides: a killed agent reads
 * cancelled, a parked or idle one done.
 */
export function backgroundRequestOfAgent(ref: BackgroundRequestAgentLike): BackgroundRequestView | undefined {
	if (!isBackgroundRequestAgent(ref)) return undefined;
	const contract = ref.backgroundRequest;
	const fromRegistry: BackgroundRequestStatus =
		ref.status === "running" ? "running" : ref.status === "aborted" ? "cancelled" : "completed";
	// A killed agent is cancelled whatever its job reported on the way down.
	const reported = ref.status === "aborted" ? "cancelled" : backgroundRequestStatus(contract?.status, fromRegistry);
	// Waiting on the user outranks "running": the request is stalled until the relayed prompt is answered.
	const status = reported === "running" && ref.needsInput !== undefined ? "needs_input" : reported;
	const displayName =
		ref.displayName && ref.displayName !== "tan" && ref.displayName !== ref.id ? ref.displayName : "";
	const title =
		(contract?.title ? backgroundRequestTitle(contract) : undefined) ??
		recallBackgroundRequestTitle(ref.id, contract?.jobId) ??
		backgroundRequestTitle({ title: displayName });
	rememberBackgroundRequestTitle(title, ref.id, contract?.jobId);
	return {
		jobId: contract?.jobId ?? ref.id,
		agentId: ref.id,
		title,
		status,
		error: backgroundRequestErrorLine(contract?.error),
		unread: false,
	};
}

/**
 * Every background request the session should show right now: the ones still
 * working or waiting for input, and the settled ones whose result has not
 * reached the main conversation (`pendingJobIds`). A settled request whose
 * result was delivered is in the transcript and the Agent Hub, not here.
 */
export function collectBackgroundRequests(input: {
	agents: readonly BackgroundRequestAgentLike[];
	jobs?: {
		running: readonly BackgroundRequestJobLike[];
		recent?: readonly BackgroundRequestJobLike[];
		delivery?: { pendingJobIds?: readonly string[] };
	} | null;
}): BackgroundRequestView[] {
	const agents = new Map(input.agents.map(ref => [ref.id, ref]));
	const pending = new Set(input.jobs?.delivery?.pendingJobIds ?? []);
	const views: BackgroundRequestView[] = [];
	const seenAgents = new Set<string>();
	const jobs = [...(input.jobs?.running ?? []), ...(input.jobs?.recent ?? [])];
	const seenJobs = new Set<string>();
	for (const job of jobs) {
		if (seenJobs.has(job.id)) continue;
		seenJobs.add(job.id);
		const ref = job.agentId ? agents.get(job.agentId) : undefined;
		const isRequest =
			isBackgroundRequestAgentId(job.agentId) ||
			isBackgroundRequestLabel(job.label) ||
			(ref !== undefined && isBackgroundRequestAgent(ref));
		if (!isRequest) continue;
		if (job.agentId) seenAgents.add(job.agentId);
		const contract = ref?.backgroundRequest;
		const jobStatus = backgroundRequestStatus(job.status, "running");
		let status = backgroundRequestStatus(contract?.status, jobStatus);
		// The job row is the fresher fact once it settles; a killed agent is cancelled either way.
		if (jobStatus !== "running" && status !== "cancelled") status = jobStatus;
		if (ref?.status === "aborted") status = "cancelled";
		if (status === "running" && ref?.needsInput !== undefined) status = "needs_input";
		const title =
			(contract?.title || job.title ? backgroundRequestTitle({ title: contract?.title ?? job.title }) : undefined) ??
			(job.label ? backgroundRequestTitle({ label: job.label }) : undefined) ??
			recallBackgroundRequestTitle(job.id, job.agentId) ??
			FALLBACK_TITLE;
		rememberBackgroundRequestTitle(title, job.id, job.agentId);
		const settled = status === "completed" || status === "failed" || status === "cancelled";
		const unread = settled && pending.has(job.id);
		if (settled && !unread) continue;
		views.push({
			jobId: job.id,
			agentId: job.agentId,
			title,
			status,
			error: backgroundRequestErrorLine(contract?.error ?? job.error),
			unread,
		});
	}
	// Requests the registry knows but the job manager no longer lists: only live states matter.
	for (const ref of input.agents) {
		if (seenAgents.has(ref.id)) continue;
		const view = backgroundRequestOfAgent(ref);
		if (view && (view.status === "running" || view.status === "needs_input")) views.push(view);
	}
	return views;
}

/** Count `requests` by state. */
export function countBackgroundRequests(requests: readonly BackgroundRequestView[]): BackgroundRequestCounts {
	const counts: BackgroundRequestCounts = { working: 0, needsInput: 0, done: 0, failed: 0, cancelled: 0, unread: 0 };
	for (const request of requests) {
		if (request.status === "running") counts.working++;
		else if (request.status === "needs_input") counts.needsInput++;
		else if (request.status === "completed") counts.done++;
		else if (request.status === "failed") counts.failed++;
		else counts.cancelled++;
		if (request.unread) counts.unread++;
	}
	return counts;
}

/** Whether any request is waiting on the user or failed: the states a narrow status line must keep. */
export function backgroundRequestsNeedAttention(counts: BackgroundRequestCounts | null | undefined): boolean {
	return counts !== null && counts !== undefined && (counts.needsInput > 0 || counts.failed > 0);
}

/** Whether there is anything to summarize. */
export function hasBackgroundRequests(counts: BackgroundRequestCounts | null | undefined): boolean {
	if (!counts) return false;
	return counts.working + counts.needsInput + counts.done + counts.failed + counts.cancelled > 0;
}
