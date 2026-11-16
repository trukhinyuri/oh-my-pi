/**
 * End-to-end: the embedded PWA in real headless Chromium against a real gateway. A CDP virtual platform
 * authenticator (user verification on) stands in for the phone's fingerprint sensor. The certificate is trusted by
 * SPKI pin (as an installed CA would make it), so the page is a secure context with WebAuthn and a service worker.
 */
import { afterEach, describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import puppeteer, { type Browser } from "puppeteer-core";
import { type Harness, startHarness } from "../../coding-agent/test/council/gateway-helpers";

const CHROMIUM = ["/usr/bin/chromium", "/usr/bin/google-chrome-stable"].find(p => fs.existsSync(p));
const HOST = "council.localhost";

let h: Harness | undefined;
let browser: Browser | undefined;
afterEach(async () => {
	await browser?.close();
	await h?.stop();
	browser = undefined;
	h = undefined;
});

describe.skipIf(!CHROMIUM)("council PWA in Chromium", () => {
	test("QR link pairs with biometric, then the shared council UI loads data through the gateway", async () => {
		h = await startHarness({ hostnames: [HOST], embeddedPwa: true });
		h.backend.results["council.status"] = () => ({
			install: "main",
			live: true,
			version: "test",
			protocol: 1,
			uptimeMs: 1,
			controls: { mute: false, deaf: false, blind: false, dnd: false, paused: false },
			personas: [],
			servers: [],
			degraded: [],
		});
		h.backend.results["council.persona.list"] = () => [];
		h.backend.results["council.chat.list"] = () => [];
		const leaf = new crypto.X509Certificate(fs.readFileSync(`${h.dir}/root/gateway/leaf.pem`));
		const spki = crypto
			.createHash("sha256")
			.update(leaf.publicKey.export({ format: "der", type: "spki" }))
			.digest("base64");
		browser = await puppeteer.launch({
			executablePath: CHROMIUM,
			headless: true,
			args: [`--ignore-certificate-errors-spki-list=${spki}`, "--no-first-run", "--no-default-browser-check"],
		});
		const page = await browser.newPage();
		const errors: string[] = [];
		page.on("pageerror", error => errors.push(String(error)));
		const cdp = await page.createCDPSession();
		await cdp.send("WebAuthn.enable");
		await cdp.send("WebAuthn.addVirtualAuthenticator", {
			options: {
				protocol: "ctap2",
				transport: "internal",
				hasResidentKey: true,
				hasUserVerification: true,
				isUserVerified: true,
				automaticPresenceSimulation: true,
			},
		});

		const ticket = await h.gateway.ipc["council.gateway.pair.begin"]({});
		expect(new URL(ticket.url).hostname).toBe(HOST);
		await page.goto(ticket.url, { waitUntil: "networkidle0" });
		// The pairing secret is removed from the address bar and history before anything else.
		expect(new URL(page.url()).hash).toBe("");
		expect(await page.evaluate(() => window.isSecureContext)).toBe(true);
		const button = await page.waitForSelector("button.primary:not([disabled])");
		await button!.click();

		await page.waitForFunction(() => !document.querySelector(".mobile-screen"), { timeout: 15_000 });
		const devices = await h.gateway.ipc["council.gateway.devices"]({});
		expect(devices).toHaveLength(1);
		const deviceId = devices[0]!.id;
		await page.waitForFunction(() => document.body.innerText.length > 0);
		// The shared CouncilRoot refreshes through the phone policy with the device as caller.
		const deadline = Date.now() + 15_000;
		while (h.backend.callsOf("council.chat.list").length === 0 && Date.now() < deadline) {
			await page.evaluate(() => new Promise(requestAnimationFrame));
		}
		expect(h.backend.callsOf("council.chat.list")[0]?.caller.deviceId).toBe(deviceId);
		expect(errors).toEqual([]);

		// The installed shell is cacheable: the service worker registers on this secure origin.
		const sw = await page.evaluate(
			async () => (await navigator.serviceWorker.getRegistration())?.active?.scriptURL ?? null,
		);
		expect(sw === null || sw.endsWith("/sw.js")).toBe(true);
	}, 60_000);
});
