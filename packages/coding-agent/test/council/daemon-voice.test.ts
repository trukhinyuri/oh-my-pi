import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { aecConf } from "@oh-my-pi/pi-coding-agent/council/install/templates";
import { AEC_SOURCE_NODE, echoCancelHostConf } from "@oh-my-pi/pi-coding-agent/council/voice/aec";
import { BargeInController, DUCK_GAIN, isBackchannel } from "@oh-my-pi/pi-coding-agent/council/voice/barge-in";
import { CallSession, type CallTimingKind } from "@oh-my-pi/pi-coding-agent/council/voice/call";
import { ClauseSplitter, detectSpeechLanguage } from "@oh-my-pi/pi-coding-agent/council/voice/clauses";
import type { AudioSink, AudioSource } from "@oh-my-pi/pi-coding-agent/council/voice/audio-io";
import {
	MixedRadixFft,
	melFilterBank,
	SMART_TURN_FRAMES,
	SMART_TURN_SAMPLES,
	smartTurnWindow,
	whisperLogMel,
} from "@oh-my-pi/pi-coding-agent/council/voice/mel";
import {
	FRAME_MS,
	FRAME_SAMPLES,
	type SpeechFrameClassifier,
	SpeechTurnTracker,
} from "@oh-my-pi/pi-coding-agent/council/voice/onset";
import {
	decodePcm16Base64,
	type QwenModelSize,
	QwenModelSelector,
	type QwenTtsConnection,
	QwenTtsEngine,
	type QwenTtsRequest,
	type QwenTtsResponse,
} from "@oh-my-pi/pi-coding-agent/council/voice/qwen-tts";
import { type TtsEngine, TtsEngineRegistry } from "@oh-my-pi/pi-coding-agent/council/voice/tts-engine";

/** Energy classifier double: a frame of amplitude ≥ 0.1 is speech. */
const energy: SpeechFrameClassifier = {
	async probability(_stream, frame) {
		let peak = 0;
		for (const v of frame) peak = Math.max(peak, Math.abs(v));
		return peak >= 0.1 ? 0.95 : peak >= 0.04 ? 0.4 : 0.02;
	},
	async reset() {},
};
const frame = (amp: number) => new Float32Array(FRAME_SAMPLES).fill(amp);

describe("onset detector + barge-in timing (spec §12: duck ≤150 ms, stop ≤600 ms)", () => {
	it("ducks within 150 ms of speech onset and stops within 600 ms for non-backchannel speech", async () => {
		let clock = 0; // audio clock: end time of the frame being classified
		const timeline: Array<{ kind: string; at: number }> = [];
		const barge = new BargeInController({
			setGain: g => timeline.push({ kind: `gain:${g}`, at: clock }),
			stopPlayback: () => timeline.push({ kind: "stop", at: clock }),
			cancelGeneration: () => timeline.push({ kind: "cancel", at: clock }),
			truncateToPlayed: () => timeline.push({ kind: "truncate", at: clock }),
			setSttActive: () => {},
		});
		const tracker = new SpeechTurnTracker({
			stream: "t",
			classifier: energy,
			now: () => clock,
			onOnset: at => barge.userOnset(at),
			onSpeechFrame: (at, ms) => barge.userSpeaking(at, ms),
		});
		barge.personaStarted();
		barge.userPartial("подожди, это неверно");
		const speechStart = 10 * FRAME_MS;
		for (let i = 0; i < 40; i++) {
			const amp = i >= 10 ? 0.3 : 0;
			clock = (i + 1) * FRAME_MS;
			await tracker.push(frame(amp));
		}
		const duck = timeline.find(e => e.kind === `gain:${DUCK_GAIN}`)!;
		const stop = timeline.find(e => e.kind === "stop")!;
		expect(duck.at - speechStart).toBeLessThanOrEqual(150);
		expect(stop.at - speechStart).toBeLessThanOrEqual(600);
		expect(stop.at - speechStart).toBeGreaterThan(500);
		expect(timeline.map(e => e.kind)).toEqual(["gain:1", "gain:0.25", "stop", "cancel", "truncate", "gain:1"]);
		expect(barge.state).toBe("stopped");
	});

	it("a backchannel ducks and then restores without stopping", () => {
		const fx: string[] = [];
		const barge = new BargeInController({
			setGain: g => fx.push(`gain:${g}`),
			stopPlayback: () => fx.push("stop"),
			cancelGeneration: () => fx.push("cancel"),
			truncateToPlayed: () => fx.push("truncate"),
			setSttActive: a => fx.push(`stt:${a}`),
		});
		barge.personaStarted();
		barge.userOnset(0);
		barge.userPartial("угу");
		barge.userSpeaking(400, 700);
		barge.userSpeechEnded();
		expect(fx).not.toContain("stop");
		expect(fx.at(-2)).toBe("gain:1");
		expect(barge.state).toBe("persona_speaking");
		// Longer than any backchannel: stops whatever the words.
		barge.userOnset(1000);
		barge.userPartial("ага");
		barge.userSpeaking(2300, 1300);
		expect(fx).toContain("stop");
	});

	it("recognises backchannels in Russian and English only when short", () => {
		for (const t of ["угу", "Ага.", "да", "mm-hmm", "yeah", "ok"]) expect(isBackchannel(t)).toBe(true);
		for (const t of ["подожди", "no wait that's wrong", "угу но нет, давай иначе сделаем"])
			expect(isBackchannel(t)).toBe(false);
	});

	it("onset needs 2 consecutive speech frames (64 ms) — a single click is ignored", async () => {
		let clock = 0;
		const onsets: number[] = [];
		const t = new SpeechTurnTracker({
			stream: "s",
			classifier: energy,
			now: () => clock,
			onOnset: at => onsets.push(at),
		});
		for (const amp of [0, 0.5, 0, 0, 0.5, 0.5, 0.5]) {
			clock += FRAME_MS;
			await t.push(frame(amp));
		}
		expect(onsets).toEqual([6 * FRAME_MS]);
	});
});

class FakeSource implements AudioSource {
	push: ((s: Float32Array) => void) | null = null;
	start(onAudio: (s: Float32Array) => void): void {
		this.push = onAudio;
	}
	stop(): void {
		this.push = null;
	}
}

class FakeSink implements AudioSink {
	writes = 0;
	gains: number[] = [];
	stops = 0;
	write(): void {
		this.writes++;
	}
	setGain(g: number): void {
		this.gains.push(g);
	}
	stop(): void {
		this.stops++;
	}
	async drain(): Promise<void> {}
}

const fakeEngine = (language: string): TtsEngine => ({
	id: `fake-${language}`,
	languages: [language],
	voices: () => [],
	open: () => {
		const queue: string[] = [];
		return {
			push: c => queue.push(c),
			end: () => {},
			chunks: (async function* () {
				for (const text of queue) yield { text, pcm: new Float32Array(2400), sampleRate: 24_000 };
			})(),
		};
	},
});

function makeCall(opts: { muted?: () => boolean; deaf?: () => boolean } = {}) {
	const source = new FakeSource();
	const sink = new FakeSink();
	const sttPushed: Float32Array[] = [];
	let sttOpened = 0;
	let tracker!: SpeechTurnTracker;
	let classified = 0;
	const counting: SpeechFrameClassifier = {
		probability: async (s, f) => {
			classified++;
			return energy.probability(s, f);
		},
		reset: async () => {},
	};
	const tts = new TtsEngineRegistry();
	tts.register(fakeEngine("en"));
	const captions: string[] = [];
	const timings: CallTimingKind[] = [];
	const { promise: turnDone, resolve: personaTurn } = Promise.withResolvers<string>();
	const call = new CallSession({
		callId: "c1",
		voice: () => ({ personaId: "ada", engine: "fake-en", voiceId: "v", speed: 1 }),
		source,
		sink,
		tracker: h => {
			tracker = new SpeechTurnTracker({
				stream: "c1",
				classifier: counting,
				maxSilenceFrames: 6,
				onOnset: h.onOnset,
				onSpeechFrame: h.onSpeechFrame,
				onTurnEnd: (a, at) => h.onTurnEnd(a, at),
			});
			return tracker;
		},
		stt: () => {
			sttOpened++;
			return { pushAudio: a => sttPushed.push(a), stop: async () => "what time is it", cancel: () => {} };
		},
		tts,
		reply: async function* () {
			yield { text: "It is ten. " };
			yield { text: "Anything else?" };
		},
		controls: { muted: opts.muted ?? (() => false), deafened: opts.deaf ?? (() => false) },
		events: {
			caption: c => captions.push(c.text),
			timing: k => timings.push(k),
			state: () => {},
			personaTurn: (_p, text) => personaTurn(text),
			userTurn: () => {},
			warning: () => {},
		},
	});
	call.start();
	const speak = async () => {
		for (let i = 0; i < 4; i++) source.push?.(frame(0.4));
		for (let i = 0; i < 8; i++) source.push?.(frame(0));
		await tracker.push(new Float32Array(0));
	};
	return {
		call,
		source,
		sink,
		sttPushed,
		captions,
		timings,
		turnDone,
		speak,
		stats: () => ({ classified, sttOpened }),
	};
}

describe("controls enforced at capture and playback (I11)", () => {
	it("mute drops every mic frame before VAD/STT", async () => {
		const t = makeCall({ muted: () => true });
		await t.speak();
		expect(t.call.droppedMicFrames).toBe(12);
		expect(t.stats()).toEqual({ classified: 0, sttOpened: 0 });
		expect(t.sttPushed).toHaveLength(0);
	});

	it("deaf drops every persona audio chunk before the speaker; captions continue", async () => {
		const t = makeCall({ deaf: () => true });
		await t.speak();
		expect(await t.turnDone).toBe("It is ten. Anything else?");
		expect(t.sink.writes).toBe(0);
		expect(t.call.droppedSpeakerChunks).toBe(2);
		expect(t.captions).toContain("It is ten.");
	});

	it("without controls the same turn reaches STT once and the speaker per clause", async () => {
		const t = makeCall();
		await t.speak();
		expect(await t.turnDone).toBe("It is ten. Anything else?");
		expect(t.stats().sttOpened).toBe(1);
		expect(t.sink.writes).toBe(2);
		expect(t.timings).toEqual(["speech_end", "first_audio"]);
	});

	it("STT is fed only from a speech onset, never from sub-threshold audio (own TTS echo after AEC)", async () => {
		const t = makeCall();
		for (let i = 0; i < 20; i++) t.source.push?.(frame(0.05));
		await t.speak();
		await t.turnDone;
		expect(t.stats().sttOpened).toBe(1);
	});
});

describe("clause streaming", () => {
	it("cuts at sentence boundaries as soon as they are certain, keeps abbreviations and decimals", () => {
		const s = new ClauseSplitter();
		const out = [
			...s.push("Привет. Это т.е. пример"),
			...s.push(" 3.5 раза. Second"),
			...s.push(" sentence! And"),
			...s.flush(),
		];
		expect(out).toEqual(["Привет.", "Это т.е. пример 3.5 раза.", "Second sentence!", "And"]);
		expect(detectSpeechLanguage("Это пример")).toBe("ru");
		expect(detectSpeechLanguage("This is it")).toBe("en");
	});

	it("routes a clause to an engine that speaks its language, or to none", () => {
		const reg = new TtsEngineRegistry();
		reg.register(fakeEngine("en"));
		expect(reg.resolve("fake-en", "en")?.id).toBe("fake-en");
		expect(reg.resolve("fake-en", "ru")).toBeNull();
		reg.register(fakeEngine("ru"));
		expect(reg.resolve("fake-en", "ru")?.id).toBe("fake-ru");
	});
});

describe("Smart Turn features (Whisper log-mel)", () => {
	it("mixed-radix FFT(400) equals a direct DFT", () => {
		const n = 400;
		const x = Float64Array.from(
			{ length: n },
			(_, i) => Math.sin(i * 0.37) + 0.25 * Math.cos(i * 1.9) + (i % 7) / 10,
		);
		const re = new Float64Array(n);
		const im = new Float64Array(n);
		new MixedRadixFft(n).transformReal(x, re, im);
		for (const k of [0, 1, 5, 37, 100, 199, 200]) {
			let r = 0;
			let m = 0;
			for (let t = 0; t < n; t++) {
				r += x[t] * Math.cos((-2 * Math.PI * k * t) / n);
				m += x[t] * Math.sin((-2 * Math.PI * k * t) / n);
			}
			expect(Math.abs(re[k] - r)).toBeLessThan(1e-9);
			expect(Math.abs(im[k] - m)).toBeLessThan(1e-9);
		}
	});

	it("matches transformers.WhisperFeatureExtractor(chunk_length=8) on a reference signal", () => {
		// Reference values computed 2026-10-31 with transformers WhisperFeatureExtractor (do_normalize=True, max_length=128000).
		const sr = 16_000;
		const a = new Float32Array(3 * sr);
		for (let i = 0; i < a.length; i++) {
			const t = i / sr;
			a[i] = Math.fround(
				0.3 * Math.sin(2 * Math.PI * 220 * t) +
					0.1 * Math.sin(2 * Math.PI * 1730 * t) +
					0.05 * Math.sin(2 * Math.PI * 37 * t * t),
			);
		}
		const { data, frames } = whisperLogMel(smartTurnWindow(a));
		const ref: Array<[number, number, number]> = [
			[0, 0, 0.2282375693321228],
			[10, 700, 0.5478979349136353],
			[40, 790, 1.4872668981552124],
			[79, 799, -0.1566864252090454],
			[5, 500, 1.6033077239990234],
			[60, 650, -0.23658990859985352],
		];
		for (const [m, k, v] of ref) expect(Math.abs(data[m * frames + k] - v)).toBeLessThan(1e-5);
		let sum = 0;
		for (const v of data) sum += v;
		expect(Math.abs(sum - -6714.70947265625)).toBeLessThan(0.05);
	});

	it("produces 80×800 features for 8 s, left-padding shorter audio", () => {
		const audio = Float32Array.from({ length: 16_000 * 3 }, (_, i) => Math.sin((2 * Math.PI * 220 * i) / 16_000));
		const win = smartTurnWindow(audio);
		expect(win.length).toBe(SMART_TURN_SAMPLES);
		expect(win[0]).toBe(0);
		const { data, frames } = whisperLogMel(win);
		expect(frames).toBe(SMART_TURN_FRAMES);
		expect(data.length).toBe(80 * 800);
		for (const v of data) expect(Number.isFinite(v)).toBe(true);
		const filters = melFilterBank();
		expect(filters).toHaveLength(80);
		expect(filters[0]).toHaveLength(201);
	});
});

describe("echo cancellation never touches the system default mic", () => {
	it("installed conf and runtime host expose the same named AEC source in monitor mode", () => {
		for (const conf of [aecConf(), echoCancelHostConf()]) {
			expect(conf).toContain(`node.name = "${AEC_SOURCE_NODE}"`);
			expect(conf).toContain("monitor.mode = true");
			expect(conf).toContain("aec/libspa-aec-webrtc");
		}
		expect(echoCancelHostConf()).toContain("libpipewire-module-protocol-native");
	});

	it("the installer never sets a default source and only restarts PipeWire when audio is idle", () => {
		const src = fs.readFileSync(path.resolve(import.meta.dir, "../../src/council/install/install.ts"), "utf8");
		expect(src).not.toContain("set-default-source");
		expect(src).toContain("audioIdle()");
		expect(src).toContain("restart pending");
	});
});

describe("Qwen3-TTS engine (RU+EN persona voices)", () => {
	type Sent = QwenTtsRequest;
	function fakeServer(rtf: (model: QwenModelSize) => number) {
		const sent: Sent[] = [];
		const connect = async (): Promise<QwenTtsConnection> => {
			const listeners = new Set<(m: QwenTtsResponse) => void>();
			const emit = (m: QwenTtsResponse) =>
				queueMicrotask(() => {
					for (const l of listeners) l(m);
				});
			return {
				send: req => {
					sent.push(req);
					if (req.op !== "synth") return;
					const pcm = Buffer.alloc(480 * 2);
					pcm.writeInt16LE(16384, 0);
					emit({ id: req.id, type: "chunk", sr: 24_000, pcm: pcm.toString("base64") });
					emit({
						id: req.id,
						type: "done",
						audio_s: 2,
						synth_s: 2 * rtf(req.model),
						ttfa_s: 0.35,
						model: req.model,
						cancelled: false,
					});
				},
				onMessage: cb => {
					listeners.add(cb);
					return () => listeners.delete(cb);
				},
				close: () => {},
			};
		};
		return { sent, connect };
	}

	it("streams decoded PCM per clause with language, model and clone reference on the wire", async () => {
		const server = fakeServer(() => 0.8);
		const engine = new QwenTtsEngine({
			socketPath: "/nonexistent",
			connect: server.connect,
			reference: async () => ({ audioPath: "/voices/ada.wav", text: "reference words" }),
		});
		const stream = engine.open({ voiceId: "af_heart", speed: 1, signal: new AbortController().signal });
		stream.push("Привет, это проверка.");
		stream.push("And now in English.");
		stream.end();
		const chunks = [];
		for await (const c of stream.chunks) chunks.push(c);
		expect(chunks).toHaveLength(2);
		expect(chunks[0].sampleRate).toBe(24_000);
		expect(chunks[0].pcm[0]).toBeCloseTo(0.5, 4);
		const synths = server.sent.filter((r): r is Extract<QwenTtsRequest, { op: "synth" }> => r.op === "synth");
		expect(synths.map(r => [r.language, r.model, r.ref_audio, r.ref_text, r.chunk_size])).toEqual([
			["Russian", "1.7B", "/voices/ada.wav", "reference words", 4],
			["English", "1.7B", "/voices/ada.wav", "reference words", 4],
		]);
	});

	it("falls back to 0.6B after an utterance slower than real time and retries 1.7B after the cool-down", async () => {
		let now = 0;
		const selector = new QwenModelSelector({ retryMs: 60_000, now: () => now });
		const server = fakeServer(model => (model === "1.7B" ? 3.5 : 0.7));
		const degraded: Array<string | null> = [];
		const engine = new QwenTtsEngine({
			socketPath: "/nonexistent",
			connect: server.connect,
			selector,
			reference: async () => ({ audioPath: "/r.wav", text: "r" }),
			onDegraded: m => degraded.push(m),
		});
		const say = async (text: string) => {
			const s = engine.open({ voiceId: "v", speed: 1, signal: new AbortController().signal });
			s.push(text);
			s.end();
			for await (const _ of s.chunks) {
			}
		};
		await say("Первая фраза под нагрузкой.");
		await say("Вторая фраза.");
		const models = server.sent
			.filter(r => r.op === "synth")
			.map(r => (r as Extract<QwenTtsRequest, { op: "synth" }>).model);
		expect(models).toEqual(["1.7B", "0.6B"]);
		expect(degraded.at(-1)).toContain("0.6B");
		now = 61_000;
		expect(selector.current).toBe("1.7B");
		expect(selector.degraded).toBeNull();
	});

	it("cancels the in-flight synthesis on barge-in abort", async () => {
		const sent: QwenTtsRequest[] = [];
		const engine = new QwenTtsEngine({
			socketPath: "/nonexistent",
			reference: async () => ({ audioPath: "/r.wav", text: "r" }),
			connect: async () => {
				const listeners = new Set<(m: QwenTtsResponse) => void>();
				return {
					send: req => {
						sent.push(req);
						if (req.op === "cancel") {
							queueMicrotask(() => {
								for (const l of listeners)
									l({
										id: req.target,
										type: "done",
										audio_s: 0,
										synth_s: 0,
										ttfa_s: 0,
										model: "1.7B",
										cancelled: true,
									});
							});
						}
					},
					onMessage: cb => {
						listeners.add(cb);
						return () => listeners.delete(cb);
					},
					close: () => {},
				};
			},
		});
		const ctl = new AbortController();
		const s = engine.open({ voiceId: "v", speed: 1, signal: ctl.signal });
		s.push("Длинная фраза, которую перебьют.");
		s.end();
		const it = s.chunks[Symbol.asyncIterator]();
		const next = it.next();
		while (!sent.some(r => r.op === "synth")) await Promise.resolve();
		ctl.abort();
		expect((await next).done).toBe(true);
		expect(sent.map(r => r.op)).toEqual(["synth", "cancel"]);
	});

	it("routes Russian to the Qwen engine for Kokoro personas and keeps Kokoro for English", () => {
		const reg = new TtsEngineRegistry();
		reg.register(fakeEngine("en"));
		// The engine counts as available while its server's socket exists.
		const socketPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "council-tts-")), "omp-council-tts.sock");
		fs.writeFileSync(socketPath, "");
		const qwen = new QwenTtsEngine({ socketPath, reference: async () => ({ audioPath: "/r.wav", text: "r" }) });
		reg.register(qwen);
		expect(reg.resolve("fake-en", "en")?.id).toBe("fake-en");
		expect(reg.resolve("fake-en", "ru")?.id).toBe("qwen3-tts");
		expect(reg.resolve("qwen3-tts", "en")?.id).toBe("qwen3-tts");
		expect(decodePcm16Base64(Buffer.from(Int16Array.from([-32768, 0, 16384]).buffer).toString("base64"))).toEqual(
			Float32Array.from([-1, 0, 0.5]),
		);
	});
});
