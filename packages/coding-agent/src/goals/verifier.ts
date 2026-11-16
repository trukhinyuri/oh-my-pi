import { escapeXmlText, prompt, Snowflake } from "@oh-my-pi/pi-utils";
import { resolveAgentModelSelection, resolveExplicitModelRole, resolveModelOverride } from "../config/model-resolver";
import verifierPrompt from "../prompts/goals/goal-verifier.md" with { type: "text" };
import verifierTask from "../prompts/goals/goal-verifier-task.md" with { type: "text" };
import { runSubprocess } from "../task/executor";
import type { ToolSession } from "../tools";
import type { GoalVerifierInput, GoalVerifierResult } from "./completion-gate";

const schema = {
	type: "object",
	additionalProperties: false,
	properties: {
		verdict: { type: "string", enum: ["pass", "fail"] },
		summary: { type: "string" },
		unmet: { type: "array", items: { type: "string" } },
		inadequate_checks: { type: "array", items: { type: "string" } },
	},
	required: ["verdict", "summary", "unmet", "inadequate_checks"],
};

export async function runGoalVerifier(
	session: ToolSession,
	selector: string,
	input: GoalVerifierInput,
	signal?: AbortSignal,
): Promise<GoalVerifierResult> {
	try {
		const activeModelPattern = session.getActiveModelString?.();
		const unknownRole = selector.trim().startsWith("@") && !resolveExplicitModelRole(selector, session.settings);
		let selected = resolveAgentModelSelection({
			agentModel: unknownRole ? undefined : selector,
			settings: session.settings,
			activeModelPattern,
		});
		if (
			session.modelRegistry &&
			!resolveModelOverride(selected.patterns, session.modelRegistry, session.settings).model
		) {
			selected = resolveAgentModelSelection({ settings: session.settings, activeModelPattern });
		}
		const task = prompt.render(verifierTask, {
			objective: escapeXmlText(input.goal.objective),
			cwd: escapeXmlText(session.cwd),
			acceptance: escapeXmlText(JSON.stringify(input.goal.acceptance ?? null, null, 2)),
			checks: escapeXmlText(JSON.stringify(input.checks, null, 2)),
			evidence: escapeXmlText(input.evidence),
		});
		const result = await runSubprocess({
			cwd: session.cwd,
			costGate: session.costGate,
			getApiKey: session.getApiKey,
			agent: {
				name: "goal-verifier",
				description: "Independently verify goal completion",
				systemPrompt: verifierPrompt,
				tools: ["read", "grep", "glob"],
				source: "bundled",
			},
			task,
			index: 0,
			id: `goal-verifier-${Snowflake.next()}`,
			settings: session.settings,
			modelRegistry: session.modelRegistry,
			secretBoundary: {
				redactForModel: text => session.redactForModel?.(text) ?? text,
				redactForStorage: text => session.redactForStorage?.(text) ?? text,
			},
			modelOverride: selected.patterns,
			modelRole: selected.role,
			parentActiveModelPattern: session.getActiveModelString?.(),
			restrictToolNames: true,
			enableMCP: false,
			enableIrc: false,
			enableLsp: false,
			noContextFiles: true,
			structured: true,
			outputSchema: schema,
			outputSchemaMode: "strict",
			signal,
			keepAlive: false,
		});
		if (signal?.aborted || result.aborted || result.exitCode !== 0 || result.structuredOutput?.status !== "valid")
			return {
				verdict: "error",
				model: result.resolvedModel,
				summary: result.error ?? result.stderr ?? "Invalid verifier output",
			};
		const data = result.structuredOutput.data as {
			verdict: "pass" | "fail";
			summary: string;
			unmet: string[];
			inadequate_checks: string[];
		};
		return {
			verdict: data.verdict,
			model: result.resolvedModel,
			summary: data.summary,
			unmet: data.unmet,
			inadequateChecks: data.inadequate_checks,
		};
	} catch (error) {
		return { verdict: "error", summary: String(error) };
	}
}
