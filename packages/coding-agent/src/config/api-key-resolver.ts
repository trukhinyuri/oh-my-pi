import {
	type ApiKeyResolution,
	type ApiKeyResolver,
	createOAuthProvenance,
	resolveAfterRotation,
} from "@oh-my-pi/pi-ai/auth-retry";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { isRateLimitOr429Outcome } from "@oh-my-pi/pi-ai/error/rate-limit";
import type { AuthApiKeyOptions, AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import * as logger from "@oh-my-pi/pi-utils/logger";
import type { ModelRegistry, ModelRegistryApiKeyOptions } from "./model-registry";
import type { Settings } from "./settings";

// Version 2 pins the winning selector pool and retains catalog provenance through cache-only refresh.
export const MODEL_CATALOG_AUTHORITY_VERSION = 2;

/** Default {@link ModelCatalogAuthorityError} detail: the captured catalog binding went stale. */
export const MODEL_CATALOG_AUTHORITY_OBSOLETE =
	"The captured model authority is obsolete; refresh discovery and reacquire the model";

/** Terminal authorization denial: unlike missing optional auth, it must not permit env/provider fallback. */
export class ModelCatalogAuthorityError extends AIError.ConfigurationError {
	constructor(provider: string, modelId?: string, detail = MODEL_CATALOG_AUTHORITY_OBSOLETE) {
		super(`${detail}: ${provider}${modelId ? `/${modelId}` : ""}`);
		this.name = "ModelCatalogAuthorityError";
	}
}

/**
 * Whether `error` reports a stale captured catalog binding, which reacquiring the model
 * from the registry repairs. Errors crossing the worker RPC keep only their message. A
 * disabled provider or an owner that cannot validate authority is not a stale binding.
 */
export function isModelCatalogAuthorityObsolete(error: unknown): boolean {
	return error instanceof Error && error.message.startsWith(`${MODEL_CATALOG_AUTHORITY_OBSOLETE}:`);
}

/** Immutable publication authority. RPCs carry this object explicitly; serialized model shapes are not authority. */
export interface CatalogModelBinding {
	readonly authority: "configured" | "catalog" | "bundled";
	readonly provider: string;
	readonly modelId: string;
	readonly baseUrl: string;
	/** Absent for an explicitly configured model: its authority is configuration, not an account catalog. */
	readonly authIdentity?: string;
	readonly config: string;
}

export const catalogModelBinding = Symbol("catalog-model-binding");

/** Model slice accepted by the model-form `resolver(model, sessionId)` overload. */
export type ApiKeyResolverModel = Pick<Model<Api>, "provider" | "baseUrl" | "id"> & {
	readonly [catalogModelBinding]?: CatalogModelBinding;
};

/**
 * A resolver for the long-lived owner of `model` (a session or advisor agent). A captured
 * model is refused once its catalog is republished (a new account-set attestation or cache
 * reload); the owner then reacquires the same selector the registry publishes now and the
 * request is served with it, once per resolver. `onReacquired` lets the owner replace its
 * live model so later requests start from the fresh capture. One-shot requests resolve
 * their model per call and keep the plain {@link ModelRegistry.resolver}.
 */
export function createReacquiringResolver(
	registry: Pick<ModelRegistry, "resolver" | "reacquireCapturedModel">,
	model: Model<Api>,
	sessionId: string | undefined,
	scope: Settings,
	onReacquired?: (fresh: Model<Api>) => void,
): ApiKeyResolver {
	let resolve = registry.resolver(model, sessionId);
	let reacquired = false;
	return async context => {
		try {
			return await resolve(context);
		} catch (error) {
			if (reacquired || !isModelCatalogAuthorityObsolete(error)) throw error;
			const fresh = await registry.reacquireCapturedModel(model, scope);
			if (!fresh) throw error;
			reacquired = true;
			logger.debug("Reacquired a model whose captured catalog authority was republished", {
				provider: fresh.provider,
				model: fresh.id,
			});
			onReacquired?.(fresh);
			resolve = registry.resolver(fresh, sessionId);
			return resolve(context);
		}
	};
}

export interface ApiKeyResolverOptions {
	/** Session id for credential stickiness; read at resolve time by the caller. */
	sessionId?: string;
	/** Provider base URL hint forwarded to the auth-storage cascade. */
	baseUrl?: string;
	/** Provider model id forwarded to model-scoped usage ranking/backoff. */
	modelId?: string;
	/** Captured at resolver construction, never reacquired by provider/id during retries. */
	catalogBinding?: CatalogModelBinding | null;
	expectedDiscoveryIdentity?: string;
}

/**
 * Minimal slice of `ModelRegistry` the resolver needs. Typed structurally so
 * narrower registry shells (e.g. the commit pipeline's `CommitModelRegistry`)
 * can build resolvers without depending on the full class.
 */
export interface ApiKeyResolverRegistry {
	getApiKeyForProvider(
		provider: string,
		sessionId?: string,
		options?: ModelRegistryApiKeyOptions,
	): Promise<string | undefined>;
	/** Resolve the bearer and durable credential row identity, when available. */
	getApiKeyWithCredentialForProvider(
		provider: string,
		sessionId?: string,
		options?: ModelRegistryApiKeyOptions,
	): Promise<ApiKeyResolution>;
	/** Accounts that key selection prefers for `modelId`; rotation counts only these siblings. */
	getModelAccountIds(provider: string, modelId: string | undefined): readonly string[] | undefined;
	authStorage: Pick<AuthStorage, "limits">;
	/**
	 * Build an {@link ApiKeyResolver} implementing the central a/b/c auth-retry
	 * policy: initial → resolve; step (b) → force-refresh same account; step (c)
	 * → rotate to a sibling and re-resolve, unless quota exhaustion has no sibling.
	 *
	 * Two call forms: `resolver(provider, options?)` for provider-scoped keys,
	 * and `resolver(model, sessionId?)` which derives `baseUrl`/`modelId` from
	 * the model. The resolver is stateless (safe to reuse across requests).
	 * Callers that need the initial key for a guard can call
	 * `resolveApiKeyOnce(resolver)`.
	 */
	resolver(provider: string, options?: ApiKeyResolverOptions): ApiKeyResolver;
	resolver(model: ApiKeyResolverModel, sessionId?: string): ApiKeyResolver;
}

/**
 * Default implementation of {@link ApiKeyResolverRegistry.resolver}.
 * Also usable standalone for structural registries that don't carry the method.
 */
export function createApiKeyResolver(
	registry: Pick<ApiKeyResolverRegistry, "getApiKeyWithCredentialForProvider" | "getModelAccountIds" | "authStorage">,
	provider: string,
	options: ApiKeyResolverOptions = {},
): ApiKeyResolver {
	const { sessionId, baseUrl, modelId, catalogBinding, expectedDiscoveryIdentity } = options;
	// One resolver serves many requests, and they fail out of order, so the
	// token a 401 rejected is looked up from the bearer that request sent.
	const provenance = createOAuthProvenance();
	const resolveKey = async (
		forceRefresh: boolean | undefined,
		signal?: AbortSignal,
		refreshReason?: AuthApiKeyOptions["refreshReason"],
		rejectedAccessToken?: string,
	): Promise<ApiKeyResolution> => {
		const resolved = await registry.getApiKeyWithCredentialForProvider(provider, sessionId, {
			baseUrl,
			modelId,
			forceRefresh,
			signal,
			refreshReason,
			rejectedAccessToken,
			catalogBinding,
			expectedDiscoveryIdentity,
		});
		provenance.record(resolved);
		if (
			typeof resolved === "object" &&
			resolved !== null &&
			resolved.credentialId !== undefined &&
			resolved.hasSiblingCredential === undefined &&
			typeof registry.authStorage.limits.hasSibling === "function"
		) {
			const credentialId = resolved.credentialId;
			const apiKey = resolved.apiKey;
			return {
				...resolved,
				hasSiblingCredential: (sig?: AbortSignal) =>
					registry.authStorage.limits.hasSibling(provider, sessionId, {
						baseUrl,
						modelId,
						credentialId,
						apiKey,
						signal: sig,
					}),
			};
		}
		return resolved;
	};
	return async ({ lastChance, error, signal, previousKey }) => {
		const rejectedAccessToken = provenance.accessFor(previousKey);
		if (error === undefined) {
			return resolveKey(undefined);
		}
		const classified = AIError.classify(error);
		if (
			AIError.hasSafetyRefusalEvidence(error) ||
			(AIError.is(classified, AIError.Flag.ContentBlocked) && !AIError.is(classified, AIError.Flag.AccountPolicy))
		) {
			return undefined;
		}
		if (lastChance) {
			// Account constraint (401 / usage / account-rate-limit): rotate to a
			// sibling credential. We do NOT honor the failed account's retry-after
			// here — if a sibling exists we switch immediately, and `rotate` itself
			// sleeps out a sibling block that clears within seconds. Longer
			// no-sibling backoff is owned by `markUsageLimitReached` (default +
			// server usage-report reset) and the outer whole-turn retry layer.
			const rotation = await registry.authStorage.limits.rotate(provider, sessionId, {
				error,
				baseUrl,
				modelId,
				accountIds: registry.getModelAccountIds(provider, modelId),
				signal,
				apiKey: previousKey,
			});
			if (!rotation.switched) {
				// Keep endpoint-aware entitlement and local rate-limit declines
				// terminal even when there is no sibling to rotate into.
				const status = AIError.status(error);
				const message = error instanceof Error ? error.message : typeof error === "string" ? error : undefined;
				if (
					AIError.isModelEntitlementDenial(error, provider, modelId) ||
					isRateLimitOr429Outcome(status, message)
				) {
					return undefined;
				}
			}
			return resolveAfterRotation(rotation, error, () => resolveKey(undefined));
		}
		return resolveKey(true, signal, AIError.status(error) === 401 ? "auth-recovery" : undefined, rejectedAccessToken);
	};
}
