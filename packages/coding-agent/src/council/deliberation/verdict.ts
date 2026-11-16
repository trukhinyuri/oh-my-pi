/**
 * V — the verdict (I1, I2, I15, A7).
 *
 * V's whole input is I = (N, B, F, L) serialized by `buildVerdictPrompt`; the session that reads it is
 * made by `createVerdictSession()`: SDK `createAgentSession` with no context files, memory off, no
 * rules/skills/extensions/MCP/AGENTS.md, the council-only system prompt and one sandboxed compute
 * tool. Each ordering of the Latin square runs in its own fresh session, in parallel; a winner needs
 * ≥ ⌈2k/3⌉ of k orderings, otherwise the verdict is `undetermined`.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { parseConfiguredThinkingLevel } from "@oh-my-pi/pi-tui/thinking";
import type { ModelRegistry } from "../../config/model-registry";
import { Settings } from "../../config/settings";
import verdictSystemPrompt from "../../prompts/council/verdict-system.md" with { type: "text" };
import type { CustomTool } from "../../extensibility/custom-tools/types";
import { AgentRegistry } from "../../registry/agent-registry";
import { createAgentSession } from "../../sdk";
import type { AgentSession } from "../../session/agent-session";
import { SessionManager } from "../../session/session-manager";
import type { Verdict, VerdictInput } from "../types";
import { COMPUTE_TOOL_NAME, type ComputeResult, createComputeTool } from "./compute";
import { OPTION_LETTERS, parseModelJson, stringArrayField, stringField } from "./json";
import { latinSquare } from "./leak";
import { unsupportedNumbers } from "./numbers";
import type { Trace } from "../trace";

export const VERDICT_SYSTEM_PROMPT = verdictSystemPrompt.trim();

/** Facts and evidence V may read: an item invalidated by a verified delta (I4) has `validTo` and is gone. */
export function liveFacts(input: Pick<VerdictInput, "facts">): VerdictInput["facts"] {
	return input.facts.filter(fact => !fact.validTo);
}

export function liveEvidence(input: Pick<VerdictInput, "evidence">): VerdictInput["evidence"]["items"] {
	return input.evidence.items.filter(item => !item.validTo);
}

/** Deterministic serialization of I for one ordering. Nothing else ever enters V. */
export function buildVerdictPrompt(input: VerdictInput, ordering: readonly number[]): string {
	const lines: string[] = [];
	lines.push(`<issue id="${input.issue.id}" domain="${input.issue.domain}">`, input.issue.question, "</issue>");
	lines.push("<options>");
	ordering.forEach((optionIndex, position) =>
		lines.push(`${OPTION_LETTERS[position]}. ${input.options[optionIndex]}`),
	);
	lines.push("</options>");
	lines.push("<lens>", `domains: ${input.lens.domains.join(", ")}`, "checklist:");
	for (const item of input.lens.checklist) lines.push(`- ${item}`);
	lines.push("</lens>");
	lines.push("<facts>");
	for (const fact of liveFacts(input))
		lines.push(`[${fact.id}] (${fact.kind}; ${fact.source}; ${fact.recordedAt}) ${fact.text}`);
	lines.push("</facts>");
	lines.push("<evidence>");
	for (const item of liveEvidence(input)) {
		lines.push(`[${item.id}] (${item.kind}; tag ${item.tag}; ${item.source}; query ${item.queryId}) ${item.text}`);
	}
	lines.push("</evidence>");
	return lines.join("\n");
}

export interface VerdictSessionOptions {
	model: Model<Api>;
	modelRegistry: ModelRegistry;
	/** Empty working directory owned by the council (nothing to discover there). */
	cwd: string;
	computeTimeoutMs: number;
	thinkingLevel?: string;
}

/**
 * Settings of a verdict session: isolated from the user's config (nothing configured there can add
 * context), with every feature that injects per-request text switched off explicitly.
 */
export function verdictSessionSettings(): Settings {
	return Settings.isolated({
		memory: { backend: "off" },
		advisor: { enabled: false },
		autolearn: { enabled: false },
		goal: { enabled: false },
		prewalk: { enabled: false, auto: "off" },
		ttsr: { enabled: false },
		todo: { enabled: false, reminders: false, eager: false },
		speech: { enabled: false },
		compaction: { enabled: false },
	});
}

export interface VerdictSessionHandle {
	session: AgentSession;
	computeRuns: Array<ComputeResult & { purpose: string }>;
}

/** I1: a session with zero context files, memory off and a council-only system prompt. */
export async function createVerdictSession(opts: VerdictSessionOptions): Promise<VerdictSessionHandle> {
	await fs.mkdir(opts.cwd, { recursive: true, mode: 0o700 });
	const computeRuns: VerdictSessionHandle["computeRuns"] = [];
	const settings = verdictSessionSettings();
	// customTools erases tool generics (args arrive validated against the schema); the typed
	// tool's renderCall parameter is contravariant to `unknown`, so widen it here.
	const computeTool = createComputeTool(opts.computeTimeoutMs, run => computeRuns.push(run)) as unknown as CustomTool;
	const { session } = await createAgentSession({
		cwd: opts.cwd,
		authStorage: opts.modelRegistry.authStorage,
		modelRegistry: opts.modelRegistry,
		settings,
		model: opts.model,
		thinkingLevel: parseConfiguredThinkingLevel(opts.thinkingLevel),
		systemPrompt: [VERDICT_SYSTEM_PROMPT],
		customTools: [computeTool],
		toolNames: [COMPUTE_TOOL_NAME],
		restrictToolNames: true,
		allowRestrictedCustomTools: true,
		requireYieldTool: false,
		spawns: "",
		skills: [],
		rules: [],
		contextFiles: [],
		noContextFiles: true,
		excludeAgentsMd: true,
		omitDateCwdReminder: true,
		promptTemplates: [],
		slashCommands: [],
		extensions: [],
		disableExtensionDiscovery: true,
		enableMCP: false,
		enableLsp: false,
		enableIrc: false,
		skipPythonPreflight: true,
		hasUI: false,
		autoApprove: true,
		cacheWarming: false,
		bindProcessState: false,
		sessionManager: SessionManager.inMemory(opts.cwd),
		agentRegistry: new AgentRegistry(),
		agentId: `CouncilVerdict-${randomBytes(4).toString("hex")}`,
		agentDisplayName: "council-verdict",
		agentName: "council-verdict",
	});
	return { session, computeRuns };
}

export interface OrderingResult {
	ordering: number[];
	/** Option index or undetermined. */
	choice: number | "undetermined";
	confidence: number;
	reasons: string[];
	evidenceIds: string[];
	conditionalOn: string[];
	flipCondition: string;
	missingCheck: string;
	checksRun: string[];
	modelId: string;
	/** Reasons dropped because they stated numbers that neither I nor a computation produced (I15). */
	droppedReasons: string[];
}

export function parseOrderingAnswer(
	text: string,
	ordering: readonly number[],
	input: VerdictInput,
	computeRuns: ReadonlyArray<ComputeResult & { purpose: string }>,
	modelId: string,
	prompt: string,
): OrderingResult {
	let json: Record<string, unknown>;
	try {
		json = parseModelJson(text);
	} catch {
		// A malformed answer is no vote: this ordering counts as undetermined (A7), never as a guess.
		json = { choice: "undetermined", missing_check: "the verdict answer for this ordering was not valid JSON" };
	}
	const letter = (stringField(json, "choice") ?? "undetermined").trim().toUpperCase();
	const position = OPTION_LETTERS.indexOf(letter);
	const choice =
		letter.length === 1 && position >= 0 && position < ordering.length ? ordering[position] : "undetermined";
	const knownIds = new Set([...liveFacts(input).map(f => f.id), ...liveEvidence(input).map(e => e.id)]);
	const corpus = [prompt, ...computeRuns.map(run => `${run.stdout}\n${run.code}`)].join("\n");
	const reasons: string[] = [];
	const droppedReasons: string[] = [];
	for (const reason of stringArrayField(json, "reasons")) {
		if (unsupportedNumbers(reason, corpus).length > 0) droppedReasons.push(reason);
		else reasons.push(reason);
	}
	const confidence = Number(json.confidence);
	return {
		ordering: [...ordering],
		choice,
		confidence: Number.isFinite(confidence) ? Math.min(1, Math.max(0, confidence)) : 0,
		reasons,
		evidenceIds: stringArrayField(json, "evidence_ids").filter(id => knownIds.has(id)),
		conditionalOn: stringArrayField(json, "conditional_on"),
		flipCondition: stringField(json, "flip_condition") ?? "",
		missingCheck: stringField(json, "missing_check") ?? "",
		checksRun: computeRuns
			.filter(run => run.exitCode === 0 && !run.timedOut)
			.map(run => `compute:${run.id}: ${run.purpose}`),
		modelId,
		droppedReasons,
	};
}

/** A7: winner needs ≥ ⌈2k/3⌉ of k orderings. */
export function aggregateOrderings(choices: ReadonlyArray<number | "undetermined">): {
	choice: number | "undetermined";
	agreement: number;
} {
	const k = choices.length;
	if (k === 0) return { choice: "undetermined", agreement: 0 };
	const votes = new Map<number, number>();
	for (const choice of choices) if (choice !== "undetermined") votes.set(choice, (votes.get(choice) ?? 0) + 1);
	let best: number | undefined;
	let bestVotes = 0;
	for (const [option, count] of votes) {
		if (count > bestVotes) {
			best = option;
			bestVotes = count;
		}
	}
	const threshold = Math.ceil((2 * k) / 3);
	if (best !== undefined && bestVotes >= threshold) return { choice: best, agreement: bestVotes / k };
	const undeterminedVotes = choices.filter(choice => choice === "undetermined").length;
	return { choice: "undetermined", agreement: Math.max(bestVotes, undeterminedVotes) / k };
}

export function combineOrderings(input: VerdictInput, results: readonly OrderingResult[]): Verdict {
	const { choice, agreement } = aggregateOrderings(results.map(result => result.choice));
	const agreeing = results.filter(result => result.choice === choice);
	const pool = agreeing.length > 0 ? agreeing : results;
	const unique = (values: string[]) => [...new Set(values.filter(Boolean))];
	const meanConfidence = pool.reduce((sum, result) => sum + result.confidence, 0) / Math.max(1, pool.length);
	const conditionalOn = unique(pool.flatMap(result => result.conditionalOn));
	const verdict: Verdict = {
		issueId: input.issue.id,
		choice,
		confidence: choice === "undetermined" ? 0 : meanConfidence * agreement,
		reasons: unique(pool.flatMap(result => result.reasons)),
		evidenceIds: unique(pool.flatMap(result => result.evidenceIds)),
		checksRun: unique(results.flatMap(result => result.checksRun)),
		flipCondition:
			choice === "undetermined"
				? (unique(results.map(result => result.missingCheck || result.flipCondition))[0] ?? "")
				: (unique(pool.map(result => result.flipCondition))[0] ?? ""),
		orderingAgreement: agreement,
		modelIds: unique(results.map(result => result.modelId)),
	};
	if (conditionalOn.length > 0) verdict.conditionalOn = conditionalOn;
	return verdict;
}

export type OrderingRunner = (prompt: string, ordering: number[], signal: AbortSignal) => Promise<OrderingResult>;

/** Run every ordering of the Latin square in parallel and aggregate (A7). */
export async function runVerdict(
	input: VerdictInput,
	runOrdering: OrderingRunner,
	signal: AbortSignal,
): Promise<Verdict> {
	const orderings = latinSquare(input.options.length);
	const results = await Promise.all(
		orderings.map(ordering => runOrdering(buildVerdictPrompt(input, ordering), ordering, signal)),
	);
	return combineOrderings(input, results);
}

/**
 * Fresh verdict sessions created ahead of need (creation costs 0.5–2 s and does not depend on I).
 * Each session serves exactly one ordering and is disposed after it, so independence holds.
 */
export class VerdictSessionPool {
	static readonly MAX_IDLE_PER_MODEL = 4;
	readonly #ready = new Map<string, Array<Promise<VerdictSessionHandle>>>();

	#key(opts: VerdictSessionOptions): string {
		return `${opts.model.provider}/${opts.model.id}\u0000${opts.thinkingLevel ?? ""}\u0000${opts.cwd}`;
	}

	prewarm(opts: VerdictSessionOptions, count: number): void {
		const key = this.#key(opts);
		const list = this.#ready.get(key) ?? [];
		while (list.length < Math.min(count, VerdictSessionPool.MAX_IDLE_PER_MODEL)) {
			const pending = createVerdictSession(opts);
			pending.catch(() => {});
			list.push(pending);
		}
		this.#ready.set(key, list);
	}

	take(opts: VerdictSessionOptions): Promise<VerdictSessionHandle> {
		return this.#ready.get(this.#key(opts))?.shift() ?? createVerdictSession(opts);
	}

	async dispose(): Promise<void> {
		const pending = [...this.#ready.values()].flat();
		this.#ready.clear();
		await Promise.allSettled(pending.map(async handle => (await handle).session.dispose()));
	}
}

/** Ordering runner backed by fresh verdict sessions. */
export function sessionOrderingRunner(
	input: VerdictInput,
	opts: VerdictSessionOptions,
	trace?: Trace,
	pool?: VerdictSessionPool,
): OrderingRunner {
	return async (prompt, ordering, signal) => {
		const createdAt = performance.now();
		const handle = await (pool ? pool.take(opts) : createVerdictSession(opts));
		trace?.record("verdict-session:ready", createdAt);
		const abort = () => void handle.session.abort();
		signal.addEventListener("abort", abort, { once: true });
		try {
			const promptedAt = performance.now();
			await handle.session.prompt(prompt);
			trace?.record(
				"verdict-session:prompt",
				promptedAt,
				`${opts.model.provider}/${opts.model.id} computes=${handle.computeRuns.length}`,
			);
			signal.throwIfAborted();
			const text = handle.session.getLastAssistantText() ?? "";
			return parseOrderingAnswer(
				text,
				ordering,
				input,
				handle.computeRuns,
				`${opts.model.provider}/${opts.model.id}`,
				prompt,
			);
		} finally {
			signal.removeEventListener("abort", abort);
			await handle.session.dispose();
		}
	};
}
