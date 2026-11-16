/**
 * Capacity-aware subagent fan-out.
 *
 * Per-account rate limits (Claude and ChatGPT/Codex subscriptions, Gemini CLI,
 * Kimi, Copilot, ...) make a provider's real parallel capacity roughly
 * `healthy accounts × requests one account serves at once`. Fanning out wider
 * than that only queues on 429s; with load balancing (`auth.loadBalance`) every
 * concurrent subagent lands on its own least-loaded account, so the ceiling
 * below is what the pool can actually serve.
 */
import { type AdaptiveConcurrency, type AuthStorage, adaptiveConcurrency } from "@oh-my-pi/pi-ai";

/**
 * Requests one healthy account is assumed to serve at once while the provider
 * has not throttled it yet (`task.perAccountConcurrency = 0`, automatic; the default `-1` is off).
 * After a throttle the account's learned AIMD limit replaces it.
 */
export const DEFAULT_PER_ACCOUNT_CONCURRENCY = 4;

/**
 * Subagent ceiling in {@link Semaphore} terms (`0` = unlimited).
 *
 * `perAccountConcurrency <= 0` (the default) or an unknown pool leaves
 * `maxConcurrency` unchanged. Otherwise the ceiling is
 * `max(1, healthyAccounts × perAccountConcurrency)`, never above a positive
 * `maxConcurrency`.
 */
export function accountCapacityLimit(
	maxConcurrency: number,
	perAccountConcurrency: number,
	healthyAccounts: number | undefined,
): number {
	if (!(perAccountConcurrency > 0) || healthyAccounts === undefined || healthyAccounts <= 0) return maxConcurrency;
	const capacity = Math.max(1, Math.floor(healthyAccounts * perAccountConcurrency));
	return maxConcurrency > 0 ? Math.min(maxConcurrency, capacity) : capacity;
}

/**
 * Stored credentials of `provider` not blocked right now (on any scope).
 * `undefined` when the provider has no stored credentials (env/config keys:
 * the pool size is unknown, so no capacity bound applies).
 */
export function healthyAccountCount(
	authStorage: AuthStorage | undefined,
	provider: string | undefined,
	nowMs = Date.now(),
): number | undefined {
	return healthyAccountIds(authStorage, provider, nowMs)?.length;
}

function healthyAccountIds(
	authStorage: AuthStorage | undefined,
	provider: string | undefined,
	nowMs = Date.now(),
): number[] | undefined {
	if (!authStorage || !provider) return undefined;
	const rows = authStorage.credentials.list(provider);
	if (rows.length === 0) return undefined;
	const blocked = new Set<number>();
	for (const block of authStorage.blocks.list(rows.map(row => row.id))) {
		if (block.blockedUntilMs > nowMs) blocked.add(block.credentialId);
	}
	return rows.filter(row => !blocked.has(row.id)).map(row => row.id);
}

export interface ProviderFanOutInput {
	authStorage: AuthStorage | undefined;
	provider: string | undefined;
	/** `task.perAccountConcurrency`: `> 0` explicit, `0` automatic, `< 0` off. */
	perAccountConcurrency: number;
	/** `providers.maxInFlightRequests.<provider>`: the configured provider/organisation limit. */
	providerLimit?: number;
	/** Learned limits (tests inject their own registry). */
	learned?: Pick<AdaptiveConcurrency, "accountLimit" | "providerLimit">;
	nowMs?: number;
}

/**
 * Subagents the pool of `provider` can serve at once (`undefined` = no bound).
 *
 * - explicit `perAccountConcurrency > 0`: healthy accounts × that value,
 *   authoritative (no learned or configured limit overrides it);
 * - automatic (`0`): the sum over healthy accounts of each account's learned
 *   AIMD limit, or {@link DEFAULT_PER_ACCOUNT_CONCURRENCY} for an account that
 *   has not been throttled; an organisation-limited provider is bounded by its
 *   configured `providers.maxInFlightRequests` and by its learned provider-wide
 *   limit, since extra keys add no capacity there;
 * - `< 0`: off.
 */
export function providerFanOutLimit(input: ProviderFanOutInput): number | undefined {
	const { perAccountConcurrency, provider } = input;
	if (perAccountConcurrency < 0 || !provider) return undefined;
	const healthy = healthyAccountIds(input.authStorage, provider, input.nowMs);
	if (perAccountConcurrency > 0) {
		return healthy && healthy.length > 0
			? Math.max(1, Math.floor(healthy.length * perAccountConcurrency))
			: undefined;
	}
	const learned = input.learned ?? adaptiveConcurrency;
	let limit: number | undefined;
	if (healthy && healthy.length > 0) {
		limit = 0;
		for (const id of healthy) limit += learned.accountLimit(provider, id) ?? DEFAULT_PER_ACCOUNT_CONCURRENCY;
	}
	for (const shared of [input.providerLimit, learned.providerLimit(provider)]) {
		if (shared !== undefined && Number.isFinite(shared) && shared > 0) {
			limit = limit === undefined ? Math.floor(shared) : Math.min(limit, Math.floor(shared));
		}
	}
	return limit === undefined ? undefined : Math.max(1, limit);
}
