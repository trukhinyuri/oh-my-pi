import { afterEach, describe, expect, test } from "bun:test";
import { GatewayClosedError, pairDevice, parsePairingFragment } from "../../src/council/gateway/client";
import { type Harness, SoftwareAuthenticator, startHarness } from "./gateway-helpers";

let h: Harness;
afterEach(async () => {
	await h?.stop();
});

describe("council gateway pairing", () => {
	test("QR pairing pins the server key, needs desktop confirmation and yields a working session", async () => {
		h = await startHarness();
		const { device, auth } = await h.pair();
		const request = h.desktopEvents.find(e => e.kind === "pair_request");
		expect(request).toMatchObject({ kind: "pair_request", deviceName: "Fairphone 6" });
		expect(request && "sas" in request ? request.sas : "").toMatch(/^\d{6}$/);
		expect(h.desktopEvents.some(e => e.kind === "paired" && e.deviceId === device.deviceId)).toBe(true);
		expect(device.fingerprint).toBe(h.gateway.fingerprint);

		const session = await h.connect(device, auth);
		expect(session.ready.deviceId).toBe(device.deviceId);
		expect(Object.keys(session.ready.cacheKeys).sort()).toEqual(["_global", "p1"]);
		const status = await session.call("council.status", {});
		expect(status).toEqual({ ok: true });
		const recorded = h.backend.callsOf("council.status")[0]!;
		expect(recorded.caller).toEqual({
			kind: "phone",
			deviceId: device.deviceId,
			deviceName: "Fairphone 6",
			presence: null,
		});
		session.close();
	});

	test("both sides display the same SAS", async () => {
		h = await startHarness();
		let phoneSas = "";
		const ticket = await h.gateway.ipc["council.gateway.pair.begin"]({});
		await pairDevice({
			origin: h.origin,
			link: parsePairingFragment(new URL(ticket.url).hash)!,
			deviceName: "phone",
			authenticator: new SoftwareAuthenticator(() => h.origin),
			progress: { onSas: sas => (phoneSas = sas) },
			socketFactory: h.socketFactory(),
		});
		const request = h.desktopEvents.find(e => e.kind === "pair_request");
		expect(request && "sas" in request ? request.sas : "").toBe(phoneSas);
	});

	test("wrong pairing secret is rejected and the pairing is single-use", async () => {
		h = await startHarness();
		const ticket = await h.gateway.ipc["council.gateway.pair.begin"]({});
		const link = parsePairingFragment(new URL(ticket.url).hash)!;
		const forged = { ...link, secret: "A".repeat(43) };
		await expect(
			pairDevice({
				origin: h.origin,
				link: forged,
				deviceName: "attacker",
				authenticator: new SoftwareAuthenticator(() => h.origin),
				progress: { onSas() {} },
				socketFactory: h.socketFactory(),
			}),
		).rejects.toBeInstanceOf(GatewayClosedError);
		expect(h.desktopEvents.some(e => e.kind === "pair_request")).toBe(false);

		await pairDevice({
			origin: h.origin,
			link,
			deviceName: "phone",
			authenticator: new SoftwareAuthenticator(() => h.origin),
			progress: { onSas() {} },
			socketFactory: h.socketFactory(),
		});
		await expect(
			pairDevice({
				origin: h.origin,
				link,
				deviceName: "replay",
				authenticator: new SoftwareAuthenticator(() => h.origin),
				progress: { onSas() {} },
				socketFactory: h.socketFactory(),
			}),
		).rejects.toBeInstanceOf(GatewayClosedError);
	});

	test("desktop rejection does not create a device", async () => {
		h = await startHarness({ autoApprove: false });
		const ticket = await h.gateway.ipc["council.gateway.pair.begin"]({});
		const off = h.gateway.onDesktopEvent(event => {
			if (event.kind === "pair_request") {
				void h.gateway.ipc["council.gateway.pair.confirm"]({ pairingId: event.pairingId, approve: false });
			}
		});
		await expect(
			pairDevice({
				origin: h.origin,
				link: parsePairingFragment(new URL(ticket.url).hash)!,
				deviceName: "phone",
				authenticator: new SoftwareAuthenticator(() => h.origin),
				progress: { onSas() {} },
				socketFactory: h.socketFactory(),
			}),
		).rejects.toThrow();
		off();
		expect(await h.gateway.ipc["council.gateway.devices"]({})).toEqual([]);
	});

	test("pairing link data is in the fragment only and carries the pinned fingerprint", async () => {
		h = await startHarness();
		const ticket = await h.gateway.ipc["council.gateway.pair.begin"]({});
		const url = new URL(ticket.url);
		expect(url.search).toBe("");
		expect(url.origin).toBe(h.origin);
		expect(parsePairingFragment(url.hash)?.fingerprint).toBe(h.gateway.fingerprint);
		expect(ticket.qrSvg.startsWith("<svg")).toBe(true);
		// A query-string variant is not a pairing link.
		expect(parsePairingFragment(`?gateway=wss://evil.example${url.hash}`)).toBeNull();
	});
});
