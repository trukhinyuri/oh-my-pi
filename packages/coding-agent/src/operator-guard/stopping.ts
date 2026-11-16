/**
 * Node 8 stopping state machines:
 * 1. `StepFailureTracker`: locks repeated failing mutations/commands on the same
 *    step target after `maxStepFailures` consecutive failures until the agent
 *    inspects state with a read-only tool and records a root-cause diagnosis.
 * 2. `ResearchSaturationTracker`: enforces pre-search anchor works, search budgets,
 *    and novel-source saturation across >= 2 independent search queries.
 */
import * as path from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils";
import { tokenizeShellSegments } from "../tools/shell-tokenize";
import { unwrapShellSegmentCommand } from "./disk-guard";

export interface LockedStepFailure {
	readonly stepKey: string;
	readonly toolName: string;
	readonly failures: number;
	readonly lastError: string;
	hasReadInspectionSinceLock: boolean;
}

export interface StepDiagnosisInput {
	readonly stepKey?: string;
	readonly rootCause: string;
	readonly evidenceLocator: string;
	readonly nextApproach: string;
}

export function normalizeStepKey(toolName: string, args: unknown): string {
	if (toolName === "bash") {
		const command = isRecord(args) && typeof args.command === "string" ? args.command : "";
		const firstSegment = tokenizeShellSegments(command)[0] ?? [];
		const unwrapped = unwrapShellSegmentCommand(firstSegment);
		const prog = unwrapped[0] ? path.posix.basename(unwrapped[0]) : "shell";
		const target =
			unwrapped
				.slice(1)
				.find(tok => !tok.startsWith("-") && tok.length > 0)
				?.slice(0, 80) ?? "";
		return target ? `bash:${prog}:${target}` : `bash:${prog}`;
	}
	if (toolName === "write" || toolName === "edit") {
		if (isRecord(args) && typeof args.path === "string" && args.path.trim()) {
			return `file:${args.path.trim().split(":")[0]}`;
		}
		if (isRecord(args) && typeof args.input === "string") {
			const headerMatch = /^\[([^\]#]+)(?:#[0-9A-Fa-f]+)?\]/mu.exec(args.input);
			if (headerMatch?.[1]) return `file:${headerMatch[1].trim()}`;
		}
		return `file:${toolName}`;
	}
	if (toolName === "ast_edit") {
		const firstPath =
			isRecord(args) && Array.isArray(args.paths) && typeof args.paths[0] === "string" ? args.paths[0] : "tree";
		return `file:${firstPath}`;
	}
	if (toolName === "eval") {
		const lang = isRecord(args) && typeof args.language === "string" ? args.language : "py";
		return `eval:${lang}`;
	}
	return toolName;
}

export class StepFailureTracker {
	readonly #counts = new Map<string, { count: number; toolName: string; lastError: string }>();
	readonly #locked = new Map<string, LockedStepFailure>();

	reset(): void {
		this.#counts.clear();
		this.#locked.clear();
	}

	get lockedSteps(): LockedStepFailure[] {
		return [...this.#locked.values()];
	}

	noteReadInspection(): void {
		for (const entry of this.#locked.values()) {
			entry.hasReadInspectionSinceLock = true;
		}
	}

	checkBeforeMutation(toolName: string, args: unknown): { block: true; reason: string } | undefined {
		if (this.#locked.size === 0) return undefined;
		const stepKey = normalizeStepKey(toolName, args);
		const locked = this.#locked.get(stepKey);
		if (!locked) return undefined;
		const readRequirement = locked.hasReadInspectionSinceLock
			? 'Read-only inspection recorded; now call `operator_guard` with `op: "diagnose"` (`stepKey`, `rootCause`, `evidenceLocator`, `nextApproach`) to unlock.'
			: 'First inspect the failing target/logs with a read-only tool (`read`, `grep`, `glob`, `lsp`), then call `operator_guard` with `op: "diagnose"`.';
		return {
			block: true,
			reason: `Operator Guard step-failure stop: step "${locked.stepKey}" failed ${locked.failures} times consecutively (last error: ${locked.lastError.slice(0, 180)}). Blind retries are blocked. ${readRequirement}`,
		};
	}

	recordOutcome(
		toolName: string,
		args: unknown,
		isError: boolean,
		resultText: string,
		maxFailures: number,
	): string | undefined {
		const threshold = Math.max(2, Math.trunc(maxFailures));
		const stepKey = normalizeStepKey(toolName, args);
		if (!isError) {
			this.#counts.delete(stepKey);
			return undefined;
		}
		const prev = this.#counts.get(stepKey);
		const nextCount = (prev?.count ?? 0) + 1;
		const summary = resultText.replace(/\s+/gu, " ").trim().slice(0, 240) || "tool error";
		this.#counts.set(stepKey, { count: nextCount, toolName, lastError: summary });
		if (nextCount >= threshold && !this.#locked.has(stepKey)) {
			this.#locked.set(stepKey, {
				stepKey,
				toolName,
				failures: nextCount,
				lastError: summary,
				hasReadInspectionSinceLock: false,
			});
			return `[OPERATOR GUARD — STEP FAILURE LOCK] Step "${stepKey}" failed ${nextCount} times consecutively. Do NOT retry variations blindly: inspect the root cause with read-only tools and call \`operator_guard\` (\`op: "diagnose"\`) before mutating or executing "${stepKey}" again.`;
		}
		return undefined;
	}

	diagnose(input: StepDiagnosisInput): { ok: true; unlocked: string[] } | { ok: false; error: string } {
		const rootCause = input.rootCause.trim();
		const evidenceLocator = input.evidenceLocator.trim();
		const nextApproach = input.nextApproach.trim();
		if (rootCause.length < 10) {
			return { ok: false, error: "`rootCause` must state the verified root cause (>= 10 chars)." };
		}
		if (evidenceLocator.length < 3) {
			return { ok: false, error: "`evidenceLocator` must cite the file:line, log, or tool output inspected." };
		}
		if (nextApproach.length < 10) {
			return { ok: false, error: "`nextApproach` must describe how the next attempt differs (>= 10 chars)." };
		}

		if (this.#locked.size === 0) {
			if (input.stepKey) this.#counts.delete(input.stepKey);
			return { ok: true, unlocked: input.stepKey ? [input.stepKey] : [] };
		}

		const targets =
			input.stepKey && input.stepKey !== "*"
				? this.#locked.has(input.stepKey)
					? [this.#locked.get(input.stepKey)!]
					: []
				: [...this.#locked.values()];
		if (targets.length === 0) {
			return {
				ok: false,
				error: `Unknown locked stepKey "${input.stepKey}". Currently locked: ${[...this.#locked.keys()].join(", ")}.`,
			};
		}
		const uninspected = targets.find(t => !t.hasReadInspectionSinceLock);
		if (uninspected) {
			return {
				ok: false,
				error: `Step "${uninspected.stepKey}" has not been inspected with a read-only tool since locking. Read the relevant source/log first.`,
			};
		}

		const unlocked: string[] = [];
		for (const target of targets) {
			this.#locked.delete(target.stepKey);
			this.#counts.delete(target.stepKey);
			unlocked.push(target.stepKey);
		}
		return { ok: true, unlocked };
	}
}

export interface ResearchPlanState {
	readonly budgetSearches: number;
	readonly anchorWorks: readonly string[];
	readonly coveredAnchors: Set<string>;
	readonly seenSources: Set<string>;
	readonly queries: string[];
	lastNovelRate: number | null;
	saturated: boolean;
}

const URL_RE = /https?:\/\/[^\s)>\]"']+/giu;
const ARXIV_DOI_RE = /\b(?:arxiv[:/]\d{4}\.\d{4,5}|10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+)\b/giu;

export function extractCanonicalSources(text: string): string[] {
	const sources = new Set<string>();
	for (const match of text.matchAll(URL_RE)) {
		try {
			const parsed = new URL(match[0].replace(/[.,;:]+$/u, ""));
			sources.add(`${parsed.hostname.toLowerCase()}${parsed.pathname.replace(/\/+$/u, "")}`);
		} catch {
			// Ignore malformed URL fragment
		}
	}
	for (const match of text.matchAll(ARXIV_DOI_RE)) {
		sources.add(match[0].toLowerCase());
	}
	return [...sources];
}

export class ResearchSaturationTracker {
	#plan: ResearchPlanState | undefined;

	reset(): void {
		this.#plan = undefined;
	}

	get state(): ResearchPlanState | undefined {
		return this.#plan;
	}

	registerPlan(budgetSearches: number, anchorWorks: readonly string[]): ResearchPlanState {
		const normalizedBudget = Math.max(2, Math.min(50, Math.trunc(budgetSearches)));
		const cleanedAnchors = [...new Set(anchorWorks.map(a => a.trim()).filter(Boolean))];
		this.#plan = {
			budgetSearches: normalizedBudget,
			anchorWorks: cleanedAnchors,
			coveredAnchors: new Set(),
			seenSources: new Set(),
			queries: [],
			lastNovelRate: null,
			saturated: false,
		};
		return this.#plan;
	}

	noteTextEvidence(text: string): void {
		if (!this.#plan || !text) return;
		const lowered = text.toLowerCase();
		for (const anchor of this.#plan.anchorWorks) {
			if (lowered.includes(anchor.toLowerCase())) {
				this.#plan.coveredAnchors.add(anchor);
			}
		}
	}

	checkBeforeSearch(): { block: true; reason: string } | undefined {
		if (!this.#plan) return undefined;
		if (this.#plan.queries.length >= this.#plan.budgetSearches) {
			return {
				block: true,
				reason: `Operator Guard research budget reached (${this.#plan.queries.length}/${this.#plan.budgetSearches} searches). Synthesize the gathered evidence or register an updated \`research_plan\` if a specific anchor remains uncovered.`,
			};
		}
		return undefined;
	}

	recordSearch(query: string, resultText: string, saturationThreshold: number): string | undefined {
		if (!this.#plan) return undefined;
		this.noteTextEvidence(`${query}\n${resultText}`);
		const normQuery = query.trim().toLowerCase();
		const isDistinctQuery = !this.#plan.queries.includes(normQuery);
		if (isDistinctQuery) {
			this.#plan.queries.push(normQuery);
		}

		const batchSources = extractCanonicalSources(resultText);
		let novelCount = 0;
		for (const src of batchSources) {
			if (!this.#plan.seenSources.has(src)) {
				novelCount++;
				this.#plan.seenSources.add(src);
			}
		}
		const novelRate = batchSources.length > 0 ? novelCount / batchSources.length : 0;
		if (isDistinctQuery && this.#plan.queries.length >= 2) {
			this.#plan.lastNovelRate = novelRate;
		}

		const uncovered = this.uncoveredAnchors();
		const threshold = Math.max(0, Math.min(1, saturationThreshold));
		if (
			this.#plan.queries.length >= 2 &&
			uncovered.length === 0 &&
			this.#plan.lastNovelRate !== null &&
			this.#plan.lastNovelRate <= threshold
		) {
			this.#plan.saturated = true;
			return `[RESEARCH SATURATED] Two+ independent searches completed (${this.#plan.queries.length}/${this.#plan.budgetSearches}), all ${this.#plan.anchorWorks.length} anchor works covered, and novel-source rate is ${(this.#plan.lastNovelRate * 100).toFixed(1)}% (<= ${(threshold * 100).toFixed(0)}%). Stop searching and synthesize verified findings.`;
		}
		if (this.#plan.queries.length >= this.#plan.budgetSearches) {
			this.#plan.saturated = true;
			return `[RESEARCH BUDGET REACHED] ${this.#plan.queries.length}/${this.#plan.budgetSearches} searches used${uncovered.length > 0 ? ` (uncovered anchors: ${uncovered.join(", ")})` : ""}. Proceed to synthesis and mark any unreachable anchor explicitly.`;
		}
		return undefined;
	}

	uncoveredAnchors(): string[] {
		if (!this.#plan) return [];
		return this.#plan.anchorWorks.filter(anchor => !this.#plan!.coveredAnchors.has(anchor));
	}
}
