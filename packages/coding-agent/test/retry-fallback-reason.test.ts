import { expect, test, vi } from "bun:test";
import { describeUsageFallback } from "@oh-my-pi/pi-coding-agent/session/retry-fallback-reason";

test("does not describe plan-ineligible accounts as exhausted quota", () => {
	// Health drops plan-ineligible accounts before computing the depleted state.
	const reason = describeUsageFallback({ state: "depleted", accounts: [] }, 30);
	expect(reason).toMatch(/eligible.*plan/);
	expect(reason).not.toMatch(/quota-exhausted|temporarily blocked/);
});

test("reports the earliest future reset instead of an expired or invalid account reset", () => {
	const now = 1_900_000_000_000;
	const clock = vi.spyOn(Date, "now").mockReturnValue(now);
	try {
		const reason = describeUsageFallback(
			{
				state: "depleted",
				accounts: [now - 60_000, Infinity, NaN, now + 120_000, now + 60_000].map((resetsAt, credentialId) => ({
					credentialId,
					credentialType: "oauth",
					state: "depleted",
					resetsAt,
				})),
			},
			30,
		);
		expect(reason).toMatch(/reset in 1m\b/);
		expect(reason).not.toMatch(/2m|0ms|NaN|Infinity/);
	} finally {
		clock.mockRestore();
	}
});

test("keeps the session reserve wording when accounts carry no effective reserve of their own", () => {
	const reason = describeUsageFallback(
		{
			state: "reserve",
			accounts: [{ credentialId: 1, credentialType: "oauth", state: "reserve", remainingFraction: 0.04 }],
		},
		5,
	);
	expect(reason).toContain("available quota is at or below the 5% reserve.");
});

test("names the account's own reserve, its binding window and that window's reset", () => {
	const now = 1_900_000_000_000;
	const clock = vi.spyOn(Date, "now").mockReturnValue(now);
	try {
		// The session setting is 5%, but the selected account is policed at 15% and its weekly Fable window binds.
		const reason = describeUsageFallback(
			{
				state: "reserve",
				accounts: [
					{
						credentialId: 1,
						credentialType: "oauth",
						state: "reserve",
						remainingFraction: 0.3,
						effectiveReservePct: 50,
						bindingWindowId: "anthropic:5h",
						resetsAt: now + 3 * 60 * 60_000,
					},
					{
						credentialId: 2,
						credentialType: "oauth",
						selected: true,
						state: "reserve",
						remainingFraction: 0.12,
						effectiveReservePct: 15,
						bindingWindowId: "anthropic:7d:fable",
						resetsAt: now + 2 * 60 * 60_000,
					},
				],
			},
			5,
		);
		expect(reason).toContain("available quota is at or below the 15% reserve (anthropic:7d:fable).");
		expect(reason).not.toContain("the 5% reserve");
		expect(reason).toMatch(/reset in 2h\b/);
	} finally {
		clock.mockRestore();
	}
});

test("keeps the session reserve wording when the account was judged against that same reserve", () => {
	const reason = describeUsageFallback(
		{
			state: "reserve",
			accounts: [
				{
					credentialId: 1,
					credentialType: "oauth",
					state: "reserve",
					remainingFraction: 0.04,
					effectiveReservePct: 5,
					bindingWindowId: "anthropic:7d",
				},
			],
		},
		5,
	);
	expect(reason).toContain("available quota is at or below the 5% reserve.");
	expect(reason).not.toContain("anthropic:7d");
});
