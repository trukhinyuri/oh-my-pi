/** Council renderer state: one external store fed by the snapshot (cold start) and live daemon events. */
import type { CouncilEvent, CouncilStatus } from "@oh-my-pi/pi-coding-agent/council/ipc-protocol";
import type {
	Chat,
	ChatMessage,
	Controls,
	Install,
	Persona,
	PersonaActivity,
} from "@oh-my-pi/pi-coding-agent/council/types";
import { useSyncExternalStore } from "react";
import type { ConnectionState, CouncilClient, CouncilSnapshot, CouncilTheme, PolkitState } from "./client";
import { CouncilError } from "./client";

export const NO_CONTROLS: Controls = { mute: false, deaf: false, blind: false, dnd: false, paused: false };
export const MAX_PINNED_MESSAGES = 3;
export const MAX_PINNED_CHATS = 3;
export const EDIT_WINDOW_MS = 15 * 60_000;
/** Activities in which a persona is still producing a reply (typing row, "Stop now"). */
export const BUSY_ACTIVITIES: Partial<Record<PersonaActivity, true>> = {
	ack: true,
	thinking: true,
	speaking: true,
	working: true,
};
/**
 * A reply in flight in the open chat with no event for this long is checked against the daemon. Events are not
 * replayed (a dropped or dead subscription loses them for good), so the open chat must converge without them.
 */
export const RECONCILE_QUIET_MS = 15_000;

export type Route =
	| { name: "chats"; chatId?: string; threadId?: string }
	| { name: "call"; callId: string }
	| { name: "studio"; personaId?: string; template?: boolean }
	| { name: "memory"; personaId?: string }
	| { name: "watch" }
	| { name: "routines" }
	| { name: "missions" }
	| { name: "sessions" }
	| { name: "controls" }
	| { name: "privacy" }
	| { name: "settings" };

export interface Caption {
	id: number;
	personaId?: string;
	text: string;
	final: boolean;
	at: number;
}

export interface VisemeFrame {
	shape: "aa" | "ih" | "ou" | "ee" | "oh" | "sil";
	weight: number;
	at: number;
}

export interface CallState {
	callId: string;
	chatId: string;
	personaIds: string[];
	state: "connecting" | "active" | "reconnecting" | "ended" | "lost";
	startedAt: number;
	activeSince?: number;
	lastEventAt: number;
	captions: Caption[];
	visemes: Record<string, VisemeFrame>;
	ended?: { durationMs: number; transcriptPath: string; rating?: "good" | "bad" };
}

export interface CouncilState {
	ready: boolean;
	fromCache: boolean;
	install: Install;
	connection: ConnectionState;
	theme: CouncilTheme | null;
	personas: Persona[];
	chats: Chat[];
	messages: Record<string, ChatMessage[]>;
	history: Record<string, "idle" | "loading" | "loaded" | "error">;
	activity: Record<string, { activity: PersonaActivity; detail?: string; at: number }>;
	controls: Controls;
	personaControls: Record<string, Controls>;
	status: CouncilStatus | null;
	/** Live capture state from the daemon; null = unknown (offline, cache only, or a daemon without the field). */
	perception: { screen: boolean; mic: boolean } | null;
	call: CallState | null;
	pipOpen: boolean;
	polkit: PolkitState | null;
	toasts: Array<{ id: number; text: string; tone: "info" | "error" | "success" }>;
	route: Route;
	paletteOpen: boolean;
	loadError: string | null;
	/** Phone pairing request awaiting Yuri's SAS comparison (gateway topic). */
	pairRequest: { pairingId: string; deviceName: string; sas: string } | null;
	gatewayRevision: number;
}

type Listener = () => void;

let toastSeq = 0;
let captionSeq = 0;

export function personaIdsOf(chat: Chat | undefined): string[] {
	return chat?.personaIds ?? [];
}

/** The 1:1 chat with a persona (the daemon keeps at most one). */
export function directChatOf(chats: Chat[], personaId: string): Chat | undefined {
	return chats.find(c => c.kind === "direct" && c.personaIds.length === 1 && c.personaIds[0] === personaId);
}

export function sortChats(chats: Chat[], personas: Persona[]): Chat[] {
	const pinnedPersona = new Set(personas.filter(p => p.pinned).map(p => p.id));
	const isPinned = (c: Chat) => c.pinned || (c.kind === "direct" && c.personaIds.some(id => pinnedPersona.has(id)));
	return [...chats].sort((a, b) => {
		const pa = isPinned(a) ? 1 : 0;
		const pb = isPinned(b) ? 1 : 0;
		if (pa !== pb) return pb - pa;
		return (b.lastMessageAt ?? "").localeCompare(a.lastMessageAt ?? "");
	});
}

export function upsertMessage(list: ChatMessage[], message: ChatMessage): ChatMessage[] {
	const index = list.findIndex(m => m.id === message.id);
	if (index === -1) {
		const next = [...list, message];
		next.sort((a, b) => a.at.localeCompare(b.at));
		return next;
	}
	const next = list.slice();
	next[index] = message;
	return next;
}

/**
 * A fetched message list merged with what the store already shows: versions that live events delivered after the
 * fetch started (`newer`) win over the fetched snapshot, and messages still being sent stay.
 */
function mergeFetched(fetched: ChatMessage[], current: ChatMessage[], newer: (id: string) => boolean): ChatMessage[] {
	let merged = fetched;
	for (const local of current) {
		const unsent = local.status === "pending" && !fetched.some(m => m.id === local.id);
		if (unsent || newer(local.id)) merged = upsertMessage(merged, local);
	}
	return merged;
}

/** What a reader of the chat can see change in a message (the daemon re-sends the whole message on every update). */
function messageVersion(m: ChatMessage | undefined): string {
	if (!m) return "";
	return JSON.stringify([
		m.status,
		m.text,
		m.cards?.length ?? 0,
		m.verdictChip?.choice ?? null,
		m.verdictChip?.label ?? null,
		m.editedAt ?? null,
		m.pinned ?? false,
		m.starred ?? false,
		m.reactions,
	]);
}

export class CouncilStore {
	readonly client: CouncilClient;
	#state: CouncilState;
	#listeners = new Set<Listener>();
	#unsubscribe: Array<() => void> = [];
	#pendingLocal = new Map<string, string>(); // clientMessageId → chatId
	#ticker: Timer | undefined;
	/** Count of applied chat/activity events: a fetch started at count N never overwrites what later events set. */
	#eventSeq = 0;
	#messageSeq = new Map<string, number>();
	#activitySeq = new Map<string, number>();
	/** When something was last heard for `chat:<id>` / `persona:<id>`, or `reconcile:<chatId>` last ran (ms). */
	#heardAt = new Map<string, number>();
	#reconciling = new Set<string>();

	constructor(client: CouncilClient, initialRoute: Route = { name: "chats" }) {
		this.client = client;
		this.#state = {
			ready: false,
			fromCache: false,
			install: "main",
			connection: { status: "connecting", install: "main", since: Date.now() },
			theme: null,
			personas: [],
			chats: [],
			messages: {},
			history: {},
			activity: {},
			controls: NO_CONTROLS,
			personaControls: {},
			status: null,
			perception: null,
			call: null,
			pipOpen: false,
			polkit: null,
			toasts: [],
			route: initialRoute,
			paletteOpen: false,
			loadError: null,
			pairRequest: null,
			gatewayRevision: 0,
		};
	}

	getState = (): CouncilState => this.#state;

	subscribe = (listener: Listener): (() => void) => {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	};

	set(patch: Partial<CouncilState> | ((s: CouncilState) => Partial<CouncilState>)): void {
		const delta = typeof patch === "function" ? patch(this.#state) : patch;
		this.#state = { ...this.#state, ...delta };
		for (const listener of this.#listeners) listener();
	}

	/** Paints from the transport snapshot immediately, then refreshes from the daemon in the background. */
	async start(): Promise<{ role: "main" | "pip" }> {
		const boot = await this.client.bootstrap();
		this.#applySnapshot(boot.snapshot, true);
		this.set({ connection: boot.connection, theme: boot.theme, install: boot.connection.install, ready: true });
		if (boot.call) {
			const chat = boot.snapshot.chats.find(c => c.id === boot.call?.chatId);
			this.set({
				call: {
					callId: boot.call.callId,
					chatId: boot.call.chatId,
					personaIds: personaIdsOf(chat),
					state: "active",
					startedAt: boot.call.startedAt,
					activeSince: boot.call.startedAt,
					lastEventAt: Date.now(),
					captions: [],
					visemes: {},
				},
				route: { name: "call", callId: boot.call.callId },
			});
		}
		this.#unsubscribe.push(
			this.client.subscribe(event => this.applyEvent(event)),
			this.client.onConnection(state => {
				const wasOnline = this.#state.connection.status === "online";
				// Offline: the capture state cannot be observed, so it becomes unknown rather than "off".
				this.set({
					connection: state,
					install: state.install,
					...(state.status === "online" ? {} : { perception: null }),
				});
				if (state.status === "online" && !wasOnline) void this.refresh();
				if (state.status !== "online" && this.#state.call && this.#state.call.state !== "ended") {
					this.#patchCall({ state: "reconnecting" });
				}
			}),
			this.client.onOutboxAck(ack => this.#onOutboxAck(ack)),
		);
		if (this.client.onPolkit) this.#unsubscribe.push(this.client.onPolkit(polkit => this.set({ polkit })));
		if (this.client.onTheme) this.#unsubscribe.push(this.client.onTheme(theme => this.set({ theme })));
		if (this.client.onPipState) {
			this.#unsubscribe.push(this.client.onPipState(({ open }) => this.set({ pipOpen: open })));
		}
		if (this.client.onOpenCall) {
			this.#unsubscribe.push(
				this.client.onOpenCall(({ callId }) => {
					if (this.#state.call?.callId === callId) this.navigate({ name: "call", callId });
				}),
			);
		}
		this.#ticker = setInterval(() => {
			this.#checkCallLiveness();
			this.#checkOpenChat();
		}, 1000);
		// A renderer that was hidden or throttled re-reads the open chat when it is looked at again.
		if (typeof document !== "undefined" && typeof window !== "undefined") {
			const onVisible = () => {
				const chatId = this.#state.route.name === "chats" ? this.#state.route.chatId : undefined;
				if (document.visibilityState === "visible" && chatId && this.#state.connection.status === "online")
					void this.reconcile(chatId);
			};
			document.addEventListener("visibilitychange", onVisible);
			window.addEventListener("focus", onVisible);
			this.#unsubscribe.push(() => {
				document.removeEventListener("visibilitychange", onVisible);
				window.removeEventListener("focus", onVisible);
			});
		}
		if (boot.connection.status === "online") void this.refresh();
		return { role: boot.role };
	}

	dispose(): void {
		for (const off of this.#unsubscribe) off();
		this.#unsubscribe = [];
		clearInterval(this.#ticker);
	}

	#applySnapshot(snapshot: CouncilSnapshot, fromCache: boolean): void {
		this.set({
			fromCache,
			install: snapshot.install,
			personas: snapshot.personas,
			chats: snapshot.chats,
			messages: { ...snapshot.messages },
			status: snapshot.status,
			controls: snapshot.status?.controls ?? NO_CONTROLS,
		});
	}

	async refresh(): Promise<void> {
		const since = this.#eventSeq;
		try {
			const [personas, chats, status, controls] = await Promise.all([
				this.client.call("council.persona.list", {}),
				this.client.call("council.chat.list", {}),
				this.client.call("council.status", {}),
				this.client.call("council.controls.get", {}),
			]);
			this.set(s => ({
				personas,
				chats,
				status,
				controls,
				activity: this.#statusActivity(s.activity, status, since),
				perception: status.perception ?? null,
				fromCache: false,
				loadError: null,
			}));
			const openChat = this.#state.route.name === "chats" ? this.#state.route.chatId : undefined;
			if (openChat) void this.loadHistory(openChat, true);
			for (const chat of chats) if (chat.id !== openChat) void this.#prefetchLast(chat.id);
		} catch (err) {
			this.set({ loadError: err instanceof Error ? err.message : String(err) });
		}
	}

	/** Chat-list preview: merges the newest message without marking the full history as loaded. */
	async #prefetchLast(chatId: string): Promise<void> {
		const since = this.#eventSeq;
		try {
			const [last] = await this.client.call("council.chat.history", { chatId, limit: 1 });
			if (last && (this.#messageSeq.get(last.id) ?? 0) <= since)
				this.set(s => ({ messages: { ...s.messages, [chatId]: upsertMessage(s.messages[chatId] ?? [], last) } }));
		} catch {
			// The preview falls back to the cached snapshot.
		}
	}

	async loadHistory(chatId: string, force = false): Promise<void> {
		if (!force && this.#state.history[chatId] === "loaded") return;
		this.set(s => ({ history: { ...s.history, [chatId]: "loading" } }));
		const since = this.#eventSeq;
		try {
			const list = await this.client.call("council.chat.history", { chatId, limit: 200 });
			const newer = (id: string) => (this.#messageSeq.get(id) ?? 0) > since;
			this.set(s => ({
				messages: { ...s.messages, [chatId]: mergeFetched(list, s.messages[chatId] ?? [], newer) },
				history: { ...s.history, [chatId]: "loaded" },
			}));
			const chat = this.#state.chats.find(c => c.id === chatId);
			if (chat && chat.unread > 0) {
				this.set(s => ({ chats: s.chats.map(c => (c.id === chatId ? { ...c, unread: 0 } : c)) }));
			}
		} catch {
			this.set(s => ({ history: { ...s.history, [chatId]: "error" } }));
		}
	}

	applyEvent(event: CouncilEvent): void {
		switch (event.topic) {
			case "chat": {
				const message = event.message;
				this.#messageSeq.set(message.id, ++this.#eventSeq);
				this.#heardAt.set(`chat:${message.chatId}`, Date.now());
				this.set(s => {
					const list = upsertMessage(s.messages[message.chatId] ?? [], message);
					const viewing = s.route.name === "chats" && s.route.chatId === message.chatId;
					const isNewPersonaMessage =
						message.author.type === "persona" &&
						!(s.messages[message.chatId] ?? []).some(m => m.id === message.id);
					const chats = s.chats.map(c =>
						c.id === message.chatId
							? {
									...c,
									lastMessageAt:
										!c.lastMessageAt || c.lastMessageAt < message.at ? message.at : c.lastMessageAt,
									unread: viewing ? 0 : c.unread + (isNewPersonaMessage ? 1 : 0),
								}
							: c,
					);
					return { messages: { ...s.messages, [message.chatId]: list }, chats };
				});
				break;
			}
			case "activity":
				this.#activitySeq.set(event.personaId, ++this.#eventSeq);
				this.#heardAt.set(`persona:${event.personaId}`, Date.now());
				this.set(s => ({
					activity: {
						...s.activity,
						[event.personaId]: { activity: event.activity, detail: event.detail, at: Date.now() },
					},
				}));
				break;
			case "controls":
				if (event.personaId) {
					this.set(s => ({
						personaControls: { ...s.personaControls, [event.personaId as string]: event.controls },
					}));
				} else {
					this.set({ controls: event.controls });
				}
				break;
			case "perception_indicator":
				this.set({ perception: { screen: event.screen, mic: event.mic } });
				break;
			case "status":
				this.set({
					status: event.status,
					controls: event.status.controls,
					perception: event.status.perception ?? this.#state.perception,
				});
				break;
			case "notifications":
				this.set(s => ({
					chats: s.chats.map(c => (c.id === event.chatId ? { ...c, needsAttention: event.urgency !== "low" } : c)),
				}));
				break;
			case "gateway":
				if (event.kind === "pair_request") {
					this.set({ pairRequest: { pairingId: event.pairingId, deviceName: event.deviceName, sas: event.sas } });
				} else {
					this.set(s => ({ pairRequest: null, gatewayRevision: s.gatewayRevision + 1 }));
				}
				break;
			case "routines":
				break;
			case "call":
				this.#onCallEvent(event);
				break;
		}
	}

	#onCallEvent(event: Extract<CouncilEvent, { topic: "call" }>): void {
		const call = this.#state.call;
		if (!call || call.callId !== event.callId) return;
		const now = Date.now();
		const patch: Partial<CallState> = { lastEventAt: now };
		if (event.state !== call.state && call.state !== "ended") {
			patch.state = event.state;
			if (event.state === "active" && !call.activeSince) patch.activeSince = now;
			if (event.state === "ended" && !call.ended) {
				// Ended elsewhere (PiP, phone, daemon): council.call.end is idempotent and returns duration + transcript.
				void this.client
					.call("council.call.end", { callId: call.callId })
					.then(ended =>
						this.#patchCall({ ended: { durationMs: ended.durationMs, transcriptPath: ended.transcriptPath } }),
					)
					.catch(() => this.#patchCall({ ended: { durationMs: now - call.startedAt, transcriptPath: "" } }));
			}
		}
		if (event.caption) {
			const caption = event.caption;
			const captions = call.captions.slice();
			const last = captions.at(-1);
			if (last && !last.final && last.personaId === caption.personaId) {
				captions[captions.length - 1] = { ...last, text: caption.text, final: caption.final, at: now };
			} else {
				captions.push({
					id: ++captionSeq,
					personaId: caption.personaId,
					text: caption.text,
					final: caption.final,
					at: now,
				});
			}
			patch.captions = captions.slice(-40);
		}
		if (event.viseme) {
			patch.visemes = {
				...call.visemes,
				[event.viseme.personaId]: { shape: event.viseme.shape, weight: event.viseme.weight, at: now },
			};
		}
		this.#patchCall(patch);
	}

	#patchCall(patch: Partial<CallState>): void {
		this.set(s => (s.call ? { call: { ...s.call, ...patch } } : {}));
	}

	/** Auto-reconnect UX: a call without events for 12 s while online is shown as lost with a redial action. */
	#checkCallLiveness(): void {
		const call = this.#state.call;
		if (!call || call.state === "ended" || call.state === "lost") return;
		if (this.#state.connection.status !== "online") return;
		if (Date.now() - call.lastEventAt > 12_000) this.#patchCall({ state: "lost" });
	}

	/** Persona activity from a daemon status, except where a live event newer than the status request already spoke. */
	#statusActivity(current: CouncilState["activity"], status: CouncilStatus, since: number): CouncilState["activity"] {
		const activity = { ...current };
		for (const p of status.personas) {
			if ((this.#activitySeq.get(p.id) ?? 0) <= since) activity[p.id] = { activity: p.activity, at: Date.now() };
		}
		return activity;
	}

	/**
	 * The open chat waits for a reply (a persona is busy, or Yuri's last message is not processed) and nothing has
	 * been heard for RECONCILE_QUIET_MS: check it against the daemon instead of trusting the event stream.
	 */
	#checkOpenChat(): void {
		const s = this.#state;
		if (s.connection.status !== "online" || s.route.name !== "chats" || !s.route.chatId) return;
		const chatId = s.route.chatId;
		const chat = s.chats.find(c => c.id === chatId);
		if (!chat || s.history[chatId] !== "loaded") return;
		const last = (s.messages[chatId] ?? []).at(-1);
		const awaiting =
			chat.personaIds.some(id => BUSY_ACTIVITIES[s.activity[id]?.activity ?? "idle"]) ||
			(last?.author.type === "yuri" && last.status !== "processed" && !last.id.startsWith("local:"));
		if (!awaiting) return;
		const keys = [`chat:${chatId}`, `reconcile:${chatId}`, ...chat.personaIds.map(id => `persona:${id}`)];
		const heard = Math.max(...keys.map(key => this.#heardAt.get(key) ?? 0));
		if (Date.now() - heard >= RECONCILE_QUIET_MS) void this.reconcile(chatId);
	}

	/**
	 * Re-reads a chat and persona activity from the daemon and applies what live events have not already superseded.
	 * When the daemon had state that no event delivered, the event subscription is rebuilt (`client.resync`).
	 * Resolves whether such missed state was found.
	 */
	async reconcile(chatId: string): Promise<boolean> {
		if (this.#reconciling.has(chatId)) return false;
		this.#reconciling.add(chatId);
		this.#heardAt.set(`reconcile:${chatId}`, Date.now());
		const since = this.#eventSeq;
		try {
			const [status, fetched] = await Promise.all([
				this.client.call("council.status", {}),
				this.client.call("council.chat.history", { chatId, limit: 200 }),
			]);
			const newer = (id: string) => (this.#messageSeq.get(id) ?? 0) > since;
			const s = this.#state;
			const shown = new Map((s.messages[chatId] ?? []).map(m => [m.id, m]));
			const members = new Set(s.chats.find(c => c.id === chatId)?.personaIds ?? []);
			const missed =
				fetched.some(m => !newer(m.id) && messageVersion(shown.get(m.id)) !== messageVersion(m)) ||
				status.personas.some(
					p =>
						members.has(p.id) &&
						(this.#activitySeq.get(p.id) ?? 0) <= since &&
						(s.activity[p.id]?.activity ?? "idle") !== p.activity,
				);
			this.set(state => ({
				status,
				controls: status.controls,
				perception: status.perception ?? state.perception,
				activity: this.#statusActivity(state.activity, status, since),
				messages: { ...state.messages, [chatId]: mergeFetched(fetched, state.messages[chatId] ?? [], newer) },
			}));
			if (missed) await this.client.resync?.().catch(() => {});
			return missed;
		} catch {
			return false;
		} finally {
			this.#reconciling.delete(chatId);
		}
	}

	navigate(route: Route): void {
		this.set({ route, paletteOpen: false });
		if (route.name === "chats" && route.chatId) void this.loadHistory(route.chatId);
	}

	toast(text: string, tone: "info" | "error" | "success" = "info"): void {
		const id = ++toastSeq;
		this.set(s => ({ toasts: [...s.toasts.slice(-2), { id, text, tone }] }));
		setTimeout(() => this.set(s => ({ toasts: s.toasts.filter(t => t.id !== id) })), 4000);
	}

	/** Optimistic send with a durable outbox in the transport; the clock tick shows until the daemon acknowledges. */
	async send(
		chatId: string,
		input: {
			text: string;
			replyTo?: string;
			threadId?: string;
			attachments?: ChatMessage["attachments"];
			voiceNote?: { path: string; durationMs: number };
		},
	): Promise<void> {
		const clientMessageId = crypto.randomUUID();
		const localId = `local:${clientMessageId}`;
		const local: ChatMessage = {
			id: localId,
			chatId,
			author: { type: "yuri" },
			at: new Date().toISOString(),
			text: input.text,
			status: "pending",
			replyTo: input.replyTo,
			threadId: input.threadId,
			reactions: {},
			attachments: input.attachments,
			voiceNote: input.voiceNote ? { ...input.voiceNote, transcript: "" } : undefined,
			aiGenerated: false,
		};
		this.#pendingLocal.set(clientMessageId, chatId);
		this.#heardAt.set(`chat:${chatId}`, Date.now());
		this.set(s => ({ messages: { ...s.messages, [chatId]: upsertMessage(s.messages[chatId] ?? [], local) } }));
		try {
			const stored = await this.client.call(
				"council.chat.send",
				{
					chatId,
					text: input.text,
					replyTo: input.replyTo,
					threadId: input.threadId,
					attachments: input.attachments,
					voiceNotePath: input.voiceNote?.path,
					clientMessageId,
				},
				{ attachPresence: true },
			);
			this.#replaceLocal(clientMessageId, stored);
		} catch (err) {
			if (err instanceof CouncilError && (err.kind === "offline" || err.kind === "timeout")) return;
			this.#pendingLocal.delete(clientMessageId);
			this.set(s => ({
				messages: { ...s.messages, [chatId]: (s.messages[chatId] ?? []).filter(m => m.id !== localId) },
			}));
			this.toast(err instanceof Error ? err.message : String(err), "error");
		}
	}

	/** The send result is the message's first state: a live event for it is the same or newer and is kept. */
	#replaceLocal(clientMessageId: string, stored: ChatMessage): void {
		const chatId = this.#pendingLocal.get(clientMessageId) ?? stored.chatId;
		this.#pendingLocal.delete(clientMessageId);
		const superseded = this.#messageSeq.has(stored.id);
		this.set(s => {
			const list = (s.messages[chatId] ?? []).filter(m => m.id !== `local:${clientMessageId}`);
			return { messages: { ...s.messages, [chatId]: superseded ? list : upsertMessage(list, stored) } };
		});
	}

	#onOutboxAck(ack: { clientMessageId: string; message?: ChatMessage; error?: { message: string } }): void {
		if (ack.message) {
			this.#replaceLocal(ack.clientMessageId, ack.message);
			return;
		}
		const chatId = this.#pendingLocal.get(ack.clientMessageId);
		this.#pendingLocal.delete(ack.clientMessageId);
		if (chatId) {
			this.set(s => ({
				messages: {
					...s.messages,
					[chatId]: (s.messages[chatId] ?? []).filter(m => m.id !== `local:${ack.clientMessageId}`),
				},
			}));
		}
		if (ack.error) this.toast(ack.error.message, "error");
	}

	updateMessage(message: ChatMessage): void {
		this.set(s => ({
			messages: { ...s.messages, [message.chatId]: upsertMessage(s.messages[message.chatId] ?? [], message) },
		}));
	}

	upsertPersona(persona: Persona): void {
		this.set(s => {
			const exists = s.personas.some(p => p.id === persona.id);
			return {
				personas: exists ? s.personas.map(p => (p.id === persona.id ? persona : p)) : [...s.personas, persona],
			};
		});
	}

	upsertChat(chat: Chat): void {
		this.set(s => {
			const exists = s.chats.some(c => c.id === chat.id);
			return { chats: exists ? s.chats.map(c => (c.id === chat.id ? chat : c)) : [chat, ...s.chats] };
		});
	}

	/** The persona's direct chat; created at the daemon (act tier) when it does not exist yet. */
	async ensureDirectChat(personaId: string): Promise<Chat> {
		const existing = directChatOf(this.#state.chats, personaId);
		if (existing) return existing;
		const persona = this.#state.personas.find(p => p.id === personaId);
		const chat = await this.client.call("council.chat.create", {
			kind: "direct",
			personaIds: [personaId],
			title: persona?.name,
		});
		this.upsertChat(chat);
		return chat;
	}

	async openPersonaChat(personaId: string): Promise<void> {
		const chat = await this.ensureDirectChat(personaId);
		this.navigate({ name: "chats", chatId: chat.id });
	}

	/** Must be called from a click handler (presence tier); creating a missing chat first is act tier. */
	async callPersona(personaId: string): Promise<void> {
		const chat = await this.ensureDirectChat(personaId);
		await this.startCall(chat.id);
	}

	/** Must be called from a click handler: council.call.start is presence-tier. */
	async startCall(chatId: string): Promise<void> {
		const chat = this.#state.chats.find(c => c.id === chatId);
		const { callId } = await this.client.presence("council.call.start", { chatId });
		const now = Date.now();
		this.set({
			call: {
				callId,
				chatId,
				personaIds: personaIdsOf(chat),
				state: "connecting",
				startedAt: now,
				lastEventAt: now,
				captions: [],
				visemes: {},
			},
		});
		this.navigate({ name: "call", callId });
	}

	async endCall(): Promise<void> {
		const call = this.#state.call;
		if (!call || call.state === "ended") return;
		try {
			const res = await this.client.call("council.call.end", { callId: call.callId });
			this.#patchCall({ state: "ended", ended: { durationMs: res.durationMs, transcriptPath: res.transcriptPath } });
		} catch (err) {
			this.#patchCall({ state: "ended", ended: { durationMs: Date.now() - call.startedAt, transcriptPath: "" } });
			this.toast(err instanceof Error ? err.message : String(err), "error");
		}
		if (this.#state.pipOpen) await this.client.platform.pip?.close();
	}

	async rateCall(rating: "good" | "bad"): Promise<void> {
		const call = this.#state.call;
		if (!call?.ended) return;
		await this.client.call("council.call.rate", { callId: call.callId, rating });
		this.#patchCall({ ended: { ...call.ended, rating } });
	}

	closeCall(): void {
		const call = this.#state.call;
		this.set({ call: null });
		this.navigate({ name: "chats", chatId: call?.chatId });
	}

	controlsFor(personaId: string): Controls {
		const own = this.#state.personaControls[personaId] ?? NO_CONTROLS;
		const global = this.#state.controls;
		return {
			mute: global.mute || own.mute,
			deaf: global.deaf || own.deaf,
			blind: global.blind || own.blind,
			dnd: global.dnd || own.dnd,
			paused: global.paused || own.paused,
		};
	}

	/**
	 * Sets a control for the given personas (or globally). Tightening is act-tier; relaxing needs presence +
	 * polkit, so this must run inside a click handler. Button state renders only from daemon control events.
	 */
	async setControl(key: keyof Controls, value: boolean, personaIds: string[] | null): Promise<void> {
		const targets: Array<string | undefined> = personaIds && personaIds.length > 0 ? personaIds : [undefined];
		for (const personaId of targets) {
			const params = { personaId, controls: { [key]: value } };
			const result = value
				? await this.client.call("council.controls.set", params)
				: await this.client.presence("council.controls.set", params);
			if (personaId) this.set(s => ({ personaControls: { ...s.personaControls, [personaId]: result } }));
			else this.set({ controls: result });
		}
	}
}

export function useCouncil<T>(store: CouncilStore, selector: (state: CouncilState) => T): T {
	return useSyncExternalStore(store.subscribe, () => selector(store.getState()));
}
