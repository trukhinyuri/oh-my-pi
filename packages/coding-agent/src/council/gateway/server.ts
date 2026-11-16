/**
 * Council mobile gateway: HTTPS + WSS on explicit LAN/tailnet addresses, serving the Android PWA and proxying
 * JSON-RPC to the in-process daemon under the phone device policy. See protocol.ts for the handshake.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Server, ServerWebSocket } from "bun";
import { QrCode } from "@oh-my-pi/pi-tui/chrome/qrcode";
import { type CouncilEvent, type CouncilEventTopic, controlsSetTier, type GatewayStatus } from "../ipc-protocol";
import type { Controls } from "../types";
import { originFor, resolveBindAddresses, validateHostnames } from "./net";
import { FrameChunker, OPUS_FRAME_SAMPLES, OpusDecoder, OpusEncoder } from "./opus";
import { ensureGatewayPki, type GatewayPki } from "./pki";
import { baseTier, decidePhoneCall, isCouncilMethod, PHONE_EVENT_TOPICS, ResidencyFilter } from "./policy";
import { PresenceError, PresenceVerifier } from "./presence";
import {
	type AuthFrame,
	type ChallengeFrame,
	type ClientMessage,
	deriveSessionKeys,
	ecdsaVerify,
	FRAME_JSON,
	FRAME_MIC_OPUS,
	FRAME_SPEAKER_OPUS,
	formatFingerprint,
	fromB64u,
	GATEWAY_ERRORS,
	GATEWAY_WS_PATH,
	type GatewayEndpoint,
	generateEphemeral,
	type HelloFrame,
	hmacSha256,
	importEcdsaPublic,
	MAX_FRAME_BYTES,
	type PairFrame,
	pairingMacInput,
	randomBytes,
	SealedChannel,
	type ServerMessage,
	toB64u,
	transcriptHash,
	utf8,
	bytesEqual,
} from "./protocol";
import { VapidPusher, isAllowedPushEndpoint } from "./push";
import { type DeviceRecord, GLOBAL_CACHE_SCOPE, GatewayStore } from "./store";
import type {
	CallAudioLink,
	CouncilGatewayHandle,
	CouncilGatewayOptions,
	GatewayCaller,
	GatewayDesktopEvent,
	GatewayIpcHandlers,
} from "./types";
import { verifyAssertion, verifyRegistration, WebAuthnError } from "./webauthn";
import { PWA_ASSETS } from "./pwa-assets.generated";

const PAIRING_TTL_MS = 5 * 60_000;
const HANDSHAKE_TIMEOUT_MS = 90_000;
const UNLOCK_WINDOW_MS = 10 * 60_000;
const PUSH_MIN_INTERVAL_MS = 30_000;
const MAX_FAILED_AUTH_PER_IP = 20;
const FAILED_AUTH_WINDOW_MS = 10 * 60_000;
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const MAX_PAIR_ATTEMPTS = 3;

const CLOSE_UNAUTHORIZED = 4401;
const CLOSE_PROTOCOL = 4400;
const CLOSE_REVOKED = 4403;

interface Pairing {
	id: string;
	secret: Uint8Array<ArrayBuffer>;
	expiresAt: number;
	state: "open" | "awaiting" | "closed";
	failures: number;
	session?: PhoneSession;
	pending?: { name: string; deviceKey: string; credential: DeviceRecord["credential"] };
}

interface SocketData {
	ip: string;
	origin: string;
	session?: PhoneSession;
}

const SECURITY_HEADERS: Record<string, string> = {
	"X-Content-Type-Options": "nosniff",
	"Referrer-Policy": "no-referrer",
	"X-Frame-Options": "DENY",
	"Cross-Origin-Opener-Policy": "same-origin",
	"Cross-Origin-Resource-Policy": "same-origin",
	"Permissions-Policy":
		"camera=(), geolocation=(), microphone=(self), publickey-credentials-get=(self), publickey-credentials-create=(self)",
};

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function qrSvg(text: string): string {
	const qr = QrCode.encodeText(text, "M");
	const border = 4;
	const size = qr.size + border * 2;
	let d = "";
	for (let y = 0; y < qr.size; y++) {
		for (let x = 0; x < qr.size; x++) if (qr.module(x, y)) d += `M${x + border} ${y + border}h1v1h-1z`;
	}
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
}

export class CouncilGateway implements CouncilGatewayHandle {
	readonly origins: string[];
	readonly fingerprint: string;
	readonly ipc: GatewayIpcHandlers;

	readonly #opts: CouncilGatewayOptions;
	readonly #pki: GatewayPki;
	readonly #identityKey: CryptoKey;
	readonly #store: GatewayStore;
	readonly #uploadRoot: string;
	readonly #pusher: VapidPusher | null;
	readonly #residency: ResidencyFilter;
	readonly #presence = new PresenceVerifier();
	readonly #allowedHosts: Set<string>;
	readonly #allowedOrigins: Set<string>;
	readonly #endpoints: GatewayEndpoint[];
	readonly #servers: Server<SocketData>[] = [];
	readonly #pairings = new Map<string, Pairing>();
	readonly #sessions = new Map<string, Set<PhoneSession>>();
	readonly #desktopListeners = new Set<(event: GatewayDesktopEvent) => void>();
	readonly #failedAuth = new Map<string, number[]>();
	readonly #lastPush = new Map<string, number>();
	#unsubscribePush: (() => void) | null = null;
	#closed = false;

	private constructor(
		opts: CouncilGatewayOptions,
		pki: GatewayPki,
		identityKey: CryptoKey,
		hostnames: string[],
		binds: Array<{ address: string; kind: string }>,
	) {
		this.#opts = opts;
		this.#pki = pki;
		this.#identityKey = identityKey;
		this.fingerprint = pki.fingerprint;
		const stateDir = path.join(opts.paths.root, "gateway");
		const keyDir = path.join(opts.paths.keysDir, "gateway");
		this.#store = new GatewayStore(stateDir, keyDir);
		this.#uploadRoot = path.join(stateDir, "uploads");
		this.#pusher =
			opts.install === "local" || !opts.settings.push ? null : new VapidPusher(keyDir, opts.fetch ?? fetch);
		this.#residency = new ResidencyFilter(opts.secrets);
		const port = opts.settings.port;
		this.#allowedHosts = new Set([...hostnames, ...binds.map(b => b.address)]);
		this.origins = [...hostnames, ...binds.map(b => b.address)].map(h => originFor(h, port));
		this.#allowedOrigins = new Set(this.origins);
		this.#endpoints = [
			...hostnames.map(h => ({
				origin: originFor(h, port),
				kind: (h.endsWith(".ts.net") ? "tailnet" : "lan") as GatewayEndpoint["kind"],
			})),
			...binds
				.filter(b => b.kind !== "loopback")
				.map(b => ({ origin: originFor(b.address, port), kind: b.kind as GatewayEndpoint["kind"] })),
		];
		this.ipc = {
			"council.gateway.status": async () => this.status(),
			"council.gateway.pair.begin": async params => this.#beginPairing(params.deviceName),
			"council.gateway.pair.confirm": async params => this.#confirmPairing(params.pairingId, params.approve),
			"council.gateway.devices": async () => this.#store.list(),
			"council.gateway.revoke": async params => ({ ok: this.#revokeDevice(params.deviceId) }),
		};
	}

	static async start(opts: CouncilGatewayOptions): Promise<CouncilGateway> {
		const hostnames = validateHostnames(opts.settings.hostnames);
		const binds = resolveBindAddresses(opts.settings);
		const pki = await ensureGatewayPki({
			certDir: path.join(opts.paths.root, "gateway"),
			keyDir: path.join(opts.paths.keysDir, "gateway"),
			hostnames,
			addresses: binds.map(b => b.address),
		});
		const identityKey = await globalThis.crypto.subtle.importKey(
			"pkcs8",
			new Uint8Array(pki.identityPrivateKey.export({ format: "der", type: "pkcs8" })),
			{ name: "ECDSA", namedCurve: "P-256" },
			false,
			["sign"],
		);
		const gateway = new CouncilGateway(opts, pki, identityKey, hostnames, binds);
		try {
			gateway.#listen(binds.map(b => b.address));
			gateway.#watchForPush();
		} catch (error) {
			await gateway.close();
			throw error;
		}
		return gateway;
	}

	// ── lifecycle ─────────────────────────────────────────────────────────────

	#listen(addresses: string[]): void {
		for (const hostname of addresses) {
			const server = Bun.serve<SocketData>({
				hostname,
				port: this.#opts.settings.port,
				tls: { cert: this.#pki.certPem, key: this.#pki.keyPem },
				fetch: (request, srv) => this.#handleHttp(request, srv),
				websocket: {
					maxPayloadLength: MAX_FRAME_BYTES,
					idleTimeout: 120,
					sendPings: true,
					open: ws => {
						ws.data.session = new PhoneSession(this, ws);
					},
					message: (ws, message) => ws.data.session?.receive(message),
					close: ws => ws.data.session?.dispose(),
				},
			});
			this.#servers.push(server);
		}
	}

	#watchForPush(): void {
		if (!this.#pusher) return;
		this.#unsubscribePush = this.#opts.backend.subscribe(["chat", "notifications"], event => {
			if (event.topic === "chat" && event.message.author.type !== "persona") return;
			if (event.topic !== "chat" && event.topic !== "notifications") return;
			void this.notify();
		});
	}

	status(): GatewayStatus {
		return {
			enabled: this.#opts.settings.enabled,
			running: !this.#closed && this.#servers.length > 0,
			install: this.#opts.install,
			origins: this.origins,
			fingerprint: formatFingerprint(this.#pki.fingerprint),
			caFingerprint: this.#pki.caFingerprint,
			caCreated: new crypto.X509Certificate(this.#pki.caPem).validFrom,
			push: this.#pusher !== null,
		};
	}

	onDesktopEvent(listener: (event: GatewayDesktopEvent) => void): () => void {
		this.#desktopListeners.add(listener);
		return () => this.#desktopListeners.delete(listener);
	}

	#emitDesktop(event: GatewayDesktopEvent): void {
		for (const listener of this.#desktopListeners) listener(event);
	}

	async close(): Promise<void> {
		this.#closed = true;
		this.#unsubscribePush?.();
		for (const sessions of this.#sessions.values()) for (const s of sessions) s.close(1001, "gateway stopping");
		await Promise.all(this.#servers.map(s => s.stop(true)));
		this.#servers.length = 0;
	}

	// ── HTTP ──────────────────────────────────────────────────────────────────

	#hostAllowed(request: Request): boolean {
		const host = request.headers.get("host");
		if (!host) return false;
		const hostname = host.startsWith("[") ? host.slice(1, host.indexOf("]")) : host.split(":")[0]!;
		return this.#allowedHosts.has(hostname.toLowerCase());
	}

	#recordAuthFailure(ip: string): void {
		const now = Date.now();
		const recent = (this.#failedAuth.get(ip) ?? []).filter(t => now - t < FAILED_AUTH_WINDOW_MS);
		recent.push(now);
		this.#failedAuth.set(ip, recent);
	}

	#rateLimited(ip: string): boolean {
		const now = Date.now();
		const recent = (this.#failedAuth.get(ip) ?? []).filter(t => now - t < FAILED_AUTH_WINDOW_MS);
		return recent.length >= MAX_FAILED_AUTH_PER_IP;
	}

	async #handleHttp(request: Request, server: Server<SocketData>): Promise<Response | undefined> {
		if (!this.#hostAllowed(request)) return new Response("misdirected request", { status: 421 });
		const url = new URL(request.url);
		if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405 });
		if (url.pathname === GATEWAY_WS_PATH) {
			const origin = request.headers.get("origin");
			if (!origin || !this.#allowedOrigins.has(origin)) return new Response("origin not allowed", { status: 403 });
			const ip = server.requestIP(request)?.address ?? "";
			if (this.#rateLimited(ip)) return new Response("too many failed attempts", { status: 429 });
			if (server.upgrade(request, { data: { ip, origin } })) return undefined;
			return new Response("websocket upgrade required", { status: 426 });
		}
		if (url.pathname === "/ca.crt") {
			return new Response(new Uint8Array(this.#pki.caDer), {
				headers: {
					...SECURITY_HEADERS,
					"Content-Type": "application/x-x509-ca-cert",
					"Content-Disposition": 'attachment; filename="omp-council-ca.crt"',
				},
			});
		}
		return this.#serveAsset(url.pathname);
	}

	async #serveAsset(pathname: string): Promise<Response> {
		const key = pathname === "/" ? "/index.html" : pathname;
		let file: string | undefined;
		let type: string | undefined;
		if (this.#opts.staticDir) {
			const resolved = path.resolve(this.#opts.staticDir, `.${key}`);
			if (resolved.startsWith(path.resolve(this.#opts.staticDir) + path.sep) && fs.existsSync(resolved)) {
				file = resolved;
				type = Bun.file(resolved).type;
			}
		} else if (Object.hasOwn(PWA_ASSETS, key)) {
			file = PWA_ASSETS[key]!.file;
			type = PWA_ASSETS[key]!.type;
		}
		if (!file) return new Response("not found", { status: 404, headers: SECURITY_HEADERS });
		const csp = [
			"default-src 'self'",
			"script-src 'self'",
			"style-src 'self' 'unsafe-inline'",
			"img-src 'self' data: blob:",
			"media-src 'self' blob:",
			"font-src 'self' data:",
			`connect-src 'self' ${this.origins.map(o => o.replace(/^https:/, "wss:")).join(" ")}`,
			"worker-src 'self'",
			"manifest-src 'self'",
			"frame-ancestors 'none'",
			"base-uri 'none'",
			"form-action 'none'",
		].join("; ");
		const immutable = /\.[0-9a-z]{8,}\.(js|css)$/.test(key);
		return new Response(Bun.file(file), {
			headers: {
				...SECURITY_HEADERS,
				"Content-Type": type ?? "application/octet-stream",
				"Content-Security-Policy": csp,
				"Cache-Control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
				...(key === "/sw.js" ? { "Service-Worker-Allowed": "/" } : {}),
			},
		});
	}

	// ── pairing ───────────────────────────────────────────────────────────────

	async #beginPairing(deviceName?: string): Promise<{
		pairingId: string;
		url: string;
		qrSvg: string;
		fingerprint: string;
		caFingerprint: string;
		expiresAt: string;
	}> {
		const now = Date.now();
		for (const [id, p] of this.#pairings) if (p.expiresAt < now || p.state === "closed") this.#pairings.delete(id);
		const id = toB64u(randomBytes(16));
		const secret = randomBytes(32);
		const expiresAt = now + PAIRING_TTL_MS;
		this.#pairings.set(id, { id, secret, expiresAt, state: "open", failures: 0 });
		const primary = this.#endpoints[0]?.origin ?? this.origins[0]!;
		// Pairing data lives in the fragment: it never reaches a server log and the page never treats it as an endpoint.
		const url = `${primary}/#pair=${id}.${toB64u(secret)}.${this.#pki.fingerprint}${deviceName ? `.${encodeURIComponent(deviceName)}` : ""}`;
		return {
			pairingId: id,
			url,
			qrSvg: qrSvg(url),
			fingerprint: formatFingerprint(this.#pki.fingerprint),
			caFingerprint: this.#pki.caFingerprint,
			expiresAt: new Date(expiresAt).toISOString(),
		};
	}

	pairingFor(id: string | undefined): Pairing | undefined {
		if (!id) return undefined;
		const pairing = this.#pairings.get(id);
		if (!pairing || pairing.state !== "open" || pairing.expiresAt < Date.now()) return undefined;
		return pairing;
	}

	pairingRequested(
		pairing: Pairing,
		session: PhoneSession,
		pending: NonNullable<Pairing["pending"]>,
		sas: string,
	): void {
		pairing.state = "awaiting";
		pairing.session = session;
		pairing.pending = pending;
		this.#emitDesktop({
			topic: "gateway",
			kind: "pair_request",
			pairingId: pairing.id,
			deviceName: pending.name,
			sas,
		});
	}

	pairingFailed(pairing: Pairing): void {
		pairing.failures++;
		if (pairing.failures >= MAX_PAIR_ATTEMPTS) pairing.state = "closed";
	}

	async #confirmPairing(pairingId: string, approve: boolean): Promise<{ ok: boolean; deviceId?: string }> {
		const pairing = this.#pairings.get(pairingId);
		if (!pairing || pairing.state !== "awaiting" || !pairing.pending || !pairing.session) return { ok: false };
		this.#pairings.delete(pairingId);
		pairing.state = "closed";
		const session = pairing.session;
		if (!approve || pairing.expiresAt < Date.now() || session.closed) {
			await session.send({ t: "pair_rejected", reason: approve ? "pairing expired" : "rejected on the desktop" });
			session.close(CLOSE_UNAUTHORIZED, "pairing rejected");
			return { ok: false };
		}
		const { device, token } = this.#store.add(pairing.pending);
		await session.send({ t: "paired", deviceId: device.id, token, endpoints: this.#endpoints });
		session.close(1000, "paired");
		this.#emitDesktop({ topic: "gateway", kind: "paired", deviceId: device.id });
		return { ok: true, deviceId: device.id };
	}

	// ── devices ───────────────────────────────────────────────────────────────

	#revokeDevice(deviceId: string): boolean {
		const revoked = this.#store.revoke(deviceId);
		for (const session of this.#sessions.get(deviceId) ?? []) {
			void session.send({ t: "revoked" }).finally(() => session.close(CLOSE_REVOKED, "device revoked"));
		}
		this.#sessions.delete(deviceId);
		fs.rmSync(path.join(this.#uploadRoot, deviceId), { recursive: true, force: true });
		if (revoked) this.#emitDesktop({ topic: "gateway", kind: "device_revoked", deviceId });
		return revoked;
	}

	revokePersonaKeys(personaId: string): void {
		const affected = this.#store.destroyScope(personaId);
		for (const deviceId of affected) {
			for (const session of this.#sessions.get(deviceId) ?? [])
				void session.send({ t: "cache_revoked", scopes: [personaId] });
		}
	}

	async notify(): Promise<void> {
		if (!this.#pusher) return;
		const now = Date.now();
		await Promise.all(
			this.#store
				.list()
				.filter(d => !d.revokedAt && d.push && !this.#sessions.get(d.id)?.size)
				.map(async info => {
					if (now - (this.#lastPush.get(info.id) ?? 0) < PUSH_MIN_INTERVAL_MS) return;
					this.#lastPush.set(info.id, now);
					const subscription = this.#store.active(info.id)?.push;
					if (!subscription) return;
					const outcome = await this.#pusher!.send(subscription).catch(() => "failed" as const);
					if (outcome === "gone") this.#store.update(info.id, { push: undefined });
				}),
		);
	}

	// ── session services (used by PhoneSession) ─────────────────────────────

	get options(): CouncilGatewayOptions {
		return this.#opts;
	}
	get store(): GatewayStore {
		return this.#store;
	}
	get residency(): ResidencyFilter {
		return this.#residency;
	}
	get presence(): PresenceVerifier {
		return this.#presence;
	}
	get allowedOrigins(): ReadonlySet<string> {
		return this.#allowedOrigins;
	}
	get endpoints(): GatewayEndpoint[] {
		return this.#endpoints;
	}
	get pusher(): VapidPusher | null {
		return this.#pusher;
	}

	authFailed(ip: string): void {
		this.#recordAuthFailure(ip);
	}

	async challenge(
		origin: string,
		hello: HelloFrame,
		uv: boolean,
	): Promise<{ frame: ChallengeFrame; th: Uint8Array<ArrayBuffer>; ephemeral: CryptoKeyPair }> {
		const eph = await generateEphemeral();
		const sNonce = toB64u(randomBytes(32));
		const serverKey = toB64u(this.#pki.identitySpki);
		const th = await transcriptHash({ origin, hello, sEph: eph.publicRaw, sNonce, serverKey, uv });
		const sig = toB64u(
			await globalThis.crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, this.#identityKey, th),
		);
		return {
			frame: { t: "challenge", v: 1, sEph: eph.publicRaw, sNonce, serverKey, uv, sig },
			th,
			ephemeral: eph.keyPair,
		};
	}

	sessionOpened(deviceId: string, session: PhoneSession): void {
		let set = this.#sessions.get(deviceId);
		if (!set) this.#sessions.set(deviceId, (set = new Set()));
		set.add(session);
	}

	sessionClosed(deviceId: string, session: PhoneSession): void {
		this.#sessions.get(deviceId)?.delete(session);
	}

	uploadDir(deviceId: string): string {
		return path.join(this.#uploadRoot, deviceId);
	}

	/** True only for an existing regular file inside this device's upload directory (symlinks resolved). */
	isOwnUpload(deviceId: string, file: string): boolean {
		try {
			const real = fs.realpathSync(file);
			return real.startsWith(fs.realpathSync(this.uploadDir(deviceId)) + path.sep) && fs.statSync(real).isFile();
		} catch {
			return false;
		}
	}
}

/** One phone WebSocket: handshake, then sealed RPC/events/audio. Messages are processed strictly in order. */
class PhoneSession {
	#state: "hello" | "auth" | "ready" | "pair_wait" | "closed" = "hello";
	#queue: Promise<void> = Promise.resolve();
	#sendChain: Promise<void> = Promise.resolve();
	#hello?: HelloFrame;
	#th?: Uint8Array<ArrayBuffer>;
	#channel?: SealedChannel;
	#uv = false;
	#device?: DeviceRecord;
	#pairing?: Pairing;
	#subscriptions = new Map<string, () => void>();
	#audio?: { link: CallAudioLink; decoder: OpusDecoder; encoder: OpusEncoder; chunker: FrameChunker };
	#uploads = new Map<string, { file: string; bytes: number }>();
	readonly #timer: Timer;

	constructor(
		private readonly gateway: CouncilGateway,
		private readonly ws: ServerWebSocket<SocketData>,
	) {
		this.#timer = setTimeout(() => {
			if (this.#state !== "ready" && this.#state !== "pair_wait") this.#fail("handshake timeout", CLOSE_PROTOCOL);
		}, HANDSHAKE_TIMEOUT_MS);
	}

	get closed(): boolean {
		return this.#state === "closed";
	}

	get #caller(): GatewayCaller {
		return { kind: "phone", deviceId: this.#device!.id, deviceName: this.#device!.name, presence: null };
	}

	receive(message: string | Buffer): void {
		this.#queue = this.#queue
			.then(() => this.#handle(message))
			.catch(error => this.#fail(errorMessage(error), CLOSE_PROTOCOL));
	}

	send(message: ServerMessage): Promise<void> {
		return this.#sendSealed(FRAME_JSON, utf8(JSON.stringify(message)));
	}

	/** Seals and sends in call order: counters are assigned at seal time, so encryption must not interleave. */
	#sendSealed(type: number, payload: Uint8Array): Promise<void> {
		this.#sendChain = this.#sendChain
			.then(async () => {
				if (!this.#channel || this.#state === "closed") return;
				this.ws.send(await this.#channel.seal(type, payload));
			})
			.catch(error => this.#fail(errorMessage(error), CLOSE_PROTOCOL));
		return this.#sendChain;
	}

	close(code: number, reason: string): void {
		if (this.#state === "closed") return;
		this.dispose();
		this.ws.close(code, reason);
	}

	dispose(): void {
		if (this.#state === "closed") return;
		this.#state = "closed";
		clearTimeout(this.#timer);
		for (const unsubscribe of this.#subscriptions.values()) unsubscribe();
		this.#subscriptions.clear();
		this.#closeAudio();
		if (this.#device) this.gateway.sessionClosed(this.#device.id, this);
	}

	#fail(reason: string, code: number): void {
		if (code === CLOSE_UNAUTHORIZED) this.gateway.authFailed(this.ws.data.ip);
		this.close(code, reason.slice(0, 120));
	}

	async #handle(message: string | Buffer): Promise<void> {
		switch (this.#state) {
			case "closed":
				return;
			case "hello":
				if (typeof message !== "string") return this.#fail("expected hello", CLOSE_PROTOCOL);
				return this.#onHello(message);
			default: {
				if (typeof message === "string") return this.#fail("expected sealed frame", CLOSE_PROTOCOL);
				const { type, payload } = await this.#channel!.open(new Uint8Array(message));
				if (this.#state === "auth") {
					if (type !== FRAME_JSON) return this.#fail("expected auth", CLOSE_PROTOCOL);
					return this.#onAuth(SealedChannel.parseJson(payload));
				}
				if (this.#state === "pair_wait") return;
				if (type === FRAME_MIC_OPUS) return this.#onMic(payload);
				if (type !== FRAME_JSON) return this.#fail("unknown frame type", CLOSE_PROTOCOL);
				return this.#onClientMessage(SealedChannel.parseJson(payload) as ClientMessage);
			}
		}
	}

	async #onHello(text: string): Promise<void> {
		let hello: HelloFrame;
		try {
			hello = JSON.parse(text) as HelloFrame;
		} catch {
			return this.#fail("bad hello", CLOSE_PROTOCOL);
		}
		if (
			hello?.t !== "hello" ||
			hello.v !== 1 ||
			(hello.mode !== "session" && hello.mode !== "pair") ||
			typeof hello.cEph !== "string" ||
			typeof hello.cNonce !== "string" ||
			fromB64u(hello.cNonce).length !== 32
		) {
			return this.#fail("bad hello", CLOSE_PROTOCOL);
		}
		if (hello.mode === "session") {
			const device = typeof hello.deviceId === "string" ? this.gateway.store.active(hello.deviceId) : undefined;
			if (!device) return this.#fail("unauthorized", CLOSE_UNAUTHORIZED);
			this.#device = device;
			this.#uv = !(device.unlockedUntil && device.unlockedUntil > Date.now());
		} else {
			const pairing = this.gateway.pairingFor(hello.pairingId);
			if (!pairing) return this.#fail("unauthorized", CLOSE_UNAUTHORIZED);
			this.#pairing = pairing;
			this.#uv = true;
		}
		const { frame, th, ephemeral } = await this.gateway.challenge(this.ws.data.origin, hello, this.#uv);
		this.#hello = hello;
		this.#th = th;
		this.#channel = new SealedChannel(await deriveSessionKeys("server", ephemeral, hello.cEph, th), "server");
		this.#state = "auth";
		this.ws.send(JSON.stringify(frame));
	}

	async #onAuth(frame: unknown): Promise<void> {
		const th = this.#th!;
		if (this.#hello!.mode === "pair") return this.#onPair(frame as PairFrame, th);
		const auth = frame as AuthFrame;
		const device = this.gateway.store.active(this.#device!.id);
		if (!device || auth?.t !== "auth") return this.#fail("unauthorized", CLOSE_UNAUTHORIZED);
		const deviceKey = await importEcdsaPublic(device.deviceKey);
		const sigOk = typeof auth.deviceSig === "string" && (await ecdsaVerify(deviceKey, th, auth.deviceSig));
		const expectedMac = await hmacSha256(new Uint8Array(Buffer.from(device.tokenHash, "hex")), th);
		const macOk =
			typeof auth.tokenMac === "string" &&
			device.tokenHash !== "" &&
			bytesEqual(fromB64u(auth.tokenMac), expectedMac);
		if (!sigOk || !macOk) return this.#fail("unauthorized", CLOSE_UNAUTHORIZED);
		let unlockedUntil = device.unlockedUntil ?? 0;
		if (this.#uv) {
			if (!auth.webauthn) return this.#fail("unauthorized", CLOSE_UNAUTHORIZED);
			try {
				const signCount = verifyAssertion(auth.webauthn, device.credential, th, this.gateway.allowedOrigins);
				unlockedUntil = Date.now() + UNLOCK_WINDOW_MS;
				this.gateway.store.update(device.id, { credential: { ...device.credential, signCount }, unlockedUntil });
			} catch (error) {
				if (error instanceof WebAuthnError) return this.#fail("unauthorized", CLOSE_UNAUTHORIZED);
				throw error;
			}
		}
		this.#device = this.gateway.store.active(device.id)!;
		this.gateway.store.update(device.id, { lastSeenAt: new Date().toISOString() });
		this.#state = "ready";
		clearTimeout(this.#timer);
		this.gateway.sessionOpened(device.id, this);
		const cacheKeys: Record<string, string> = {
			[GLOBAL_CACHE_SCOPE]: this.gateway.store.cacheKey(device.id, GLOBAL_CACHE_SCOPE),
		};
		try {
			const personas = await this.gateway.options.backend.call("council.persona.list", {}, this.#caller);
			for (const persona of personas) cacheKeys[persona.id] = this.gateway.store.cacheKey(device.id, persona.id);
		} catch {
			// Persona keys are also served on demand (`cache_key`); a daemon hiccup must not block the session.
		}
		await this.send({
			t: "ready",
			deviceId: device.id,
			install: this.gateway.options.install,
			version: this.gateway.options.version,
			cacheKeys,
			vapidPublicKey: this.gateway.pusher?.publicKey ?? null,
			endpoints: this.gateway.endpoints,
			unlockedUntil,
		});
	}

	async #onPair(frame: PairFrame, th: Uint8Array<ArrayBuffer>): Promise<void> {
		const pairing = this.#pairing!;
		if (pairing.state !== "open" || pairing.expiresAt < Date.now())
			return this.#fail("unauthorized", CLOSE_UNAUTHORIZED);
		const reject = () => {
			this.gateway.pairingFailed(pairing);
			this.#fail("unauthorized", CLOSE_UNAUTHORIZED);
		};
		if (
			frame?.t !== "pair" ||
			typeof frame.deviceName !== "string" ||
			typeof frame.deviceKey !== "string" ||
			typeof frame.mac !== "string" ||
			!frame.webauthn
		) {
			return reject();
		}
		const expectedMac = await hmacSha256(
			pairing.secret,
			await pairingMacInput(th, frame.deviceKey, frame.webauthn.publicKey),
		);
		if (!bytesEqual(fromB64u(frame.mac), expectedMac)) return reject();
		let deviceKey: CryptoKey;
		try {
			deviceKey = await importEcdsaPublic(frame.deviceKey);
		} catch {
			return reject();
		}
		if (!(await ecdsaVerify(deviceKey, th, frame.deviceSig))) return reject();
		let credential: DeviceRecord["credential"];
		try {
			credential = verifyRegistration(frame.webauthn, th, this.gateway.allowedOrigins);
		} catch {
			return reject();
		}
		this.#state = "pair_wait";
		const name =
			frame.deviceName
				.replace(/[\u0000-\u001f\u007f]/g, "")
				.trim()
				.slice(0, 64) || "Телефон";
		// pair_pending is queued before the desktop sees the request, so the phone shows the SAS before "paired".
		const pending = this.send({ t: "pair_pending", sas: this.#channel!.keys.sas });
		this.gateway.pairingRequested(
			pairing,
			this,
			{ name, deviceKey: frame.deviceKey, credential },
			this.#channel!.keys.sas,
		);
		await pending;
	}

	async #reply(id: number, result: unknown): Promise<void> {
		await this.send({ t: "result", id, result });
	}

	async #error(id: number, code: number, message: string): Promise<void> {
		await this.send({ t: "error", id, error: { code, message } });
	}

	async #onClientMessage(message: ClientMessage): Promise<void> {
		if (!message || typeof message.id !== "number") return this.#fail("bad message", CLOSE_PROTOCOL);
		// Re-check revocation on every message: a revoked device loses access immediately.
		const device = this.gateway.store.active(this.#device!.id);
		if (!device) return this.#fail("device revoked", CLOSE_REVOKED);
		this.#device = device;
		switch (message.t) {
			case "rpc":
				return this.#onRpc(message);
			case "subscribe": {
				if (!Array.isArray(message.topics)) return this.#error(message.id, GATEWAY_ERRORS.badRequest, "topics");
				const topics = message.topics.filter(
					(t): t is CouncilEventTopic =>
						typeof t === "string" &&
						Object.hasOwn(PHONE_EVENT_TOPICS, t) &&
						PHONE_EVENT_TOPICS[t as CouncilEventTopic],
				);
				const subscriptionId = crypto.randomUUID();
				const unsubscribe = this.gateway.options.backend.subscribe(topics, (event: CouncilEvent) => {
					const safe = this.gateway.residency.event(event);
					if (safe) void this.send({ t: "event", subscriptionId, event: safe });
				});
				this.#subscriptions.set(subscriptionId, unsubscribe);
				return this.#reply(message.id, { subscriptionId, topics });
			}
			case "unsubscribe": {
				this.#subscriptions.get(message.subscriptionId)?.();
				this.#subscriptions.delete(message.subscriptionId);
				return this.#reply(message.id, { ok: true });
			}
			case "push_subscribe": {
				const pusher = this.gateway.pusher;
				if (!pusher)
					return this.#error(message.id, GATEWAY_ERRORS.denied, "push is disabled (local install or settings)");
				const sub = message.subscription;
				if (
					!sub ||
					typeof sub.endpoint !== "string" ||
					!isAllowedPushEndpoint(sub.endpoint) ||
					typeof sub.keys?.p256dh !== "string" ||
					typeof sub.keys?.auth !== "string"
				) {
					return this.#error(message.id, GATEWAY_ERRORS.badRequest, "push endpoint not allowed");
				}
				this.gateway.store.update(device.id, {
					push: { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } },
				});
				return this.#reply(message.id, { ok: true });
			}
			case "push_unsubscribe":
				this.gateway.store.update(device.id, { push: undefined });
				return this.#reply(message.id, { ok: true });
			case "call_audio_open":
				return this.#openAudio(message.id, message.callId);
			case "call_audio_close":
				this.#closeAudio();
				return this.#reply(message.id, { ok: true });
			case "cache_key": {
				if (typeof message.scope !== "string") return this.#error(message.id, GATEWAY_ERRORS.badRequest, "scope");
				if (message.scope !== GLOBAL_CACHE_SCOPE) {
					try {
						await this.gateway.options.backend.call("council.persona.get", { id: message.scope }, this.#caller);
					} catch {
						return this.#error(message.id, GATEWAY_ERRORS.badRequest, "unknown persona");
					}
				}
				return this.#reply(message.id, {
					scope: message.scope,
					key: this.gateway.store.cacheKey(device.id, message.scope),
				});
			}
			case "upload":
				return this.#onUpload(message);
			default:
				return this.#error((message as { id: number }).id, GATEWAY_ERRORS.methodNotFound, "unknown message");
		}
	}

	async #onRpc(message: Extract<ClientMessage, { t: "rpc" }>): Promise<void> {
		const { id, method, params } = message;
		if (typeof method !== "string" || !isCouncilMethod(method)) {
			return this.#error(id, GATEWAY_ERRORS.methodNotFound, `unknown method ${String(method)}`);
		}
		const caller = this.#caller;
		const backend = this.gateway.options.backend;
		let tier = baseTier(method);
		try {
			if (method === "council.controls.set" && params && typeof params === "object") {
				const p = params as { personaId?: string; controls?: Partial<Controls> };
				const current = await backend.call(
					"council.controls.get",
					p.personaId ? { personaId: p.personaId } : {},
					caller,
				);
				tier = controlsSetTier(current, p.controls ?? {});
			}
		} catch (error) {
			return this.#error(id, GATEWAY_ERRORS.internal, errorMessage(error));
		}
		let presenceVerified = false;
		if (tier === "presence" && message.presence) {
			try {
				const signCount = await this.gateway.presence.verify(
					message.presence,
					this.#device!,
					method,
					params,
					this.gateway.allowedOrigins,
				);
				this.gateway.store.update(this.#device!.id, { credential: { ...this.#device!.credential, signCount } });
				presenceVerified = true;
				caller.presence = { proofId: message.presence.id, verifiedAt: Date.now() };
			} catch (error) {
				if (error instanceof PresenceError) return this.#error(id, GATEWAY_ERRORS.presenceRequired, error.message);
				throw error;
			}
		}
		const decision = decidePhoneCall(method, params, tier, presenceVerified, file =>
			this.gateway.isOwnUpload(caller.deviceId, file),
		);
		if (!decision.ok) {
			return this.#error(
				id,
				decision.presenceRequired ? GATEWAY_ERRORS.presenceRequired : GATEWAY_ERRORS.denied,
				decision.reason,
			);
		}
		try {
			const result = await backend.call(method, params as never, caller);
			return this.#reply(id, this.gateway.residency.result(method, result));
		} catch (error) {
			const code =
				error && typeof error === "object" && "code" in error && typeof error.code === "number"
					? error.code
					: GATEWAY_ERRORS.internal;
			return this.#error(id, code, errorMessage(error));
		}
	}

	async #onUpload(message: Extract<ClientMessage, { t: "upload" }>): Promise<void> {
		const device = this.#device!;
		let entry = message.uploadId ? this.#uploads.get(message.uploadId) : undefined;
		if (message.uploadId && !entry) return this.#error(message.id, GATEWAY_ERRORS.badRequest, "unknown upload");
		let data: Uint8Array;
		try {
			data = fromB64u(message.data);
		} catch {
			return this.#error(message.id, GATEWAY_ERRORS.badRequest, "data");
		}
		let uploadId = message.uploadId;
		if (!entry) {
			const dir = this.gateway.uploadDir(device.id);
			fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
			const ext = (path
				.extname(String(message.name ?? ""))
				.toLowerCase()
				.match(/^\.[a-z0-9]{1,8}$/) ?? [""])[0];
			uploadId = crypto.randomUUID();
			entry = { file: path.join(dir, `${uploadId}${ext}`), bytes: 0 };
			this.#uploads.set(uploadId, entry);
			fs.writeFileSync(entry.file, new Uint8Array(0), { mode: 0o600 });
		}
		entry.bytes += data.length;
		if (entry.bytes > MAX_UPLOAD_BYTES) {
			fs.rmSync(entry.file, { force: true });
			this.#uploads.delete(uploadId!);
			return this.#error(message.id, GATEWAY_ERRORS.badRequest, "upload too large");
		}
		fs.appendFileSync(entry.file, data);
		if (!message.final) return this.#reply(message.id, { uploadId });
		this.#uploads.delete(uploadId!);
		return this.#reply(message.id, { uploadId, path: entry.file });
	}

	async #openAudio(id: number, callId: string): Promise<void> {
		if (typeof callId !== "string") return this.#error(id, GATEWAY_ERRORS.badRequest, "callId");
		this.#closeAudio();
		let decoder: OpusDecoder | undefined;
		let encoder: OpusEncoder | undefined;
		try {
			decoder = new OpusDecoder();
			encoder = new OpusEncoder();
			const chunker = new FrameChunker();
			const enc = encoder;
			const link = this.gateway.options.backend.attachCallAudio(callId, this.#caller, pcm => {
				chunker.push(pcm, frame => {
					const packet = enc.encode(frame);
					void this.#sendSealed(FRAME_SPEAKER_OPUS, packet);
				});
			});
			this.#audio = { link, decoder, encoder, chunker };
			return this.#reply(id, { ok: true, frameSamples: OPUS_FRAME_SAMPLES });
		} catch (error) {
			decoder?.close();
			encoder?.close();
			return this.#error(id, GATEWAY_ERRORS.internal, errorMessage(error));
		}
	}

	#onMic(packet: Uint8Array): void {
		if (!this.#audio) return;
		this.#audio.link.mic(this.#audio.decoder.decode(packet));
	}

	#closeAudio(): void {
		if (!this.#audio) return;
		this.#audio.link.close();
		this.#audio.decoder.close();
		this.#audio.encoder.close();
		this.#audio = undefined;
	}
}

/** Starts the gateway; throws GatewayConfigError on invalid bind settings. */
export async function startCouncilGateway(opts: CouncilGatewayOptions): Promise<CouncilGatewayHandle> {
	if (!opts.settings.enabled) throw new Error("council.gateway.enabled is false");
	return CouncilGateway.start(opts);
}
