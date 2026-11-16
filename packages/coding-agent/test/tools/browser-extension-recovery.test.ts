/**
 * A Chrome tab can hold a frame of another extension (a password manager's inline autofill menu). While it
 * does, Chrome refuses `Network.enable` on the debugger session with "Cannot access a chrome-extension:// URL
 * of different extension". The page itself stays reachable, so re-adopting a tab after a timed-out run must
 * not depend on the Network domain.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ensureChromiumExecutable } from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import { acquireBrowser, type BrowserHandle, releaseBrowser } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import { unpackedExtensionId } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/extension-files";
import { acquireTab, getTab, releaseAllTabs, runInTab } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { isRecord } from "@oh-my-pi/pi-utils";
import puppeteer, { type Browser } from "puppeteer-core";
import { rejectionOf } from "../helpers/rejection";
import { chromiumAvailable } from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();
/** Chrome's refusal while a frame of another extension is in the tab. */
const FOREIGN_EXTENSION_REFUSAL = "Cannot access a chrome-extension:// URL of different extension";

const session: ToolSession = {
	cwd: process.cwd(),
	hasUI: false,
	getSessionFile: () => null,
	getSessionSpawns: () => "*",
	settings: Settings.isolated(),
};

interface CdpProxy {
	cdpUrl: string;
	/** Answer `Network.enable` on extension-page sessions with Chrome's refusal. */
	refuseExtensionNetwork: boolean;
	/** The same refusal on an HTTP page holding a foreign extension frame. */
	refuseHttpNetwork: boolean;
	/** Fallback navigation-timing probes actually sent through Runtime. */
	navigationStatusReads: number;
	/** `Network.enable` commands refused so far. */
	refused: number;
	stop(): void;
}

/**
 * A CDP endpoint in front of a real Chromium that forwards every message, except that it refuses
 * `Network.enable` on sessions of `chrome-extension://` pages while {@link CdpProxy.refuseExtensionNetwork} is set.
 */
function startCdpProxy(upstreamHost: string): CdpProxy {
	interface Socket {
		path: string;
		upstream?: WebSocket;
		queued: string[];
		urls: Map<string, string>;
	}
	const proxy: CdpProxy = {
		cdpUrl: "",
		refuseExtensionNetwork: false,
		refuseHttpNetwork: false,
		navigationStatusReads: 0,
		refused: 0,
		stop: () => server.stop(true),
	};
	const server = Bun.serve<Socket>({
		port: 0,
		async fetch(request, server) {
			const url = new URL(request.url);
			if (url.pathname.startsWith("/devtools/")) {
				if (server.upgrade(request, { data: { path: url.pathname, queued: [], urls: new Map() } })) return;
				return new Response("upgrade failed", { status: 400 });
			}
			const upstream = await fetch(`http://${upstreamHost}${url.pathname}${url.search}`);
			const text = (await upstream.text()).replaceAll(upstreamHost, `127.0.0.1:${server.port}`);
			return new Response(text, { status: upstream.status, headers: { "Content-Type": "application/json" } });
		},
		websocket: {
			open(ws) {
				const upstream = new WebSocket(`ws://${upstreamHost}${ws.data.path}`);
				ws.data.upstream = upstream;
				upstream.addEventListener("open", () => {
					for (const message of ws.data.queued.splice(0)) upstream.send(message);
				});
				upstream.addEventListener("message", event => {
					const text = String(event.data);
					const message: unknown = JSON.parse(text);
					if (
						isRecord(message) &&
						message.method === "Target.attachedToTarget" &&
						isRecord(message.params) &&
						typeof message.params.sessionId === "string" &&
						isRecord(message.params.targetInfo) &&
						typeof message.params.targetInfo.url === "string"
					) {
						ws.data.urls.set(message.params.sessionId, message.params.targetInfo.url);
					}
					ws.send(text);
				});
				upstream.addEventListener("close", () => ws.close());
			},
			message(ws, raw) {
				const text = String(raw);
				const message: unknown = JSON.parse(text);
				if (
					isRecord(message) &&
					message.method === "Runtime.evaluate" &&
					isRecord(message.params) &&
					typeof message.params.expression === "string" &&
					message.params.expression.includes("performance.getEntriesByType") &&
					message.params.expression.includes("responseStatus")
				) {
					proxy.navigationStatusReads++;
				}
				if (
					(proxy.refuseExtensionNetwork || proxy.refuseHttpNetwork) &&
					isRecord(message) &&
					message.method === "Network.enable" &&
					typeof message.sessionId === "string" &&
					((proxy.refuseExtensionNetwork &&
						ws.data.urls.get(message.sessionId)?.startsWith("chrome-extension://")) ||
						(proxy.refuseHttpNetwork && ws.data.urls.get(message.sessionId)?.startsWith("http://")))
				) {
					proxy.refused++;
					ws.send(
						JSON.stringify({
							id: message.id,
							sessionId: message.sessionId,
							error: { code: -32000, message: FOREIGN_EXTENSION_REFUSAL },
						}),
					);
					return;
				}
				const upstream = ws.data.upstream;
				if (upstream?.readyState === WebSocket.OPEN) upstream.send(text);
				else ws.data.queued.push(text);
			},
			close(ws) {
				ws.data.upstream?.close();
			},
		},
	});
	proxy.cdpUrl = `http://127.0.0.1:${server.port}`;
	return proxy;
}

afterEach(async () => {
	await releaseAllTabs({ kill: true });
});

describe.skipIf(!CHROMIUM_AVAILABLE)("browser tab recovery on a page Chrome refuses the Network domain for", () => {
	it("reads navigation responseStatus and structural challenges after Network-refused reattachment", async () => {
		const site = Bun.serve({
			port: 0,
			fetch(request) {
				const pathname = new URL(request.url).pathname;
				const body =
					pathname === "/challenge"
						? '<form id="challenge-form"></form>'
						: pathname === "/script-challenge"
							? '<script id="cf-chl-script"></script>'
							: "<p>HTTP 429; CAPTCHA; verify you are human</p>";
				return new Response(`<!doctype html><title>HTTP fixture</title>${body}`, {
					status: pathname === "/limited" ? 429 : pathname === "/forbidden" ? 403 : 200,
					headers: { "content-type": "text/html", "retry-after": "7" },
				});
			},
		});
		const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-http-recovery-profile-"));
		let browser: Browser | undefined;
		let proxy: CdpProxy | undefined;
		let handle: BrowserHandle | undefined;
		const name = `http-recovery-${process.pid}`;
		try {
			browser = await puppeteer.launch({
				executablePath: await ensureChromiumExecutable(),
				headless: true,
				pipe: true,
				userDataDir,
				args: ["--no-first-run", "--remote-debugging-port=0"],
			});
			const [port] = (await fs.readFile(path.join(userDataDir, "DevToolsActivePort"), "utf8")).split("\n");
			if (!port) throw new Error("Expected a CDP port");
			const page = await browser.newPage();
			await page.goto(`${site.url}limited`);
			proxy = startCdpProxy(`127.0.0.1:${port}`);
			handle = await acquireBrowser({ kind: "connected", cdpUrl: proxy.cdpUrl }, { cwd: process.cwd() });
			const { tab } = await acquireTab(name, handle, { target: `${site.url}limited`, timeoutMs: 15_000 });
			if (tab.backend !== "worker") throw new Error("Expected a worker tab");
			const initialWorker = tab.worker;
			proxy.refuseHttpNetwork = true;
			expect(
				await rejectionOf(
					runInTab(name, { code: "await Promise.withResolvers().promise;", timeoutMs: 2_000, session }),
				),
			).toMatchObject({ message: expect.stringContaining("Browser code execution timed out") });
			expect(proxy.refused).toBeGreaterThan(0);
			expect(tab.worker).not.toBe(initialWorker);
			expect(tab.info.blocker).toMatchObject({ kind: "rate_limit", status: 429 });
			const reads = proxy.navigationStatusReads;
			const limited = await runInTab(name, { code: "return await tab.requests();", timeoutMs: 10_000, session });
			expect(limited.returnValue).toEqual([]);
			expect(limited.blocker).toMatchObject({ kind: "rate_limit", status: 429 });
			expect(limited.blocker?.retryAfterMs).toBeUndefined(); // The unavailable Network headers are not invented.
			expect(proxy.navigationStatusReads).toBeGreaterThan(reads);
			for (const route of ["challenge", "script-challenge", "forbidden", "ordinary"]) {
				await page.goto(`${site.url}${route}`);
				const result = await runInTab(name, { code: "return await tab.title();", timeoutMs: 10_000, session });
				if (route.endsWith("challenge")) {
					expect(result.blocker).toMatchObject({ kind: "human_verification", status: 200 });
				} else {
					expect(result.blocker).toBeUndefined();
				}
			}
		} finally {
			await releaseAllTabs({ kill: true });
			if (handle) await releaseBrowser(handle, { kill: false });
			proxy?.stop();
			await browser?.close();
			site.stop(true);
			await fs.rm(userDataDir, { recursive: true, force: true });
		}
	}, 60_000);

	it("re-adopts a timed-out chrome-extension:// tab on a new worker instead of killing it", async () => {
		const extensionDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-extension-recovery-"));
		const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-extension-recovery-profile-"));
		await Bun.write(
			path.join(extensionDir, "manifest.json"),
			JSON.stringify({
				manifest_version: 3,
				name: "Recovery fixture",
				version: "1.0",
				options_page: "options.html",
			}),
		);
		await Bun.write(path.join(extensionDir, "options.html"), "<title>Extension options</title><p>options</p>");
		let browser: Browser | undefined;
		let proxy: CdpProxy | undefined;
		let handle: BrowserHandle | undefined;
		const name = `extension-recovery-${process.pid}`;
		try {
			browser = await puppeteer.launch({
				executablePath: await ensureChromiumExecutable(),
				headless: true,
				pipe: true,
				userDataDir,
				enableExtensions: [extensionDir],
				args: ["--no-first-run", "--no-default-browser-check", "--use-mock-keychain", "--remote-debugging-port=0"],
			});
			const [port] = (await fs.readFile(path.join(userDataDir, "DevToolsActivePort"), "utf8")).split("\n");
			const extensionId = await unpackedExtensionId(extensionDir);
			if (!port || !extensionId) throw new Error("Expected a CDP port and the fixture extension id");
			const url = `chrome-extension://${extensionId}/options.html`;
			const page = await browser.newPage();
			await page.goto(url);
			proxy = startCdpProxy(`127.0.0.1:${port}`);

			handle = await acquireBrowser({ kind: "connected", cdpUrl: proxy.cdpUrl }, { cwd: process.cwd() });
			const { tab } = await acquireTab(name, handle, { target: url, timeoutMs: 15_000 });
			if (tab.backend !== "worker") throw new Error("Expected a worker tab");
			const timedOutWorker = tab.worker;

			// The foreign frame shows up after the tab was adopted: only the recovery meets the refusal.
			proxy.refuseExtensionNetwork = true;
			expect(
				await rejectionOf(
					runInTab(name, { code: "await Promise.withResolvers().promise;", timeoutMs: 2_000, session }),
				),
			).toMatchObject({ message: expect.stringContaining("Browser code execution timed out") });
			expect(proxy.refused).toBeGreaterThan(0);

			// The tab was re-adopted on a new worker rather than killed, and the next call runs on the same page.
			expect(getTab(name)).toBe(tab);
			expect(tab.worker).not.toBe(timedOutWorker);
			const title = await runInTab(name, { code: "return await tab.title();", timeoutMs: 10_000, session });
			expect(title.returnValue).toBe("Extension options");
			// Nothing intercepts requests on that connection, so a route must fail rather than look enforced.
			expect(
				await rejectionOf(
					runInTab(name, { code: 'await tab.route("**/*", { abort: true });', timeoutMs: 10_000, session }),
				),
			).toMatchObject({ message: expect.stringContaining("Request interception is unavailable on this tab") });
			// A borrowed page is never closed by recovery.
			expect(page.isClosed()).toBeFalse();
		} finally {
			await releaseAllTabs({ kill: true });
			if (handle) await releaseBrowser(handle, { kill: false });
			proxy?.stop();
			await browser?.close();
			await fs.rm(extensionDir, { recursive: true, force: true });
			await fs.rm(userDataDir, { recursive: true, force: true });
		}
	}, 60_000);
});
