import { afterEach, describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isAllowedPushEndpoint, VapidPusher } from "../../src/council/gateway/push";
import type { ChatMessage } from "../../src/council/types";
import { type Harness, rpcError, startHarness } from "./gateway-helpers";

let h: Harness | undefined;
afterEach(async () => {
	await h?.stop();
	h = undefined;
});

const SUBSCRIPTION = {
	endpoint: "https://fcm.googleapis.com/fcm/send/abc123",
	keys: {
		p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
		auth: "tBHItJI5svbpez7KI4CCXg",
	},
};

describe("council gateway push", () => {
	test("a push carries no payload and a valid VAPID signature", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "council-vapid-"));
		const requests: Array<{ url: string; init: RequestInit }> = [];
		const pusher = new VapidPusher(dir, (async (url: string | URL | Request, init?: RequestInit) => {
			requests.push({ url: String(url), init: init ?? {} });
			return new Response(null, { status: 201 });
		}) as typeof fetch);
		expect(await pusher.send(SUBSCRIPTION)).toBe("sent");
		const [request] = requests;
		expect(request?.url).toBe(SUBSCRIPTION.endpoint);
		expect(request?.init.body).toBeUndefined();
		const headers = request!.init.headers as Record<string, string>;
		expect(headers["Content-Length"]).toBe("0");
		expect(headers["Content-Encoding"]).toBeUndefined();
		const match = /^vapid t=([^,]+), k=(.+)$/.exec(headers.Authorization!)!;
		const [header, claims, signature] = match[1]!.split(".");
		expect(JSON.parse(Buffer.from(claims!, "base64url").toString())).toMatchObject({
			aud: "https://fcm.googleapis.com",
		});
		const raw = Buffer.from(match[2]!, "base64url");
		const key = crypto.createPublicKey({
			key: {
				kty: "EC",
				crv: "P-256",
				x: raw.subarray(1, 33).toString("base64url"),
				y: raw.subarray(33).toString("base64url"),
			},
			format: "jwk",
		});
		expect(
			crypto.verify(
				"sha256",
				Buffer.from(`${header}.${claims}`),
				{ key, dsaEncoding: "ieee-p1363" },
				Buffer.from(signature!, "base64url"),
			),
		).toBe(true);
		fs.rmSync(dir, { recursive: true, force: true });
	});

	test("only known push services are reachable (no SSRF through a phone-supplied endpoint)", () => {
		expect(isAllowedPushEndpoint("https://fcm.googleapis.com/fcm/send/x")).toBe(true);
		expect(isAllowedPushEndpoint("https://updates.push.services.mozilla.com/wpush/v2/x")).toBe(true);
		expect(isAllowedPushEndpoint("http://fcm.googleapis.com/x")).toBe(false);
		expect(isAllowedPushEndpoint("https://fcm.googleapis.com:8443/x")).toBe(false);
		expect(isAllowedPushEndpoint("https://192.168.1.1/admin")).toBe(false);
		expect(isAllowedPushEndpoint("https://fcm.googleapis.com.evil.example/x")).toBe(false);
	});

	test("a new persona message pushes a content-free notification to an offline phone", async () => {
		h = await startHarness();
		const { device, auth } = await h.pair();
		const session = await h.connect(device, auth);
		await session.request({ t: "push_subscribe", subscription: SUBSCRIPTION } as never);
		const bad = await rpcError(
			session.request({
				t: "push_subscribe",
				subscription: { ...SUBSCRIPTION, endpoint: "https://10.0.0.1/x" },
			} as never),
		);
		expect(bad.code).toBe(-32602);
		session.close();
		await session.closed;
		const secretText = "Совещание с Мэттом перенесено, код 4711";
		const message: ChatMessage = {
			id: "m",
			chatId: "c",
			author: { type: "persona", personaId: "p1" },
			at: new Date().toISOString(),
			text: secretText,
			status: "sent",
			reactions: {},
			aiGenerated: true,
		};
		h.backend.emit({ topic: "chat", message });
		await h.gateway.notify();
		expect(h.pushRequests).toHaveLength(1);
		const serialized = JSON.stringify(h.pushRequests[0]);
		expect(serialized).not.toContain("Совещание");
		expect(serialized).not.toContain("4711");
		expect(serialized).not.toContain("p1");
		expect(h.pushRequests[0]!.init.body).toBeUndefined();
	});

	test("under install=local push is off (cloud path) and the phone gets no VAPID key", async () => {
		h = await startHarness({ install: "local" });
		const { device, auth } = await h.pair();
		const session = await h.connect(device, auth);
		expect(session.ready.vapidPublicKey).toBeNull();
		expect(h.gateway.status().push).toBe(false);
		const error = await rpcError(session.request({ t: "push_subscribe", subscription: SUBSCRIPTION } as never));
		expect(error.code).toBe(-32003);
		await h.gateway.notify();
		expect(h.pushRequests).toEqual([]);
		session.close();
	});
});
