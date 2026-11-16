/**
 * Built-in `operator_guard` tool (`HIDDEN_TOOLS.operator_guard`, activated
 * automatically as `essential` whenever `operatorGuard.mode !== "off"`).
 *
 * Operations:
 * - `intake`: submit structured understanding, assumptions, risks, acceptance
 *   checks, goal alignment (with mandatory `draftCriteria` when missing), and
 *   2–4 options including `as_requested` and `better_alternative` + `recommended`.
 * - `confirm_action`: untimed confirmation card for an exact irreversible/external command.
 * - `diagnose`: record root-cause evidence after a 2-failure step lock.
 * - `research_plan`: pre-register search budget and mandatory anchor works.
 * - `verify_evidence`: run the independent evidence-table critic on demand.
 * - `status`: inspect current Operator Guard state for this session.
 */
import { type as arkType } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import { ToolError } from "@oh-my-pi/pi-tui/tools/tool-errors";
import type { ToolSession } from "../tools";
import { runEvidenceTableCritic } from "./critic";
import type { IntakeGoalAlignment, IntakeOption, IntakePremiseCheck, OperatorTriageTier } from "./runtime";

const intakeGoalSchema = arkType({
	goalRef: "string",
	status: "'aligned' | 'conflict' | 'missing_criteria'",
	"draftCriteria?": "string",
});

const intakeOptionSchema = arkType({
	label: "string",
	description: "string",
	kind: "'as_requested' | 'better_alternative' | 'abort'",
});

const intakePremiseCheckSchema = arkType({
	status: "'sound' | 'challenged'",
	"contradiction?": "string",
	"evidenceLocator?": "string",
	"outcomeA?": "string",
	"outcomeB?": "string",
});

export const operatorGuardSchema = arkType({
	op: "'intake' | 'confirm_action' | 'diagnose' | 'research_plan' | 'verify_evidence' | 'status' | 'discuss'",
	"understanding?": "string",
	"assumptions?": "string[]",
	"risks?": "string[]",
	"acceptanceChecks?": "string[]",
	"goalAlignment?": intakeGoalSchema,
	"triageTier?": "'T0' | 'T1' | 'T2'",
	"premiseCheck?": intakePremiseCheckSchema,
	"options?": intakeOptionSchema.array(),
	"recommended?": "number",
	"targetTool?": "string",
	"exactAction?": "string",
	"summary?": "string",
	"stepKey?": "string",
	"rootCause?": "string",
	"evidenceLocator?": "string",
	"nextApproach?": "string",
	"budgetSearches?": "number",
	"anchorWorks?": "string[]",
	"tablesMarkdown?": "string",
	"active?": "boolean",
	"topic?": "string",
});

export type OperatorGuardToolInput = typeof operatorGuardSchema.infer;

export interface OperatorGuardToolDetails {
	readonly op: OperatorGuardToolInput["op"];
	readonly cleared?: boolean;
	readonly timedOut?: boolean;
	readonly selectedOption?: string;
	readonly approved?: boolean;
	readonly unlocked?: string[];
	readonly saturated?: boolean;
	readonly verdict?: string;
	readonly triageTier?: OperatorTriageTier;
	readonly discussActive?: boolean;
}

const OPERATOR_GUARD_DESCRIPTION = [
	"Core Operator Guard state machine for request verification, irreversible-action confirmation, anti-loop diagnosis, and research saturation.",
	'- `op: "intake"`: REQUIRED before the first write/exec tool call after an operator message when `operatorGuard.mode` is `card` or `block` (unless `triageTier === "T0"`). Gather facts with read-only tools first (never budgeted; diagnostic `bash`/`eval` share the recon budget, default 45s), then pass `understanding`, `assumptions`, `risks`, non-empty `acceptanceChecks` (prefix shell commands with `cmd:` to bind to GoalRuntime), `goalAlignment` (`{ goalRef, status, draftCriteria? }` — `draftCriteria` is mandatory when `status === "missing_criteria"`), optional `premiseCheck` (`{ status: "sound" | "challenged", contradiction?, evidenceLocator?, outcomeA?, outcomeB? }` — all 4 fields required when `status === "challenged"`), `options` (2–4 choices including both `kind: "as_requested"` and `kind: "better_alternative"`), and 0-based `recommended`.',
	'- `op: "confirm_action"`: untimed confirmation card with exact command/target (`targetTool`, `exactAction`, `summary`) before an irreversible or external action.',
	'- `op: "diagnose"`: unlock a step after 2 consecutive failures (`stepKey`, `rootCause`, `evidenceLocator`, `nextApproach`) after inspecting state with a read-only tool.',
	'- `op: "research_plan"`: register `budgetSearches` and mandatory `anchorWorks` before broad `web_search` sweeps.',
	'- `op: "verify_evidence"`: run the independent read-only critic on `tablesMarkdown`.',
	'- `op: "discuss"`: toggle or enable interactive co-design mode (`active?`, `topic?`).',
	'- `op: "status"`: read current intake, triageTier, discussActive, reconRemainingSeconds, step-lock, and research-saturation state.',
].join("\n");

export class OperatorGuardTool implements AgentTool<typeof operatorGuardSchema, OperatorGuardToolDetails> {
	readonly name = "operator_guard";
	readonly label = "Operator Guard";
	readonly summary = "Verify operator intent, confirm irreversible actions, and track epistemic/stopping gates";
	readonly description = OPERATOR_GUARD_DESCRIPTION;
	readonly parameters = operatorGuardSchema;
	readonly approval = "read" as const;
	readonly concurrency = "exclusive" as const;
	readonly loadMode = "essential" as const;
	readonly strict = true;

	constructor(private readonly session: ToolSession) {}

	async execute(
		toolCallId: string,
		params: OperatorGuardToolInput,
		signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<OperatorGuardToolDetails>,
		context?: AgentToolContext,
	): Promise<AgentToolResult<OperatorGuardToolDetails>> {
		const runtime = this.session.getOperatorGuardRuntime?.();
		if (!runtime) {
			throw new ToolError("Operator Guard runtime is not available on this session.");
		}

		switch (params.op) {
			case "status": {
				const statusPayload = runtime.getStatus(context?.hasUI);
				return {
					content: [{ type: "text", text: JSON.stringify(statusPayload, null, 2) }],
					details: {
						op: "status",
						cleared: !statusPayload.intakePending,
						saturated: statusPayload.research?.saturated,
						triageTier: statusPayload.triageTier,
						discussActive: statusPayload.discussActive,
					},
				};
			}

			case "intake": {
				const understanding = params.understanding?.trim() ?? "";
				if (!understanding) {
					throw new ToolError("`understanding` is required when op='intake'.");
				}
				const acceptanceChecks = (params.acceptanceChecks ?? []).map(c => c.trim()).filter(Boolean);
				if (acceptanceChecks.length === 0) {
					throw new ToolError("`acceptanceChecks` must contain at least one falsifiable check when op='intake'.");
				}
				const goalAlignment = params.goalAlignment as IntakeGoalAlignment | undefined;
				if (!goalAlignment || !goalAlignment.goalRef.trim()) {
					throw new ToolError(
						"`goalAlignment` (`{ goalRef, status, draftCriteria? }`) is required when op='intake'.",
					);
				}
				if (goalAlignment.status === "missing_criteria" && !goalAlignment.draftCriteria?.trim()) {
					throw new ToolError(
						"`goalAlignment.draftCriteria` is required when `goalAlignment.status` is 'missing_criteria'.",
					);
				}
				let normalizedPremiseCheck: IntakePremiseCheck | undefined;
				if (params.premiseCheck) {
					const contradiction = params.premiseCheck.contradiction?.trim();
					const evidenceLocator = params.premiseCheck.evidenceLocator?.trim();
					const outcomeA = params.premiseCheck.outcomeA?.trim();
					const outcomeB = params.premiseCheck.outcomeB?.trim();
					if (params.premiseCheck.status === "challenged") {
						if (!contradiction) {
							throw new ToolError(
								"`premiseCheck.contradiction` is required when `premiseCheck.status` is 'challenged'.",
							);
						}
						if (!evidenceLocator) {
							throw new ToolError(
								"`premiseCheck.evidenceLocator` is required when `premiseCheck.status` is 'challenged'.",
							);
						}
						if (!outcomeA) {
							throw new ToolError(
								"`premiseCheck.outcomeA` (literal requested path & cost/risk) is required when `premiseCheck.status` is 'challenged'.",
							);
						}
						if (!outcomeB) {
							throw new ToolError(
								"`premiseCheck.outcomeB` (stronger recommended alternative) is required when `premiseCheck.status` is 'challenged'.",
							);
						}
					}
					normalizedPremiseCheck = {
						status: params.premiseCheck.status,
						...(contradiction ? { contradiction } : {}),
						...(evidenceLocator ? { evidenceLocator } : {}),
						...(outcomeA ? { outcomeA } : {}),
						...(outcomeB ? { outcomeB } : {}),
					};
				}
				const options = (params.options ?? []) as IntakeOption[];
				if (options.length < 2 || options.length > 4) {
					throw new ToolError("`options` must provide 2 to 4 distinct choices when op='intake'.");
				}
				if (!options.some(opt => opt.kind === "as_requested")) {
					throw new ToolError("`options` must include an option with `kind: 'as_requested'`.");
				}
				if (!options.some(opt => opt.kind === "better_alternative")) {
					throw new ToolError(
						"`options` must include an evidence-backed option with `kind: 'better_alternative'`.",
					);
				}
				const recommended = params.recommended ?? 0;
				if (!Number.isInteger(recommended) || recommended < 0 || recommended >= options.length) {
					throw new ToolError(`\`recommended\` must be an integer index in 0..${options.length - 1}.`);
				}
				const seenLabels = new Set<string>();
				for (const opt of options) {
					const label = opt.label.trim();
					if (!label) throw new ToolError("Option `label` must not be empty.");
					if (seenLabels.has(label)) throw new ToolError(`Duplicate option label: "${label}".`);
					seenLabels.add(label);
				}

				const record = await runtime.submitIntake(
					toolCallId,
					{
						understanding,
						assumptions: (params.assumptions ?? []).map(a => a.trim()).filter(Boolean),
						risks: (params.risks ?? []).map(r => r.trim()).filter(Boolean),
						acceptanceChecks,
						goalAlignment: {
							goalRef: goalAlignment.goalRef.trim(),
							status: goalAlignment.status,
							...(goalAlignment.draftCriteria?.trim()
								? { draftCriteria: goalAlignment.draftCriteria.trim() }
								: {}),
						},
						options,
						recommended,
						triageTier: params.triageTier ?? runtime.triageTier,
						...(normalizedPremiseCheck ? { premiseCheck: normalizedPremiseCheck } : {}),
					},
					context,
					signal,
				);

				const lines = [
					`Intake ${record.cleared ? "CLEARED" : "LOCKED"} (surface=${record.surface}, policy=${record.policy}${record.timedOut ? ", auto-selected on timer" : ""}).`,
				];
				if (record.selectedOption) lines.push(`Selected option: ${record.selectedOption} (${record.selectedKind})`);
				if (record.customInput) lines.push(`Operator input: ${record.customInput}`);
				if (!record.cleared) {
					lines.push("Write and execution tools remain locked; revise approach or discuss with the operator.");
				}
				return {
					content: [{ type: "text", text: lines.join("\n") }],
					details: {
						op: "intake",
						cleared: record.cleared,
						timedOut: record.timedOut,
						selectedOption: record.selectedOption,
						triageTier: record.triageTier,
					},
				};
			}

			case "confirm_action": {
				const targetTool = params.targetTool?.trim() ?? "";
				const exactAction = params.exactAction?.trim() ?? "";
				const summary = params.summary?.trim() || "Irreversible or external action";
				if (!targetTool || !exactAction) {
					throw new ToolError("`targetTool` and `exactAction` are required when op='confirm_action'.");
				}
				const res = await runtime.confirmActionExplicitly(
					toolCallId,
					targetTool,
					exactAction,
					summary,
					context,
					signal,
				);
				return {
					content: [
						{
							type: "text",
							text: res.approved
								? `Action confirmed once for ${targetTool}: ${exactAction}`
								: `Action refused: ${res.reason ?? "declined"}`,
						},
					],
					details: { op: "confirm_action", approved: res.approved },
				};
			}

			case "diagnose": {
				const res = runtime.diagnoseStep({
					stepKey: params.stepKey,
					rootCause: params.rootCause ?? "",
					evidenceLocator: params.evidenceLocator ?? "",
					nextApproach: params.nextApproach ?? "",
				});
				if (!res.ok) {
					throw new ToolError(res.error);
				}
				return {
					content: [
						{
							type: "text",
							text:
								res.unlocked.length > 0
									? `Unlocked step(s) after root-cause diagnosis: ${res.unlocked.join(", ")}`
									: "Diagnosis recorded (no steps were currently locked).",
						},
					],
					details: { op: "diagnose", unlocked: res.unlocked },
				};
			}

			case "research_plan": {
				const budgetSearches = params.budgetSearches ?? 6;
				const anchorWorks = params.anchorWorks ?? [];
				const plan = runtime.researchSaturation.registerPlan(budgetSearches, anchorWorks);
				return {
					content: [
						{
							type: "text",
							text: `Registered research plan: budget=${plan.budgetSearches} searches, anchorWorks=${plan.anchorWorks.length} (${plan.anchorWorks.join(", ") || "none"}).`,
						},
					],
					details: { op: "research_plan", saturated: false },
				};
			}

			case "verify_evidence": {
				const tablesMarkdown = params.tablesMarkdown?.trim() ?? "";
				if (!tablesMarkdown) {
					throw new ToolError("`tablesMarkdown` is required when op='verify_evidence'.");
				}
				const critic = await runEvidenceTableCritic(
					this.session,
					tablesMarkdown,
					this.session.getLastAssistantText?.() ?? "",
					signal,
				);
				return {
					content: [{ type: "text", text: JSON.stringify(critic, null, 2) }],
					details: { op: "verify_evidence", verdict: critic.verdict },
				};
			}

			case "discuss": {
				const topic = params.topic?.trim() || undefined;
				const nextActive = params.active ?? (topic ? true : !runtime.discussActive);
				const state = runtime.setDiscussMode(nextActive, topic);
				const message = state.active
					? `Interactive co-design (/discuss) enabled${state.topic ? ` (${state.topic})` : ""} — T2 Premise Check & step-by-step AskDialog active`
					: "Interactive co-design (/discuss) disabled";
				return {
					content: [{ type: "text", text: message }],
					details: {
						op: "discuss",
						discussActive: state.active,
						triageTier: runtime.triageTier,
					},
				};
			}
		}
	}
}
