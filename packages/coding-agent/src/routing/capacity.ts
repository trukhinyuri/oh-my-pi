/**
 * Live subscription-pool capacity sampling and in-process subagent in-flight tracking.
 */
import type { AuthStorage, ModelUsageAccountHealth, ModelUsageHealthState } from "@oh-my-pi/pi-ai";
import type { SessionRestrictionLease } from "@oh-my-pi/pi-ai/auth-storage";
import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import type { OAuthAccountPools } from "../config/account-pools";
import type { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";
import { cfgRetryUsageReservePct } from "../session/settings";
import { cfgRoutingUnknownCapacityWeight } from "./settings";

const DEFAULT_UNKNOWN_CAPACITY_WEIGHT = 0.5;
const DRAIN_URGENCY_BONUS_SLOPE = 0.05;
const DRAIN_URGENCY_BONUS_CAP = 0.25;
const ROUTING_POOL_CHECK_SESSION_PREFIX = "__omp_routing_pool_check__";

/**
 * Process-wide source for router-placed subagent in-flight counts.
 * On the main thread this is backed by `providerInFlightCounts`; on subagent
 * worker threads `authService` installs a synchronous bridge to the main
 * thread's table so all threads share one count and worker crashes release
 * their held slots automatically.
 */
export interface ProviderInFlightSource {
	get(provider: string): number;
	increment(provider: string): () => void;
	reset(): void;
}

const providerInFlightCounts = new Map<string, number>();
let providerInFlightSource: ProviderInFlightSource | undefined;

export function useProviderInFlightSource(source: ProviderInFlightSource | undefined): void {
	providerInFlightSource = source;
}

export function getProviderInFlight(provider: string): number {
	if (providerInFlightSource) return providerInFlightSource.get(provider);
	return providerInFlightCounts.get(provider) ?? 0;
}

/**
 * Increment the in-flight counter for `provider` and return an idempotent
 * release closure to invoke when the child session ends.
 */
export function incrementProviderInFlight(provider: string): () => void {
	if (providerInFlightSource) return providerInFlightSource.increment(provider);
	const current = providerInFlightCounts.get(provider) ?? 0;
	providerInFlightCounts.set(provider, current + 1);
	let released = false;
	return () => {
		if (released) return;
		released = true;
		const active = providerInFlightCounts.get(provider) ?? 0;
		if (active <= 1) {
			providerInFlightCounts.delete(provider);
		} else {
			providerInFlightCounts.set(provider, active - 1);
		}
	};
}

export function resetProviderInFlightForTests(): void {
	if (providerInFlightSource) {
		providerInFlightSource.reset();
		return;
	}
	providerInFlightCounts.clear();
}

export interface CandidateCapacitySnapshot {
	provider: string;
	modelId: string;
	authenticated: boolean;
	suppressed: boolean;
	outsideAccountPool: boolean;
	state: ModelUsageHealthState;
	/** Max `remainingFraction` among usable healthy accounts (or reserve accounts when none is healthy). */
	remainingFraction: number;
	healthyAccounts: number;
	reserveAccounts: number;
	totalUsableAccounts: number;
	earliestResetAt?: number;
	maxDrainUrgency?: number;
	inFlight: number;
	weight: number;
	eligible: boolean;
}

export interface SampleCapacityOptions {
	registry: Pick<ModelRegistry, "hasConfiguredAuth" | "isSelectorSuppressed" | "getApiKey">;
	authStorage?: AuthStorage;
	settings?: Settings;
	sessionId?: string;
	accountPools?: OAuthAccountPools;
	signal?: AbortSignal;
	/** Skip `adoptExternalCredentials` when the caller already polled once for a batch. */
	skipExternalPoll?: boolean;
}

let poolCheckCounter = 0;

/**
 * Poll `AuthStorage` for credentials added or removed by other processes in `agent.db`.
 */
export async function adoptExternalCredentials(authStorage: AuthStorage | undefined): Promise<void> {
	if (!authStorage) return;
	try {
		if (typeof authStorage.credentials.poll === "function") {
			await authStorage.credentials.poll();
		} else if (typeof authStorage.credentials.reload === "function") {
			await authStorage.credentials.reload();
		}
	} catch {
		// Keep serving from the in-memory credential pool on poll errors.
	}
}

/**
 * Sample capacity for a single candidate model.
 */
export async function sampleCandidateCapacity(
	model: Model<Api>,
	selector: string,
	options: SampleCapacityOptions,
): Promise<CandidateCapacitySnapshot> {
	const { registry, authStorage, settings, sessionId, accountPools, signal } = options;
	if (!options.skipExternalPoll) {
		await adoptExternalCredentials(authStorage);
	}

	const baseSelector = `${model.provider}/${model.id}`;
	const suppressed =
		registry.isSelectorSuppressed(selector) ||
		(selector !== baseSelector && registry.isSelectorSuppressed(baseSelector));

	const inFlight = getProviderInFlight(model.provider);
	const hasPoolRestriction = Boolean(accountPools && Object.hasOwn(accountPools, model.provider));
	const poolIdentityKeys = hasPoolRestriction ? accountPools![model.provider]! : undefined;

	let permittedCredentialIds: Set<number> | undefined;
	if (hasPoolRestriction) {
		if (!authStorage || poolIdentityKeys === undefined || poolIdentityKeys.length === 0) {
			return {
				provider: model.provider,
				modelId: model.id,
				authenticated: false,
				suppressed,
				outsideAccountPool: true,
				state: "depleted",
				remainingFraction: 0,
				healthyAccounts: 0,
				reserveAccounts: 0,
				totalUsableAccounts: 0,
				inFlight,
				weight: 0,
				eligible: false,
			};
		}
		const checkSessionId = `${ROUTING_POOL_CHECK_SESSION_PREFIX}_${++poolCheckCounter}`;
		let lease: SessionRestrictionLease | undefined;
		try {
			lease = authStorage.sessions.restrict(model.provider, checkSessionId, poolIdentityKeys);
			const stored = authStorage.credentials.list(model.provider);
			permittedCredentialIds = new Set<number>();
			for (const entry of stored) {
				if (entry.credential.type !== "oauth") continue;
				if (authStorage.sessions.permits(model.provider, checkSessionId, entry.id)) {
					permittedCredentialIds.add(entry.id);
				}
			}
		} catch {
			permittedCredentialIds = new Set<number>();
		} finally {
			if (lease !== undefined) {
				authStorage.sessions.unrestrict(model.provider, checkSessionId, lease);
			}
		}
		if (permittedCredentialIds.size === 0) {
			return {
				provider: model.provider,
				modelId: model.id,
				authenticated: false,
				suppressed,
				outsideAccountPool: true,
				state: "depleted",
				remainingFraction: 0,
				healthyAccounts: 0,
				reserveAccounts: 0,
				totalUsableAccounts: 0,
				inFlight,
				weight: 0,
				eligible: false,
			};
		}
	}

	const authenticated = registry.hasConfiguredAuth(model);
	if (!authenticated || suppressed) {
		return {
			provider: model.provider,
			modelId: model.id,
			authenticated,
			suppressed,
			outsideAccountPool: false,
			state: "depleted",
			remainingFraction: 0,
			healthyAccounts: 0,
			reserveAccounts: 0,
			totalUsableAccounts: 0,
			inFlight,
			weight: 0,
			eligible: false,
		};
	}

	const unknownCapacityWeight = settings
		? cfgRoutingUnknownCapacityWeight.get(settings)
		: DEFAULT_UNKNOWN_CAPACITY_WEIGHT;

	if (!authStorage) {
		const weight = unknownCapacityWeight / (1 + inFlight);
		return {
			provider: model.provider,
			modelId: model.id,
			authenticated: true,
			suppressed: false,
			outsideAccountPool: false,
			state: "unknown",
			remainingFraction: 1,
			healthyAccounts: 1,
			reserveAccounts: 0,
			totalUsableAccounts: 1,
			inFlight,
			weight,
			eligible: true,
		};
	}

	const reserveFraction = (settings ? cfgRetryUsageReservePct.get(settings) : 5) / 100;
	let rawState: ModelUsageHealthState = "unknown";
	let accounts: ModelUsageAccountHealth[] = [];
	try {
		const health = await authStorage.health.model(model.provider, {
			modelId: model.id,
			sessionId,
			baseUrl: model.baseUrl,
			reserveFraction,
			signal,
		});
		rawState = health.state;
		accounts = health.accounts;
	} catch {
		rawState = "unknown";
		accounts = [];
	}

	if (permittedCredentialIds !== undefined) {
		accounts = accounts.filter(acc => permittedCredentialIds!.has(acc.credentialId));
	} else if (sessionId && typeof authStorage.sessions?.permits === "function") {
		accounts = accounts.filter(acc => authStorage.sessions.permits(model.provider, sessionId, acc.credentialId));
	}

	if (accounts.length === 0) {
		if (permittedCredentialIds !== undefined && permittedCredentialIds.size > 0 && rawState === "healthy") {
			// Mocked or synthetic health with no per-account breakdown but permitted pool credentials.
			const healthyCount = permittedCredentialIds.size;
			const weight = (1 * healthyCount) / (1 + inFlight);
			return {
				provider: model.provider,
				modelId: model.id,
				authenticated: true,
				suppressed: false,
				outsideAccountPool: false,
				state: "healthy",
				remainingFraction: 1,
				healthyAccounts: healthyCount,
				reserveAccounts: 0,
				totalUsableAccounts: healthyCount,
				inFlight,
				weight,
				eligible: true,
			};
		}
		if (rawState === "healthy") {
			const weight = 1 / (1 + inFlight);
			return {
				provider: model.provider,
				modelId: model.id,
				authenticated: true,
				suppressed: false,
				outsideAccountPool: false,
				state: "healthy",
				remainingFraction: 1,
				healthyAccounts: 1,
				reserveAccounts: 0,
				totalUsableAccounts: 1,
				inFlight,
				weight,
				eligible: true,
			};
		}
		if (rawState === "unknown") {
			const weight = unknownCapacityWeight / (1 + inFlight);
			return {
				provider: model.provider,
				modelId: model.id,
				authenticated: true,
				suppressed: false,
				outsideAccountPool: false,
				state: "unknown",
				remainingFraction: 1,
				healthyAccounts: 1,
				reserveAccounts: 0,
				totalUsableAccounts: 1,
				inFlight,
				weight,
				eligible: true,
			};
		}
		return {
			provider: model.provider,
			modelId: model.id,
			authenticated: true,
			suppressed: false,
			outsideAccountPool: false,
			state: rawState,
			remainingFraction: 0,
			healthyAccounts: 0,
			reserveAccounts: 0,
			totalUsableAccounts: 0,
			inFlight,
			weight: 0,
			eligible: false,
		};
	}

	let healthyAccounts = 0;
	let reserveAccounts = 0;
	let unknownAccounts = 0;
	let maxHealthyRemaining = 0;
	let maxReserveRemaining = 0;
	let maxDrainUrgency: number | undefined;
	let earliestResetAt: number | undefined;

	for (const account of accounts) {
		if (account.resetsAt !== undefined && (earliestResetAt === undefined || account.resetsAt < earliestResetAt)) {
			earliestResetAt = account.resetsAt;
		}
		if (account.state === "healthy") {
			healthyAccounts += 1;
			const rem = account.remainingFraction ?? 1;
			if (rem > maxHealthyRemaining) maxHealthyRemaining = rem;
			if (
				account.drainUrgency !== undefined &&
				Number.isFinite(account.drainUrgency) &&
				(maxDrainUrgency === undefined || account.drainUrgency > maxDrainUrgency)
			) {
				maxDrainUrgency = account.drainUrgency;
			}
		} else if (account.state === "reserve") {
			reserveAccounts += 1;
			const rem = account.remainingFraction ?? 0;
			if (rem > maxReserveRemaining) maxReserveRemaining = rem;
		} else if (account.state === "unknown") {
			unknownAccounts += 1;
		}
	}

	const state: ModelUsageHealthState =
		healthyAccounts > 0 ? "healthy" : unknownAccounts > 0 ? "unknown" : reserveAccounts > 0 ? "reserve" : "depleted";

	if (state === "healthy") {
		const remainingFraction = maxHealthyRemaining > 0 ? maxHealthyRemaining : 1;
		const drainBonus =
			maxDrainUrgency !== undefined && maxDrainUrgency > 1
				? Math.min(DRAIN_URGENCY_BONUS_CAP, (maxDrainUrgency - 1) * DRAIN_URGENCY_BONUS_SLOPE)
				: 0;
		const weight = (remainingFraction * healthyAccounts * (1 + drainBonus)) / (1 + inFlight);
		return {
			provider: model.provider,
			modelId: model.id,
			authenticated: true,
			suppressed: false,
			outsideAccountPool: false,
			state: "healthy",
			remainingFraction,
			healthyAccounts,
			reserveAccounts,
			totalUsableAccounts: accounts.length,
			...(earliestResetAt !== undefined ? { earliestResetAt } : {}),
			...(maxDrainUrgency !== undefined ? { maxDrainUrgency } : {}),
			inFlight,
			weight,
			eligible: true,
		};
	}

	if (state === "unknown") {
		const weight = (unknownCapacityWeight * Math.max(1, unknownAccounts)) / (1 + inFlight);
		return {
			provider: model.provider,
			modelId: model.id,
			authenticated: true,
			suppressed: false,
			outsideAccountPool: false,
			state: "unknown",
			remainingFraction: 1,
			healthyAccounts: Math.max(1, unknownAccounts),
			reserveAccounts,
			totalUsableAccounts: accounts.length,
			...(earliestResetAt !== undefined ? { earliestResetAt } : {}),
			inFlight,
			weight,
			eligible: true,
		};
	}

	// `reserve` and `depleted`: `healthyAccounts = 0` so capacity weight is 0.
	return {
		provider: model.provider,
		modelId: model.id,
		authenticated: true,
		suppressed: false,
		outsideAccountPool: false,
		state,
		remainingFraction: state === "reserve" ? maxReserveRemaining : 0,
		healthyAccounts: 0,
		reserveAccounts,
		totalUsableAccounts: accounts.length,
		...(earliestResetAt !== undefined ? { earliestResetAt } : {}),
		inFlight,
		weight: 0,
		eligible: false,
	};
}
