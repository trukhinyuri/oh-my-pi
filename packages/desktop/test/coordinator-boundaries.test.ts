import { afterAll, beforeAll, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { handleOmpGuiExtMethod } from "../../coding-agent/src/modes/acp/acp-gui-extensions";
import { getFocusContextLockState, releaseFocusContextLock } from "../../coding-agent/src/coordinator-mode/focus-lock";

let browser: Browser;
let page: Page;
let server: Bun.Server<undefined>;
let root: string;
let stateFile: string;
let holdVerification = false;
let finishVerification: (() => void) | undefined;
const verificationStarted = Promise.withResolvers<void>();
const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
const items = ["x", "y"].map((id, index) => ({
	id,
	title: `Fixture ${id}`,
	domain: "work",
	priority: index ? "P2" : "P0",
	recipient: "general",
	channel: "slack",
	target: `test://${id}`,
	draft_text: `Review ${id}; do NOT deploy.`,
}));
const editorSelector = '[data-testid="coordinator-anti-slop-drawer"] textarea';

beforeAll(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "coord-browser-"));
	const stateDir = path.join(root, "state", "dot-coordinator");
	await fs.mkdir(stateDir, { recursive: true });
	stateFile = path.join(stateDir, "state.json");
	await fs.writeFile(stateFile, JSON.stringify({ open_items: items }));
	const build = await Bun.build({
		entrypoints: [path.join(import.meta.dir, "fixtures/coordinator-app.tsx")],
		target: "browser",
		define: { "process.env.NODE_ENV": JSON.stringify("test") },
	});
	if (!build.success) throw new Error(build.logs.join("\n"));
	const bundle = await build.outputs[0]!.text();
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			if (url.pathname === "/app.js")
				return new Response(bundle, { headers: { "content-type": "text/javascript" } });
			if (url.pathname === "/rpc") {
				const call = (await request.json()) as { method: string; params: Record<string, unknown> };
				calls.push(call);
				if (!call.method.startsWith("_omp/coordinator/")) return Response.json({});
				try {
					const value = await handleOmpGuiExtMethod(
						call.method,
						{ ...call.params, agentDir: root },
						{ getSession: () => undefined, getAllSessions: () => [] },
					);
					if (call.method === "_omp/coordinator/verify-draft" && holdVerification) {
						const pending = Promise.withResolvers<void>();
						finishVerification = pending.resolve;
						verificationStarted.resolve();
						await pending.promise;
					}
					return Response.json(value);
				} catch (error) {
					return Response.json({ error: String(error) }, { status: 400 });
				}
			}
			return new Response('<!doctype html><div id="root"></div><script type="module" src="/app.js"></script>', {
				headers: { "content-type": "text/html" },
			});
		},
	});
	const executablePath = process.env.CHROMIUM_PATH || Bun.which("chromium") || Bun.which("google-chrome");
	if (!executablePath) throw new Error("Chromium required: set CHROMIUM_PATH");
	browser = await puppeteer.launch({ executablePath, headless: true, args: ["--no-first-run"] });
	page = await browser.newPage();
	await page.setViewport({ width: 1440, height: 1200 });
	await page.goto(`http://127.0.0.1:${server.port}`);
	await page.waitForSelector(".codex-composer-textarea");
}, 30000);

afterAll(async () => {
	finishVerification?.();
	await browser?.close();
	server?.stop(true);
	releaseFocusContextLock({ itemId: getFocusContextLockState().activeItemId ?? "", reason: "user_cancelled" });
	if (root) await fs.rm(root, { recursive: true, force: true });
});

async function setText(selector: string, text: string) {
	await page.$eval(
		selector,
		(element, value) => {
			const textarea = element as HTMLTextAreaElement;
			Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, value);
			textarea.dispatchEvent(new Event("input", { bubbles: true }));
		},
		text,
	);
}
async function editorText() {
	return page.$eval(editorSelector, element => (element as HTMLTextAreaElement).value);
}
async function clickTestId(id: string) {
	await page.$eval(`[data-testid="${id}"]`, element => (element as HTMLElement).click());
}

it("Tab and suggestion click preserve exact input, including empty and all safety conditions", async () => {
	for (const text of [
		"",
		"TODO",
		"  Do NOT deploy; only after OPS-123 closes.\n",
		"Не трогай прод. Если будут вопросы, не перезапускай OSD.",
	]) {
		await setText(".codex-composer-textarea", text);
		await page.focus(".codex-composer-textarea");
		await page.keyboard.press("Tab");
		expect(await page.$eval(".codex-composer-textarea", element => (element as HTMLTextAreaElement).value)).toBe(
			text,
		);
		await clickTestId("composer-gray-ghost-suggestion");
		expect(await page.$eval(".codex-composer-textarea", element => (element as HTMLTextAreaElement).value)).toBe(
			text,
		);
	}
	const label = await page.$eval('[data-testid="composer-outcome-probability-pill"]', element => element.textContent);
	expect(label).toContain("unknown");
	expect(label).not.toMatch(/\d+%|verified live|Jira/);
});

it("keeps edited X bound across delayed verify, queue refresh, preparation, explicit switch and empty queue", async () => {
	await clickTestId("coordinator-studio-toggle-btn");
	await page.waitForSelector('[data-testid="coordinator-select-x"]');
	await clickTestId("coordinator-select-x");
	await page.waitForFunction(
		selector => (document.querySelector(selector) as HTMLTextAreaElement)?.value === "Review x; do NOT deploy.",
		{},
		editorSelector,
	);
	holdVerification = true;
	await clickTestId("coordinator-verify-6gate-btn");
	await verificationStarted.promise;
	const changed = "Review X.\n- Status: do NOT deploy until OPS-123 closes";
	await setText(editorSelector, changed);
	finishVerification!();
	holdVerification = false;
	await page.waitForNetworkIdle();
	expect(await editorText()).toBe(changed);
	expect(
		await page.$eval('[data-testid="coordinator-anti-slop-drawer"]', element => element.textContent),
	).not.toContain("Style PASS");

	await fs.writeFile(
		stateFile,
		JSON.stringify({
			open_items: [
				{ ...items[1], priority: "P0" },
				{ ...items[0], priority: "P2" },
			],
		}),
	);
	await page.$$eval('[data-testid="coordinator-anti-slop-drawer"] button', buttons =>
		(buttons.find(button => button.textContent?.trim() === "all") as HTMLElement).click(),
	);
	await page.waitForNetworkIdle();
	expect(await editorText()).toBe(changed);
	await clickTestId("coordinator-prepare-btn");
	await page.waitForFunction(() => document.body.textContent?.includes("Prepared [A] for test://x"));
	const decide = calls.findLast(call => call.method === "_omp/coordinator/decide")!;
	expect(decide.params.itemId).toBe("x");
	expect(decide.params.expectedTarget).toBe("test://x");
	expect(decide.params.customDraftText).toBe(changed);
	expect(getFocusContextLockState().activeItemId).toBe("x");

	await clickTestId("coordinator-select-y");
	await page.waitForFunction(
		selector => (document.querySelector(selector) as HTMLTextAreaElement)?.value === "Review y; do NOT deploy.",
		{},
		editorSelector,
	);
	expect(calls.some(call => call.method === "_omp/coordinator/release-focus" && call.params.itemId === "x")).toBe(
		true,
	);
	await clickTestId("coordinator-prepare-btn");
	await page.waitForFunction(() => document.body.textContent?.includes("Prepared [A] for test://y"));
	expect(getFocusContextLockState().activeItemId).toBe("y");
	await fs.writeFile(stateFile, JSON.stringify({ open_items: [] }));
	await page.$$eval('[data-testid="coordinator-anti-slop-drawer"] button', buttons =>
		(buttons.find(button => button.textContent?.trim() === "all") as HTMLElement).click(),
	);
	await page.waitForFunction(() => document.body.textContent?.includes("SLA Radar · 0"));
	expect(await editorText()).toBe("Review y; do NOT deploy.");
	expect(await page.$$('[data-testid^="coordinator-select-"]')).toHaveLength(0);
	await clickTestId("coordinator-park-btn");
	await page.waitForFunction(() => document.body.textContent?.includes("Parked by user choice"));
	expect(getFocusContextLockState().locked).toBe(false);
	expect(await editorText()).toBe("Review y; do NOT deploy.");
	expect(await page.$('[data-testid="coordinator-prepare-btn"]')).toBeNull();
}, 30000);

it("renders missing queue as unavailable without offline demo counts or targets", async () => {
	await fs.unlink(stateFile);
	await page.reload();
	await page.waitForFunction(() => document.body.textContent?.includes("SLA Radar · unavailable"));
	await clickTestId("coordinator-studio-toggle-btn");
	await page.waitForNetworkIdle();
	expect(await editorText()).toBe("");
	expect(await page.$$('[data-testid^="coordinator-select-"]')).toHaveLength(0);
	expect(
		await page.$eval('[data-testid="coordinator-fast-ack-btn"]', button => (button as HTMLButtonElement).disabled),
	).toBe(true);
	const body = await page.$eval("body", element => element.textContent);
	expect(body).not.toMatch(/480\.6|SLA Radar · 7|All obligations checked|86\.4%|74\.8%/);
});

it("offers explicit Park for the actual ACP lock after reload and in a new renderer", async () => {
	for (const newRenderer of [false, true]) {
		releaseFocusContextLock({ itemId: getFocusContextLockState().activeItemId ?? "", reason: "user_cancelled" });
		await fs.writeFile(stateFile, JSON.stringify({ open_items: items }));
		await handleOmpGuiExtMethod(
			"_omp/coordinator/decide",
			{ itemId: "x", agentDir: root },
			{ getSession: () => undefined, getAllSessions: () => [] },
		);
		// The locked item is no longer selectable from the queue; recovery must use actual focus state.
		await fs.writeFile(stateFile, JSON.stringify({ open_items: [items[1]] }));
		const releasesBefore = calls.filter(call => call.method === "_omp/coordinator/release-focus").length;
		if (newRenderer) {
			await page.close();
			page = await browser.newPage();
			await page.setViewport({ width: 1440, height: 1200 });
			await page.goto(`http://127.0.0.1:${server.port}`);
		} else {
			await page.reload();
		}
		await page.waitForSelector('[data-testid="coordinator-studio-toggle-btn"]');
		await clickTestId("coordinator-studio-toggle-btn");
		await page.waitForFunction(() =>
			document.querySelector('[data-testid="coordinator-park-btn"]')?.textContent?.includes("locked item x"),
		);
		expect(getFocusContextLockState().activeItemId).toBe("x");
		expect(calls.filter(call => call.method === "_omp/coordinator/release-focus")).toHaveLength(releasesBefore);
		expect(await editorText()).toBe("");
		await clickTestId("coordinator-park-btn");
		await page.waitForFunction(() => document.body.textContent?.includes("Parked by user choice"));
		expect(getFocusContextLockState().locked).toBe(false);
		expect(calls.findLast(call => call.method === "_omp/coordinator/release-focus")?.params).toMatchObject({
			itemId: "x",
			reason: "user_skipped",
		});
		await clickTestId("coordinator-select-y");
		await page.waitForSelector('[data-testid="coordinator-prepare-btn"]');
		await setText(editorSelector, "TODO");
		await clickTestId("coordinator-prepare-btn");
		await page.waitForFunction(() => document.body.textContent?.includes("Not prepared: Draft failed style checks"));
		expect(getFocusContextLockState().locked).toBe(false);
		await setText(editorSelector, "Review y; do NOT deploy.");
		await clickTestId("coordinator-prepare-btn");
		await page.waitForFunction(() => document.body.textContent?.includes("Prepared [A] for test://y"));
		expect(getFocusContextLockState().activeItemId).toBe("y");
	}
}, 30000);
