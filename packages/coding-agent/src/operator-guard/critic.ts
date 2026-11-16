/**
 * Node 7c: Independent evidence-table critic subprocess.
 *
 * Modeled directly on `goals/verifier.ts` (`runSubprocess` with read-only tools
 * `["read", "grep", "glob"]` and strict JSON output schema) so the critic checks
 * cited locators and rows without seeing the primary model's chain of thought.
 */
import { escapeXmlText, Snowflake } from "@oh-my-pi/pi-utils";
import { resolveAgentModelSelection, resolveExplicitModelRole, resolveModelOverride } from "../config/model-resolver";
import { runSubprocess } from "../task/executor";
import type { ToolSession } from "../tools";

export interface EvidenceCriticFinding {
	readonly row: string;
	readonly issue: string;
	readonly locator: string;
}

export interface EvidenceCriticResult {
	readonly verdict: "pass" | "fail" | "error";
	readonly model?: string;
	readonly summary: string;
	readonly findings: readonly EvidenceCriticFinding[];
}

export type EvidenceCriticRunner = (
	session: ToolSession,
	tablesMarkdown: string,
	assistantText: string,
	signal?: AbortSignal,
) => Promise<EvidenceCriticResult>;

const EVIDENCE_CRITIC_SYSTEM_PROMPT = [
	"You are an independent read-only evidence-table critic.",
	"Verify every claim, number, and file:line locator in the supplied Markdown evidence table(s) against files on disk using `read`, `grep`, and `glob`.",
	"Do not trust assistant prose without checking its cited source when the source is local.",
	'Return `verdict: "fail"` if any local file:line citation is missing, misquoted, or contradicts its table cell; otherwise return `verdict: "pass"`.',
].join("\n");

const EVIDENCE_CRITIC_SCHEMA = {
	type: "object",
	additionalProperties: false,
	properties: {
		verdict: { type: "string", enum: ["pass", "fail"] },
		summary: { type: "string" },
		findings: {
			type: "array",
			items: {
				type: "object",
				additionalProperties: false,
				properties: {
					row: { type: "string" },
					issue: { type: "string" },
					locator: { type: "string" },
				},
				required: ["row", "issue", "locator"],
			},
		},
	},
	required: ["verdict", "summary", "findings"],
};

export async function runEvidenceTableCritic(
	session: ToolSession,
	tablesMarkdown: string,
	assistantText: string,
	signal?: AbortSignal,
	selector = "@reviewer",
): Promise<EvidenceCriticResult> {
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

		const task = [
			`<cwd>${escapeXmlText(session.cwd)}</cwd>`,
			"<evidence_tables>",
			escapeXmlText(tablesMarkdown),
			"</evidence_tables>",
			"<response_excerpt>",
			escapeXmlText(assistantText.slice(0, 6000)),
			"</response_excerpt>",
			"Check each row against local files where cited and return the strict JSON verdict.",
		].join("\n");

		const result = await runSubprocess({
			cwd: session.cwd,
			costGate: session.costGate,
			getApiKey: session.getApiKey,
			agent: {
				name: "evidence-critic",
				description: "Independently verify evidence tables against source files",
				systemPrompt: EVIDENCE_CRITIC_SYSTEM_PROMPT,
				tools: ["read", "grep", "glob"],
				source: "bundled",
			},
			task,
			index: 0,
			id: `evidence-critic-${Snowflake.next()}`,
			settings: session.settings,
			modelRegistry: session.modelRegistry,
			secretBoundary: {
				redactForModel: text => session.redactForModel?.(text) ?? text,
				redactForStorage: text => session.redactForStorage?.(text) ?? text,
			},
			modelOverride: selected.patterns,
			modelRole: selected.role,
			parentActiveModelPattern: activeModelPattern,
			restrictToolNames: true,
			enableMCP: false,
			enableIrc: false,
			enableLsp: false,
			noContextFiles: true,
			structured: true,
			outputSchema: EVIDENCE_CRITIC_SCHEMA,
			outputSchemaMode: "strict",
			signal,
			keepAlive: false,
		});

		if (signal?.aborted || result.aborted || result.exitCode !== 0 || result.structuredOutput?.status !== "valid") {
			return {
				verdict: "error",
				model: result.resolvedModel,
				summary: result.error ?? result.stderr ?? "Evidence critic unavailable",
				findings: [],
			};
		}

		const data = result.structuredOutput.data as {
			verdict: "pass" | "fail";
			summary: string;
			findings: EvidenceCriticFinding[];
		};
		return {
			verdict: data.verdict,
			model: result.resolvedModel,
			summary: data.summary,
			findings: data.findings,
		};
	} catch (error) {
		return {
			verdict: "error",
			summary: error instanceof Error ? error.message : String(error),
			findings: [],
		};
	}
}
