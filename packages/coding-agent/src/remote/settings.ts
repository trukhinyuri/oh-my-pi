import { isRecord } from "@oh-my-pi/pi-utils";
import type { SSHHost } from "../capability/ssh";
import { register, type ScopeLike } from "../config/registry";
import type { SSHConnectionTarget } from "../ssh/connection-manager";

export interface RemoteHostSetting {
	name: string;
	ssh: string;
	slots?: number;
	labels?: string[];
	enabled?: boolean;
	/** Overrides the remote omp invocation (e.g. `bun /path/to/cli.ts`) for dev and tests. */
	command?: string;
}

export interface RemoteRepoSetting {
	setup?: string[];
}

export type RemotePlacementPolicy = "local-first" | "spread";

const EMPTY_REMOTE_HOSTS: readonly RemoteHostSetting[] = [];
const EMPTY_REMOTE_REPOS: Readonly<Record<string, RemoteRepoSetting>> = {};

function validateRemoteHosts(value: unknown): void {
	if (value === undefined) return;
	if (!Array.isArray(value)) {
		throw new Error(`Invalid remote.hosts: expected an array of host entries, got ${Bun.inspect(value)}.`);
	}
	const seen = new Set<string>();
	for (const [index, entry] of value.entries()) {
		if (!isRecord(entry)) {
			throw new Error(`Invalid remote.hosts[${index}]: expected an object, got ${Bun.inspect(entry)}.`);
		}
		if (typeof entry.name !== "string" || entry.name.trim().length === 0) {
			throw new Error(`Invalid remote.hosts[${index}].name: expected a non-empty string.`);
		}
		const name = entry.name.trim();
		if (seen.has(name)) {
			throw new Error(`Invalid remote.hosts[${index}].name: duplicate host name "${name}".`);
		}
		seen.add(name);
		if (typeof entry.ssh !== "string" || entry.ssh.trim().length === 0) {
			throw new Error(`Invalid remote.hosts[${index}].ssh: expected a non-empty string.`);
		}
		if (
			entry.slots !== undefined &&
			(typeof entry.slots !== "number" || !Number.isSafeInteger(entry.slots) || entry.slots <= 0)
		) {
			throw new Error(
				`Invalid remote.hosts[${index}].slots: expected a positive integer, got ${Bun.inspect(entry.slots)}.`,
			);
		}
		if (
			entry.labels !== undefined &&
			(!Array.isArray(entry.labels) ||
				!entry.labels.every(label => typeof label === "string" && label.trim().length > 0))
		) {
			throw new Error(`Invalid remote.hosts[${index}].labels: expected an array of non-empty strings.`);
		}
		if (entry.enabled !== undefined && typeof entry.enabled !== "boolean") {
			throw new Error(`Invalid remote.hosts[${index}].enabled: expected a boolean.`);
		}
		if (entry.command !== undefined && (typeof entry.command !== "string" || entry.command.trim().length === 0)) {
			throw new Error(`Invalid remote.hosts[${index}].command: expected a non-empty string.`);
		}
	}
}

function validateNonNegativeInt(id: string): (value: unknown) => void {
	return value => {
		if (value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)) return;
		throw new Error(`Invalid ${id}: expected a non-negative integer, got ${Bun.inspect(value)}.`);
	};
}

function validatePositiveInt(id: string): (value: unknown) => void {
	return value => {
		if (value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value > 0)) return;
		throw new Error(`Invalid ${id}: expected a positive integer, got ${Bun.inspect(value)}.`);
	};
}

function validateRemoteRepos(value: unknown): void {
	if (value === undefined || value === null) return;
	if (!isRecord(value)) {
		throw new Error(`Invalid remote.repos: expected a map of repo key to { setup?: string[] }.`);
	}
	for (const [key, entry] of Object.entries(value)) {
		if (entry === null || entry === undefined) continue;
		if (!isRecord(entry)) {
			throw new Error(`Invalid remote.repos.${key}: expected an object, got ${Bun.inspect(entry)}.`);
		}
		if (
			entry.setup !== undefined &&
			(!Array.isArray(entry.setup) || !entry.setup.every(cmd => typeof cmd === "string" && cmd.trim().length > 0))
		) {
			throw new Error(`Invalid remote.repos.${key}.setup: expected an array of non-empty command strings.`);
		}
	}
}

export const cfgRemoteEnabled = register({
	id: "remote.enabled",
	protocolDefault: ["rpc", "acp"],
	type: "boolean",
	default: false,
	ui: {
		tab: "tasks",
		group: "Subagents",
		label: "Remote SSH Subagents",
		description:
			'Allow isolated subagents to run on configured SSH hosts (`remote.hosts`) via `host` or `host: "auto"`',
	},
});

export const cfgRemoteHosts = register({
	id: "remote.hosts",
	protocolDefault: ["rpc", "acp"],
	type: "array",
	default: EMPTY_REMOTE_HOSTS,
	validate: validateRemoteHosts,
});

export const cfgRemoteLocalThreshold = register({
	id: "remote.localThreshold",
	protocolDefault: ["rpc", "acp"],
	type: "number",
	default: 4,
	validate: validateNonNegativeInt("remote.localThreshold"),
});

export const cfgRemotePlacement = register({
	id: "remote.placement",
	protocolDefault: ["rpc", "acp"],
	type: "enum",
	values: ["local-first", "spread"] as const,
	default: "local-first",
	ui: {
		tab: "tasks",
		group: "Subagents",
		label: "Remote Placement Policy",
		description: 'How `host: "auto"` places isolated subagents across local and remote hosts',
		options: [
			{
				value: "local-first",
				label: "Local first",
				description: "Keep the first `remote.localThreshold` runs local before overflowing to remote hosts",
			},
			{
				value: "spread",
				label: "Spread",
				description: "Spread runs across local and remote hosts immediately",
			},
		],
	},
});

export const cfgRemoteWaitForWarmMs = register({
	id: "remote.waitForWarmMs",
	protocolDefault: ["rpc", "acp"],
	type: "number",
	default: 30_000,
	validate: validateNonNegativeInt("remote.waitForWarmMs"),
});

export const cfgRemoteHeartbeatMs = register({
	id: "remote.heartbeatMs",
	protocolDefault: ["rpc", "acp"],
	type: "number",
	default: 10_000,
	validate: validatePositiveInt("remote.heartbeatMs"),
});

export const cfgRemoteMaxPatchBytes = register({
	id: "remote.maxPatchBytes",
	protocolDefault: ["rpc", "acp"],
	type: "number",
	default: 16 * 1024 * 1024,
	validate: validatePositiveInt("remote.maxPatchBytes"),
});

export const cfgRemoteRepos = register({
	id: "remote.repos",
	protocolDefault: ["rpc", "acp"],
	type: "record",
	default: EMPTY_REMOTE_REPOS,
	validate: validateRemoteRepos,
});

/** Look up a configured remote host by name from `remote.hosts`. */
export function resolveRemoteHost(scope: ScopeLike, name: string): RemoteHostSetting | undefined {
	const trimmed = name.trim();
	if (!trimmed) return undefined;
	return cfgRemoteHosts.get(scope).find(entry => entry.name.trim() === trimmed);
}

/** Parse an SSH destination string (`[user@]host[:port]` or `ssh://[user@]host[:port]`). */
export function parseSshDestination(raw: string): { username?: string; host: string; port?: number } {
	let spec = raw.trim();
	if (spec.startsWith("ssh://")) spec = spec.slice("ssh://".length);
	const slashIndex = spec.indexOf("/");
	if (slashIndex !== -1) spec = spec.slice(0, slashIndex);
	let username: string | undefined;
	const atIndex = spec.lastIndexOf("@");
	if (atIndex > 0) {
		username = spec.slice(0, atIndex);
		spec = spec.slice(atIndex + 1);
	}
	let port: number | undefined;
	const colonIndex = spec.lastIndexOf(":");
	if (colonIndex > 0 && !spec.includes("[")) {
		const candidatePort = Number.parseInt(spec.slice(colonIndex + 1), 10);
		if (Number.isSafeInteger(candidatePort) && candidatePort > 0 && candidatePort <= 65535) {
			port = candidatePort;
			spec = spec.slice(0, colonIndex);
		}
	}
	return { ...(username ? { username } : {}), host: spec, ...(port ? { port } : {}) };
}

/**
 * Convert a `RemoteHostSetting` (plus optional discovered `SSHHost` capabilities) into an
 * `SSHConnectionTarget` suitable for `ensureConnection` / `buildRemoteCommand`.
 */
export function remoteHostToSshTarget(host: RemoteHostSetting, sshHosts: readonly SSHHost[] = []): SSHConnectionTarget {
	const matched = sshHosts.find(candidate => candidate.name === host.ssh.trim());
	if (matched) {
		return {
			name: host.name.trim(),
			host: matched.host,
			...(matched.username ? { username: matched.username } : {}),
			...(matched.port ? { port: matched.port } : {}),
			...(matched.keyPath ? { keyPath: matched.keyPath } : {}),
			...(matched.compat !== undefined ? { compat: matched.compat } : {}),
		};
	}
	const parsed = parseSshDestination(host.ssh);
	return {
		name: host.name.trim(),
		host: parsed.host,
		...(parsed.username ? { username: parsed.username } : {}),
		...(parsed.port ? { port: parsed.port } : {}),
	};
}
