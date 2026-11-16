/**
 * Frame-level speech onset/offset (Silero, 32 ms frames) and semantic
 * end-of-turn (Smart Turn v3) for council calls (spec §12):
 * - onset after `onsetFrames` consecutive speech frames (2 × 32 ms) drives ducking;
 * - after a short pause, Smart Turn decides whether the utterance is complete,
 *   replacing a fixed 600 ms silence endpointer; a hard silence cap bounds the wait.
 */

export const FRAME_SAMPLES = 512;
export const FRAME_MS = (FRAME_SAMPLES / 16_000) * 1000;

export interface SpeechFrameClassifier {
	probability(stream: string, frame: Float32Array): Promise<number>;
	reset(stream: string): Promise<void>;
}

export interface EndOfTurnModel {
	endOfTurn(audio: Float32Array): Promise<number>;
}

export interface OnsetOptions {
	stream: string;
	classifier: SpeechFrameClassifier;
	onsetFrames?: number;
	onsetThreshold?: number;
	offsetThreshold?: number;
	/** Silence frames before an end-of-turn check (5 × 32 ms; + ~100 ms warm Smart Turn ⇒ commit ≈ 260 ms after speech end). */
	pauseFrames?: number;
	/** Silence after which the turn is committed without the model (≈ 1.5 s). */
	maxSilenceFrames?: number;
	endOfTurn?: EndOfTurnModel;
	endOfTurnThreshold?: number;
	/** Clock (ms) for event timestamps; audio-clock based in tests. */
	now?: () => number;
	onOnset?: (atMs: number) => void;
	onSpeechFrame?: (atMs: number, speechMs: number) => void;
	onTurnEnd?: (utterance: Float32Array, atMs: number, reason: "smart_turn" | "silence_cap") => void;
}

/** Streams 16 kHz mono samples into fixed frames and tracks speech state. */
export class SpeechTurnTracker {
	readonly #o: Required<Omit<OnsetOptions, "endOfTurn" | "onOnset" | "onSpeechFrame" | "onTurnEnd">> &
		Pick<OnsetOptions, "endOfTurn" | "onOnset" | "onSpeechFrame" | "onTurnEnd">;
	#pending = new Float32Array(0);
	#speechRun = 0;
	#silenceRun = 0;
	#inSpeech = false;
	#speechStartMs = 0;
	#utterance: Float32Array[] = [];
	#speechEpoch = 0;
	#checking = false;
	#checkedAtSilence = -1;
	#queue: Promise<void> = Promise.resolve();

	constructor(opts: OnsetOptions) {
		this.#o = {
			onsetFrames: 2,
			onsetThreshold: 0.5,
			offsetThreshold: 0.35,
			pauseFrames: 5,
			maxSilenceFrames: 47,
			endOfTurnThreshold: 0.5,
			now: () => performance.timeOrigin + performance.now(),
			...opts,
		};
	}

	get inSpeech(): boolean {
		return this.#inSpeech;
	}

	/** Feed captured samples; frames are classified strictly in order. */
	push(samples: Float32Array): Promise<void> {
		const merged = new Float32Array(this.#pending.length + samples.length);
		merged.set(this.#pending);
		merged.set(samples, this.#pending.length);
		let off = 0;
		const frames: Float32Array[] = [];
		while (merged.length - off >= FRAME_SAMPLES) {
			frames.push(merged.slice(off, off + FRAME_SAMPLES));
			off += FRAME_SAMPLES;
		}
		this.#pending = merged.slice(off);
		for (const frame of frames) this.#queue = this.#queue.then(() => this.#frame(frame));
		return this.#queue;
	}

	async reset(): Promise<void> {
		await this.#queue;
		this.#pending = new Float32Array(0);
		this.#speechRun = 0;
		this.#silenceRun = 0;
		this.#inSpeech = false;
		this.#utterance = [];
		await this.#o.classifier.reset(this.#o.stream);
	}

	async #frame(frame: Float32Array): Promise<void> {
		const p = await this.#o.classifier.probability(this.#o.stream, frame);
		const at = this.#o.now();
		if (this.#inSpeech || this.#utterance.length > 0) this.#utterance.push(frame);
		if (p >= this.#o.onsetThreshold) {
			this.#speechRun++;
			this.#silenceRun = 0;
			this.#checkedAtSilence = -1;
			if (!this.#inSpeech && this.#speechRun >= this.#o.onsetFrames) {
				this.#inSpeech = true;
				this.#speechEpoch++;
				this.#speechStartMs = at - (this.#o.onsetFrames - 1) * FRAME_MS;
				if (this.#utterance.length === 0) this.#utterance.push(frame);
				this.#o.onOnset?.(at);
			}
			if (this.#inSpeech) this.#o.onSpeechFrame?.(at, at - this.#speechStartMs + FRAME_MS);
			return;
		}
		if (p < this.#o.offsetThreshold || !this.#inSpeech) {
			this.#speechRun = 0;
			if (this.#utterance.length === 0) return;
			this.#silenceRun++;
			this.#inSpeech = false;
		}
		if (this.#silenceRun >= this.#o.maxSilenceFrames) {
			this.#commit(at, "silence_cap");
			return;
		}
		if (
			this.#silenceRun >= this.#o.pauseFrames &&
			this.#o.endOfTurn &&
			!this.#checking &&
			this.#checkedAtSilence < 0
		) {
			// Off the frame lane: onset detection must not wait behind a Smart Turn inference.
			this.#checking = true;
			this.#checkedAtSilence = this.#silenceRun;
			const epoch = this.#speechEpoch;
			void this.#o.endOfTurn
				.endOfTurn(concat(this.#utterance))
				.then(prob => {
					const stillPaused = epoch === this.#speechEpoch && !this.#inSpeech && this.#utterance.length > 0;
					if (prob >= this.#o.endOfTurnThreshold && stillPaused) this.#commit(this.#o.now(), "smart_turn");
				})
				.catch(() => {
					// Model failure falls back to the silence cap.
				})
				.finally(() => {
					this.#checking = false;
				});
		}
	}

	#commit(at: number, reason: "smart_turn" | "silence_cap"): void {
		const audio = concat(this.#utterance);
		this.#utterance = [];
		this.#silenceRun = 0;
		this.#checkedAtSilence = -1;
		this.#o.onTurnEnd?.(audio, at, reason);
	}
}

function concat(chunks: Float32Array[]): Float32Array {
	let n = 0;
	for (const c of chunks) n += c.length;
	const out = new Float32Array(n);
	let off = 0;
	for (const c of chunks) {
		out.set(c, off);
		off += c.length;
	}
	return out;
}
