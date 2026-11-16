import type { ModelUsageAccountHealth, ModelUsageHealth } from "@oh-my-pi/pi-ai";
import { formatDuration } from "@oh-my-pi/pi-utils";

/**
 * The reserve that tripped the preflight. An account policy's own `reservePct`
 * overrides the session setting, so naming the setting would report a threshold
 * the account was never judged against; the binding window says which quota.
 */
function describeReserve(health: ModelUsageHealth, reservePercent: number): string {
	let binding: ModelUsageAccountHealth | undefined;
	for (const account of health.accounts) {
		if (
			account.state !== "reserve" ||
			account.effectiveReservePct === undefined ||
			account.effectiveReservePct === reservePercent
		) {
			continue;
		}
		// The session's own account explains the switch better than a sibling's.
		if (binding === undefined || account.selected === true) binding = account;
	}
	if (binding?.effectiveReservePct === undefined) {
		return `available quota is at or below the ${reservePercent}% reserve`;
	}
	const window = binding.bindingWindowId ? ` (${binding.bindingWindowId})` : "";
	return `available quota is at or below the ${binding.effectiveReservePct}% reserve${window}`;
}

/** Describe the health snapshot that actually caused a preflight switch. */
export function describeUsageFallback(health: ModelUsageHealth, reservePercent: number): string {
	const condition =
		health.state === "reserve"
			? describeReserve(health, reservePercent)
			: health.accounts.length === 0
				? "no account is eligible for this model's plan requirements"
				: "all eligible accounts are quota-exhausted or temporarily blocked";
	const now = Date.now();
	let earliestReset = Infinity;
	for (const account of health.accounts) {
		const reset = account.resetsAt;
		if (reset !== undefined && Number.isFinite(reset) && reset > now && reset < earliestReset) {
			earliestReset = reset;
		}
	}
	const reset = Number.isFinite(earliestReset)
		? ` Earliest reported reset in ${formatDuration(earliestReset - now)}.`
		: "";
	return `Usage preflight: ${condition}.${reset} No request was sent to the source model for this attempt.`;
}
