/**
 * `omp council install [--install main|local] [--refresh-local]` — writes the
 * council's shared-resource artefacts with timestamped backups (run from the
 * main session under `omp-lease`, spec §10): systemd user units, polkit action
 * (via pkexec), PipeWire AEC, Hyprland PiP rule + stop-all bind, voice models,
 * the local VLM GGUFs (sha256-verified) — then enables the units.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { VERSION } from "@oh-my-pi/pi-utils";
import { POLKIT_RELAX_ACTION } from "../daemon/auth";
import { defaultCouncilPaths, resolveDaemonPaths } from "../daemon/paths";
import type { Install } from "../types";
import { AEC_SOURCE_NODE, sourceExists } from "../voice/aec";
import ttsServerSource from "../voice/qwen-tts-server.py" with { type: "text" };
import { ensureVoiceModels } from "../voice/voice-models";
import {
	AEC_CONF_NAME,
	aecConf,
	COUNCIL_UNIT,
	councilEnvFile,
	councilUnit,
	HYPR_SNIPPET_NAME,
	hyprSnippet,
	type InstallBinaries,
	polkitPolicy,
	VLM_MODEL_FILES,
	TTS_PACKAGES,
	TTS_UNIT,
	ttsUnit,
	VLM_UNIT,
	type VlmModelFile,
	vlmMemcheckScript,
	vlmUnit,
} from "./templates";

const HOME = os.homedir();
export const DEFAULT_BINARIES: InstallBinaries = {
	main: path.join(HOME, ".local", "share", "mise", "installs", "oh-my-pi", "latest", "omp"),
	local: path.join(HOME, ".local", "share", "omp-local", "current", "omp"),
};
const LLAMA_SERVER = path.join(HOME, "Personal", "Sources", "llama.cpp-local", "build", "bin", "llama-server");
const COUNCIL_SHARE = path.join(HOME, ".local", "share", "omp-council");
export const TTS_VENV = path.join(COUNCIL_SHARE, "tts-venv");
export const TTS_HF_HOME = path.join(COUNCIL_SHARE, "hf");
export const TTS_SERVER_SCRIPT = path.join(COUNCIL_SHARE, "tts-server.py");

/** Idempotent: create the pinned venv, verify versions, fetch both models into HF_HOME. */
export async function ensureTtsRuntime(): Promise<string> {
	const python = path.join(TTS_VENV, "bin", "python");
	const check = await run([
		python,
		"-c",
		"import torch, transformers, faster_qwen3_tts, importlib.metadata as m; print(torch.__version__, transformers.__version__, m.version('faster-qwen3-tts'), torch.cuda.is_available())",
	]).catch(() => ({ code: 1, out: "" }));
	const want = `${TTS_PACKAGES.torch.split("==")[1]} ${TTS_PACKAGES.pins[1].split("==")[1]} ${TTS_PACKAGES.pins[0].split("==")[1]} True`;
	if (check.code !== 0 || check.out.trim() !== want) {
		if (!fs.existsSync(python)) {
			const venv = await run(["uv", "venv", "-q", "-p", TTS_PACKAGES.python, TTS_VENV]);
			if (venv.code !== 0) throw new Error(`uv venv failed: ${venv.out}`);
		}
		const overrides = path.join(COUNCIL_SHARE, "tts-overrides.txt");
		fs.writeFileSync(overrides, `${TTS_PACKAGES.torch}\n${TTS_PACKAGES.torchaudio}\n`);
		const install = await run([
			"uv",
			"pip",
			"install",
			"-q",
			"--python",
			python,
			"--extra-index-url",
			TTS_PACKAGES.torchIndex,
			"--index-strategy",
			"unsafe-best-match",
			"--override",
			overrides,
			TTS_PACKAGES.torch,
			TTS_PACKAGES.torchaudio,
			...TTS_PACKAGES.pins,
		]);
		if (install.code !== 0) throw new Error(`TTS venv install failed: ${install.out.slice(-800)}`);
		const again = await run([
			python,
			"-c",
			"import torch, transformers, faster_qwen3_tts, importlib.metadata as m; print(torch.__version__, transformers.__version__, m.version('faster-qwen3-tts'), torch.cuda.is_available())",
		]);
		if (again.out.trim() !== want) throw new Error(`TTS venv has ${again.out.trim()}, expected ${want}`);
	}
	const download = await run([
		"env",
		`HF_HOME=${TTS_HF_HOME}`,
		python,
		"-c",
		`from huggingface_hub import snapshot_download\nfor r in ${JSON.stringify(TTS_PACKAGES.models)}: snapshot_download(r)`,
	]);
	if (download.code !== 0) throw new Error(`TTS weights download failed: ${download.out.slice(-800)}`);
	writeWithBackup(TTS_SERVER_SCRIPT, ttsServerSource, 0o755);
	return `${TTS_VENV} (${want}); weights in ${TTS_HF_HOME}`;
}

function log(line: string): void {
	process.stdout.write(`${line}\n`);
}

async function run(cmd: string[]): Promise<{ code: number; out: string }> {
	const proc = Bun.spawn(cmd, { stdin: "inherit", stdout: "pipe", stderr: "pipe" });
	const [out, err, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { code, out: `${out}${err}`.trim() };
}

/** No playback or capture stream is open (restarting PipeWire would cut them). */
export async function audioIdle(): Promise<boolean> {
	const [sinks, sources] = await Promise.all([
		run(["pactl", "list", "short", "sink-inputs"]),
		run(["pactl", "list", "short", "source-outputs"]),
	]);
	return sinks.code === 0 && sources.code === 0 && sinks.out.trim() === "" && sources.out.trim() === "";
}

/** Write a file, keeping a timestamped backup of different previous content. Returns whether it changed. */
export function writeWithBackup(file: string, content: string, mode = 0o644): boolean {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	if (fs.existsSync(file)) {
		const old = fs.readFileSync(file, "utf8");
		if (old === content) return false;
		fs.copyFileSync(file, `${file}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`);
	}
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, content, { mode });
	fs.renameSync(tmp, file);
	return true;
}

/** Stream a model file to disk while hashing; reject (and delete) on any sha256 mismatch. */
export async function downloadVerified(
	spec: VlmModelFile,
	dir: string,
	fetchImpl: typeof fetch = fetch,
): Promise<string> {
	const target = path.join(dir, spec.file);
	if (fs.existsSync(target) && fs.statSync(target).size === spec.bytes) {
		const hash = crypto.createHash("sha256");
		for await (const chunk of fs.createReadStream(target)) hash.update(chunk as Buffer);
		if (hash.digest("hex") === spec.sha256) return target;
	}
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const res = await fetchImpl(spec.url, { redirect: "follow" });
	if (!res.ok || !res.body) throw new Error(`download ${spec.file}: HTTP ${res.status}`);
	const part = `${target}.part`;
	const writer = Bun.file(part).writer();
	const hash = crypto.createHash("sha256");
	for await (const chunk of res.body) {
		hash.update(chunk);
		writer.write(chunk);
		await writer.flush();
	}
	await writer.end();
	fs.chmodSync(part, 0o600);
	const digest = hash.digest("hex");
	if (digest !== spec.sha256) {
		fs.rmSync(part, { force: true });
		throw new Error(`${spec.file}: sha256 ${digest} does not match the recorded ${spec.sha256}`);
	}
	fs.renameSync(part, target);
	return target;
}

/** Copy the freshly built main binary into the frozen omp-local location and repoint `current` atomically. */
export async function refreshLocalBinary(bins: InstallBinaries): Promise<string> {
	const check = await run([bins.main, "--version"]);
	if (check.code !== 0) throw new Error(`main binary does not run: ${check.out}`);
	const root = path.dirname(path.dirname(bins.local));
	const dir = path.join(root, VERSION);
	fs.mkdirSync(dir, { recursive: true });
	const dest = path.join(dir, "omp");
	fs.copyFileSync(bins.main, `${dest}.tmp`);
	fs.chmodSync(`${dest}.tmp`, 0o755);
	fs.renameSync(`${dest}.tmp`, dest);
	const verify = await run([dest, "--version"]);
	if (verify.code !== 0) throw new Error(`copied omp-local binary does not run: ${verify.out}`);
	const link = path.join(root, "current");
	const tmpLink = `${link}.tmp-${process.pid}`;
	fs.rmSync(tmpLink, { force: true });
	fs.symlinkSync(VERSION, tmpLink);
	fs.renameSync(tmpLink, link);
	return dest;
}

export interface CouncilInstallOptions {
	install: Install;
	refreshLocal?: boolean;
}

export async function runCouncilInstall({ install, refreshLocal }: CouncilInstallOptions): Promise<number> {
	const bins = DEFAULT_BINARIES;
	const paths = resolveDaemonPaths(defaultCouncilPaths(), install);
	const userUnits = path.join(HOME, ".config", "systemd", "user");
	const confDir = path.join(HOME, ".config", "omp-council");
	let failures = 0;
	const step = async (name: string, fn: () => Promise<string> | string) => {
		try {
			log(`ok    ${name}: ${await fn()}`);
		} catch (error) {
			failures++;
			log(`FAIL  ${name}: ${error instanceof Error ? error.message : String(error)}`);
		}
	};

	if (refreshLocal) await step("omp-local binary", async () => `refreshed → ${await refreshLocalBinary(bins)}`);
	await step("systemd units", () => {
		const changed = [
			writeWithBackup(path.join(userUnits, COUNCIL_UNIT), councilUnit()),
			writeWithBackup(path.join(confDir, "main.env"), councilEnvFile("main", bins), 0o600),
			writeWithBackup(path.join(confDir, "local.env"), councilEnvFile("local", bins), 0o600),
			writeWithBackup(path.join(confDir, "vlm-memcheck.sh"), vlmMemcheckScript(), 0o755),
			writeWithBackup(path.join(userUnits, VLM_UNIT), vlmUnit(LLAMA_SERVER, paths.models)),
		].filter(Boolean).length;
		return `${changed} file(s) written`;
	});
	await step("polkit action", async () => {
		const dest = `/usr/share/polkit-1/actions/${POLKIT_RELAX_ACTION}.policy`;
		if (fs.existsSync(dest) && fs.readFileSync(dest, "utf8") === polkitPolicy()) return "up to date";
		const tmp = path.join(os.tmpdir(), `${POLKIT_RELAX_ACTION}.policy`);
		fs.writeFileSync(tmp, polkitPolicy(), { mode: 0o644 });
		const r = await run(["pkexec", "install", "-m", "0644", tmp, dest]);
		fs.rmSync(tmp, { force: true });
		if (r.code !== 0) throw new Error(`pkexec install failed: ${r.out}`);
		return dest;
	});
	await step("PipeWire echo cancel", async () => {
		const file = path.join(HOME, ".config", "pipewire", "pipewire.conf.d", AEC_CONF_NAME);
		const changed = writeWithBackup(file, aecConf());
		if (await sourceExists(AEC_SOURCE_NODE)) return `${file}; ${AEC_SOURCE_NODE} active`;
		if (!(await audioIdle())) {
			return `${file}${changed ? " written" : ""}; restart pending (audio in use) — the daemon hosts echo-cancel at runtime meanwhile`;
		}
		await run([
			"systemctl",
			"--user",
			"restart",
			"pipewire.service",
			"pipewire-pulse.service",
			"wireplumber.service",
		]);
		for (let i = 0; i < 20 && !(await sourceExists(AEC_SOURCE_NODE)); i++) await Bun.sleep(250);
		if (!(await sourceExists(AEC_SOURCE_NODE)))
			throw new Error(`${AEC_SOURCE_NODE} did not appear after the PipeWire restart`);
		// The system default mic is deliberately left alone; the daemon opens this source by name.
		return `${file}; PipeWire restarted (idle); ${AEC_SOURCE_NODE} active`;
	});
	await step("Hyprland PiP rule + stop-all bind", () => {
		const snippet = path.join(HOME, ".config", "hypr", HYPR_SNIPPET_NAME);
		writeWithBackup(snippet, hyprSnippet(bins.main));
		const main = path.join(HOME, ".config", "hypr", "hyprland.lua");
		const text = fs.readFileSync(main, "utf8");
		const line = 'require("hypr.council")';
		if (!text.includes(line)) {
			const anchor = 'require("hypr.windows")';
			if (!text.includes(anchor)) throw new Error(`${anchor} not found in hyprland.lua; add ${line} by hand`);
			writeWithBackup(main, text.replace(anchor, `${anchor}\n${line}`));
		}
		return snippet;
	});
	await step("persona TTS (Qwen3-TTS RU+EN)", async () => {
		const detail = await ensureTtsRuntime();
		writeWithBackup(
			path.join(userUnits, TTS_UNIT),
			ttsUnit(path.join(TTS_VENV, "bin", "python"), TTS_SERVER_SCRIPT, TTS_HF_HOME),
		);
		return detail;
	});
	await step("voice models", async () => Object.values(await ensureVoiceModels(paths.models)).join(", "));
	await step("local VLM weights (sha256-verified)", async () => {
		const files: string[] = [];
		for (const spec of VLM_MODEL_FILES) files.push(await downloadVerified(spec, paths.models));
		return files.join(", ");
	});
	await step("units enabled", async () => {
		await run(["systemctl", "--user", "daemon-reload"]);
		const r = await run(["systemctl", "--user", "enable", "--now", `omp-council@${install}.service`]);
		if (r.code !== 0) throw new Error(r.out);
		// Model servers are demand-driven: the live daemon starts/stops them (memory is shared with omp-local-llm).
		await run(["systemctl", "--user", "disable", VLM_UNIT, TTS_UNIT]);
		return `omp-council@${install} enabled; ${VLM_UNIT} and ${TTS_UNIT} installed, started on demand by the daemon`;
	});

	await step("linger", async () => {
		const r = await run(["loginctl", "show-user", os.userInfo().username, "-p", "Linger"]);
		if (r.out.trim() === "Linger=yes") return "on";
		const en = await run(["loginctl", "enable-linger", os.userInfo().username]);
		if (en.code !== 0) throw new Error(`enable-linger failed: ${en.out}`);
		return "enabled";
	});
	return failures === 0 ? 0 : 1;
}
