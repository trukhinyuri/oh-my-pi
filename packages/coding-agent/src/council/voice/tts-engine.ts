/**
 * TTS engine interface for council voices (spec §6 Voice). Engines are local
 * resident servers; a persona voice names an engine + voice id, and clauses
 * are routed by language to an engine that speaks it. Kokoro (omp's resident
 * TTS worker) covers English; the Russian engine registers the same interface.
 */
import { ttsClient } from "../../tts/tts-client";
import { KOKORO_VOICES } from "../../tts/models";

export interface TtsChunk {
	text: string;
	pcm: Float32Array;
	sampleRate: number;
}

export interface TtsEngineStream {
	/** Queue one complete clause. */
	push(clause: string): void;
	end(): void;
	chunks: AsyncIterable<TtsChunk>;
}

export interface TtsEngineOpenOptions {
	voiceId: string;
	speed: number;
	signal: AbortSignal;
	personaId?: string;
	/** Persona reference recording for voice cloning (consent-checked at persona creation, I8). */
	referenceAudio?: string;
}

export interface TtsEngine {
	readonly id: string;
	/** BCP-47 primary languages this engine speaks natively. */
	readonly languages: readonly string[];
	voices(): Array<{ id: string; label: string; language: string }>;
	open(opts: TtsEngineOpenOptions): TtsEngineStream;
	/** False while the engine's server is parked/stopped: the registry routes around it. */
	available?(): boolean;
}

/** Kokoro-82M through omp's warm TTS worker (24 kHz, streamed per pushed clause). */
export class KokoroEngine implements TtsEngine {
	readonly id = "kokoro";
	readonly languages = ["en"] as const;

	voices(): Array<{ id: string; label: string; language: string }> {
		return KOKORO_VOICES.map(v => ({ id: v.id, label: v.label, language: "en" }));
	}

	open({ voiceId, speed, signal }: TtsEngineOpenOptions): TtsEngineStream {
		const stream = ttsClient.synthesizeStream("kokoro", { voice: voiceId, speed, signal });
		return {
			push: clause => stream.push(clause),
			end: () => stream.end(),
			chunks: (async function* () {
				for await (const c of stream.chunks) yield { text: c.text, pcm: c.pcm, sampleRate: c.sampleRate };
			})(),
		};
	}
}

export class TtsEngineRegistry {
	#engines = new Map<string, TtsEngine>();

	register(engine: TtsEngine): void {
		this.#engines.set(engine.id, engine);
	}

	get(id: string): TtsEngine | undefined {
		return this.#engines.get(id);
	}

	list(): TtsEngine[] {
		return [...this.#engines.values()];
	}

	/**
	 * Engine for a clause: the persona's engine when it speaks the language,
	 * otherwise the first registered engine that does; null when none speaks it
	 * (the call then shows captions only for that clause and reports the gap).
	 */
	resolve(preferred: string, language: string): TtsEngine | null {
		const usable = (e: TtsEngine) => e.languages.includes(language) && (e.available?.() ?? true);
		const own = this.#engines.get(preferred);
		if (own && usable(own)) return own;
		for (const engine of this.#engines.values()) if (usable(engine)) return engine;
		return null;
	}
}
