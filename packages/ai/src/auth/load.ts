import { logger } from "@oh-my-pi/pi-utils";
import { adaptiveConcurrency } from "../utils/adaptive-concurrency";
import type { AuthCredentialStore } from "./store";

/**
 * Persisted session-sticky rows live under this prefix (see `SessionAffinity`).
 * Duplicated here instead of imported so this module stays dependency-free of
 * affinity (affinity imports the load tracker).
 */
const SESSION_STICKY_PREFIX = "session:sticky:";
/** Must match `SESSION_STICKY_TTL_SEC` in affinity: a row's `expires_at` is its last use plus this. */
export const SESSION_STICKY_ROW_TTL_SEC = 30 * 24 * 60 * 60;

/**
 * A session counts toward its credential's load while it used (or claimed) the
 * credential this recently. Persisted sticky rows are rewritten at most once a
 * minute, so the window has to stay well above that to see peer processes.
 */
export const DEFAULT_LOAD_ACTIVE_WINDOW_MS = 5 * 60 * 1000;
/** In-process leases kept per provider before the oldest stale ones are pruned. */
const MAX_LOCAL_LEASES_PER_PROVIDER = 1024;

/** Knobs for {@link CredentialLoad}; see `auth.loadBalance` in the coding-agent settings. */
export interface CredentialLoadOptions {
	/**
	 * Least-loaded assignment of new sessions. Off by default in the library, so
	 * embedders keep hash/usage-only routing; the coding agent turns it on
	 * through the `auth.loadBalance` setting.
	 */
	enabled?: boolean;
	/** How long a session keeps counting toward its credential after its last use. */
	activeWindowMs?: number;
}

type Lease = { credentialId: number; atMs: number };

/**
 * Sessions per stored credential, across this process and every process that
 * shares the credential store.
 *
 * In-process sessions are exact: every selection claims its winner
 * synchronously (before the selector awaits refresh or preflight), so sessions
 * started in the same tick spread instead of all reading "zero load" and
 * herding onto one account. Peer processes are seen through the persisted
 * session-sticky rows they already write; a row's `expires_at` is its last use
 * plus a fixed TTL, so the active window is an indexed range read.
 */
export class CredentialLoad {
	#store: AuthCredentialStore;
	#enabled: boolean;
	#activeWindowMs: number;
	#local = new Map<string, Map<string, Lease>>();

	constructor(store: AuthCredentialStore, options: CredentialLoadOptions = {}) {
		this.#store = store;
		this.#enabled = options.enabled === true;
		const window = options.activeWindowMs;
		this.#activeWindowMs =
			window !== undefined && Number.isFinite(window) && window > 0 ? window : DEFAULT_LOAD_ACTIVE_WINDOW_MS;
	}

	get enabled(): boolean {
		return this.#enabled;
	}

	/** Record that `sessionId` uses (or was just assigned) `credentialId`. */
	note(provider: string, sessionId: string | undefined, credentialId: number | undefined, atMs = Date.now()): void {
		if (!sessionId || credentialId === undefined) return;
		let sessions = this.#local.get(provider);
		if (!sessions) {
			sessions = new Map();
			this.#local.set(provider, sessions);
		}
		sessions.delete(sessionId);
		sessions.set(sessionId, { credentialId, atMs });
		if (sessions.size > MAX_LOCAL_LEASES_PER_PROVIDER) {
			const cutoff = Date.now() - this.#activeWindowMs;
			for (const [id, lease] of sessions) {
				if (sessions.size <= MAX_LOCAL_LEASES_PER_PROVIDER) break;
				if (lease.atMs < cutoff || sessions.size > MAX_LOCAL_LEASES_PER_PROVIDER * 2) sessions.delete(id);
			}
		}
	}

	/** Drop a session's in-process lease (its pin was cleared or forgotten). */
	release(provider: string, sessionId: string | undefined): void {
		if (!sessionId) return;
		this.#local.get(provider)?.delete(sessionId);
	}

	/** Drop every in-process lease for a provider (its credential set was reset). */
	clearProvider(provider: string): void {
		this.#local.delete(provider);
	}

	/**
	 * Active sessions per durable credential id for `provider`, excluding
	 * `excludeSessionId` (the session being routed never competes with itself).
	 * In-process leases override the persisted copy of the same session.
	 * Requests this process has in flight on a credential add to its load, so
	 * placement prefers the account with fewer requests running right now.
	 */
	counts(provider: string, excludeSessionId?: string, nowMs = Date.now()): Map<number, number> {
		const counts = new Map<number, number>();
		if (!this.#enabled) return counts;
		const cutoff = nowMs - this.#activeWindowMs;
		const local = this.#local.get(provider);
		const add = (credentialId: number): void => {
			counts.set(credentialId, (counts.get(credentialId) ?? 0) + 1);
		};
		if (local) {
			for (const [sessionId, lease] of local) {
				if (sessionId === excludeSessionId || lease.atMs < cutoff) continue;
				add(lease.credentialId);
			}
		}
		const prefix = `${SESSION_STICKY_PREFIX}${provider}:`;
		let rows: Array<{ key: string; value: string }> | undefined;
		try {
			rows = this.#store.listCachePrefix?.(prefix, Math.floor(cutoff / 1000) + SESSION_STICKY_ROW_TTL_SEC);
		} catch (err) {
			logger.debug("Failed to read peer session leases from the credential store", { err });
		}
		for (const row of rows ?? []) {
			const sessionId = row.key.slice(prefix.length);
			if (sessionId === excludeSessionId || local?.has(sessionId)) continue;
			let parsed: { credentialId?: unknown; lastUsedAtMs?: unknown };
			try {
				parsed = JSON.parse(row.value) as typeof parsed;
			} catch {
				continue;
			}
			if (typeof parsed.credentialId !== "number") continue;
			if (typeof parsed.lastUsedAtMs === "number" && parsed.lastUsedAtMs < cutoff) continue;
			add(parsed.credentialId);
		}
		for (const [credentialId, inFlight] of adaptiveConcurrency.inFlightByCredential(provider)) {
			counts.set(credentialId, (counts.get(credentialId) ?? 0) + inFlight);
		}
		return counts;
	}
}
