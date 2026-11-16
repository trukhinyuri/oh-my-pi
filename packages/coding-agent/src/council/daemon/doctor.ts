/**
 * `omp council doctor|status` (spec §6, §12 Availability): checks every moving
 * part the daemon depends on and reports weekly availability from the uptime
 * log (heartbeat every 30 s; a gap > 90 s counts as downtime; target ≥ 99.5 %
 * = ≤ 50.4 min/week, A10).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Install } from "../types";
import { POLKIT_RELAX_ACTION } from "./auth";
import { CouncilClient } from "./client";
import { readJsonl } from "./jsonl";
import { defaultCouncilPaths, resolveDaemonPaths } from "./paths";
import { VOICE_MODELS } from "../voice/voice-models";
import { COUNCIL_VLM_PORT } from "../perception/vlm";
import { AEC_CONF_NAME } from "../install/templates";
import { collectKeyAndDataChecks, collectModelChecks } from "./doctor-models";

export interface DoctorCheck {
	name: string;
	ok: boolean;
	detail: string;
	critical: boolean;
}

async function sh(cmd: string[]): Promise<{ code: number; out: string }> {
	try {
		const proc = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 10_000 });
		const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
		return { code, out: out.trim() };
	} catch (error) {
		return { code: 127, out: String(error) };
	}
}

/** Availability over `windowMs` from heartbeat records: downtime = gaps longer than `gapMs`. */
export function availability(
	records: Array<{ at: string; event: string }>,
	now: number,
	windowMs = 7 * 86_400_000,
	gapMs = 90_000,
): { ratio: number; downtimeMs: number } {
	const start = now - windowMs;
	const times = records
		.map(r => Date.parse(r.at))
		.filter(t => Number.isFinite(t) && t >= start && t <= now)
		.sort((a, b) => a - b);
	if (times.length === 0) return { ratio: 0, downtimeMs: windowMs };
	let down = Math.max(0, times[0] - start - gapMs);
	for (let i = 1; i < times.length; i++) {
		const gap = times[i] - times[i - 1];
		if (gap > gapMs) down += gap;
	}
	const tail = now - times[times.length - 1];
	if (tail > gapMs) down += tail;
	down = Math.min(windowMs, down);
	return { ratio: 1 - down / windowMs, downtimeMs: down };
}

export async function collectDoctor(install: Install, opts: { probe?: boolean } = {}): Promise<DoctorCheck[]> {
	const paths = resolveDaemonPaths(defaultCouncilPaths(), install);
	const checks: DoctorCheck[] = [];
	const add = (name: string, ok: boolean, detail: string, critical = true) =>
		checks.push({ name, ok, detail, critical });

	const unit = await sh(["systemctl", "--user", "is-active", `omp-council@${install}.service`]);
	add("systemd unit", unit.out === "active", `omp-council@${install}: ${unit.out || "unknown"}`);
	const linger = await sh(["loginctl", "show-user", os.userInfo().username, "-p", "Linger"]);
	add("linger (start at boot)", linger.out === "Linger=yes", linger.out || "unknown");
	try {
		const mode = fs.statSync(paths.token).mode & 0o777;
		add("ipc token", mode === 0o600, `${paths.token} mode ${mode.toString(8)}`);
	} catch {
		add("ipc token", false, `${paths.token} missing`);
	}
	try {
		const client = await CouncilClient.connect(paths.socket, paths.token, "omp-doctor");
		const st = await client.call("council.status", {});
		client.close();
		add(
			"daemon",
			true,
			`v${st.version} protocol ${st.protocol} live=${st.live} up ${Math.round(st.uptimeMs / 1000)} s`,
		);
		for (const s of st.servers) add(`server ${s.name}`, s.ok, s.detail ?? "", s.name !== "vlm");
		for (const d of st.degraded) add("degraded", false, d, false);
	} catch (error) {
		add(
			"daemon",
			false,
			`not reachable at ${paths.socket}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const holder = (() => {
		try {
			return JSON.parse(fs.readFileSync(paths.liveLock, "utf8")) as { install: string; pid: number; since: string };
		} catch {
			return null;
		}
	})();
	add(
		"live lock",
		holder !== null,
		holder
			? `held by ${holder.install} pid ${holder.pid} since ${holder.since}`
			: "no live daemon (perception, audio, scheduler idle)",
	);
	add(
		"polkit action",
		fs.existsSync(`/usr/share/polkit-1/actions/${POLKIT_RELAX_ACTION}.policy`),
		POLKIT_RELAX_ACTION,
	);
	add(
		"echo cancel (AEC)",
		fs.existsSync(path.join(os.homedir(), ".config", "pipewire", "pipewire.conf.d", AEC_CONF_NAME)),
		AEC_CONF_NAME,
		false,
	);
	for (const m of VOICE_MODELS)
		add(`voice model ${m.key}`, fs.existsSync(path.join(paths.models, m.file)), m.file, false);
	const vlm = await sh(["systemctl", "--user", "is-active", "omp-council-vlm.service"]);
	add("local VLM", vlm.out === "active", `omp-council-vlm :${COUNCIL_VLM_PORT} ${vlm.out}`, false);
	for (const bin of ["grim", "hyprctl", "tesseract", "agent-desktop", "pkcheck", "systemd-run", "omarchy"]) {
		const which = await sh(["sh", "-c", `command -v ${bin}`]);
		add(`tool ${bin}`, which.code === 0, which.out || "missing", bin !== "tesseract");
	}
	let dead = 0;
	try {
		dead = fs.readdirSync(paths.deadLetter).length;
	} catch {
		dead = 0;
	}
	add("inbox dead letters", dead === 0, `${dead}`, false);
	checks.push(...(await collectKeyAndDataChecks(paths.keysDir)));
	try {
		checks.push(...(await collectModelChecks(install, { probe: opts.probe !== false })));
	} catch (error) {
		add("models", false, `model registry unavailable: ${error instanceof Error ? error.message : String(error)}`);
	}
	const avail = availability(readJsonl<{ at: string; event: string }>(paths.uptimeLog), Date.now());
	add(
		"availability 7 d",
		avail.ratio >= 0.995,
		`${(avail.ratio * 100).toFixed(2)} % (down ${(avail.downtimeMs / 60_000).toFixed(1)} min; gate ≤ 50.4)`,
		false,
	);
	return checks;
}

export async function runCouncilDoctor({ install, probe }: { install: Install; probe?: boolean }): Promise<number> {
	const checks = await collectDoctor(install, { probe });
	for (const c of checks)
		process.stdout.write(`${c.ok ? "ok  " : c.critical ? "FAIL" : "warn"}  ${c.name}: ${c.detail}\n`);
	return checks.some(c => !c.ok && c.critical) ? 1 : 0;
}

export async function runCouncilStatus({ install }: { install: Install }): Promise<number> {
	const paths = resolveDaemonPaths(defaultCouncilPaths(), install);
	try {
		const client = await CouncilClient.connect(paths.socket, paths.token, "omp-status");
		const st = await client.call("council.status", {});
		client.close();
		process.stdout.write(`${JSON.stringify(st, null, 2)}\n`);
		return 0;
	} catch (error) {
		process.stderr.write(
			`council daemon (${install}) not reachable: ${error instanceof Error ? error.message : String(error)}\n`,
		);
		return 1;
	}
}
