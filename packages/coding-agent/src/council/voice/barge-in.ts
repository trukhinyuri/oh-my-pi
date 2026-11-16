/**
 * Barge-in policy (spec §6, §12): while a persona speaks,
 *  - speech onset ⇒ duck playback to 0.25 immediately (the detector fires after
 *    2 × 32 ms frames, so duck ≤ 150 ms from onset);
 *  - user speech beyond 500 ms that is not a backchannel ⇒ stop playback, cancel
 *    generation and truncate the persona turn to the audio actually played;
 *  - a backchannel ("угу", "yeah") ⇒ restore the gain when it ends.
 * STT is suppressed while own TTS plays, except after a barge-in onset
 * (I13: the persona's own voice never becomes Yuri's words).
 */

export const DUCK_GAIN = 0.25;
export const STOP_AFTER_MS = 500;
/** Speech this long is never a backchannel, whatever the words. */
export const BACKCHANNEL_MAX_MS = 1_200;

const BACKCHANNEL =
	/^(?:угу|ага|да+|ну|ок(?:ей)?|окей|понял[аи]?|понятно|ясно|хм+|мм+|uh[- ]?huh|mm+[- ]?hmm|hmm+|yeah|yep|yes|ok(?:ay)?|right|sure|i see|got it)[.!,…]*$/i;

export function isBackchannel(transcript: string): boolean {
	const t = transcript.trim().toLowerCase();
	return t.length > 0 && t.split(/\s+/).length <= 3 && BACKCHANNEL.test(t);
}

export interface BargeInEffects {
	setGain(gain: number): void;
	stopPlayback(): void;
	cancelGeneration(): void;
	/** Keep only the part of the persona turn that was actually heard. */
	truncateToPlayed(): void;
	setSttActive(active: boolean): void;
	timing?(kind: "duck" | "stop", atMs: number): void;
}

export type BargeInState = "idle" | "persona_speaking" | "ducked" | "stopped";

export class BargeInController {
	readonly #fx: BargeInEffects;
	#state: BargeInState = "idle";
	#partial = "";
	#onsetAt = 0;

	constructor(effects: BargeInEffects) {
		this.#fx = effects;
		this.#fx.setSttActive(true);
	}

	get state(): BargeInState {
		return this.#state;
	}

	personaStarted(): void {
		if (this.#state === "persona_speaking" || this.#state === "ducked") return;
		this.#state = "persona_speaking";
		this.#partial = "";
		this.#fx.setGain(1);
		this.#fx.setSttActive(false);
	}

	personaFinished(): void {
		if (this.#state === "idle") return;
		this.#state = "idle";
		this.#fx.setGain(1);
		this.#fx.setSttActive(true);
	}

	userOnset(atMs: number): void {
		if (this.#state !== "persona_speaking") return;
		this.#state = "ducked";
		this.#onsetAt = atMs;
		this.#partial = "";
		this.#fx.setGain(DUCK_GAIN);
		this.#fx.timing?.("duck", atMs);
		// Barge-in candidate: Yuri's words are transcribed from here on.
		this.#fx.setSttActive(true);
	}

	userPartial(text: string): void {
		if (this.#state === "ducked") this.#partial = text;
	}

	/** Called per speech frame with the running speech duration. */
	userSpeaking(atMs: number, speechMs: number): void {
		if (this.#state !== "ducked") return;
		if (speechMs <= STOP_AFTER_MS) return;
		if (speechMs <= BACKCHANNEL_MAX_MS && isBackchannel(this.#partial)) return;
		this.#stop(atMs);
	}

	/** Speech ended without crossing the stop rule: a backchannel or noise; restore playback. */
	userSpeechEnded(): void {
		if (this.#state !== "ducked") return;
		this.#state = "persona_speaking";
		this.#fx.setGain(1);
		this.#fx.setSttActive(false);
	}

	#stop(atMs: number): void {
		this.#state = "stopped";
		this.#fx.stopPlayback();
		this.#fx.cancelGeneration();
		this.#fx.truncateToPlayed();
		this.#fx.setGain(1);
		this.#fx.setSttActive(true);
		this.#fx.timing?.("stop", atMs);
		void this.#onsetAt;
	}
}
