import { describe, expect, it } from "bun:test";
import { readFile } from "node:fs/promises";
import { createContext, runInContext } from "node:vm";

interface TestTab {
	id: number;
	title?: string;
	active: boolean;
	windowId: number;
	pinned: boolean;
	groupId: number;
}

// Run the actual shipped worker asset. Regenerate it from extension/background.ts before running this suite.
const source = await readFile(
	new URL("../../src/tools/browser/relay/extension-assets/background.js.txt", import.meta.url),
	"utf8",
);
const flush = async () => {
	for (let i = 0; i < 40; i++) await Promise.resolve();
};
function event() {
	const handlers: Array<(...args: unknown[]) => void> = [];
	return {
		addListener: (fn: (...args: unknown[]) => void) => handlers.push(fn),
		fire: (...args: unknown[]) => handlers.forEach(fn => fn(...args)),
	};
}
function harness(opts: { holdSettings?: boolean; emptyIdentity?: boolean } = {}) {
	const changed = event(),
		startup = event(),
		installed = event(),
		alarm = event(),
		activated = event();
	const local: Record<string, unknown> = {
		port: 9224,
		token: "",
		relayInstanceId: opts.emptyIdentity ? "" : "stable-install",
	};
	const session: Record<string, unknown> = { relayBrowserSession: "stable-browser" };
	const firstSettings = Promise.withResolvers<Record<string, unknown>>();
	let settingsReads = 0,
		reloads = 0,
		creates = 0;
	let query = async () => [] as unknown[];
	let getTab = async (id: number): Promise<TestTab> => ({
		id,
		active: false,
		windowId: 1,
		pinned: false,
		groupId: -1,
	});
	let createTab = async (): Promise<TestTab> => ({
		id: ++creates,
		active: false,
		windowId: 1,
		pinned: false,
		groupId: -1,
	});
	const removed: number[] = [],
		tabUpdates: Array<{ id: number; props: Record<string, unknown> }> = [],
		windowUpdates: Array<{ id: number; props: Record<string, unknown> }> = [],
		intervals = new Map<number, () => void>(),
		timeouts = new Map<number, () => void>();
	let timerId = 0;
	class Socket {
		static OPEN = 1;
		static CONNECTING = 0;
		readyState = 0;
		onopen?: () => void;
		onmessage?: (event: { data: string }) => void;
		onclose?: (event: { code: number; wasClean: boolean; reason: string }) => void;
		onerror?: () => void;
		messages: Array<Record<string, unknown>> = [];
		closes: Array<{ code?: number; reason?: string }> = [];
		constructor(readonly url: string) {
			sockets.push(this);
		}
		send(text: string) {
			if (this.readyState !== 1) throw new Error("not open");
			this.messages.push(JSON.parse(text));
		}
		open() {
			this.readyState = 1;
			this.onopen?.();
		}
		message(message: unknown) {
			this.onmessage?.({ data: JSON.stringify(message) });
		}
		close(code?: number, reason?: string) {
			// Match the browser's WebSocket close-code restriction, not server-side WS APIs.
			if (code !== undefined && code !== 1000 && (code < 3000 || code > 4999)) throw new Error("InvalidAccessError");
			this.readyState = 2;
			this.closes.push({ code, reason });
		}
		finishClose(code = 1006) {
			this.readyState = 3;
			this.onclose?.({ code, wasClean: code === 1000, reason: this.closes.at(-1)?.reason ?? "" });
		}
	}
	const sockets: Socket[] = [];
	const store = (data: Record<string, unknown>, area: string) => ({
		get: async (keys: Record<string, unknown>) => {
			if (area === "local" && "port" in keys) {
				settingsReads++;
				if (opts.holdSettings && settingsReads === 1) return await firstSettings.promise;
			}
			return Object.fromEntries(Object.entries(keys).map(([key, fallback]) => [key, data[key] ?? fallback]));
		},
		set: async (values: Record<string, unknown>) => {
			const delta: Record<string, unknown> = {};
			for (const [key, value] of Object.entries(values)) {
				if (data[key] === value) continue;
				delta[key] = { oldValue: data[key], newValue: value };
				data[key] = value;
			}
			if (Object.keys(delta).length) changed.fire(delta, area);
		},
	});
	const chrome = {
		storage: { local: store(local, "local"), session: store(session, "session"), onChanged: changed },
		runtime: { onStartup: startup, onInstalled: installed, reload: () => reloads++, openOptionsPage: async () => {} },
		alarms: { create() {}, onAlarm: alarm },
		action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, onClicked: event() },
		debugger: {
			getTargets: async () => [],
			sendCommand: async () => ({}),
			attach: async () => {},
			detach: async () => {},
			onEvent: event(),
			onDetach: event(),
		},
		tabs: {
			query: () => query(),
			get: (id: number) => getTab(id),
			create: () => createTab(),
			update: async (id: number, props: Record<string, unknown>) => {
				tabUpdates.push({ id, props });
				return await getTab(id);
			},
			remove: async (id: number) => {
				removed.push(id);
			},
			onCreated: event(),
			onUpdated: event(),
			onActivated: activated,
			onRemoved: event(),
			ungroup: async () => {},
		},
		windows: {
			update: async (id: number, props: Record<string, unknown>) => {
				windowUpdates.push({ id, props });
				return { id };
			},
		},
		tabGroups: { query: async () => [] },
		// The worker pairs relay downloads with Chrome's items (upstream 50e22fb19f); this suite never downloads.
		downloads: { search: async () => [], onCreated: event(), onChanged: event() },
	};
	runInContext(
		source,
		createContext({
			chrome,
			WebSocket: Socket,
			navigator: { userAgent: "Chrome/151.0" },
			crypto: { randomUUID: () => "new-install-id" },
			console: { info() {}, warn() {} },
			setTimeout: (fn: () => void) => {
				const id = ++timerId;
				timeouts.set(id, fn);
				return id;
			},
			clearTimeout: (id: number) => timeouts.delete(id),
			setInterval: (fn: () => void) => {
				const id = ++timerId;
				intervals.set(id, fn);
				return id;
			},
			clearInterval: (id: number) => intervals.delete(id),
		}),
	);
	return {
		sockets,
		intervals,
		timeouts,
		removed,
		tabUpdates,
		windowUpdates,
		startup,
		installed,
		alarm,
		activated,
		changed,
		local,
		chrome,
		get settingsReads() {
			return settingsReads;
		},
		get reloads() {
			return reloads;
		},
		releaseSettings: (value = { port: local.port, token: local.token }) => firstSettings.resolve(value),
		setQuery: (fn: typeof query) => {
			query = fn;
		},
		setGetTab: (fn: typeof getTab) => {
			getTab = fn;
		},
		setCreateTab: (fn: typeof createTab) => {
			createTab = fn;
		},
		fireTimeouts: () => {
			const ready = [...timeouts.values()];
			timeouts.clear();
			ready.forEach(fn => fn());
		},
	};
}

describe("shipped relay extension socket lifecycle", () => {
	it("single-flights startup, install and alarm before storage resolves", async () => {
		const h = harness({ holdSettings: true });
		h.startup.fire();
		h.installed.fire();
		h.alarm.fire({ name: "omp-relay-keepalive" });
		expect(h.settingsReads).toBe(1);
		h.releaseSettings();
		await flush();
		expect(h.sockets).toHaveLength(1);
	});
	it("does not reconnect for an initial identity write or unrelated local/session data", async () => {
		const h = harness({ emptyIdentity: true });
		await flush();
		const first = h.sockets[0]!;
		first.open();
		await flush();
		await h.chrome.storage.local.set({ unrelated: true });
		await h.chrome.storage.session.set({ port: 9333 });
		await flush();
		expect(first.closes).toEqual([]);
		expect(h.sockets).toHaveLength(1);
		expect(first.messages.filter(m => m.t === "hello")).toHaveLength(1);
	});
	it("reconnects once for changed effective settings, not an equivalent stored port", async () => {
		const h = harness();
		await flush();
		const first = h.sockets[0]!;
		first.open();
		await flush();
		await h.chrome.storage.local.set({ port: "9224" });
		await flush();
		expect(first.closes).toEqual([]);
		await h.chrome.storage.local.set({ port: 9444, token: "test-only-token" });
		await flush();
		expect(first.closes).toHaveLength(1);
		expect(h.sockets).toHaveLength(2);
		expect(h.sockets[1]!.url).toBe("ws://127.0.0.1:9444/ext?token=test-only-token");
		first.finishClose();
		expect(h.timeouts.size).toBe(0);
	});
	it("discards a settings snapshot invalidated while it was loading", async () => {
		const h = harness({ holdSettings: true });
		await h.chrome.storage.local.set({ port: 9555 });
		h.releaseSettings({ port: 9224, token: "" });
		await flush();
		expect(h.sockets).toHaveLength(1);
		expect(h.sockets[0]!.url).toBe("ws://127.0.0.1:9555/ext");
	});
	it("ignores stale open/message/hello/ping/close callbacks after settings replacement", async () => {
		const h = harness();
		await flush();
		const old = h.sockets[0]!;
		const hello = Promise.withResolvers<unknown[]>();
		h.setQuery(() => hello.promise);
		old.open();
		const stalePing = [...h.intervals.values()][0]!;
		await h.chrome.storage.local.set({ port: 9444 });
		await flush();
		h.setQuery(async () => []);
		const current = h.sockets[1]!;
		current.open();
		await flush();
		hello.resolve([]);
		await flush();
		const before = current.messages.length;
		old.onopen?.();
		old.message({ t: "reload" });
		stalePing();
		old.finishClose();
		await flush();
		expect(current.messages).toHaveLength(before);
		expect(h.reloads).toBe(0);
		expect(h.intervals.size).toBe(1);
		expect(h.timeouts.size).toBe(0);
	});
	it("does not forward an old tab activation lookup onto a replacement socket", async () => {
		const h = harness();
		await flush();
		h.sockets[0]!.open();
		await flush();
		const tab = Promise.withResolvers<TestTab>();
		h.setGetTab(() => tab.promise);
		h.activated.fire({ tabId: 7 });
		await h.chrome.storage.local.set({ port: 9444 });
		await flush();
		const current = h.sockets[1]!;
		current.open();
		await flush();
		const before = current.messages.length;
		tab.resolve({ id: 7, title: "old event", windowId: 1, active: false, pinned: false, groupId: -1 });
		await flush();
		expect(current.messages).toHaveLength(before);
	});
	it("closes only the tab created for an obsolete RPC and sends no reply on the new connection", async () => {
		const h = harness();
		await flush();
		const old = h.sockets[0]!;
		old.open();
		await flush();
		const tab = Promise.withResolvers<TestTab>();
		h.setCreateTab(() => tab.promise);
		old.message({ t: "rpc", id: 1, op: "createTab", url: "https://example.com" });
		await h.chrome.storage.local.set({ port: 9444 });
		await flush();
		const current = h.sockets[1]!;
		current.open();
		await flush();
		tab.resolve({ id: 77, active: false, windowId: 1, pinned: false, groupId: -1 });
		await flush();
		expect(h.removed).toEqual([77]);
		expect(current.messages.some(m => m.t === "rpcResult")).toBe(false);
	});
	it("closes a failed hello and reconnects with one timer instead of leaving a half-ready socket", async () => {
		const h = harness();
		await flush();
		const old = h.sockets[0]!;
		h.setQuery(async () => {
			throw new Error("query unavailable");
		});
		old.open();
		await flush();
		expect(old.closes).toEqual([{ code: 4001, reason: "hello-failed" }]);
		old.finishClose();
		expect(h.timeouts.size).toBe(1);
		h.fireTimeouts();
		await flush();
		expect(h.sockets).toHaveLength(2);
	});
	it("activates a tab without focusing its window unless focusWindow is true", async () => {
		const h = harness();
		await flush();
		const sock = h.sockets[0]!;
		sock.open();
		await flush();
		sock.message({ t: "rpc", id: 10, op: "activateTab", tabId: 42, focusWindow: false });
		await flush();
		expect(h.tabUpdates).toEqual([{ id: 42, props: { active: true } }]);
		expect(h.windowUpdates).toEqual([]);
		sock.message({ t: "rpc", id: 11, op: "activateTab", tabId: 42, focusWindow: true });
		await flush();
		expect(h.tabUpdates).toEqual([
			{ id: 42, props: { active: true } },
			{ id: 42, props: { active: true } },
		]);
		expect(h.windowUpdates).toEqual([{ id: 1, props: { focused: true } }]);
	});
});
