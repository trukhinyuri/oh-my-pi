/**
 * Browser relay mode: drive the user's own Chrome tabs through the local CDP
 * relay served by `omp browser-relay` (sibling `server.ts`/`bridge.ts`) plus
 * its companion extension (`packages/browser-relay`, installed via
 * `omp browser-relay install`). The relay impersonates Chrome's CDP discovery
 * endpoint, so beyond kind resolution the entire connected-browser machinery
 * (registry, tab supervisor, tab workers) applies unchanged.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseFlag } from "@oh-my-pi/pi-utils";

/** Browser kind selecting the omp browser relay. */
export interface RelayKind {
	kind: "relay";
	cdpUrl: string;
}

/** Default endpoint of the `omp-browser-relay` CLI. */
export const DEFAULT_RELAY_URL = "http://127.0.0.1:9224";

export interface ResolveRelayKindOptions {
	/** `browser.relay` setting; `PI_BROWSER_RELAY=0|1` overrides it. */
	settingEnabled?: boolean;
	/** `browser.relayUrl` setting; falls back to {@link DEFAULT_RELAY_URL}. */
	url?: string;
}

export function resolveRelayUrlSelector(raw: string): string {
	if (raw.startsWith("http://") || raw.startsWith("https://")) {
		return raw;
	}
	if (/^\d+$/.test(raw)) {
		return `http://127.0.0.1:${raw}`;
	}
	try {
		const tsvPath = path.join(os.homedir(), ".omp", "browser-relay", "profiles.tsv");
		const content = fs.readFileSync(tsvPath, "utf-8");
		const needle = raw.toLowerCase();
		for (const line of content.split(/\r?\n/)) {
			if (!line || line.startsWith("#")) continue;
			const [email = "", profile = "", port = ""] = line.split("\t").map(part => part.trim());
			if (
				(email.toLowerCase() === needle || profile.toLowerCase() === needle || port === raw) &&
				/^\d+$/.test(port)
			) {
				return `http://127.0.0.1:${port}`;
			}
		}
	} catch {
		// Ignore missing or unreadable profiles.tsv; fall back to raw selector.
	}
	return raw;
}

/**
 * Resolve the relay browser kind, or null when relay mode is disabled.
 * Mirrors `resolveCmuxKind`: the setting opts in, the env var is the final
 * override in both directions.
 */
export function resolveRelayKind(
	options?: ResolveRelayKindOptions | null,
	env: Record<string, string | undefined> = process.env,
): RelayKind | null {
	if (!parseFlag(env.PI_BROWSER_RELAY, options?.settingEnabled ?? false)) {
		return null;
	}
	const rawUrl = options?.url?.trim() || DEFAULT_RELAY_URL;
	const url = resolveRelayUrlSelector(rawUrl);
	return { kind: "relay", cdpUrl: url.replace(/\/+$/, "") };
}
