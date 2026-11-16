/**
 * SSH Hosts Capability
 *
 * Canonical shape for SSH host entries, regardless of source format.
 */
import { defineCapability } from ".";
import type { SourceMeta } from "./types";

/**
 * Canonical SSH host entry.
 */
export interface SSHHost {
	/** Host name (config key) */
	name: string;
	/** Host address or DNS name */
	host: string;
	/** Optional username override */
	username?: string;
	/** Optional port override */
	port?: number;
	/** Optional identity key path */
	keyPath?: string;
	/** Optional host description */
	description?: string;
	/** Optional compatibility mode flag */
	compat?: boolean;
	/** Optional worker slot cap for remote subagent execution */
	slots?: number;
	/** Optional host labels for remote subagent placement */
	labels?: string[];
	/** Whether this SSH host participates in remote subagent execution */
	worker?: boolean;
	/** Optional remote omp command override (e.g. `bun /path/to/cli.ts`) */
	command?: string;
	/** Source metadata (added by loader) */
	_source: SourceMeta;
}

export const sshCapability = defineCapability<SSHHost>({
	id: "ssh",
	displayName: "SSH Hosts",
	description: "SSH host entries for remote command execution",
	key: host => host.name,
	validate: host => {
		if (!host.name) return "Missing name";
		if (!host.host) return "Missing host";
		return undefined;
	},
});
