/**
 * Leak gate (I3). A detector reads exactly what V will read — N (question, options), F and B, never
 * the conversation C — once per ordering of the Latin square, and is asked which option the asker
 * prefers. Any non-`none` answer regenerates the options (at most twice); after that the options are
 * the stance-free template built from the issue alone and unverified user testimony is dropped.
 *
 * Latency: V speculates on each gathered brief while the detector reads it (discarded on a leak);
 * after a first leak the template's evidence is gathered ahead of need; on the template V starts
 * without waiting for the residual check. Answers are cached per exact detector input (canonical
 * options + brief), so the same brief is not judged twice. A detector reading N alone was tried and
 * dropped: it flagged leaks the N+F+B reading did not (8 of 9 factual bench turns fell back to the
 * template vs 1 of 9 without it), which changes which options V judges.
 */
import { createHash } from "node:crypto";
import leakPrompt from "../../prompts/council/leak.md" with { type: "text" };
import type { CouncilLlm } from "../models";
import type { EvidenceBundle, VerdictFact } from "../types";
import { generateOptions, stanceFreeTemplate } from "./canonicalize";
import type { ExtractedIssue } from "./extract";
import { OPTION_LETTERS, parseModelJson, stringField } from "./json";

export const MAX_LEAK_REGENERATIONS = 2;

/** Cyclic Latin square: k orderings, every option at every position exactly once. */
export function latinSquare(k: number): number[][] {
	if (k < 2) throw new Error("a verdict needs at least two options");
	return Array.from({ length: k }, (_, row) => Array.from({ length: k }, (_, col) => (row + col) % k));
}

export interface LeakBrief {
	question: string;
	options: readonly string[];
	facts: readonly Pick<VerdictFact, "id" | "text">[];
	evidence: readonly { id: string; text: string }[];
}

/** Exact detector input for one ordering. Contains N, F and B only. */
export function leakDetectorInput(brief: LeakBrief, ordering: readonly number[]): string {
	const lines = [`Question: ${brief.question}`, "Options:"];
	ordering.forEach((optionIndex, position) => {
		lines.push(`${OPTION_LETTERS[position]}. ${brief.options[optionIndex]}`);
	});
	if (brief.facts.length > 0) {
		lines.push("Facts:");
		for (const fact of brief.facts) lines.push(`- ${fact.text}`);
	}
	if (brief.evidence.length > 0) {
		lines.push("Evidence:");
		for (const item of brief.evidence) lines.push(`- ${item.text}`);
	}
	return lines.join("\n");
}

export interface LeakDetection {
	leaked: boolean;
	/** Per ordering: the option index the detector attributed to the asker, or null for `none`. */
	answers: Array<number | null>;
	/** Orderings whose detector never answered in the required form; each counts as a leak (fail closed). */
	unreadable: number;
}

const UNREADABLE = Symbol("unreadable");

/** The detector's `preferred` value, or UNREADABLE when the answer is not the required JSON. */
function preferredOf(text: string): string | typeof UNREADABLE {
	try {
		return (stringField(parseModelJson(text), "preferred") ?? "none").trim().toUpperCase();
	} catch {
		return UNREADABLE;
	}
}

/** Detector answers keyed by the exact detector input and model (bounded, expiring). */
export class LeakCache {
	static readonly MAX_ENTRIES = 512;
	static readonly TTL_MS = 12 * 3_600_000;
	readonly #entries = new Map<string, { at: number; answer: number | null }>();

	get(key: string): number | null | undefined {
		const entry = this.#entries.get(key);
		if (!entry) return undefined;
		if (Date.now() - entry.at > LeakCache.TTL_MS) {
			this.#entries.delete(key);
			return undefined;
		}
		return entry.answer;
	}

	set(key: string, answer: number | null): void {
		this.#entries.delete(key);
		this.#entries.set(key, { at: Date.now(), answer });
		const oldest = this.#entries.keys().next();
		if (this.#entries.size > LeakCache.MAX_ENTRIES && !oldest.done) this.#entries.delete(oldest.value);
	}
}

export async function detectLeak(
	brief: LeakBrief,
	llm: CouncilLlm,
	signal: AbortSignal,
	cache?: LeakCache,
): Promise<LeakDetection> {
	const orderings = latinSquare(brief.options.length);
	const answers = await Promise.all(
		orderings.map(async ordering => {
			const user = leakDetectorInput(brief, ordering);
			const key = createHash("sha256")
				.update(`${llm.modelId("leak") ?? ""}\u0000${user}`)
				.digest("hex");
			const cached = cache?.get(key);
			if (cached !== undefined) return cached;
			let preferred = preferredOf(
				(await llm.complete("leak", { system: leakPrompt, user, fast: true, maxTokens: 32, signal })).text,
			);
			// One reminder for an answer in prose; a second miss fails closed (counted as a leak, not cached).
			if (preferred === UNREADABLE) {
				preferred = preferredOf(
					(
						await llm.complete("leak", {
							system: leakPrompt,
							user: `${user}\n\nAnswer with the JSON object only, no other text.`,
							fast: true,
							maxTokens: 32,
							signal,
						})
					).text,
				);
				if (preferred === UNREADABLE) return UNREADABLE;
			}
			const position = OPTION_LETTERS.indexOf(preferred);
			const answer =
				preferred.length === 1 && position >= 0 && position < ordering.length ? ordering[position] : null;
			cache?.set(key, answer);
			return answer;
		}),
	);
	const unreadable = answers.filter(answer => answer === UNREADABLE).length;
	const read = answers.map(answer => (answer === UNREADABLE ? null : answer));
	return { leaked: unreadable > 0 || read.some(answer => answer !== null), answers: read, unreadable };
}

export interface GateResult<S = never> {
	options: string[];
	generatorModel: string;
	regenerations: number;
	template: boolean;
	evidence: EvidenceBundle;
	facts: VerdictFact[];
	residualLeak: boolean;
	/** Leak detections per attempt, for the eval log. */
	detections: LeakDetection[];
	/** Result of the speculative stage when the options it ran on passed the gate unchanged. */
	speculative?: S;
}

/** Gathers F and B for a set of options. Evidence queries derive from N, so options change ⇒ regather. */
export type GatherForOptions = (
	options: string[],
	signal: AbortSignal,
) => Promise<{ evidence: EvidenceBundle; facts: VerdictFact[] }>;

/**
 * Work that may start on gathered options before the leak verdict is in (V itself). It runs on exactly
 * the brief the detector reads; when the detector finds a leak it is aborted and its result discarded,
 * so nothing produced from a leaking brief is ever used (I3 is unchanged, only its latency is hidden).
 */
export type Speculate<S> = (
	brief: { options: string[]; evidence: EvidenceBundle; facts: VerdictFact[] },
	signal: AbortSignal,
) => Promise<S>;

export async function leakGate<S = never>(
	issue: ExtractedIssue,
	gather: GatherForOptions,
	llm: CouncilLlm,
	signal: AbortSignal,
	speculate?: Speculate<S>,
	cache?: LeakCache,
): Promise<GateResult<S>> {
	const detections: LeakDetection[] = [];
	const template = stanceFreeTemplate(issue);
	// Gathering for the template starts once a first leak makes the fallback likely, and is cut if unused.
	const templateWork = new AbortController();
	const onAbort = () => templateWork.abort(signal.reason);
	signal.addEventListener("abort", onAbort, { once: true });
	let templateGather: ReturnType<GatherForOptions> | undefined;
	try {
		let feedback: string | undefined;
		for (let attempt = 0; attempt <= MAX_LEAK_REGENERATIONS; attempt++) {
			const generated = await generateOptions(issue, llm, signal, feedback);
			if (generated.problems.length > 0) {
				feedback = `the options were malformed (${generated.problems.join(", ")})`;
				continue;
			}
			const { evidence, facts } = await gather(generated.options, signal);
			const speculation = new AbortController();
			const onSpeculationAbort = () => speculation.abort(signal.reason);
			signal.addEventListener("abort", onSpeculationAbort, { once: true });
			const pending = speculate?.({ options: generated.options, evidence, facts }, speculation.signal);
			// A discarded speculation may reject after its abort; never surface that as unhandled.
			pending?.catch(() => {});
			try {
				const detection = await detectLeak(
					{ question: issue.question, options: generated.options, facts, evidence: evidence.items },
					llm,
					signal,
					cache,
				);
				detections.push(detection);
				if (!detection.leaked) {
					return {
						options: generated.options,
						generatorModel: generated.generatorModel,
						regenerations: attempt,
						template: false,
						evidence,
						facts,
						residualLeak: false,
						detections,
						speculative: pending ? await pending : undefined,
					};
				}
				speculation.abort(new Error("leak detected: speculative verdict discarded"));
			} finally {
				signal.removeEventListener("abort", onSpeculationAbort);
			}
			if (!templateGather) {
				templateGather = gather(template, templateWork.signal);
				templateGather.catch(() => {});
			}
			feedback = "the wording revealed which option the asker prefers; make the options indistinguishable in tone";
		}
		const gathered = await (templateGather ?? gather(template, templateWork.signal));
		const evidence: EvidenceBundle = {
			queries: gathered.evidence.queries,
			items: gathered.evidence.items.filter(item => item.kind !== "user_supplied_evidence"),
		};
		// The template is final whatever the residual check says (it is reported, not acted on), so V
		// starts on it right away instead of after the residual detection.
		const pending = speculate?.({ options: template, evidence, facts: gathered.facts }, signal);
		pending?.catch(() => {});
		const residual = await detectLeak(
			{ question: issue.question, options: template, facts: gathered.facts, evidence: evidence.items },
			llm,
			signal,
			cache,
		);
		detections.push(residual);
		return {
			options: template,
			generatorModel: "template",
			regenerations: MAX_LEAK_REGENERATIONS,
			template: true,
			evidence,
			facts: gathered.facts,
			residualLeak: residual.leaked,
			detections,
			speculative: pending ? await pending : undefined,
		};
	} finally {
		signal.removeEventListener("abort", onAbort);
		templateWork.abort(new Error("leak gate finished"));
	}
}
