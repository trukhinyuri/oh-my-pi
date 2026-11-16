/**
 * Russian + English persona voices (TtsRuProbe, 31.10): Qwen3-TTS-12Hz-1.7B-Base
 * on faster-qwen3-tts 0.5.4 (Apache-2.0), one cloned voice for both languages,
 * true incremental streaming (chunk_size 4 ≈ 0.33–0.39 s to first audio idle,
 * RTF ≈ 0.85). Runs as a resident server (`omp-council-tts.service`) on a 0600
 * unix socket; this module is its client and the `TtsEngine` over it. Under GPU
 * contention (RTF > 1 for an utterance) the next utterances use the 0.6B model;
 * the 1.7B model is retried after a cool-down.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import type { TtsChunk, TtsEngine, TtsEngineOpenOptions, TtsEngineStream } from "./tts-engine";

export const QWEN_TTS_SOCKET = "omp-council-tts.sock";
export type QwenModelSize = "1.7B" | "0.6B";

/** Wire protocol (newline-delimited JSON both ways; PCM is base64 int16 mono). */
export type QwenTtsRequest =
	| { id: string; op: "hello" }
	| {
			id: string;
			op: "synth";
			text: string;
			language: "Russian" | "English";
			model: QwenModelSize;
			chunk_size: number;
			ref_audio: string;
			ref_text: string;
	  }
	| { id: string; op: "cancel"; target: string };

export type QwenTtsResponse =
	| { id: string; type: "hello"; models: QwenModelSize[]; device: string; protocol: 1 }
	| { id: string; type: "chunk"; sr: number; pcm: string }
	| {
			id: string;
			type: "done";
			audio_s: number;
			synth_s: number;
			ttfa_s: number;
			model: QwenModelSize;
			cancelled: boolean;
	  }
	| { id: string; type: "error"; error: string };

export function decodePcm16Base64(b64: string): Float32Array {
	const bytes = Buffer.from(b64, "base64");
	const n = Math.floor(bytes.length / 2);
	const out = new Float32Array(n);
	for (let i = 0; i < n; i++) out[i] = bytes.readInt16LE(i * 2) / 32768;
	return out;
}

/**
 * Fallback policy: an utterance that synthesised slower than real time (RTF > 1)
 * moves the next ones to the 0.6B model; after `retryMs` the 1.7B model is tried again.
 */
export class QwenModelSelector {
	#current: QwenModelSize = "1.7B";
	#fellBackAt = 0;
	readonly #retryMs: number;
	readonly #now: () => number;

	constructor(opts: { retryMs?: number; now?: () => number } = {}) {
		this.#retryMs = opts.retryMs ?? 5 * 60_000;
		this.#now = opts.now ?? Date.now;
	}

	get current(): QwenModelSize {
		if (this.#current === "0.6B" && this.#now() - this.#fellBackAt >= this.#retryMs) this.#current = "1.7B";
		return this.#current;
	}

	/** Record one finished utterance; returns the model to use next. */
	observe(model: QwenModelSize, audioSeconds: number, synthSeconds: number): QwenModelSize {
		if (audioSeconds > 0.3 && synthSeconds / audioSeconds > 1 && model === "1.7B") {
			this.#current = "0.6B";
			this.#fellBackAt = this.#now();
		}
		return this.current;
	}

	get degraded(): string | null {
		return this.current === "0.6B"
			? "GPU contention: persona voices use Qwen3-TTS 0.6B (RTF of 1.7B exceeded 1)"
			: null;
	}
}

/** Reference voice for cloning: audio file + its exact transcript. */
export interface VoiceReference {
	audioPath: string;
	text: string;
}

export interface QwenTtsEngineOptions {
	socketPath: string;
	/** Resolve a persona voice (`voiceId` / reference audio) to a clone reference. */
	reference: (opts: TtsEngineOpenOptions) => Promise<VoiceReference>;
	selector?: QwenModelSelector;
	chunkSize?: number;
	connect?: (socketPath: string) => Promise<QwenTtsConnection>;
	onDegraded?: (message: string | null) => void;
}

export interface QwenTtsConnection {
	send(req: QwenTtsRequest): void;
	onMessage(cb: (msg: QwenTtsResponse) => void): () => void;
	close(): void;
}

/** One NDJSON connection to the TTS server. */
export async function connectQwenTts(socketPath: string): Promise<QwenTtsConnection> {
	const listeners = new Set<(msg: QwenTtsResponse) => void>();
	let buffer = "";
	const { promise, resolve, reject } = Promise.withResolvers<QwenTtsConnection>();
	await Bun.connect({
		unix: socketPath,
		socket: {
			open(socket) {
				resolve({
					send: req => {
						socket.write(`${JSON.stringify(req)}\n`);
					},
					onMessage: cb => {
						listeners.add(cb);
						return () => listeners.delete(cb);
					},
					close: () => socket.end(),
				});
			},
			data(_socket, chunk) {
				buffer += chunk.toString("utf8");
				let nl = buffer.indexOf("\n");
				while (nl >= 0) {
					const line = buffer.slice(0, nl);
					buffer = buffer.slice(nl + 1);
					nl = buffer.indexOf("\n");
					if (!line.trim()) continue;
					let msg: QwenTtsResponse;
					try {
						msg = JSON.parse(line) as QwenTtsResponse;
					} catch {
						continue;
					}
					for (const cb of listeners) cb(msg);
				}
			},
			connectError(_socket, error) {
				reject(error);
			},
		},
	}).catch(reject);
	return promise;
}

let seq = 0;

export class QwenTtsEngine implements TtsEngine {
	readonly id = "qwen3-tts";
	readonly languages = ["ru", "en"] as const;
	readonly #o: QwenTtsEngineOptions;
	readonly #selector: QwenModelSelector;

	constructor(opts: QwenTtsEngineOptions) {
		this.#o = opts;
		this.#selector = opts.selector ?? new QwenModelSelector();
	}

	get selector(): QwenModelSelector {
		return this.#selector;
	}

	/** Voices are clones of persona reference audio; there is no fixed speaker list. */
	voices(): Array<{ id: string; label: string; language: string }> {
		return [];
	}

	available(): boolean {
		return fs.existsSync(this.#o.socketPath);
	}

	open(opts: TtsEngineOpenOptions): TtsEngineStream {
		const queue: string[] = [];
		let ended = false;
		let wake: (() => void) | null = null;
		const kick = () => {
			wake?.();
			wake = null;
		};
		const self = this;
		async function* chunks(): AsyncIterable<TtsChunk> {
			const reference = await self.#o.reference(opts);
			const conn = await (self.#o.connect ?? connectQwenTts)(self.#o.socketPath);
			try {
				for (;;) {
					if (opts.signal.aborted) return;
					const text = queue.shift();
					if (text === undefined) {
						if (ended) return;
						const { promise, resolve } = Promise.withResolvers<void>();
						wake = resolve;
						await promise;
						continue;
					}
					yield* self.#synth(conn, text, reference, opts.signal);
				}
			} finally {
				conn.close();
			}
		}
		return {
			push: clause => {
				queue.push(clause);
				kick();
			},
			end: () => {
				ended = true;
				kick();
			},
			chunks: chunks(),
		};
	}

	async *#synth(
		conn: QwenTtsConnection,
		text: string,
		ref: VoiceReference,
		signal: AbortSignal,
	): AsyncIterable<TtsChunk> {
		const id = `q${++seq}`;
		const model = this.#selector.current;
		const pending: QwenTtsResponse[] = [];
		let wake: (() => void) | null = null;
		const off = conn.onMessage(msg => {
			if (msg.id !== id) return;
			pending.push(msg);
			wake?.();
			wake = null;
		});
		const onAbort = () => conn.send({ id: `${id}-c`, op: "cancel", target: id });
		signal.addEventListener("abort", onAbort, { once: true });
		conn.send({
			id,
			op: "synth",
			text,
			language: /[\u0400-\u04FF]/.test(text) ? "Russian" : "English",
			model,
			chunk_size: this.#o.chunkSize ?? 4,
			ref_audio: ref.audioPath,
			ref_text: ref.text,
		});
		try {
			for (;;) {
				const msg = pending.shift();
				if (!msg) {
					const { promise, resolve } = Promise.withResolvers<void>();
					wake = resolve;
					await promise;
					continue;
				}
				if (msg.type === "chunk") {
					yield { text, pcm: decodePcm16Base64(msg.pcm), sampleRate: msg.sr };
				} else if (msg.type === "done") {
					if (!msg.cancelled) {
						this.#selector.observe(msg.model, msg.audio_s, msg.synth_s);
						this.#o.onDegraded?.(this.#selector.degraded);
					}
					return;
				} else if (msg.type === "error") {
					throw new Error(`qwen3-tts: ${msg.error}`);
				}
			}
		} finally {
			off();
			signal.removeEventListener("abort", onAbort);
		}
	}
}

/**
 * Default reference when a persona has no recorded voice: a short English line
 * spoken by the persona's Kokoro voice (Apache-2.0 output), cached as WAV +
 * transcript; Qwen clones it cross-lingually for Russian (TtsRuProbe: ruM→en 0.72).
 */
export const KOKORO_REFERENCE_TEXT =
	"Hi, I'm here. Tell me what you're working on, and I'll take a careful look with you.";

export function referenceCachePaths(dir: string, kokoroVoice: string): VoiceReference {
	const base = path.join(dir, `kokoro-${kokoroVoice.replace(/[^A-Za-z0-9_-]/g, "")}`);
	return { audioPath: `${base}.wav`, text: KOKORO_REFERENCE_TEXT };
}

export function logQwenDegraded(message: string | null): void {
	if (message) logger.warn(`council tts: ${message}`);
}
