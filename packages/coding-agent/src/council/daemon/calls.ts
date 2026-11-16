/**
 * Call manager: one live `CallSession` per call, sharing the resident voice
 * models (Silero + Smart Turn), Parakeet STT and the TTS engines. Calls run only
 * on the live daemon (audio is live-lock work, spec §6). Audio endpoints can be
 * the local mic/speaker or a paired phone through the gateway; the same
 * controls gate applies to both.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { sttClient } from "../../stt/asr-client";
import { DEFAULT_STT_MODEL_KEY } from "../../stt/models";
import type { CouncilBrain } from "../contracts";
import type { CouncilEvent } from "../ipc-protocol";
import type { ChatMessage, Install, Persona } from "../types";
import {
	type AudioSink,
	type AudioSource,
	floatToInt16,
	int16ToFloat,
	NativeSpeakerSink,
	resampleLinear,
} from "../voice/audio-io";
import { CallSession } from "../voice/call";
import { type EndOfTurnModel, type SpeechFrameClassifier, SpeechTurnTracker } from "../voice/onset";
import type { TtsEngineRegistry } from "../voice/tts-engine";
import type { ChatStore } from "./chat-store";
import type { ControlsStore } from "./controls";
import type { PerceptionBuffer } from "./conversation";
import { appendJsonl } from "./jsonl";

export interface CallAudioLinkLike {
	mic(pcm: Int16Array): void;
	close(): void;
}

/** Decode a PCM16 WAV into 16 kHz mono float (bench injection, voice notes). */
export function decodeWav16k(bytes: Uint8Array): Float32Array {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const tag = (o: number) => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
	if (tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("not a WAV file");
	let off = 12;
	let channels = 1;
	let rate = 16_000;
	let bits = 16;
	let data: Uint8Array | null = null;
	while (off + 8 <= bytes.length) {
		const id = tag(off);
		const size = view.getUint32(off + 4, true);
		if (id === "fmt ") {
			if (view.getUint16(off + 8, true) !== 1) throw new Error("only PCM WAV is supported");
			channels = view.getUint16(off + 10, true);
			rate = view.getUint32(off + 12, true);
			bits = view.getUint16(off + 22, true);
		} else if (id === "data") {
			data = bytes.subarray(off + 8, off + 8 + size);
		}
		off += 8 + size + (size % 2);
	}
	if (!data || bits !== 16) throw new Error("WAV needs a 16-bit PCM data chunk");
	const frames = Math.floor(data.length / (2 * channels));
	const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
	const mono = new Float32Array(frames);
	for (let i = 0; i < frames; i++) {
		let s = 0;
		for (let c = 0; c < channels; c++) s += dv.getInt16((i * channels + c) * 2, true);
		mono[i] = s / channels / 32768;
	}
	return resampleLinear(mono, rate, 16_000);
}

/** Sink that can be retargeted (local speaker ↔ phone) mid-call. */
class SwitchableSink implements AudioSink {
	constructor(public target: AudioSink) {}
	write(pcm: Float32Array, sampleRate: number): void {
		this.target.write(pcm, sampleRate);
	}
	setGain(gain: number): void {
		this.target.setGain(gain);
	}
	stop(): void {
		this.target.stop();
	}
	drain(): Promise<void> {
		return this.target.drain();
	}
}

class PhoneSink implements AudioSink {
	#gain = 1;
	constructor(readonly speaker: (pcm: Int16Array) => void) {}
	write(pcm: Float32Array, sampleRate: number): void {
		const scaled = this.#gain === 1 ? pcm : pcm.map(v => v * this.#gain);
		this.speaker(floatToInt16(resampleLinear(scaled, sampleRate, 48_000)));
	}
	setGain(gain: number): void {
		this.#gain = gain;
	}
	stop(): void {}
	async drain(): Promise<void> {}
}

interface LiveCall {
	callId: string;
	chatId: string;
	personaIds: string[];
	startedAt: number;
	session: CallSession;
	sink: SwitchableSink;
	source: AudioSource;
	transcriptPath: string;
	voiceOverride: Record<string, { voiceId?: string; speed?: number; language?: string }>;
	ended?: { durationMs: number; transcriptPath: string };
}

export interface CallManagerDeps {
	install: Install;
	callsDir: string;
	brain: CouncilBrain;
	chats: ChatStore;
	controls: ControlsStore;
	perception: PerceptionBuffer;
	personas: (ids: string[]) => Promise<Persona[]>;
	tts: TtsEngineRegistry;
	voiceModels: SpeechFrameClassifier & EndOfTurnModel & { start(): Promise<void> };
	publish: (event: CouncilEvent) => void;
	isLive: () => boolean;
	/** Capture source: the echo-cancelled PipeWire node when available, else the default mic. */
	micSource: () => AudioSource;
}

export class CallManager {
	readonly #d: CallManagerDeps;
	#calls = new Map<string, LiveCall>();

	constructor(deps: CallManagerDeps) {
		this.#d = deps;
	}

	active(): LiveCall[] {
		return [...this.#calls.values()].filter(c => !c.ended);
	}

	/** Some persona is generating or playing speech: defer the daemon's own GPU work (TtsRuProbe contention). */
	speechActive(): boolean {
		return this.active().some(c => c.session.speaking);
	}

	inCall(personaId: string): boolean {
		return this.active().some(c => c.personaIds.includes(personaId));
	}

	async start(chatId: string): Promise<{ callId: string }> {
		if (!this.#d.isLive()) throw new Error("calls run on the live daemon; switch Облако/Локально to this install");
		const chat = this.#d.chats.getChat(chatId);
		await this.#d.voiceModels.start();
		const callId = crypto.randomUUID();
		fs.mkdirSync(this.#d.callsDir, { recursive: true, mode: 0o700 });
		const transcriptPath = path.join(this.#d.callsDir, `${callId}.jsonl`);
		const personas = await this.#d.personas(chat.personaIds);
		const lead = personas[0];
		if (!lead) throw new Error("chat has no personas");
		const sink = new SwitchableSink(new NativeSpeakerSink());
		const source = this.#d.micSource();
		const call: LiveCall = {
			callId,
			chatId,
			personaIds: chat.personaIds,
			startedAt: Date.now(),
			session: null as unknown as CallSession,
			sink,
			source,
			transcriptPath,
			voiceOverride: {},
		};
		const publish = (e: Omit<Extract<CouncilEvent, { topic: "call" }>, "topic" | "callId">) =>
			this.#d.publish({ topic: "call", callId, ...e } as CouncilEvent);
		const log = (rec: Record<string, unknown>) =>
			void appendJsonl(transcriptPath, { at: new Date().toISOString(), ...rec });
		call.session = new CallSession({
			callId,
			source,
			sink,
			voice: () => {
				const o = call.voiceOverride[lead.id] ?? {};
				return {
					personaId: lead.id,
					engine: lead.voice.engine,
					voiceId: o.voiceId ?? lead.voice.voiceId,
					speed: o.speed ?? lead.voice.speed,
					...(lead.voice.referenceAudio ? { referenceAudio: lead.voice.referenceAudio } : {}),
				};
			},
			tracker: h =>
				new SpeechTurnTracker({
					stream: callId,
					classifier: this.#d.voiceModels,
					endOfTurn: this.#d.voiceModels,
					onOnset: h.onOnset,
					onSpeechFrame: h.onSpeechFrame,
					onTurnEnd: (audio, at) => h.onTurnEnd(audio, at),
				}),
			stt: onPartial => sttClient.startStream(DEFAULT_STT_MODEL_KEY, { onPartial }),
			tts: this.#d.tts,
			controls: {
				muted: () => call.personaIds.every(id => this.#d.controls.effective(id).mute),
				deafened: () => this.#d.controls.effective(lead.id).deaf,
			},
			reply: (utterance, signal) => this.#reply(lead, chatId, utterance, signal),
			events: {
				caption: c => publish({ state: "active", caption: c }),
				timing: (kind, atMs) => publish({ state: "active", timing: { kind, atMs } }),
				state: state => publish({ state }),
				personaTurn: (personaId, text, truncated) => {
					log({ role: "persona", personaId, text, truncated });
					void this.#d.chats
						.appendPersonaMessage(chatId, personaId, { text, status: "sent" })
						.then(m => this.#d.publish({ topic: "chat", message: m }));
				},
				userTurn: text => log({ role: "yuri", text }),
				warning: message => log({ role: "system", warning: message }),
			},
		});
		this.#calls.set(callId, call);
		call.session.start();
		return { callId };
	}

	async *#reply(
		persona: Persona,
		chatId: string,
		utterance: string,
		signal: AbortSignal,
	): AsyncIterable<{ text: string; verdictBearing?: boolean }> {
		const { message } = await this.#d.chats.appendUserMessage(chatId, { text: utterance }, crypto.randomUUID());
		this.#d.publish({ topic: "chat", message });
		let verdict = false;
		const replyMessage: ChatMessage = message;
		for await (const out of this.#d.brain.respond({
			persona,
			install: this.#d.install,
			chatId,
			message: replyMessage,
			// I13: a call transcript is Yuri's speech, but voice never carries consequential commands.
			channel: "voice",
			recentPerception: this.#d.perception.forInstall(this.#d.install).map(p => p.event),
			signal,
		})) {
			if (out.type === "verdict_chip") verdict = true;
			if (out.type === "say_sentence" && out.text) yield { text: `${out.text} `, verdictBearing: verdict };
		}
		await this.#d.chats.updateMessage(message.id, { status: "processed" });
	}

	async end(callId: string, rating?: "good" | "bad"): Promise<{ durationMs: number; transcriptPath: string }> {
		const call = this.#calls.get(callId);
		if (!call) throw new Error(`unknown call ${callId}`);
		if (!call.ended) {
			await call.session.end();
			call.ended = { durationMs: Date.now() - call.startedAt, transcriptPath: call.transcriptPath };
		}
		if (rating) await this.rate(callId, rating);
		return call.ended;
	}

	async rate(callId: string, rating: "good" | "bad", note?: string): Promise<void> {
		const call = this.#calls.get(callId);
		if (!call) throw new Error(`unknown call ${callId}`);
		await appendJsonl(call.transcriptPath, {
			at: new Date().toISOString(),
			role: "rating",
			rating,
			...(note ? { note } : {}),
		});
	}

	settings(callId: string, personaId: string, s: { voiceId?: string; speed?: number; language?: string }): void {
		const call = this.#calls.get(callId);
		if (!call || call.ended) throw new Error(`no active call ${callId}`);
		call.voiceOverride[personaId] = { ...call.voiceOverride[personaId], ...s };
	}

	invite(callId: string, personaId: string): void {
		const call = this.#calls.get(callId);
		if (!call || call.ended) throw new Error(`no active call ${callId}`);
		if (!call.personaIds.includes(personaId)) call.personaIds.push(personaId);
	}

	/** Bench: inject a WAV as if spoken into the mic; returns the injection clock (same clock as `timing`). */
	async injectAudio(callId: string, wavPath: string): Promise<{ injectedAtMs: number }> {
		const call = this.#calls.get(callId);
		if (!call || call.ended) throw new Error(`no active call ${callId}`);
		const audio = decodeWav16k(new Uint8Array(await Bun.file(wavPath).arrayBuffer()));
		const injectedAtMs = performance.timeOrigin + performance.now();
		const chunk = 320; // 20 ms, paced in real time
		for (let i = 0; i < audio.length; i += chunk) {
			call.session.ingest(audio.subarray(i, i + chunk));
			await Bun.sleep(20);
		}
		return { injectedAtMs };
	}

	/** Phone gateway: route this call's audio through the phone (48 kHz Int16 mono both ways). */
	attachPhone(callId: string, speaker: (pcm: Int16Array) => void): CallAudioLinkLike {
		const call = this.#calls.get(callId);
		if (!call || call.ended) throw new Error(`no active call ${callId}`);
		const previous = call.sink.target;
		call.source.stop();
		call.sink.target = new PhoneSink(speaker);
		return {
			mic: pcm => call.session.ingest(resampleLinear(int16ToFloat(pcm), 48_000, 16_000)),
			close: () => {
				call.sink.target = previous;
			},
		};
	}

	async endAll(): Promise<void> {
		for (const call of this.active()) await this.end(call.callId);
	}
}
