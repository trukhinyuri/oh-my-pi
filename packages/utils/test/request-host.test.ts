import { describe, expect, it } from "bun:test";
import { isLocalRequestHost } from "@oh-my-pi/pi-utils";

describe("isLocalRequestHost", () => {
	it("serves a request without a Host, as HTTP/1.0 clients send it", () => {
		expect(isLocalRequestHost(null)).toBe(true);
		expect(isLocalRequestHost("")).toBe(true);
	});

	it("serves IP literals, which a rebinding page cannot hold as its origin", () => {
		expect(isLocalRequestHost("127.0.0.1:3847")).toBe(true);
		expect(isLocalRequestHost("[::1]:3847")).toBe(true);
	});

	it("serves localhost and its subdomains, which browsers resolve to loopback themselves", () => {
		expect(isLocalRequestHost("LOCALHOST.:3847")).toBe(true);
		expect(isLocalRequestHost("dashboard.localhost")).toBe(true);
	});

	it("refuses a DNS name, even one that resolves to loopback or starts like localhost", () => {
		expect(isLocalRequestHost("rebind.example:3847")).toBe(false);
		expect(isLocalRequestHost("127.0.0.1.nip.io")).toBe(false);
		expect(isLocalRequestHost("localhost.example")).toBe(false);
	});

	it("refuses an authority whose loopback part is userinfo rather than the host", () => {
		expect(isLocalRequestHost("rebind.example@127.0.0.1")).toBe(false);
	});
});
