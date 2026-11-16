import { describe, expect, it } from "bun:test";
import { isCompanySource } from "@oh-my-pi/pi-coding-agent/council/consent";

// The consent gate knows generic company systems; the user's employer and product names come from their profile
// (`companySources` in coordinator-profile.json) instead of source code.
describe("council consent: company sources", () => {
	it("recognises generic company systems without a profile", () => {
		expect(isCompanySource("slack:#infra", [])).toBe(true);
		expect(isCompanySource("google-docs/abc", [])).toBe(true);
		expect(isCompanySource("chat:telegram", [])).toBe(false);
	});

	it("adds the user's own company names from the profile, matched as whole words", () => {
		expect(isCompanySource("acme-portal:ticket-12", [])).toBe(false);
		expect(isCompanySource("acme-portal:ticket-12", ["acme-portal"])).toBe(true);
		expect(isCompanySource("notacme-portal", ["acme-portal"])).toBe(false);
	});

	it("treats regex characters in profile names literally", () => {
		expect(isCompanySource("a.b:1", ["a.b"])).toBe(true);
		expect(isCompanySource("axb:1", ["a.b"])).toBe(false);
	});
});
