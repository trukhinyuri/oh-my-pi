import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ZERO_MATCH_FAIL_FAST_MS } from "@oh-my-pi/pi-coding-agent/tools/browser/op-timeouts";
import { acquireBrowser, releaseBrowser } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import { acquireTab, releaseTab, runInTab } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { chromiumAvailable } from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();

const HTML = `<!doctype html><title>fail fast</title>
<button id="save-draft" aria-label="Save draft">Save</button>
<a href="#settings" id="settings-link">Account settings</a>
<input id="search" placeholder="Search messages">
<button id="hidden-save" style="display:none">Save hidden</button>
<button id="ghost" style="visibility:hidden">Ghost</button>
<button id="flat" style="width:0;height:0;padding:0;border:0;overflow:hidden">Flat</button>
<button id="late" style="display:none">Late</button>
<input id="keys">
<script>
window.keys = [];
document.querySelector("#keys").addEventListener("keydown", e => keys.push((e.ctrlKey ? "ctrl+" : "") + (e.metaKey ? "meta+" : "") + (e.altKey ? "alt+" : "") + (e.shiftKey ? "shift+" : "") + e.key));
</script>`;
const PAGE = `data:text/html,${encodeURIComponent(HTML)}`;

async function runOnPage(code: string, timeoutMs = 20_000): Promise<{ value: unknown; error?: string; ms: number }> {
	const browser = await acquireBrowser({ kind: "headless", headless: true }, { cwd: process.cwd() });
	if (!("browser" in browser)) throw new Error("Expected a Puppeteer browser");
	const name = `fail-fast-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
	const session = {
		cwd: process.cwd(),
		hasUI: false,
		settings: Settings.isolated(),
		getSessionFile: () => null,
	} as unknown as ToolSession;
	const started = performance.now();
	try {
		await acquireTab(name, browser, { url: PAGE, timeoutMs: 30_000 });
		const result = await runInTab(name, { code, timeoutMs, session });
		return { value: result.returnValue, ms: performance.now() - started };
	} catch (error) {
		return {
			value: undefined,
			error: error instanceof Error ? error.message : String(error),
			ms: performance.now() - started,
		};
	} finally {
		await releaseTab(name, { kill: true });
		if (browser.browser.connected) await releaseBrowser(browser, { kill: true });
	}
}

describe.skipIf(!CHROMIUM_AVAILABLE)("browser element fail-fast", () => {
	it("fails a click on matches that stay hidden at the zero-match deadline, naming why", async () => {
		const started = performance.now();
		const result = await runOnPage('await tab.click("#hidden-save, #ghost, #flat");');
		const elapsed = performance.now() - started;
		expect(result.error).toMatch(
			/tab\.click\("#hidden-save, #ghost, #flat"\) failed fast after 2000ms; selector matches 3 element\(s\) but none is visible \(1 display:none, 1 visibility:hidden, 1 zero-size\)/,
		);
		expect(result.error).toContain("tab.waitForSelector(selector, { visible: true, timeout })");
		// Well under the 8 s action ceiling such clicks used to spend.
		expect(elapsed).toBeLessThan(7_000);
	}, 30_000);

	it("an explicit-timeout wait keeps waiting for a hidden match, and the click succeeds once it shows", async () => {
		// The page itself reveals the button after the fail-fast window: that is the race the opt-out exists for.
		const result = await runOnPage(
			`await tab.evaluate(ms => { setTimeout(() => { document.querySelector("#late").style.display = "inline-block"; }, ms); }, ${ZERO_MATCH_FAIL_FAST_MS + 500});
				await tab.waitForSelector("#late", { visible: true, timeout: 6000 });
				await tab.click("#late");
				return "clicked";`,
		);
		expect(result.error).toBeUndefined();
		expect(result.value).toBe("clicked");
	}, 30_000);

	it("waitForSelector and scrollIntoView still accept hidden matches", async () => {
		const result = await runOnPage(
			'await tab.waitForSelector("#hidden-save"); await tab.scrollIntoView("#ghost"); return "ok";',
		);
		expect(result.error).toBeUndefined();
		expect(result.value).toBe("ok");
	}, 30_000);

	it("names up to three visible elements resembling a selector that matched nothing", async () => {
		const result = await runOnPage('await tab.click("button.save-draft-settings");');
		expect(result.error).toContain("failed fast after 2000ms; selector currently matches no elements");
		expect(result.error).toContain("visible elements with a similar name:");
		expect(result.error).toContain('button "Save draft" (#save-draft)');
		expect(result.error).toContain('link "Account settings" (#settings-link)');
		expect(result.error).not.toContain("Save hidden");
		expect(result.error).not.toContain("Search messages");
	}, 30_000);

	it("page.keyboard in a run and tab.press accept Playwright-style chords", async () => {
		// `page` here is the run scope's puppeteer page, the same object a `tab.run` cell receives.
		const result = await runOnPage(
			`await tab.focus("#keys");
				await page.keyboard.press("Control+A");
				await page.keyboard.press("cmd+enter");
				await tab.press("Ctrl+K");
				await tab.press("Alt+Shift+Tab");
				await tab.focus("#keys");
				await tab.press("esc");
				return await tab.evaluate(() => window.keys);`,
		);
		expect(result.error).toBeUndefined();
		expect(result.value).toEqual([
			"ctrl+Control",
			"ctrl+A",
			"meta+Meta",
			"meta+Enter",
			"ctrl+Control",
			"ctrl+K",
			"alt+Alt",
			"alt+shift+Shift",
			"alt+shift+Tab",
			"Escape",
		]);
	}, 30_000);

	it("page.getByText in a run names the puppeteer selector instead of 'is not a function'", async () => {
		const result = await runOnPage('await page.getByText("Save");');
		expect(result.error).toMatch(/page\.getByText does not exist \(it is a Playwright API.*text\//);
		expect(result.error).not.toContain("is not a function");
		// Puppeteer's own members are never shadowed.
		const after = await runOnPage(
			'return typeof page.locator === "function" && typeof page.keyboard.type === "function" && "getByText" in page;',
		);
		expect(after.value).toBe(true);
	}, 30_000);
});
