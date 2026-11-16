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
