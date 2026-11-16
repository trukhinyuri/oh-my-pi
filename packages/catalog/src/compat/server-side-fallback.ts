import { once } from "@oh-my-pi/pi-utils";
import type { CatalogPolicyInputs } from "../types";
import { resolveCatalogPolicy } from "./catalog-policy";
import type { ResolveRoute } from "./resolve";
import rules from "./rules.json";
import type { CompiledRule } from "./types";

const fallbackRules = once((): readonly CompiledRule[] =>
	rules.cascade.rules.filter(rule => rule.catalog !== undefined && "serverSideFallbackModels" in rule.catalog),
);

function mayHaveServerSideFallback(model: CatalogPolicyInputs, route?: ResolveRoute): boolean {
	const provider = model.providerType ?? model.provider;
	const upstream = route?.upstream;
	const { id, requestModelId } = model;
	for (const rule of fallbackRules()) {
		if (rule.providers !== undefined && !rule.providers.includes(provider)) continue;
		if (rule.apis !== undefined && !rule.apis.includes(model.api)) continue;
		if (rule.upstreams !== undefined && (upstream === undefined || !rule.upstreams.includes(upstream))) continue;
		if (
			rule.models !== undefined &&
			rule.models.every(sel => sel.kind === "exact") &&
			!rule.models.some(sel => sel.value === id || (requestModelId !== undefined && sel.value === requestModelId))
		) {
			continue;
		}
		return true;
	}
	return false;
}

/**
 * Ordered model ids for Anthropic's server-side refusal `fallbacks` chain,
 * authored on the `server-side-fallback-models` catalog axis, on `route`'s
 * upstream when it names one. Empty when no rule assigns a chain (the model,
 * host or upstream does not support the feature).
 */
export function serverSideFallbackModels(model: CatalogPolicyInputs, route?: ResolveRoute): readonly string[] {
	if (!mayHaveServerSideFallback(model, route)) return [];
	const value = resolveCatalogPolicy(model, route).serverSideFallbackModels;
	if (!Array.isArray(value)) return [];
	return value.filter((entry): entry is string => typeof entry === "string");
}
