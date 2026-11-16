import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import { RelayBridge, type RelaySocket } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/bridge";
import type { RelayToExtMessage, TabSnapshot } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/protocol";
import { isRecord } from "@oh-my-pi/pi-utils";

const REFUSAL = "Cannot access a chrome-extension:// URL of different extension";
const SNAPSHOT: TabSnapshot = {
	tabId: 1,
	url: "https://example.com/login",
	title: "Login",
	active: true,
	discarded: false,
	windowId: 1,
	pinned: false,
	groupId: -1,
};

class ExtensionSocket implements RelaySocket {
	readonly messages: RelayToExtMessage[] = [];
	/** `Date.now()` at each attach the relay sent. */
	readonly attachStarts: number[] = [];
	send(text: string): void {
		const message = JSON.parse(text) as RelayToExtMessage;
		this.messages.push(message);
		if (message.t === "rpc" && message.op === "attach") this.attachStarts.push(Date.now());
	}
	close(): void {}
}

class ClientSocket implements RelaySocket {
	readonly messages: Array<Record<string, unknown>> = [];
	send(text: string): void {
		this.messages.push(JSON.parse(text) as Record<string, unknown>);
	}
	close(): void {}
}

async function flush(): Promise<void> {
	for (let i = 0; i < 20; i++) await Promise.resolve();
}

function harness() {
	const bridge = new RelayBridge();
	const ext = new ExtensionSocket();
	const cdp = new ClientSocket();
	const hello = () => {
		bridge.extConnected(ext);
		bridge.extMessage(
			ext,
			JSON.stringify({
				t: "hello",
				userAgent: "test",
				browserVersion: "Chrome/151",
				discardedTabsProtocol: 1,
				tabs: [SNAPSHOT],
				attachedTabIds: [],
			}),
		);
	};
	hello();
	const targetId = bridge.listTargets()[0]!.id;
	const conn = bridge.cdpConnected(cdp);
	let id = 0;
	const command = (method: string, params: Record<string, unknown> = {}) => {
		bridge.cdpMessage(conn, JSON.stringify({ id: ++id, method, params }));
	};
	const attaches = () => ext.messages.filter(msg => msg.t === "rpc" && msg.op === "attach");
	const answer = (error?: string) => {
		const rpc = attaches().at(-1);
		if (!rpc || rpc.t !== "rpc") throw new Error("no attach to answer");
		bridge.extMessage(
			ext,
			JSON.stringify({ t: "rpcResult", id: rpc.id, ok: error === undefined, error, result: {} }),
		);
	};
	/** omp drove the tab when Chrome detached it; Chrome refused the re-attach, and omp let go of the tab and the relay. */
	const loseDrivenTab = async () => {
		answer();
		await flush();
		command("Target.attachToTarget", { targetId });
		await flush();
		const reply = cdp.messages.at(-1)?.result;
		const sessionId = isRecord(reply) ? reply.sessionId : undefined;
		if (typeof sessionId !== "string") throw new Error("Target.attachToTarget answered without a session");
		bridge.cdpMessage(conn, JSON.stringify({ id: ++id, sessionId, method: "OMP.claimTarget" }));
		bridge.extMessage(ext, JSON.stringify({ t: "detached", tabId: 1, reason: "target_closed" }));
		await flush();
		answer(REFUSAL);
		await flush();
		bridge.cdpClosed(conn);
	};
	command("Target.setDiscoverTargets", { discover: true });
	command("Target.setAutoAttach", { autoAttach: true });
	return { bridge, ext, cdp, conn, hello, targetId, command, attaches, answer, loseDrivenTab };
}

describe("relay foreign-frame attach recovery", () => {
	beforeEach(() => jest.useFakeTimers());
	afterEach(() => jest.useRealTimers());

	it("reannounces the same target and attaches clients after the frame closes without a tab update", async () => {
		const h = harness();
		h.answer(REFUSAL);
		await flush();
		expect(h.bridge.listTargets()).toEqual([]);
		h.command("Target.attachToTarget", { targetId: h.targetId });
		await flush();
		expect(JSON.stringify(h.cdp.messages.at(-1))).toContain("password manager");
		expect(JSON.stringify(h.cdp.messages.at(-1))).toContain("Close that menu");
		jest.advanceTimersByTime(249);
		expect(h.attaches()).toHaveLength(1);
		jest.advanceTimersByTime(1);
		expect(h.attaches()).toHaveLength(2);
		// The same Chrome attach now succeeds; no navigation or tabUpdated event.
		h.answer();
		await flush();
		expect(h.bridge.listTargets()).toMatchObject([{ id: h.targetId, url: SNAPSHOT.url }]);
		expect(h.cdp.messages.some(msg => msg.method === "Target.attachedToTarget")).toBe(true);
		h.command("Target.attachToTarget", { targetId: h.targetId });
		await flush();
		expect(h.cdp.messages.at(-1)).toHaveProperty("result.sessionId");
		jest.advanceTimersByTime(60_000);
		expect(h.attaches()).toHaveLength(2);
	});

	it("backs off while the frame remains, caps the delay, and never overlaps attach requests", async () => {
		const h = harness();
		for (const delay of [250, 500, 1_000, 2_000, 4_000, 5_000, 5_000]) {
			h.answer(REFUSAL);
			await flush();
			const count = h.attaches().length;
			jest.advanceTimersByTime(delay - 1);
			expect(h.attaches()).toHaveLength(count);
			jest.advanceTimersByTime(1);
			expect(h.attaches()).toHaveLength(count + 1);
			jest.advanceTimersByTime(5_000);
			expect(h.attaches()).toHaveLength(count + 1);
		}
		h.answer();
		await flush();
		expect(h.bridge.listTargets()).toHaveLength(1);
	});

	it.each(["user cancel", "tab removal", "discard", "disconnect", "last client"])(
		"stops scheduled retries on %s",
		async cause => {
			const h = harness();
			h.answer(REFUSAL);
			await flush();
			if (cause === "user cancel")
				h.bridge.extMessage(h.ext, JSON.stringify({ t: "detached", tabId: 1, reason: "canceled_by_user" }));
			if (cause === "tab removal") h.bridge.extMessage(h.ext, JSON.stringify({ t: "tabRemoved", tabId: 1 }));
			if (cause === "discard")
				h.bridge.extMessage(h.ext, JSON.stringify({ t: "tabUpdated", tab: { ...SNAPSHOT, discarded: true } }));
			if (cause === "disconnect") h.bridge.extClosed(h.ext);
			if (cause === "last client") h.bridge.cdpClosed(h.conn);
			jest.advanceTimersByTime(60_000);
			await flush();
			expect(h.attaches()).toHaveLength(1);
			if (cause === "disconnect") h.hello();
			else if (cause === "last client") h.bridge.cdpConnected(new ClientSocket());
			else if (cause === "discard") h.bridge.extMessage(h.ext, JSON.stringify({ t: "tabUpdated", tab: SNAPSHOT }));
			else return;
			jest.advanceTimersByTime(250);
			expect(h.attaches()).toHaveLength(2);
			h.answer();
			await flush();
			expect(h.bridge.listTargets()).toMatchObject([{ id: h.targetId }]);
		},
	);

	it("keeps retrying after the last client leaves a tab Chrome detached from the client driving it", async () => {
		const h = harness();
		await h.loseDrivenTab();
		const count = h.attaches().length;
		jest.advanceTimersByTime(250);
		expect(h.attaches()).toHaveLength(count + 1);
		h.answer();
		await flush();
		expect(h.bridge.listTargets()).toMatchObject([{ id: h.targetId }]);
		// No client holds the tab, so the retry releases Chrome's debugger right away.
		expect(h.ext.messages.filter(msg => msg.t === "rpc" && msg.op === "detach")).toHaveLength(1);
		jest.advanceTimersByTime(60_000);
		expect(h.attaches()).toHaveLength(count + 1);
	});

	it.each([0, 10_000])(
		"starts no retry with no client past ten minutes after the detach when Chrome refuses after %pms, and the next client recovers",
		async latencyMs => {
			const h = harness();
			// Fake timers hold the clock still, so the detach in loseDrivenTab happens at this time.
			const deadline = Date.now() + 10 * 60_000;
			await h.loseDrivenTab();
			let stopped = false;
			for (let i = 0; i < 1_000; i++) {
				const count = h.attaches().length;
				// The backoff never waits longer than 5 s.
				jest.advanceTimersByTime(5_000);
				if (h.attaches().length === count) {
					stopped = true;
					break;
				}
				jest.advanceTimersByTime(latencyMs);
				h.answer(REFUSAL);
				await flush();
			}
			expect(stopped).toBe(true);
			const lastStart = Math.max(...h.ext.attachStarts);
			expect(lastStart).toBeLessThan(deadline);
			// The retries went on until one backoff and one answer before the deadline.
			expect(lastStart).toBeGreaterThanOrEqual(deadline - latencyMs - 5_000);
			const count = h.attaches().length;
			jest.advanceTimersByTime(60 * 60_000);
			expect(h.attaches()).toHaveLength(count);
			// The refusal stays; the next client resumes the retries.
			expect(h.bridge.listTargets()).toEqual([]);
			h.bridge.cdpConnected(new ClientSocket());
			jest.advanceTimersByTime(5_000);
			expect(h.attaches()).toHaveLength(count + 1);
			h.answer();
			await flush();
			expect(h.bridge.listTargets()).toMatchObject([{ id: h.targetId }]);
		},
	);

	it("does not undo a user cancel when a retry already in flight succeeds late", async () => {
		const h = harness();
		h.answer(REFUSAL);
		await flush();
		jest.advanceTimersByTime(250);
		h.bridge.extMessage(h.ext, JSON.stringify({ t: "detached", tabId: 1, reason: "canceled_by_user" }));
		h.answer();
		await flush();
		expect(h.bridge.listTargets()).toEqual([]);
		expect(h.ext.messages.some(msg => msg.t === "rpc" && msg.op === "detach")).toBe(true);
		expect(h.cdp.messages.some(msg => msg.method === "Target.attachedToTarget")).toBe(false);
	});

	it("does not retry policy refusals as though they were a transient frame", async () => {
		const h = harness();
		h.answer("Host access is restricted by policy.");
		await flush();
		jest.advanceTimersByTime(60_000);
		expect(h.attaches()).toHaveLength(1);
		expect(h.bridge.listTargets()).toEqual([]);
	});
});
