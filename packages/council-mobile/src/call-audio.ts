/**
 * Phone call audio over the sealed gateway channel: microphone → WebCodecs AudioEncoder (raw Opus, 48 kHz mono,
 * 20 ms) → gateway; gateway Opus → AudioDecoder → scheduled playback. Echo cancellation and noise suppression come
 * from the Android audio stack (getUserMedia constraints).
 */
const SAMPLE_RATE = 48_000;
const PLAYOUT_DELAY_S = 0.06;

interface TrackProcessor {
	readable: ReadableStream<AudioData>;
}
type TrackProcessorConstructor = new (init: { track: MediaStreamTrack }) => TrackProcessor;

/** MediaStreamTrackProcessor (Chrome 94+, insertable streams) is missing from the DOM lib. */
function trackProcessor(): TrackProcessorConstructor | null {
	const ctor: unknown = Reflect.get(globalThis, "MediaStreamTrackProcessor");
	// Shape per the W3C mediacapture-transform spec; the lib has no declaration to check against.
	return typeof ctor === "function" ? (ctor as TrackProcessorConstructor) : null;
}

export interface CallAudioSink {
	sendMic(packet: Uint8Array): void;
}

export class PhoneCallAudio {
	#stream: MediaStream | null = null;
	#encoder: AudioEncoder | null = null;
	#decoder: AudioDecoder | null = null;
	#context: AudioContext | null = null;
	#reader: ReadableStreamDefaultReader<AudioData> | null = null;
	#playhead = 0;
	#decodeTimestamp = 0;
	#muted = false;

	static supported(): boolean {
		return typeof AudioEncoder !== "undefined" && typeof AudioDecoder !== "undefined" && trackProcessor() !== null;
	}

	set muted(value: boolean) {
		this.#muted = value;
		for (const track of this.#stream?.getAudioTracks() ?? []) track.enabled = !value;
	}

	async start(sink: CallAudioSink): Promise<void> {
		if (!PhoneCallAudio.supported()) throw new Error("this browser lacks WebCodecs audio");
		const encoderConfig: AudioEncoderConfig = {
			codec: "opus",
			sampleRate: SAMPLE_RATE,
			numberOfChannels: 1,
			bitrate: 24_000,
		};
		const support = await AudioEncoder.isConfigSupported(encoderConfig);
		if (!support.supported) throw new Error("Opus encoding is not supported on this device");
		this.#context = new AudioContext({ sampleRate: SAMPLE_RATE, latencyHint: "interactive" });
		this.#stream = await navigator.mediaDevices.getUserMedia({
			audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
		});
		this.#encoder = new AudioEncoder({
			output: chunk => {
				const packet = new Uint8Array(chunk.byteLength);
				chunk.copyTo(packet);
				sink.sendMic(packet);
			},
			error: () => this.stop(),
		});
		const track = this.#stream.getAudioTracks()[0]!;
		const settings = track.getSettings();
		this.#encoder.configure({ ...encoderConfig, sampleRate: settings.sampleRate ?? SAMPLE_RATE });
		this.#decoder = new AudioDecoder({
			output: data => this.#play(data),
			error: () => this.stop(),
		});
		this.#decoder.configure({ codec: "opus", sampleRate: SAMPLE_RATE, numberOfChannels: 1 });
		const Processor = trackProcessor()!;
		this.#reader = new Processor({ track }).readable.getReader();
		void this.#pump();
	}

	async #pump(): Promise<void> {
		const reader = this.#reader;
		while (reader) {
			const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true as const }));
			if (done || !value) return;
			if (!this.#muted && this.#encoder?.state === "configured") this.#encoder.encode(value);
			value.close();
		}
	}

	/** Opus packet from the persona (speaker). */
	receive(packet: Uint8Array): void {
		if (this.#decoder?.state !== "configured") return;
		this.#decoder.decode(new EncodedAudioChunk({ type: "key", timestamp: this.#decodeTimestamp, data: packet }));
		this.#decodeTimestamp += 20_000;
	}

	#play(data: AudioData): void {
		const context = this.#context;
		if (!context) {
			data.close();
			return;
		}
		const buffer = context.createBuffer(1, data.numberOfFrames, data.sampleRate);
		data.copyTo(buffer.getChannelData(0), { planeIndex: 0, format: "f32-planar" });
		data.close();
		const source = context.createBufferSource();
		source.buffer = buffer;
		source.connect(context.destination);
		this.#playhead = Math.max(this.#playhead, context.currentTime + PLAYOUT_DELAY_S);
		source.start(this.#playhead);
		this.#playhead += buffer.duration;
	}

	stop(): void {
		void this.#reader?.cancel().catch(() => undefined);
		this.#reader = null;
		for (const track of this.#stream?.getTracks() ?? []) track.stop();
		this.#stream = null;
		if (this.#encoder && this.#encoder.state !== "closed") this.#encoder.close();
		if (this.#decoder && this.#decoder.state !== "closed") this.#decoder.close();
		this.#encoder = null;
		this.#decoder = null;
		void this.#context?.close().catch(() => undefined);
		this.#context = null;
		this.#playhead = 0;
	}
}
