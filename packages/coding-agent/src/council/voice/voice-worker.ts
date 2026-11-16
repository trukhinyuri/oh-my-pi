/**
 * Council voice worker (subprocess, hidden CLI arg COUNCIL_VOICE_WORKER_ARG):
 * keeps Silero VAD v5 and Smart Turn v3 resident in onnxruntime-node. Runs in
 * its own address space for the same reason as the STT/TTS workers: the
 * onnxruntime-node NAPI finalizer crashes Bun on shutdown, so the parent
 * SIGKILLs the child instead of letting it run.
 */
import * as path from "node:path";
import { createRequire } from "node:module";
import { ensureRuntimeInstalled, getTinyModelsCacheDir, resolveRuntimeModule } from "@oh-my-pi/pi-utils";
import { SMART_TURN_FRAMES, smartTurnWindow, whisperLogMel } from "./mel";

export const COUNCIL_VOICE_WORKER_ARG = "__omp_worker_council_voice";
const ORT_VERSION = "1.26.0";

export type VoiceWorkerInbound =
	| { type: "ping"; id: string }
	| { type: "load"; id: string; sileroPath: string; smartTurnPath: string }
	| { type: "vad"; id: string; stream: string; frame: Float32Array }
	| { type: "vad_reset"; id: string; stream: string }
	| { type: "turn"; id: string; audio: Float32Array };

export type VoiceWorkerOutbound =
	| { type: "pong"; id: string }
	| { type: "error"; id: string; error: string }
	| { type: "log"; level: "debug" | "warn" | "error"; msg: string; meta?: Record<string, unknown> }
	| { type: "loaded"; id: string }
	| { type: "vad_result"; id: string; probability: number }
	| { type: "turn_result"; id: string; probability: number; ms: number };

export interface VoiceTransport {
	send(message: VoiceWorkerOutbound): void;
	onMessage(handler: (message: VoiceWorkerInbound) => void): () => void;
}

interface OrtTensor {
	data: Float32Array | BigInt64Array;
}
interface OrtSession {
	inputNames: string[];
	outputNames: string[];
	run(feeds: Record<string, unknown>): Promise<Record<string, OrtTensor>>;
}
interface Ort {
	InferenceSession: { create(path: string, opts: Record<string, unknown>): Promise<OrtSession> };
	Tensor: new (type: string, data: unknown, dims: number[]) => unknown;
}

const VAD_CONTEXT = 64;
const VAD_FRAME = 512;

interface VadStream {
	state: Float32Array;
	context: Float32Array;
}

async function loadOrt(): Promise<Ort> {
	const runtimeDir = await ensureRuntimeInstalled({
		runtimeDir: path.join(path.dirname(getTinyModelsCacheDir()), "council-voice-runtime", `ort-${ORT_VERSION}`),
		install: {
			dependencies: { "onnxruntime-node": ORT_VERSION },
			trustedDependencies: ["onnxruntime-node"],
		},
	});
	const nodeModules = path.join(runtimeDir, "node_modules");
	const entry = resolveRuntimeModule(nodeModules, "onnxruntime-node");
	if (!entry) throw new Error(`onnxruntime-node not resolvable in ${nodeModules}`);
	return createRequire(entry)(entry) as Ort;
}

export function startCouncilVoiceWorker(transport: VoiceTransport): void {
	let ort: Ort | null = null;
	let vad: OrtSession | null = null;
	let turn: OrtSession | null = null;
	const streams = new Map<string, VadStream>();
	const fail = (id: string, error: unknown) =>
		transport.send({ type: "error", id, error: error instanceof Error ? error.message : String(error) });

	const stream = (key: string): VadStream => {
		let s = streams.get(key);
		if (!s) {
			s = { state: new Float32Array(2 * 128), context: new Float32Array(VAD_CONTEXT) };
			streams.set(key, s);
		}
		return s;
	};

	// Per-lane FIFO: VAD frames stay ordered (recurrent state) and never wait behind a Smart Turn inference.
	const lanes = { vad: Promise.resolve(), turn: Promise.resolve() };
	transport.onMessage(message => {
		const lane = message.type === "turn" ? "turn" : "vad";
		lanes[lane] = lanes[lane].then(async () => {
			try {
				switch (message.type) {
					case "ping":
						transport.send({ type: "pong", id: message.id });
						return;
					case "load": {
						ort ??= await loadOrt();
						const opts = { executionProviders: ["cpu"], intraOpNumThreads: 1, interOpNumThreads: 1 };
						vad ??= await ort.InferenceSession.create(message.sileroPath, opts);
						turn ??= await ort.InferenceSession.create(message.smartTurnPath, {
							...opts,
							intraOpNumThreads: 2,
						});
						// Warm both graphs and the mel JIT so the first real turn is not a cold start (spec §12).
						const warm = whisperLogMel(smartTurnWindow(new Float32Array(16_000)));
						await turn.run({ [turn.inputNames[0]]: new ort.Tensor("float32", warm.data, [1, 80, warm.frames]) });
						transport.send({ type: "loaded", id: message.id });
						return;
					}
					case "vad_reset":
						streams.delete(message.stream);
						transport.send({ type: "vad_result", id: message.id, probability: 0 });
						return;
					case "vad": {
						if (!ort || !vad) throw new Error("voice models not loaded");
						if (message.frame.length !== VAD_FRAME) throw new Error(`VAD frame must be ${VAD_FRAME} samples`);
						const s = stream(message.stream);
						const input = new Float32Array(VAD_CONTEXT + VAD_FRAME);
						input.set(s.context, 0);
						input.set(message.frame, VAD_CONTEXT);
						const [audioName, stateName, srName] = pickVadInputs(vad.inputNames);
						const out = await vad.run({
							[audioName]: new ort.Tensor("float32", input, [1, VAD_CONTEXT + VAD_FRAME]),
							[stateName]: new ort.Tensor("float32", s.state, [2, 1, 128]),
							[srName]: new ort.Tensor("int64", BigInt64Array.from([16000n]), []),
						});
						const prob = out[vad.outputNames[0]].data as Float32Array;
						const next = out[vad.outputNames[1]].data as Float32Array;
						s.state = Float32Array.from(next);
						s.context = message.frame.slice(VAD_FRAME - VAD_CONTEXT);
						transport.send({ type: "vad_result", id: message.id, probability: prob[0] });
						return;
					}
					case "turn": {
						if (!ort || !turn) throw new Error("voice models not loaded");
						const started = performance.now();
						const { data, frames } = whisperLogMel(smartTurnWindow(message.audio));
						if (frames !== SMART_TURN_FRAMES)
							throw new Error(`smart-turn expects ${SMART_TURN_FRAMES} frames, got ${frames}`);
						const out = await turn.run({
							[turn.inputNames[0]]: new ort.Tensor("float32", data, [1, 80, frames]),
						});
						const prob = (out[turn.outputNames[0]].data as Float32Array)[0];
						transport.send({
							type: "turn_result",
							id: message.id,
							probability: prob,
							ms: performance.now() - started,
						});
						return;
					}
				}
			} catch (error) {
				fail(message.id, error);
			}
		});
	});
}

/** Silero v5 graph input names ("input", "state", "sr"), resolved by role so exporter renames don't break it. */
function pickVadInputs(names: string[]): [string, string, string] {
	const find = (re: RegExp, fallback: number) => names.find(n => re.test(n)) ?? names[fallback];
	return [find(/^(input|x|audio)/i, 0), find(/state|^h/i, 1), find(/^sr$|sample/i, 2)];
}
