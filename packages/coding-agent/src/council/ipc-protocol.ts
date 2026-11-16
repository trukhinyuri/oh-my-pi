/**
 * Council daemon IPC contract (JSON-RPC 2.0 over a 0600 unix socket + token).
 * Wire: newline-delimited JSON-RPC 2.0 objects (one per line, UTF-8). The first call on a connection MUST be
 * `council.hello` carrying the token; any other method before a successful hello ⇒ COUNCIL_IPC_ERRORS.unauthorized.
 * Server pushes events as notifications `{ jsonrpc: "2.0", method: "council.event", params: { subscriptionId, event } }`.
 * Privilege tiers implement invariant I11: the token grants `read` and `act`; `presence` requires a PresenceProof
 * (top-level `presence` field of the request object) minted by the desktop main process after an OS-originated
 * click/Enter/Space on the council window; `relax_privacy` and `consent` additionally require a polkit check
 * (`pkcheck --action-id com.omp.council.relax`) performed by the client and re-checked by the daemon via SO_PEERCRED pid.
 */
import type {
	ModelStage,
	Chat,
	ChatMessage,
	ConsentRecord,
	Controls,
	Install,
	MemoryItem,
	Persona,
	PersonaActivity,
	PositionChange,
	Verdict,
	WatchRule,
} from "./types";

export const COUNCIL_IPC_PROTOCOL_VERSION = 1;

export type IpcTier = "read" | "act" | "relax_privacy" | "consent" | "presence";

export interface IpcMethodSpec<P, R> {
	tier: IpcTier;
	params: P;
	result: R;
}

export interface CouncilIpcMethods {
	"council.hello": IpcMethodSpec<
		{ client: string; protocol: number; token: string },
		{ protocol: number; install: Install; version: string; live: boolean }
	>;
	/** Desktop main registers a per-connection 32-byte presence key (base64). Daemon checks SO_PEERCRED; one live registration. */
	"council.presence.register": IpcMethodSpec<{ key: string }, { ok: boolean }>;
	/** Bench only: available when the daemon runs with --bench. */
	"council.bench.injectAudio": IpcMethodSpec<{ callId: string; wavPath: string }, { injectedAtMs: number }>;
	"council.status": IpcMethodSpec<Record<string, never>, CouncilStatus>;

	"council.persona.list": IpcMethodSpec<Record<string, never>, Persona[]>;
	"council.persona.get": IpcMethodSpec<{ id: string }, Persona>;
	"council.persona.upsert": IpcMethodSpec<{ persona: Persona }, Persona>;
	"council.persona.duplicate": IpcMethodSpec<{ id: string; name: string }, Persona>;
	"council.persona.rollback": IpcMethodSpec<{ id: string; version: number }, Persona>;
	"council.persona.templates": IpcMethodSpec<
		Record<string, never>,
		Array<{ id: string; title: string; persona: Partial<Persona> }>
	>;

	"council.chat.list": IpcMethodSpec<Record<string, never>, Chat[]>;
	"council.chat.create": IpcMethodSpec<{ kind: Chat["kind"]; personaIds: string[]; title?: string }, Chat>;
	"council.chat.history": IpcMethodSpec<{ chatId: string; before?: string; limit: number }, ChatMessage[]>;
	"council.chat.send": IpcMethodSpec<
		{
			chatId: string;
			text: string;
			replyTo?: string;
			threadId?: string;
			attachments?: ChatMessage["attachments"];
			voiceNotePath?: string;
			clientMessageId: string;
		},
		ChatMessage
	>;
	"council.chat.edit": IpcMethodSpec<{ messageId: string; text: string }, ChatMessage>;
	"council.chat.react": IpcMethodSpec<{ messageId: string; emoji: string | null }, ChatMessage>;
	"council.chat.pin": IpcMethodSpec<
		{ messageId: string; pinned: boolean; durationHours?: 24 | 168 | 720 },
		ChatMessage
	>;
	"council.chat.star": IpcMethodSpec<{ messageId: string; starred: boolean }, ChatMessage>;
	"council.chat.stop": IpcMethodSpec<{ chatId: string }, { stopped: boolean }>;
	"council.search": IpcMethodSpec<{ query: string; scope: Array<"chats" | "memory" | "transcripts"> }, SearchHit[]>;

	"council.card.resolve": IpcMethodSpec<
		{ cardId: string; decision: "approve" | "reject" | "answer"; answer?: string },
		{ ok: boolean }
	>;

	"council.call.start": IpcMethodSpec<{ chatId: string }, { callId: string }>;
	"council.call.end": IpcMethodSpec<
		{ callId: string; rating?: "good" | "bad" },
		{ durationMs: number; transcriptPath: string }
	>;
	"council.call.settings": IpcMethodSpec<
		{ callId: string; personaId: string; voiceId?: string; speed?: number; language?: string },
		{ ok: boolean }
	>;

	/** Tightening controls (mute/deaf/blind/dnd/pause) is `act`; relaxing any of them is `relax_privacy`. */
	"council.controls.get": IpcMethodSpec<{ personaId?: string }, Controls>;
	"council.controls.set": IpcMethodSpec<{ personaId?: string; controls: Partial<Controls> }, Controls>;
	"council.controls.stopAll": IpcMethodSpec<Record<string, never>, { ok: boolean }>;
	"council.live.switch": IpcMethodSpec<{ install: Install }, { live: Install }>;

	"council.memory.query": IpcMethodSpec<
		{ personaId: string; query: string; partition?: MemoryItem["partition"] },
		MemoryItem[]
	>;
	"council.memory.forget": IpcMethodSpec<{ personaId: string; itemId: string }, { ok: boolean }>;
	/** Encrypted archive (MemoryStore.exportArchive). */
	"council.memory.export": IpcMethodSpec<
		{ path: string; passphrase: string },
		{ path: string; bytes: number; sha256: string }
	>;
	/**
	 * `council` archives need the passphrase; chatgpt/claude exports are read as yuri_said relationship memory of the
	 * listed personas (default: the primary persona).
	 */
	"council.memory.import": IpcMethodSpec<
		{ path: string; source: "chatgpt" | "claude" | "council"; passphrase?: string; personaIds?: string[] },
		{ imported: number; warnings: string[] }
	>;
	"council.positions": IpcMethodSpec<
		{ personaId: string; issueId?: string },
		Array<PositionChange & { verdict?: Verdict }>
	>;

	"council.watch.list": IpcMethodSpec<{ personaId?: string }, WatchRule[]>;
	"council.watch.propose": IpcMethodSpec<{ personaId: string; description: string }, WatchRule>;
	"council.watch.confirm": IpcMethodSpec<{ id: string; active: boolean }, WatchRule>;

	"council.routine.list": IpcMethodSpec<{ personaId?: string }, RoutineInfo[]>;
	"council.routine.upsert": IpcMethodSpec<{ routine: RoutineInfo }, RoutineInfo>;
	"council.routine.test": IpcMethodSpec<{ id: string }, { runId: string }>;
	"council.mission.start": IpcMethodSpec<
		{ personaId: string; goal: string; verify: string; tokenBudget: number },
		{ missionId: string }
	>;

	"council.session.list": IpcMethodSpec<Record<string, never>, JoinableSession[]>;
	"council.session.join": IpcMethodSpec<
		{ personaId: string; sessionRef: string; route: "collab" | "rpc" | "herdr" | "computer_use" },
		{ joinId: string }
	>;
	"council.session.leave": IpcMethodSpec<{ joinId: string }, { ok: boolean }>;

	"council.consent.list": IpcMethodSpec<Record<string, never>, ConsentRecord[]>;
	"council.consent.record": IpcMethodSpec<{ record: Omit<ConsentRecord, "id" | "grantedAt"> }, ConsentRecord>;
	"council.consent.revoke": IpcMethodSpec<{ id: string }, { receiptPath: string }>;

	"council.privacy.captured": IpcMethodSpec<
		{ since?: string },
		Array<{ at: string; source: string; window?: string; redacted: boolean }>
	>;
	"council.events.subscribe": IpcMethodSpec<{ topics: CouncilEventTopic[] }, { subscriptionId: string }>;

	"council.chat.settings": IpcMethodSpec<
		{ chatId: string; disappearingHours?: 0 | 24 | 168 | 2160; muted?: boolean; pinned?: boolean },
		Chat
	>;
	"council.call.invite": IpcMethodSpec<{ callId: string; personaId: string }, { ok: boolean }>;
	"council.call.rate": IpcMethodSpec<{ callId: string; rating: "good" | "bad"; note?: string }, { ok: boolean }>;
	"council.persona.generateAvatar": IpcMethodSpec<{ id: string; prompt: string }, { path: string }>;
	/** Editor add/correct; yuri_said/testimony never enter V (I6). */
	"council.memory.write": IpcMethodSpec<
		{ personaId: string; partition: MemoryItem["partition"]; text: string; kind: "yuri_said" | "testimony" },
		MemoryItem
	>;
	"council.memory.supersede": IpcMethodSpec<{ personaId: string; itemId: string; reason: string }, { ok: boolean }>;
	/** A9 re-sign after a tool re-check. */
	"council.memory.resign": IpcMethodSpec<{ personaId: string; itemId: string }, MemoryItem>;
	"council.mission.list": IpcMethodSpec<{ personaId?: string }, MissionInfo[]>;
	"council.mission.stop": IpcMethodSpec<{ missionId: string }, { ok: boolean }>;
	"council.session.preview": IpcMethodSpec<
		{ joinId: string; limit: number },
		Array<{ at: string; role: "user" | "assistant" | "tool"; text: string }>
	>;
	"council.session.takeover": IpcMethodSpec<{ joinId: string; mode: "preview" | "takeover" }, { ok: boolean }>;
	"council.usage": IpcMethodSpec<
		{ since?: string },
		Array<{ personaId: string; install: Install; runs: number; tokens: number; costUsd: number }>
	>;
	"council.settings.get": IpcMethodSpec<Record<string, never>, CouncilSettings>;
	/** Escalates to relax_privacy when retention increases (councilSettingsTier). */
	"council.settings.set": IpcMethodSpec<{ settings: Partial<CouncilSettings> }, CouncilSettings>;
	"council.privacy.delete": IpcMethodSpec<{ before?: string; source?: "screen" | "mic" | "all" }, { deleted: number }>;

	/** Mobile gateway administration — desktop only; the gateway always denies these to phones. */
	"council.gateway.status": IpcMethodSpec<Record<string, never>, GatewayStatus>;
	"council.gateway.pair.begin": IpcMethodSpec<
		{ deviceName?: string },
		{ pairingId: string; url: string; qrSvg: string; fingerprint: string; caFingerprint: string; expiresAt: string }
	>;
	"council.gateway.pair.confirm": IpcMethodSpec<
		{ pairingId: string; approve: boolean },
		{ ok: boolean; deviceId?: string }
	>;
	"council.gateway.devices": IpcMethodSpec<
		Record<string, never>,
		Array<{ id: string; name: string; createdAt: string; lastSeenAt?: string; revokedAt?: string; push: boolean }>
	>;
	"council.gateway.revoke": IpcMethodSpec<{ deviceId: string }, { ok: boolean }>;

	/**
	 * Read-only Basic Memory for omp sessions (A6): `omp council bm-proxy` forwards MCP tools/list and tools/call here,
	 * so sessions never start their own BM (each loads a 1.5 GB embedding model). The daemon allowlists read/search tools.
	 */
	"council.bm.tools": IpcMethodSpec<
		Record<string, never>,
		Array<{ name: string; description?: string; inputSchema: unknown }>
	>;
	"council.bm.call": IpcMethodSpec<
		{ tool: string; args: Record<string, unknown> },
		{ content: Array<{ type: string; text?: string }>; isError?: boolean }
	>;
}

export const COUNCIL_IPC_TIERS: { [K in keyof CouncilIpcMethods]: IpcTier } = {
	"council.hello": "read",
	"council.presence.register": "act",
	"council.bench.injectAudio": "act",
	"council.status": "read",
	"council.persona.list": "read",
	"council.persona.get": "read",
	"council.persona.upsert": "act",
	"council.persona.duplicate": "act",
	"council.persona.rollback": "act",
	"council.persona.templates": "read",
	"council.chat.list": "read",
	"council.chat.create": "act",
	"council.chat.history": "read",
	"council.chat.send": "act",
	"council.chat.edit": "act",
	"council.chat.react": "act",
	"council.chat.pin": "act",
	"council.chat.star": "act",
	"council.chat.stop": "act",
	"council.search": "read",
	"council.card.resolve": "presence",
	"council.call.start": "presence",
	"council.call.end": "act",
	"council.call.settings": "act",
	"council.controls.get": "read",
	"council.controls.set": "act",
	"council.controls.stopAll": "act",
	"council.live.switch": "relax_privacy",
	"council.memory.query": "read",
	"council.memory.forget": "act",
	"council.memory.export": "presence",
	"council.memory.import": "presence",
	"council.positions": "read",
	"council.watch.list": "read",
	"council.watch.propose": "act",
	"council.watch.confirm": "presence",
	"council.routine.list": "read",
	"council.routine.upsert": "presence",
	"council.routine.test": "act",
	"council.mission.start": "presence",
	"council.session.list": "read",
	"council.session.join": "presence",
	"council.session.leave": "act",
	"council.consent.list": "read",
	"council.consent.record": "consent",
	"council.consent.revoke": "consent",
	"council.privacy.captured": "read",
	"council.events.subscribe": "read",
	"council.chat.settings": "act",
	"council.call.invite": "presence",
	"council.call.rate": "act",
	"council.persona.generateAvatar": "act",
	"council.memory.write": "act",
	"council.memory.supersede": "act",
	"council.memory.resign": "presence",
	"council.mission.list": "read",
	"council.mission.stop": "act",
	"council.session.preview": "read",
	"council.session.takeover": "presence",
	"council.usage": "read",
	"council.settings.get": "read",
	"council.settings.set": "act",
	"council.privacy.delete": "act",
	"council.gateway.status": "read",
	"council.gateway.pair.begin": "presence",
	"council.gateway.pair.confirm": "presence",
	"council.gateway.devices": "read",
	"council.gateway.revoke": "act",
	"council.bm.tools": "read",
	"council.bm.call": "read",
};

/** `council.controls.set` escalates to `relax_privacy` when any control goes from true to false. */
export function controlsSetTier(current: Controls, next: Partial<Controls>): IpcTier {
	for (const key of Object.keys(next) as Array<keyof Controls>) {
		if (current[key] && next[key] === false) return "relax_privacy";
	}
	return "act";
}

export const COUNCIL_IPC_ERRORS = {
	unauthorized: -32001,
	tierDenied: -32003,
	presenceRequired: -32004,
	protocolMismatch: -32005,
} as const;

/** Presence-tier envelope carried as a top-level `presence` field next to jsonrpc/id/method/params. */
export interface PresenceProof {
	/** 16 random bytes, base64url, single-use. */
	id: string;
	/** ms epoch; the daemon rejects |now - at| > 30 s. */
	at: number;
	/** base64 HMAC-SHA256(key, `${id}.${at}.${method}.${sha256hex(canonicalJson(params))}`). */
	mac: string;
}

/** Deterministic JSON: object keys sorted recursively, no whitespace. Used for PresenceProof MACs. */
export function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(v => canonicalJson(v === undefined ? null : v)).join(",")}]`;
	const entries = Object.entries(value as Record<string, unknown>)
		.filter(([, v]) => v !== undefined)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export type CouncilEventTopic =
	| "chat"
	| "activity"
	| "call"
	| "controls"
	| "perception_indicator"
	| "notifications"
	| "routines"
	| "status"
	| "gateway";

export type CouncilEvent =
	| { topic: "chat"; message: ChatMessage }
	| { topic: "activity"; personaId: string; activity: PersonaActivity; detail?: string }
	| {
			topic: "call";
			callId: string;
			state: "connecting" | "active" | "reconnecting" | "ended";
			caption?: { personaId?: string; text: string; final: boolean };
			viseme?: { personaId: string; t: number; shape: "aa" | "ih" | "ou" | "ee" | "oh" | "sil"; weight: number };
			/** Same clock as bench `injectedAtMs`: performance.timeOrigin + performance.now(). */
			timing?: { kind: "speech_end" | "first_audio" | "first_verdict_sentence" | "duck" | "stop"; atMs: number };
	  }
	| { topic: "controls"; personaId?: string; controls: Controls }
	| { topic: "perception_indicator"; screen: boolean; mic: boolean }
	| { topic: "notifications"; chatId: string; text: string; urgency: "low" | "normal" | "critical" }
	| { topic: "routines"; routineId: string; runId: string; state: "started" | "succeeded" | "failed" }
	| { topic: "status"; status: CouncilStatus }
	| { topic: "gateway"; kind: "pair_request"; pairingId: string; deviceName: string; sas: string }
	| { topic: "gateway"; kind: "device_revoked" | "paired"; deviceId: string };

/** Mobile gateway state (desktop only). */
export interface GatewayStatus {
	enabled: boolean;
	running: boolean;
	install: Install;
	origins: string[];
	fingerprint: string;
	caFingerprint: string;
	caCreated: string;
	push: boolean;
	error?: string;
}

/** Methods a paired phone may never call, whatever their tier. */
export const COUNCIL_DESKTOP_ONLY_METHODS: Partial<Record<keyof CouncilIpcMethods, true>> = {
	"council.gateway.status": true,
	"council.gateway.pair.begin": true,
	"council.gateway.pair.confirm": true,
	"council.gateway.devices": true,
	"council.gateway.revoke": true,
	"council.presence.register": true,
	"council.bench.injectAudio": true,
	"council.privacy.captured": true,
	"council.live.switch": true,
	"council.consent.record": true,
	"council.consent.revoke": true,
	"council.session.join": true,
	"council.session.takeover": true,
};

export interface CouncilStatus {
	install: Install;
	live: boolean;
	version: string;
	protocol: number;
	uptimeMs: number;
	controls: Controls;
	personas: Array<{ id: string; activity: PersonaActivity }>;
	servers: Array<{ name: "stt" | "tts" | "llm" | "vlm" | "bm" | "salience"; ok: boolean; detail?: string }>;
	degraded: string[];
	/** Current capture state (same as the last perception_indicator event) so late subscribers can paint the privacy indicator. */
	perception: { screen: boolean; mic: boolean };
}

export interface SearchHit {
	kind: "chat" | "memory" | "transcript";
	id: string;
	chatId?: string;
	personaId?: string;
	snippet: string;
	at: string;
}

export interface RoutineInfo {
	id: string;
	personaId: string;
	title: string;
	prompt: string;
	trigger:
		| { type: "cron"; expr: string }
		| { type: "interval"; minutes: number }
		| { type: "event"; source: "file" | "git" | "build" | "webhook"; match: string };
	activeHours?: string;
	enabled: boolean;
	lastRuns: Array<{ runId: string; at: string; ok: boolean; summary: string }>;
}

export interface MissionInfo {
	id: string;
	personaId: string;
	goal: string;
	verify: string;
	tokenBudget: number;
	tokensUsed: number;
	runs: number;
	state: "running" | "stalled" | "succeeded" | "failed" | "stopped";
	lastRunAt?: string;
	lastSummary?: string;
}

export interface CouncilSettings {
	audioInputId?: string;
	audioOutputId?: string;
	monitor?: string;
	hotkeys: Record<"pushToTalk" | "stopAll" | "palette" | "toggleMic" | "toggleScreen", string>;
	retention: { perceptionDays: number | "forever"; transcriptsDays: number | "forever" };
	dndSchedule?: string;
	locale: "ru" | "en" | "auto";
	models: Partial<Record<Install, Partial<Record<ModelStage, string>>>>;
}

/** `council.settings.set` escalates to `relax_privacy` when any retention period grows. */
export function councilSettingsTier(current: CouncilSettings, next: Partial<CouncilSettings>): IpcTier {
	if (!next.retention) return "act";
	const days = (v: number | "forever") => (v === "forever" ? Number.POSITIVE_INFINITY : v);
	const grows =
		days(next.retention.perceptionDays) > days(current.retention.perceptionDays) ||
		days(next.retention.transcriptsDays) > days(current.retention.transcriptsDays);
	return grows ? "relax_privacy" : "act";
}

export interface JoinableSession {
	ref: string;
	harness: "omp" | "omp-local" | "codex" | "claude-code" | "other";
	title: string;
	routes: Array<"collab" | "rpc" | "herdr" | "computer_use">;
	window?: { class: string; pid: number };
}
