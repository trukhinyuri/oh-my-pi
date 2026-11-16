import { afterEach, describe, expect, test } from "bun:test";
import { CouncilError } from "@oh-my-pi/omp-desktop/src/council/client";
import type { ConnectionState } from "@oh-my-pi/omp-desktop/src/council/client";
import type { CouncilEvent } from "@oh-my-pi/pi-coding-agent/council/ipc-protocol";
import type { ChatMessage } from "@oh-my-pi/pi-coding-agent/council/types";
import { type Harness, startHarness } from "../../coding-agent/test/council/gateway-helpers";
import { CacheVault } from "../src/cache-vault";
import { CACHE_STORE } from "../src/idb";
import { MobileCouncilClient } from "../src/mobile-client";
import { MemoryKeyValueStore } from "./memory-store";

let h: Harness | undefined;
let client: MobileCouncilClient | undefined;
afterEach(async () => {
	client?.close();
	await h?.stop();
	h = undefined;
	client = undefined;
});

const chatMessage = (text: string): ChatMessage => ({
	id: crypto.randomUUID(),
	chatId: "c1",
	author: { type: "persona", personaId: "p1" },
	at: new Date().toISOString(),
	text,
	status: "sent",
	reactions: {},
	aiGenerated: true,
});

async function setup(db = new MemoryKeyValueStore()) {
	h = await startHarness();
	const { device, auth } = await h.pair();
	h.backend.results["council.chat.list"] = () => [
		{
			id: "c1",
			kind: "direct",
			personaIds: ["p1"],
			title: "Ада",
			pinned: false,
			muted: false,
			unread: 0,
			needsAttention: false,
		},
	];
	h.backend.results["council.chat.history"] = () => [chatMessage("история")];
	h.backend.results["council.chat.send"] = params => ({
		...chatMessage((params as { text: string }).text),
		author: { type: "yuri" },
	});
	const vault = new CacheVault(db);
	client = new MobileCouncilClient({ device, authenticator: auth, vault, socketFactory: h.socketFactory() });
	return { device, auth, db, vault };
}

describe("MobileCouncilClient over the gateway", () => {
	test("bootstrap connects, unlocks and calls through the phone policy", async () => {
		await setup();
		const boot = await client!.bootstrap();
		expect(boot.connection.status).toBe("online");
		expect(client!.platform.kind).toBe("mobile");
		await client!.call("council.chat.list", {});
		const history = await client!.call("council.chat.history", { chatId: "c1", limit: 50 });
		expect(history[0]?.text).toBe("история");
		const denied = await client!.call("council.privacy.captured", {}).catch(e => e);
		expect(denied).toBeInstanceOf(CouncilError);
		expect((denied as CouncilError).kind).toBe("denied");
	});

	test("presence calls mint a biometric proof; relax_privacy is refused", async () => {
		await setup();
		await client!.bootstrap();
		h!.backend.results["council.watch.confirm"] = () => ({ id: "w1" });
		await client!.presence("council.watch.confirm", { id: "w1", active: true });
		expect(h!.backend.callsOf("council.watch.confirm")[0]?.caller.presence).not.toBeNull();
		const relax = await client!.presence("council.controls.set", { controls: { mute: false } }).catch(e => e);
		expect((relax as CouncilError).kind).toBe("denied");
	});

	test("events arrive filtered and the cache holds only ciphertext", async () => {
		const { db } = await setup();
		await client!.bootstrap();
		await client!.call("council.chat.list", {});
		const received = Promise.withResolvers<CouncilEvent>();
		client!.subscribe(event => received.resolve(event));
		h!.backend.emit({ topic: "perception_indicator", screen: true, mic: false });
		h!.backend.emit({ topic: "chat", message: chatMessage("новое сообщение") });
		const event = await received.promise;
		expect(event.topic).toBe("chat");
		await client!.call("council.chat.history", { chatId: "c1", limit: 50 });
		await client!.flushCache();
		expect(await db.keys(CACHE_STORE)).toContain("messages:c1");
		const raw = JSON.stringify([...db.stores.get(CACHE_STORE)!.values()]);
		expect(raw).not.toContain("история");
		expect(raw).not.toContain("Ада");
	});

	test("revoking the device wipes the phone cache and reports unauthorized", async () => {
		const { device, db } = await setup();
		await client!.bootstrap();
		await client!.call("council.chat.list", {});
		const state = Promise.withResolvers<ConnectionState>();
		client!.onConnection(s => {
			if (s.status === "unauthorized") state.resolve(s);
		});
		await h!.gateway.ipc["council.gateway.revoke"]({ deviceId: device.deviceId });
		expect((await state.promise).status).toBe("unauthorized");
		expect(await db.keys(CACHE_STORE)).toEqual([]);
	});

	test("chat.send goes out as plain chat with the device as sender", async () => {
		await setup();
		await client!.bootstrap();
		const sent = await client!.call(
			"council.chat.send",
			{ chatId: "c1", text: "привет", clientMessageId: "m1" },
			{ attachPresence: true },
		);
		expect(sent.text).toBe("привет");
		const [call] = h!.backend.callsOf("council.chat.send");
		expect(call?.caller.presence).toBeNull();
		expect(call?.params).toEqual({ chatId: "c1", text: "привет", clientMessageId: "m1" });
	});
});
