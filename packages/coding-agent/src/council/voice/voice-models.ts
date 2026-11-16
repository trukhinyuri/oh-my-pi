/**
 * Local voice-turn models (spec §12): Silero VAD v5 for the 32 ms frame onset
 * detector (barge-in ducking) and Pipecat Smart Turn v3 (BSD-2) for semantic
 * end-of-turn. Both are small ONNX graphs fetched once into
 * `~/.omp/council/models/` and kept resident in the voice worker.
 */
import * as fs from "node:fs";
import * as path from "node:path";

export interface VoiceModelSpec {
	key: "silero-vad" | "smart-turn-v3";
	url: string;
	file: string;
	licence: string;
}

export const VOICE_MODELS: readonly VoiceModelSpec[] = [
	{
		key: "silero-vad",
		url: "https://huggingface.co/onnx-community/silero-vad/resolve/main/onnx/model.onnx",
		file: "silero-vad-v5.onnx",
		licence: "MIT",
	},
	{
		key: "smart-turn-v3",
		url: "https://huggingface.co/pipecat-ai/smart-turn-v3/resolve/main/smart-turn-v3.0.onnx",
		file: "smart-turn-v3.0.onnx",
		licence: "BSD-2-Clause",
	},
];

export function voiceModelPath(modelsDir: string, key: VoiceModelSpec["key"]): string {
	const spec = VOICE_MODELS.find(m => m.key === key);
	if (!spec) throw new Error(`unknown voice model ${key}`);
	return path.join(modelsDir, spec.file);
}

/** Download missing model files (tmp + rename, so a partial download is never loaded). */
export async function ensureVoiceModels(
	modelsDir: string,
	signal?: AbortSignal,
): Promise<Record<VoiceModelSpec["key"], string>> {
	fs.mkdirSync(modelsDir, { recursive: true, mode: 0o700 });
	const out = {} as Record<VoiceModelSpec["key"], string>;
	for (const spec of VOICE_MODELS) {
		const target = path.join(modelsDir, spec.file);
		out[spec.key] = target;
		if (fs.existsSync(target) && fs.statSync(target).size > 0) continue;
		const res = await fetch(spec.url, { signal, redirect: "follow" });
		if (!res.ok) throw new Error(`download ${spec.key} failed: HTTP ${res.status}`);
		const bytes = new Uint8Array(await res.arrayBuffer());
		if (bytes.length < 1024) throw new Error(`download ${spec.key} returned ${bytes.length} bytes`);
		const tmp = `${target}.${process.pid}.part`;
		await Bun.write(tmp, bytes);
		fs.renameSync(tmp, target);
	}
	return out;
}
