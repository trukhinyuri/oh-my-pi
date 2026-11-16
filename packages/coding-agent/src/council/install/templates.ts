/**
 * Installed artefacts of the council feature (spec §10, §12): systemd user
 * units, the polkit action for A12, the PipeWire echo-cancel module for
 * barge-in, the Hyprland PiP rule + stop-all bind, and the local VLM model
 * manifest (LocalVisionProbe 31.10). Pure text generators — `install.ts` writes them.
 */
import { POLKIT_RELAX_ACTION } from "../daemon/auth";
import { COUNCIL_GUI_WINDOW_CLASS } from "../perception/policy";
import { COUNCIL_VLM_PORT } from "../perception/vlm";
import type { Install } from "../types";
import { echoCancelModuleBlock } from "../voice/aec";

export const COUNCIL_UNIT = "omp-council@.service";
export const VLM_UNIT = "omp-council-vlm.service";
export const TTS_UNIT = "omp-council-tts.service";

/** Pinned TTS runtime (TtsRuProbe 31.10): transformers 5.22.1 breaks model loading. */
export const TTS_PACKAGES = {
	python: "3.12",
	torch: "torch==2.14.1+cu130",
	torchaudio: "torchaudio==2.11.0+cu130",
	pins: ["faster-qwen3-tts==0.5.4", "transformers==5.15.1", "soundfile", "numpy"],
	torchIndex: "https://download.pytorch.org/whl/cu130",
	models: ["Qwen/Qwen3-TTS-12Hz-1.7B-Base", "Qwen/Qwen3-TTS-12Hz-0.6B-Base"],
} as const;

/** Resident Qwen3-TTS server (RU+EN cloned persona voices), 0600 socket in the user runtime dir, offline weights. */
export function ttsUnit(python: string, script: string, hfHome: string): string {
	return `[Unit]
Description=omp council TTS (Qwen3-TTS 1.7B/0.6B Base, faster-qwen3-tts) on %t/omp-council-tts.sock
After=default.target

[Service]
Type=simple
Environment=HF_HOME=${hfHome}
Environment=HF_HUB_OFFLINE=1
Environment=PYTHONUNBUFFERED=1
ExecStart=${python} ${script} --socket %t/omp-council-tts.sock
Restart=on-failure
RestartSec=10s
RestartSteps=5
RestartMaxDelaySec=300s

[Install]
WantedBy=default.target
`;
}
export const AEC_CONF_NAME = "60-omp-council-echo-cancel.conf";
export const HYPR_SNIPPET_NAME = "council.lua";

/**
 * Per-install daemon. Runs the binary directly (not the fail-closed `omp`
 * wrapper), checks it starts (`--version`) before serving, restarts with
 * exponential backoff 2 s → 60 s instead of a tight loop. Exit 75 = binary
 * replaced by the rebuild → restart onto the new binary.
 */
export function councilUnit(): string {
	return `[Unit]
Description=omp council daemon (%i install)
Documentation=file:%h/Personal/Sources/omp/docs/council/spec.md
After=pipewire.service wireplumber.service graphical-session.target
Wants=pipewire.service

[Service]
Type=simple
EnvironmentFile=%h/.config/omp-council/%i.env
ExecStartPre=/usr/bin/env \${OMP_COUNCIL_BIN} --version
ExecStart=/usr/bin/env \${OMP_COUNCIL_BIN} council serve --install %i
Restart=always
RestartSec=2s
RestartSteps=6
RestartMaxDelaySec=60s
TimeoutStopSec=20s
KillSignal=SIGTERM
KillMode=mixed
Nice=-2

[Install]
WantedBy=default.target
`;
}

export interface InstallBinaries {
	main: string;
	local: string;
}

/** Environment file per instance: which binary and which profile (local = all models local). */
export function councilEnvFile(install: Install, bins: InstallBinaries): string {
	if (install === "local") {
		return `OMP_COUNCIL_BIN=${bins.local}\nOMP_PROFILE=local\nOMP_LOCAL_LLM=1\n`;
	}
	return `OMP_COUNCIL_BIN=${bins.main}\n`;
}

export interface VlmModelFile {
	file: string;
	url: string;
	sha256: string;
	bytes: number;
}

/** Qwen3.5-4B Q4_K_M + mmproj-F16 (unsloth/Qwen3.5-4B-GGUF, hashes from the HF LFS index 2026-10-31). */
export const VLM_MODEL_FILES: readonly VlmModelFile[] = [
	{
		file: "Qwen3.5-4B-Q4_K_M.gguf",
		url: "https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/resolve/main/Qwen3.5-4B-Q4_K_M.gguf",
		sha256: "00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4",
		bytes: 2_740_937_888,
	},
	{
		file: "mmproj-F16.gguf",
		url: "https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/resolve/main/mmproj-F16.gguf",
		sha256: "cd88edcf8d031894960bb0c9c5b9b7e1fea6ebee02b9f7ce925a00d12891f864",
		bytes: 672_423_616,
	},
];

/**
 * Dedicated local VLM for screen reading. `--fit off -ngl 999 -dev CUDA0` are
 * required: the default `--fit on` silently ran the model on CPU (96 s TTFT).
 * The pre-start check keeps it from starting when memory is short
 * (omp-local-llm-guard trips below 6 GiB MemAvailable).
 */
export function vlmUnit(llamaServer: string, modelsDir: string): string {
	return `[Unit]
Description=omp council local VLM (Qwen3.5-4B, llama.cpp, 127.0.0.1:${COUNCIL_VLM_PORT})
After=default.target

[Service]
Type=simple
ExecStartPre=/bin/sh %h/.config/omp-council/vlm-memcheck.sh
ExecStart=${llamaServer} -m ${modelsDir}/${VLM_MODEL_FILES[0].file} --mmproj ${modelsDir}/${VLM_MODEL_FILES[1].file} --alias council-vlm --host 127.0.0.1 --port ${COUNCIL_VLM_PORT} -dev CUDA0 --fit off -ngl 999 -fa on -c 16384 -np 1 --image-max-tokens 9216 --jinja
Restart=on-failure
RestartSec=10s
RestartSteps=5
RestartMaxDelaySec=300s

[Install]
WantedBy=default.target
`;
}

/** Refuse to start the VLM with < 12 GiB MemAvailable (unified memory shared with omp-local-llm). */
export function vlmMemcheckScript(): string {
	return `#!/bin/sh
avail=$(awk '/^MemAvailable:/ {print $2}' /proc/meminfo)
[ "$avail" -gt 12582912 ] || { echo "omp-council-vlm: only $avail kB available, need 12 GiB" >&2; exit 1; }
`;
}

/** A12: relaxing privacy and consent need the user's own password, kept for 5 minutes for the requesting process. */
export function polkitPolicy(): string {
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE policyconfig PUBLIC "-//freedesktop//DTD PolicyKit Policy Configuration 1.0//EN"
 "http://www.freedesktop.org/standards/PolicyKit/1/policyconfig.dtd">
<policyconfig>
  <vendor>omp council</vendor>
  <vendor_url>https://omp.sh</vendor_url>
  <action id="${POLKIT_RELAX_ACTION}">
    <description>Relax council privacy controls or record consent</description>
    <description xml:lang="ru">Ослабить ограничения приватности совета или записать согласие</description>
    <message>Authentication is required to let council personas see, hear or use more of your data</message>
    <message xml:lang="ru">Подтвердите, что разрешаете персонам совета видеть, слышать или использовать больше ваших данных</message>
    <defaults>
      <allow_any>no</allow_any>
      <allow_inactive>no</allow_inactive>
      <allow_active>auth_self_keep</allow_active>
    </defaults>
  </action>
</policyconfig>
`;
}

/** WebRTC echo cancellation so the mic never hears the persona's own voice (barge-in, STT suppression). */
export function aecConf(): string {
	return `# omp council: echo-cancelled microphone (spec §6 Voice, AEC). The system default mic is not changed.
context.modules = [
  ${echoCancelModuleBlock()}
]
`;
}

/** Hyprland (Lua config): PiP call window floats pinned at its own size; Super+Alt+Esc = stop-all from anywhere. */
export function hyprSnippet(ompBin: string, stopAllChord = "SUPER + ALT + ESCAPE"): string {
	return `-- omp council (installed by \`omp council install\`; edits are overwritten on reinstall)
o.window({ class = "^${COUNCIL_GUI_WINDOW_CLASS}$", title = "^Council PiP" }, {
  float = true,
  pin = true,
  size = { 360, 480 },
  ["hyprbars:no_bar"] = hl.plugin.hyprbars and true or nil,
})
o.bind("${stopAllChord}", "Council: stop everything (mic, screen, speech, runs)", function()
  hl.exec_cmd("${ompBin} council stop")
end)
`;
}
