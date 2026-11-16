/** CouncilClient over the Electron preload bridge (electron/council-preload.cjs → council-main.mjs). */
import type { CouncilEvent } from "@oh-my-pi/pi-coding-agent/council/ipc-protocol";
import type { ChatMessage, Install } from "@oh-my-pi/pi-coding-agent/council/types";
import {
	type AvatarCatalogEntry,
	type CouncilAttachment,
	type CouncilClient,
	type CouncilClientBootstrap,
	CouncilError,
	type CouncilErrorShape,
	type CouncilPlatform,
	type CouncilSnapshot,
	type CouncilTheme,
	type ConnectionState,
	type PickKind,
	type PolkitState,
} from "./client";

type Envelope<T> = { ok: true; result: T } | { ok: false; error: CouncilErrorShape };

export interface CouncilHostBridge {
	readonly role: "main" | "pip";
	invoke(channel: string, payload?: unknown): Promise<Envelope<unknown>>;
	on(channel: string, listener: (payload: unknown) => void): () => void;
}

declare global {
	interface Window {
		ompCouncilHost?: CouncilHostBridge;
	}
}

export function getCouncilHost(): CouncilHostBridge | null {
	return typeof window !== "undefined" ? (window.ompCouncilHost ?? null) : null;
}

export class ElectronCouncilClient implements CouncilClient {
	readonly platform: CouncilPlatform;
	readonly #host: CouncilHostBridge;

	constructor(host: CouncilHostBridge) {
		this.#host = host;
		const invoke = this.#invoke.bind(this);
		this.platform = {
			kind: "electron",
			pickFiles: (kind: PickKind) => invoke<CouncilAttachment[]>("pick-files", { kind }),
			saveVoiceNote: async (audio: Blob) => {
				const bytes = new Uint8Array(await audio.arrayBuffer());
				const res = await invoke<{ path: string }>("save-voice-note", { bytes, mime: audio.type || "audio/webm" });
				return res.path;
			},
			mediaUrl: (path: string) => (path.startsWith("/") ? `file://${encodeURI(path)}` : path),
			openPath: async (path, opts) => {
				await invoke("open-path", { path, reveal: opts?.reveal ?? false });
			},
			pip: {
				open: async (call, title) => {
					await invoke("pip", { action: "open", ...call, title });
				},
				close: async () => {
					await invoke("pip", { action: "close" });
				},
				expand: async callId => {
					await invoke("pip", { action: "expand", callId });
				},
			},
			switchInstall: async (install: Install) =>
				(await invoke<{ snapshot: CouncilSnapshot }>("set-install", { install })).snapshot,
			clearLocalCache: async () => (await invoke<{ snapshot: CouncilSnapshot }>("clear-cache", {})).snapshot,
			perfMark: async (name, atEpochMs) => {
				await invoke("perf-mark", { name, atEpochMs });
			},
			avatars: {
				list: () => invoke<AvatarCatalogEntry[]>("avatar-catalog", {}),
				download: (id: string) => invoke<{ path: string }>("avatar-download", { id }),
				onProgress: listener =>
					host.on("avatar-progress", payload =>
						listener(payload as { id: string; received: number; total: number }),
					),
			},
		};
	}

	async #invoke<T>(channel: string, payload: unknown): Promise<T> {
		const envelope = (await this.#host.invoke(channel, payload)) as Envelope<T>;
		if (envelope.ok) return envelope.result;
		throw new CouncilError(envelope.error);
	}

	bootstrap(): Promise<CouncilClientBootstrap> {
		return this.#invoke<CouncilClientBootstrap>("bootstrap", {});
	}

	call: CouncilClient["call"] = (method, params, opts) =>
		this.#invoke("call", { method, params, attachPresence: opts?.attachPresence ?? false });

	presence: CouncilClient["presence"] = (method, params) => this.#invoke("presence", { method, params });

	presenceWithFile: NonNullable<CouncilClient["presenceWithFile"]> = (method, params, title) =>
		this.#invoke("presence-with-dialog", {
			method,
			params,
			title,
			dialog: method === "council.memory.export" ? "save" : "open",
		});

	subscribe(listener: (event: CouncilEvent) => void): () => void {
		return this.#host.on("event", payload => listener(payload as CouncilEvent));
	}

	onConnection(listener: (state: ConnectionState) => void): () => void {
		return this.#host.on("connection", payload => listener(payload as ConnectionState));
	}

	onOutboxAck(
		listener: (ack: { clientMessageId: string; message?: ChatMessage; error?: CouncilErrorShape }) => void,
	): () => void {
		return this.#host.on("outbox-ack", payload =>
			listener(payload as { clientMessageId: string; message?: ChatMessage; error?: CouncilErrorShape }),
		);
	}

	onPolkit(listener: (state: PolkitState) => void): () => void {
		return this.#host.on("polkit", payload => listener(payload as PolkitState));
	}

	onTheme(listener: (theme: CouncilTheme | null) => void): () => void {
		return this.#host.on("theme", payload => listener(payload as CouncilTheme | null));
	}

	onOpenCall(listener: (payload: { callId: string }) => void): () => void {
		return this.#host.on("open-call", payload => listener(payload as { callId: string }));
	}

	onPipState(listener: (payload: { open: boolean; callId?: string }) => void): () => void {
		return this.#host.on("pip-state", payload => listener(payload as { open: boolean; callId?: string }));
	}

	async retry(): Promise<void> {
		await this.#invoke("retry", {});
	}

	async resync(): Promise<void> {
		await this.#invoke("resync", {});
	}
}
