/**
 * Audio endpoints of a council call: the local mic (PipeWire echo-cancel source
 * selected as the default input by `omp council install`) and speaker, or a
 * paired phone through the mobile gateway. Controls are enforced here (I11):
 * `mute` drops every captured frame before VAD/STT; `deaf` drops every persona
 * frame before the speaker.
 */
import { AudioCapture } from "@oh-my-pi/pi-natives";
import { StreamingAudioPlayer } from "../../tts/streaming-player";

export interface AudioSource {
	/** Deliver 16 kHz mono float frames until stopped. */
	start(onAudio: (samples: Float32Array) => void, onError: (error: Error) => void): void;
	stop(): void;
}

export interface AudioSink {
	write(pcm: Float32Array, sampleRate: number): void;
	setGain(gain: number): void;
	/** Drop queued audio now (barge-in stop). */
	stop(): void;
	/** Resolve once everything queued has played. */
	drain(): Promise<void>;
}

export class NativeMicSource implements AudioSource {
	#capture: { stop(): void } | null = null;

	start(onAudio: (samples: Float32Array) => void, onError: (error: Error) => void): void {
		this.#capture = new AudioCapture(16_000, (error: Error | null, samples: Float32Array) => {
			if (error) onError(error);
			else if (samples.length) onAudio(samples);
		});
	}

	stop(): void {
		this.#capture?.stop();
		this.#capture = null;
	}
}

/**
 * A named PipeWire source (the echo-cancelled mic) read through `pw-record` as raw
 * 16 kHz mono f32. `node.dont-fallback` stops PipeWire from silently recording the
 * default mic when the node disappears; the caller verified the node exists.
 */
export class PipeWireSource implements AudioSource {
	readonly #node: string;
	#proc: Bun.Subprocess<"ignore", "pipe", "ignore"> | null = null;

	constructor(node: string) {
		this.#node = node;
	}

	start(onAudio: (samples: Float32Array) => void, onError: (error: Error) => void): void {
		const proc = Bun.spawn(
			[
				"pw-record",
				"--target",
				this.#node,
				"-P",
				"{ node.dont-fallback = true }",
				"--rate",
				"16000",
				"--channels",
				"1",
				"--format",
				"f32",
				"--latency",
				"20ms",
				"--raw",
				"-",
			],
			{ stdin: "ignore", stdout: "pipe", stderr: "ignore" },
		);
		this.#proc = proc;
		void (async () => {
			let carry = new Uint8Array(0);
			try {
				for await (const chunk of proc.stdout) {
					const bytes = carry.length ? concatBytes(carry, chunk) : chunk;
					const usable = bytes.length - (bytes.length % 4);
					if (usable > 0) onAudio(new Float32Array(bytes.slice(0, usable).buffer));
					carry = bytes.slice(usable);
				}
				if (this.#proc === proc)
					onError(new Error(`pw-record for ${this.#node} ended (exit ${await proc.exited})`));
			} catch (error) {
				if (this.#proc === proc) onError(error instanceof Error ? error : new Error(String(error)));
			}
		})();
	}

	stop(): void {
		const proc = this.#proc;
		this.#proc = null;
		proc?.kill();
	}
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
	const out = new Uint8Array(a.length + b.length);
	out.set(a);
	out.set(b, a.length);
	return out;
}

/** Default speaker; a fresh native player per persona turn (players are single-use after stop). */
export class NativeSpeakerSink implements AudioSink {
	#player: StreamingAudioPlayer | null = null;
	#rate = 0;
	#gain = 1;

	write(pcm: Float32Array, sampleRate: number): void {
		if (!this.#player || this.#rate !== sampleRate) {
			this.#player?.stop();
			this.#player = new StreamingAudioPlayer();
			this.#player.start(sampleRate);
			this.#player.setGain(this.#gain);
			this.#rate = sampleRate;
		}
		this.#player.write(pcm);
	}

	setGain(gain: number): void {
		this.#gain = gain;
		this.#player?.setGain(gain);
	}

	stop(): void {
		this.#player?.stop();
		this.#player = null;
	}

	async drain(): Promise<void> {
		const player = this.#player;
		this.#player = null;
		await player?.end();
	}
}

/** Linear resampler (quality is ample for 16k↔24k↔48k speech paths). */
export function resampleLinear(input: Float32Array, from: number, to: number): Float32Array {
	if (from === to || input.length === 0) return input;
	const outLen = Math.max(1, Math.round((input.length * to) / from));
	const out = new Float32Array(outLen);
	const step = from / to;
	for (let i = 0; i < outLen; i++) {
		const pos = i * step;
		const i0 = Math.floor(pos);
		const i1 = Math.min(input.length - 1, i0 + 1);
		const frac = pos - i0;
		out[i] = input[Math.min(i0, input.length - 1)] * (1 - frac) + input[i1] * frac;
	}
	return out;
}

export function int16ToFloat(pcm: Int16Array): Float32Array {
	const out = new Float32Array(pcm.length);
	for (let i = 0; i < pcm.length; i++) out[i] = pcm[i] / 32768;
	return out;
}

export function floatToInt16(pcm: Float32Array): Int16Array {
	const out = new Int16Array(pcm.length);
	for (let i = 0; i < pcm.length; i++) out[i] = Math.max(-32768, Math.min(32767, Math.round(pcm[i] * 32767)));
	return out;
}
