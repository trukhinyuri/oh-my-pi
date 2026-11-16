import { missingBackgroundCapability, PLAN_BACKGROUND_ERROR } from "./prompt-routing.mjs";

const BACKGROUND_TITLE_LIMIT = 60;
const TERMINAL_REQUEST_STATES = ["completed", "failed", "cancelled"];

/** One name per request everywhere it is shown: the first line of what was asked. */
export function backgroundRequestTitle(text) {
	const line = String(text ?? "")
		.split("\n")
		.map(part => part.trim())
		.find(Boolean);
	if (!line) return "Background request";
	return line.length > BACKGROUND_TITLE_LIMIT ? `${line.slice(0, BACKGROUND_TITLE_LIMIT - 1)}…` : line;
}

/** The parent-thread item a background dispatch shows at once, before the child session exists. */
export function createBackgroundRequestItem({ id, text, timestamp }) {
	return { kind: "background_request", id, title: backgroundRequestTitle(text), status: "starting", timestamp };
}

/**
 * Record how the child's turn really ended. A settled request is never rewritten, so a later turn in
 * the same child cannot turn a failure into a success.
 */
export function settleBackgroundRequestItem(item, { stopReason, error } = {}) {
	if (!item || TERMINAL_REQUEST_STATES.includes(item.status)) return false;
	if (error || stopReason === "error" || stopReason === "refusal") {
		item.status = "failed";
		item.error = error || `The request stopped with ${stopReason}.`;
	} else if (stopReason === "cancelled") {
		item.status = "cancelled";
	} else {
		item.status = "completed";
	}
	item.completedAt = Date.now();
	return true;
}

function isAdmitted(result) {
	if (!result || typeof result !== "object" || result.error || result.stopReason === "refusal") return false;
	return result.accepted === true || ["started", "injected", "completed"].includes(result.outcome);
}

/**
 * Start one explicit background request for a parent session.
 *
 * Order matters for what the user sees and for what is left behind:
 * refuse (Plan, offline, missing capability) before anything is created; show the request in the
 * parent thread; only then connect, arm Multitask if the agent requires it (and say so), fork, and
 * hand the work to the child. A child that never took the work is removed again; one that may have
 * started is kept and reported as unknown rather than guessed at.
 */
export async function startBackgroundRequest(io, { text, queuedText }) {
	const queued = typeof queuedText === "string";
	if (io.base === "plan") return { outcome: "rejected", error: PLAN_BACKGROUND_ERROR };
	if (io.offline) return { outcome: "offline", error: io.offlineError || "omp acp is unavailable." };
	const known = io.capabilities();
	const refusal = known ? missingBackgroundCapability(known, queued) : undefined;
	if (refusal) return { outcome: "rejected", error: refusal };

	const item = createBackgroundRequestItem({ id: io.genId(), text: queued ? queuedText : text, timestamp: io.now() });
	io.feedback(item);
	const fail = (message, status = "failed") => {
		item.status = status;
		item.error = message;
		io.feedback(item);
	};
	let childId;
	const discard = async () => {
		const id = childId;
		childId = undefined;
		delete item.childSessionId;
		if (id) await io.discardChild(id);
	};
	try {
		await io.connect();
		const negotiated = missingBackgroundCapability(io.capabilities(), queued);
		if (negotiated) {
			fail(negotiated);
			return { outcome: "rejected", error: negotiated };
		}
		// The agent forks an independent session only from a source with Multitask armed.
		if (!io.overlayActive()) {
			await io.enableOverlay();
			item.enabledOverlay = "multitask";
			io.feedback(item);
		}
		childId = await io.forkChild(item);
		item.childSessionId = childId;
		io.feedback(item);
		const result = queued ? await io.transferQueued(childId, item) : await io.promptChild(childId, item);
		if (isAdmitted(result)) {
			if (item.status === "starting") {
				item.status = "running";
				io.feedback(item);
			}
			return {
				outcome: "started",
				sessionId: childId,
				requestItemId: item.id,
				...(item.enabledOverlay ? { enabledOverlay: item.enabledOverlay } : {}),
			};
		}
		const message =
			result?.error || (queued ? "Queued request was not accepted; it stays queued." : "Request was not accepted.");
		await discard();
		fail(message);
		return queued
			? { outcome: "rejected", error: message }
			: { ...result, outcome: result?.outcome || "rejected", error: message };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		// A queue transfer whose restore was not confirmed may have started in the child: keep it.
		if (childId && queued && error?.queueRestored !== true) {
			fail(`${message} It is unclear whether the request started; open it to check.`, "unknown");
		} else {
			await discard().catch(() => {});
			fail(message);
		}
		throw error;
	}
}

/**
 * What deleting a parent does to its background requests. Running ones are never dropped silently:
 * without an explicit decision the deletion waits for the user, who either cancels them or keeps them
 * running as ordinary sessions.
 */
export function planParentDeletion(associations, parentId, runtimes, generation, titles, decision) {
	const rows = backgroundSessionRows(associations, parentId, runtimes, generation, titles);
	const running = rows
		.filter(row => row.status === "running" || row.status === "waiting")
		.map(row => ({ sessionId: row.id, title: row.displayName }));
	const decided = decision === "cancel" || decision === "keep";
	return {
		needsConfirmation: running.length > 0 && !decided,
		running,
		cancel: decision === "cancel" ? running.map(row => row.sessionId) : [],
		detach: rows.map(row => row.id),
	};
}

/** A caller-known token fences delayed take replies and survives IPC response loss. */
export async function dispatchQueuedMultitask(request, { sessionId, text, childSessionId, transferId }) {
	if (typeof transferId !== "string" || !transferId) throw new Error("Queue transfer identity is required.");
	let result;
	try {
		const taken = await request("_omp/queue/take", { sessionId, text, transferId }, 60_000);
		if (!taken?.taken) {
			return { accepted: false, error: taken?.error || "This request is no longer queued. Nothing was launched." };
		}
		if (taken.token !== transferId) throw new Error("Backend returned a different queue transfer identity.");
		result = await request("_omp/queue/dispatch", { sessionId, token: transferId, transferId, childSessionId }, 0);
	} catch (error) {
		let restored;
		try {
			// Unknown-token restoration is a server tombstone: even a delayed take cannot remove work.
			restored = await request("_omp/queue/restore", { sessionId, token: transferId, transferId }, 60_000);
		} catch {
			// Connection loss is ambiguous: the token owner must decide whether work started.
		}
		throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
			queueRestored: restored?.restored === true,
		});
	}
	if (!result?.accepted) {
		await request("_omp/queue/restore", { sessionId, token: transferId, transferId }, 60_000);
	}
	return result;
}

/** Translate actual ACP terminal metadata into the Desktop runtime, including provider failures. */
export function settlePromptResponse(runtime, response, endTurn) {
	const metadataError = response?._meta?.ompError;
	const message =
		typeof metadataError === "string"
			? metadataError
			: typeof response?.error === "string"
				? response.error
				: undefined;
	const failed =
		response?._meta?.ompStopReason === "error" ||
		response?.fatal === true ||
		Boolean(message) ||
		response?.stopReason === "error";
	const stopReason = failed ? "error" : typeof response?.stopReason === "string" ? response.stopReason : "end_turn";
	const error = failed ? new Error(message || "Provider failed while executing the request.") : undefined;
	endTurn(runtime, stopReason, error);
	return { stopReason, outcome: failed ? "failed" : "completed", ...(error ? { error: error.message } : {}) };
}

/** Owning IPC completion notifications may settle their admitted child exactly once. */
export function completeQueuedTransfer(associations, runtimes, params, endTurn) {
	const id = String(params?.sessionId || "");
	const association = associations[id];
	const child = runtimes.get(id);
	if (
		!association ||
		association.sourceSessionId !== params?.sourceSessionId ||
		!child?.queuedTransferToken ||
		child.queuedTransferToken !== params?.token ||
		child.activeTurns <= 0
	)
		return false;
	child.queuedTransferToken = null;
	child.admissionUncertain = false;
	settlePromptResponse(child, params, endTurn);
	return true;
}

/** Existing Desktop state.json metadata contains identity, never inferred execution state. */
export function restoreBackgroundAssociations(value) {
	const associations = Object.create(null);
	if (!value || typeof value !== "object" || Array.isArray(value)) return associations;
	for (const [id, entry] of Object.entries(value)) {
		if (
			!entry ||
			typeof entry !== "object" ||
			typeof entry.parentId !== "string" ||
			typeof entry.sourceSessionId !== "string" ||
			typeof entry.cwd !== "string" ||
			id === entry.parentId
		)
			continue;
		associations[id] = { parentId: entry.parentId, sourceSessionId: entry.sourceSessionId, cwd: entry.cwd };
	}
	return associations;
}

export function backgroundSessionRows(associations, parentId, runtimes, generation, titles) {
	return Object.entries(associations)
		.filter(([, entry]) => entry.parentId === parentId)
		.map(([id, entry]) => {
			const child = runtimes.get(id);
			const reachable =
				child &&
				child.acpLoaded &&
				!child.offline &&
				!child.admissionUncertain &&
				child.acpGeneration === generation;
			const tool = reachable
				? [...child.timeline].reverse().find(item => item.kind === "tool_call" && item.status === "in_progress")
				: undefined;
			let status = "unknown";
			if (reachable) {
				if (child.status === "approval") status = "waiting";
				else if (child.status === "running" && child.activeTurns > 0) status = "running";
				else if (child.status === "error" || ["refusal", "error"].includes(child.lastStopReason)) status = "failed";
				else if (child.lastStopReason === "cancelled") status = "stopped";
				else if (child.lastStopReason) status = "completed";
			}
			return {
				id,
				sessionId: id,
				parentId: entry.parentId,
				displayName: titles[id] || "Background request",
				kind: "sub",
				status,
				activity: tool?.title || tool?.name,
				createdAt: child?.timeline[0]?.timestamp || 0,
			};
		});
}
