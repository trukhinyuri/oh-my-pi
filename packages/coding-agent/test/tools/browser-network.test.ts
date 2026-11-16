import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { disposeAllVmContexts } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { callSessionTool, type JsStatusEvent } from "@oh-my-pi/pi-coding-agent/eval/js/tool-bridge";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";
import { releaseAllTabs } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { chromiumAvailable } from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();
const server = Bun.serve({
	port: 0,
	fetch(request) {
		const { pathname } = new URL(request.url);
		if (pathname === "/structural") {
			const params = new URL(request.url).searchParams;
			const marker = params.get("marker");
			const body =
				marker === "form"
					? '<form id="challenge-form"></form>'
					: marker === "script"
						? '<script id="cf-chl-script"></script>'
						: "<p>CAPTCHA; verify you are human; cf-chl-script; form#challenge-form</p>";
			return new Response(`<!doctype html><title>Structural fixture</title>${body}`, {
				status: Number(params.get("status")),
				headers: { "content-type": "text/html", "retry-after": "7" },
			});
		}
		if (pathname === "/subresource-page") {
			return new Response("<!doctype html><title>Same-URL subresource fixture</title>", {
				status: request.headers.get("sec-fetch-dest") === "document" ? 200 : 429,
				headers: { "content-type": "text/html", "retry-after": "7" },
			});
		}
		if (pathname === "/rate-limit") {
			return new Response("<!doctype html><title>Limited</title>", {
				status: 429,
				headers: {
					"content-type": "text/html",
					"retry-after": "7",
					"ratelimit-name": "throttle_authenticated_web",
					"x-ratelimit-remaining": "0",
				},
			});
		}
		if (pathname === "/challenge") {
			return new Response("<!doctype html><title>Challenge</title>", {
				status: 403,
				headers: { "content-type": "text/html", "cf-mitigated": "challenge" },
			});
		}
		if (pathname === "/ordinary") {
			return new Response("<!doctype html><p>HTTP 429 Too Many Requests; verify you are human; CAPTCHA</p>", {
				headers: { "content-type": "text/html" },
			});
		}
		if (pathname === "/api") {
			return Response.json({ source: "fixture" }, { headers: { "access-control-allow-origin": "*" } });
		}
		if (pathname === "/text") {
			return new Response("response body", {
				headers: { "content-type": "text/plain", "access-control-allow-origin": "*" },
			});
		}
		if (pathname === "/image") {
			return new Response(Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]), {
				headers: { "content-type": "image/png", "access-control-allow-origin": "*" },
			});
		}
		return new Response("<!doctype html><title>network fixture</title>", {
			headers: { "content-type": "text/html" },
		});
	},
});
const baseUrl = `http://127.0.0.1:${server.port}`;
const crossHostUrl = `http://localhost:${server.port}`;
const harPath = path.join(os.tmpdir(), `omp-browser-network-${process.pid}-${Date.now()}.har`);

function createSession(): ToolSession {
	return {
		cwd: process.cwd(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({
			// Managed Chromium, whether or not omp's WebKit engine is installed on this machine.
			"browser.webkit": false,
			"browser.enabled": true,
			"browser.headless": true,
			"browser.cmux": false,
			"browser.tern": false,
			"tools.maxTimeout": 0,
		}),
	};
}

function createHost() {
	const session = createSession();
	const prelude = createBrowserPrelude(session);
	return (parameters: unknown) => prelude.invoke(parameters, { session, toolCallId: "browser-network-test" });
}

function valueOf(result: { details?: unknown }): unknown {
	return (result.details as { value?: unknown } | undefined)?.value;
}

/** Run code that leaves the page's CDP session unable to answer `Fetch.disable`. */
const STALL_FETCH_DISABLE = `const client = page._client();
const send = client.send.bind(client);
client.send = (method, ...args) => (method === "Fetch.disable" ? Promise.withResolvers().promise : send(method, ...args));`;

afterAll(async () => {
	await releaseAllTabs({ kill: true });
	await disposeAllVmContexts();
	server.stop(true);
	await fs.rm(harPath, { force: true });
});

describe.skipIf(!CHROMIUM_AVAILABLE)("browser network helpers", () => {
	test("preserves nested tool blockers in browser results, errors and matching eval status events", async () => {
		const session = createSession();
		// The registry erases each tool's parameter schema; callSessionTool validates it before execution.
		const bash = new BashTool(session) as unknown as AgentTool;
		session.getToolByName = name => (name === "bash" ? bash : undefined);
		const prelude = createBrowserPrelude(session);
		session.getEvalPreludes = () => [prelude];
		const events: JsStatusEvent[] = [];
		const name = "nested-blockers";
		const invoke = (parameters: Record<string, unknown>) =>
			callSessionTool(
				"__prelude__",
				{ name: "browser", parameters: { name, ...parameters } },
				{
					session,
					emitStatus: event => events.push(event),
				},
			);
		const fault = "printf 'HTTP/2 429\\r\\nretry-after: 7\\r\\n\\r\\n'; exit 22";
		const secondFault = "printf 'HTTP/2 401\\r\\n\\r\\n'; exit 22";
		const code = `await tool.bash(${JSON.stringify({ command: fault })});
			await tool.bash(${JSON.stringify({ command: secondFault })});`;
		await invoke({ action: "open", url: `${baseUrl}/ordinary` });
		for (const fails of [false, true]) {
			const result = await invoke({
				action: "run",
				code: `${code} ${fails ? 'throw new Error("after nested tool");' : 'return "handled";'}`,
			}).catch(error => error);
			if (fails) expect(result).toBeInstanceOf(Error);
			const blocker = { kind: "rate_limit", status: 429, retryAfterMs: 7_000 };
			expect(result).toMatchObject({ details: { blocker } });
			expect(events.at(-1)).toMatchObject({ op: "browser", blocker });
		}
		const healthy = await invoke({ action: "run", code: "return await tab.title();" });
		expect(healthy).toMatchObject({ details: expect.any(Object) });
		expect(healthy).not.toHaveProperty("details.blocker");
		await invoke({ action: "open", url: `${baseUrl}/challenge` });
		const pageBlocked = await invoke({ action: "run", code: `${code} return "handled";` });
		expect(pageBlocked).toMatchObject({ details: { blocker: { kind: "human_verification", status: 403 } } });
	}, 60_000);

	test.each([
		[200, "form"],
		[403, "form"],
		[200, "script"],
		[403, "script"],
		[200, "text"],
		[403, "text"],
	] as const)("probes structural challenges with Network enabled: %s / %s", async (status, marker) => {
		const invoke = createHost();
		const result = await invoke({
			action: "open",
			name: `structural-${status}-${marker}`,
			url: `${baseUrl}/structural?status=${status}&marker=${marker}`,
		});
		if (marker === "text") {
			expect(result.details).not.toHaveProperty("blocker");
		} else {
			expect(result.details).toMatchObject({
				blocker: { kind: "human_verification", status, retryAfterMs: 7_000 },
			});
		}
	});

	test("carries main-document status and retry headers through open, call and run results", async () => {
		const invoke = createHost();
		const opened = await invoke({ action: "open", name: "limited-document", url: `${baseUrl}/rate-limit` });
		const expected = { kind: "rate_limit", status: 429, retryAfterMs: 7_000, scope: "account:web" };
		expect(opened.details).toMatchObject({ blocker: expected });
		const read = await invoke({
			action: "call",
			name: "limited-document",
			chain: [{ method: "title", args: [] }],
		});
		expect(read.details).toMatchObject({ blocker: expected, value: "Limited" });
		const failed = await invoke({
			action: "run",
			name: "limited-document",
			code: 'throw new Error("test failure")',
		}).catch(error => error);
		expect(failed).toMatchObject({ message: "test failure", details: { blocker: expected } });
		const recovered = await invoke({
			action: "run",
			name: "limited-document",
			code: `await tab.goto(${JSON.stringify(`${baseUrl}/ordinary`)}); return await tab.text();`,
		});
		expect(recovered.details).not.toHaveProperty("blocker");
		expect(valueOf(recovered)).toContain("verify you are human");
	});

	test("classifies a cf-mitigated main document without searching its text", async () => {
		const invoke = createHost();
		const result = await invoke({ action: "open", name: "challenge-document", url: `${baseUrl}/challenge` });
		expect(result.details).toMatchObject({ blocker: { kind: "human_verification", status: 403 } });
	});

	test("ignores 429 subresources and iframe documents", async () => {
		const invoke = createHost();
		await invoke({ action: "open", name: "subresource-limit", url: `${baseUrl}/subresource-page` });
		const result = await invoke({
			action: "run",
			name: "subresource-limit",
			code: `return await tab.evaluate(async url => {
				const status = (await fetch(url)).status;
				const { promise, resolve } = Promise.withResolvers();
				const frame = document.createElement("iframe");
				frame.onload = resolve;
				frame.src = url;
				document.body.append(frame);
				await promise;
				return status;
			}, ${JSON.stringify(`${baseUrl}/subresource-page`)});`,
		});
		expect(valueOf(result)).toBe(429);
		expect(result.details).not.toHaveProperty("blocker");
	});

	test("persists cooperative routes across runs and removes them with unroute", async () => {
		const invoke = createHost();
		await invoke({ action: "open", name: "routes", url: `${baseUrl}/` });
		await invoke({
			action: "call",
			name: "routes",
			chain: [{ method: "route", args: ["**/api", { body: { source: "route" } }] }],
		});

		const first = valueOf(
			await invoke({
				action: "run",
				name: "routes",
				code: `return await tab.evaluate(async url => await (await fetch(url)).json(), ${JSON.stringify(`${baseUrl}/api`)})`,
			}),
		);
		expect(first).toEqual({ source: "route" });

		const second = valueOf(
			await invoke({
				action: "run",
				name: "routes",
				code: `let seen = 0;
await page.setRequestInterception(true);
page.on("request", async request => {
  if (request.url().endsWith("/api")) seen += 1;
  if (!request.isInterceptResolutionHandled()) await request.continue({}, 5);
});
const body = await tab.evaluate(async url => await (await fetch(url)).json(), ${JSON.stringify(`${baseUrl}/api`)});
return { body, seen };`,
			}),
		);
		expect(second).toEqual({ body: { source: "route" }, seen: 1 });

		await invoke({ action: "call", name: "routes", chain: [{ method: "unroute", args: ["**/api"] }] });
		const original = valueOf(
			await invoke({
				action: "run",
				name: "routes",
				code: `return await tab.evaluate(async url => await (await fetch(url)).json(), ${JSON.stringify(`${baseUrl}/api`)})`,
			}),
		);
		expect(original).toEqual({ source: "fixture" });
	});

	test("limits abort routes by resource type", async () => {
		const invoke = createHost();
		await invoke({ action: "open", name: "resource-route", url: `${baseUrl}/` });
		await invoke({
			action: "call",
			name: "resource-route",
			chain: [{ method: "route", args: ["**/image", { abort: true, resourceType: "image" }] }],
		});
		const result = valueOf(
			await invoke({
				action: "run",
				name: "resource-route",
				code: `return await tab.evaluate(async url => {
  const fetched = await fetch(url).then(response => response.status);
  const image = await new Promise(resolve => {
    const element = new Image();
    element.onload = () => resolve("loaded");
    element.onerror = () => resolve("blocked");
    element.src = url;
  });
  return { fetched, image };
}, ${JSON.stringify(`${baseUrl}/image`)})`,
			}),
		);
		expect(result).toEqual({ fetched: 200, image: "blocked" });
	});

	test("filters request logs, loads response bodies, and writes matching HAR entries", async () => {
		const invoke = createHost();
		await invoke({ action: "open", name: "log", url: `${baseUrl}/` });
		await invoke({ action: "call", name: "log", chain: [{ method: "clearRequests", args: [] }] });
		await invoke({
			action: "run",
			name: "log",
			code: `await tab.evaluate(async urls => { for (const url of urls) await fetch(url); }, ${JSON.stringify([
				`${baseUrl}/text`,
				`${baseUrl}/missing`,
			])});`,
		});
		const successful = valueOf(
			await invoke({
				action: "call",
				name: "log",
				chain: [{ method: "requests", args: [{ status: "2xx" }] }],
			}),
		) as Array<{ id: string; url: string; status: number }>;
		expect(successful.some(request => request.url.endsWith("/text") && request.status === 200)).toBe(true);
		const textRequest = successful.find(request => request.url.endsWith("/text"));
		expect(textRequest).toBeDefined();
		const detail = valueOf(
			await invoke({
				action: "call",
				name: "log",
				chain: [{ method: "request", args: [textRequest!.id] }],
			}),
		) as { body?: unknown };
		expect(detail.body).toBe("response body");

		await invoke({ action: "call", name: "log", chain: [{ method: "harStart", args: [{ content: "text" }] }] });
		await invoke({
			action: "run",
			name: "log",
			code: `await tab.evaluate(async urls => { for (const url of urls) await fetch(url); }, ${JSON.stringify([
				`${baseUrl}/text?har=1`,
				`${baseUrl}/api?har=2`,
			])});`,
		});
		const stoppedPath = valueOf(
			await invoke({
				action: "call",
				name: "log",
				chain: [{ method: "harStop", args: [{ path: harPath }] }],
			}),
		);
		expect(stoppedPath).toBe(harPath);
		const har = JSON.parse(await Bun.file(harPath).text()) as { log: { entries: unknown[] } };
		expect(har.log.entries).toHaveLength(2);
	});

	test("enforces allowed_domains and logs blocked cross-host fetches", async () => {
		const invoke = createHost();
		await invoke({
			action: "open",
			name: "allowlist",
			url: `${baseUrl}/`,
			allowed_domains: ["127.0.0.1"],
		});
		const result = valueOf(
			await invoke({
				action: "run",
				name: "allowlist",
				code: `return await tab.evaluate(async urls => {
  const allowed = await fetch(urls.allowed).then(response => response.text());
  const blocked = await fetch(urls.blocked).then(() => false, () => true);
  return { allowed, blocked };
}, ${JSON.stringify({ allowed: `${baseUrl}/text`, blocked: `${crossHostUrl}/text` })})`,
			}),
		);
		expect(result).toEqual({ allowed: "response body", blocked: true });
		expect(
			valueOf(
				await invoke({
					action: "call",
					name: "allowlist",
					chain: [{ method: "allowedDomains", args: [] }],
				}),
			),
		).toEqual(["127.0.0.1"]);
		const blocked = valueOf(
			await invoke({
				action: "call",
				name: "allowlist",
				chain: [{ method: "requests", args: [{ filter: "localhost" }] }],
			}),
		) as Array<{ failureText?: string }>;
		expect(blocked.some(request => request.failureText === "blocked by allowed_domains")).toBe(true);
	});

	test("keeps a run's result when interception was never touched and cannot be reset", async () => {
		const invoke = createHost();
		await invoke({ action: "open", name: "untouched-interception", url: `${baseUrl}/` });
		const result = valueOf(
			await invoke({
				action: "run",
				name: "untouched-interception",
				code: `${STALL_FETCH_DISABLE}
return "done";`,
			}),
		);
		expect(result).toBe("done");
	});

	test("keeps a completed run's result when its interception cannot be reset", async () => {
		const invoke = createHost();
		await invoke({ action: "open", name: "stuck-interception", url: `${baseUrl}/` });
		const completed = await invoke({
			action: "run",
			name: "stuck-interception",
			code: `await page.setRequestInterception(true);
${STALL_FETCH_DISABLE}
return "done";`,
		});
		expect(valueOf(completed)).toBe("done");
		expect(completed.content).toContainEqual({
			type: "text",
			text: "Browser request interception could not be reset after this run; the tab was reattached to a new worker. Tab state set since it was opened was reset (tab.route routes, emulation and user agent, init scripts, element ids, the request log, HAR recording, run globals), any open dialog was dismissed, and any page still loading was stopped.",
		});
		const next = valueOf(
			await invoke({
				action: "run",
				name: "stuck-interception",
				code: `return await tab.evaluate(async url => await (await fetch(url)).json(), ${JSON.stringify(`${baseUrl}/api`)})`,
			}),
		);
		expect(next).toEqual({ source: "fixture" });
	});
});
