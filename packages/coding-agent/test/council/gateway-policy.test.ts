import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { GatewaySession } from "../../src/council/gateway/client";
import { PHONE_EVENT_TOPICS, PHONE_METHOD_RULES } from "../../src/council/gateway/policy";
import { COUNCIL_DESKTOP_ONLY_METHODS, type CouncilEvent } from "../../src/council/ipc-protocol";
import type { ChatMessage, MemoryItem } from "../../src/council/types";
import { type Harness, rpcError, startHarness } from "./gateway-helpers";

let h: Harness;
let session: GatewaySession;
afterEach(async () => {
	session?.close();
	await h?.stop();
});

async function setup(onEvent?: (event: CouncilEvent) => void): Promise<void> {
	h = await startHarness();
	const paired = await h.pair();
	session = await h.connect(paired.device, paired.auth, { onEvent: (_id, event) => onEvent?.(event as CouncilEvent) });
}

function message(patch: Partial<ChatMessage>): ChatMessage {
	return {
		id: "m1",
		chatId: "c1",
		author: { type: "persona", personaId: "p1" },
		at: new Date().toISOString(),
		text: "hello",
		status: "sent",
		reactions: {},
		aiGenerated: true,
		...patch,
	};
}

describe("council gateway phone policy", () => {
	test("relax_privacy and consent are rejected from the phone even with a valid biometric proof", async () => {
		await setup();
		for (const [method, params] of [
			["council.live.switch", { install: "local" }],
			["council.consent.record", { record: { personaId: "p1" } }],
			["council.consent.revoke", { id: "c1" }],
		] as const) {
			const proof = await session.mintPresence(method, params);
			const error = await rpcError(session.call(method, params, proof));
			expect(error.code).toBe(-32003);
		}
		expect(h.backend.calls.filter(c => c.method !== "council.persona.list")).toEqual([]);
	});

	test("relaxing a control is relax_privacy and denied; tightening is allowed", async () => {
		await setup();
		// FakeBackend reports mute=true.
		const relax = await rpcError(session.call("council.controls.set", { controls: { mute: false } }));
		expect(relax.code).toBe(-32003);
		await session.call("council.controls.set", { controls: { deaf: true } });
		expect(h.backend.callsOf("council.controls.set")).toHaveLength(1);
	});

	test("desktop-only and perception methods are denied", async () => {
		await setup();
		for (const method of [
			"council.privacy.captured",
			"council.session.list",
			"council.session.preview",
			"council.consent.list",
			"council.gateway.devices",
			"council.gateway.pair.begin",
			"council.memory.export",
			"council.settings.get",
		]) {
			const error = await rpcError(session.call(method, {}));
			expect(error.code === -32003 || error.code === -32004).toBe(true);
			expect(h.backend.callsOf(method)).toEqual([]);
		}
		expect((await rpcError(session.call("council.not.a.method", {}))).code).toBe(-32601);
	});

	test("every contract desktop-only method is denied by the phone rules", () => {
		for (const method of Object.keys(COUNCIL_DESKTOP_ONLY_METHODS) as Array<keyof typeof PHONE_METHOD_RULES>) {
			expect(PHONE_METHOD_RULES[method]).not.toBe("allow");
		}
		expect(PHONE_EVENT_TOPICS.perception_indicator).toBe(false);
	});

	test("chat.send accepts only files this device uploaded", async () => {
		await setup();
		const foreign = await rpcError(
			session.call("council.chat.send", {
				chatId: "c",
				text: "x",
				clientMessageId: "a",
				voiceNotePath: "/etc/passwd",
			}),
		);
		expect(foreign.code).toBe(-32003);
		const traversal = await rpcError(
			session.call("council.chat.send", {
				chatId: "c",
				text: "x",
				clientMessageId: "b",
				attachments: [{ path: `${h.dir}/root/gateway/uploads/../devices.json`, mime: "text/plain", name: "d" }],
			}),
		);
		expect(traversal.code).toBe(-32003);
		const upload = await session.request<{ path: string }>({
			t: "upload",
			name: "note.webm",
			mime: "audio/webm",
			data: Buffer.from("voice").toString("base64url"),
			final: true,
		} as never);
		expect(fs.readFileSync(upload.path, "utf8")).toBe("voice");
		expect(path.dirname(upload.path)).toEndWith(session.ready.deviceId);
		await session.call("council.chat.send", {
			chatId: "c",
			text: "x",
			clientMessageId: "c",
			voiceNotePath: upload.path,
		});
		expect(h.backend.callsOf("council.chat.send")).toHaveLength(1);
	});
});

describe("council gateway data residency", () => {
	test("perception topics are never forwarded", async () => {
		const events: CouncilEvent[] = [];
		const sentinel = Promise.withResolvers<void>();
		await setup(event => {
			events.push(event);
			if (event.topic === "chat") sentinel.resolve();
		});
		const sub = await session.request<{ topics: string[] }>({
			t: "subscribe",
			topics: ["perception_indicator", "gateway", "chat"],
		} as never);
		expect(sub.topics).toEqual(["chat"]);
		h.backend.emit({ topic: "perception_indicator", screen: true, mic: true });
		h.backend.emit({ topic: "gateway", kind: "pair_request", pairingId: "x", deviceName: "d", sas: "123456" });
		h.backend.emit({ topic: "chat", message: message({}) });
		await sentinel.promise;
		expect(events.map(e => e.topic)).toEqual(["chat"]);
	});

	test("desktop_only, screen-derived and secret-bearing content is withheld from the phone", async () => {
		const events: CouncilEvent[] = [];
		const done = Promise.withResolvers<void>();
		await setup(event => {
			events.push(event);
			if (events.length === 4) done.resolve();
		});
		await session.request({ t: "subscribe", topics: ["chat", "activity"] } as never);
		h.backend.emit({
			topic: "chat",
			message: message({ id: "a", text: "Slack thread says X", residency: "desktop_only" }),
		});
		h.backend.emit({
			topic: "chat",
			message: message({
				id: "b",
				cards: [
					{
						type: "evidence",
						id: "e",
						items: [
							{
								id: "1",
								text: "screen text",
								source: "screen",
								kind: "observed_screen_thirdparty",
								tag: "O",
								queryId: "q",
								authoredBy: "third_party",
							},
							{
								id: "2",
								text: "tool output",
								source: "py",
								kind: "tool_result",
								tag: "O",
								queryId: "q",
								authoredBy: "third_party",
							},
						],
					},
				],
				attachments: [{ path: "/home/u/secret.pdf", mime: "application/pdf", name: "secret.pdf" }],
			}),
		});
		const awsKey = ["AKIA", "Q3EGRCF7TVWX2NLM"].join("");
		h.backend.emit({ topic: "chat", message: message({ id: "c", text: `key ${awsKey} leaked` }) });
		h.backend.emit({ topic: "activity", personaId: "p1", activity: "working", detail: "reading Jira GSR-1" });
		await done.promise;
		const [a, b, c, activity] = events as [
			Extract<CouncilEvent, { topic: "chat" }>,
			Extract<CouncilEvent, { topic: "chat" }>,
			Extract<CouncilEvent, { topic: "chat" }>,
			Extract<CouncilEvent, { topic: "activity" }>,
		];
		expect(a.message.text).not.toContain("Slack");
		const evidence = b.message.cards?.[0];
		expect(evidence?.type === "evidence" ? evidence.items.map(i => i.id) : []).toEqual(["2"]);
		expect(b.message.attachments).toBeUndefined();
		expect(c.message.text).not.toContain("AKIA");
		expect(activity.detail).toBeUndefined();
	});

	test("memory viewer never shows observed screen or ambient mic items", async () => {
		await setup();
		const item = (id: string, kind: MemoryItem["kind"]): MemoryItem => ({
			id,
			personaId: "p1",
			partition: "knowledge",
			text: `item ${id}`,
			source: "s",
			kind,
			recordedAt: "2026-10-31T00:00:00Z",
			validFrom: "2026-10-31T00:00:00Z",
			legalBasis: "consent",
			signature: "sig",
			authoredBy: "third_party",
		});
		h.backend.results["council.memory.query"] = () => [
			item("screen", "observed_screen"),
			item("mic", "observed_audio"),
			item("tool", "tool_result"),
		];
		const result = await session.call<MemoryItem[]>("council.memory.query", { personaId: "p1", query: "x" });
		expect(result.map(i => i.id)).toEqual(["tool"]);
	});
});
