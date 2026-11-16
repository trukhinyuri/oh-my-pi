/**
 * Adaptive (AIMD) request concurrency per provider and per account.
 *
 * Every provider request passes one gate per scope before dispatch:
 * - the account scope (the stored credential, or the bearer key when the
 *   request has no credential id): subscription and API-key rate limits are
 *   mostly per account;
 * - the provider scope: organisation-wide limits (Mistral workspaces, API-key
 *   orgs) and the configured `maxInFlightRequests` ceiling.
 *
 * A scope starts open (no in-process limit beyond its configured ceiling).
 * An overload outcome (HTTP 429 rate limit, concurrency cap, 529/overloaded)
 * halves the scope's limit once per congestion epoch and honours the
 * response's Retry-After; each success then grows the limit additively by
 * `1 / limit` (about one slot per window of successful requests) back up to
 * the ceiling. Requests over the limit queue in FIFO order instead of failing.
 *
 * The gate never retries or rotates on its own: the auth retry loop still
 * rotates a throttled request to a sibling account first. The account gate
 * only holds requests that the selector placed on an account it had to pick
 * anyway (every sibling blocked or busy), which is the back-off the pool
 * needs once all siblings are saturated. Usage-limit outcomes (quota spent
 * until a reset hours away) are the credential-block layer's job and do not
 * touch the gate.
 *
 * The provider scope halves only on evidence that the limit is shared: a
 * request without an account identity, or requests throttled while alone on
 * their accounts (one request cannot exceed a per-account concurrency limit)
 * on enough distinct accounts within {@link ORG_SIGNAL_WINDOW_MS}. "Enough" is
 * measured against the accounts this process used in the last
 * {@link ACTIVE_ACCOUNT_WINDOW_MS}: half of them for a provider documented as
 * organisation-limited ({@link ORG_LIMITED_PROVIDERS}), all of them otherwise
 * (Anthropic and Codex subscriptions, Gemini, Copilot … limit each account on
 * its own, and API-key organisations show up as every key throttled). One
 * account, or a minority of the pool, throttling never stalls a healthy sibling.
 */
import { scheduler } from "node:timers/promises";
import * as AIError from "../error";
import { isConcurrencyCapExclusion, isRateLimitOr429Outcome, matchesUsageLimitText } from "../error/rate-limit";
import type { AssistantMessage } from "../types";
import { extractProviderRetryHint } from "./retry-after";

/** Longest Retry-After the gate honours; longer waits are the credential-block layer's job. */
export const MAX_ADAPTIVE_COOLDOWN_MS = 60_000;
/** Lone-request overloads on enough accounts this close together mean a shared (organisation) limit. */
export const ORG_SIGNAL_WINDOW_MS = 10_000;
/**
 * An account that dispatched this recently is one of the provider's live accounts, the denominator of the
 * shared-limit evidence. As long as the longest cooldown: an account still waiting out a Retry-After counts.
 */
export const ACTIVE_ACCOUNT_WINDOW_MS = 60_000;
/**
 * Providers whose documented rate limits are per organisation (workspace) and model, so several keys of one
 * organisation share them: Mistral (limits per workspace and model). Lone 429s on half the live accounts already
 * mean the shared limit; any other provider needs every live account throttled.
 */
export const ORG_LIMITED_PROVIDERS: ReadonlySet<string> = new Set(["mistral"]);
/** Account scopes kept per provider before idle ones are dropped. */
const MAX_ACCOUNT_SCOPES_PER_PROVIDER = 256;
/** Near the last overload point the limit grows this many times slower. */
const SLOW_PROBE_FACTOR = 8;

export type AdaptiveOutcome =
	| { kind: "success" }
	| { kind: "overload"; retryAfterMs?: number }
	/** Neither signal: aborts, client errors, usage-limit parking, server faults. */
	| { kind: "neutral" };

type Waiter = { resolve: () => void; reject: (error: unknown) => void; signal?: AbortSignal; onAbort?: () => void };

/** One AIMD-controlled scope: in-flight count, limit, FIFO queue and Retry-After cooldown. */
export class AdaptiveLimit {
	readonly key: string;
	#limit = Number.POSITIVE_INFINITY;
	#ceiling = Number.POSITIVE_INFINITY;
	#inFlight = 0;
	#waiters: Waiter[] = [];
	#cooldownUntilMs = 0;
	#cooldownPending = false;
	#lastDecreaseEpoch = Number.NEGATIVE_INFINITY;
	/** Limit at which the scope last overloaded: growth past it probes slowly. */
	#overloadLimit = Number.POSITIVE_INFINITY;
	#lastDispatchMs = Number.NEGATIVE_INFINITY;
	#now: () => number;
	#epoch: () => number;

	/** `epoch` returns the dispatch ordinal the next permit will get (monotonic). */
	constructor(key: string, now: () => number = Date.now, epoch: () => number = now) {
		this.key = key;
		this.#now = now;
		this.#epoch = epoch;
	}

	/**
	 * Effective limit (`Infinity` while open). An open scope does not enforce
	 * its configured ceiling: the cross-process `maxInFlightRequests` lease
	 * already does; the ceiling only bounds regrowth after an overload.
	 */
	get limit(): number {
		if (!Number.isFinite(this.#limit)) return Number.POSITIVE_INFINITY;
		return Math.max(1, Math.floor(Math.min(this.#limit, this.#ceiling)));
	}

	/** Whether an overload has lowered this scope below its ceiling. */
	get adapted(): boolean {
		return Number.isFinite(this.#limit) && this.#limit < this.#ceiling;
	}

	get inFlight(): number {
		return this.#inFlight;
	}

	get queued(): number {
		return this.#waiters.length;
	}

	get cooldownUntilMs(): number {
		return this.#cooldownUntilMs;
	}

	/** When this scope last handed out a slot (`-Infinity` before the first). */
	get lastDispatchMs(): number {
		return this.#lastDispatchMs;
	}

	/** Configured ceiling (`undefined` = none). Raising it lets queued requests through. */
	setCeiling(ceiling: number | undefined): void {
		const next =
			ceiling !== undefined && Number.isFinite(ceiling) && ceiling > 0
				? Math.floor(ceiling)
				: Number.POSITIVE_INFINITY;
		if (next === this.#ceiling) return;
		this.#ceiling = next;
		if (this.#limit >= next) this.#limit = Number.POSITIVE_INFINITY;
		this.#drain();
	}

	#canDispatch(): boolean {
		return this.#inFlight < this.limit && this.#now() >= this.#cooldownUntilMs;
	}

	/** Take a slot now if one is free and no earlier request is queued. */
	tryAcquire(): boolean {
		if (this.#waiters.length > 0 || !this.#canDispatch()) return false;
		this.#inFlight += 1;
		this.#lastDispatchMs = this.#now();
		return true;
	}

	/** Wait for a slot (FIFO). Rejects with the signal's reason when aborted while queued. */
	acquire(signal?: AbortSignal): Promise<void> {
		if (this.tryAcquire()) return Promise.resolve();
		if (signal?.aborted) {
			return Promise.reject(signal.reason ?? new AIError.AbortError("Provider request aborted before dispatch"));
		}
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const waiter: Waiter = { resolve, reject, signal };
		if (signal) {
			waiter.onAbort = () => {
				const index = this.#waiters.indexOf(waiter);
				if (index >= 0) this.#waiters.splice(index, 1);
				reject(signal.reason ?? new AIError.AbortError("Provider request aborted before dispatch"));
				this.#drain();
			};
			signal.addEventListener("abort", waiter.onAbort, { once: true });
		}
		this.#waiters.push(waiter);
		this.#scheduleCooldownDrain();
		return promise;
	}

	/**
	 * Return a slot taken at dispatch ordinal `startedAt` and feed its outcome to the controller.
	 * `decrease` (default true) lets a caller apply only the Retry-After part.
	 */
	release(startedAt: number, outcome: AdaptiveOutcome, decrease = true): void {
		if (outcome.kind === "overload") this.#onOverload(startedAt, outcome.retryAfterMs, decrease);
		else if (outcome.kind === "success") this.#onSuccess();
		this.#inFlight = Math.max(0, this.#inFlight - 1);
		this.#drain();
	}

	/** Apply an overload seen by another scope (organisation signal) without releasing a slot. */
	signalOverload(startedAt: number, retryAfterMs: number | undefined): void {
		this.#onOverload(startedAt, retryAfterMs, true);
		this.#drain();
	}

	#onOverload(startedAt: number, retryAfterMs: number | undefined, decrease: boolean): void {
		const now = this.#now();
		// One halving per congestion epoch: requests dispatched before the last
		// decrease saw the old limit, so their 429s are the same event.
		if (decrease && startedAt >= this.#lastDecreaseEpoch) {
			const base = Math.min(this.limit, Math.max(1, this.#inFlight));
			this.#overloadLimit = base;
			// Round up: at small limits floor(3/2) = 1 would cut a scope whose
			// capacity is 2 to half its throughput.
			this.#limit = Math.max(1, Math.ceil(base / 2));
			this.#lastDecreaseEpoch = this.#epoch();
		}
		if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
			const until = now + Math.min(retryAfterMs, MAX_ADAPTIVE_COOLDOWN_MS);
			if (until > this.#cooldownUntilMs) this.#cooldownUntilMs = until;
		}
	}

	#onSuccess(): void {
		if (!Number.isFinite(this.#limit)) return;
		// Grow only while the limit binds (the window was at least half used);
		// an idle scope learns nothing about the provider's capacity.
		if (this.#inFlight + this.#waiters.length < this.#limit / 2) return;
		// Regain the halved range at one slot per window; at or near the limit
		// that overloaded, probe at a slower rate so a scope whose capacity is
		// exactly known does not saw-tooth into a 429 every other window.
		const probing = this.#limit + 1 >= this.#overloadLimit;
		this.#limit += probing ? 1 / (this.#limit * SLOW_PROBE_FACTOR) : 1 / this.#limit;
		if (this.#limit >= this.#ceiling) this.#limit = Number.POSITIVE_INFINITY;
	}

	#drain(): void {
		while (this.#waiters.length > 0 && this.#canDispatch()) {
			const waiter = this.#waiters.shift()!;
			if (waiter.onAbort) waiter.signal?.removeEventListener("abort", waiter.onAbort);
			this.#inFlight += 1;
			this.#lastDispatchMs = this.#now();
			waiter.resolve();
		}
		this.#scheduleCooldownDrain();
	}

	#scheduleCooldownDrain(): void {
		if (this.#cooldownPending || this.#waiters.length === 0) return;
		const wait = this.#cooldownUntilMs - this.#now();
		if (wait <= 0) return;
		// Same timer the providers' own retry back-off uses. Once it fires the
		// cooldown it waited for is over (unless a later overload extended it).
		this.#cooldownPending = true;
		const target = this.#cooldownUntilMs;
		void scheduler.wait(wait).then(() => {
			this.#cooldownPending = false;
			if (this.#cooldownUntilMs === target) this.#cooldownUntilMs = 0;
			this.#drain();
		});
	}
}

/** Provider scope: an {@link AdaptiveLimit} plus the shared-limit evidence. */
class ProviderScope {
	readonly limit: AdaptiveLimit;
	readonly accounts = new Map<string, AdaptiveLimit>();
	/** Credential id → account scope, for the selector's in-flight load signal. */
	readonly byCredential = new Map<number, AdaptiveLimit>();
	readonly #orgLimited: boolean;
	constructor(provider: string, now: () => number, epoch: () => number) {
		this.limit = new AdaptiveLimit(provider, now, epoch);
		this.#orgLimited = ORG_LIMITED_PROVIDERS.has(provider);
	}

	readonly #loneOverloads = new Map<string, number>();

	/** Accounts in flight or dispatched within {@link ACTIVE_ACCOUNT_WINDOW_MS}. */
	#liveAccounts(nowMs: number): number {
		let live = 0;
		for (const account of this.accounts.values()) {
			if (account.inFlight > 0 || nowMs - account.lastDispatchMs <= ACTIVE_ACCOUNT_WINDOW_MS) live += 1;
		}
		return live;
	}

	/**
	 * Whether an overload is evidence of a limit shared by the provider's
	 * accounts: a request without an account identity, or requests throttled
	 * while alone on distinct accounts within {@link ORG_SIGNAL_WINDOW_MS} —
	 * at least two, and half the live accounts of an organisation-limited
	 * provider or every live account of any other. (A single-account provider
	 * adapts through its account scope.)
	 */
	isSharedLimitSignal(account: AdaptiveLimit | undefined, nowMs: number): boolean {
		if (!account) return true;
		if (account.inFlight > 1) return false;
		for (const [key, at] of this.#loneOverloads) {
			if (nowMs - at > ORG_SIGNAL_WINDOW_MS) this.#loneOverloads.delete(key);
		}
		this.#loneOverloads.set(account.key, nowMs);
		const live = Math.max(this.#liveAccounts(nowMs), this.#loneOverloads.size);
		const needed = Math.max(2, this.#orgLimited ? Math.ceil(live / 2) : live);
		if (this.#loneOverloads.size < needed) return false;
		this.#loneOverloads.clear();
		return true;
	}
}

/** A held slot in both scopes; `release` is idempotent. */
export interface AdaptivePermit {
	/** Dispatch ordinal (monotonic per registry); orders the permit against limit decreases. */
	readonly startedAt: number;
	release(outcome: AdaptiveOutcome): void;
}

export interface AdaptiveRequestScope {
	provider: string;
	/** Stored credential id of the request, when the key came from the credential store. */
	credentialId?: number;
	/** Bearer key, used as the account identity when there is no credential id. */
	apiKey?: string;
	/** Configured provider ceiling (`providers.maxInFlightRequests.<provider>`). */
	ceiling?: number;
}

/** Process-wide registry of adaptive scopes. */
export class AdaptiveConcurrency {
	readonly #providers = new Map<string, ProviderScope>();
	#now: () => number;
	#nextDispatch = 0;
	readonly #epoch = (): number => this.#nextDispatch;

	constructor(now: () => number = Date.now) {
		this.#now = now;
	}

	#provider(provider: string): ProviderScope {
		let scope = this.#providers.get(provider);
		if (!scope) {
			scope = new ProviderScope(provider, this.#now, this.#epoch);
			this.#providers.set(provider, scope);
		}
		return scope;
	}

	#account(scope: ProviderScope, request: AdaptiveRequestScope): AdaptiveLimit | undefined {
		// The bearer identifies the account across stores (credential ids are
		// per store); the credential id is the fallback for keyless requests.
		const key = request.apiKey
			? `key:${Bun.hash.xxHash64(request.apiKey).toString(36)}`
			: request.credentialId !== undefined
				? `credential:${request.credentialId}`
				: undefined;
		if (key === undefined) return undefined;
		let account = scope.accounts.get(key);
		if (!account) {
			account = new AdaptiveLimit(`${request.provider}/${key}`, this.#now, this.#epoch);
			scope.accounts.set(key, account);
			if (scope.accounts.size > MAX_ACCOUNT_SCOPES_PER_PROVIDER) {
				// Refreshed OAuth tokens leave idle scopes behind; drop the oldest idle ones.
				for (const [staleKey, stale] of scope.accounts) {
					if (scope.accounts.size <= MAX_ACCOUNT_SCOPES_PER_PROVIDER) break;
					if (stale !== account && stale.inFlight === 0 && stale.queued === 0) scope.accounts.delete(staleKey);
				}
			}
		}
		if (request.credentialId !== undefined) scope.byCredential.set(request.credentialId, account);
		return account;
	}

	/**
	 * Take a slot in the request's account and provider scopes: synchronously
	 * when both are free (the common path), else a promise that resolves once
	 * both are held (FIFO per scope, abortable through `signal`).
	 */
	acquire(request: AdaptiveRequestScope, signal?: AbortSignal): AdaptivePermit | Promise<AdaptivePermit> {
		const scope = this.#provider(request.provider);
		scope.limit.setCeiling(request.ceiling);
		const account = this.#account(scope, request);
		if (account ? account.tryAcquire() : true) {
			if (scope.limit.tryAcquire()) return this.#permit(scope, account);
			if (account) account.release(this.#epoch(), { kind: "neutral" });
		}
		return (async () => {
			if (account) await account.acquire(signal);
			try {
				await scope.limit.acquire(signal);
			} catch (error) {
				account?.release(this.#epoch(), { kind: "neutral" });
				throw error;
			}
			return this.#permit(scope, account);
		})();
	}

	#permit(scope: ProviderScope, account: AdaptiveLimit | undefined): AdaptivePermit {
		const startedAt = this.#nextDispatch++;
		let released = false;
		return {
			startedAt,
			release: outcome => {
				if (released) return;
				released = true;
				const shared = outcome.kind === "overload" && scope.isSharedLimitSignal(account, this.#now());
				account?.release(startedAt, outcome);
				scope.limit.release(startedAt, outcome.kind === "overload" && !shared ? { kind: "neutral" } : outcome);
			},
		};
	}

	/** Requests in flight from this process per stored credential id of `provider`. */
	inFlightByCredential(provider: string): Map<number, number> {
		const counts = new Map<number, number>();
		const scope = this.#providers.get(provider);
		if (!scope) return counts;
		for (const [credentialId, account] of scope.byCredential) {
			if (account.inFlight > 0) counts.set(credentialId, account.inFlight);
		}
		return counts;
	}

	/** Learned per-account limit of a stored credential (`undefined` while it has not been throttled). */
	accountLimit(provider: string, credentialId: number): number | undefined {
		const account = this.#providers.get(provider)?.byCredential.get(credentialId);
		return account?.adapted ? account.limit : undefined;
	}

	/** Learned provider-wide (organisation) limit (`undefined` while it has not been throttled). */
	providerLimit(provider: string): number | undefined {
		const scope = this.#providers.get(provider);
		return scope?.limit.adapted ? scope.limit.limit : undefined;
	}

	/** Inspect a scope (tests, diagnostics). */
	snapshot(
		provider: string,
		credentialId?: number,
	): { limit: number; inFlight: number; queued: number; cooldownUntilMs: number } | undefined {
		const scope = this.#providers.get(provider);
		const target = credentialId === undefined ? scope?.limit : scope?.byCredential.get(credentialId);
		if (!target) return undefined;
		return {
			limit: target.limit,
			inFlight: target.inFlight,
			queued: target.queued,
			cooldownUntilMs: target.cooldownUntilMs,
		};
	}

	/** Forget every scope (tests). */
	reset(): void {
		this.#providers.clear();
	}
}

/** The process-wide registry used by `stream()`. */
export const adaptiveConcurrency = new AdaptiveConcurrency();

/**
 * Classify a finished request for the controller. Overload = transient
 * throttling (429 rate limit, concurrency cap, 529/overloaded); usage-limit
 * parking is left to the credential-block layer.
 */
export function classifyAdaptiveOutcome(
	provider: string,
	message: Pick<AssistantMessage, "stopReason" | "errorMessage" | "errorStatus"> | undefined,
	error?: unknown,
): AdaptiveOutcome {
	let status: number | undefined;
	let text: string | undefined;
	if (message && message.stopReason !== "error" && message.stopReason !== "aborted") return { kind: "success" };
	if (message?.stopReason === "aborted") return { kind: "neutral" };
	if (message) {
		status =
			message.errorStatus ?? (message.errorMessage ? AIError.status({ message: message.errorMessage }) : undefined);
		text = message.errorMessage;
	} else if (error !== undefined) {
		status = AIError.status(error);
		text = error instanceof Error ? error.message : typeof error === "string" ? error : undefined;
	} else {
		return { kind: "neutral" };
	}
	const overloaded =
		status === 529 ||
		(text !== undefined && /\b(?:529|overloaded(?:_error)?)\b/i.test(text)) ||
		isConcurrencyCapExclusion(status, text) ||
		// A bare 429 is throttling; only explicit quota wording is usage-limit parking.
		(isRateLimitOr429Outcome(status, text) && !(text !== undefined && matchesUsageLimitText(text)));
	if (!overloaded) return { kind: "neutral" };
	return { kind: "overload", retryAfterMs: extractProviderRetryHint(provider, text) };
}
