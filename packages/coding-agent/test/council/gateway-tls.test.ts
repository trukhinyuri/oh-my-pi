import { afterEach, describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import { GatewaySession } from "../../src/council/gateway/client";
import {
	generateEphemeral,
	GatewayProtocolError,
	type HelloFrame,
	randomBytes,
	toB64u,
	transcriptHash,
} from "../../src/council/gateway/protocol";
import { startCouncilGateway } from "../../src/council/gateway/server";
import { freePort, type Harness, startHarness } from "./gateway-helpers";

/**
 * A man in the middle: valid TLS from a CA the phone trusts, and a protocol-correct challenge for any device,
 * signed with its own identity key. Records whether the phone ever sent anything after the challenge.
 */
async function startMitm(caOf: Harness): Promise<{ origin: string; sealedFrames: number; stop(): void }> {
	const port = await freePort();
	const origin = `https://127.0.0.1:${port}`;
	const keys = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
	const signer = await crypto.subtle.importKey(
		"pkcs8",
		keys.privateKey.export({ format: "der", type: "pkcs8" }),
		{ name: "ECDSA", namedCurve: "P-256" },
		false,
		["sign"],
	);
	const serverKey = toB64u(keys.publicKey.export({ format: "der", type: "spki" }));
	const state = { origin, sealedFrames: 0, stop: () => server.stop(true) };
	// The MITM reuses the impostor harness's TLS material, i.e. a chain the client trusts.
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port,
		tls: {
			cert: fs.readFileSync(`${caOf.dir}/root/gateway/leaf.pem`, "utf8") + caOf.caPem,
			key: fs.readFileSync(`${caOf.dir}/keys/gateway/identity-key.pem`, "utf8"),
		},
		fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response("no", { status: 400 })),
		websocket: {
			async message(ws, message) {
				if (typeof message !== "string") {
					state.sealedFrames++;
					return;
				}
				const hello = JSON.parse(message) as HelloFrame;
				const eph = await generateEphemeral();
				const sNonce = toB64u(randomBytes(32));
				const th = await transcriptHash({ origin, hello, sEph: eph.publicRaw, sNonce, serverKey, uv: false });
				const sig = toB64u(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signer, th));
				ws.send(JSON.stringify({ t: "challenge", v: 1, sEph: eph.publicRaw, sNonce, serverKey, uv: false, sig }));
			},
		},
	});
	return state;
}

const harnesses: Harness[] = [];
afterEach(async () => {
	for (const h of harnesses.splice(0)) await h.stop();
});

async function harness(): Promise<Harness> {
	const h = await startHarness();
	harnesses.push(h);
	return h;
}

describe("council gateway TLS and pinning", () => {
	test("a server with any other identity key is rejected by the pinned phone (app-layer pin)", async () => {
		const real = await harness();
		const impostor = await harness();
		const { device, auth } = await real.pair();
		const mitm = await startMitm(impostor);
		try {
			const hijacked = { ...device, endpoints: [{ origin: mitm.origin, kind: "lan" as const }] };
			const error = await GatewaySession.connect({
				device: hijacked,
				origin: mitm.origin,
				authenticator: auth,
				socketFactory: impostor.socketFactory(mitm.origin),
			}).catch(e => e);
			expect(error).toBeInstanceOf(GatewayProtocolError);
			expect((error as GatewayProtocolError).code).toBe("pin_mismatch");
			// Nothing secret-derived left the phone: no sealed auth frame, no biometric prompt.
			expect(mitm.sealedFrames).toBe(0);
			expect(auth.prompts).toBe(1);
		} finally {
			mitm.stop();
		}
	});

	test("TLS verification rejects a certificate from another CA", async () => {
		const a = await harness();
		const b = await harness();
		const ok = await fetch(`${a.origin}/ca.crt`, { tls: { ca: a.caPem } } as RequestInit);
		expect(ok.status).toBe(200);
		const rejected = await fetch(`${b.origin}/ca.crt`, { tls: { ca: a.caPem } } as RequestInit).catch(e => e);
		expect(rejected).toBeInstanceOf(Error);
	});

	test("the leaf key is the pinned identity key and the CA is name-constrained", async () => {
		const h = await harness();
		const response = await fetch(`${h.origin}/ca.crt`, { tls: { ca: h.caPem } } as RequestInit);
		const ca = new crypto.X509Certificate(Buffer.from(await response.arrayBuffer()));
		expect(ca.ca).toBe(true);
		const leaf = new crypto.X509Certificate(fs.readFileSync(`${h.dir}/root/gateway/leaf.pem`));
		expect(leaf.checkIssued(ca)).toBe(true);
		expect(leaf.verify(ca.publicKey)).toBe(true);
		expect(leaf.checkIP("127.0.0.1")).toBe("127.0.0.1");
		const spki = leaf.publicKey.export({ format: "der", type: "spki" });
		expect(crypto.createHash("sha256").update(spki).digest("base64url")).toBe(h.gateway.fingerprint);
		// nameConstraints (2.5.29.30) present and critical.
		const der = ca.raw.toString("hex");
		expect(der).toContain("0603551d1e0101ff");
	});

	test("restarting keeps the identity key, so paired phones keep their pin", async () => {
		const h = await harness();
		const before = h.gateway.fingerprint;
		await h.gateway.close();
		const again = await startCouncilGateway({
			install: "main",
			version: "test",
			paths: { root: `${h.dir}/root`, memoryRoot: `${h.dir}/mem`, keysDir: `${h.dir}/keys`, runtimeDir: h.dir },
			settings: { enabled: true, lan: ["127.0.0.1"], tailnet: [], hostnames: [], port: h.port, push: false },
			backend: h.backend,
		});
		expect(again.fingerprint).toBe(before);
		await again.close();
	});
});
