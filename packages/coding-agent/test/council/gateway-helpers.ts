/**
 * Test doubles for the council gateway: a software WebAuthn authenticator (P-256, UP/UV flags), a recording
 * daemon backend, and a harness that starts a real gateway on 127.0.0.1 with TLS and pairs a phone.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	type GatewaySessionEvents,
	GatewayRpcError,
	GatewaySession,
	type PairedDevice,
	type PhoneAuthenticator,
	pairDevice,
	parsePairingFragment,
	type WebSocketFactory,
} from "../../src/council/gateway/client";
import type { CouncilEvent, CouncilEventTopic } from "../../src/council/ipc-protocol";
import { toB64u, type WebAuthnAssertion, type WebAuthnRegistration } from "../../src/council/gateway/protocol";
import { startCouncilGateway } from "../../src/council/gateway/server";
import type {
	CallAudioLink,
	CouncilGatewayBackend,
	CouncilGatewayHandle,
	GatewayCaller,
	GatewayDesktopEvent,
} from "../../src/council/gateway/types";
import type { Install } from "../../src/council/types";

export class SoftwareAuthenticator implements PhoneAuthenticator {
	readonly keys = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
	readonly credentialId = crypto.randomBytes(16);
	signCount = 0;
	/** Flags for assertions; 0x05 = UP|UV. Tests clear UV to simulate a non-verified gesture. */
	assertionFlags = 0x05;
	prompts = 0;

	constructor(private readonly origin: () => string) {}

	#clientData(type: string, challenge: Uint8Array): Buffer {
		return Buffer.from(
			JSON.stringify({ type, challenge: toB64u(challenge), origin: this.origin(), crossOrigin: false }),
		);
	}

	async register(challenge: Uint8Array<ArrayBuffer>, rpId: string): Promise<WebAuthnRegistration> {
		this.prompts++;
		const idLength = Buffer.alloc(2);
		idLength.writeUInt16BE(this.credentialId.length);
		const authData = Buffer.concat([
			crypto.createHash("sha256").update(rpId).digest(),
			Buffer.from([0x45]),
			Buffer.alloc(4),
			Buffer.alloc(16),
			idLength,
			this.credentialId,
			Buffer.from([0xa0]),
		]);
		return {
			credentialId: toB64u(this.credentialId),
			publicKey: toB64u(this.keys.publicKey.export({ format: "der", type: "spki" })),
			alg: -7,
			authenticatorData: toB64u(authData),
			clientDataJSON: toB64u(this.#clientData("webauthn.create", challenge)),
		};
	}

	async assert(challenge: Uint8Array<ArrayBuffer>, rpId: string, credentialId: string): Promise<WebAuthnAssertion> {
		this.prompts++;
		const counter = Buffer.alloc(4);
		counter.writeUInt32BE(++this.signCount);
		const authData = Buffer.concat([
			crypto.createHash("sha256").update(rpId).digest(),
			Buffer.from([this.assertionFlags]),
			counter,
		]);
		const clientData = this.#clientData("webauthn.get", challenge);
		const signature = crypto.sign(
			"sha256",
			Buffer.concat([authData, crypto.createHash("sha256").update(clientData).digest()]),
			{ key: this.keys.privateKey, dsaEncoding: "der" },
		);
		return {
			credentialId,
			authenticatorData: toB64u(authData),
			clientDataJSON: toB64u(clientData),
			signature: toB64u(signature),
		};
	}
}

export interface RecordedCall {
	method: string;
	params: unknown;
	caller: GatewayCaller;
}

export class FakeBackend implements CouncilGatewayBackend {
	readonly calls: RecordedCall[] = [];
	readonly listeners = new Set<{ topics: CouncilEventTopic[]; onEvent(event: CouncilEvent): void }>();
	readonly mic: Int16Array[] = [];
	speaker: ((pcm: Int16Array) => void) | null = null;
	results: Record<string, (params: unknown) => unknown> = {
		"council.persona.list": () => [{ id: "p1", name: "Ада" }],
		"council.persona.get": params => ({ id: (params as { id: string }).id }),
		"council.controls.get": () => ({ mute: true, deaf: false, blind: false, dnd: false, paused: false }),
	};

	async call(method: string, params: unknown, caller: GatewayCaller): Promise<never> {
		this.calls.push({ method, params, caller });
		const handler = this.results[method];
		return (handler ? handler(params) : { ok: true }) as never;
	}

	subscribe(topics: CouncilEventTopic[], onEvent: (event: CouncilEvent) => void): () => void {
		const entry = { topics, onEvent };
		this.listeners.add(entry);
		return () => this.listeners.delete(entry);
	}

	emit(event: CouncilEvent): void {
		for (const l of this.listeners) if (l.topics.includes(event.topic)) l.onEvent(event);
	}

	attachCallAudio(_callId: string, _caller: GatewayCaller, speaker: (pcm: Int16Array) => void): CallAudioLink {
		this.speaker = speaker;
		return {
			mic: pcm => this.mic.push(pcm.slice()),
			close: () => {
				this.speaker = null;
			},
		};
	}

	callsOf(method: string): RecordedCall[] {
		return this.calls.filter(c => c.method === method);
	}
}

export async function freePort(): Promise<number> {
	const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
	const port = server.port;
	server.stop(true);
	return port;
}

export interface Harness {
	dir: string;
	port: number;
	origin: string;
	caPem: string;
	backend: FakeBackend;
	gateway: CouncilGatewayHandle;
	desktopEvents: GatewayDesktopEvent[];
	pushRequests: Array<{ url: string; init: RequestInit }>;
	socketFactory(origin?: string, ca?: string): WebSocketFactory;
	pair(
		authenticator?: SoftwareAuthenticator,
		name?: string,
	): Promise<{ device: PairedDevice; auth: SoftwareAuthenticator }>;
	connect(device: PairedDevice, auth: SoftwareAuthenticator, events?: GatewaySessionEvents): Promise<GatewaySession>;
	stop(): Promise<void>;
}

export async function startHarness(
	opts: { install?: Install; push?: boolean; autoApprove?: boolean; hostnames?: string[]; embeddedPwa?: boolean } = {},
): Promise<Harness> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "council-gw-"));
	const port = await freePort();
	const origin = `https://127.0.0.1:${port}`;
	const backend = new FakeBackend();
	const pushRequests: Array<{ url: string; init: RequestInit }> = [];
	const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
		pushRequests.push({ url: String(url), init: init ?? {} });
		return new Response(null, { status: 201 });
	}) as typeof fetch;
	const gateway = await startCouncilGateway({
		install: opts.install ?? "main",
		version: "test",
		paths: {
			root: path.join(dir, "root"),
			memoryRoot: path.join(dir, "mem"),
			keysDir: path.join(dir, "keys"),
			runtimeDir: dir,
		},
		settings: {
			enabled: true,
			lan: ["127.0.0.1"],
			tailnet: [],
			hostnames: opts.hostnames ?? [],
			port,
			push: opts.push ?? true,
		},
		backend,
		staticDir: opts.embeddedPwa ? undefined : path.join(dir, "static"),
		fetch: fakeFetch,
		secrets: {
			scan: text =>
				/AKIA[0-9A-Z]{16}/.test(text)
					? {
							hit: true,
							text: text.replace(/AKIA[0-9A-Z]{16}/g, "[REDACTED]"),
							findings: [{ rule: "aws", start: 0, end: 0 }],
						}
					: { hit: false, text, findings: [] },
		},
	});
	const caPem = fs.readFileSync(path.join(dir, "root", "gateway", "ca.pem"), "utf8");
	const desktopEvents: GatewayDesktopEvent[] = [];
	gateway.onDesktopEvent(event => {
		desktopEvents.push(event);
		if (event.kind === "pair_request" && opts.autoApprove !== false) {
			void gateway.ipc["council.gateway.pair.confirm"]({ pairingId: event.pairingId, approve: true });
		}
	});
	const socketFactory =
		(wsOrigin = origin, ca = caPem): WebSocketFactory =>
		url =>
			new WebSocket(url, { headers: { Origin: wsOrigin }, tls: { ca } } as unknown as string[]);
	const harness: Harness = {
		dir,
		port,
		origin,
		caPem,
		backend,
		gateway,
		desktopEvents,
		pushRequests,
		socketFactory,
		async pair(authenticator = new SoftwareAuthenticator(() => origin), name = "Fairphone 6") {
			const ticket = await gateway.ipc["council.gateway.pair.begin"]({});
			const link = parsePairingFragment(new URL(ticket.url).hash)!;
			const device = await pairDevice({
				origin,
				link,
				deviceName: name,
				authenticator,
				progress: { onSas() {} },
				socketFactory: socketFactory(),
			});
			return { device, auth: authenticator };
		},
		connect(device, auth, events) {
			return GatewaySession.connect({ device, origin, authenticator: auth, events, socketFactory: socketFactory() });
		},
		async stop() {
			await gateway.close();
			fs.rmSync(dir, { recursive: true, force: true });
		},
	};
	return harness;
}

/** Awaits a call that must be rejected by the gateway and returns the typed RPC error. */
export async function rpcError(pending: Promise<unknown>): Promise<GatewayRpcError> {
	try {
		await pending;
	} catch (error) {
		if (error instanceof GatewayRpcError) return error;
		throw error;
	}
	throw new Error("expected the gateway to reject the call");
}
