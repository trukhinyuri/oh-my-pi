/**
 * Renderer store invariants:
 * - cold start paints from the snapshot without waiting on the daemon (§12 GUI gate);
 * - relaxing a control goes through presence() (I11), tightening through call(); control state comes only from
 *   daemon results/events;
 * - optimistic send keeps a pending message and replaces it on outbox acknowledgement (zero lost messages);
 * - streamed persona messages upsert in place.
 */
import { describe, expect, test } from "bun:test";
import type { CouncilEvent } from "@oh-my-pi/pi-coding-agent/council/ipc-protocol";
import type { ChatMessage, Controls } from "@oh-my-pi/pi-coding-agent/council/types";
import type {
	ConnectionState,
	CouncilClient,
	CouncilClientBootstrap,
	CouncilSnapshot,
	CouncilStatus,
} from "../../src/council/client";
import { CouncilError } from "../../src/council/client";
import { CouncilStore } from "../../src/council/store";

type Call = { kind: "call" | "presence"; method: string; params: unknown; attachPresence?: boolean };

class FakeClient implements CouncilClient {
	readonly calls: Call[] = [];
	readonly listeners = new Set<(e: CouncilEvent) => void>();
	readonly ackListeners = new Set<(a: { clientMessageId: string; message?: ChatMessage }) => void>();
	readonly connListeners = new Set<(s: ConnectionState) => void>();
	handlers: Record<string, (params: never) => unknown> = {};
	platform = { kind: "test" as const, saveVoiceNote: async () => "/tmp/v.webm", mediaUrl: (p: string) => p };
	constructor(readonly boot: CouncilClientBootstrap) {}
	async bootstrap(): Promise<CouncilClientBootstrap> {
		return this.boot;
	}
	call: CouncilClient["call"] = (method, params, opts) => {
		this.calls.push({ kind: "call", method, params, attachPresence: opts?.attachPresence });
		const h = this.handlers[method];
		return h ? Promise.resolve(h(params as never) as never) : new Promise(() => {});
	};
	presence: CouncilClient["presence"] = (method, params) => {
		this.calls.push({ kind: "presence", method, params });
		const h = this.handlers[method];
		return h ? Promise.resolve(h(params as never) as never) : new Promise(() => {});
	};
	subscribe(l: (e: CouncilEvent) => void) {
		this.listeners.add(l);
		return () => this.listeners.delete(l);
	}
	onConnection(l: (s: ConnectionState) => void) {
		this.connListeners.add(l);
		return () => this.connListeners.delete(l);
	}
	onOutboxAck(l: (a: { clientMessageId: string; message?: ChatMessage }) => void) {
		this.ackListeners.add(l);
		return () => this.ackListeners.delete(l);
	}
	async retry() {}
	resync?: () => Promise<void>;
	emit(e: CouncilEvent) {
		for (const l of this.listeners) l(e);
	}
}

const snapshot: CouncilSnapshot = {
	install: "main",
	savedAt: "2026-10-31T09:00:00Z",
	personas: [{ id: "vera", name: "Вера" } as never],
	chats: [
		{
			id: "chat-vera",
			kind: "direct",
			personaIds: ["vera"],
			title: "Вера",
			pinned: false,
			muted: false,
			unread: 0,
			needsAttention: false,
		},
	],
	messages: { "chat-vera": [] },
	status: null,
	settings: {},
};

function boot(status: ConnectionState["status"]): CouncilClientBootstrap {
	return { role: "main", call: null, snapshot, connection: { status, install: "main", since: 0 }, theme: null };
}

describe("council store", () => {
	test("paints the chat list from the snapshot while daemon calls hang", async () => {
		const client = new FakeClient(boot("online"));
		const store = new CouncilStore(client);
		await store.start();
		const s = store.getState();
		expect(s.ready).toBe(true);
		expect(s.fromCache).toBe(true);
		expect(s.chats.map(c => c.id)).toEqual(["chat-vera"]);
		expect(client.calls.map(c => c.method)).toContain("council.persona.list");
		store.dispose();
	});

	test("relaxing controls uses presence(); tightening uses call(); state follows daemon results only", async () => {
		const client = new FakeClient(boot("online"));
		const current: Controls = { mute: false, deaf: false, blind: false, dnd: false, paused: false };
		client.handlers["council.controls.set"] = (p: { controls: Partial<Controls> }) =>
			Object.assign(current, p.controls) && { ...current };
		const store = new CouncilStore(client);
		await store.start();
		await store.setControl("mute", true, ["vera"]);
		expect(client.calls.at(-1)).toMatchObject({ kind: "call", method: "council.controls.set" });
		expect(store.controlsFor("vera").mute).toBe(true);
		await store.setControl("mute", false, ["vera"]);
		expect(client.calls.at(-1)).toMatchObject({ kind: "presence", method: "council.controls.set" });
		expect(store.controlsFor("vera").mute).toBe(false);
		client.emit({ topic: "controls", personaId: "vera", controls: { ...current, blind: true } });
		expect(store.controlsFor("vera").blind).toBe(true);
		store.dispose();
	});

	test("failed relax leaves the control on (no optimistic flip)", async () => {
		const client = new FakeClient(boot("online"));
		client.handlers["council.controls.set"] = () => ({
			mute: true,
			deaf: false,
			blind: false,
			dnd: false,
			paused: false,
		});
		const store = new CouncilStore(client);
		await store.start();
		await store.setControl("mute", true, ["vera"]);
		client.presence = () =>
			Promise.reject(new CouncilError({ code: -32003, message: "denied", data: { reason: "polkit_denied" } }));
		await expect(store.setControl("mute", false, ["vera"])).rejects.toBeInstanceOf(CouncilError);
		expect(store.controlsFor("vera").mute).toBe(true);
		store.dispose();
	});

	test("send is optimistic with presence attached, stays pending offline, and is replaced on outbox ack", async () => {
		const client = new FakeClient(boot("offline"));
		client.call = ((method: string, params: unknown, opts?: { attachPresence?: boolean }) => {
			client.calls.push({ kind: "call", method, params, attachPresence: opts?.attachPresence });
			return Promise.reject(new CouncilError({ code: "offline", message: "offline" }));
		}) as CouncilClient["call"];
		const store = new CouncilStore(client);
		await store.start();
		await store.send("chat-vera", { text: "Привет" });
		const sent = client.calls.find(c => c.method === "council.chat.send");
		expect(sent?.attachPresence).toBe(true);
		const pending = store.getState().messages["chat-vera"];
		expect(pending).toHaveLength(1);
		expect(pending[0].status).toBe("pending");
		const sentParams = sent?.params;
		if (!sentParams || typeof sentParams !== "object" || !("clientMessageId" in sentParams))
			throw new Error("chat.send not called");
		const clientMessageId = String(sentParams.clientMessageId);
		const stored: ChatMessage = { ...pending[0], id: "msg-1", status: "sent" };
		for (const l of client.ackListeners) l({ clientMessageId, message: stored });
		expect(store.getState().messages["chat-vera"].map(m => [m.id, m.status])).toEqual([["msg-1", "sent"]]);
		store.dispose();
	});

	test("streamed persona say upserts one message; verdict chip arrives with the first chunk", async () => {
		const client = new FakeClient(boot("online"));
		const store = new CouncilStore(client);
		await store.start();
		const base: ChatMessage = {
			id: "r1",
			chatId: "chat-vera",
			author: { type: "persona", personaId: "vera" },
			at: "2026-10-31T09:01:00Z",
			text: "Проверила.",
			status: "sent",
			reactions: {},
			aiGenerated: true,
			verdictChip: { issueId: "i", choice: 1, label: "Не хватит", confidence: 0.8 },
		};
		client.emit({ topic: "chat", message: base });
		client.emit({ topic: "chat", message: { ...base, text: "Проверила. Вывод: не хватит.", status: "processed" } });
		const list = store.getState().messages["chat-vera"];
		expect(list).toHaveLength(1);
		expect(list[0].text).toBe("Проверила. Вывод: не хватит.");
		expect(list[0].verdictChip?.label).toBe("Не хватит");
		expect(store.getState().chats[0].unread).toBe(1);
		store.dispose();
	});

	test("capture state is unknown until the live daemon reports it, and unknown again when offline", async () => {
		const client = new FakeClient(boot("online"));
		const status = {
			install: "main",
			live: true,
			version: "t",
			protocol: 1,
			uptimeMs: 1,
			controls: { mute: false, deaf: false, blind: false, dnd: false, paused: false },
			personas: [],
			servers: [],
			degraded: [],
			perception: { screen: false, mic: true },
		};
		const { promise: done, resolve: refreshed } = Promise.withResolvers<void>();
		client.handlers["council.persona.list"] = () => [];
		client.handlers["council.chat.list"] = () => [];
		client.handlers["council.controls.get"] = () => status.controls;
		client.handlers["council.status"] = () => {
			queueMicrotask(refreshed);
			return status;
		};
		const store = new CouncilStore(client);
		await store.start();
		await done;
		await Promise.resolve();
		expect(store.getState().perception).toEqual({ screen: false, mic: true });
		client.emit({ topic: "perception_indicator", screen: true, mic: true });
		expect(store.getState().perception).toEqual({ screen: true, mic: true });
		for (const l of client.connListeners) l({ status: "offline", install: "main", since: 1 });
		expect(store.getState().perception).toBeNull();
		// A daemon without the field leaves the state unknown instead of inventing "off".
		const { perception: _omit, ...legacy } = status;
		client.emit({ topic: "status", status: legacy as never });
		expect(store.getState().perception).toBeNull();
		store.dispose();
	});

	test("cold start from the snapshot never claims a capture state", async () => {
		const client = new FakeClient(boot("offline"));
		const store = new CouncilStore(client);
		await store.start();
		expect(store.getState().perception).toBeNull();
		store.dispose();
	});
});

describe("council store: the open chat converges on the daemon", () => {
	const status = (activity: "thinking" | "done"): CouncilStatus => ({
		install: "main",
		live: true,
		version: "t",
		protocol: 1,
		uptimeMs: 1,
		controls: { mute: false, deaf: false, blind: false, dnd: false, paused: false },
		personas: [{ id: "vera", activity }],
		servers: [],
		degraded: [],
		perception: { screen: false, mic: false },
	});
	const yuri: ChatMessage = {
		id: "y1",
		chatId: "chat-vera",
		author: { type: "yuri" },
		at: "2026-10-31T09:00:00Z",
		text: "Сколько рабочих дней?",
		status: "delivered",
		reactions: {},
		aiGenerated: false,
	};
	const reply: ChatMessage = {
		id: "r1",
		chatId: "chat-vera",
		author: { type: "persona", personaId: "vera" },
		at: "2026-10-31T09:00:27Z",
		text: "Десять.",
		status: "sent",
		reactions: {},
		aiGenerated: true,
		replyTo: "y1",
	};

	/** Store on the open Vera chat with its history loaded; the client answers only what the test wires. */
	async function openChat(client: FakeClient): Promise<CouncilStore> {
		const store = new CouncilStore(client, { name: "chats", chatId: "chat-vera" });
		await store.start();
		client.handlers["council.chat.history"] = () => [yuri];
		await store.loadHistory("chat-vera", true);
		return store;
	}

	test("a history response older than live events does not roll them back", async () => {
		const client = new FakeClient(boot("offline"));
		const store = await openChat(client);
		const { promise: history, resolve: answer } = Promise.withResolvers<ChatMessage[]>();
		client.handlers["council.chat.history"] = () => history;
		const loading = store.loadHistory("chat-vera", true);
		client.emit({ topic: "chat", message: { ...yuri, status: "processed" } });
		client.emit({ topic: "chat", message: reply });
		answer([yuri]);
		await loading;
		expect(store.getState().messages["chat-vera"].map(m => [m.id, m.status])).toEqual([
			["y1", "processed"],
			["r1", "sent"],
		]);
		store.dispose();
	});

	test("a status read before an activity event does not overwrite it", async () => {
		const client = new FakeClient(boot("offline"));
		const store = await openChat(client);
		const { promise: pendingStatus, resolve: answer } = Promise.withResolvers<CouncilStatus>();
		client.handlers["council.persona.list"] = () => [{ id: "vera", name: "Вера" }];
		client.handlers["council.chat.list"] = () => snapshot.chats;
		client.handlers["council.controls.get"] = () => status("done").controls;
		client.handlers["council.status"] = () => pendingStatus;
		const refreshing = store.refresh();
		client.emit({ topic: "activity", personaId: "vera", activity: "done" });
		answer(status("thinking"));
		await refreshing;
		expect(store.getState().activity.vera?.activity).toBe("done");
		store.dispose();
	});

	test("the chat.send result never replaces a newer event for the same message", async () => {
		const client = new FakeClient(boot("online"));
		const store = await openChat(client);
		const { promise: sendResult, resolve: answer } = Promise.withResolvers<ChatMessage>();
		client.handlers["council.chat.send"] = () => sendResult;
		const sending = store.send("chat-vera", { text: "Ещё?" });
		const mine: ChatMessage = { ...yuri, id: "y2", text: "Ещё?", at: "2026-10-31T09:05:00Z", status: "sent" };
		client.emit({ topic: "chat", message: { ...mine, status: "processed" } });
		answer(mine);
		await sending;
		const list = store.getState().messages["chat-vera"];
		expect(list.find(m => m.id === "y2")?.status).toBe("processed");
		expect(list.some(m => m.id.startsWith("local:"))).toBe(false);
		store.dispose();
	});

	test("reconcile applies a reply and activity no event delivered, and rebuilds the subscription once", async () => {
		const client = new FakeClient(boot("offline"));
		let resyncs = 0;
		client.resync = async () => {
			resyncs++;
		};
		const store = await openChat(client);
		client.emit({ topic: "activity", personaId: "vera", activity: "thinking" });
		// The daemon answered and finished while every event was lost.
		client.handlers["council.chat.history"] = () => [{ ...yuri, status: "processed" }, reply];
		client.handlers["council.status"] = () => status("done");
		expect(await store.reconcile("chat-vera")).toBe(true);
		const s = store.getState();
		expect(s.messages["chat-vera"].map(m => [m.id, m.status])).toEqual([
			["y1", "processed"],
			["r1", "sent"],
		]);
		expect(s.activity.vera?.activity).toBe("done");
		expect(resyncs).toBe(1);
		// Nothing missed now: no further transport rebuild.
		expect(await store.reconcile("chat-vera")).toBe(false);
		expect(resyncs).toBe(1);
		store.dispose();
	});
});
