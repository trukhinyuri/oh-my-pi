/**
 * Clone references for persona voices (Qwen3-TTS Base needs audio + its exact
 * transcript). A persona's own reference recording (WAV) is transcribed once
 * with the resident Parakeet STT and the transcript cached next to it; personas
 * without a recording get a cached Kokoro line in their Kokoro voice.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { sttClient } from "../../stt/asr-client";
import { DEFAULT_STT_MODEL_KEY } from "../../stt/models";
import { DEFAULT_TTS_VOICE, KOKORO_VOICES } from "../../tts/models";
import { ttsClient } from "../../tts/tts-client";
import { encodeWav } from "../../tts/wav";
import { KOKORO_REFERENCE_TEXT, referenceCachePaths, type VoiceReference } from "../voice/qwen-tts";
import type { TtsEngineOpenOptions } from "../voice/tts-engine";
import { decodeWav16k } from "./calls";

export interface VoiceReferenceDeps {
	voicesDir: string;
	transcribe?: (audio: Float32Array) => Promise<string>;
	synthesizeKokoro?: (text: string, voice: string) => Promise<{ pcm: Float32Array; sampleRate: number } | null>;
}

export function createVoiceReferenceResolver(
	d: VoiceReferenceDeps,
): (opts: TtsEngineOpenOptions) => Promise<VoiceReference> {
	const transcribe = d.transcribe ?? (audio => sttClient.transcribe(DEFAULT_STT_MODEL_KEY, audio));
	const kokoro = d.synthesizeKokoro ?? ((text, voice) => ttsClient.synthesize("kokoro", text, { voice }));
	return async opts => {
		if (opts.referenceAudio) {
			const audioPath = path.resolve(opts.referenceAudio);
			if (!/\.wav$/i.test(audioPath)) throw new Error(`reference voice must be a WAV file: ${audioPath}`);
			const sidecar = `${audioPath}.txt`;
			if (fs.existsSync(sidecar)) return { audioPath, text: fs.readFileSync(sidecar, "utf8").trim() };
			const text = (await transcribe(decodeWav16k(new Uint8Array(fs.readFileSync(audioPath))))).trim();
			if (!text) throw new Error(`could not transcribe the reference voice ${audioPath}`);
			fs.writeFileSync(sidecar, `${text}\n`, { mode: 0o600 });
			return { audioPath, text };
		}
		const voice = KOKORO_VOICES.some(v => v.id === opts.voiceId) ? opts.voiceId : DEFAULT_TTS_VOICE;
		const ref = referenceCachePaths(d.voicesDir, voice);
		if (fs.existsSync(ref.audioPath)) return ref;
		const audio = await kokoro(KOKORO_REFERENCE_TEXT, voice);
		if (!audio) throw new Error(`Kokoro could not render the default reference for ${voice}`);
		fs.mkdirSync(d.voicesDir, { recursive: true, mode: 0o700 });
		const tmp = `${ref.audioPath}.${process.pid}.tmp`;
		fs.writeFileSync(tmp, encodeWav(audio.pcm, audio.sampleRate), { mode: 0o600 });
		fs.renameSync(tmp, ref.audioPath);
		return ref;
	};
}
