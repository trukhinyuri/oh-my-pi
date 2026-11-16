/**
 * `omp remote <host> [path]` — remote-development mode over SSH.
 *
 * Runs `omp` directly on the remote host (where the repository, tools, LSP, and
 * shell live) while keeping all LLM credentials on the local coordinator host
 * via an `omp auth-gateway` reverse SSH tunnel.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { $which, getNativesDir, isRecord, ptree, VERSION } from "@oh-my-pi/pi-utils";
import * as capability from "../capability";
import { type SSHHost, sshCapability } from "../capability/ssh";
import { lookup as lookupSetting } from "../config/registry";
import { Settings } from "../config/settings";
import {
	ensureGatewayTunnel,
	type GatewayTunnelOptions,
	type GatewayTunnelScope,
	normalizeGatewayModelGrants,
	REMOTE_GATEWAY_TOKEN_ENV,
} from "../remote/gateway-tunnel";
import * as connectionManager from "../ssh/connection-manager";
import type { SSHConnectionTarget } from "../ssh/connection-manager";
import { resolveExecutablePath } from "../subprocess/worker-client";
import { quotePosixArgument } from "../utils/shell-quote";

// Supplied only by compileCodingAgent's actual native embedding option.
declare const PI_EMBEDDED_NATIVE: boolean | undefined;

export interface RemoteHostSettingEntry {
	name: string;
	ssh: string;
	slots?: number;
	labels?: string[];
	enabled?: boolean;
	command?: string;
}

export interface RemoteCommandFlags {
	cwd?: string;
	print?: string;
	syncBinary?: boolean;
	model?: string[];
}

export interface RemoteCommandArgs {
	host: string;
	path?: string;
	flags: RemoteCommandFlags;
}

export interface RemoteHostProbe {
	os: string;
	arch: string;
	platformTag: string;
	systemOmpPath: string | null;
	systemOmpVersion: string | null;
	syncedOmpPath: string | null;
	syncedOmpVersion: string | null;
}

export type VersionParityDecision =
	| {
			action: "use-remote";
			remoteOmpPath: string;
			version: string;
	  }
	| {
			action: "use-synced";
			remoteOmpPath: string;
			version: string;
	  }
	| {
			action: "sync-binary";
			remoteBinDir: string;
			remoteOmpPath: string;
			version: string;
	  }
	| {
			action: "offer-sync-binary";
			message: string;
			installCommand: string;
	  }
	| {
			action: "print-install-command";
			message: string;
			installCommand: string;
	  }
	| {
			action: "error-arch-mismatch";
			message: string;
			installCommand: string;
	  };

/** Normalize `uname -s` and `uname -m` into an omp platform tag (`linux-arm64`, `linux-x64`, `darwin-arm64`, …). */
export function normalizeRemotePlatformTag(unameOs: string, unameArch: string): string {
	const osRaw = unameOs.trim().toLowerCase();
	const archRaw = unameArch.trim().toLowerCase();

	let platform = osRaw;
	if (osRaw === "linux") platform = "linux";
	else if (osRaw === "darwin") platform = "darwin";
	else if (
		osRaw.startsWith("mingw") ||
		osRaw.startsWith("msys") ||
		osRaw.startsWith("cygwin") ||
		osRaw.startsWith("windows")
	) {
		platform = "win32";
	}

	let arch = archRaw;
	if (archRaw === "aarch64" || archRaw === "arm64") arch = "arm64";
	else if (archRaw === "x86_64" || archRaw === "amd64") arch = "x64";

	return `${platform}-${arch}`;
}

/** Extract a semantic version (`X.Y.Z`) from `omp --version` output (`omp/18.15.0` or `18.15.0`). */
export function parseOmpVersionOutput(raw: string): string | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	const match = /(?:omp\/|v)?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(trimmed);
	return match ? match[1] : null;
}

/** Exact install command to bring a remote host's `omp` to `version` for `platformTag`. */
export function formatRemoteInstallCommand(version: string, platformTag: string): string {
	const leafPkg = `@oh-my-pi/pi-natives-${platformTag}@${version}`;
	return (
		`mise use -g npm:@oh-my-pi/pi-coding-agent@${version} || ` +
		`bun install -g @oh-my-pi/pi-coding-agent@${version} @oh-my-pi/pi-natives@${version} ${leafPkg}`
	);
}

/**
 * Pure decision function for version parity between the local coordinator and
 * the probed remote host.
 */
export function evaluateRemoteVersionParity(
	probe: RemoteHostProbe,
	options: {
		hostName: string;
		localVersion?: string;
		localPlatformTag?: string;
		syncBinary?: boolean;
	},
): VersionParityDecision {
	const localVersion = options.localVersion ?? VERSION;
	const localPlatformTag = options.localPlatformTag ?? `${process.platform}-${process.arch}`;
	const remoteBinDir = `~/.omp/remote-work/bin/${localVersion}`;
	const syncedTarget = `${remoteBinDir}/omp`;
	const installCommand = formatRemoteInstallCommand(localVersion, probe.platformTag);

	if (options.syncBinary) {
		if (probe.platformTag !== localPlatformTag) {
			return {
				action: "error-arch-mismatch",
				installCommand,
				message:
					`Cannot --sync-binary to ${options.hostName}: remote platform is ${probe.platformTag}, ` +
					`local build is ${localPlatformTag}.\n` +
					`Install omp ${localVersion} on ${options.hostName} with:\n  ${installCommand}`,
			};
		}
		return {
			action: "sync-binary",
			remoteBinDir,
			remoteOmpPath: syncedTarget,
			version: localVersion,
		};
	}

	if (probe.systemOmpVersion === localVersion && probe.systemOmpPath) {
		return {
			action: "use-remote",
			remoteOmpPath: probe.systemOmpPath,
			version: localVersion,
		};
	}

	if (probe.syncedOmpVersion === localVersion && probe.syncedOmpPath) {
		return {
			action: "use-synced",
			remoteOmpPath: probe.syncedOmpPath,
			version: localVersion,
		};
	}

	const statusDesc = probe.systemOmpVersion
		? `found omp ${probe.systemOmpVersion} on ${options.hostName}, expected ${localVersion}`
		: `omp is not installed on ${options.hostName} (expected ${localVersion})`;

	if (probe.platformTag === localPlatformTag) {
		return {
			action: "offer-sync-binary",
			installCommand,
			message:
				`Version mismatch (${statusDesc}).\n` +
				`Because ${options.hostName} matches local ${localPlatformTag}, re-run with --sync-binary to copy the local omp binary and native addon to ${remoteBinDir}/:\n` +
				`  omp remote ${options.hostName} --sync-binary\n` +
				`Or install omp ${localVersion} directly on ${options.hostName}:\n  ${installCommand}`,
		};
	}

	return {
		action: "print-install-command",
		installCommand,
		message:
			`Version mismatch (${statusDesc}; remote is ${probe.platformTag}, local is ${localPlatformTag}).\n` +
			`Install omp ${localVersion} on ${options.hostName} with:\n  ${installCommand}`,
	};
}

function parseSshDestinationString(spec: string, name = spec): SSHConnectionTarget {
	let rest = spec.trim();
	let username: string | undefined;
	const atIdx = rest.indexOf("@");
	if (atIdx > 0) {
		username = rest.slice(0, atIdx);
		rest = rest.slice(atIdx + 1);
	}
	let port: number | undefined;
	const colonIdx = rest.lastIndexOf(":");
	if (colonIdx > 0 && !rest.includes("]")) {
		const candidatePort = Number(rest.slice(colonIdx + 1));
		if (Number.isInteger(candidatePort) && candidatePort > 0 && candidatePort <= 65_535) {
			port = candidatePort;
			rest = rest.slice(0, colonIdx);
		}
	}
	return {
		name,
		host: rest,
		...(username ? { username } : {}),
		...(port !== undefined ? { port } : {}),
	};
}

function extractRemoteHostsFromSettings(settings: Settings): RemoteHostSettingEntry[] {
	const handle = lookupSetting("remote.hosts");
	if (handle) {
		const val = handle.get(settings);
		if (Array.isArray(val)) return val as RemoteHostSettingEntry[];
	}
	const merged: RemoteHostSettingEntry[] = [];
	for (const raw of [settings.getProjectSettings(), settings.getGlobalSettings()]) {
		const remoteBlock = isRecord(raw.remote) ? raw.remote : undefined;
		const hosts = remoteBlock && Array.isArray(remoteBlock.hosts) ? remoteBlock.hosts : undefined;
		if (!hosts) continue;
		for (const item of hosts) {
			if (isRecord(item) && typeof item.name === "string" && typeof item.ssh === "string") {
				merged.push({
					name: item.name,
					ssh: item.ssh,
					...(typeof item.slots === "number" ? { slots: item.slots } : {}),
					...(Array.isArray(item.labels)
						? { labels: item.labels.filter((x): x is string => typeof x === "string") }
						: {}),
					...(typeof item.enabled === "boolean" ? { enabled: item.enabled } : {}),
					...(typeof item.command === "string" ? { command: item.command } : {}),
				});
			}
		}
	}
	return merged;
}

/**
 * Resolve a host identifier from `remote.hosts` settings or the `ssh`
 * capability (`ssh.json`), falling back to an OpenSSH destination string.
 */
export async function resolveRemoteDevHost(
	hostArg: string,
	options?: { cwd?: string; settings?: Settings; sshHosts?: SSHHost[] },
): Promise<SSHConnectionTarget> {
	const trimmed = hostArg.trim();
	if (!trimmed) {
		throw new Error("Host name is required: `omp remote <host> [path]`");
	}

	const sshHosts =
		options?.sshHosts ??
		(await capability.loadCapability<SSHHost>(sshCapability.id, options?.cwd ? { cwd: options.cwd } : {})).items;

	const byCapabilityName = sshHosts.find(entry => entry.name === trimmed);
	if (byCapabilityName) {
		return {
			name: byCapabilityName.name,
			host: byCapabilityName.host,
			username: byCapabilityName.username,
			port: byCapabilityName.port,
			keyPath: byCapabilityName.keyPath,
			compat: byCapabilityName.compat,
		};
	}

	let settings = options?.settings;
	if (!settings) {
		try {
			settings = await Settings.loadReadOnly(options?.cwd ? { cwd: options.cwd } : {});
		} catch {
			settings = undefined;
		}
	}
	if (settings) {
		const remoteHosts = extractRemoteHostsFromSettings(settings);
		const matched = remoteHosts.find(entry => entry.name === trimmed && entry.enabled !== false);
		if (matched) {
			const capTarget = sshHosts.find(entry => entry.name === matched.ssh);
			if (capTarget) {
				return {
					name: matched.name,
					host: capTarget.host,
					username: capTarget.username,
					port: capTarget.port,
					keyPath: capTarget.keyPath,
					compat: capTarget.compat,
				};
			}
			return parseSshDestinationString(matched.ssh, matched.name);
		}
	}

	return parseSshDestinationString(trimmed, trimmed);
}

/**
 * Probe OS, architecture, and installed/synced `omp` versions on `host` over a
 * single multiplexed SSH exec call wrapped explicitly in `sh -c`.
 */
export async function probeRemoteOmp(
	host: SSHConnectionTarget,
	localVersion: string = VERSION,
): Promise<RemoteHostProbe> {
	await connectionManager.ensureConnection(host);
	const syncedRel = `.omp/remote-work/bin/${localVersion}/omp`;
	const script = [
		'printf "OS=%s\\n" "$(uname -s 2>/dev/null || echo unknown)"',
		'printf "ARCH=%s\\n" "$(uname -m 2>/dev/null || echo unknown)"',
		'SYS_OMP="$(command -v omp 2>/dev/null || true)"',
		'printf "SYS_PATH=%s\\n" "$SYS_OMP"',
		'if [ -n "$SYS_OMP" ]; then printf "SYS_VER=%s\\n" "$("$SYS_OMP" --version 2>/dev/null | head -n 1 || true)"; else printf "SYS_VER=\\n"; fi',
		`SYNC_OMP="$HOME"/${quotePosixArgument(syncedRel)}`,
		'if [ -x "$SYNC_OMP" ]; then printf "SYNC_PATH=%s\\n" "$SYNC_OMP"; printf "SYNC_VER=%s\\n" "$("$SYNC_OMP" --version 2>/dev/null | head -n 1 || true)"; else printf "SYNC_PATH=\\nSYNC_VER=\\n"; fi',
	].join("; ");

	const wrappedScript = `sh -c ${quotePosixArgument(script)}`;
	const sshArgs = await connectionManager.buildRemoteCommand(host, wrappedScript);
	const child = ptree.spawn(["ssh", ...sshArgs], { stderr: "full" });
	const res = await child.wait({ allowNonZero: true, allowAbort: true, stderr: "full" });
	if (!res.ok) {
		throw new Error(`Failed to probe remote host ${host.name}: ${res.stderr.trim() || `exit ${res.exitCode}`}`);
	}

	const fields = new Map<string, string>();
	for (const line of res.stdout.split(/\r?\n/)) {
		const eq = line.indexOf("=");
		if (eq > 0) {
			fields.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
		}
	}

	const os = fields.get("OS") || "unknown";
	const arch = fields.get("ARCH") || "unknown";
	const systemOmpPath = fields.get("SYS_PATH") || null;
	const systemOmpVersion = parseOmpVersionOutput(fields.get("SYS_VER") ?? "");
	const syncedOmpPath = fields.get("SYNC_PATH") || null;
	const syncedOmpVersion = parseOmpVersionOutput(fields.get("SYNC_VER") ?? "");

	return {
		os,
		arch,
		platformTag: normalizeRemotePlatformTag(os, arch),
		systemOmpPath,
		systemOmpVersion,
		syncedOmpPath,
		syncedOmpVersion,
	};
}

async function openRunningEmbeddedBinary(): Promise<fs.FileHandle | null> {
	if (
		typeof PI_EMBEDDED_NATIVE === "undefined" ||
		!PI_EMBEDDED_NATIVE ||
		process.platform !== "linux" ||
		!path.isAbsolute(process.argv0)
	) {
		return null;
	}
	const binary = await fs.open("/proc/self/exe", "r").catch(() => null);
	if (!binary) return null;
	try {
		// The kernel image must also be the original named program, not a loader
		// or a replacement found through argv0/PATH. Relative argv0 is ambiguous
		// after cwd changes. Keep the proven fd through upload; never reopen it.
		const running = await binary.stat({ bigint: true });
		const launched = await fs.stat(process.argv0, { bigint: true });
		if (running.isFile() && launched.isFile() && running.dev === launched.dev && running.ino === launched.ino) {
			return binary;
		}
	} catch {
		// Missing procfs or an unlinked original is unknown, not known embedded.
	}
	await binary.close();
	return null;
}

async function resolveLocalNativeAddonPath(platformTag: string, version: string): Promise<string | null> {
	const addonFilename = `pi_natives.${platformTag}.node`;
	const execDir = path.dirname(resolveExecutablePath());
	const workspaceNativesDir = path.resolve(import.meta.dir, "..", "..", "..", "natives", "native");
	const candidates = [
		path.join(getNativesDir(), version, addonFilename),
		path.join(execDir, addonFilename),
		path.join(workspaceNativesDir, addonFilename),
	];
	for (const candidate of candidates) {
		try {
			const stat = await fs.stat(candidate);
			if (stat.isFile()) return candidate;
		} catch {}
	}
	return null;
}

async function streamLocalFileToRemote(
	host: SSHConnectionTarget,
	localFile: string | fs.FileHandle,
	remoteHomeRelDir: string,
	remoteFilename: string,
	mode: string,
): Promise<void> {
	const bytes = await fs.readFile(localFile);
	const tmpName = `.${remoteFilename}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
	const remoteScript = [
		`TARGET_DIR="$HOME"/${quotePosixArgument(remoteHomeRelDir)}`,
		'mkdir -p "$TARGET_DIR"',
		`cat > "$TARGET_DIR"/${quotePosixArgument(tmpName)}`,
		`chmod ${quotePosixArgument(mode)} "$TARGET_DIR"/${quotePosixArgument(tmpName)}`,
		`mv -f "$TARGET_DIR"/${quotePosixArgument(tmpName)} "$TARGET_DIR"/${quotePosixArgument(remoteFilename)}`,
	].join(" && ");

	const wrappedScript = `sh -c ${quotePosixArgument(remoteScript)}`;
	const sshArgs = await connectionManager.buildRemoteCommand(host, wrappedScript, { allowStdin: true });
	const child = ptree.spawn(["ssh", ...sshArgs], { stdin: bytes, stderr: "full" });
	const res = await child.wait({ allowNonZero: true, allowAbort: true, stderr: "full" });
	if (!res.ok) {
		throw new Error(
			`Failed to sync ${remoteFilename} to ${host.name}: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
		);
	}
}

/**
 * Copy the local `omp` binary and, unless that exact image is known to embed it,
 * its native companion to `~/.omp/remote-work/bin/<version>/` on `host`.
 */
export async function syncLocalBinaryToRemote(
	host: SSHConnectionTarget,
	options?: {
		localBinaryPath?: string;
		localAddonPath?: string | null;
		version?: string;
		platformTag?: string;
	},
): Promise<{ remoteOmpPath: string }> {
	const version = options?.version ?? VERSION;
	const platformTag = options?.platformTag ?? `${process.platform}-${process.arch}`;
	const runningBinary = options?.localBinaryPath === undefined ? await openRunningEmbeddedBinary() : null;
	try {
		const binary = runningBinary ?? options?.localBinaryPath ?? resolveExecutablePath();
		const addonPath =
			options?.localAddonPath !== undefined
				? options.localAddonPath
				: runningBinary
					? null
					: await resolveLocalNativeAddonPath(platformTag, version);

		const remoteHomeRelDir = `.omp/remote-work/bin/${version}`;
		await streamLocalFileToRemote(host, binary, remoteHomeRelDir, "omp", "0755");
		if (addonPath) {
			const addonFilename = `pi_natives.${platformTag}.node`;
			await streamLocalFileToRemote(host, addonPath, remoteHomeRelDir, addonFilename, "0644");
		}
		return { remoteOmpPath: `$HOME/.omp/remote-work/bin/${version}/omp` };
	} finally {
		await runningBinary?.close();
	}
}

/**
 * Remove a temporary remote gateway token bootstrap directory (`~/.omp/remote-work/run/<id>`).
 */
export async function cleanupRemoteGatewayTokenBootstrap(host: SSHConnectionTarget, relDir: string): Promise<void> {
	const cleanupScript = `rm -rf "$HOME"/${quotePosixArgument(relDir)} 2>/dev/null || true`;
	const wrappedScript = `sh -c ${quotePosixArgument(cleanupScript)}`;
	try {
		const sshArgs = await connectionManager.buildRemoteCommand(host, wrappedScript);
		const child = ptree.spawn(["ssh", ...sshArgs], { stderr: "full" });
		await child.wait({ allowNonZero: true, allowAbort: true, stderr: "full" });
	} catch {
		// Best-effort cleanup.
	}
}

/**
 * Stage `OMP_REMOTE_GATEWAY_TOKEN` over SSH ControlMaster `stdin` into a
 * single-use mode-`0600` file inside its own unique mode-`0700` directory
 * (`~/.omp/remote-work/run/tok-<pid>-<nonce>/token`) so the token never
 * appears in local `ssh` argv or remote `-c` command lines.
 */
export async function stageRemoteGatewayTokenBootstrap(
	host: SSHConnectionTarget,
	token: string,
): Promise<{ relDir: string; cleanup(): Promise<void> }> {
	const nonce = crypto.randomBytes(8).toString("hex");
	const relDir = `.omp/remote-work/run/tok-${process.pid}-${nonce}`;
	const stageScript = [
		"umask 077",
		`RUN_BASE="$HOME"/${quotePosixArgument(".omp/remote-work/run")}`,
		`TOK_DIR="$HOME"/${quotePosixArgument(relDir)}`,
		'TOK_FILE="$TOK_DIR"/token',
		'mkdir -p "$RUN_BASE"',
		'chmod 0700 "$RUN_BASE"',
		'mkdir -m 0700 "$TOK_DIR"',
		'cat > "$TOK_FILE"',
		'chmod 0600 "$TOK_FILE"',
	].join(" && ");

	const wrappedScript = `sh -c ${quotePosixArgument(stageScript)}`;
	const sshArgs = await connectionManager.buildRemoteCommand(host, wrappedScript, { allowStdin: true });
	try {
		const child = ptree.spawn(["ssh", ...sshArgs], {
			stdin: Buffer.from(`${token}\n`, "utf8"),
			stderr: "full",
		});
		const res = await child.wait({ allowNonZero: true, allowAbort: true, stderr: "full" });
		if (!res.ok) {
			await cleanupRemoteGatewayTokenBootstrap(host, relDir);
			throw new Error(`Failed to stage remote gateway token bootstrap on ${host.name} (exit ${res.exitCode})`);
		}
	} catch (err) {
		await cleanupRemoteGatewayTokenBootstrap(host, relDir);
		if (err instanceof Error && err.message.startsWith("Failed to stage remote gateway token bootstrap")) {
			throw err;
		}
		throw new Error(`Failed to stage remote gateway token bootstrap on ${host.name}`);
	}

	let cleaned = false;
	return {
		relDir,
		async cleanup(): Promise<void> {
			if (cleaned) return;
			cleaned = true;
			await cleanupRemoteGatewayTokenBootstrap(host, relDir);
		},
	};
}

/**
 * Build the remote shell command string and full `ssh` argv for
 * `omp remote <host> [path]`.
 *
 * `OMP_REMOTE_GATEWAY_TOKEN` is NEVER embedded in local `ssh` argv or remote
 * shell `-c` arguments: when a gateway token is present (or `tokenBootstrapRelDir`
 * is supplied), the remote `sh -c` wrapper reads the token from its mode-`0600`
 * bootstrap file, unlinks the file and its unique mode-`0700` directory BEFORE
 * `exec`, exports `OMP_REMOTE_GATEWAY_TOKEN`, and `exec`s `omp`.
 */
export async function buildRemoteLaunchSshArgv(
	host: SSHConnectionTarget,
	options: {
		env: Readonly<Record<string, string>>;
		remoteOmpPath: string;
		cwd?: string;
		printPrompt?: string;
		tokenBootstrapRelDir?: string;
	},
): Promise<string[]> {
	const envAssignments: string[] = [];
	let hasGatewayToken = false;
	for (const [key, value] of Object.entries(options.env)) {
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
		if (key === REMOTE_GATEWAY_TOKEN_ENV) {
			if (value.trim().length > 0) hasGatewayToken = true;
			continue;
		}
		envAssignments.push(`${key}=${quotePosixArgument(value)}`);
	}

	let ompExpr: string;
	if (options.remoteOmpPath.startsWith("$HOME/")) {
		const suffix = options.remoteOmpPath.slice("$HOME/".length);
		ompExpr = `"$HOME"/${quotePosixArgument(suffix)}`;
	} else if (options.remoteOmpPath.startsWith("~/")) {
		const suffix = options.remoteOmpPath.slice("~/".length);
		ompExpr = `"$HOME"/${quotePosixArgument(suffix)}`;
	} else {
		ompExpr = quotePosixArgument(options.remoteOmpPath);
	}

	const ompArgs: string[] = [ompExpr];
	if (options.cwd) {
		ompArgs.push("--cwd", quotePosixArgument(options.cwd));
	}
	if (options.printPrompt !== undefined) {
		ompArgs.push("-p", quotePosixArgument(options.printPrompt));
	}

	const execCommand = ["exec", "env", ...envAssignments, ...ompArgs].join(" ");
	const bootstrapRelDir =
		options.tokenBootstrapRelDir ??
		(hasGatewayToken
			? `.omp/remote-work/run/tok-${process.pid}-${crypto.randomBytes(6).toString("hex")}`
			: undefined);

	const innerScript = bootstrapRelDir
		? [
				`TOK_DIR="$HOME"/${quotePosixArgument(bootstrapRelDir)}`,
				'TOK_FILE="$TOK_DIR"/token',
				'if [ ! -r "$TOK_FILE" ]; then rm -rf "$TOK_DIR" 2>/dev/null || true; exit 1; fi',
				'IFS= read -r OMP_REMOTE_GATEWAY_TOKEN < "$TOK_FILE"',
				"READ_RC=$?",
				'rm -f "$TOK_FILE"',
				'rmdir "$TOK_DIR" 2>/dev/null || rm -rf "$TOK_DIR" 2>/dev/null || true',
				'if [ "$READ_RC" -ne 0 ] || [ -z "$OMP_REMOTE_GATEWAY_TOKEN" ]; then exit 1; fi',
				"export OMP_REMOTE_GATEWAY_TOKEN",
				execCommand,
			].join("; ")
		: execCommand;

	const remoteCommand = `sh -c ${quotePosixArgument(innerScript)}`;
	const baseArgs = await connectionManager.buildRemoteCommand(host, remoteCommand, { allowStdin: true });
	const ttyFlag = options.printPrompt !== undefined ? "-T" : "-t";
	if (baseArgs[0] === "--fixture") {
		return ["ssh", "--fixture", baseArgs[1] ?? remoteCommand, ttyFlag];
	}
	const targetAndCmd = baseArgs.slice(-2);
	const optionArgs = baseArgs.slice(0, -2);
	return ["ssh", ttyFlag, ...optionArgs, ...targetAndCmd];
}

/**
 * Resolve the canonical `GatewayTunnelScope` for `omp remote <host>`,
 * expanding role aliases and stripping `:thinkingLevel` / `@upstream` suffixes
 * without ever falling back to an unrestricted wildcard.
 */
export async function resolveRemoteCliTunnelScope(
	modelFlags?: readonly string[],
	options?: { cwd?: string; settings?: Settings },
): Promise<GatewayTunnelScope> {
	let settings = options?.settings;
	if (!settings) {
		try {
			settings = await Settings.loadReadOnly(options?.cwd ? { cwd: options.cwd } : {});
		} catch {
			settings = undefined;
		}
	}
	const rawPatterns = modelFlags && modelFlags.length > 0 ? modelFlags : ["@default", "@smol", "@slow", "@task"];
	const models = normalizeGatewayModelGrants(rawPatterns, { settings });
	return { models };
}

/**
 * Execute `omp remote <host> [path]`:
 *   1. Resolve `host` from `ssh` capability or `remote.hosts`.
 *   2. Probe remote OS/arch/`omp --version` and enforce version parity (or `--sync-binary`).
 *   3. Establish the local auth-gateway + SSH reverse tunnel (`ensureGatewayTunnel`).
 *   4. Stage `OMP_REMOTE_GATEWAY_TOKEN` over ControlMaster stdin into a single-use
 *      mode-`0600` file in its own unique mode-`0700` dir, then spawn `ssh -t`
 *      (or `-T … -p <prompt>`), which unlinks the token file before `exec`.
 *   5. Always clean up the token bootstrap dir, revoke the token, and close the forward on exit.
 */
export async function runRemoteCommand(
	cmd: RemoteCommandArgs,
	deps?: {
		tunnelOptions?: GatewayTunnelOptions;
		localVersion?: string;
		localPlatformTag?: string;
		spawnInteractive?: (argv: string[]) => Promise<number>;
	},
): Promise<number> {
	const remoteCwd = cmd.flags.cwd ?? cmd.path;
	const target = await resolveRemoteDevHost(cmd.host);
	const probe = await probeRemoteOmp(target, deps?.localVersion ?? VERSION);
	const decision = evaluateRemoteVersionParity(probe, {
		hostName: target.name,
		localVersion: deps?.localVersion,
		localPlatformTag: deps?.localPlatformTag,
		syncBinary: cmd.flags.syncBinary,
	});

	let remoteOmpPath: string;
	switch (decision.action) {
		case "use-remote":
		case "use-synced":
			remoteOmpPath = decision.remoteOmpPath;
			break;
		case "sync-binary": {
			const synced = await syncLocalBinaryToRemote(target, {
				version: decision.version,
				platformTag: probe.platformTag,
			});
			remoteOmpPath = synced.remoteOmpPath;
			break;
		}
		case "offer-sync-binary":
		case "print-install-command":
		case "error-arch-mismatch":
			process.stderr.write(`${decision.message}\n`);
			process.exitCode = 1;
			return 1;
	}

	const scope = await resolveRemoteCliTunnelScope(cmd.flags.model);
	const tunnel = await ensureGatewayTunnel(target, scope, deps?.tunnelOptions);
	let bootstrap: { relDir: string; cleanup(): Promise<void> } | undefined;
	try {
		const rawToken = tunnel.env[REMOTE_GATEWAY_TOKEN_ENV];
		if (rawToken) {
			bootstrap = await stageRemoteGatewayTokenBootstrap(target, rawToken);
		}
		const sshArgv = await buildRemoteLaunchSshArgv(target, {
			env: tunnel.env,
			remoteOmpPath,
			cwd: remoteCwd,
			printPrompt: cmd.flags.print,
			tokenBootstrapRelDir: bootstrap?.relDir,
		});

		if (deps?.spawnInteractive) {
			const code = await deps.spawnInteractive(sshArgv);
			if (code !== 0) process.exitCode = code;
			return code;
		}

		if (sshArgv[1] === "--fixture") {
			const child = ptree.spawn(sshArgv, { stderr: "full" });
			const res = await child.wait({ allowNonZero: true, allowAbort: true, stderr: "full" });
			const code = res.exitCode ?? 1;
			if (code !== 0) process.exitCode = code;
			return code;
		}

		const sshBin = $which("ssh");
		if (!sshBin) {
			throw new Error("ssh binary not found on PATH");
		}
		const proc = Bun.spawn({
			cmd: [sshBin, ...sshArgv.slice(1)],
			stdin: "inherit",
			stdout: "inherit",
			stderr: "inherit",
		});
		const exitCode = await proc.exited;
		if (exitCode !== 0) {
			process.exitCode = exitCode;
		}
		return exitCode;
	} finally {
		await Promise.allSettled([bootstrap?.cleanup(), tunnel.close()]);
	}
}
