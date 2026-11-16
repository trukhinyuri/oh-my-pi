import { type } from "@oh-my-pi/omptype";
import type {
	AgentTool,
	AgentToolContext,
	AgentToolResult,
	AgentToolUpdateCallback,
	ToolTier,
} from "@oh-my-pi/pi-agent-core";

import { escapeXmlText, prompt } from "@oh-my-pi/pi-utils";

import goalDescription from "../../prompts/tools/goal.md" with { type: "text" };
import dropPrompt from "../../prompts/goals/goal-drop.md" with { type: "text" };
import checkApprovalPrompt from "../../prompts/goals/goal-check-approval.md" with { type: "text" };

import type { ToolSession } from "../../tools";

import { ToolError } from "@oh-my-pi/pi-tui/tools/tool-errors";
import { TailBuffer } from "@oh-my-pi/pi-tui/tools/streaming-output";

import { completionBudgetReport, remainingTokens } from "../runtime";
import type { Goal, GoalToolDetails } from "@oh-my-pi/pi-tui/tools/goal";
import { executeBash } from "../../exec/bash-executor";
import { cfgBashGitGuard } from "../../exec/settings";
import { AskTool } from "../../tools/ask";
import { approvalRestrictions, resolveApproval, resolveApprovalFromContext } from "../../tools/approval";
import { BashTool } from "../../tools/bash";
import { findTamperedScripts, findUnfrozenScripts } from "../acceptance";
import { evaluateCompletion, type CompletionGateDeps } from "../completion-gate";
import {
	cfgGoalRequireChecks,
	cfgGoalVerifier,
	cfgGoalVerifierModel,
	cfgGoalUserAcceptance,
	cfgGoalCheckTimeoutSeconds,
} from "../settings";
import { runGoalVerifier } from "../verifier";

const goalSchema = type({
	op: type("'create' | 'get' | 'complete' | 'resume' | 'drop' | 'set_checks'").describe("goal operation"),
	"objective?": type("string").describe("goal objective"),
	"token_budget?": type("number.integer").describe("token budget"),
	"checks?": type("string[]").describe("acceptance commands"),
	"evidence?": type("string").describe("proof for every success criterion"),
	"reason?": type("string").describe("reason to drop the goal"),
});

export type GoalToolInput = typeof goalSchema.infer;

export interface GoalToolResponse {
	goal: Goal | null;
	remainingTokens: number | null;
	completionBudgetReport: string | null;
}

export function buildGoalToolResponse(
	goal: Goal | null | undefined,
	options?: { includeCompletionReport?: boolean },
): GoalToolResponse {
	const resolvedGoal = goal ?? null;
	return {
		goal: resolvedGoal,
		remainingTokens: remainingTokens(resolvedGoal),
		completionBudgetReport:
			options?.includeCompletionReport && resolvedGoal?.status === "complete"
				? completionBudgetReport(resolvedGoal)
				: null,
	};
}

function validateCreateParams(params: GoalToolInput): { objective: string; tokenBudget?: number } {
	const objective = params.objective?.trim();
	if (!objective) {
		throw new ToolError("objective is required when op=create");
	}
	const tokenBudget = params.token_budget;
	if (tokenBudget !== undefined && (!Number.isInteger(tokenBudget) || tokenBudget <= 0)) {
		throw new ToolError("token_budget must be a positive integer when provided");
	}
	return { objective, tokenBudget };
}

/** Field names of the goal gate's ask form. */
const GATE_DECISION = "decision";
const GATE_FEEDBACK = "feedback";

/**
 * The ask form for a goal gate decision: the gate's text (paragraphs, lines kept), an Accept/Reject dropdown
 * opening on Reject (so a deadline never accepts), and an optional feedback note that turns any answer into a
 * rejection. A dropdown has no free-text "Other" answer, so typed text can never pass for the Accept choice.
 * The text is escaped once more for HTML: the user sees it exactly as the gate wrote it.
 */
function goalGateForm(question: string, accept: string, reject: string): string {
	const paragraphs = question
		.trim()
		.split(/\n\s*\n/)
		.map(paragraph => `<p>${paragraph.split("\n").map(escapeXmlText).join("<br>")}</p>`);
	return [
		"<form>",
		...paragraphs,
		`<label>Decision <select name="${GATE_DECISION}">`,
		`<option value="accept">${escapeXmlText(accept)}</option>`,
		`<option value="reject" selected>${escapeXmlText(reject)}</option>`,
		"</select></label>",
		`<label>Feedback (optional; any text rejects) <textarea name="${GATE_FEEDBACK}"></textarea></label>`,
		"</form>",
	].join("\n");
}

export class GoalTool implements AgentTool<typeof goalSchema, GoalToolDetails> {
	readonly name = "goal";
	/**
	 * `get` reads session state. `set_checks` registers shell commands and `complete` runs them, so both are
	 * `exec`: approval modes that gate the bash tool must also gate commands that reach the shell through the
	 * goal gate. The remaining ops only change session state.
	 */
	readonly approval = (args: unknown): ToolTier => {
		const op = args !== null && typeof args === "object" && "op" in args ? args.op : undefined;
		if (op === "get") return "read";
		return op === "set_checks" || op === "complete" ? "exec" : "write";
	};
	readonly formatApprovalDetails = (args: unknown): string[] => {
		const input = args as Partial<GoalToolInput> | null;
		const checks =
			input?.op === "set_checks"
				? input.checks
				: input?.op === "complete"
					? this.#session.getGoalModeState?.()?.goal.acceptance?.checks
					: undefined;
		return checks?.map(command => `Command: ${command}`) ?? [];
	};
	readonly label = "Goal";
	readonly description = prompt.render(goalDescription);
	readonly parameters = goalSchema;
	readonly strict = true;
	readonly intent = "omit" as const;
	readonly #session: ToolSession;
	readonly #deps: Partial<CompletionGateDeps>;

	constructor(session: ToolSession, options: Partial<CompletionGateDeps> = {}) {
		this.#session = session;
		this.#deps = options;
	}

	async execute(
		toolCallId: string,
		params: GoalToolInput,
		signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<GoalToolDetails>,
		context?: AgentToolContext,
	): Promise<AgentToolResult<GoalToolDetails>> {
		const runtime = this.#session.getGoalRuntime?.();
		if (!runtime) {
			throw new ToolError("Goal mode is not active.");
		}

		const resolveCheckApproval = (command: string) => {
			const settings = context?.settings ?? this.#session.settings;
			const { approvalMode, userPolicies } = resolveApprovalFromContext({ ...context, settings });
			return resolveApproval(
				new BashTool(this.#session),
				{ command },
				approvalMode,
				userPolicies,
				undefined,
				approvalRestrictions(settings, this.#session.cwd),
			);
		};
		let response: GoalToolResponse;
		if (params.op === "create") {
			const created = await runtime.createGoal(validateCreateParams(params));
			response = buildGoalToolResponse(created.goal);
		} else if (params.op === "get") {
			const state = this.#session.getGoalModeState?.();
			response = buildGoalToolResponse(state?.goal ?? null);
		} else if (params.op === "resume") {
			const resumed = await runtime.resumeGoal();
			response = buildGoalToolResponse(resumed.goal);
		} else if (params.op === "set_checks") {
			try {
				for (const command of params.checks ?? []) {
					const approval = resolveCheckApproval(command);
					if (approval.policy === "deny")
						throw new ToolError(
							`Acceptance check denied: ${command}: ${approval.reason ?? "bash denied by user policy"}`,
						);
				}
				await runtime.setAcceptanceChecks(params.checks ?? [], "agent");
			} catch (error) {
				throw new ToolError(String(error));
			}
			response = buildGoalToolResponse(this.#session.getGoalModeState?.()?.goal);
		} else if (params.op === "drop") {
			if (!context?.hasUI || !context.ui) throw new ToolError("Only the user can drop a goal: /goal drop");
			const goal = this.#session.getGoalModeState?.()?.goal;
			if (!goal) throw new ToolError("No active goal.");
			const approved = await this.#ask(
				toolCallId,
				prompt.render(dropPrompt, {
					objective: escapeXmlText(goal.objective),
					reason: escapeXmlText(params.reason ?? "not provided"),
				}),
				"Drop goal",
				"Keep goal",
				signal,
				context,
			);
			if (approved.decision !== "accepted") throw new ToolError("The user kept the goal.");
			if (this.#session.getGoalModeState?.()?.goal.id !== goal.id)
				throw new ToolError("goal changed during verification");
			const dropped = await runtime.dropGoal();
			response = buildGoalToolResponse(dropped ?? null);
		} else {
			const goal = this.#session.getGoalModeState?.()?.goal;
			if (!goal) throw new ToolError("No active goal.");
			const releaseAttempt = runtime.beginCompletionAttempt(goal.id);
			try {
				const deps: CompletionGateDeps = {
					now: () => Date.now(),
					findTamperedScripts: acceptance => findTamperedScripts(acceptance, this.#session.cwd),
					findUnfrozenScripts: acceptance => findUnfrozenScripts(acceptance, this.#session.cwd),
					runVerifier: (input, verifierSignal) =>
						runGoalVerifier(
							this.#session,
							cfgGoalVerifierModel.get(this.#session.settings),
							input,
							verifierSignal,
						),
					askAcceptance: (summary, askSignal) =>
						this.#ask(toolCallId, summary, "Accept", "Reject", askSignal, context),
					hasUser: () => Boolean(context?.hasUI && context.ui),
					...this.#deps,
					runCheck: async (command, timeoutMs, checkSignal) => {
						const start = Date.now();
						checkSignal?.throwIfAborted();
						const approval = resolveCheckApproval(command);
						let refusal: string | undefined;
						if (approval.policy === "deny") refusal = approval.reason ?? "bash denied by user policy";
						else if (approval.policy === "prompt" && approval.source !== "mode") {
							const reason = approval.reason ?? "bash requires explicit user approval";
							const answer = await this.#ask(
								toolCallId,
								prompt.render(checkApprovalPrompt, {
									command: escapeXmlText(command),
									reason: escapeXmlText(reason),
								}),
								"Accept",
								"Reject",
								checkSignal,
								context,
							);
							checkSignal?.throwIfAborted();
							if (answer.decision !== "accepted")
								refusal = `${reason}; explicit approval not received (${answer.decision})`;
						}
						if (refusal)
							return {
								command,
								exitCode: null,
								timedOut: false,
								durationMs: Date.now() - start,
								outputTail: refusal.slice(-4000),
							};
						if (this.#deps.runCheck) return this.#deps.runCheck(command, timeoutMs, checkSignal);
						const tail = new TailBuffer(3999);
						let outputBytes = 0;
						try {
							const result = await executeBash(command, {
								cwd: this.#session.cwd,
								timeout: timeoutMs,
								signal: checkSignal,
								gitGuard: cfgBashGitGuard.get(this.#session.settings),
								onChunk: chunk => {
									outputBytes += Buffer.byteLength(chunk);
									tail.append(chunk);
								},
							});
							return {
								command,
								exitCode: result.cancelled ? null : (result.exitCode ?? null),
								timedOut: result.timedOut ?? false,
								durationMs: Date.now() - start,
								outputTail: `${outputBytes > tail.bytes() ? "…" : ""}${tail.text()}`,
							};
						} catch (error) {
							return {
								command,
								exitCode: null,
								timedOut: false,
								durationMs: Date.now() - start,
								outputTail: String(error).slice(-4000),
							};
						}
					},
				};
				const attempt = await evaluateCompletion(
					goal,
					params.evidence ?? "",
					{
						requireChecks: cfgGoalRequireChecks.get(this.#session.settings),
						verifier: cfgGoalVerifier.get(this.#session.settings),
						userAcceptance: cfgGoalUserAcceptance.get(this.#session.settings),
						checkTimeoutMs: cfgGoalCheckTimeoutSeconds.get(this.#session.settings) * 1000,
					},
					deps,
					signal,
				);
				signal?.throwIfAborted();
				if (attempt.outcome !== "complete") {
					await runtime.recordCompletionAttempt(attempt, goal.id);
					throw new ToolError(attempt.reason ?? "Goal completion refused.");
				}
				const completed = await runtime.completeGoalFromTool(attempt, goal.id, signal);
				response = buildGoalToolResponse(completed, { includeCompletionReport: true });
			} finally {
				releaseAttempt();
			}
		}
		let text: string;
		if (response.goal) {
			text = `Goal: ${response.goal.objective}\nStatus: ${response.goal.status}\nTokens: ${response.goal.tokensUsed} used`;
			if (response.goal.tokenBudget !== undefined) {
				text += ` / ${response.goal.tokenBudget} budget`;
			}
			if (response.remainingTokens !== null) {
				text += `\nRemaining tokens: ${response.remainingTokens}`;
			}
			if (response.completionBudgetReport) {
				text += `\n\n${response.completionBudgetReport}`;
			}
			if (response.goal.lastCompletionAttempt?.outcome === "complete") {
				const attempt = response.goal.lastCompletionAttempt;
				text += `\nGate: checks ${attempt.checks.length}/${attempt.checks.length} passed · verifier ${attempt.verifier?.verdict ?? "off"}${attempt.verifier?.model ? ` (${attempt.verifier.model})` : ""} · acceptance ${attempt.acceptance ?? "off"}`;
			}
		} else {
			text = "No active goal.";
		}
		return {
			content: [{ type: "text", text }],
			details: {
				op: params.op,
				goal: response.goal,
				remainingTokens: response.remainingTokens,
				completionBudgetReport: response.completionBudgetReport,
			},
		};
	}
	async #ask(
		toolCallId: string,
		question: string,
		accept: string,
		reject: string,
		signal?: AbortSignal,
		context?: AgentToolContext,
	): Promise<{ decision: "accepted" | "rejected" | "no-ui"; feedback?: string }> {
		if (!context?.hasUI || !context.ui) return { decision: "no-ui" };
		try {
			const result = await new AskTool(this.#session).execute(
				toolCallId,
				{ html: goalGateForm(question, accept, reject) },
				signal,
				undefined,
				context,
			);
			const details = result.details;
			if (!details) return { decision: "rejected", feedback: "No explicit answer received." };
			if (details.navigation === "back") return { decision: "rejected", feedback: "The user went back." };
			if (details.navigation === "defer")
				return { decision: "rejected", feedback: "The user deferred the decision." };
			const choice = details.answers?.find(answer => answer.name === GATE_DECISION)?.answer;
			const feedback = details.answers?.find(answer => answer.name === GATE_FEEDBACK)?.answer.trim() || undefined;
			const notes =
				details.notes
					?.map(note => note.text.trim())
					.filter(Boolean)
					.join("; ") || undefined;
			// Only the Accept choice itself, before any deadline and without a rejection note, accepts.
			if (!signal?.aborted && !details.timedOut && feedback === undefined && choice === accept)
				return { decision: "accepted" };
			return { decision: "rejected", feedback: feedback ?? notes ?? choice };
		} catch (error) {
			return { decision: "rejected", feedback: String(error) };
		}
	}
}
