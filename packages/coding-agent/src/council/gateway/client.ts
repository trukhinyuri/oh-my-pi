/**
 * Phone-side gateway connection (used by the Android PWA; also drives the gateway in tests). Pure WebCrypto +
 * WebSocket. The endpoint is always one of the origins stored at pairing time — never a URL from a link or query
 * parameter (CVE-2026-25253 lesson); changing it requires an explicit user confirmation in the app.
 */
import { canonicalJson } from "../ipc-protocol";
import {
	type AuthFrame,
	type ChallengeFrame,
	type ClientRequest,
	deriveSessionKeys,
	ecdsaSign,
	FRAME_JSON,
	FRAME_MIC_OPUS,
	FRAME_SPEAKER_OPUS,
	fromB64u,
	GATEWAY_WS_PATH,
	type GatewayEndpoint,
	GatewayProtocolError,
	generateEphemeral,
	type HelloFrame,
	hmacSha256,
	type PairFrame,
	type PhonePresenceProof,
	pairingMacInput,
	presenceChallenge,
	type ReadyFrame,
	randomBytes,
	SealedChannel,
	type ServerMessage,
	sha256,
	toB64u,
	utf8,
	verifyServerChallenge,
	type WebAuthnAssertion,
	type WebAuthnRegistration,
} from "./protocol";

/** Platform authenticator access; the browser implementation wraps navigator.credentials with UV required. */
export interface PhoneAuthenticator {
	register(challenge: Uint8Array<ArrayBuffer>, rpId: string, userName: string): Promise<WebAuthnRegistration>;
	assert(challenge: Uint8Array<ArrayBuffer>, rpId: string, credentialId: string): Promise<WebAuthnAssertion>;
}

/** Everything the phone persists after pairing (IndexedDB in the PWA). The device key is non-extractable. */
export interface PairedDevice {
	deviceId: string;
	deviceName: string;
	/** ECDSA P-256 key pair; private key non-extractable. */
	deviceKey: CryptoKeyPair;
	token: string;
	/** Pinned server identity fingerprint from the QR code. */
	fingerprint: string;
	credentialId: string;
	/** Confirmed endpoints, primary first. */
	endpoints: GatewayEndpoint[];
}

/** Parsed `#pair=` fragment of the QR URL. */
export interface PairingLink {
	pairingId: string;
	secret: string;
	fingerprint: string;
	deviceName?: string;
}

/** Parses only the URL fragment; the page origin is the endpoint, nothing in the link can redirect the connection. */
export function parsePairingFragment(hash: string): PairingLink | null {
	const match = /^#pair=([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})(?:\.([^.]*))?$/.exec(hash);
	if (!match) return null;
	return {
		pairingId: match[1]!,
		secret: match[2]!,
		fingerprint: match[3]!,
		deviceName: match[4] ? decodeURIComponent(match[4]) : undefined,
	};
}

export class GatewayRpcError extends Error {
	constructor(
		readonly code: number,
		message: string,
	) {
		super(message);
		this.name = "GatewayRpcError";
	}
}

export class GatewayClosedError extends Error {
	constructor(
		readonly code: number,
		readonly reason: string,
	) {
		super(`gateway connection closed (${code}${reason ? `: ${reason}` : ""})`);
		this.name = "GatewayClosedError";
	}
}

/** Bun's WebSocket accepts TLS and header options; browsers ignore the second argument. */
export type WebSocketFactory = (url: string) => WebSocket;

const defaultSocket: WebSocketFactory = url => new WebSocket(url);

interface Pending {
	resolve(value: unknown): void;
	reject(error: Error): void;
}

function wsUrl(origin: string): string {
	return `${origin.replace(/^https:/, "wss:")}${GATEWAY_WS_PATH}`;
}

/** Low-level framed socket shared by pairing and sessions. */
class FramedSocket {
	readonly ws: WebSocket;
	#textWaiters: Array<(text: string) => void> = [];
	#binaryListener: ((data: Uint8Array) => void) | null = null;
	#binaryBacklog: Uint8Array[] = [];
	readonly closed: Promise<GatewayClosedError>;

	constructor(url: string, factory: WebSocketFactory) {
		this.ws = factory(url);
		this.ws.binaryType = "arraybuffer";
		this.closed = new Promise(resolve => {
			this.ws.addEventListener("close", event => resolve(new GatewayClosedError(event.code, event.reason)));
		});
		this.ws.addEventListener("message", event => {
			if (typeof event.data === "string") {
				this.#textWaiters.shift()?.(event.data);
				return;
			}
			const data = new Uint8Array(event.data as ArrayBuffer);
			if (this.#binaryListener) this.#binaryListener(data);
			else this.#binaryBacklog.push(data);
		});
	}

	async open(): Promise<void> {
		if (this.ws.readyState === WebSocket.OPEN) return;
		await Promise.race([
			new Promise<void>(resolve => this.ws.addEventListener("open", () => resolve(), { once: true })),
			this.closed.then(error => Promise.reject(error)),
		]);
	}

	nextText(): Promise<string> {
		return Promise.race([
			new Promise<string>(resolve => this.#textWaiters.push(resolve)),
			this.closed.then(error => Promise.reject(error)),
		]);
	}

	onBinary(listener: (data: Uint8Array) => void): void {
		this.#binaryListener = listener;
		for (const data of this.#binaryBacklog.splice(0)) listener(data);
	}

	close(code = 1000, reason = ""): void {
		this.ws.close(code, reason);
	}
}

async function handshake(
	socket: FramedSocket,
	origin: string,
	hello: HelloFrame,
	ephemeral: CryptoKeyPair,
	pinnedFingerprint: string,
): Promise<{ challenge: ChallengeFrame; th: Uint8Array<ArrayBuffer>; channel: SealedChannel }> {
	await socket.open();
	socket.ws.send(JSON.stringify(hello));
	let challenge: ChallengeFrame;
	try {
		challenge = JSON.parse(await socket.nextText()) as ChallengeFrame;
	} catch (error) {
		if (error instanceof GatewayClosedError) throw error;
		throw new GatewayProtocolError("bad_frame", "invalid challenge");
	}
	if (challenge?.t !== "challenge") throw new GatewayProtocolError("bad_frame", "expected challenge");
	const th = await verifyServerChallenge(pinnedFingerprint, origin, hello, challenge);
	const keys = await deriveSessionKeys("client", ephemeral, challenge.sEph, th);
	return { challenge, th, channel: new SealedChannel(keys, "client") };
}

function rpIdOf(origin: string): string {
	return new URL(origin).hostname;
}

export interface PairingProgress {
	/** Six-digit code to compare with the desktop dialog. */
	onSas(sas: string): void;
}

/**
 * Pairs this phone using the QR link. `origin` must be the page origin (the QR URL's origin); the server key is
 * pinned from the link fingerprint before any secret-derived data is sent.
 */
export async function pairDevice(opts: {
	origin: string;
	link: PairingLink;
	deviceName: string;
	authenticator: PhoneAuthenticator;
	progress: PairingProgress;
	socketFactory?: WebSocketFactory;
}): Promise<PairedDevice> {
	const socket = new FramedSocket(wsUrl(opts.origin), opts.socketFactory ?? defaultSocket);
	try {
		const eph = await generateEphemeral();
		const hello: HelloFrame = {
			t: "hello",
			v: 1,
			mode: "pair",
			pairingId: opts.link.pairingId,
			cEph: eph.publicRaw,
			cNonce: toB64u(randomBytes(32)),
		};
		const { th, channel } = await handshake(socket, opts.origin, hello, eph.keyPair, opts.link.fingerprint);
		const deviceKey = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, [
			"sign",
			"verify",
		])) as CryptoKeyPair;
		const deviceKeySpki = toB64u(await crypto.subtle.exportKey("spki", deviceKey.publicKey));
		const registration = await opts.authenticator.register(th, rpIdOf(opts.origin), opts.deviceName);
		const mac = toB64u(
			await hmacSha256(fromB64u(opts.link.secret), await pairingMacInput(th, deviceKeySpki, registration.publicKey)),
		);
		const frame: PairFrame = {
			t: "pair",
			deviceName: opts.deviceName,
			deviceKey: deviceKeySpki,
			deviceSig: await ecdsaSign(deviceKey.privateKey, th),
			webauthn: registration,
			mac,
		};
		const replies: ServerMessage[] = [];
		let wake: (() => void) | null = null;
		// Frames decrypt asynchronously; the server closes right after "paired", so the close must wait for them.
		let decrypted: Promise<void> = Promise.resolve();
		socket.onBinary(data => {
			decrypted = decrypted
				.then(async () => {
					const { payload } = await channel.open(data);
					replies.push(SealedChannel.parseJson(payload) as ServerMessage);
					wake?.();
				})
				.catch(() => socket.close(4400, "bad frame"));
		});
		const closedAfterFrames = socket.closed.then(async error => {
			await decrypted;
			return error;
		});
		socket.ws.send(await channel.sealJson(frame));
		for (;;) {
			while (replies.length === 0) {
				const woke = Promise.withResolvers<void>();
				wake = woke.resolve;
				const outcome = await Promise.race([woke.promise.then(() => null), closedAfterFrames]);
				if (outcome && replies.length === 0) throw outcome;
			}
			const reply = replies.shift()!;
			if (reply.t === "pair_pending") opts.progress.onSas(reply.sas);
			else if (reply.t === "pair_rejected") throw new GatewayRpcError(-32003, reply.reason);
			else if (reply.t === "paired") {
				return {
					deviceId: reply.deviceId,
					deviceName: opts.deviceName,
					deviceKey,
					token: reply.token,
					fingerprint: opts.link.fingerprint,
					credentialId: registration.credentialId,
					endpoints: reply.endpoints.length > 0 ? reply.endpoints : [{ origin: opts.origin, kind: "lan" }],
				};
			}
		}
	} finally {
		socket.close();
	}
}

export interface GatewaySessionEvents {
	onEvent?(subscriptionId: string, event: unknown): void;
	onCacheRevoked?(scopes: string[]): void;
	onRevoked?(): void;
	onSpeakerOpus?(packet: Uint8Array): void;
	onClose?(error: GatewayClosedError): void;
}

/** An authenticated, sealed session with the gateway. */
export class GatewaySession {
	#nextId = 1;
	readonly #pending = new Map<number, Pending>();
	#sendChain: Promise<void> = Promise.resolve();
	#recvChain: Promise<void> = Promise.resolve();

	private constructor(
		private readonly socket: FramedSocket,
		private readonly channel: SealedChannel,
		readonly device: PairedDevice,
		readonly origin: string,
		readonly ready: ReadyFrame,
		private readonly authenticator: PhoneAuthenticator,
		private readonly events: GatewaySessionEvents,
	) {
		void socket.closed.then(error => {
			for (const pending of this.#pending.values()) pending.reject(error);
			this.#pending.clear();
			events.onClose?.(error);
		});
	}

	/**
	 * Connects to `origin` (one of device.endpoints) and authenticates. When the server asks for user verification
	 * (no unlock in the last minutes) the platform authenticator prompts for the biometric.
	 */
	static async connect(opts: {
		device: PairedDevice;
		origin: string;
		authenticator: PhoneAuthenticator;
		events?: GatewaySessionEvents;
		socketFactory?: WebSocketFactory;
	}): Promise<GatewaySession> {
		if (!opts.device.endpoints.some(e => e.origin === opts.origin)) {
			throw new Error("endpoint is not one of the confirmed gateway endpoints");
		}
		const socket = new FramedSocket(wsUrl(opts.origin), opts.socketFactory ?? defaultSocket);
		try {
			const eph = await generateEphemeral();
			const hello: HelloFrame = {
				t: "hello",
				v: 1,
				mode: "session",
				deviceId: opts.device.deviceId,
				cEph: eph.publicRaw,
				cNonce: toB64u(randomBytes(32)),
			};
			const { challenge, th, channel } = await handshake(
				socket,
				opts.origin,
				hello,
				eph.keyPair,
				opts.device.fingerprint,
			);
			const auth: AuthFrame = {
				t: "auth",
				deviceSig: await ecdsaSign(opts.device.deviceKey.privateKey, th),
				tokenMac: toB64u(await hmacSha256(await sha256(utf8(opts.device.token)), th)),
			};
			if (challenge.uv) {
				auth.webauthn = await opts.authenticator.assert(th, rpIdOf(opts.origin), opts.device.credentialId);
			}
			const first = new Promise<ReadyFrame>((resolve, reject) => {
				socket.onBinary(data => {
					void channel
						.open(data)
						.then(({ payload }) => {
							const message = SealedChannel.parseJson(payload) as ServerMessage;
							if (message.t === "ready") resolve(message);
							else reject(new GatewayProtocolError("bad_frame", `expected ready, got ${message.t}`));
						})
						.catch(reject);
				});
				void socket.closed.then(reject);
			});
			socket.ws.send(await channel.sealJson(auth));
			const ready = await first;
			const session = new GatewaySession(
				socket,
				channel,
				opts.device,
				opts.origin,
				ready,
				opts.authenticator,
				opts.events ?? {},
			);
			socket.onBinary(data => session.#receive(data));
			return session;
		} catch (error) {
			socket.close();
			throw error;
		}
	}

	#receive(data: Uint8Array): void {
		this.#recvChain = this.#recvChain
			.then(async () => {
				const { type, payload } = await this.channel.open(data);
				if (type === FRAME_SPEAKER_OPUS) {
					this.events.onSpeakerOpus?.(payload);
					return;
				}
				if (type !== FRAME_JSON) return;
				const message = SealedChannel.parseJson(payload) as ServerMessage;
				switch (message.t) {
					case "result":
						this.#pending.get(message.id)?.resolve(message.result);
						this.#pending.delete(message.id);
						return;
					case "error":
						this.#pending.get(message.id)?.reject(new GatewayRpcError(message.error.code, message.error.message));
						this.#pending.delete(message.id);
						return;
					case "event":
						this.events.onEvent?.(message.subscriptionId, message.event);
						return;
					case "cache_revoked":
						this.events.onCacheRevoked?.(message.scopes);
						return;
					case "revoked":
						this.events.onRevoked?.();
						return;
				}
			})
			.catch(() => this.socket.close(4400, "bad frame"));
	}

	#sendSealed(type: number, payload: Uint8Array): Promise<void> {
		// Counters are assigned at seal time, so seals run strictly in call order.
		const sent = this.#sendChain.then(async () => {
			this.socket.ws.send(await this.channel.seal(type, payload));
		});
		this.#sendChain = sent.catch(() => undefined);
		return sent;
	}

	/** Sends one client message and resolves with its result. */
	request<T = unknown>(message: ClientRequest): Promise<T> {
		const id = this.#nextId++;
		const { promise, resolve, reject } = Promise.withResolvers<T>();
		this.#pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
		void this.#sendSealed(FRAME_JSON, utf8(JSON.stringify({ ...message, id }))).catch(reject);
		return promise;
	}

	call<T = unknown>(method: string, params: unknown, presence?: PhonePresenceProof): Promise<T> {
		return this.request<T>({ t: "rpc", method, params, ...(presence ? { presence } : {}) } as never);
	}

	/**
	 * Mints a presence proof for exactly `method` + `params` (call it from a user gesture): fresh id, current time,
	 * device-key signature and a WebAuthn assertion with user verification over the same challenge.
	 */
	async mintPresence(method: string, params: unknown): Promise<PhonePresenceProof> {
		const id = toB64u(randomBytes(16));
		const at = Date.now();
		const challenge = await presenceChallenge(this.device.deviceId, id, at, method, params);
		const webauthn = await this.authenticator.assert(challenge, rpIdOf(this.origin), this.device.credentialId);
		return { id, at, deviceSig: await ecdsaSign(this.device.deviceKey.privateKey, challenge), webauthn };
	}

	/** Presence-tier call: mint + call. Invoke synchronously from the click handler. */
	async presenceCall<T = unknown>(method: string, params: unknown): Promise<T> {
		// Canonicalize once so the proof and the request carry byte-identical params.
		const canonical = JSON.parse(canonicalJson(params ?? {})) as unknown;
		return this.call<T>(method, canonical, await this.mintPresence(method, canonical));
	}

	sendMicOpus(packet: Uint8Array): Promise<void> {
		return this.#sendSealed(FRAME_MIC_OPUS, packet);
	}

	close(): void {
		this.socket.close(1000, "client closed");
	}

	get closed(): Promise<GatewayClosedError> {
		return this.socket.closed;
	}
}
