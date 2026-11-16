import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { ImageContent, TextContent } from "@oh-my-pi/pi-ai";
import { truncateHead, type OutputSummary, type TruncationResult } from "@oh-my-pi/pi-tui/tools/streaming-output";
import type { MinimizedMeta, OutputMeta } from "@oh-my-pi/pi-tui/tools/output-meta";
import type { LimitsInput, TruncationMetaInput, TruncationSummaryOptions, TruncationTextOptions } from "./output-meta";
import { outputMeta } from "./output-meta";
import { saveAllocatedArtifact } from "../session/artifacts";

type ToolContent = Array<TextContent | ImageContent>;

type DetailsWithMeta = { meta?: OutputMeta };

export class ToolResultBuilder<TDetails extends DetailsWithMeta> {
	#details: TDetails;
	#meta = outputMeta();
	#content: ToolContent = [];
	#isError = false;
	#useless = false;

	constructor(details?: TDetails) {
		this.#details = details ?? ({} as TDetails);
	}

	text(text: string): this {
		this.#content = [{ type: "text", text }];
		return this;
	}

	/** Preserve captured bytes before clipping the model preview. The protected
	 * suffix is envelope data (continuation), never part of the clipping budget. */
	async boundedText(
		text: string,
		options: {
			maxBytes: number;
			maxLines?: number;
			suffix?: string;
			toolName: string;
			allocateArtifact?: Parameters<typeof saveAllocatedArtifact>[0];
		},
	): Promise<TruncationResult> {
		const suffix = options.suffix ?? "";
		const maxBytes = Math.max(0, options.maxBytes - Buffer.byteLength(suffix));
		let artifactId: string | undefined;
		const maxLines = options.maxLines ?? Number.MAX_SAFE_INTEGER;
		let lineLimitReached = false;
		if (maxLines !== Number.MAX_SAFE_INTEGER) {
			let lines = text.length > 0 ? 1 : 0;
			for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) {
				if (++lines > maxLines) {
					lineLimitReached = true;
					break;
				}
			}
		}
		if (Buffer.byteLength(text) > maxBytes || lineLimitReached) {
			try {
				artifactId = await saveAllocatedArtifact(options.allocateArtifact, options.toolName, text);
			} catch {
				this.#meta.artifactError("write");
			}
		}
		const truncated = truncateHead(text, { maxBytes, maxLines });
		this.text(truncated.content + suffix);
		this.#meta.truncation(truncated, { direction: "head", maxBytes: options.maxBytes, artifactId, nextOffset: null });
		return truncated;
	}

	sourceCoverage(coverage: NonNullable<OutputMeta["sourceCoverage"]>): this {
		this.#meta.sourceCoverage(coverage);
		return this;
	}

	/** Large source-limit manifests have the same lossless/bounded contract as
	 * result bodies. The artifact is a continuation index, not exhaustive source. */
	async boundedSourceCoverage(
		coverage: NonNullable<OutputMeta["sourceCoverage"]>,
		options: {
			maxBytes: number;
			toolName: string;
			allocateArtifact?: Parameters<typeof saveAllocatedArtifact>[0];
			retry: string;
		},
	): Promise<this> {
		const manifest = coverage.limits.map(limit => `${limit.kind}: ${limit.continuation}`).join("\n");
		if (Buffer.byteLength(manifest) <= options.maxBytes) return this.sourceCoverage(coverage);
		let continuation: string;
		try {
			const id = await saveAllocatedArtifact(options.allocateArtifact, `${options.toolName}-coverage`, manifest);
			continuation = `read ${JSON.stringify(`artifact://${id}:1-`)} for all ${coverage.limits.length} captured source-limit continuations (not exhaustive source content)`;
		} catch {
			this.#meta.artifactError("write");
			continuation = `Source-limit manifest (${coverage.limits.length} entries) could not be saved; restore artifact storage, then retry ${options.retry}`;
		}
		return this.sourceCoverage({ complete: false, limits: [{ kind: "native", continuation }] });
	}

	content(content: ToolContent): this {
		this.#content = content;
		return this;
	}

	truncation(result: TruncationResult, options: TruncationMetaInput): this {
		this.#meta.truncation(result, options);
		return this;
	}

	truncationFromSummary(summary: OutputSummary, options: TruncationSummaryOptions): this {
		this.#meta.truncationFromSummary(summary, options);
		return this;
	}

	truncationFromText(text: string, options: TruncationTextOptions): this {
		this.#meta.truncationFromText(text, options);
		return this;
	}

	limits(limits: LimitsInput): this {
		this.#meta.limits(limits);
		return this;
	}

	sourceUrl(value: string): this {
		this.#meta.sourceUrl(value);
		return this;
	}

	sourcePath(value: string): this {
		this.#meta.sourcePath(value);
		return this;
	}

	sourceInternal(value: string): this {
		this.#meta.sourceInternal(value);
		return this;
	}

	/** Mark the result as a bounded page of a file its source re-reads with line selectors. */
	pagedSource(): this {
		this.#meta.pagedSource();
		return this;
	}

	diagnostics(summary: string, messages: string[]): this {
		this.#meta.diagnostics(summary, messages);
		return this;
	}

	/** Record the bash minimizer's rewrite of this output, when there was one. */
	minimized(value: MinimizedMeta | undefined): this {
		this.#meta.minimized(value);
		return this;
	}

	/** Flag the result as a non-throwing failure (agent-loop surfaces it as a tool error). */
	error(value = true): this {
		this.#isError = value;
		return this;
	}

	/** Marks the result contextually useless — compaction may elide it once consumed. */
	useless(value = true): this {
		this.#useless = value;
		return this;
	}

	done(): AgentToolResult<TDetails> {
		const meta = this.#meta.get();
		if (meta) {
			this.#details.meta = meta;
		}
		const hasDetails = Object.entries(this.#details).some(([, value]) => value !== undefined);

		return {
			content: this.#content,
			details: hasDetails ? this.#details : undefined,
			...(this.#isError ? { isError: true } : {}),
			...(this.#useless && !this.#isError ? { useless: true } : {}),
		};
	}
}

export function toolResult<TDetails extends DetailsWithMeta>(details?: TDetails): ToolResultBuilder<TDetails> {
	return new ToolResultBuilder(details);
}
