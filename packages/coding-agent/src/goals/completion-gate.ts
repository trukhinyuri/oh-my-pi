import type {
	Goal,
	GoalAcceptance,
	GoalCheckResult,
	GoalCompletionAttempt,
	GoalCompletionSettings,
	GoalGateStage,
} from "@oh-my-pi/pi-tui/tools/goal";
import { escapeXmlText, prompt } from "@oh-my-pi/pi-utils";
import acceptancePrompt from "../prompts/goals/goal-acceptance.md" with { type: "text" };
import { acceptanceDigest } from "./acceptance";

const authorizedAttempts = new WeakMap<GoalCompletionAttempt, { goalId: string }>();

export function consumeGateAuthorization(attempt: GoalCompletionAttempt, goalId: string): boolean {
	if (authorizedAttempts.get(attempt)?.goalId !== goalId) return false;
	authorizedAttempts.delete(attempt);
	return true;
}

/** Also used for persisted records, where in-process gate authorization cannot survive. */
export function isPassingAttempt(
	attempt: GoalCompletionAttempt | undefined,
	acceptance: GoalAcceptance | undefined,
	settings: GoalCompletionSettings | undefined = attempt?.settings,
): boolean {
	if (!attempt || !settings || attempt.outcome !== "complete" || attempt.refusedAt !== undefined) return false;
	const commands = acceptance?.checks ?? [];
	if (
		attempt.checks.length !== commands.length ||
		attempt.checks.some((check, index) => check.command !== commands[index])
	)
		return false;
	if (settings.requireChecks && attempt.checks.length === 0) return false;
	if (attempt.checks.some(check => check.exitCode !== 0 || check.timedOut)) return false;
	const verifier = attempt.verifier;
	if (
		!verifier ||
		verifier.unmet?.length ||
		verifier.inadequateChecks?.length ||
		(verifier.verdict !== "pass" &&
			!(verifier.verdict === "off" && settings.verifier === "off" && attempt.settings?.verifier === "off"))
	)
		return false;
	return (
		attempt.acceptance === "accepted" ||
		(attempt.acceptance === "off" && settings.userAcceptance === "off") ||
		(attempt.acceptance === "no-ui" &&
			settings.userAcceptance === "interactive" &&
			isHumanDefined(acceptance, attempt.unfrozenScripts))
	);
}

/**
 * Without a user present, only a bar a human set can stand in for acceptance: checks from the objective's
 * ```acceptance block or set by the user (`/goal checks`, RPC `set_checks`), with all resolved scripts frozen.
 * Agent-written checks or scripts written after freezing are still models judging their own work.
 */
function isHumanDefined(acceptance: GoalAcceptance | undefined, unfrozenScripts: string[] | undefined): boolean {
	return (
		(acceptance?.source === "objective" || acceptance?.source === "user") &&
		Array.isArray(unfrozenScripts) &&
		unfrozenScripts.length === 0
	);
}

const NO_UI_FOR_ALWAYS = "User acceptance requires a UI; retry in an interactive session.";
const NO_UI_FOR_AGENT_CHECKS =
	"No user is present to accept, and the acceptance checks were written by the agent (or there are none). Without a user, a goal completes only against checks a human set: an ```acceptance block in the objective, or checks the user sets with /goal checks or RPC set_checks. Stop and report; the user decides.";

function noUiForChecks(acceptance: GoalAcceptance | undefined, unfrozenScripts: string[]): string {
	return (acceptance?.source === "objective" || acceptance?.source === "user") && unfrozenScripts.length
		? `No user is present to accept, and these scripts did not exist when the checks were frozen: ${unfrozenScripts.join(", ")}. Whoever wrote them defines what passes, so these are not human-set checks. Write scripts before setting the checks, or have the user review them and run /goal checks refreeze (RPC refreeze_checks). Stop and report; the user decides.`
		: NO_UI_FOR_AGENT_CHECKS;
}

export interface GoalVerifierInput {
	goal: Goal;
	evidence: string;
	checks: GoalCheckResult[];
}
export interface GoalVerifierResult {
	verdict: "pass" | "fail" | "error";
	model?: string;
	summary?: string;
	unmet?: string[];
	inadequateChecks?: string[];
}
export interface CompletionGateSettings extends GoalCompletionSettings {
	checkTimeoutMs: number;
}
export interface CompletionGateDeps {
	runCheck(command: string, timeoutMs: number, signal?: AbortSignal): Promise<GoalCheckResult>;
	runVerifier(input: GoalVerifierInput, signal?: AbortSignal): Promise<GoalVerifierResult>;
	askAcceptance(
		summary: string,
		signal?: AbortSignal,
	): Promise<{ decision: "accepted" | "rejected" | "no-ui"; feedback?: string }>;
	findTamperedScripts(acceptance: GoalAcceptance): Promise<string[]>;
	findUnfrozenScripts(acceptance: GoalAcceptance): string[];
	/** Whether a user can answer the acceptance prompt in this session (a UI is attached). */
	hasUser(): boolean;
	now(): number;
}

export async function evaluateCompletion(
	goal: Goal,
	evidence: string,
	settings: CompletionGateSettings,
	deps: CompletionGateDeps,
	signal?: AbortSignal,
): Promise<GoalCompletionAttempt> {
	signal?.throwIfAborted();
	goal = structuredClone(goal);
	settings = { ...settings };
	const attempt: GoalCompletionAttempt = {
		at: deps.now(),
		outcome: "refused",
		checks: [],
		acceptanceDigest: acceptanceDigest(goal.acceptance),
		goalRevision: goal.revision ?? 0,
		settings: {
			requireChecks: settings.requireChecks,
			verifier: settings.verifier,
			userAcceptance: settings.userAcceptance,
		},
	};
	const refuse = (stage: GoalGateStage, reason: string): GoalCompletionAttempt => {
		attempt.refusedAt = stage;
		attempt.reason = `${stage}: ${reason} The agent cannot lower the bar.`;
		return attempt;
	};
	if (!evidence.trim())
		return refuse(
			"evidence",
			"complete needs `evidence`: map every success criterion of the objective to its proof.",
		);
	if (settings.requireChecks && !goal.acceptance?.checks.length)
		return refuse(
			"no-checks",
			'Register commands that exit 0 only when the objective is met using goal({op:"set_checks", checks:[...]}); they freeze once set.',
		);
	attempt.unfrozenScripts = goal.acceptance ? deps.findUnfrozenScripts(goal.acceptance) : [];
	// Without a user the acceptance outcome is already decided; settle it before running checks or the verifier.
	if (settings.userAcceptance !== "off" && !deps.hasUser()) {
		if (settings.userAcceptance === "always") {
			attempt.acceptance = "no-ui";
			return refuse("acceptance", NO_UI_FOR_ALWAYS);
		}
		if (!isHumanDefined(goal.acceptance, attempt.unfrozenScripts)) {
			attempt.acceptance = "no-ui";
			return refuse("acceptance", noUiForChecks(goal.acceptance, attempt.unfrozenScripts));
		}
	}
	if (goal.acceptance) {
		for (const command of goal.acceptance.checks) {
			const before = await deps.findTamperedScripts(goal.acceptance);
			signal?.throwIfAborted();
			const result: GoalCheckResult = before.length
				? { command, exitCode: null, timedOut: false, durationMs: 0, outputTail: "" }
				: await deps.runCheck(command, settings.checkTimeoutMs, signal);
			signal?.throwIfAborted();
			const after = await deps.findTamperedScripts(goal.acceptance);
			signal?.throwIfAborted();
			const changed = [...new Set([...before, ...after])];
			if (changed.length) {
				result.exitCode = null;
				result.outputTail = `Changed scripts: ${changed.join(", ")}`.slice(0, 4000);
				attempt.checks.push(result);
				return refuse("tampered", `${result.outputTail}; only the user can refreeze: /goal checks refreeze.`);
			}
			attempt.checks.push(result);
		}
		const failures = attempt.checks.filter(check => check.exitCode !== 0 || check.timedOut);
		if (failures.length)
			return refuse(
				"checks",
				`Fix the work and rerun: ${failures.map(check => `${check.command} (exit ${check.exitCode}, timeout ${check.timedOut}): ${check.outputTail}`).join("\n")}`,
			);
		// A script can appear while the checks run (a parallel tool call writing it); what actually ran counts.
		attempt.unfrozenScripts = [
			...new Set([...attempt.unfrozenScripts, ...deps.findUnfrozenScripts(goal.acceptance)]),
		];
		if (
			settings.userAcceptance !== "off" &&
			!deps.hasUser() &&
			!isHumanDefined(goal.acceptance, attempt.unfrozenScripts)
		) {
			attempt.acceptance = "no-ui";
			return refuse("acceptance", noUiForChecks(goal.acceptance, attempt.unfrozenScripts));
		}
	}
	if (settings.verifier === "required") {
		try {
			attempt.verifier = await deps.runVerifier({ goal, evidence, checks: attempt.checks }, signal);
		} catch (error) {
			attempt.verifier = { verdict: "error", summary: String(error) };
		}
		signal?.throwIfAborted();
		const result = attempt.verifier;
		if (result.verdict !== "pass" || result.unmet?.length || result.inadequateChecks?.length)
			return refuse(
				"verifier",
				`Fix the work and provide direct proof: ${result.summary ?? result.verdict}; unmet: ${(result.unmet ?? []).join(", ")}; inadequate checks: ${(result.inadequateChecks ?? []).join(", ")}.`,
			);
	} else attempt.verifier = { verdict: "off" };
	if (settings.userAcceptance === "off") attempt.acceptance = "off";
	else {
		const summary = prompt.render(acceptancePrompt, {
			checkCount: attempt.checks.length,
			checks: attempt.checks.map(check => ({
				...check,
				command: escapeXmlText(check.command),
				outputTail: escapeXmlText(check.outputTail),
			})),
			verifier: {
				...attempt.verifier,
				model: escapeXmlText(attempt.verifier?.model ?? ""),
				summary: escapeXmlText(attempt.verifier?.summary ?? ""),
			},
			evidence: escapeXmlText(evidence),
			unfrozenScripts: attempt.unfrozenScripts.map(file => escapeXmlText(file)),
		});
		const answer = await deps.askAcceptance(summary, signal);
		signal?.throwIfAborted();
		attempt.acceptance = answer.decision;
		if (answer.decision === "rejected")
			return refuse(
				"acceptance",
				`User rejected completion. Address feedback: ${answer.feedback ?? "no feedback"}.`,
			);
		if (answer.decision === "no-ui" && settings.userAcceptance === "always")
			return refuse("acceptance", NO_UI_FOR_ALWAYS);
		if (answer.decision === "no-ui" && !isHumanDefined(goal.acceptance, attempt.unfrozenScripts))
			return refuse("acceptance", noUiForChecks(goal.acceptance, attempt.unfrozenScripts));
	}
	signal?.throwIfAborted();
	attempt.outcome = "complete";
	// Authorization belongs to these exact results and contract, not a mutable bearer token.
	for (const check of attempt.checks) Object.freeze(check);
	Object.freeze(attempt.checks);
	Object.freeze(attempt.unfrozenScripts);
	if (attempt.verifier) {
		Object.freeze(attempt.verifier.unmet);
		Object.freeze(attempt.verifier.inadequateChecks);
		Object.freeze(attempt.verifier);
	}
	Object.freeze(attempt.settings);
	Object.freeze(attempt);
	authorizedAttempts.set(attempt, { goalId: goal.id });
	return attempt;
}
