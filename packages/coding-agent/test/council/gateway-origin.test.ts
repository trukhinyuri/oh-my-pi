import { afterEach, describe, expect, test } from "bun:test";
import { startCouncilGateway } from "../../src/council/gateway/server";
import {
	classifyAddress,
	GatewayConfigError,
	resolveBindAddresses,
	validateHostnames,
} from "../../src/council/gateway/net";
import { type Harness, startHarness } from "./gateway-helpers";

let h: Harness;
afterEach(async () => {
	await h?.stop();
});

async function upgradeStatus(origin: string | null, host?: string): Promise<number> {
	const headers: Record<string, string> = {
		Connection: "Upgrade",
		Upgrade: "websocket",
		"Sec-WebSocket-Version": "13",
		"Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
	};
	if (origin) headers.Origin = origin;
	if (host) headers.Host = host;
	const response = await fetch(`${h.origin}/council/ws`, { headers, tls: { ca: h.caPem } } as RequestInit);
	return response.status;
}

describe("council gateway origin and binding", () => {
	test("Origin mismatch or absence is rejected before the WebSocket upgrade", async () => {
		h = await startHarness();
		expect(await upgradeStatus("https://evil.example")).toBe(403);
		expect(await upgradeStatus(`https://127.0.0.1:${h.port + 1}`)).toBe(403);
		expect(await upgradeStatus(`http://127.0.0.1:${h.port}`)).toBe(403);
		expect(await upgradeStatus(null)).toBe(403);
	});

	test("a WebSocket from a foreign Origin never opens", async () => {
		h = await startHarness();
		const ws = h.socketFactory("https://evil.example")(`wss://127.0.0.1:${h.port}/council/ws`);
		let opened = false;
		ws.addEventListener("open", () => {
			opened = true;
		});
		const closed = Promise.withResolvers<void>();
		ws.addEventListener("close", () => closed.resolve());
		await closed.promise;
		expect(opened).toBe(false);
		expect(h.backend.calls).toEqual([]);
	});

	test("unknown Host (DNS rebinding) is refused", async () => {
		h = await startHarness();
		const response = await fetch(`${h.origin}/`, {
			headers: { Host: "attacker.example" },
			tls: { ca: h.caPem },
		} as RequestInit);
		expect(response.status).toBe(421);
	});

	test("the embedded PWA is served with a strict CSP and no-cache shell", async () => {
		h = await startHarness({ embeddedPwa: true });
		const index = await fetch(`${h.origin}/`, { tls: { ca: h.caPem } } as RequestInit);
		expect(index.status).toBe(200);
		expect(index.headers.get("content-type")).toContain("text/html");
		const csp = index.headers.get("content-security-policy") ?? "";
		expect(csp).toContain("script-src 'self'");
		expect(csp).toContain(`connect-src 'self' wss://127.0.0.1:${h.port}`);
		expect(csp).toContain("frame-ancestors 'none'");
		expect(index.headers.get("cache-control")).toBe("no-cache");
		const html = await index.text();
		const script = /src="(\/app\.[a-z0-9]+\.js)"/.exec(html)?.[1];
		const app = await fetch(`${h.origin}${script}`, { tls: { ca: h.caPem } } as RequestInit);
		expect(app.status).toBe(200);
		expect(app.headers.get("cache-control")).toContain("immutable");
		const manifest = await fetch(`${h.origin}/manifest.webmanifest`, { tls: { ca: h.caPem } } as RequestInit);
		expect(await manifest.text()).toContain('"display": "standalone"');
		const sw = await fetch(`${h.origin}/sw.js`, { tls: { ca: h.caPem } } as RequestInit);
		expect(await sw.text()).toContain("Новое сообщение");
		const missing = await fetch(`${h.origin}/../../etc/passwd`, { tls: { ca: h.caPem } } as RequestInit);
		expect(missing.status).toBe(404);
	});

	test("bind addresses must be explicit local LAN/tailnet/loopback IPs", () => {
		expect(() => resolveBindAddresses({ lan: ["0.0.0.0"], tailnet: [] })).toThrow(GatewayConfigError);
		expect(() => resolveBindAddresses({ lan: ["::"], tailnet: [] })).toThrow(GatewayConfigError);
		expect(() => resolveBindAddresses({ lan: ["8.8.8.8"], tailnet: [] })).toThrow(/not a LAN/);
		expect(() => resolveBindAddresses({ lan: ["ai.local"], tailnet: [] })).toThrow(/IP literal/);
		expect(() => resolveBindAddresses({ lan: ["100.100.1.1"], tailnet: [] })).toThrow(/tailnet address/);
		expect(() => resolveBindAddresses({ lan: ["10.255.255.254"], tailnet: [] })).toThrow(/not assigned/);
		expect(() => resolveBindAddresses({ lan: [], tailnet: [] })).toThrow(/no lan or tailnet/);
		expect(resolveBindAddresses({ lan: ["127.0.0.1"], tailnet: [] })).toEqual([
			{ address: "127.0.0.1", kind: "loopback" },
		]);
		expect(classifyAddress("192.168.1.167")).toBe("lan");
		expect(classifyAddress("100.101.102.103")).toBe("tailnet");
		expect(classifyAddress("fd7a:115c:a1e0::1")).toBe("tailnet");
		expect(classifyAddress("1.1.1.1")).toBeNull();
		expect(validateHostnames(["Ai.Tail1234.TS.net."])).toEqual(["ai.tail1234.ts.net"]);
		expect(() => validateHostnames(["192.168.1.2"])).toThrow(GatewayConfigError);
		expect(() => validateHostnames(["evil.example/path"])).toThrow(GatewayConfigError);
	});

	test("the gateway refuses to start when disabled", async () => {
		await expect(
			startCouncilGateway({
				install: "main",
				version: "t",
				paths: { root: "/nonexistent", memoryRoot: "/nonexistent", keysDir: "/nonexistent", runtimeDir: "/tmp" },
				settings: { enabled: false, lan: ["127.0.0.1"], tailnet: [], hostnames: [], port: 1, push: false },
				backend: null as never,
			}),
		).rejects.toThrow(/enabled is false/);
	});
});
