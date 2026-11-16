/**
 * Ambient mic perception (spec §6): PipeWire echo-cancel source → Silero onset
 * → utterance → resident Parakeet STT → secret scan (I14) → `observed_audio`
 * events kept in memory only (speaker identity is unknown, so nothing is
 * persisted: "non-Yuri speech never stored"). Off while `mute`, while any
 * meeting app is in a call (meeting guard, unless Yuri enabled it for that
 * call) and during council calls (the call owns the mic).
 */
import * as crypto from "node:crypto";
import { logger } from "@oh-my-pi/pi-utils";
import type { SecretScanner } from "../contracts";
import type { ControlsStore } from "../daemon/controls";
import { appendJsonl } from "../daemon/jsonl";
import type { PerceptionEvent } from "../types";
import type { AudioSource } from "../voice/audio-io";
import { type SpeechFrameClassifier, SpeechTurnTracker } from "../voice/onset";

export interface AmbientMicOptions {
	source: () => AudioSource;
	classifier: SpeechFrameClassifier & { start(): Promise<void> };
	transcribe: (audio: Float32Array) => Promise<string>;
	secrets: SecretScanner;
	controls: ControlsStore;
	personaIds: () => string[];
	meeting: () => Promise<string | null>;
	inCall: () => boolean;
	/** Yuri allowed mic perception during the current meeting (from the council window). */
	meetingOverride: () => boolean;
	privacyLog: string;
	onEvents: (events: PerceptionEvent[]) => void;
	onIndicator: (mic: boolean) => void;
	reconcileMs?: number;
}

export class AmbientMicPerception {
	readonly #o: AmbientMicOptions;
	#source: AudioSource | null = null;
	#tracker: SpeechTurnTracker | null = null;
	#timer: Timer | null = null;
	#reconciling = false;

	constructor(opts: AmbientMicOptions) {
		this.#o = opts;
	}

	get listening(): boolean {
		return this.#source !== null;
	}

	start(): void {
		if (this.#timer) return;
		this.#timer = setInterval(() => void this.reconcile(), this.#o.reconcileMs ?? 2_000);
		void this.reconcile();
	}

	stop(): void {
		clearInterval(this.#timer ?? undefined);
		this.#timer = null;
		this.#close();
	}

	/** Should the mic be open right now? */
	async allowed(): Promise<boolean> {
		const { controls } = this.#o;
		const g = controls.effective();
		if (g.mute || g.paused || !controls.anyAllows("mute", this.#o.personaIds())) return false;
		if (this.#o.inCall()) return false;
		if ((await this.#o.meeting()) && !this.#o.meetingOverride()) return false;
		return true;
	}

	async reconcile(): Promise<void> {
		if (this.#reconciling) return;
		this.#reconciling = true;
		try {
			const want = await this.allowed();
			if (want && !this.#source) await this.#open();
			else if (!want && this.#source) this.#close();
		} catch (error) {
			logger.debug("council ambient mic: reconcile failed", { error: String(error) });
		} finally {
			this.#reconciling = false;
		}
	}

	async #open(): Promise<void> {
		await this.#o.classifier.start();
		const stream = `ambient-${crypto.randomUUID()}`;
		this.#tracker = new SpeechTurnTracker({
			stream,
			classifier: this.#o.classifier,
			maxSilenceFrames: 25,
			onTurnEnd: audio => void this.#utterance(audio),
		});
		const source = this.#o.source();
		this.#source = source;
		source.start(
			samples => {
				// I11: re-checked per frame — a mute toggled between reconciles drops audio at once.
				if (this.#o.controls.effective().mute) return;
				void this.#tracker?.push(samples);
			},
			error => {
				logger.debug("council ambient mic: capture error", { error: error.message });
				this.#close();
			},
		);
		this.#o.onIndicator(true);
	}

	#close(): void {
		this.#source?.stop();
		this.#source = null;
		void this.#tracker?.reset();
		this.#tracker = null;
		this.#o.onIndicator(false);
	}

	async #utterance(audio: Float32Array): Promise<void> {
		if (audio.length < 16_000 * 0.4) return;
		const text = (await this.#o.transcribe(audio)).trim();
		if (!text) return;
		const scan = this.#o.secrets.scan(text);
		const at = new Date().toISOString();
		await appendJsonl(this.#o.privacyLog, {
			at,
			source: "mic",
			category: "ambient",
			redacted: scan.hit,
			secretHit: scan.hit,
			chars: scan.hit ? 0 : text.length,
		});
		this.#o.onEvents([
			{
				id: crypto.randomUUID(),
				at,
				source: "mic",
				text: scan.hit ? "" : text,
				redacted: scan.hit,
				secretHit: scan.hit,
				// Speaker unknown (could be anyone in the room): excluded from V like unknown authorship (A1).
				authoredByYuri: true,
			},
		]);
	}
}
