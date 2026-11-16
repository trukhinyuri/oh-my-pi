/**
 * One council voice call (spec §6 Voice, §12): mic → controls (mute) → onset
 * detector + Smart Turn → resident STT (Parakeet) → persona reply streamed by
 * clause → TTS engine → controls (deaf) → speaker, with barge-in (duck ≤150 ms,
 * stop ≤600 ms, truncate to played audio). STT is fed only while the persona is
 * silent or after a barge-in onset, so the persona's own voice never becomes
 * Yuri's words (I13). Transcripts of a confirmed call are Yuri's speech but the
 * channel is `voice`: consequential commands are never accepted from it.
 */
import { BargeInController } from "./barge-in";
import { ClauseSplitter, detectSpeechLanguage } from "./clauses";
import type { AudioSink, AudioSource } from "./audio-io";
import { FRAME_SAMPLES, type SpeechTurnTracker } from "./onset";
import type { TtsEngineRegistry } from "./tts-engine";

export interface SttStream {
	pushAudio(audio: Float32Array): void;
	stop(): Promise<string>;
	cancel(): void;
}

export type SttStreamFactory = (onPartial: (text: string) => void) => SttStream;

export interface CallPersonaVoice {
	personaId: string;
	engine: string;
	voiceId: string;
	speed: number;
	referenceAudio?: string;
}

export type CallTimingKind = "speech_end" | "first_audio" | "first_verdict_sentence" | "duck" | "stop";

export interface CallEvents {
	caption(c: { personaId?: string; text: string; final: boolean }): void;
	timing(kind: CallTimingKind, atMs: number): void;
	state(state: "connecting" | "active" | "reconnecting" | "ended"): void;
	/** A persona turn finished (possibly truncated by barge-in) — persisted by the daemon. */
	personaTurn(personaId: string, text: string, truncated: boolean): void;
	userTurn(text: string): void;
	warning(message: string): void;
}

/** Persona reply as text deltas; aborted on barge-in stop. `verdict` marks verdict-bearing sentences for timing. */
export type ReplyFn = (
	utterance: string,
	signal: AbortSignal,
) => AsyncIterable<{ text: string; verdictBearing?: boolean }>;

export interface CallControls {
	muted(): boolean;
	deafened(): boolean;
}

export interface CallSessionOptions {
	callId: string;
	voice: () => CallPersonaVoice;
	source: AudioSource;
	sink: AudioSink;
	tracker: (handlers: {
		onOnset: (at: number) => void;
		onSpeechFrame: (at: number, speechMs: number) => void;
		onTurnEnd: (audio: Float32Array, at: number) => void;
	}) => SpeechTurnTracker;
	stt: SttStreamFactory;
	tts: TtsEngineRegistry;
	reply: ReplyFn;
	controls: CallControls;
	events: CallEvents;
	now?: () => number;
	/** Audio kept before an onset so the first syllable reaches STT. */
	preRollFrames?: number;
}

interface PlayedClause {
	text: string;
	startMs: number;
	durationMs: number;
}

export class CallSession {
	readonly #o: CallSessionOptions;
	readonly #now: () => number;
	readonly #tracker: SpeechTurnTracker;
	readonly #barge: BargeInController;
	#sttActive = true;
	#stt: SttStream | null = null;
	#preRoll: Float32Array[] = [];
	#generation: AbortController | null = null;
	#played: PlayedClause[] = [];
	#playheadMs = 0;
	#turnText = "";
	#turnTruncated = false;
	#ended = false;
	#droppedMicFrames = 0;
	#droppedSpeakerChunks = 0;

	constructor(opts: CallSessionOptions) {
		this.#o = opts;
		this.#now = opts.now ?? (() => performance.timeOrigin + performance.now());
		this.#barge = new BargeInController({
			setGain: g => opts.sink.setGain(g),
			stopPlayback: () => opts.sink.stop(),
			cancelGeneration: () => this.#generation?.abort(),
			truncateToPlayed: () => this.#truncate(),
			setSttActive: active => {
				this.#sttActive = active;
				if (!active) this.#cancelStt();
			},
			timing: (kind, at) => opts.events.timing(kind, at),
		});
		this.#tracker = opts.tracker({
			onOnset: at => this.#onOnset(at),
			onSpeechFrame: (at, ms) => this.#barge.userSpeaking(at, ms),
			onTurnEnd: (audio, at) => void this.#onTurnEnd(audio, at),
		});
	}

	/** A persona reply is being generated or played: GPU work for perception/salience should wait. */
	get speaking(): boolean {
		return this.#generation !== null;
	}

	get droppedMicFrames(): number {
		return this.#droppedMicFrames;
	}

	get droppedSpeakerChunks(): number {
		return this.#droppedSpeakerChunks;
	}

	start(): void {
		this.#o.events.state("connecting");
		this.#o.source.start(
			samples => this.ingest(samples),
			error => this.#o.events.warning(`microphone: ${error.message}`),
		);
		this.#o.events.state("active");
	}

	/** Capture path; public so the phone gateway and bench injection feed the same gate. */
	ingest(samples: Float32Array): void {
		if (this.#ended) return;
		// I11: a muted mic frame is dropped before VAD, STT or any buffer.
		if (this.#o.controls.muted()) {
			this.#droppedMicFrames++;
			this.#preRoll = [];
			return;
		}
		this.#preRoll.push(samples);
		const keep = (this.#o.preRollFrames ?? 10) * FRAME_SAMPLES;
		let total = this.#preRoll.reduce((n, c) => n + c.length, 0);
		while (total > keep && this.#preRoll.length > 1) total -= this.#preRoll.shift()!.length;
		if (this.#stt) this.#stt.pushAudio(samples);
		void this.#tracker.push(samples);
	}

	#onOnset(at: number): void {
		this.#barge.userOnset(at);
		if (this.#sttActive && !this.#stt) {
			this.#stt = this.#o.stt(text => {
				this.#barge.userPartial(text);
				this.#o.events.caption({ text, final: false });
			});
			for (const chunk of this.#preRoll) this.#stt.pushAudio(chunk);
		}
	}

	#cancelStt(): void {
		this.#stt?.cancel();
		this.#stt = null;
	}

	async #onTurnEnd(_audio: Float32Array, at: number): Promise<void> {
		this.#barge.userSpeechEnded();
		const stt = this.#stt;
		this.#stt = null;
		if (!stt) return; // speech while STT was suppressed (own TTS): never treated as Yuri's words
		const text = (await stt.stop()).trim();
		if (!text || this.#ended) return;
		this.#o.events.timing("speech_end", at);
		this.#o.events.caption({ text, final: true });
		this.#o.events.userTurn(text);
		await this.#respond(text);
	}

	async #respond(utterance: string): Promise<void> {
		this.#generation?.abort();
		const generation = new AbortController();
		this.#generation = generation;
		const voice = this.#o.voice();
		const splitter = new ClauseSplitter();
		this.#played = [];
		this.#playheadMs = this.#now();
		this.#turnText = "";
		this.#turnTruncated = false;
		let firstAudio = true;
		let firstVerdict = true;
		const speakClause = async (clause: string, verdictBearing: boolean) => {
			if (generation.signal.aborted) return;
			this.#o.events.caption({ personaId: voice.personaId, text: clause, final: true });
			this.#turnText += (this.#turnText ? " " : "") + clause;
			const engine = this.#o.tts.resolve(voice.engine, detectSpeechLanguage(clause));
			if (!engine) {
				this.#o.events.warning(`no local TTS engine speaks ${detectSpeechLanguage(clause)}; captions only`);
				return;
			}
			const stream = engine.open({
				voiceId: voice.voiceId,
				speed: voice.speed,
				signal: generation.signal,
				personaId: voice.personaId,
				...(voice.referenceAudio ? { referenceAudio: voice.referenceAudio } : {}),
			});
			stream.push(clause);
			stream.end();
			for await (const chunk of stream.chunks) {
				if (generation.signal.aborted) return;
				// I11: `deaf` (Audio off) drops persona audio before the speaker; captions continue.
				if (this.#o.controls.deafened()) {
					this.#droppedSpeakerChunks++;
					continue;
				}
				if (firstAudio) {
					firstAudio = false;
					this.#barge.personaStarted();
					this.#o.events.timing("first_audio", this.#now());
				}
				if (verdictBearing && firstVerdict) {
					firstVerdict = false;
					this.#o.events.timing("first_verdict_sentence", this.#now());
				}
				const durationMs = (chunk.pcm.length / chunk.sampleRate) * 1000;
				const startMs = Math.max(this.#playheadMs, this.#now());
				this.#played.push({ text: chunk.text || clause, startMs, durationMs });
				this.#playheadMs = startMs + durationMs;
				this.#o.sink.write(chunk.pcm, chunk.sampleRate);
			}
		};
		try {
			for await (const delta of this.#o.reply(utterance, generation.signal)) {
				if (generation.signal.aborted) break;
				for (const clause of splitter.push(delta.text)) await speakClause(clause, Boolean(delta.verdictBearing));
			}
			if (!generation.signal.aborted) {
				for (const clause of splitter.flush()) await speakClause(clause, false);
				await this.#o.sink.drain();
			}
		} catch (error) {
			if (!generation.signal.aborted)
				this.#o.events.warning(`reply failed: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			if (this.#generation === generation) this.#generation = null;
			this.#barge.personaFinished();
			if (this.#turnText) this.#o.events.personaTurn(voice.personaId, this.#turnText, this.#turnTruncated);
		}
	}

	/** Truncate the persona turn to the clauses (and the proportional part of the current one) actually heard. */
	#truncate(): void {
		const now = this.#now();
		const heard: string[] = [];
		for (const c of this.#played) {
			if (now >= c.startMs + c.durationMs) heard.push(c.text);
			else if (now > c.startMs) {
				const words = c.text.split(/\s+/);
				const n = Math.floor((words.length * (now - c.startMs)) / c.durationMs);
				if (n > 0) heard.push(`${words.slice(0, n).join(" ")}…`);
				break;
			} else break;
		}
		this.#turnText = heard.join(" ");
		this.#turnTruncated = true;
	}

	async end(): Promise<void> {
		if (this.#ended) return;
		this.#ended = true;
		this.#generation?.abort();
		this.#cancelStt();
		this.#o.source.stop();
		this.#o.sink.stop();
		await this.#tracker.reset();
		this.#o.events.state("ended");
	}
}
