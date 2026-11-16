import { afterEach, describe, expect, test } from "bun:test";
import type { GatewaySession } from "../../src/council/gateway/client";
import type { PhonePresenceProof } from "../../src/council/gateway/protocol";
import { canonicalJson } from "../../src/council/ipc-protocol";
import { type Harness, rpcError, type SoftwareAuthenticator, startHarness } from "./gateway-helpers";

let h: Harness;
let session: GatewaySession;
let auth: SoftwareAuthenticator;
afterEach(async () => {
	session?.close();
	await h?.stop();
});

async function setup(): Promise<void> {
	h = await startHarness();
	const paired = await h.pair();
	auth = paired.auth;
	session = await h.connect(paired.device, auth);
}

const PARAMS = { chatId: "chat-1" };

describe("council gateway phone presence proofs", () => {
	test("presence-tier methods need a proof", async () => {
		await setup();
		const error = await rpcError(session.call("council.call.start", PARAMS));
		expect(error.code).toBe(-32004);
		expect(h.backend.callsOf("council.call.start")).toEqual([]);
	});

	test("a fresh biometric proof bound to method and params is accepted once", async () => {
		await setup();
		const proof = await session.mintPresence("council.call.start", PARAMS);
		await session.call("council.call.start", PARAMS, proof);
		const [call] = h.backend.callsOf("council.call.start");
		expect(call?.caller.presence?.proofId).toBe(proof.id);
		// Replay of the same proof (same method + params) is rejected.
		const replay = await rpcError(session.call("council.call.start", PARAMS, proof));
		expect(replay.code).toBe(-32004);
		expect(replay.message).toContain("already used");
		expect(h.backend.callsOf("council.call.start")).toHaveLength(1);
	});

	test("a stale proof (> 30 s) is rejected", async () => {
		await setup();
		const realNow = Date.now;
		Date.now = () => realNow() - 31_000;
		let proof: PhonePresenceProof;
		try {
			proof = await session.mintPresence("council.call.start", PARAMS);
		} finally {
			Date.now = realNow;
		}
		const error = await rpcError(session.call("council.call.start", PARAMS, proof));
		expect(error.code).toBe(-32004);
		expect(error.message).toContain("stale");
	});

	test("a proof for other params or another method is rejected", async () => {
		await setup();
		const proof = await session.mintPresence("council.call.start", PARAMS);
		const otherParams = await rpcError(session.call("council.call.start", { chatId: "chat-2" }, proof));
		expect(otherParams.code).toBe(-32004);
		const proof2 = await session.mintPresence("council.call.start", PARAMS);
		const otherMethod = await rpcError(session.call("council.watch.confirm", { id: "w", active: true }, proof2));
		expect(otherMethod.code).toBe(-32004);
		expect(h.backend.calls.filter(c => c.method !== "council.persona.list")).toEqual([]);
	});

	test("canonical params: key order does not matter, values do", async () => {
		await setup();
		const params = { callId: "c1", personaId: "p1" };
		const proof = await session.mintPresence("council.call.invite", params);
		const reordered = JSON.parse(canonicalJson({ personaId: "p1", callId: "c1" }));
		await session.call("council.call.invite", reordered, proof);
		expect(h.backend.callsOf("council.call.invite")).toHaveLength(1);
	});

	test("a proof without user verification (no biometric) is rejected", async () => {
		await setup();
		auth.assertionFlags = 0x01;
		const proof = await session.mintPresence("council.call.start", PARAMS);
		const error = await rpcError(session.call("council.call.start", PARAMS, proof));
		expect(error.code).toBe(-32004);
		expect(error.message).toContain("user verification");
	});

	test("a proof signed by another device key is rejected", async () => {
		await setup();
		const proof = await session.mintPresence("council.call.start", PARAMS);
		const forged = { ...proof, deviceSig: proof.deviceSig.replace(/^./, c => (c === "A" ? "B" : "A")) };
		const error = await rpcError(session.call("council.call.start", PARAMS, forged));
		expect(error.code).toBe(-32004);
	});
});
