// Pure session lifecycle, mode transition, elicitation linking, init-cleanup,
// load/resume serialization, and steering fallback helpers for omp Desktop main.

export function isObject(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function resolveWireSessionId(rt, sessionId) {
	const acpId = isObject(rt) && typeof rt.acpSessionId === "string" && rt.acpSessionId ? rt.acpSessionId : "";
	if (acpId) return acpId;
	const rtId = isObject(rt) && typeof rt.sessionId === "string" && rt.sessionId ? rt.sessionId : "";
	if (rtId) return rtId;
	return typeof sessionId === "string" ? sessionId : String(sessionId ?? "");
}

export function configOptionCategory(option) {
	if (!isObject(option)) return undefined;
	if (option.category === "thought_level" || option.id === "thinking") return "thinking";
	if (option.category === "model" || option.id === "model") return "model";
	if (option.category === "mode" || option.id === "mode") return "mode";
	return option.category || option.id;
}

export function findConfigOption(options, kind) {
	if (!Array.isArray(options)) return undefined;
	return options.find((o) => isObject(o) && configOptionCategory(o) === kind);
}

export function applySessionBootstrap(rt, response, callbacks = {}) {
	if (!isObject(rt) || !isObject(response)) return;
	if (isObject(response.modes)) {
		rt.modes = response.modes;
		if (typeof callbacks.onModes === "function") callbacks.onModes(response.modes);
	}
	if (Array.isArray(response.configOptions)) {
		rt.configOptions = response.configOptions;
		if (typeof callbacks.onConfigOptions === "function") callbacks.onConfigOptions(response.configOptions);
	}
	if (Array.isArray(response.availableCommands)) {
		rt.availableCommands = response.availableCommands;
		if (typeof callbacks.onAvailableCommands === "function") callbacks.onAvailableCommands(response.availableCommands);
	}
}

export async function bootstrapStartupSession({
	store,
	acp,
	sessionIndex,
	getOrCreateRuntime,
	ensureAcpSession,
	applySessionSetup,
	scheduleBootstrapEmit,
	defaultCwd,
}) {
	const activeId = store.data.activeSessionId;
	const applySetup = applySessionSetup ?? ((rt, res) => applySessionBootstrap(rt, res));
	if (!activeId || activeId.startsWith("local-")) {
		const cwd = store.data.activeCwd || defaultCwd;
		const created = await Promise.resolve(acp.request("session/new", { cwd, mcpServers: [] })).catch(() => null);
		if (created && typeof created.sessionId === "string") {
			const rt = getOrCreateRuntime(created.sessionId, cwd);
			rt.acpLoaded = true;
			applySetup(rt, created);
			store.update({ activeSessionId: created.sessionId, activeCwd: cwd });
		}
		if (typeof scheduleBootstrapEmit === "function") scheduleBootstrapEmit();
		return;
	}
	const entry = await sessionIndex.resolve(activeId);
	if (!entry) return;
	const rt = getOrCreateRuntime(activeId, entry.cwd);
	await Promise.resolve(ensureAcpSession(rt)).catch(() => {});
	if (typeof scheduleBootstrapEmit === "function") scheduleBootstrapEmit();
}

export function extractExplicitElicitationPlanTarget(params) {
	if (!isObject(params)) return { planId: null, isPlanReview: false };
	const meta = isObject(params._meta) ? params._meta : isObject(params.meta) ? params.meta : null;
	const schema = isObject(params.requestedSchema) ? params.requestedSchema : null;
	const schemaMeta = schema && isObject(schema._meta) ? schema._meta : null;

	const candidates = [
		params.planId,
		params.planItemId,
		params.targetPlanId,
		params.linkedPlanId,
		meta?.planId,
		meta?.planItemId,
		meta?.targetPlanId,
		meta?.linkedPlanId,
		meta?.requestId,
		schemaMeta?.planId,
		schemaMeta?.planItemId,
	];
	for (const candidate of candidates) {
		if (typeof candidate === "string" && candidate.trim().length > 0) {
			return { planId: candidate.trim(), isPlanReview: true };
		}
	}

	const kindCandidates = [
		params.kind,
		params.elicitationKind,
		meta?.kind,
		meta?.elicitationKind,
		schema?.$id,
		schema?.id,
		schemaMeta?.kind,
	];
	for (const kind of kindCandidates) {
		if (kind === "plan_review" || kind === "plan-approval" || kind === "omp:plan_approval") {
			return { planId: null, isPlanReview: true };
		}
	}

	return { planId: null, isPlanReview: false };
}

export function findLinkedPlanForElicitation(timeline, params, rpcId, message = "") {
	if (!Array.isArray(timeline) || timeline.length === 0) return null;
	const { planId, isPlanReview } = extractExplicitElicitationPlanTarget(params);
	if (!planId && !isPlanReview) return null;

	let linkedPlan = null;
	if (planId) {
		for (let i = timeline.length - 1; i >= 0; i--) {
			const item = timeline[i];
			if (isObject(item) && item.kind === "plan" && (item.id === planId || item.planId === planId || item.requestId === planId)) {
				linkedPlan = item;
				break;
			}
		}
	} else if (isPlanReview) {
		for (let i = timeline.length - 1; i >= 0; i--) {
			const item = timeline[i];
			if (isObject(item) && item.kind === "plan") {
				linkedPlan = item;
				break;
			}
		}
	}

	if (linkedPlan && rpcId !== undefined) {
		linkedPlan.elicitationRequestId = rpcId;
		if (message && !linkedPlan.proposalTitle) {
			linkedPlan.proposalTitle = message;
		}
	}
	return linkedPlan;
}

export function isModeAdvertisedByAgent(rt, mode, fallbackModes = null, fallbackCommands = []) {
	const normalized = typeof mode === "string" ? mode.trim() : "";
	if (!normalized) return false;
	const modesObj = isObject(rt?.modes) ? rt.modes : isObject(fallbackModes) ? fallbackModes : null;
	const availableModes = Array.isArray(modesObj?.availableModes) ? modesObj.availableModes : [];
	const hasExplicitModes = availableModes.length > 0;

	const inAvailableModes = availableModes.some((entry) => {
		if (typeof entry === "string") return entry === normalized;
		if (isObject(entry)) return entry.id === normalized || entry.modeId === normalized || entry.value === normalized;
		return false;
	});
	if (inAvailableModes) return true;

	const modeOption = findConfigOption(rt?.configOptions, "mode");
	if (isObject(modeOption) && Array.isArray(modeOption.options)) {
		const inModeOptions = modeOption.options.some((opt) => isObject(opt) && (opt.value === normalized || opt.id === normalized));
		if (inModeOptions) return true;
	}

	if (normalized === "vibe" || normalized === "goal" || normalized === "loop") {
		const commands = Array.isArray(rt?.availableCommands) && rt.availableCommands.length > 0 ? rt.availableCommands : fallbackCommands;
		if (Array.isArray(commands)) {
			const inCommands = commands.some((cmd) => {
				if (!isObject(cmd) || typeof cmd.name !== "string") return false;
				const clean = cmd.name.replace(/^\//, "");
				return clean === normalized;
			});
			if (inCommands) return true;
		}
		return false;
	}

	if (!hasExplicitModes && (normalized === "default" || normalized === "plan" || normalized === "multitask")) {
		return true;
	}

	return false;
}

export function applyCurrentModeUpdate(rt, currentModeId) {
	if (!isObject(rt) || typeof currentModeId !== "string" || !currentModeId) return;
	rt.modes = { ...(isObject(rt.modes) ? rt.modes : { availableModes: [] }), currentModeId };
	if (currentModeId === "default" || currentModeId === "plan" || currentModeId === "multitask") {
		rt.extendedMode = "default";
	} else {
		rt.extendedMode = currentModeId;
	}
}

export async function transitionSessionMode({
	rt,
	sessionId,
	mode,
	acp,
	ensureAcpSession,
	onConfigOptions,
	fallbackModes = null,
	fallbackCommands = [],
}) {
	const allowed = ["default", "plan", "multitask", "vibe", "goal", "loop"];
	const targetMode = allowed.includes(mode) ? mode : "default";
	if (!isObject(rt) || rt.offline) {
		return { applied: false, reason: "offline" };
	}

	if (typeof ensureAcpSession === "function") {
		await ensureAcpSession(rt);
	}

	const wireSessionId = resolveWireSessionId(rt, sessionId);

	if (targetMode === "vibe" || targetMode === "goal" || targetMode === "loop") {
		if (!isModeAdvertisedByAgent(rt, targetMode, fallbackModes, fallbackCommands)) {
			throw new Error(`Mode "${targetMode}" is not supported over ACP by the agent`);
		}
	}

	let response;
	try {
		response = await acp.request("session/set_mode", { sessionId: wireSessionId, modeId: targetMode }, 60_000);
	} catch (setModeErr) {
		const option = findConfigOption(rt.configOptions, "mode");
		if (!option && (targetMode === "vibe" || targetMode === "goal" || targetMode === "loop")) {
			throw setModeErr;
		}
		try {
			response = await acp.request(
				"session/set_config_option",
				{ sessionId: wireSessionId, configId: option?.id ?? "mode", value: targetMode },
				60_000,
			);
		} catch {
			throw setModeErr;
		}
	}

	if (isObject(response)) {
		if (Array.isArray(response.configOptions)) {
			rt.configOptions = response.configOptions;
			if (typeof onConfigOptions === "function") onConfigOptions(response.configOptions);
		}
		if (isObject(response.modes) && typeof response.modes.currentModeId === "string") {
			applyCurrentModeUpdate(rt, response.modes.currentModeId);
			return { applied: true, currentModeId: response.modes.currentModeId };
		}
		if (typeof response.currentModeId === "string" && response.currentModeId) {
			applyCurrentModeUpdate(rt, response.currentModeId);
			return { applied: true, currentModeId: response.currentModeId };
		}
		const updatedModeOpt = findConfigOption(response.configOptions, "mode");
		if (typeof updatedModeOpt?.currentValue === "string" && updatedModeOpt.currentValue) {
			applyCurrentModeUpdate(rt, updatedModeOpt.currentValue);
			return { applied: true, currentModeId: updatedModeOpt.currentValue };
		}
	}

	return { applied: true, currentModeId: rt.modes?.currentModeId };
}

export async function spawnAndInitializeChild({
	spawnFn,
	rawRequest,
	onExitCleanup,
	initializeParams,
	timeoutMs = 120_000,
}) {
	const proc = spawnFn();
	try {
		const result = await rawRequest("initialize", initializeParams, timeoutMs);
		return { proc, result };
	} catch (err) {
		try {
			if (proc && typeof proc.kill === "function") {
				proc.kill("SIGTERM");
			}
		} catch {
			// ignore kill error
		}
		if (typeof onExitCleanup === "function") {
			onExitCleanup(proc, err);
		}
		throw err;
	}
}

export async function ensureAcpSessionSerialized({
	rt,
	acp,
	resolveCwd,
	applySessionSetup,
	resetTimeline,
	finalizeAllStreaming,
	emitTimelineReset,
	runtimes,
}) {
	if (rt.offline) throw new Error(acp.lastError || "omp acp is not available");
	await acp.ensureReady();
	if (rt.loadPromise) {
		await Promise.resolve(rt.loadPromise).catch(() => {});
	}
	if (rt.acpLoaded && rt.acpGeneration === acp.generation) return;
	if (rt.ensurePromise) return rt.ensurePromise;

	const run = (async () => {
		if (rt.loadPromise) {
			await Promise.resolve(rt.loadPromise).catch(() => {});
		}
		if (rt.acpLoaded && rt.acpGeneration === acp.generation) return;

		const targetSessionId = resolveWireSessionId(rt, rt.sessionId);
		const cwd = typeof resolveCwd === "function" ? resolveCwd(rt.cwd) : rt.cwd;
		const params = { sessionId: targetSessionId, cwd, mcpServers: [] };
		try {
			const res = await acp.request("session/resume", params, 300_000);
			applySessionSetup(rt, res);
		} catch {
			const savedTimeline = Array.isArray(rt.timeline) ? [...rt.timeline] : [];
			resetTimeline(rt);
			rt.replaying = true;
			try {
				const res = await acp.request("session/load", params, 0);
				applySessionSetup(rt, res);
			} catch {
				// Historical Codex thread or external session: preserve its parsed timeline and attach a live omp acp session in its cwd.
				rt.timeline = savedTimeline;
				for (const item of savedTimeline) {
					rt.itemIndex.set(item.id, item);
					if (item.kind === "tool_call") rt.toolItems.set(item.toolCallId, item);
				}
				if (savedTimeline.length > 0) {
					const lines = [];
					for (const item of savedTimeline.slice(-20)) {
						if (item.kind === "user" && item.text) lines.push(`User: ${item.text.slice(0, 1500)}`);
						else if (item.kind === "assistant" && item.text) lines.push(`Assistant: ${item.text.slice(0, 1500)}`);
						else if (item.kind === "tool_call") lines.push(`Tool (${item.name}): ${(item.outputText || item.title || "").slice(0, 600)}`);
					}
					if (lines.length > 0) {
						rt.codexSeedTranscript = `<prior-thread-history>\n${lines.join("\n\n")}\n</prior-thread-history>`;
					}
				}
				const created = await acp.request("session/new", { cwd, mcpServers: [] }, 60_000);
				if (created && typeof created.sessionId === "string") {
					rt.acpSessionId = created.sessionId;
					if (runtimes && typeof runtimes.set === "function") {
						runtimes.set(created.sessionId, rt);
					}
					applySessionSetup(rt, created);
				}
			} finally {
				rt.replaying = false;
				finalizeAllStreaming(rt);
				rt.timelineLoaded = true;
				emitTimelineReset(rt);
			}
		}
		rt.acpLoaded = true;
		rt.acpGeneration = acp.generation;
	})();

	rt.ensurePromise = run.finally(() => {
		if (rt.ensurePromise === run) {
			rt.ensurePromise = null;
		}
	});
	return rt.ensurePromise;
}

export async function dispatchPromptOrSteer({
	rt,
	sessionId,
	mode = "send",
	prompt,
	userItem,
	acp,
	pushItem,
	beginTurn,
	endTurn,
	errorMessage = (err) => (err instanceof Error ? err.message : String(err)),
}) {
	const wireSessionId = resolveWireSessionId(rt, sessionId);
	const running = rt.activeTurns > 0;
	if ((mode === "steer" || mode === "queue") && running) {
		const steeringParams = { sessionId: wireSessionId, prompt };
		if (mode === "queue") steeringParams._meta = { steering: { queue: "followUp" } };
		const res = await Promise.resolve(acp.request("_session/steering", steeringParams, 60_000)).catch(() => null);
		if (isObject(res) && res.outcome === "injected") {
			userItem.steered = true;
			userItem.queue = mode === "queue" ? "followUp" : "steer";
			rt.currentUserId = null;
			pushItem(rt, userItem);
			return { outcome: "injected" };
		}
		if (isObject(res) && res.outcome === "promptRequired") {
			beginTurn(rt, userItem);
			const turn = Promise.resolve(acp.request("session/prompt", { sessionId: wireSessionId, prompt }, 0)).then(
				(promptRes) => {
					const stopReason = isObject(promptRes) && typeof promptRes.stopReason === "string" ? promptRes.stopReason : "end_turn";
					endTurn(rt, stopReason);
					return { stopReason, outcome: "completed" };
				},
				(err) => {
					endTurn(rt, "error", err);
					return { stopReason: "error", outcome: "failed", error: errorMessage(err) };
				},
			);
			return turn;
		}
	}
	beginTurn(rt, userItem);
	const turn = Promise.resolve(acp.request("session/prompt", { sessionId: wireSessionId, prompt }, 0)).then(
		(res) => {
			const stopReason = isObject(res) && typeof res.stopReason === "string" ? res.stopReason : "end_turn";
			endTurn(rt, stopReason);
			return { stopReason, outcome: "completed" };
		},
		(err) => {
			endTurn(rt, "error", err);
			return { stopReason: "error", outcome: "failed", error: errorMessage(err) };
		},
	);
	if (mode === "background") return { outcome: "started" };
	return turn;
}
