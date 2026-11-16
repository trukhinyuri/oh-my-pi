import { afterEach, describe, expect, test } from "bun:test";
import { GatewayClosedError } from "../../src/council/gateway/client";
import { type Harness, rpcError, startHarness } from "./gateway-helpers";

let h: Harness;
afterEach(async () => {
	await h?.stop();
});

describe("council gateway device authentication", () => {
	test("an unpaired device is rejected", async () => {
		h = await startHarness();
		const { device, auth } = await h.pair();
		const stranger = { ...device, deviceId: crypto.randomUUID() };
		const error = await h.connect(stranger, auth).catch(e => e);
		expect(error).toBeInstanceOf(GatewayClosedError);
		expect((error as GatewayClosedError).code).toBe(4401);
		expect(h.backend.calls).toEqual([]);
	});

	test("a paired id with a foreign device key or token is rejected", async () => {
		h = await startHarness();
		const { device, auth } = await h.pair();
		const otherKey = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, [
			"sign",
			"verify",
		])) as CryptoKeyPair;
		const wrongKey = await h.connect({ ...device, deviceKey: otherKey }, auth).catch(e => e);
		expect((wrongKey as GatewayClosedError).code).toBe(4401);
		const wrongToken = await h.connect({ ...device, token: "x".repeat(43) }, auth).catch(e => e);
		expect((wrongToken as GatewayClosedError).code).toBe(4401);
	});

	test("unlock requires a user-verified biometric; without UV the session is refused", async () => {
		h = await startHarness();
		const { device, auth } = await h.pair();
		// The device was just paired, so its first session must unlock with UV.
		auth.assertionFlags = 0x01; // user present, NOT verified
		const error = await h.connect(device, auth).catch(e => e);
		expect((error as GatewayClosedError).code).toBe(4401);
		auth.assertionFlags = 0x05;
		const session = await h.connect(device, auth);
		expect(session.ready.unlockedUntil).toBeGreaterThan(Date.now());
		session.close();
	});

	test("a revoked device is rejected and its live session is closed", async () => {
		h = await startHarness();
		const { device, auth } = await h.pair();
		let revokedFrame = false;
		const session = await h.connect(device, auth, { onRevoked: () => (revokedFrame = true) });
		const closed = session.closed;
		expect(await h.gateway.ipc["council.gateway.revoke"]({ deviceId: device.deviceId })).toEqual({ ok: true });
		const close = await closed;
		expect(close.code === 4403 || revokedFrame).toBe(true);
		const again = await h.connect(device, auth).catch(e => e);
		expect(again).toBeInstanceOf(GatewayClosedError);
		expect((again as GatewayClosedError).code).toBe(4401);
		const listed = await h.gateway.ipc["council.gateway.devices"]({});
		expect(listed[0]?.revokedAt).toBeString();
		expect(h.desktopEvents.some(e => e.kind === "device_revoked" && e.deviceId === device.deviceId)).toBe(true);
	});

	test("caller identity comes from the authenticated device, never from params", async () => {
		h = await startHarness();
		const { device, auth } = await h.pair();
		const session = await h.connect(device, auth);
		for (const field of ["author", "sender", "deviceId", "channel"]) {
			const error = await rpcError(
				session.call("council.chat.send", { chatId: "c", text: "hi", clientMessageId: "m", [field]: "desktop" }),
			);
			expect(error.code).toBe(-32003);
		}
		await session.call("council.chat.send", { chatId: "c", text: "hi", clientMessageId: "m1" });
		const sent = h.backend.callsOf("council.chat.send");
		expect(sent).toHaveLength(1);
		expect(sent[0]!.caller.deviceId).toBe(device.deviceId);
		expect(sent[0]!.caller.presence).toBeNull();
		session.close();
	});

	test("persona consent revoke crypto-shreds the phone cache key", async () => {
		h = await startHarness();
		const { device, auth } = await h.pair();
		const revoked = Promise.withResolvers<string[]>();
		const session = await h.connect(device, auth, { onCacheRevoked: revoked.resolve });
		const oldKey = session.ready.cacheKeys.p1;
		expect(oldKey).toBeString();
		h.gateway.revokePersonaKeys("p1");
		expect(await revoked.promise).toEqual(["p1"]);
		session.close();
		// Within the unlock window no biometric is needed; the persona key is fresh, the old one is gone for good.
		const after = await h.connect(device, auth);
		expect(after.ready.cacheKeys.p1).toBeString();
		expect(after.ready.cacheKeys.p1).not.toBe(oldKey);
		expect(after.ready.cacheKeys._global).toBe(session.ready.cacheKeys._global);
		after.close();
	});
});
