/**
 * Council mobile gateway wire protocol, shared by the daemon-side gateway and the Android PWA.
 * Pure WebCrypto (no node imports) so the same transcript, key schedule and framing run in Bun and Chrome.
 *
 * Handshake (over WSS, after TLS):
 *   C→S text  `hello`      { mode, deviceId | pairingId, cEph, cNonce }
 *   S→C text  `challenge`  { sEph, sNonce, serverKey, uv, sig = ECDSA_P256(serverIdentityKey, th) }
 *     th = SHA-256(canonicalJson(transcript)); the client pins sha256(serverKey) from the QR code and
 *     verifies `sig`, so a TLS-terminating middlebox with any other certificate or key is rejected.
 *   both: ECDH(cEph, sEph) → HKDF(salt = th) → AES-256-GCM keys per direction.
 *   C→S sealed `auth` (session) or `pair` (pairing) carrying signatures over th; S→C sealed `ready`.
 * Every later frame is a sealed binary message: 8-byte big-endian counter ‖ AES-GCM(ciphertext ‖ tag);
 * counters must arrive strictly in sequence (replay and reordering are rejected).
 */
import { canonicalJson } from "../ipc-protocol";

export const GATEWAY_PROTOCOL = "council-gw/1";
export const GATEWAY_WS_PATH = "/council/ws";
/** Presence proofs older or newer than this are rejected (spec: ≤ 30 s). */
export const PRESENCE_MAX_SKEW_MS = 30_000;
export const MAX_FRAME_BYTES = 1 << 20;

export const FRAME_JSON = 0x01;
export const FRAME_MIC_OPUS = 0x02;
export const FRAME_SPEAKER_OPUS = 0x03;

const subtle = globalThis.crypto.subtle;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// ── encoding helpers ────────────────────────────────────────────────────────

export function toB64u(bytes: Uint8Array | ArrayBuffer): string {
	const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	let bin = "";
	for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]!);
	return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromB64u(text: string): Uint8Array<ArrayBuffer> {
	if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new GatewayProtocolError("bad_encoding", "invalid base64url");
	const b64 = text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4);
	const bin = atob(b64);
	const out = new Uint8Array(new ArrayBuffer(bin.length));
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}

export function utf8(text: string): Uint8Array<ArrayBuffer> {
	const encoded = textEncoder.encode(text);
	const out = new Uint8Array(new ArrayBuffer(encoded.length));
	out.set(encoded);
	return out;
}

export function hex(bytes: Uint8Array | ArrayBuffer): string {
	const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	let out = "";
	for (let i = 0; i < u8.length; i++) out += u8[i]!.toString(16).padStart(2, "0");
	return out;
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
	let length = 0;
	for (const part of parts) length += part.length;
	const out = new Uint8Array(new ArrayBuffer(length));
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
}

/** Constant-time comparison for MACs and fingerprints. */
export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
	return diff === 0;
}

export function randomBytes(length: number): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(new ArrayBuffer(length));
	globalThis.crypto.getRandomValues(out);
	return out;
}

export async function sha256(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
	return new Uint8Array(await subtle.digest("SHA-256", data));
}

export async function sha256Hex(text: string): Promise<string> {
	return hex(await sha256(utf8(text)));
}

/** Server identity fingerprint shown on the desktop and pinned by the PWA: base64url(SHA-256(SPKI DER)). */
export async function keyFingerprint(spkiDer: Uint8Array<ArrayBuffer>): Promise<string> {
	return toB64u(await sha256(spkiDer));
}

/** Human-comparable grouping of a fingerprint (first 16 bytes as hex in groups of 4). */
export function formatFingerprint(fingerprintB64u: string): string {
	const h = hex(fromB64u(fingerprintB64u).subarray(0, 16)).toUpperCase();
	return h.match(/.{4}/g)!.join("-");
}

export class GatewayProtocolError extends Error {
	constructor(
		readonly code:
			| "bad_encoding"
			| "bad_frame"
			| "pin_mismatch"
			| "bad_signature"
			| "replay"
			| "decrypt_failed"
			| "too_large",
		message: string,
	) {
		super(message);
		this.name = "GatewayProtocolError";
	}
}

// ── handshake ───────────────────────────────────────────────────────────────

export type HandshakeMode = "session" | "pair";

export interface HelloFrame {
	t: "hello";
	v: 1;
	mode: HandshakeMode;
	/** session mode */
	deviceId?: string;
	/** pair mode */
	pairingId?: string;
	cEph: string;
	cNonce: string;
}

export interface ChallengeFrame {
	t: "challenge";
	v: 1;
	sEph: string;
	sNonce: string;
	/** Server identity public key, SPKI DER base64url. Pinned by fingerprint. */
	serverKey: string;
	/** Session mode: a WebAuthn user-verification assertion over `th` is required in `auth`. */
	uv: boolean;
	sig: string;
}

export interface TranscriptInput {
	origin: string;
	hello: HelloFrame;
	sEph: string;
	sNonce: string;
	serverKey: string;
	uv: boolean;
}

export async function transcriptHash(input: TranscriptInput): Promise<Uint8Array<ArrayBuffer>> {
	return sha256(
		utf8(
			canonicalJson({
				p: GATEWAY_PROTOCOL,
				origin: input.origin,
				mode: input.hello.mode,
				deviceId: input.hello.deviceId ?? null,
				pairingId: input.hello.pairingId ?? null,
				cEph: input.hello.cEph,
				cNonce: input.hello.cNonce,
				sEph: input.sEph,
				sNonce: input.sNonce,
				serverKey: input.serverKey,
				uv: input.uv,
			}),
		),
	);
}

export async function generateEphemeral(): Promise<{ keyPair: CryptoKeyPair; publicRaw: string }> {
	const keyPair = (await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, [
		"deriveBits",
	])) as CryptoKeyPair;
	const raw = await subtle.exportKey("raw", keyPair.publicKey);
	return { keyPair, publicRaw: toB64u(raw) };
}

export interface SessionKeys {
	send: CryptoKey;
	recv: CryptoKey;
	/** Short authentication string both ends display during pairing (6 digits). */
	sas: string;
}

export async function deriveSessionKeys(
	role: "client" | "server",
	ownEphemeral: CryptoKeyPair,
	peerEphemeralRaw: string,
	th: Uint8Array<ArrayBuffer>,
): Promise<SessionKeys> {
	const peer = await subtle.importKey(
		"raw",
		fromB64u(peerEphemeralRaw),
		{ name: "ECDH", namedCurve: "P-256" },
		false,
		[],
	);
	const shared = await subtle.deriveBits({ name: "ECDH", public: peer }, ownEphemeral.privateKey, 256);
	const ikm = await subtle.importKey("raw", shared, "HKDF", false, ["deriveKey", "deriveBits"]);
	const deriveAes = (info: string) =>
		subtle.deriveKey(
			{ name: "HKDF", hash: "SHA-256", salt: th, info: utf8(`${GATEWAY_PROTOCOL} ${info}`) },
			ikm,
			{ name: "AES-GCM", length: 256 },
			false,
			["encrypt", "decrypt"],
		);
	const c2s = await deriveAes("c2s");
	const s2c = await deriveAes("s2c");
	const sasBits = new Uint8Array(
		await subtle.deriveBits(
			{ name: "HKDF", hash: "SHA-256", salt: th, info: utf8(`${GATEWAY_PROTOCOL} sas`) },
			ikm,
			32,
		),
	);
	const sasNumber = ((sasBits[0]! << 24) | (sasBits[1]! << 16) | (sasBits[2]! << 8) | sasBits[3]!) >>> 0;
	const sas = String(sasNumber % 1_000_000).padStart(6, "0");
	return role === "client" ? { send: c2s, recv: s2c, sas } : { send: s2c, recv: c2s, sas };
}

// ── ECDSA P-256 (IEEE P1363 signatures, as WebCrypto produces) ─────────────────

export async function importEcdsaPublic(spkiB64u: string): Promise<CryptoKey> {
	return subtle.importKey("spki", fromB64u(spkiB64u), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
}

export async function ecdsaSign(privateKey: CryptoKey, data: Uint8Array<ArrayBuffer>): Promise<string> {
	return toB64u(await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, data));
}

export async function ecdsaVerify(
	publicKey: CryptoKey,
	data: Uint8Array<ArrayBuffer>,
	sigB64u: string,
): Promise<boolean> {
	let sig: Uint8Array<ArrayBuffer>;
	try {
		sig = fromB64u(sigB64u);
	} catch {
		return false;
	}
	return subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey, sig, data);
}

export async function hmacSha256(
	keyBytes: Uint8Array<ArrayBuffer>,
	data: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
	const key = await subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	return new Uint8Array(await subtle.sign("HMAC", key, data));
}

/**
 * Client-side pin check: the server key must hash to the fingerprint pinned at pairing time (from the QR code)
 * and must have signed this exact transcript. Throws `pin_mismatch` / `bad_signature`.
 */
export async function verifyServerChallenge(
	pinnedFingerprint: string,
	origin: string,
	hello: HelloFrame,
	challenge: ChallengeFrame,
): Promise<Uint8Array<ArrayBuffer>> {
	const fingerprint = await keyFingerprint(fromB64u(challenge.serverKey));
	if (!bytesEqual(utf8(fingerprint), utf8(pinnedFingerprint))) {
		throw new GatewayProtocolError("pin_mismatch", "server key does not match the paired fingerprint");
	}
	const th = await transcriptHash({
		origin,
		hello,
		sEph: challenge.sEph,
		sNonce: challenge.sNonce,
		serverKey: challenge.serverKey,
		uv: challenge.uv,
	});
	const key = await importEcdsaPublic(challenge.serverKey);
	if (!(await ecdsaVerify(key, th, challenge.sig))) {
		throw new GatewayProtocolError("bad_signature", "server transcript signature invalid");
	}
	return th;
}

/** Data the pairing MAC covers: proves possession of the one-time QR secret for exactly these keys. */
export async function pairingMacInput(
	th: Uint8Array<ArrayBuffer>,
	deviceKeySpki: string,
	credentialPublicKey: string,
): Promise<Uint8Array<ArrayBuffer>> {
	return concatBytes(th, await sha256(fromB64u(deviceKeySpki)), await sha256(fromB64u(credentialPublicKey)));
}

// ── presence ────────────────────────────────────────────────────────────────

/** WebAuthn assertion fields as produced by `navigator.credentials.get` (all base64url). */
export interface WebAuthnAssertion {
	credentialId: string;
	authenticatorData: string;
	clientDataJSON: string;
	signature: string;
}

/** Registration fields from `navigator.credentials.create` (getPublicKey/getAuthenticatorData). */
export interface WebAuthnRegistration {
	credentialId: string;
	/** SPKI DER, base64url. */
	publicKey: string;
	/** COSE algorithm: -7 ES256, -8 EdDSA, -257 RS256. */
	alg: number;
	authenticatorData: string;
	clientDataJSON: string;
}

/**
 * Phone presence proof: bound to the device key, the method and canonicalJson(params); single-use;
 * |now − at| ≤ 30 s; carries a WebAuthn assertion with user verification (biometric) minted after a user gesture.
 */
export interface PhonePresenceProof {
	/** 16 random bytes, base64url, single-use. */
	id: string;
	/** ms epoch. */
	at: number;
	/** ECDSA(deviceKey, presenceChallenge). */
	deviceSig: string;
	webauthn: WebAuthnAssertion;
}

/** The exact bytes a phone presence proof signs; also the WebAuthn challenge. */
export async function presenceChallenge(
	deviceId: string,
	id: string,
	at: number,
	method: string,
	params: unknown,
): Promise<Uint8Array<ArrayBuffer>> {
	const paramsHash = await sha256Hex(canonicalJson(params ?? {}));
	return sha256(utf8(`${GATEWAY_PROTOCOL}|presence|${deviceId}|${id}|${at}|${method}|${paramsHash}`));
}

// ── sealed frames ───────────────────────────────────────────────────────────

const AAD = utf8(GATEWAY_PROTOCOL);

function nonceFor(direction: 1 | 2, counter: bigint): Uint8Array<ArrayBuffer> {
	const nonce = new Uint8Array(new ArrayBuffer(12));
	const view = new DataView(nonce.buffer);
	view.setUint32(0, direction);
	view.setBigUint64(4, counter);
	return nonce;
}

/** One direction of a sealed channel. Client sends with direction 1, server with 2. */
export class SealedChannel {
	#sendCounter = 0n;
	#recvCounter = 0n;

	constructor(
		readonly keys: SessionKeys,
		readonly role: "client" | "server",
	) {}

	get #sendDir(): 1 | 2 {
		return this.role === "client" ? 1 : 2;
	}

	get #recvDir(): 1 | 2 {
		return this.role === "client" ? 2 : 1;
	}

	async seal(type: number, payload: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
		const counter = this.#sendCounter++;
		const plaintext = new Uint8Array(new ArrayBuffer(payload.length + 1));
		plaintext[0] = type;
		plaintext.set(payload, 1);
		const ciphertext = new Uint8Array(
			await subtle.encrypt(
				{ name: "AES-GCM", iv: nonceFor(this.#sendDir, counter), additionalData: AAD },
				this.keys.send,
				plaintext,
			),
		);
		const out = new Uint8Array(new ArrayBuffer(8 + ciphertext.length));
		new DataView(out.buffer).setBigUint64(0, counter);
		out.set(ciphertext, 8);
		return out;
	}

	async sealJson(value: unknown): Promise<Uint8Array<ArrayBuffer>> {
		return this.seal(FRAME_JSON, utf8(JSON.stringify(value)));
	}

	/** Decrypts one frame; rejects any counter other than the next expected one. */
	async open(frame: Uint8Array): Promise<{ type: number; payload: Uint8Array<ArrayBuffer> }> {
		if (frame.length > MAX_FRAME_BYTES) throw new GatewayProtocolError("too_large", "frame too large");
		if (frame.length < 8 + 16 + 1) throw new GatewayProtocolError("bad_frame", "frame too short");
		const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
		const counter = view.getBigUint64(0);
		if (counter !== this.#recvCounter) throw new GatewayProtocolError("replay", "unexpected frame counter");
		let plaintext: Uint8Array<ArrayBuffer>;
		try {
			plaintext = new Uint8Array(
				await subtle.decrypt(
					{ name: "AES-GCM", iv: nonceFor(this.#recvDir, counter), additionalData: AAD },
					this.keys.recv,
					frame.slice(8),
				),
			);
		} catch {
			throw new GatewayProtocolError("decrypt_failed", "frame authentication failed");
		}
		this.#recvCounter++;
		return { type: plaintext[0]!, payload: plaintext.slice(1) };
	}

	static parseJson(payload: Uint8Array): unknown {
		try {
			return JSON.parse(textDecoder.decode(payload));
		} catch {
			throw new GatewayProtocolError("bad_frame", "invalid JSON frame");
		}
	}
}

// ── sealed message shapes ───────────────────────────────────────────────────

export interface AuthFrame {
	t: "auth";
	/** ECDSA(deviceKey, th). */
	deviceSig: string;
	/** HMAC-SHA256(SHA-256(deviceToken), th); the server stores only the token hash. */
	tokenMac: string;
	/** Required when the challenge said uv: assertion with challenge = th. */
	webauthn?: WebAuthnAssertion;
}

export interface PairFrame {
	t: "pair";
	deviceName: string;
	deviceKey: string;
	/** ECDSA(deviceKey, th). */
	deviceSig: string;
	/** Registration with challenge = th, user verification required. */
	webauthn: WebAuthnRegistration;
	/** HMAC-SHA256(pairingSecret, pairingMacInput(th, deviceKey, webauthn.publicKey)). */
	mac: string;
}

export interface GatewayEndpoint {
	/** https origin, e.g. https://ai.tail1234.ts.net:18443 */
	origin: string;
	kind: "lan" | "tailnet";
}

export interface ReadyFrame {
	t: "ready";
	deviceId: string;
	install: "main" | "local";
	version: string;
	/** Per-device cache keys by scope ("_global" or a persona id), base64url 32 bytes. Memory only on the phone. */
	cacheKeys: Record<string, string>;
	/** null when push is disabled (install=local or settings). */
	vapidPublicKey: string | null;
	endpoints: GatewayEndpoint[];
	unlockedUntil: number;
}

export type ClientMessage =
	| { t: "rpc"; id: number; method: string; params: unknown; presence?: PhonePresenceProof }
	| { t: "subscribe"; id: number; topics: string[] }
	| { t: "unsubscribe"; id: number; subscriptionId: string }
	| { t: "push_subscribe"; id: number; subscription: { endpoint: string; keys: { p256dh: string; auth: string } } }
	| { t: "push_unsubscribe"; id: number }
	| { t: "call_audio_open"; id: number; callId: string }
	| { t: "call_audio_close"; id: number }
	| { t: "cache_key"; id: number; scope: string }
	/** Chunked upload (attachments, voice notes) into this device's gateway upload directory. */
	| { t: "upload"; id: number; uploadId?: string; name: string; mime: string; data: string; final: boolean };

/** A client message before the session assigns its id (distributes over the union). */
export type ClientRequest = ClientMessage extends infer M ? (M extends { id: number } ? Omit<M, "id"> : never) : never;

export type ServerMessage =
	| ReadyFrame
	| { t: "pair_pending"; sas: string }
	| { t: "paired"; deviceId: string; token: string; endpoints: GatewayEndpoint[] }
	| { t: "pair_rejected"; reason: string }
	| { t: "result"; id: number; result: unknown }
	| { t: "error"; id: number; error: { code: number; message: string } }
	| { t: "event"; subscriptionId: string; event: unknown }
	| { t: "cache_revoked"; scopes: string[] }
	| { t: "revoked" };

export const GATEWAY_ERRORS = {
	denied: -32003,
	presenceRequired: -32004,
	badRequest: -32602,
	methodNotFound: -32601,
	internal: -32603,
} as const;
