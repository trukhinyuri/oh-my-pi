import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { stableStringifyJson } from "@oh-my-pi/pi-utils";
import { type Goal } from "@oh-my-pi/pi-tui/tools/goal";
import type { UsageStatistics } from "../session/session-entries";
import { acceptanceDigest, validateChecks } from "./acceptance";
import { isPassingAttempt } from "./completion-gate";

export interface GoalModeState {
	enabled: boolean;
	mode: "active" | "exiting";
	reason?: "completed";
	goal: Goal;
}

export type GoalRuntimeEvent =
	| { type: "goal_updated"; goal: Goal | null; state?: GoalModeState }
	| { type: "goal_continuation_requested"; prompt: string };

export type GoalTokenUsage = Pick<UsageStatistics, "input" | "output" | "cacheRead" | "cacheWrite">;

export type GoalBudgetSteering = "allowed" | "suppressed";
export type GoalTerminalMetricEmission = "emit" | "suppress";

function restoreAcceptance(value: unknown): Goal["acceptance"] {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const a = value as Record<string, unknown>;
	if (
		!Array.isArray(a.checks) ||
		!a.checks.every(x => typeof x === "string") ||
		(a.source !== "agent" && a.source !== "user" && a.source !== "objective") ||
		typeof a.frozenAt !== "number" ||
		!Number.isFinite(a.frozenAt) ||
		!a.scriptHashes ||
		typeof a.scriptHashes !== "object" ||
		Array.isArray(a.scriptHashes) ||
		!Object.values(a.scriptHashes).every(x => typeof x === "string" && /^[a-f0-9]{64}$/.test(x))
	)
		return undefined;
	try {
		validateChecks(a.checks);
	} catch {
		return undefined;
	}
	return {
		checks: [...a.checks],
		source: a.source,
		frozenAt: a.frozenAt,
		scriptHashes: { ...(a.scriptHashes as Record<string, string>) },
	};
}

function restoreAttempt(value: unknown): Goal["lastCompletionAttempt"] {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const a = value as Record<string, unknown>;
	const stages = ["evidence", "no-checks", "tampered", "checks", "verifier", "acceptance", "changed"];
	if (
		typeof a.at !== "number" ||
		!Number.isFinite(a.at) ||
		(a.outcome !== "complete" && a.outcome !== "refused") ||
		(a.refusedAt !== undefined && (typeof a.refusedAt !== "string" || !stages.includes(a.refusedAt))) ||
		(a.reason !== undefined && typeof a.reason !== "string") ||
		(a.acceptanceDigest !== undefined &&
			(typeof a.acceptanceDigest !== "string" || !/^(?:none|[a-f0-9]{64})$/.test(a.acceptanceDigest))) ||
		(a.goalRevision !== undefined &&
			(typeof a.goalRevision !== "number" || !Number.isSafeInteger(a.goalRevision) || a.goalRevision < 0)) ||
		!Array.isArray(a.checks)
	)
		return undefined;
	for (const check of a.checks) {
		if (
			!check ||
			typeof check !== "object" ||
			typeof check.command !== "string" ||
			(check.exitCode !== null && (typeof check.exitCode !== "number" || !Number.isInteger(check.exitCode))) ||
			typeof check.timedOut !== "boolean" ||
			typeof check.durationMs !== "number" ||
			!Number.isFinite(check.durationMs) ||
			check.durationMs < 0 ||
			typeof check.outputTail !== "string" ||
			check.outputTail.length > 4000
		)
			return undefined;
	}
	if (
		a.acceptance !== undefined &&
		(typeof a.acceptance !== "string" || !["accepted", "rejected", "off", "no-ui"].includes(a.acceptance))
	)
		return undefined;
	if (a.verifier !== undefined) {
		if (!a.verifier || typeof a.verifier !== "object" || Array.isArray(a.verifier)) return undefined;
		const v = a.verifier as Record<string, unknown>;
		if (
			typeof v.verdict !== "string" ||
			!["pass", "fail", "error", "off"].includes(v.verdict) ||
			(v.model !== undefined && typeof v.model !== "string") ||
			(v.summary !== undefined && typeof v.summary !== "string") ||
			(v.unmet !== undefined && (!Array.isArray(v.unmet) || !v.unmet.every(x => typeof x === "string"))) ||
			(v.inadequateChecks !== undefined &&
				(!Array.isArray(v.inadequateChecks) || !v.inadequateChecks.every(x => typeof x === "string")))
		)
			return undefined;
	}
	if (a.settings !== undefined) {
		if (!a.settings || typeof a.settings !== "object" || Array.isArray(a.settings)) return undefined;
		const settings = a.settings as Record<string, unknown>;
		if (
			typeof settings.requireChecks !== "boolean" ||
			(settings.verifier !== "off" && settings.verifier !== "required") ||
			!["off", "always", "interactive"].includes(String(settings.userAcceptance))
		)
			return undefined;
	}
	return {
		...structuredClone(a),
		acceptanceDigest: a.acceptanceDigest ?? "none",
		goalRevision: a.goalRevision ?? 0,
	} as Goal["lastCompletionAttempt"];
}

/** Rebuild a persisted goal from `mode_change` data; undefined when the record is malformed. */
export function goalFromModeData(modeData: Record<string, unknown> | undefined): Goal | undefined {
	const goal = modeData?.goal;
	if (!goal || typeof goal !== "object") return undefined;
	const value = goal as Record<string, unknown>;
	if (
		typeof value.id !== "string" ||
		typeof value.objective !== "string" ||
		typeof value.status !== "string" ||
		typeof value.tokensUsed !== "number" ||
		typeof value.timeUsedSeconds !== "number" ||
		typeof value.createdAt !== "number" ||
		typeof value.updatedAt !== "number"
	) {
		return undefined;
	}
	const restored: Goal = {
		id: value.id,
		objective: value.objective,
		status: value.status as Goal["status"],
		revision:
			typeof value.revision === "number" && Number.isSafeInteger(value.revision) && value.revision >= 0
				? value.revision
				: 0,
		tokenBudget: typeof value.tokenBudget === "number" ? value.tokenBudget : undefined,
		tokensUsed: value.tokensUsed,
		timeUsedSeconds: value.timeUsedSeconds,
		createdAt: value.createdAt,
		acceptance: restoreAcceptance(value.acceptance),
		lastCompletionAttempt: restoreAttempt(value.lastCompletionAttempt),
		updatedAt: value.updatedAt,
	};
	if (
		restored.status === "complete" &&
		(!isPassingAttempt(restored.lastCompletionAttempt, restored.acceptance) ||
			restored.lastCompletionAttempt?.acceptanceDigest !== acceptanceDigest(restored.acceptance) ||
			restored.lastCompletionAttempt?.goalRevision !== restored.revision)
	) {
		restored.status = "paused";
		restored.lastCompletionAttempt = {
			...restored.lastCompletionAttempt,
			at: restored.lastCompletionAttempt?.at ?? restored.updatedAt,
			checks: restored.lastCompletionAttempt?.checks ?? [],
			acceptanceDigest: acceptanceDigest(restored.acceptance),
			goalRevision: restored.revision ?? 0,
			outcome: "refused",
			refusedAt: "changed",
			reason: "restored completion was not verified",
		};
	}
	return restored;
}

/**
 * Digest of a turn's tool calls and results. Two continuation turns with the same
 * (or empty) activity made no progress, so automatic continuation stops.
 */
export function goalContinuationActivity(messages: readonly AgentMessage[]): string {
	const digests: string[] = [];
	const record = (value: unknown): void => {
		const serialized = stableStringifyJson(value);
		digests.push(`${serialized.length}:${Bun.hash(serialized).toString(16)}`);
	};
	for (const message of messages) {
		if (message.role === "assistant") {
			for (const block of message.content) {
				if (block.type === "toolCall") record(["call", block.name, block.arguments]);
			}
		} else if (message.role === "toolResult") {
			record(["result", message.toolName, message.content, message.isError === true]);
		}
	}
	return digests.join(":");
}
