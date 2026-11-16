/**
 * Daemon ↔ gateway seam. The daemon implements {@link CouncilGatewayBackend} in-process (no socket hop) and
 * starts the gateway with `startCouncilGateway`. Desktop-only gateway IPC methods (pairing, device list, revoke)
 * are served by {@link CouncilGatewayHandle.ipc}; the phone can never call them.
 */
import type { CouncilPaths, SecretScanner } from "../contracts";
import type { CouncilEvent, CouncilEventTopic, CouncilIpcMethods, GatewayStatus } from "../ipc-protocol";
import type { Install } from "../types";
import type { GatewaySettings } from "./net";

/** Identity of a phone request. Always derived from the authenticated device, never from request fields. */
export interface GatewayCaller {
	kind: "phone";
	deviceId: string;
	deviceName: string;
	/** Present only when the gateway verified a phone PresenceProof for exactly this method and params. */
	presence: { proofId: string; verifiedAt: number } | null;
}

export type CouncilMethod = keyof CouncilIpcMethods;
export type MethodParams<M extends CouncilMethod> = CouncilIpcMethods[M]["params"];
export type MethodResult<M extends CouncilMethod> = CouncilIpcMethods[M]["result"];

/** 16-bit PCM, mono, 48 kHz. */
export type Pcm48kMono = Int16Array;

export interface CallAudioLink {
	/** Phone microphone audio for a confirmed call; the daemon treats it as observed_audio (I13). */
	mic(pcm: Pcm48kMono): void;
	close(): void;
}

export interface CouncilGatewayBackend {
	call<M extends CouncilMethod>(method: M, params: MethodParams<M>, caller: GatewayCaller): Promise<MethodResult<M>>;
	/** Returns an unsubscribe function. The gateway filters topics and payloads before they reach the phone. */
	subscribe(topics: CouncilEventTopic[], onEvent: (event: CouncilEvent) => void): () => void;
	/** Attach phone audio to a call; `speaker` receives persona audio for the phone. */
	attachCallAudio(callId: string, caller: GatewayCaller, speaker: (pcm: Pcm48kMono) => void): CallAudioLink;
}

export interface CouncilGatewayOptions {
	install: Install;
	version: string;
	paths: CouncilPaths;
	settings: GatewaySettings;
	backend: CouncilGatewayBackend;
	/** Deterministic secret scanner (I14); outbound text with a hit is withheld from the phone. */
	secrets?: SecretScanner;
	/** Override for the PWA asset directory (defaults to the bundled build). */
	staticDir?: string;
	/** Push transport override (tests); defaults to global fetch. */
	fetch?: typeof fetch;
}

export type GatewayIpcMethod =
	| "council.gateway.status"
	| "council.gateway.pair.begin"
	| "council.gateway.pair.confirm"
	| "council.gateway.devices"
	| "council.gateway.revoke";

export type GatewayIpcHandlers = {
	[K in GatewayIpcMethod]: (params: MethodParams<K>) => Promise<MethodResult<K>>;
};

/** Events for the desktop GUI (pairing confirmation dialog, device list refresh). */
export type GatewayDesktopEvent = Extract<CouncilEvent, { topic: "gateway" }>;

export interface CouncilGatewayHandle {
	readonly origins: string[];
	readonly fingerprint: string;
	status(): GatewayStatus;
	ipc: GatewayIpcHandlers;
	onDesktopEvent(listener: (event: GatewayDesktopEvent) => void): () => void;
	/** Crypto-shred every phone cache key of a persona (call after consent revoke). */
	revokePersonaKeys(personaId: string): void;
	/** Content-free push to every subscribed device that is not connected ("new message"). No-op under install=local. */
	notify(): Promise<void>;
	close(): Promise<void>;
}
