/**
 * Per-turn stage timings (spec §12 latency gates). Every stage of a turn records a span; spans go to
 * the omp debug log as `council.timing` and summarize into the turn's final activity detail.
 */
import { logger } from "@oh-my-pi/pi-utils";
import type { CouncilLlm, StageRequest, StageResponse } from "./models";
import type { ModelStage } from "./types";

export interface Span {
	stage: string;
	/** ms since the turn started. */
	start: number;
	ms: number;
	detail?: string;
}

export class Trace {
	readonly spans: Span[] = [];
	readonly #t0: number;
	readonly #label: string;

	constructor(label: string, t0 = performance.now()) {
		this.#label = label;
		this.#t0 = t0;
	}

	/** ms since the turn started. */
	now(): number {
		return performance.now() - this.#t0;
	}

	record(stage: string, startAbs: number, detail?: string): Span {
		const span: Span = { stage, start: startAbs - this.#t0, ms: performance.now() - startAbs, detail };
		this.spans.push(span);
		logger.debug("council.timing", { turn: this.#label, ...span });
		return span;
	}

	/** A point in time since the turn started (e.g. first sentence shown); `ms` holds the offset. */
	mark(stage: string, detail?: string): Span {
		const at = this.now();
		const span: Span = { stage, start: at, ms: at, detail };
		this.spans.push(span);
		logger.debug("council.timing", { turn: this.#label, ...span });
		return span;
	}

	async time<T>(stage: string, fn: () => Promise<T>, detail?: string): Promise<T> {
		const start = performance.now();
		try {
			return await fn();
		} finally {
			this.record(stage, start, detail);
		}
	}

	/** Wrap an LLM so every call is a span named `llm:<stage>[:<label>]`. */
	llm(inner: CouncilLlm, label?: string): CouncilLlm {
		return {
			complete: (stage: ModelStage, request: StageRequest): Promise<StageResponse> =>
				this.time(`llm:${stage}${label ? `:${label}` : ""}`, () => inner.complete(stage, request)),
			stream: inner.stream
				? (stage: ModelStage, request: StageRequest) => this.#timedStream(stage, label, inner, request)
				: undefined,
			modelId: stage => inner.modelId(stage),
			degraded: inner.degraded ? () => inner.degraded?.() ?? Promise.resolve(undefined) : undefined,
		};
	}

	async *#timedStream(
		stage: ModelStage,
		label: string | undefined,
		inner: CouncilLlm,
		request: StageRequest,
	): AsyncIterable<string> {
		const start = performance.now();
		let first: number | undefined;
		try {
			for await (const delta of inner.stream?.(stage, request) ?? []) {
				if (first === undefined) {
					first = performance.now();
					this.record(`llm:${stage}${label ? `:${label}` : ""}:first-token`, start);
				}
				yield delta;
			}
		} finally {
			this.record(`llm:${stage}${label ? `:${label}` : ""}`, start);
		}
	}

	/**
	 * Compact summary per stage name, in order of first appearance. Parallel spans of one stage (V
	 * orderings, evidence queries) overlap, so a repeated stage shows its wall time — the union of its
	 * spans — and the sum of the spans: `verdict-session:prompt 16.0s (sum 85.6s ×4)`.
	 */
	summary(): string {
		const byStage = new Map<string, Span[]>();
		for (const span of this.spans) byStage.set(span.stage, [...(byStage.get(span.stage) ?? []), span]);
		return [...byStage]
			.map(([stage, spans]) => {
				const sum = spans.reduce((total, span) => total + span.ms, 0);
				if (spans.length === 1) return `${stage} ${(sum / 1000).toFixed(1)}s`;
				let wall = 0;
				let end = -Infinity;
				for (const span of [...spans].sort((a, b) => a.start - b.start)) {
					const spanEnd = span.start + span.ms;
					if (spanEnd <= end) continue;
					wall += spanEnd - Math.max(span.start, end);
					end = spanEnd;
				}
				return `${stage} ${(wall / 1000).toFixed(1)}s (sum ${(sum / 1000).toFixed(1)}s ×${spans.length})`;
			})
			.join(" · ");
	}
}
