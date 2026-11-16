/**
 * Local vision text stage (LocalVisionProbe, 31.10): a dedicated llama-server
 * (`omp-council-vlm.service`, Qwen3.5-4B Q4_K_M + mmproj-F16 on CUDA0,
 * `--fit off -ngl 999`) reads changed regions at 1× logical px and summarises
 * the scene on window switch; tesseract rus+eng on the same crop is the
 * fallback when the GPU server is down or too slow. Both run on 127.0.0.1
 * only (I14: screen pixels never leave the machine).
 */
import regionPrompt from "../../prompts/council/perception-region.md" with { type: "text" };
import scenePrompt from "../../prompts/council/perception-scene.md" with { type: "text" };
import { encodePng, encodePpm } from "./frame";
import { type ExtractedText, segmentByAuthorship, type TextExtractor, type TextExtractorInput } from "./text-stage";

export const COUNCIL_VLM_PORT = 18431;

export interface VlmExtractorOptions {
	baseUrl?: string;
	timeoutMs?: number;
	maxTokens?: number;
	usernames?: string[];
	fetchImpl?: typeof fetch;
}

interface ChatCompletion {
	choices?: Array<{ message?: { content?: string } }>;
}

/** Strip a model's habitual code fences or thinking blocks around a transcription. */
function cleanTranscript(text: string): string {
	return text
		.replace(/<think>[\s\S]*?<\/think>/g, "")
		.replace(/^```[a-z]*\n?|\n?```$/g, "")
		.trim();
}

export class VlmExtractor implements TextExtractor {
	readonly id = "vlm-qwen3.5-4b";
	readonly local = true as const;
	readonly #base: string;
	readonly #timeout: number;
	readonly #maxTokens: number;
	readonly #usernames: string[];
	readonly #fetch: typeof fetch;

	constructor(opts: VlmExtractorOptions = {}) {
		this.#base = opts.baseUrl ?? `http://127.0.0.1:${COUNCIL_VLM_PORT}`;
		const host = new URL(this.#base).hostname;
		if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
			throw new Error("the council VLM must be local (I14)");
		}
		this.#timeout = opts.timeoutMs ?? 6_000;
		this.#maxTokens = opts.maxTokens ?? 1024;
		this.#usernames = opts.usernames ?? [];
		this.#fetch = opts.fetchImpl ?? fetch;
	}

	async healthy(signal?: AbortSignal): Promise<boolean> {
		try {
			const res = await this.#fetch(`${this.#base}/health`, { signal: signal ?? AbortSignal.timeout(1_000) });
			return res.ok;
		} catch {
			return false;
		}
	}

	async extract({ window, mode, frame, signal }: TextExtractorInput): Promise<ExtractedText | null> {
		if (!frame || frame.width === 0 || frame.height === 0) return null;
		const png = Buffer.from(encodePng(frame)).toString("base64");
		const res = await this.#fetch(`${this.#base}/v1/chat/completions`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			signal: AbortSignal.any([signal, AbortSignal.timeout(this.#timeout)]),
			body: JSON.stringify({
				temperature: 0,
				max_tokens: mode === "scene" ? 120 : this.#maxTokens,
				messages: [
					{
						role: "user",
						content: [
							{ type: "image_url", image_url: { url: `data:image/png;base64,${png}` } },
							{ type: "text", text: mode === "scene" ? scenePrompt : regionPrompt },
						],
					},
				],
			}),
		});
		if (!res.ok) throw new Error(`council VLM HTTP ${res.status}`);
		const body = (await res.json()) as ChatCompletion;
		const text = cleanTranscript(body.choices?.[0]?.message?.content ?? "");
		if (!text) return null;
		// A scene summary is the model's description, not anyone's words: unknown authorship keeps it out of V.
		const segments =
			mode === "scene"
				? [{ text, authoredBy: "unknown" as const }]
				: segmentByAuthorship(text, window.class, this.#usernames);
		return { engine: this.id, segments };
	}
}

/** CPU fallback: tesseract 5 rus+eng on the region crop (≈2 s, CER ≈1 %). Regions only. */
export class TesseractExtractor implements TextExtractor {
	readonly id = "tesseract";
	readonly local = true as const;
	readonly #usernames: string[];

	constructor(usernames: string[] = []) {
		this.#usernames = usernames;
	}

	async extract({ window, mode, frame, signal }: TextExtractorInput): Promise<ExtractedText | null> {
		if (mode !== "region" || !frame || frame.width === 0) return null;
		const proc = Bun.spawn(["tesseract", "stdin", "stdout", "-l", "rus+eng", "--psm", "3"], {
			stdin: encodePpm(frame),
			stdout: "pipe",
			stderr: "ignore",
			timeout: 15_000,
			signal,
		});
		const [text, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
		if (code !== 0 || !text.trim()) return null;
		return { engine: this.id, segments: segmentByAuthorship(text.trim(), window.class, this.#usernames) };
	}
}

/** VLM first; on failure or timeout the tesseract read of the same crop. */
export class VlmWithOcrFallback implements TextExtractor {
	readonly id = "vlm+tesseract";
	readonly local = true as const;
	readonly #vlm: TextExtractor;
	readonly #ocr: TextExtractor;

	constructor(vlm: TextExtractor, ocr: TextExtractor) {
		this.#vlm = vlm;
		this.#ocr = ocr;
	}

	async extract(input: TextExtractorInput): Promise<ExtractedText | null> {
		try {
			return await this.#vlm.extract(input);
		} catch (error) {
			if (input.signal.aborted) throw error;
			return this.#ocr.extract(input);
		}
	}
}
