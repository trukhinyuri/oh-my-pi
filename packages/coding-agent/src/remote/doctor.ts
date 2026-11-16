/**
 * `omp remote doctor [host]` — read-only readiness check for SSH remote workers.
 *
 * Answers "can a subagent with `host: <name>` run there right now, and if not, what is
 * missing?" without changing anything on the remote host: it only connects, reads
 * versions and paths, and inspects the bare mirror for the current repository.
 */

import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { ptree, VERSION } from "@oh-my-pi/pi-utils";
import { normalizeRemotePlatformTag } from "../cli/remote-cli";
import { buildRemoteCommand, ensureConnection, type SSHConnectionTarget } from "../ssh/connection-manager";
import { quotePosixArgument } from "../utils/shell-quote";
import { computeHostSlots, formatRemoteOmpCommand, parseOmpExactVersion } from "./host-pool";
import { computeRepoKey, quoteRemoteWorkRootExpr } from "./repo-sync";

export type RemoteDoctorStatus = "ok" | "warn" | "fail";

export interface RemoteDoctorCheck {
	id: string;
	status: RemoteDoctorStatus;
	detail: string;
	fix?: string;
}

export interface RemoteDoctorProbe {
	platformTag: string;
	home: string;
	ompVersion: string;
	ompWorker: boolean;
	syncedPath: string;
	syncedVersion: string;
	syncedWorker: boolean;
	git: string;
	receivePack: boolean;
	setsid: boolean;
	workRoot: string;
	workRootWritable: boolean;
	mirror: boolean;
	mirrorHasHead: boolean;
	cores: number;
	memGb: number;
}

export interface RemoteDoctorContext {
	hostName: string;
	destination: string;
	/** `remote.hosts[].command`, when configured. */
	command?: string;
	/** Whether `hostName` is a `remote.hosts` (or `ssh.json` worker) entry. */
	configured: boolean;
	remoteEnabled: boolean;
	localVersion: string;
	localPlatformTag: string;
	repo?: { root: string; headSha: string };
	configuredSlots?: number;
}

export interface RemoteDoctorReport {
	host: string;
	destination: string;
	ok: boolean;
	checks: RemoteDoctorCheck[];
}

const SCRIPT_MARKER = "OMP_DOCTOR";

/** Remote shell script that reports, and never changes, the worker prerequisites on a host. */
export function buildRemoteDoctorScript(options: {
	command?: string;
	version: string;
	repoKey?: string;
	headSha?: string;
}): string {
	const ompCmd = formatRemoteOmpCommand(options.command);
	const syncedRel = `.omp/remote-work/bin/${options.version}/omp`;
	const safeKey = options.repoKey?.replace(/[^a-zA-Z0-9._-]/g, "") ?? "";
	const safeHead = options.headSha && /^[0-9a-f]{7,64}$/.test(options.headSha) ? options.headSha : "";
	const emit = (key: string, expr: string) => `printf '${SCRIPT_MARKER}\\t${key}\\t%s\\n' ${expr}`;
	const workerCase = (cmd: string, key: string) =>
		`case "$(${cmd} worker --help 2>&1)" in *--stdio*) ${emit(key, "1")} ;; *) ${emit(key, "0")} ;; esac`;
	return [
		`work_root=${quoteRemoteWorkRootExpr()}`,
		emit("os", '"$(uname -s 2>/dev/null || echo unknown)"'),
		emit("arch", '"$(uname -m 2>/dev/null || echo unknown)"'),
		emit("home", '"$HOME"'),
		emit("omp_version", `"$(${ompCmd} --version 2>/dev/null | sed -n 1p)"`),
		workerCase(ompCmd, "omp_worker"),
		`synced="$HOME"/${quotePosixArgument(syncedRel)}`,
		`if [ -x "$synced" ]; then ${emit("synced_path", '"$synced"')}; ${emit("synced_version", '"$("$synced" --version 2>/dev/null | sed -n 1p)"')}; ${workerCase('"$synced"', "synced_worker")}; fi`,
		emit("git", '"$(git --version 2>/dev/null)"'),
		`if command -v git-receive-pack >/dev/null 2>&1; then ${emit("receive_pack", "1")}; else ${emit("receive_pack", "0")}; fi`,
		`if command -v setsid >/dev/null 2>&1; then ${emit("setsid", "1")}; else ${emit("setsid", "0")}; fi`,
		emit("work_root", '"$work_root"'),
		`if [ -d "$work_root" ]; then probe_dir="$work_root"; else probe_dir="$HOME"; fi`,
		`if [ -w "$probe_dir" ]; then ${emit("work_writable", "1")}; else ${emit("work_writable", "0")}; fi`,
		safeKey
			? `mirror="$work_root/mirrors/${safeKey}.git"; if [ -d "$mirror" ]; then ${emit("mirror", "1")}; else ${emit("mirror", "0")}; fi`
			: emit("mirror", "0"),
		safeKey && safeHead
			? `if [ -d "$mirror" ] && git --git-dir="$mirror" cat-file -e ${quotePosixArgument(`${safeHead}^{commit}`)} 2>/dev/null; then ${emit("mirror_head", "1")}; else ${emit("mirror_head", "0")}; fi`
			: emit("mirror_head", "0"),
		emit("cores", '"$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 0)"'),
		`mem=$(awk '/MemTotal:/ { printf "%d", int($2 / 1048576) }' /proc/meminfo 2>/dev/null || true)`,
		`if [ -z "$mem" ] || [ "$mem" = "0" ]; then mem=$(sysctl -n hw.memsize 2>/dev/null | awk '{ printf "%d", int($1 / 1073741824) }' || true); fi`,
		emit("mem", '"$mem"'),
	].join("; ");
}

/** Parse the `OMP_DOCTOR\t<key>\t<value>` lines emitted by {@link buildRemoteDoctorScript}. */
export function parseRemoteDoctorOutput(stdout: string): RemoteDoctorProbe {
	const fields = new Map<string, string>();
	for (const line of stdout.split(/\r?\n/)) {
		const parts = line.split("\t");
		if (parts[0] !== SCRIPT_MARKER || parts.length < 3) continue;
		fields.set(parts[1]!, parts.slice(2).join("\t").trim());
	}
	if (!fields.has("os")) {
		throw new Error("Remote doctor probe produced no output (is the login shell POSIX-compatible?)");
	}
	const flag = (key: string) => fields.get(key) === "1";
	const int = (key: string) => Number.parseInt(fields.get(key) ?? "", 10) || 0;
	return {
		platformTag: normalizeRemotePlatformTag(fields.get("os") ?? "unknown", fields.get("arch") ?? "unknown"),
		home: fields.get("home") ?? "",
		ompVersion: fields.get("omp_version") ?? "",
		ompWorker: flag("omp_worker"),
		syncedPath: fields.get("synced_path") ?? "",
		syncedVersion: fields.get("synced_version") ?? "",
		syncedWorker: flag("synced_worker"),
		git: fields.get("git") ?? "",
		receivePack: flag("receive_pack"),
		setsid: flag("setsid"),
		workRoot: fields.get("work_root") ?? "",
		workRootWritable: flag("work_writable"),
		mirror: flag("mirror"),
		mirrorHasHead: flag("mirror_head"),
		cores: int("cores"),
		memGb: int("mem"),
	};
}

/** Turn a probe into ordered checks with the exact next step for every non-ok result. */
export function evaluateRemoteDoctor(probe: RemoteDoctorProbe, ctx: RemoteDoctorContext): RemoteDoctorCheck[] {
	const checks: RemoteDoctorCheck[] = [];
	const name = ctx.hostName;
	const cmdLabel = ctx.command?.trim() || "omp";

	if (ctx.configured) {
		checks.push({ id: "config", status: "ok", detail: `remote.hosts entry "${name}" (ssh: ${ctx.destination})` });
	} else {
		checks.push({
			id: "config",
			status: "warn",
			detail: `"${name}" is not in remote.hosts, so subagents cannot be placed there yet`,
			fix: `add to config: remote.hosts: [{ name: ${name}, ssh: ${ctx.destination} }]`,
		});
	}
	if (!ctx.remoteEnabled) {
		checks.push({
			id: "enabled",
			status: "warn",
			detail: "remote.enabled is false; host placement is ignored",
			fix: "set remote.enabled: true",
		});
	}

	checks.push({ id: "ssh", status: "ok", detail: `connected to ${ctx.destination} without a password prompt` });

	const slots = computeHostSlots(Math.max(1, probe.cores), Math.max(1, probe.memGb), ctx.configuredSlots);
	checks.push({
		id: "platform",
		status: slots > 0 ? "ok" : "warn",
		detail: `${probe.platformTag}, ${probe.cores} cores, ${probe.memGb} GiB -> ${slots} worker slot(s)`,
		...(slots > 0 ? {} : { fix: `set remote.hosts[${name}].slots explicitly` }),
	});

	const want = ctx.localVersion;
	const ompVersion = parseOmpExactVersion(probe.ompVersion);
	if (ompVersion === want && probe.ompWorker) {
		checks.push({ id: "omp", status: "ok", detail: `${cmdLabel} is ${want} and speaks 'omp worker --stdio'` });
	} else {
		const found = probe.ompVersion
			? `${cmdLabel} reports "${probe.ompVersion}"${probe.ompWorker ? "" : " without 'omp worker --stdio'"}`
			: `${cmdLabel} was not found on the non-interactive PATH`;
		const syncedOk = parseOmpExactVersion(probe.syncedVersion) === want && probe.syncedWorker;
		const syncedTarget = `${probe.home || "$HOME"}/.omp/remote-work/bin/${want}/omp`;
		let fix: string;
		if (syncedOk) {
			fix = `a matching build is already synced: set remote.hosts[${name}].command: ${probe.syncedPath}`;
		} else if (probe.platformTag === ctx.localPlatformTag) {
			fix =
				`same platform as this machine: run 'omp remote ${name} --sync-binary' to copy this build to ` +
				`${syncedTarget}, then set remote.hosts[${name}].command: ${syncedTarget}`;
		} else {
			fix =
				`build or install omp-ng ${want} for ${probe.platformTag} on ${name} (upstream npm packages have no ` +
				`'omp worker'), then point remote.hosts[${name}].command at it`;
		}
		checks.push({ id: "omp", status: "fail", detail: `${found}; workers need omp-ng ${want}`, fix });
	}

	if (probe.git && probe.receivePack) {
		checks.push({ id: "git", status: "ok", detail: probe.git });
	} else {
		checks.push({
			id: "git",
			status: "fail",
			detail: probe.git ? "git-receive-pack is not on the non-interactive PATH" : "git is not installed",
			fix: `install git on ${name}; repository sync pushes over ssh into a bare mirror`,
		});
	}

	checks.push(
		probe.workRootWritable
			? { id: "workdir", status: "ok", detail: `${probe.workRoot} is writable` }
			: {
					id: "workdir",
					status: "fail",
					detail: `${probe.workRoot} (or its parent) is not writable`,
					fix: "fix permissions or set OMP_REMOTE_WORK_DIR",
				},
	);

	if (!probe.setsid) {
		checks.push({
			id: "setsid",
			status: "warn",
			detail: "setsid is missing; abort cleanup falls back to perl/python3 process groups",
		});
	}

	if (!ctx.repo) {
		checks.push({
			id: "repo-sync",
			status: "warn",
			detail: "not inside a git repository; run the doctor from the repository you want to offload",
		});
	} else if (probe.mirror && probe.mirrorHasHead) {
		checks.push({
			id: "repo-sync",
			status: "ok",
			detail: `mirror warm: HEAD ${ctx.repo.headSha.slice(0, 12)} of ${ctx.repo.root} is already on ${name}`,
		});
	} else if (probe.mirror) {
		checks.push({
			id: "repo-sync",
			status: "ok",
			detail: `mirror present; the next run pushes only commits after its last sync of ${ctx.repo.root}`,
		});
	} else {
		checks.push({
			id: "repo-sync",
			status: "warn",
			detail: `cold: the first remote run pushes the full history of ${ctx.repo.root}`,
		});
	}
	return checks;
}

/** Read the local repository identity the remote mirror is keyed on, if `cwd` is inside one. */
export async function resolveDoctorRepo(cwd: string): Promise<{ root: string; headSha: string } | undefined> {
	const root = vcs.git(cwd)?.info().repoRoot;
	if (!root) return undefined;
	const headSha = (await vcs.requireGit(root).headSha()) ?? "";
	return headSha ? { root, headSha } : undefined;
}

/** Run the read-only doctor against one host. Never throws for host-side failures. */
export async function runRemoteDoctor(
	target: SSHConnectionTarget,
	ctx: Omit<RemoteDoctorContext, "localVersion" | "localPlatformTag"> &
		Partial<Pick<RemoteDoctorContext, "localVersion" | "localPlatformTag">>,
	options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<RemoteDoctorReport> {
	const full: RemoteDoctorContext = {
		...ctx,
		localVersion: ctx.localVersion ?? VERSION,
		localPlatformTag: ctx.localPlatformTag ?? `${process.platform}-${process.arch}`,
	};
	const finish = (checks: RemoteDoctorCheck[]): RemoteDoctorReport => ({
		host: full.hostName,
		destination: full.destination,
		ok: checks.every(check => check.status !== "fail"),
		checks,
	});
	let stdout: string;
	try {
		const script = buildRemoteDoctorScript({
			command: full.command,
			version: full.localVersion,
			repoKey: full.repo ? computeRepoKey(full.repo.root) : undefined,
			headSha: full.repo?.headSha,
		});
		await ensureConnection(target);
		const args = await buildRemoteCommand(target, `sh -c ${quotePosixArgument(script)}`);
		using child = ptree.spawn(["ssh", ...args], {
			signal: ptree.combineSignals(options.signal, options.timeoutMs ?? 60_000),
		});
		stdout = new TextDecoder("utf-8").decode(await child.bytes());
		await child.exitedCleanly;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return finish([
			{
				id: "ssh",
				status: "fail",
				detail: `cannot reach ${full.destination}: ${message.trim()}`,
				fix: `'ssh -o BatchMode=yes ${full.destination} true' must succeed without a password (key in ssh-agent or ~/.ssh/config)`,
			},
		]);
	}
	let probe: RemoteDoctorProbe;
	try {
		probe = parseRemoteDoctorOutput(stdout);
	} catch (error) {
		return finish([
			{ id: "ssh", status: "ok", detail: `connected to ${full.destination}` },
			{ id: "probe", status: "fail", detail: error instanceof Error ? error.message : String(error) },
		]);
	}
	return finish(evaluateRemoteDoctor(probe, full));
}

/** Plain-text rendering for the CLI. */
export function formatRemoteDoctorReport(report: RemoteDoctorReport): string {
	const lines = [`${report.host} (${report.destination}): ${report.ok ? "ready" : "not ready"}`];
	for (const check of report.checks) {
		lines.push(`  ${check.status.padEnd(4)}  ${check.id.padEnd(9)}  ${check.detail}`);
		if (check.fix) lines.push(`  ${"".padEnd(4)}  ${"".padEnd(9)}  fix: ${check.fix}`);
	}
	return lines.join("\n");
}
