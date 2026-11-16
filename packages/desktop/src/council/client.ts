/**
 * Transport-agnostic council client used by every council React component.
 * Implementations: Electron (electron-client.ts, desktop main process holds token + presence key) and the
 * CouncilMobile WSS gateway client. Components never touch window globals; they receive a CouncilClient.
 */
import type {
	CouncilEvent,
	CouncilIpcMethods,
	CouncilStatus,
	IpcTier,
} from "@oh-my-pi/pi-coding-agent/council/ipc-protocol";
import type { Chat, ChatMessage, Install, Persona } from "@oh-my-pi/pi-coding-agent/council/types";

export type CouncilMethod = keyof CouncilIpcMethods;
export type CouncilParams<M extends CouncilMethod> = CouncilIpcMethods[M]["params"];
export type CouncilResult<M extends CouncilMethod> = CouncilIpcMethods[M]["result"];

/** Methods a renderer may call without a presence proof (tier read/act; act calls that relax privacy are rejected). */
export type PlainMethod = Exclude<
	CouncilMethod,
	| "council.hello"
	| "council.presence.register"
	| "council.events.subscribe"
	| "council.bench.injectAudio"
	| ElevatedMethod
>;
/** Methods whose static tier is presence / relax_privacy / consent. */
export type ElevatedMethod =
	| "council.card.resolve"
	| "council.call.start"
	| "council.call.invite"
	| "council.live.switch"
	| "council.memory.export"
	| "council.memory.import"
	| "council.memory.resign"
	| "council.watch.confirm"
	| "council.routine.upsert"
	| "council.mission.start"
	| "council.session.join"
	| "council.session.takeover"
	| "council.consent.record"
	| "council.consent.revoke"
	| "council.gateway.pair.begin"
	| "council.gateway.pair.confirm";
/** Act-tier methods that escalate to relax_privacy depending on current values. */
export type EscalatingMethod = "council.controls.set" | "council.settings.set";

export type ConnectionStatus = "connecting" | "online" | "offline" | "unauthorized" | "protocol_mismatch";
export interface ConnectionState {
	status: ConnectionStatus;
	install: Install;
	since: number;
	detail?: string;
}

/** Last known data persisted by the transport so the chat list paints before the daemon answers. */
export interface CouncilSnapshot {
	install: Install;
	savedAt: string | null;
	personas: Persona[];
	chats: Chat[];
	messages: Record<string, ChatMessage[]>;
	status: CouncilStatus | null;
	settings: Record<string, unknown>;
}

export interface CouncilTheme {
	mode: "light" | "dark";
	accent?: string;
	background?: string;
	foreground?: string;
	red?: string;
	green?: string;
	yellow?: string;
}

export interface CouncilAttachment {
	path: string;
	mime: string;
	name: string;
}

export type PickKind = "attachments" | "avatar-image" | "avatar-vrm" | "voice-reference";

export interface CouncilErrorShape {
	code: number | string;
	message: string;
	data?: unknown;
}

export class CouncilError extends Error {
	readonly code: number | string;
	readonly data?: unknown;
	constructor(shape: CouncilErrorShape) {
		super(shape.message);
		this.name = "CouncilError";
		this.code = shape.code;
		this.data = shape.data;
	}

	get kind(): "offline" | "presence" | "polkit" | "denied" | "unsupported" | "timeout" | "other" {
		if (this.code === "offline") return "offline";
		if (this.code === "timeout") return "timeout";
		if (this.code === "presence_no_input" || this.code === -32004) return "presence";
		if (this.code === -32003) {
			const reason = (this.data as { reason?: string } | undefined)?.reason;
			return reason?.startsWith("polkit") ? "polkit" : "denied";
		}
		if (this.code === -32601) return "unsupported";
		return "other";
	}
}

export type PolkitState = { method: string; state: "pending" | "granted" | "denied" };

/** Call a PiP window was opened for. */
export interface PipCall {
	callId: string;
	chatId: string;
	startedAt: number;
}

export interface CouncilClientBootstrap {
	role: "main" | "pip";
	call: PipCall | null;
	snapshot: CouncilSnapshot;
	connection: ConnectionState;
	theme: CouncilTheme | null;
}

/** A default VRM avatar from the fixed, licence-verified catalog (downloaded on demand, SHA-256 pinned). */
export interface AvatarCatalogEntry {
	id: string;
	name: string;
	author: string;
	licence: string;
	licenceUrl: string;
	credit: string;
	pageUrl: string;
	bytes: number;
	sha256: string;
	vrmVersion: string;
	installed: boolean;
	/** Local path when installed and verified. */
	path: string | null;
}

/** Platform capabilities; each optional capability is absent when the transport cannot provide it. */
export interface CouncilPlatform {
	readonly kind: "electron" | "mobile" | "test";
	pickFiles?(kind: PickKind): Promise<CouncilAttachment[]>;
	/** Persists a recorded voice note where the daemon can read it; returns the path for chat.send voiceNotePath. */
	saveVoiceNote(audio: Blob): Promise<string>;
	/** URL the renderer can load for a daemon-side media path (voice notes, images, VRM). */
	mediaUrl(path: string): string;
	openPath?(path: string, opts?: { reveal?: boolean }): Promise<void>;
	pip?: {
		open(call: PipCall, title: string): Promise<void>;
		close(): Promise<void>;
		expand(callId: string): Promise<void>;
	};
	switchInstall?(install: Install): Promise<CouncilSnapshot>;
	clearLocalCache?(): Promise<CouncilSnapshot>;
	/** Records a performance mark at epoch ms (cold-start perf trace). */
	perfMark?(name: string, atEpochMs: number): Promise<void>;
	/** Default avatar catalog; downloads verify size + SHA-256 before the file is usable. */
	avatars?: {
		list(): Promise<AvatarCatalogEntry[]>;
		download(id: string): Promise<{ path: string }>;
		onProgress(listener: (p: { id: string; received: number; total: number }) => void): () => void;
	};
}

export interface CouncilClient {
	readonly platform: CouncilPlatform;
	bootstrap(): Promise<CouncilClientBootstrap>;
	/** read/act calls. `attachPresence` adds a proof when the user just clicked/pressed Enter (A12 composer channel). */
	call<M extends PlainMethod | EscalatingMethod>(
		method: M,
		params: CouncilParams<M>,
		opts?: { attachPresence?: boolean },
	): Promise<CouncilResult<M>>;
	/**
	 * Presence-tier calls; must be invoked synchronously from a user click/Enter handler.
	 * relax_privacy/consent additionally trigger the system polkit dialog.
	 */
	presence<M extends ElevatedMethod | EscalatingMethod>(
		method: M,
		params: CouncilParams<M>,
	): Promise<CouncilResult<M>>;
	/** Presence-tier export/import that asks the user for a file path first. */
	presenceWithFile?<M extends "council.memory.export" | "council.memory.import">(
		method: M,
		params: Omit<CouncilParams<M>, "path">,
		title: string,
	): Promise<CouncilResult<M> | { canceled: true }>;
	subscribe(listener: (event: CouncilEvent) => void): () => void;
	onConnection(listener: (state: ConnectionState) => void): () => void;
	onOutboxAck(
		listener: (ack: { clientMessageId: string; message?: ChatMessage; error?: CouncilErrorShape }) => void,
	): () => void;
	onPolkit?(listener: (state: PolkitState) => void): () => void;
	onTheme?(listener: (theme: CouncilTheme | null) => void): () => void;
	onOpenCall?(listener: (payload: { callId: string }) => void): () => void;
	onPipState?(listener: (payload: { open: boolean; callId?: string }) => void): () => void;
	retry(): Promise<void>;
	/**
	 * Rebuilds the event subscription (reconnect + resubscribe). Called when the store finds daemon state that no live
	 * event delivered; the transport may rate-limit it.
	 */
	resync?(): Promise<void>;
}

const ELEVATED: Record<ElevatedMethod, true> = {
	"council.card.resolve": true,
	"council.call.start": true,
	"council.call.invite": true,
	"council.live.switch": true,
	"council.memory.export": true,
	"council.memory.import": true,
	"council.memory.resign": true,
	"council.watch.confirm": true,
	"council.routine.upsert": true,
	"council.mission.start": true,
	"council.session.join": true,
	"council.session.takeover": true,
	"council.consent.record": true,
	"council.consent.revoke": true,
	"council.gateway.pair.begin": true,
	"council.gateway.pair.confirm": true,
};

export function isElevatedMethod(method: string): method is ElevatedMethod {
	return Object.hasOwn(ELEVATED, method);
}

export type { CouncilEvent, CouncilStatus, IpcTier };
