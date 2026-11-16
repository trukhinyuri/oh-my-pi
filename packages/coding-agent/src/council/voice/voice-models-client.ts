/**
 * Parent side of the resident voice worker: Silero frame probabilities for the
 * onset detector and Smart Turn v3 end-of-turn probabilities. Nothing on the
 * hot path cold-starts — `start()` downloads (first run) and loads both graphs.
 */
import { logger } from "@oh-my-pi/pi-utils";
import { wrapRefCountedSubprocess } from "../../subprocess/model-worker-host";
import {
	createWorkerSubprocess,
	inferenceWorkerEnv,
	type RefCountedWorkerHandle,
	resolveWorkerSpawnCmd,
} from "../../subprocess/worker-client";
import type { EndOfTurnModel, SpeechFrameClassifier } from "./onset";
import { ensureVoiceModels } from "./voice-models";
import { COUNCIL_VOICE_WORKER_ARG, type VoiceWorkerInbound, type VoiceWorkerOutbound } from "./voice-worker";

type Pending = { resolve: (v: number) => void; reject: (e: Error) => void };

export class VoiceModelsClient implements SpeechFrameClassifier, EndOfTurnModel {
	readonly #modelsDir: string;
	#worker: RefCountedWorkerHandle<VoiceWorkerInbound, VoiceWorkerOutbound> | null = null;
	#pending = new Map<string, Pending>();
	#seq = 0;
	#ready: Promise<void> | null = null;

	constructor(modelsDir: string) {
		this.#modelsDir = modelsDir;
	}

	start(signal?: AbortSignal): Promise<void> {
		this.#ready ??= this.#start(signal).catch(error => {
			this.#ready = null;
			throw error;
		});
		return this.#ready;
	}

	async #start(signal?: AbortSignal): Promise<void> {
		const files = await ensureVoiceModels(this.#modelsDir, signal);
		const worker = wrapRefCountedSubprocess<VoiceWorkerInbound, VoiceWorkerOutbound>(
			createWorkerSubprocess<VoiceWorkerOutbound>({
				spawnCommand: resolveWorkerSpawnCmd(COUNCIL_VOICE_WORKER_ARG),
				env: inferenceWorkerEnv(),
				exitLabel: "council voice worker",
			}),
			"council-voice",
		);
		worker.onMessage(message => this.#onMessage(message));
		worker.onError(error => {
			for (const p of this.#pending.values()) p.reject(error);
			this.#pending.clear();
			this.#worker = null;
			this.#ready = null;
		});
		this.#worker = worker;
		await this.#request(id => ({
			type: "load",
			id,
			sileroPath: files["silero-vad"],
			smartTurnPath: files["smart-turn-v3"],
		}));
	}

	#onMessage(message: VoiceWorkerOutbound): void {
		if (message.type === "log") {
			logger.debug(`council voice worker: ${message.msg}`, message.meta);
			return;
		}
		const pending = this.#pending.get(message.id);
		if (!pending) return;
		this.#pending.delete(message.id);
		if (message.type === "error") pending.reject(new Error(message.error));
		else if (message.type === "vad_result" || message.type === "turn_result") pending.resolve(message.probability);
		else pending.resolve(0);
	}

	#request(build: (id: string) => VoiceWorkerInbound): Promise<number> {
		const worker = this.#worker;
		if (!worker) return Promise.reject(new Error("council voice worker is not running"));
		const id = `v${++this.#seq}`;
		const { promise, resolve, reject } = Promise.withResolvers<number>();
		this.#pending.set(id, { resolve, reject });
		worker.send(build(id));
		return promise;
	}

	probability(stream: string, frame: Float32Array): Promise<number> {
		return this.#request(id => ({ type: "vad", id, stream, frame }));
	}

	async reset(stream: string): Promise<void> {
		await this.#request(id => ({ type: "vad_reset", id, stream }));
	}

	endOfTurn(audio: Float32Array): Promise<number> {
		return this.#request(id => ({ type: "turn", id, audio }));
	}

	async stop(): Promise<void> {
		const worker = this.#worker;
		this.#worker = null;
		this.#ready = null;
		await worker?.terminate();
	}
}
