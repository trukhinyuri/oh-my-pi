import { describe, expect, it } from "bun:test";
import { type Context, createContext, runInContext } from "node:vm";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { formatJsCellError, pageGlobalHint } from "@oh-my-pi/pi-coding-agent/eval/js/executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";
import {
	chordAwareKeyboard,
	keyDown,
	normalizeKeyChord,
	normalizeKeyName,
	pressKey,
} from "@oh-my-pi/pi-coding-agent/tools/browser/interactions";
import {
	formatHiddenReasons,
	formatSelectorCandidates,
	PLAYWRIGHT_ONLY_PAGE_NAMES,
} from "@oh-my-pi/pi-coding-agent/tools/browser/tab-worker";
import type { Page } from "puppeteer-core";

/** A puppeteer keyboard stand-in that records every CDP-level key call and rejects names puppeteer rejects. */
function fakePage(): { page: Page; calls: string[] } {
	const calls: string[] = [];
	const KNOWN =
		/^(?:Control|Meta|Alt|Shift|Enter|Escape|Tab|Backspace|Delete|Space|Arrow(?:Up|Down|Left|Right)|Home|End|Page(?:Up|Down)|F(?:[1-9]|1\d|2[0-4])|Key[A-Z]|Digit\d|[\s\S])$/;
	const check = (key: string): void => {
		if (!KNOWN.test(key)) throw new Error(`Unknown key: "${key}"`);
	};
	class FakeKeyboard {
		#secret = "private";
		get secret(): string {
			return this.#secret;
		}
		async down(key: string): Promise<void> {
			check(key);
			calls.push(`down:${key}`);
		}
		async up(key: string): Promise<void> {
			check(key);
			calls.push(`up:${key}`);
		}
		async press(key: string, options?: { commands?: string[] }): Promise<void> {
			check(key);
			calls.push(`press:${key}${options?.commands ? `[${options.commands.join(",")}]` : ""}`);
		}
		async type(text: string): Promise<void> {
			calls.push(`type:${text}`);
		}
		async sendCharacter(text: string): Promise<void> {
			calls.push(`char:${text}`);
		}
	}
	const page = { keyboard: new FakeKeyboard() } as unknown as Page;
	return { page, calls };
}

describe("key chords", () => {
	it("maps Playwright and prose spellings to puppeteer key names", () => {
		expect(normalizeKeyChord("Control+k")).toBe("Control+k");
		expect(normalizeKeyChord("Ctrl+K")).toBe("Control+K");
		expect(normalizeKeyChord("Meta+Enter")).toBe("Meta+Enter");
		expect(normalizeKeyChord("cmd+enter")).toBe("Meta+Enter");
		expect(normalizeKeyChord("Alt+Shift+Tab")).toBe("Alt+Shift+Tab");
		expect(normalizeKeyChord("option+left")).toBe("Alt+ArrowLeft");
		expect(normalizeKeyChord("esc")).toBe("Escape");
		expect(normalizeKeyChord("f5")).toBe("F5");
		expect(normalizeKeyChord("Shift++")).toBe("Shift++");
		expect(normalizeKeyChord("+")).toBe("+");
		expect(normalizeKeyName("a")).toBe("a");
		expect(normalizeKeyName("KeyA")).toBe("KeyA");
		expect(normalizeKeyName("Numpad5")).toBe("Numpad5");
	});

	it("tab.press holds the chord's modifiers around the last key, whatever the spelling", async () => {
		const { page, calls } = fakePage();
		await pressKey(page, "Ctrl+K");
		expect(calls).toEqual(["down:Control", "down:K", "up:K", "up:Control"]);
		calls.length = 0;
		await pressKey(page, "cmd+enter");
		expect(calls).toEqual(["down:Meta", "down:Enter", "up:Enter", "up:Meta"]);
		calls.length = 0;
		await pressKey(page, "Alt+Shift+Tab");
		expect(calls).toEqual(["down:Alt", "down:Shift", "down:Tab", "up:Tab", "up:Shift", "up:Alt"]);
		calls.length = 0;
		await keyDown(page, "ctrl");
		expect(calls).toEqual(["down:Control"]);
	});

	it("still surfaces puppeteer's Unknown key for a name no spelling covers", async () => {
		const { page } = fakePage();
		await expect(pressKey(page, "Control+Bogus")).rejects.toThrow('Unknown key: "Bogus"');
	});

	it("page.keyboard inside tab.run accepts chords and passes everything else through", async () => {
		const { page, calls } = fakePage();
		const keyboard = chordAwareKeyboard(page);
		await keyboard.press("Control+A");
		expect(calls).toEqual(["down:Control", "down:A", "up:A", "up:Control"]);
		calls.length = 0;
		await keyboard.press("enter");
		expect(calls).toEqual(["press:Enter"]);
		calls.length = 0;
		await keyboard.down("cmd");
		await keyboard.up("cmd");
		await keyboard.type("hi");
		await keyboard.sendCharacter("é");
		expect(calls).toEqual(["down:Meta", "up:Meta", "type:hi", "char:é"]);
		// Getters that read private fields keep working through the facade; Playwright's insertText names the omp call.
		expect(Reflect.get(keyboard, "secret")).toBe("private");
		const insertText = Reflect.get(keyboard, "insertText");
		if (typeof insertText !== "function") throw new Error("expected an insertText trap");
		expect(() => insertText("x")).toThrow("page.keyboard.insertText does not exist");
	});
});

describe("JS cell page-global hint", () => {
	it("names tab.evaluate for a ReferenceError on a page global, and nothing else", () => {
		const error = new ReferenceError("document is not defined");
		expect(pageGlobalHint(error)).toContain("await tab.evaluate(() => document");
		expect(formatJsCellError(error)).toMatch(
			/^ReferenceError: document is not defined[\s\S]*\nhint: this cell runs in Bun, not in the page/,
		);
		for (const name of ["window", "location", "localStorage", "navigator"]) {
			expect(pageGlobalHint(new ReferenceError(`${name} is not defined`))).toContain(`tab.evaluate(() => ${name}`);
		}
		expect(pageGlobalHint(new ReferenceError("foo is not defined"))).toBeUndefined();
		expect(pageGlobalHint(new TypeError("document is not defined"))).toBeUndefined();
		expect(formatJsCellError(new TypeError("x.slice is not a function"))).not.toContain("hint:");
	});
});

describe("element error text", () => {
	it("names why hidden matches are hidden and lists candidate elements", () => {
		expect(
			formatHiddenReasons({
				count: 3,
				visible: 0,
				hidden: { displayNone: 1, visibilityHidden: 0, transparent: 0, zeroSize: 2 },
			}),
		).toBe("1 display:none, 2 zero-size");
		expect(formatSelectorCandidates([])).toBe("");
		expect(
			formatSelectorCandidates([
				{ role: "button", name: "Save changes", selector: "#save" },
				{ role: "link", name: "Settings", selector: 'role/link[name="Settings"]' },
			]),
		).toBe(
			'; visible elements with a similar name: button "Save changes" (#save), link "Settings" (role/link[name="Settings"])',
		);
	});

	it("never shadows a puppeteer Page member with a Playwright trap", () => {
		// `locator`, `type`, `click`, `select`, `waitForSelector` exist on puppeteer's Page and must stay untouched.
		for (const name of ["locator", "type", "click", "select", "waitForSelector", "evaluate", "keyboard", "then"]) {
			expect(PLAYWRIGHT_ONLY_PAGE_NAMES).not.toHaveProperty(name);
		}
		expect(PLAYWRIGHT_ONLY_PAGE_NAMES.waitForTimeout).toContain("setTimeout");
		expect(PLAYWRIGHT_ONLY_PAGE_NAMES.getByText).toContain("text/");
		expect(PLAYWRIGHT_ONLY_PAGE_NAMES.setViewportSize).toContain("tab.emulate({ viewport");
	});
});

function makeSession(): ToolSession {
	return {
		cwd: process.cwd(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: Settings.isolated({ "browser.enabled": true, "browser.headless": true, "browser.relay": false }),
	};
}

/** The JS prelude in a VM context against a fake tool: `targets` and `console`/`errors` answer with canned data. */
function preludeContext(): { context: Context; calls: unknown[] } {
	const calls: unknown[] = [];
	const targets = [
		{ target: "A1", title: "Inbox - Gmail", url: "https://mail.google.com/mail/u/0/#inbox", shown: true },
		{ target: "B2", title: "Jira board", url: "https://example.atlassian.net/jira/boards/1" },
		{ target: "C3", title: "Mail settings", url: "https://mail.google.com/mail/u/0/#settings" },
	];
	const context = createContext({
		__omp_log__: () => {},
		__omp_prelude__: async (_name: string, parameters: Record<string, unknown>) => {
			calls.push(parameters);
			if (parameters.action === "targets") return { text: "", details: { value: targets } };
			if (parameters.action === "call") {
				const chain = parameters.chain as Array<{ method: string }>;
				const method = chain[0]?.method;
				if (method === "console" || method === "errors") {
					return {
						text: "",
						details: {
							value: {
								entries: [
									{ seq: 1, type: "console", level: "log", text: "one" },
									{ seq: 2, type: "console", level: "error", text: "two" },
								],
								nextSeq: 3,
								dropped: 0,
							},
						},
					};
				}
				return { text: "", details: { value: method === "title" ? "page title" : true } };
			}
			return { text: "", details: { name: "main" } };
		},
	});
	runInContext(createBrowserPrelude(makeSession()).javascript, context);
	return { context, calls };
}

describe("browser prelude ergonomics", () => {
	it("browser.target returns one target or throws with the candidates", async () => {
		const { context } = preludeContext();
		expect(await runInContext('browser.target("atlassian")', context)).toMatchObject({ target: "B2" });
		expect(await runInContext("browser.target(/jira/i)", context)).toMatchObject({ target: "B2" });
		expect(await runInContext("browser.target(t => t.shown === true)", context)).toMatchObject({ target: "A1" });
		await expect(runInContext('browser.target("mail.google.com")', context)).rejects.toThrow(
			/matched 2 targets; narrow it to one:\n {2}"Inbox - Gmail" https:\/\/mail\.google\.com[\s\S]*"Mail settings"/,
		);
		await expect(runInContext('browser.target("nowhere")', context)).rejects.toThrow(
			/matched none of 3 target\(s\):\n {2}"Inbox - Gmail"[\s\S]*"Jira board"[\s\S]*"Mail settings"/,
		);
		await expect(runInContext("browser.target(42)", context)).rejects.toThrow(
			"browser.target() expects a url/title substring, a RegExp, or a predicate",
		);
	});

	it("tab.console() and tab.errors() are arrays that keep the capture fields", async () => {
		const { context } = preludeContext();
		const result = await runInContext(
			'(async () => { const tab = browser.tab("main"); const c = await tab.console(); const e = await tab.errors(); return { isArray: Array.isArray(c), len: c.length, texts: c.filter(x => x.level === "error").map(x => x.text), sliced: c.slice(0, 1).length, nextSeq: c.nextSeq, dropped: c.dropped, entriesSame: c.entries === c, json: JSON.stringify(c), eLen: e.length }; })()',
			context,
		);
		expect(result).toEqual({
			isArray: true,
			len: 2,
			texts: ["two"],
			sliced: 1,
			nextSeq: 3,
			dropped: 0,
			entriesSame: true,
			// Serialises as the host sent it (upstream 59a678a43b), so a printed capture keeps nextSeq and dropped.
			json: JSON.stringify({
				entries: [
					{ seq: 1, type: "console", level: "log", text: "one" },
					{ seq: 2, type: "console", level: "error", text: "two" },
				],
				nextSeq: 3,
				dropped: 0,
			}),
			eLen: 2,
		});
	});

	it("tab.<playwright name> throws the omp equivalent; other names stay undefined", async () => {
		const { context } = preludeContext();
		const probe = (expr: string): unknown =>
			runInContext(`(() => { const tab = browser.tab("main"); ${expr} })()`, context);
		expect(() => probe("return tab.waitForTimeout(500);")).toThrow(
			/tab\.waitForTimeout does not exist[\s\S]*setTimeout/,
		);
		expect(() => probe('return tab.getByText("Save");')).toThrow(/tab\.getByText does not exist[\s\S]*text\//);
		expect(() => probe('return tab.getByRole("button");')).toThrow(/role\/button\[name=/);
		expect(() => probe('return tab.locator("#x");')).toThrow(/tab\.locator does not exist/);
		expect(() => probe("return tab.setViewportSize({ width: 1, height: 1 });")).toThrow(/tab\.emulate\(\{ viewport/);
		expect(probe("return tab.somethingElse;")).toBeUndefined();
		expect(probe("return typeof tab.then;")).toBe("undefined");
		expect(probe("return typeof tab.toJSON;")).toBe("undefined");
		expect(probe("return typeof tab[Symbol.toPrimitive];")).toBe("undefined");
		expect(probe("return String(tab);")).toBe("<tab main>");
		expect(probe("return JSON.stringify(tab);")).toBe('{"name":"main"}');
		expect(await probe("return tab.title();")).toBe("page title");
		expect(probe('return "title" in tab && !("getByText" in tab);')).toBe(true);
	});
});
