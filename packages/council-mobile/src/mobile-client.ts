/**
 * CouncilClient over the WSS gateway for the Android PWA. Reuses the desktop council store/components unchanged.
 * Connection: confirmed endpoints only (stored at pairing); biometric unlock when the gateway asks for it;
 * reconnect with backoff; offline chat sends wait in an outbox and are acknowledged through onOutboxAck.
 */
import type {
	CouncilClient,
	CouncilClientBootstrap,
	CouncilErrorShape,
	CouncilPlatform,
	CouncilSnapshot,
	ConnectionState,
	PickKind,
	CouncilAttachment,
} from "@oh-my-pi/omp-desktop/src/council/client";
import { CouncilError } from "@oh-my-pi/omp-desktop/src/council/client";
import {
	GatewayClosedError,
	GatewayRpcError,
	GatewaySession,
	type PairedDevice,
	type PhoneAuthenticator,
	type WebSocketFactory,
} from "@oh-my-pi/pi-coding-agent/council/gateway/client";
import { type GatewayEndpoint, toB64u } from "@oh-my-pi/pi-coding-agent/council/gateway/protocol";
import type { CouncilEvent, CouncilEventTopic, CouncilStatus } from "@oh-my-pi/pi-coding-agent/council/ipc-protocol";
import type { Chat, ChatMessage, Install, Persona } from "@oh-my-pi/pi-coding-agent/council/types";
import { CacheVault, GLOBAL_SCOPE } from "./cache-vault";
import { PhoneCallAudio } from "./call-audio";

/** Timer handles are numbers in the browser and objects in Bun (tests). */
type TimerHandle = ReturnType<typeof setTimeout>;

const PHONE_TOPICS: CouncilEventTopic[] = [
	"chat",
	"activity",
	"call",
	"controls",
	"notifications",
	"routines",
	"status",
];
const CONNECT_TIMEOUT_MS = 90_000;
const MAX_BACKOFF_MS = 30_000;
const UPLOAD_CHUNK_BYTES = 512 * 1024;
const PERSIST_DEBOUNCE_MS = 800;
/** Gateway close codes (server.ts). */
const CLOSE_UNAUTHORIZED = 4401;
const CLOSE_REVOKED = 4403;

interface GlobalRecord {
	install: Install;
	savedAt: string;
	chats: Chat[];
	personaIds: string[];
	status: CouncilStatus | null;
}

interface OutboxEntry {
	params: Record<string, unknown>;
	clientMessageId: string;
}

export interface MobileClientHooks {
	/** The gateway reports endpoints different from the confirmed ones; the UI must ask before adopting them. */
	onEndpointsOffered?(offered: GatewayEndpoint[]): void;
	/** The device was revoked on the desktop (local data already wiped). */
	onRevoked?(): void;
}

export interface MobileClientOptions {
	device: PairedDevice;
	authenticator: PhoneAuthenticator;
	vault: CacheVault;
	hooks?: MobileClientHooks;
	socketFactory?: WebSocketFactory;
	/** File picker (DOM); absent in tests. */
	pickFiles?(kind: PickKind): Promise<File[]>;
	/** Push registration (service worker); absent in tests. */
	pushSubscribe?(vapidPublicKey: string): Promise<PushSubscriptionJSON | null>;
}

function toCouncilError(error: unknown): CouncilError {
	if (error instanceof CouncilError) return error;
	if (error instanceof GatewayRpcError) {
		return new CouncilError({ code: error.code, message: error.message, data: { reason: error.message } });
	}
	if (error instanceof GatewayClosedError) return new CouncilError({ code: "offline", message: error.message });
	return new CouncilError({ code: "other", message: error instanceof Error ? error.message : String(error) });
}

export class MobileCouncilClient implements CouncilClient {
	readonly platform: CouncilPlatform;
	#session: GatewaySession | null = null;
	#connecting: Promise<GatewaySession | null> | null = null;
	#connection: ConnectionState;
	#backoff = 1000;
	#retryTimer: TimerHandle | null = null;
	#stopped = false;
	readonly #eventListeners = new Set<(event: CouncilEvent) => void>();
	readonly #connectionListeners = new Set<(state: ConnectionState) => void>();
	readonly #ackListeners = new Set<
		(ack: { clientMessageId: string; message?: ChatMessage; error?: CouncilErrorShape }) => void
	>();
	readonly #outbox: OutboxEntry[] = [];
	readonly #chats = new Map<string, Chat>();
	readonly #messages = new Map<string, ChatMessage[]>();
	readonly #dirtyChats = new Set<string>();
	#persistTimer: TimerHandle | null = null;
	#global: GlobalRecord | null = null;
	#audio: { callId: string; audio: PhoneCallAudio } | null = null;

	constructor(private readonly opts: MobileClientOptions) {
		this.#connection = { status: "connecting", install: "main", since: Date.now() };
		this.platform = {
			kind: "mobile",
			saveVoiceNote: async audio => this.#upload(audio, `voice-note.${audio.type.includes("ogg") ? "ogg" : "webm"}`),
			// Desktop media paths are not served to the phone; components fall back to transcripts and names.
			mediaUrl: () => "",
			pickFiles: opts.pickFiles
				? async kind => {
						const files = await opts.pickFiles!(kind);
						const out: CouncilAttachment[] = [];
						for (const file of files) {
							out.push({
								path: await this.#upload(file, file.name),
								mime: file.type || "application/octet-stream",
								name: file.name,
							});
						}
						return out;
					}
				: undefined,
			clearLocalCache: async () => {
				await opts.vault.wipe();
				this.#messages.clear();
				this.#global = null;
				return this.#snapshot();
			},
		};
	}

	// ── connection ────────────────────────────────────────────────────────────

	#setConnection(status: ConnectionState["status"], detail?: string): void {
		const install = this.#session?.ready.install ?? this.#connection.install;
		this.#connection = { status, install, since: Date.now(), ...(detail ? { detail } : {}) };
		for (const listener of this.#connectionListeners) listener(this.#connection);
	}

	#connect(): Promise<GatewaySession | null> {
		if (this.#session) return Promise.resolve(this.#session);
		if (this.#connecting) return this.#connecting;
		this.#connecting = this.#tryEndpoints().finally(() => {
			this.#connecting = null;
		});
		return this.#connecting;
	}

	async #tryEndpoints(): Promise<GatewaySession | null> {
		this.#setConnection("connecting");
		let lastError: unknown;
		for (const endpoint of this.opts.device.endpoints) {
			try {
				const session = await GatewaySession.connect({
					device: this.opts.device,
					origin: endpoint.origin,
					authenticator: this.opts.authenticator,
					socketFactory: this.opts.socketFactory,
					events: {
						onEvent: (_id, event) => this.#onEvent(event as CouncilEvent),
						onCacheRevoked: scopes => void this.opts.vault.revokeScopes(scopes),
						onRevoked: () => void this.#revoked(),
						onSpeakerOpus: packet => this.#audio?.audio.receive(packet),
						onClose: error => this.#onClose(error),
					},
				});
				await this.#onReady(session);
				return session;
			} catch (error) {
				lastError = error;
				if (
					error instanceof GatewayClosedError &&
					(error.code === CLOSE_UNAUTHORIZED || error.code === CLOSE_REVOKED)
				) {
					if (error.code === CLOSE_REVOKED) await this.#revoked();
					else this.#setConnection("unauthorized", "Телефон не связан с компьютером — свяжите заново");
					this.#stopped = true;
					return null;
				}
			}
		}
		this.#setConnection("offline", lastError instanceof Error ? lastError.message : undefined);
		this.#scheduleRetry();
		return null;
	}

	async #onReady(session: GatewaySession): Promise<void> {
		this.#session = session;
		this.#backoff = 1000;
		this.opts.vault.setKeys(session.ready.cacheKeys);
		await session.request({ t: "subscribe", topics: PHONE_TOPICS });
		const confirmed = new Set(this.opts.device.endpoints.map(e => e.origin));
		const offered = session.ready.endpoints;
		if (offered.length !== confirmed.size || offered.some(e => !confirmed.has(e.origin))) {
			this.opts.hooks?.onEndpointsOffered?.(offered);
		}
		if (session.ready.vapidPublicKey && this.opts.pushSubscribe) {
			const sub = await this.opts.pushSubscribe(session.ready.vapidPublicKey).catch(() => null);
			if (sub?.endpoint && sub.keys?.p256dh && sub.keys.auth) {
				await session
					.request({
						t: "push_subscribe",
						subscription: { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } },
					})
					.catch(() => undefined);
			}
		}
		this.#setConnection("online");
		await this.#flushOutbox();
	}

	#onClose(error: GatewayClosedError): void {
		this.#session = null;
		this.#stopAudio();
		this.opts.vault.lock();
		if (this.#stopped) return;
		if (error.code === CLOSE_REVOKED) {
			void this.#revoked();
			return;
		}
		this.#setConnection("offline", error.reason || undefined);
		this.#scheduleRetry();
	}

	#scheduleRetry(): void {
		if (this.#stopped || this.#retryTimer) return;
		const delay = this.#backoff;
		this.#backoff = Math.min(this.#backoff * 2, MAX_BACKOFF_MS);
		this.#retryTimer = setTimeout(() => {
			this.#retryTimer = null;
			void this.#connect();
		}, delay);
	}

	async #revoked(): Promise<void> {
		this.#stopped = true;
		await this.opts.vault.wipe();
		this.#messages.clear();
		this.#setConnection("unauthorized", "Устройство отозвано на компьютере");
		this.opts.hooks?.onRevoked?.();
	}

	async retry(): Promise<void> {
		clearTimeout(this.#retryTimer ?? undefined);
		this.#retryTimer = null;
		this.#stopped = false;
		this.#backoff = 1000;
		await this.#connect();
	}

	close(): void {
		this.#stopped = true;
		clearTimeout(this.#retryTimer ?? undefined);
		this.#session?.close();
	}

	// ── snapshot (encrypted cache) ───────────────────────────────────────────

	async #snapshot(): Promise<CouncilSnapshot> {
		const global = this.#global ?? (await this.opts.vault.get<GlobalRecord>("global"));
		this.#global = global ?? null;
		const personas: Persona[] = [];
		const messages: Record<string, ChatMessage[]> = {};
		for (const id of global?.personaIds ?? []) {
			const persona = await this.opts.vault.get<Persona>(`persona:${id}`);
			if (persona) personas.push(persona);
		}
		for (const chat of global?.chats ?? []) {
			this.#chats.set(chat.id, chat);
			const list = await this.opts.vault.get<ChatMessage[]>(`messages:${chat.id}`);
			if (list) {
				messages[chat.id] = list;
				this.#messages.set(chat.id, list);
			}
		}
		return {
			install: global?.install ?? this.#connection.install,
			savedAt: global?.savedAt ?? null,
			personas,
			chats: global?.chats ?? [],
			messages,
			status: global?.status ?? null,
			settings: {},
		};
	}

	async #saveGlobal(patch: Partial<GlobalRecord>): Promise<void> {
		this.#global = {
			install: this.#session?.ready.install ?? "main",
			chats: [],
			personaIds: [],
			status: null,
			...this.#global,
			...patch,
			savedAt: new Date().toISOString(),
		};
		await this.opts.vault.put("global", [GLOBAL_SCOPE], this.#global);
	}

	#chatScopes(chatId: string): string[] {
		const chat = this.#chats.get(chatId);
		return chat && chat.personaIds.length > 0 ? chat.personaIds : [GLOBAL_SCOPE];
	}

	#schedulePersist(chatId: string): void {
		this.#dirtyChats.add(chatId);
		if (this.#persistTimer) return;
		this.#persistTimer = setTimeout(() => void this.flushCache(), PERSIST_DEBOUNCE_MS);
	}

	/** Writes pending chat histories to the encrypted cache now (also called when the page is hidden). */
	async flushCache(): Promise<void> {
		clearTimeout(this.#persistTimer ?? undefined);
		this.#persistTimer = null;
		const ids = [...this.#dirtyChats];
		this.#dirtyChats.clear();
		await Promise.all(
			ids.map(id =>
				this.opts.vault.put(`messages:${id}`, this.#chatScopes(id), (this.#messages.get(id) ?? []).slice(-200)),
			),
		);
	}

	async #remember(method: string, params: unknown, result: unknown): Promise<void> {
		switch (method) {
			case "council.persona.list": {
				const personas = result as Persona[];
				for (const persona of personas) await this.opts.vault.put(`persona:${persona.id}`, [persona.id], persona);
				await this.#saveGlobal({ personaIds: personas.map(p => p.id) });
				return;
			}
			case "council.chat.list": {
				const chats = result as Chat[];
				for (const chat of chats) this.#chats.set(chat.id, chat);
				await this.#saveGlobal({ chats });
				return;
			}
			case "council.status":
				await this.#saveGlobal({ status: result as CouncilStatus });
				return;
			case "council.chat.history": {
				const { chatId } = params as { chatId: string };
				this.#messages.set(chatId, result as ChatMessage[]);
				this.#schedulePersist(chatId);
				return;
			}
		}
	}

	#upsertMessage(message: ChatMessage): void {
		const list = this.#messages.get(message.chatId) ?? [];
		const index = list.findIndex(m => m.id === message.id);
		const next = index >= 0 ? list.map((m, i) => (i === index ? message : m)) : [...list, message];
		this.#messages.set(message.chatId, next);
		this.#schedulePersist(message.chatId);
	}

	#onEvent(event: CouncilEvent): void {
		if (event.topic === "chat") this.#upsertMessage(event.message);
		if (event.topic === "call" && event.state === "ended" && this.#audio?.callId === event.callId) this.#stopAudio();
		for (const listener of this.#eventListeners) listener(event);
	}

	// ── CouncilClient ─────────────────────────────────────────────────────────

	async bootstrap(): Promise<CouncilClientBootstrap> {
		const timeout = Promise.withResolvers<void>();
		const timer = setTimeout(timeout.resolve, CONNECT_TIMEOUT_MS);
		await Promise.race([this.#connect(), timeout.promise]);
		clearTimeout(timer);
		return {
			role: "main",
			call: null,
			snapshot: this.#connection.status === "online" ? await this.#snapshot() : await this.#emptySnapshot(),
			connection: this.#connection,
			theme: null,
		};
	}

	async #emptySnapshot(): Promise<CouncilSnapshot> {
		return {
			install: this.#connection.install,
			savedAt: null,
			personas: [],
			chats: [],
			messages: {},
			status: null,
			settings: {},
		};
	}

	async #requireSession(): Promise<GatewaySession> {
		const session = this.#session ?? (await this.#connect());
		if (!session)
			throw new CouncilError({ code: "offline", message: this.#connection.detail ?? "Нет связи с компьютером" });
		return session;
	}

	call: CouncilClient["call"] = async (method, params) => {
		if (method === "council.chat.send") return this.#send(params as Record<string, unknown>) as never;
		try {
			const session = await this.#requireSession();
			const result = await session.call(method, params);
			void this.#remember(method, params, result);
			return result as never;
		} catch (error) {
			throw toCouncilError(error);
		}
	};

	presence: CouncilClient["presence"] = async (method, params) => {
		try {
			const session = await this.#requireSession();
			const result = await session.presenceCall(method, params);
			if (method === "council.call.start") await this.#startAudio(session, (result as { callId: string }).callId);
			return result as never;
		} catch (error) {
			throw toCouncilError(error);
		}
	};

	async #send(params: Record<string, unknown>): Promise<ChatMessage> {
		const clientMessageId = String(params.clientMessageId);
		const session = this.#session;
		if (!session) {
			this.#outbox.push({ params, clientMessageId });
			void this.#connect();
			throw new CouncilError({ code: "offline", message: "Сообщение отправится, когда появится связь" });
		}
		try {
			const message = await session.call<ChatMessage>("council.chat.send", params);
			this.#upsertMessage(message);
			return message;
		} catch (error) {
			if (error instanceof GatewayClosedError) {
				this.#outbox.push({ params, clientMessageId });
				throw toCouncilError(error);
			}
			throw toCouncilError(error);
		}
	}

	async #flushOutbox(): Promise<void> {
		while (this.#outbox.length > 0 && this.#session) {
			const entry = this.#outbox.shift()!;
			try {
				const message = await this.#session.call<ChatMessage>("council.chat.send", entry.params);
				this.#upsertMessage(message);
				for (const listener of this.#ackListeners) listener({ clientMessageId: entry.clientMessageId, message });
			} catch (error) {
				if (error instanceof GatewayClosedError) {
					this.#outbox.unshift(entry);
					return;
				}
				const shape = toCouncilError(error);
				for (const listener of this.#ackListeners) {
					listener({
						clientMessageId: entry.clientMessageId,
						error: { code: shape.code, message: shape.message },
					});
				}
			}
		}
	}

	subscribe(listener: (event: CouncilEvent) => void): () => void {
		this.#eventListeners.add(listener);
		return () => this.#eventListeners.delete(listener);
	}

	onConnection(listener: (state: ConnectionState) => void): () => void {
		this.#connectionListeners.add(listener);
		return () => this.#connectionListeners.delete(listener);
	}

	onOutboxAck(
		listener: (ack: { clientMessageId: string; message?: ChatMessage; error?: CouncilErrorShape }) => void,
	): () => void {
		this.#ackListeners.add(listener);
		return () => this.#ackListeners.delete(listener);
	}

	// ── uploads and calls ─────────────────────────────────────────────────────

	async #upload(blob: Blob, name: string): Promise<string> {
		const session = await this.#requireSession();
		const bytes = new Uint8Array(await blob.arrayBuffer());
		let uploadId: string | undefined;
		for (let offset = 0; offset === 0 || offset < bytes.length; offset += UPLOAD_CHUNK_BYTES) {
			const chunk = bytes.subarray(offset, offset + UPLOAD_CHUNK_BYTES);
			const final = offset + UPLOAD_CHUNK_BYTES >= bytes.length;
			const reply = await session.request<{ uploadId: string; path?: string }>({
				t: "upload",
				...(uploadId ? { uploadId } : {}),
				name,
				mime: blob.type || "application/octet-stream",
				data: toB64u(chunk),
				final,
			} as never);
			uploadId = reply.uploadId;
			if (final) {
				if (!reply.path) throw new CouncilError({ code: "other", message: "upload failed" });
				return reply.path;
			}
		}
		throw new CouncilError({ code: "other", message: "upload failed" });
	}

	async #startAudio(session: GatewaySession, callId: string): Promise<void> {
		this.#stopAudio();
		if (!PhoneCallAudio.supported()) return;
		await session.request({ t: "call_audio_open", callId });
		const audio = new PhoneCallAudio();
		this.#audio = { callId, audio };
		await audio.start({ sendMic: packet => void session.sendMicOpus(packet) });
	}

	#stopAudio(): void {
		if (!this.#audio) return;
		this.#audio.audio.stop();
		this.#audio = null;
		void this.#session?.request({ t: "call_audio_close" }).catch(() => undefined);
	}

	/** Local mic mute (in addition to the daemon's mute control). */
	setCallMuted(muted: boolean): void {
		if (this.#audio) this.#audio.audio.muted = muted;
	}
}
