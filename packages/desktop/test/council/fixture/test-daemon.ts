/**
 * Protocol-conformant council daemon double for GUI tests (test-only; never shipped).
 * Implements the wire contract in packages/coding-agent/src/council/ipc-protocol.ts: NDJSON JSON-RPC 2.0 on
 * $XDG_RUNTIME_DIR/omp-council-<install>.sock (0600), hello+token first, tiers with PresenceProof verification
 * (independent implementation using the contract's canonicalJson), events as council.event notifications.
 * Data is a small deterministic in-memory world; persona replies are scripted streams.
 *
 * CLI: bun test-daemon.ts --runtime-dir <dir> --root <dir> [--install main] [--delay-ms N] [--polkit allow|deny]
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import {
	COUNCIL_IPC_ERRORS,
	COUNCIL_IPC_PROTOCOL_VERSION,
	COUNCIL_IPC_TIERS,
	type CouncilEvent,
	type CouncilEventTopic,
	type CouncilIpcMethods,
	type CouncilSettings,
	type CouncilStatus,
	type IpcTier,
	type JoinableSession,
	type MissionInfo,
	type PresenceProof,
	type RoutineInfo,
	canonicalJson,
	controlsSetTier,
	councilSettingsTier,
} from "@oh-my-pi/pi-coding-agent/council/ipc-protocol";
import type {
	Chat,
	ChatMessage,
	ConsentRecord,
	Controls,
	MemoryItem,
	Persona,
	PersonaActivity,
	WatchRule,
} from "@oh-my-pi/pi-coding-agent/council/types";

export interface TestDaemonOptions {
	runtimeDir: string;
	root: string;
	install?: "main" | "local";
	delayMs?: number;
	polkit?: "allow" | "deny";
	/** Start time used for deterministic seeded timestamps. */
	epoch?: number;
	/** Start with no personas/chats (onboarding). */
	empty?: boolean;
	/** Print one `CALL {"method","presence"}` line per request to stdout (e2e assertions). */
	logCalls?: boolean;
	/** Personas whose direct chat is not seeded (a persona created before the daemon made chats per persona). */
	chatless?: string[];
	/** Extra "thinking" time before a persona starts answering (real replies take seconds, not milliseconds). */
	replyDelayMs?: number;
	/**
	 * Stops delivering events to the connection that sent the first N chat messages, until it subscribes again: a dead
	 * subscription that still answers requests (the GUI must converge on its own).
	 */
	dropEventsAfterSend?: number;
}

type Method = keyof CouncilIpcMethods;
interface Conn {
	socket: net.Socket;
	authed: boolean;
	presenceKey: Buffer | null;
	topics: Set<CouncilEventTopic>;
	subscriptionId: string | null;
	buffer: string;
	/** Events are not delivered (dropEventsAfterSend) until the next events.subscribe. */
	deaf: boolean;
}
class RpcError extends Error {
	constructor(
		readonly code: number,
		message: string,
		readonly data?: unknown,
	) {
		super(message);
	}
}

const NO_CONTROLS: Controls = { mute: false, deaf: false, blind: false, dnd: false, paused: false };

function iso(ms: number): string {
	return new Date(ms).toISOString();
}

/** 16-bit mono PCM WAV with a speech-like amplitude envelope, so the GUI waveform has real peaks. */
export function writeVoiceWav(file: string, seconds = 3.2): void {
	const rate = 16_000;
	const n = Math.floor(rate * seconds);
	const data = Buffer.alloc(n * 2);
	for (let i = 0; i < n; i++) {
		const t = i / rate;
		const envelope = Math.max(0, Math.sin(Math.PI * t * 2.6)) * (0.35 + 0.25 * Math.sin(t * 7));
		const sample = envelope * (Math.sin(2 * Math.PI * 180 * t) + 0.4 * Math.sin(2 * Math.PI * 420 * t));
		data.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(sample * 16000))), i * 2);
	}
	const header = Buffer.alloc(44);
	header.write("RIFF", 0);
	header.writeUInt32LE(36 + data.length, 4);
	header.write("WAVE", 8);
	header.write("fmt ", 12);
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(1, 20);
	header.writeUInt16LE(1, 22);
	header.writeUInt32LE(rate, 24);
	header.writeUInt32LE(rate * 2, 28);
	header.writeUInt16LE(2, 32);
	header.writeUInt16LE(16, 34);
	header.write("data", 36);
	header.writeUInt32LE(data.length, 40);
	fs.writeFileSync(file, Buffer.concat([header, data]));
}

function basePersona(
	epoch: number,
	patch: Partial<Persona> & Pick<Persona, "id" | "name" | "kind" | "title">,
): Persona {
	return {
		primary: false,
		avatar: { type: "shape", shape: "circle", color: "#0A84FF" },
		voice: { engine: "kokoro", voiceId: "ru_female_1", speed: 1, language: "auto" },
		soul: "",
		temperament: { openness: 0.6, conscientiousness: 0.7, extraversion: 0.5, agreeableness: 0.4, neuroticism: 0.3 },
		lens: { domains: [], checklist: [] },
		subject: { class: "fictional", context: "private" },
		proactivity: { level: "ask_first", maxUnsolicitedPerHour: 2 },
		models: { main: { verdict: "anthropic/claude-opus" }, local: { verdict: "local/qwen3" } },
		toolCaps: ["python"],
		budgets: { maxRunsPerDay: 50, maxTokensPerDay: 400_000 },
		version: 1,
		createdAt: iso(epoch - 86_400_000 * 9),
		updatedAt: iso(epoch - 86_400_000),
		...patch,
	};
}

export class TestDaemon {
	readonly opts: Required<TestDaemonOptions>;
	readonly socketPath: string;
	readonly token: string;
	#server: net.Server | null = null;
	#conns = new Set<Conn>();
	#seenProofs = new Set<string>();
	#timers = new Set<Timer>();
	#seq = 0;
	readonly calls: Array<{ method: string; presence: boolean; params: unknown }> = [];

	personas: Persona[] = [];
	chats: Chat[] = [];
	messages = new Map<string, ChatMessage[]>();
	controls: Controls = { ...NO_CONTROLS };
	personaControls = new Map<string, Controls>();
	memory: MemoryItem[] = [];
	watch: WatchRule[] = [];
	routines: RoutineInfo[] = [];
	missions: MissionInfo[] = [];
	sessions: JoinableSession[] = [];
	joins = new Map<string, { personaId: string; sessionRef: string; mode: "preview" | "takeover" }>();
	consent: ConsentRecord[] = [];
	captured: Array<{ at: string; source: string; window?: string; redacted: boolean }> = [];
	devices: Array<{
		id: string;
		name: string;
		createdAt: string;
		lastSeenAt?: string;
		revokedAt?: string;
		push: boolean;
	}> = [];
	settings: CouncilSettings = {
		hotkeys: {
			pushToTalk: "Super+Space",
			stopAll: "Super+Shift+Escape",
			palette: "Ctrl+K",
			toggleMic: "Super+M",
			toggleScreen: "Super+S",
		},
		retention: { perceptionDays: 30, transcriptsDays: "forever" },
		locale: "auto",
		models: {
			main: { verdict: "anthropic/claude-opus", render: "anthropic/claude-sonnet" },
			local: { verdict: "local/qwen3" },
		},
	};
	activity = new Map<string, PersonaActivity>();
	calls_ = new Map<
		string,
		{ chatId: string; startedAt: number; ended?: { durationMs: number; transcriptPath: string }; rating?: string }
	>();
	clientMessageIds = new Map<string, ChatMessage>();
	streams = new Map<string, Timer[]>();
	startedAt = Date.now();

	constructor(options: TestDaemonOptions) {
		this.opts = {
			install: "main",
			delayMs: 0,
			polkit: "allow",
			epoch: Date.parse("2026-10-31T09:00:00.000Z"),
			empty: false,
			logCalls: false,
			chatless: [],
			replyDelayMs: 0,
			dropEventsAfterSend: 0,
			...options,
		};
		this.socketPath = path.join(this.opts.runtimeDir, `omp-council-${this.opts.install}.sock`);
		const tokenFile = path.join(this.opts.root, "ipc.token");
		fs.mkdirSync(this.opts.root, { recursive: true });
		if (fs.existsSync(tokenFile)) {
			this.token = fs.readFileSync(tokenFile, "utf8").trim();
		} else {
			this.token = crypto.randomBytes(32).toString("hex");
			fs.writeFileSync(tokenFile, this.token, { mode: 0o600 });
		}
		this.#seed();
		if (this.opts.empty) {
			this.personas = [];
			this.chats = [];
			this.messages.clear();
		}
		const chatless = new Set(this.opts.chatless ?? []);
		if (chatless.size > 0) {
			const dropped = this.chats.filter(c => c.kind === "direct" && c.personaIds.every(id => chatless.has(id)));
			this.chats = this.chats.filter(c => !dropped.includes(c));
			for (const c of dropped) this.messages.delete(c.id);
		}
	}

	#id(prefix: string): string {
		this.#seq += 1;
		return `${prefix}-${this.#seq.toString(36)}`;
	}

	#seed(): void {
		const e = this.opts.epoch;
		const mediaDir = path.join(this.opts.root, "media");
		fs.mkdirSync(mediaDir, { recursive: true });
		const voicePath = path.join(mediaDir, "vera-voice-note.wav");
		writeVoiceWav(voicePath);
		const notePath = path.join(mediaDir, "capacity-plan.md");
		fs.writeFileSync(notePath, "# Capacity plan\n\nCeph pool usage 71%.\n");

		this.personas = [
			basePersona(e, {
				id: "vera",
				name: "Вера",
				kind: "colleague",
				title: "Инженер по надёжности",
				primary: true,
				avatar: { type: "shape", shape: "circle", color: "#0A84FF" },
				lens: { domains: ["sre", "storage"], checklist: ["N-1 headroom", "rollback path"] },
				subject: { class: "fictional", context: "work" },
				soul: "Спокойная, точная, спорит фактами.",
				section: "Работа",
				pinned: true,
			}),
			basePersona(e, {
				id: "max",
				name: "Макс",
				kind: "friend",
				title: "Друг, скептик",
				avatar: { type: "shape", shape: "squircle", color: "#30D158" },
				subject: { class: "public_figure", realName: "Max Example", context: "private" },
				soul: "Ироничный, прямой.",
				section: "Личное",
			}),
			basePersona(e, {
				id: "ira",
				name: "Ира",
				kind: "colleague",
				title: "Финансы и закупки",
				avatar: { type: "shape", shape: "blob", color: "#BF5AF2" },
				lens: { domains: ["finops"], checklist: ["TCO", "commit risk"] },
				subject: { class: "fictional", context: "work" },
				section: "Работа",
			}),
		];
		for (const p of this.personas) this.activity.set(p.id, "idle");
		this.chats = [
			{
				id: "chat-vera",
				kind: "direct",
				personaIds: ["vera"],
				title: "Вера",
				pinned: false,
				muted: false,
				unread: 0,
				needsAttention: true,
				lastMessageAt: iso(e - 60_000),
			},
			{
				id: "chat-max",
				kind: "direct",
				personaIds: ["max"],
				title: "Макс",
				pinned: false,
				muted: false,
				unread: 2,
				needsAttention: false,
				lastMessageAt: iso(e - 3_600_000),
			},
			{
				id: "chat-ira",
				kind: "direct",
				personaIds: ["ira"],
				title: "Ира",
				pinned: false,
				muted: true,
				unread: 0,
				needsAttention: false,
				lastMessageAt: iso(e - 86_400_000),
			},
			{
				id: "chat-room",
				kind: "group",
				personaIds: ["vera", "max", "ira"],
				title: "Совет",
				pinned: false,
				muted: false,
				unread: 1,
				needsAttention: false,
				lastMessageAt: iso(e - 600_000),
			},
		];
		const yuri = { type: "yuri" } as const;
		const persona = (personaId: string) => ({ type: "persona" as const, personaId });
		const msg = (
			m: Partial<ChatMessage> & Pick<ChatMessage, "id" | "chatId" | "author" | "at" | "text">,
		): ChatMessage => ({
			status: m.author.type === "yuri" ? "processed" : "delivered",
			reactions: {},
			aiGenerated: m.author.type === "persona",
			...m,
		});
		const verdict = (issueId: string, choice: number | "undetermined", label: string, confidence: number) => ({
			issueId,
			choice,
			label,
			confidence,
		});
		this.messages.set("chat-vera", [
			msg({
				id: "m1",
				chatId: "chat-vera",
				author: yuri,
				at: iso(e - 3_600_000),
				text: "Хватит ли нам места в Ceph до марта, если добавить 2 узла?",
			}),
			msg({
				id: "m2",
				chatId: "chat-vera",
				author: persona("vera"),
				at: iso(e - 3_590_000),
				text: "Нет, без третьего узла запас N-1 кончается в феврале. Посчитала по росту за 90 дней: 1,8 ТБ в неделю.",
				verdictChip: verdict("iss-ceph", 1, "Не хватит", 0.82),
				cards: [
					{
						type: "evidence",
						id: "card-ev1",
						items: [
							{
								id: "ev1",
								text: "Рост пула за 90 дней: 1,8 ТБ/нед (Grafana)",
								source: "grafana:ceph-pool",
								kind: "tool_result",
								tag: "O",
								queryId: "q1",
								authoredBy: "third_party",
							},
							{
								id: "ev2",
								text: "Плановый ввод узлов — январь",
								source: "jira:INFRA-12",
								kind: "ingested",
								tag: "I",
								queryId: "q2",
								authoredBy: "third_party",
							},
							{
								id: "ev3",
								text: "Со слов Юры: закупка согласована",
								source: "chat",
								kind: "user_supplied_evidence",
								tag: "?",
								queryId: "q3",
								authoredBy: "yuri",
							},
						],
					},
				],
			}),
			msg({
				id: "m3",
				chatId: "chat-vera",
				author: yuri,
				at: iso(e - 3_000_000),
				text: "Но мы же почистим старые снапшоты, это 20%.",
			}),
			msg({
				id: "m4",
				chatId: "chat-vera",
				author: persona("vera"),
				at: iso(e - 2_990_000),
				text: "Проверила: снапшоты старше 30 дней — 9% пула, не 20%. Вывод тот же.",
				cards: [
					{
						type: "position_change",
						id: "card-pc1",
						change: {
							personaId: "vera",
							issueId: "iss-ceph",
							from: 1,
							to: 1,
							at: iso(e - 2_990_000),
							deltaType: "argument",
							causeEvidenceIds: ["ev4"],
						},
						explanation: "Аргумент проверен расчётом: 9% вместо 20%, позиция не изменилась",
					},
				],
			}),
			msg({
				id: "m5",
				chatId: "chat-vera",
				author: persona("vera"),
				at: iso(e - 1_800_000),
				text: "Голосом коротко про план.",
				voiceNote: {
					path: voicePath,
					durationMs: 3200,
					transcript: "Предлагаю заказать третий узел сейчас, срок поставки шесть недель.",
				},
			}),
			msg({
				id: "m6",
				chatId: "chat-vera",
				author: persona("vera"),
				at: iso(e - 1_200_000),
				text: "Подготовила черновик письма поставщику и задачу.",
				cards: [
					{
						type: "draft",
						id: "card-draft1",
						target: "gmail: vendor@example.com",
						text: "Добрый день! Просим КП на третий узел хранения, срок поставки до 15 декабря.",
						state: "pending",
					},
					{
						type: "approval",
						id: "card-ap1",
						action: "jira.create INFRA",
						payload: { summary: "Закупка третьего узла Ceph" },
						state: "pending",
					},
					{
						type: "question",
						id: "card-q1",
						prompt: "Какой бюджет считать потолком?",
						options: ["€15k", "€25k"],
						allowOwnAnswer: true,
					},
					{ type: "artifact", id: "card-art1", title: "Capacity plan", path: notePath },
				],
				attachments: [{ path: notePath, mime: "text/markdown", name: "capacity-plan.md" }],
			}),
			msg({
				id: "m7",
				chatId: "chat-vera",
				author: persona("vera"),
				at: iso(e - 60_000),
				text: "Плановая проверка бэкапов прошла: 14/14. Подробности https://grafana.example.com/d/backups",
				cards: [
					{ type: "routine_event", id: "card-re1", routineId: "r-backup", summary: "Проверка бэкапов: 14/14 OK" },
				],
				pinned: true,
			}),
		]);
		this.messages.set("chat-max", [
			msg({
				id: "x1",
				chatId: "chat-max",
				author: yuri,
				at: iso(e - 7_200_000),
				text: "Стоит ли брать новый ноутбук сейчас?",
			}),
			msg({
				id: "x2",
				chatId: "chat-max",
				author: persona("max"),
				at: iso(e - 3_700_000),
				text: "Не вижу причины: текущий тянет всё, что ты делаешь.",
				verdictChip: verdict("iss-laptop", 0, "Не стоит", 0.64),
			}),
			msg({
				id: "x3",
				chatId: "chat-max",
				author: persona("max"),
				at: iso(e - 3_600_000),
				text: "Если хочешь, сравню цены на выходных.",
				starred: true,
			}),
		]);
		this.messages.set("chat-ira", [
			msg({
				id: "i1",
				chatId: "chat-ira",
				author: persona("ira"),
				at: iso(e - 86_400_000),
				text: "Счёт Hetzner за октябрь на 4% выше сентября.",
			}),
		]);
		this.messages.set("chat-room", [
			msg({
				id: "g1",
				chatId: "chat-room",
				author: yuri,
				at: iso(e - 700_000),
				text: "@Вера @Ира переносим бэкапы в S3?",
			}),
			msg({
				id: "g2",
				chatId: "chat-room",
				author: persona("vera"),
				at: iso(e - 650_000),
				text: "Да: восстановление проверено, RTO 40 минут.",
				verdictChip: verdict("iss-s3", 0, "Переносить", 0.71),
			}),
			msg({
				id: "g3",
				chatId: "chat-room",
				author: persona("ira"),
				at: iso(e - 600_000),
				text: "Не сейчас: egress на восстановление дороже, чем экономия.",
				verdictChip: verdict("iss-s3", 1, "Не переносить", 0.58),
			}),
		]);
		this.memory = [
			{
				id: "mem1",
				personaId: "vera",
				partition: "knowledge",
				text: "Ceph пул rbd растёт на 1,8 ТБ/нед",
				source: "grafana:ceph-pool",
				kind: "tool_result",
				recordedAt: iso(e - 86_400_000),
				validFrom: iso(e - 86_400_000),
				legalBasis: "legitimate_interest",
				signature: "hmac:1",
				authoredBy: "third_party",
			},
			{
				id: "mem2",
				personaId: "vera",
				partition: "relationship",
				text: "Юра предпочитает короткие ответы с цифрами",
				source: "chat",
				kind: "yuri_said",
				recordedAt: iso(e - 5 * 86_400_000),
				validFrom: iso(e - 5 * 86_400_000),
				legalBasis: "consent",
				signature: "hmac:2",
				authoredBy: "yuri",
			},
			{
				id: "mem3",
				personaId: "vera",
				partition: "knowledge",
				text: "Старые снапшоты занимают 9% пула",
				source: "python:recompute",
				kind: "tool_result",
				recordedAt: iso(e - 2_990_000),
				validFrom: iso(e - 2_990_000),
				legalBasis: "legitimate_interest",
				signature: "hmac:3",
				authoredBy: "third_party",
			},
			{
				id: "mem4",
				personaId: "vera",
				partition: "knowledge",
				text: "Заметка в 90 Council без подписи",
				source: "vault:90 Council/vera/knowledge/x.md",
				kind: "external_unsigned",
				recordedAt: iso(e - 3 * 86_400_000),
				validFrom: iso(e - 3 * 86_400_000),
				legalBasis: "unknown",
				signature: "",
				authoredBy: "unknown",
			},
		] as MemoryItem[];
		this.watch = [
			{
				id: "w1",
				personaId: "vera",
				description: "Предупреди, если я набираю rm -rf в продовом терминале",
				trigger: "terminal input matches rm -rf on prod host",
				action: "notify",
				createdBy: "yuri",
				status: "active",
			},
			{
				id: "w2",
				personaId: "vera",
				description: "Напоминай про ревью капасити по пятницам",
				trigger: "cron fri 16:00",
				action: "suggest",
				createdBy: "persona_proposed_accepted",
				status: "proposed",
			},
		];
		this.routines = [
			{
				id: "r-backup",
				personaId: "vera",
				title: "Проверка бэкапов",
				prompt: "Проверь последние бэкапы и отчитайся",
				trigger: { type: "cron", expr: "0 8 * * *" },
				enabled: true,
				lastRuns: [
					{ runId: "run-3", at: iso(e - 60_000), ok: true, summary: "14/14 OK" },
					{ runId: "run-2", at: iso(e - 86_400_000), ok: false, summary: "1 job stale: db-eu" },
				],
			},
		];
		this.missions = [
			{
				id: "mis-1",
				personaId: "ira",
				goal: "Сократить счёт Hetzner на 10%",
				verify: "python3 scripts/hetzner_delta.py --target 0.10",
				tokenBudget: 200_000,
				tokensUsed: 48_200,
				runs: 3,
				state: "running",
				lastRunAt: iso(e - 3_600_000),
				lastSummary: "Найдены 4 простаивающих сервера",
			},
		];
		this.sessions = [
			{ ref: "omp:sess-a1", harness: "omp", title: "omp — council-gui", routes: ["collab", "rpc"] },
			{
				ref: "codex:win-77",
				harness: "codex",
				title: "Codex — infra-report",
				routes: ["computer_use"],
				window: { class: "codex", pid: 4242 },
			},
		];
		this.consent = [
			{
				id: "cons-1",
				personaId: "max",
				subjectName: "Max Example",
				scope: "style from public posts",
				modalities: ["text"],
				art9Explicit: false,
				hrUse: false,
				signedTextSha256: "ab".repeat(32),
				grantedAt: iso(e - 20 * 86_400_000),
			},
		];
		this.captured = [
			{ at: iso(e - 120_000), source: "screen", window: "foot — ssh prod-ceph-1", redacted: false },
			{ at: iso(e - 90_000), source: "screen", window: "Bitwarden", redacted: true },
			{ at: iso(e - 30_000), source: "mic", redacted: false },
		];
	}

	async start(): Promise<void> {
		fs.mkdirSync(this.opts.runtimeDir, { recursive: true });
		fs.rmSync(this.socketPath, { force: true });
		const server = net.createServer(socket => this.#onConnection(socket));
		this.#server = server;
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		server.once("error", reject);
		server.listen(this.socketPath, () => {
			fs.chmodSync(this.socketPath, 0o600);
			resolve();
		});
		await promise;
	}

	async stop(): Promise<void> {
		for (const t of this.#timers) clearTimeout(t);
		this.#timers.clear();
		for (const c of this.#conns) c.socket.destroy();
		this.#conns.clear();
		const server = this.#server;
		this.#server = null;
		if (server) {
			const { promise, resolve } = Promise.withResolvers<void>();
			server.close(() => resolve());
			await promise;
		}
		fs.rmSync(this.socketPath, { force: true });
	}

	#later(ms: number, fn: () => void): Timer {
		const t = setTimeout(() => {
			this.#timers.delete(t);
			fn();
		}, ms);
		this.#timers.add(t);
		return t;
	}

	#onConnection(socket: net.Socket): void {
		const conn: Conn = {
			socket,
			authed: false,
			presenceKey: null,
			topics: new Set(),
			subscriptionId: null,
			buffer: "",
			deaf: false,
		};
		this.#conns.add(conn);
		socket.setEncoding("utf8");
		socket.on("data", chunk => {
			conn.buffer += chunk;
			let nl = conn.buffer.indexOf("\n");
			while (nl !== -1) {
				const line = conn.buffer.slice(0, nl);
				conn.buffer = conn.buffer.slice(nl + 1);
				if (line.trim()) void this.#onLine(conn, line);
				nl = conn.buffer.indexOf("\n");
			}
		});
		socket.on("close", () => this.#conns.delete(conn));
		socket.on("error", () => {});
	}

	#write(conn: Conn, message: unknown): void {
		if (!conn.socket.destroyed) conn.socket.write(`${JSON.stringify(message)}\n`);
	}

	emit(event: CouncilEvent): void {
		for (const conn of this.#conns) {
			if (conn.authed && !conn.deaf && conn.subscriptionId && conn.topics.has(event.topic)) {
				this.#write(conn, {
					jsonrpc: "2.0",
					method: "council.event",
					params: { subscriptionId: conn.subscriptionId, event },
				});
			}
		}
	}

	async #onLine(conn: Conn, line: string): Promise<void> {
		let req: { id?: number | string; method?: string; params?: unknown; presence?: PresenceProof };
		try {
			req = JSON.parse(line);
		} catch {
			this.#write(conn, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
			return;
		}
		try {
			if (this.opts.delayMs > 0 && req.method !== "council.hello") await Bun.sleep(this.opts.delayMs);
			const result = await this.#dispatch(conn, req);
			this.#write(conn, { jsonrpc: "2.0", id: req.id, result });
		} catch (err) {
			const e =
				err instanceof RpcError ? err : new RpcError(-32603, err instanceof Error ? err.message : String(err));
			this.#write(conn, { jsonrpc: "2.0", id: req.id, error: { code: e.code, message: e.message, data: e.data } });
		}
	}

	#verifyPresence(conn: Conn, method: string, params: unknown, proof: PresenceProof | undefined): void {
		if (!proof || !conn.presenceKey)
			throw new RpcError(COUNCIL_IPC_ERRORS.presenceRequired, "presence proof required");
		if (Math.abs(Date.now() - proof.at) > 30_000)
			throw new RpcError(COUNCIL_IPC_ERRORS.presenceRequired, "stale proof");
		if (this.#seenProofs.has(proof.id)) throw new RpcError(COUNCIL_IPC_ERRORS.presenceRequired, "replayed proof");
		const digest = crypto
			.createHash("sha256")
			.update(canonicalJson(params ?? {}))
			.digest("hex");
		const expected = crypto
			.createHmac("sha256", conn.presenceKey)
			.update(`${proof.id}.${proof.at}.${method}.${digest}`)
			.digest();
		const actual = Buffer.from(proof.mac, "base64");
		if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
			throw new RpcError(COUNCIL_IPC_ERRORS.presenceRequired, "bad proof");
		}
		this.#seenProofs.add(proof.id);
	}

	#tierFor(method: Method, params: Record<string, unknown>): IpcTier {
		if (method === "council.controls.set") {
			const p = params as { personaId?: string; controls: Partial<Controls> };
			const current = p.personaId ? (this.personaControls.get(p.personaId) ?? NO_CONTROLS) : this.controls;
			return controlsSetTier(current, p.controls ?? {});
		}
		if (method === "council.settings.set") {
			return councilSettingsTier(this.settings, (params as { settings: Partial<CouncilSettings> }).settings ?? {});
		}
		return COUNCIL_IPC_TIERS[method];
	}

	async #dispatch(conn: Conn, req: { method?: string; params?: unknown; presence?: PresenceProof }): Promise<unknown> {
		const method = req.method as Method;
		const params = (req.params ?? {}) as Record<string, unknown>;
		if (!method || !(method in COUNCIL_IPC_TIERS)) throw new RpcError(-32601, `method not found: ${req.method}`);
		this.calls.push({ method, presence: Boolean(req.presence), params });
		if (this.opts.logCalls) console.log(`CALL ${JSON.stringify({ method, presence: Boolean(req.presence) })}`);
		if (method === "council.hello") {
			if (params.token !== this.token) throw new RpcError(COUNCIL_IPC_ERRORS.unauthorized, "bad token");
			if (params.protocol !== COUNCIL_IPC_PROTOCOL_VERSION)
				throw new RpcError(COUNCIL_IPC_ERRORS.protocolMismatch, "protocol");
			conn.authed = true;
			return { protocol: COUNCIL_IPC_PROTOCOL_VERSION, install: this.opts.install, version: "test-1", live: true };
		}
		if (!conn.authed) throw new RpcError(COUNCIL_IPC_ERRORS.unauthorized, "hello first");
		const tier = this.#tierFor(method, params);
		if (tier !== "read" && tier !== "act") {
			this.#verifyPresence(conn, method, req.params, req.presence);
			if ((tier === "relax_privacy" || tier === "consent") && this.opts.polkit !== "allow") {
				throw new RpcError(COUNCIL_IPC_ERRORS.tierDenied, "polkit denied", { reason: "polkit_denied" });
			}
		} else if (req.presence) {
			this.#verifyPresence(conn, method, req.params, req.presence);
		}
		return this.#handle(conn, method, params, Boolean(req.presence));
	}

	#status(): CouncilStatus {
		return {
			install: this.opts.install,
			live: true,
			version: "test-1",
			protocol: COUNCIL_IPC_PROTOCOL_VERSION,
			uptimeMs: Date.now() - this.startedAt,
			controls: this.controls,
			personas: this.personas.map(p => ({ id: p.id, activity: this.activity.get(p.id) ?? "idle" })),
			servers: [
				{ name: "stt", ok: true },
				{ name: "tts", ok: true },
				{ name: "llm", ok: true },
				{ name: "vlm", ok: false, detail: "warming up" },
				{ name: "bm", ok: true },
				{ name: "salience", ok: true },
			],
			degraded: [],
			perception: this.#perception(),
		};
	}

	#message(id: string): ChatMessage {
		for (const list of this.messages.values()) {
			const m = list.find(x => x.id === id);
			if (m) return m;
		}
		throw new RpcError(-32602, `no message ${id}`);
	}

	#store(m: ChatMessage): ChatMessage {
		const list = this.messages.get(m.chatId) ?? [];
		const i = list.findIndex(x => x.id === m.id);
		if (i === -1) list.push(m);
		else list[i] = m;
		this.messages.set(m.chatId, list);
		const chat = this.chats.find(c => c.id === m.chatId);
		if (chat) chat.lastMessageAt = m.at;
		this.emit({ topic: "chat", message: m });
		return m;
	}

	#setActivity(personaId: string, activity: PersonaActivity, detail?: string): void {
		this.activity.set(personaId, activity);
		this.emit({ topic: "activity", personaId, activity, detail });
	}

	#effectiveControls(personaId?: string): Controls {
		const own = personaId ? (this.personaControls.get(personaId) ?? NO_CONTROLS) : NO_CONTROLS;
		return {
			mute: this.controls.mute || own.mute,
			deaf: this.controls.deaf || own.deaf,
			blind: this.controls.blind || own.blind,
			dnd: this.controls.dnd || own.dnd,
			paused: this.controls.paused || own.paused,
		};
	}

	#perception(): { screen: boolean; mic: boolean } {
		const live = [...this.calls_.values()].find(c => !c.ended);
		if (!live) return { screen: false, mic: false };
		const ids = this.chats.find(c => c.id === live.chatId)?.personaIds ?? [];
		return {
			screen: ids.some(id => !this.#effectiveControls(id).blind),
			mic: ids.some(id => !this.#effectiveControls(id).mute),
		};
	}

	#emitPerception(): void {
		this.emit({ topic: "perception_indicator", ...this.#perception() });
	}

	#reply(chatId: string, yuriMessage: ChatMessage): void {
		const chat = this.chats.find(c => c.id === chatId);
		if (!chat) return;
		const responders = chat.kind === "group" ? chat.personaIds : chat.personaIds.slice(0, 1);
		const issueId = this.#id("iss");
		const timers: Timer[] = [];
		this.#later(40, () => this.#store({ ...yuriMessage, status: "delivered" }));
		responders.forEach((personaId, index) => {
			const base = 120 + index * 80;
			timers.push(this.#later(base, () => this.#setActivity(personaId, "thinking", "проверяет факты")));
			const replyId = this.#id("reply");
			const verdictBearing = yuriMessage.text.includes("?");
			const sentences = verdictBearing
				? [
						"Проверила расчётом.",
						" Вывод: не стоит, запас кончается раньше.",
						" Что изменит вывод: новый узел до января.",
					]
				: ["Принято.", " Записала в контекст."];
			const choice = index % 2;
			const at = new Date().toISOString();
			let text = "";
			sentences.forEach((sentence, i) => {
				timers.push(
					this.#later(base + this.opts.replyDelayMs + 200 + i * 160, () => {
						if (i === 0) this.#setActivity(personaId, "speaking");
						text += sentence;
						this.#store({
							id: replyId,
							chatId,
							author: { type: "persona", personaId },
							at,
							text,
							status: i === sentences.length - 1 ? "processed" : "sent",
							reactions: {},
							aiGenerated: true,
							verdictChip: verdictBearing
								? { issueId, choice, label: choice === 0 ? "Не стоит" : "Стоит", confidence: 0.7 }
								: undefined,
							// What the daemon's conversation engine attaches to a first verdict (machine-made explanation).
							cards: verdictBearing
								? [
										{
											type: "position_change",
											id: `${issueId}:${personaId}`,
											change: {
												personaId,
												issueId,
												from: null,
												to: choice,
												at,
												deltaType: "initial",
												causeEvidenceIds: ["vrun_t1", "ev_t1", "ev_t2"],
											},
											explanation: "позиция изменилась (initial)",
										},
									]
								: undefined,
						});
					}),
				);
			});
			timers.push(
				this.#later(base + this.opts.replyDelayMs + 200 + sentences.length * 160, () => {
					this.#setActivity(personaId, "done");
					this.#store({ ...yuriMessage, status: "processed" });
				}),
			);
		});
		this.streams.set(chatId, timers);
	}

	#startCallStream(callId: string, chatId: string): void {
		const personaIds = this.chats.find(c => c.id === chatId)?.personaIds ?? [];
		this.emit({ topic: "call", callId, state: "connecting" });
		this.#later(150, () => {
			this.emit({ topic: "call", callId, state: "active" });
			this.#emitPerception();
		});
		const shapes = ["aa", "ih", "ou", "ee", "oh", "sil"] as const;
		const lines = [
			"Слышу тебя.",
			"Посмотрела экран: сборка упала на тестах.",
			"Предлагаю сначала откатить последний коммит.",
		];
		let tick = 0;
		const loop = () => {
			const call = this.calls_.get(callId);
			if (!call || call.ended) return;
			tick += 1;
			const personaId = personaIds[0];
			if (personaId && !this.#effectiveControls(personaId).deaf) {
				this.emit({
					topic: "call",
					callId,
					state: "active",
					viseme: {
						personaId,
						t: tick * 120,
						shape: shapes[tick % shapes.length],
						weight: 0.3 + 0.6 * Math.abs(Math.sin(tick)),
					},
				});
			}
			if (tick % 8 === 0) {
				const line = lines[(tick / 8) % lines.length];
				this.emit({ topic: "call", callId, state: "active", caption: { personaId, text: line, final: true } });
			}
			this.#later(120, loop);
		};
		this.#later(300, loop);
	}

	async #handle(conn: Conn, method: Method, params: Record<string, unknown>, withPresence: boolean): Promise<unknown> {
		const p = params as never;
		switch (method) {
			case "council.presence.register":
				conn.presenceKey = Buffer.from((params as { key: string }).key, "base64");
				return { ok: true };
			case "council.events.subscribe":
				conn.topics = new Set((params as { topics: CouncilEventTopic[] }).topics);
				conn.subscriptionId = this.#id("sub");
				conn.deaf = false;
				return { subscriptionId: conn.subscriptionId };
			case "council.status":
				return this.#status();
			case "council.persona.list":
				return this.personas;
			case "council.persona.get": {
				const persona = this.personas.find(x => x.id === (p as { id: string }).id);
				if (!persona) throw new RpcError(-32602, "no persona");
				return persona;
			}
			case "council.persona.templates":
				return [
					{
						id: "tpl-sre",
						title: "Коллега-инженер",
						persona: {
							kind: "colleague",
							title: "Инженер по надёжности",
							lens: { domains: ["sre"], checklist: ["rollback path"] },
							avatar: { type: "shape", shape: "circle", color: "#0A84FF" },
						},
					},
					{
						id: "tpl-friend",
						title: "Друг-скептик",
						persona: {
							kind: "friend",
							title: "Друг",
							avatar: { type: "shape", shape: "squircle", color: "#30D158" },
						},
					},
					{
						id: "tpl-fin",
						title: "Финансовый аналитик",
						persona: {
							kind: "colleague",
							title: "FinOps",
							lens: { domains: ["finops"], checklist: ["TCO"] },
							avatar: { type: "shape", shape: "blob", color: "#BF5AF2" },
						},
					},
				];
			case "council.persona.upsert": {
				const incoming = (params as { persona: Persona }).persona;
				const existing = this.personas.find(x => x.id === incoming.id);
				const persona = {
					...incoming,
					version: existing ? existing.version + 1 : 1,
					updatedAt: new Date().toISOString(),
				};
				this.personas = existing
					? this.personas.map(x => (x.id === persona.id ? persona : x))
					: [...this.personas, persona];
				if (!existing) {
					this.activity.set(persona.id, "idle");
					const chat: Chat = {
						id: `chat-${persona.id}`,
						kind: "direct",
						personaIds: [persona.id],
						title: persona.name,
						pinned: false,
						muted: false,
						unread: 0,
						needsAttention: false,
					};
					this.chats.push(chat);
					this.messages.set(chat.id, []);
				}
				return persona;
			}
			case "council.persona.duplicate": {
				const { id, name } = params as { id: string; name: string };
				const source = this.personas.find(x => x.id === id);
				if (!source) throw new RpcError(-32602, "no persona");
				const copy = {
					...source,
					id: this.#id("persona"),
					name,
					primary: false,
					version: 1,
					createdAt: new Date().toISOString(),
				};
				this.personas.push(copy);
				return copy;
			}
			case "council.persona.rollback": {
				const persona = this.personas.find(x => x.id === (params as { id: string }).id);
				if (!persona) throw new RpcError(-32602, "no persona");
				return { ...persona, version: (params as { version: number }).version };
			}
			case "council.persona.generateAvatar": {
				const out = path.join(this.opts.root, "media", `${(params as { id: string }).id}-avatar.svg`);
				fs.writeFileSync(
					out,
					`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="30" fill="#5E5CE6"/></svg>`,
				);
				return { path: out };
			}
			case "council.chat.list":
				return this.chats;
			case "council.chat.create": {
				const { kind, personaIds, title } = params as { kind: Chat["kind"]; personaIds: string[]; title?: string };
				const chat: Chat = {
					id: this.#id("chat"),
					kind,
					personaIds,
					title: title ?? personaIds.map(id => this.personas.find(x => x.id === id)?.name ?? id).join(", "),
					pinned: false,
					muted: false,
					unread: 0,
					needsAttention: false,
				};
				this.chats.push(chat);
				this.messages.set(chat.id, []);
				return chat;
			}
			case "council.chat.settings": {
				const { chatId, ...rest } = params as {
					chatId: string;
					disappearingHours?: number;
					muted?: boolean;
					pinned?: boolean;
				};
				const chat = this.chats.find(c => c.id === chatId);
				if (!chat) throw new RpcError(-32602, "no chat");
				Object.assign(chat, Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)));
				return chat;
			}
			case "council.chat.history": {
				const { chatId, limit } = params as { chatId: string; limit: number };
				return (this.messages.get(chatId) ?? []).slice(-limit);
			}
			case "council.chat.send": {
				const sp = params as CouncilIpcMethods["council.chat.send"]["params"];
				const prior = this.clientMessageIds.get(sp.clientMessageId);
				if (prior) return prior;
				const chat = this.chats.find(c => c.id === sp.chatId);
				const message: ChatMessage = {
					id: this.#id("msg"),
					chatId: sp.chatId,
					author: { type: "yuri" },
					at: new Date().toISOString(),
					text: sp.text,
					status: "sent",
					replyTo: sp.replyTo,
					threadId: sp.threadId,
					reactions: {},
					attachments: sp.attachments,
					voiceNote: sp.voiceNotePath
						? { path: sp.voiceNotePath, durationMs: 2000, transcript: "Расшифровка голосового сообщения" }
						: undefined,
					aiGenerated: false,
					expiresAt: chat?.disappearingHours
						? new Date(Date.now() + chat.disappearingHours * 3_600_000).toISOString()
						: undefined,
				};
				this.clientMessageIds.set(sp.clientMessageId, message);
				this.calls[this.calls.length - 1].presence = withPresence;
				if (this.opts.dropEventsAfterSend > 0) {
					this.opts.dropEventsAfterSend -= 1;
					conn.deaf = true;
				}
				this.#store(message);
				this.#reply(sp.chatId, message);
				return message;
			}
			case "council.chat.edit": {
				const { messageId, text } = params as { messageId: string; text: string };
				const m = this.#message(messageId);
				if (Date.now() - Date.parse(m.at) > 15 * 60_000) throw new RpcError(-32602, "edit window closed");
				return this.#store({ ...m, text, editedAt: new Date().toISOString() });
			}
			case "council.chat.react": {
				const { messageId, emoji } = params as { messageId: string; emoji: string | null };
				const m = this.#message(messageId);
				const reactions = { ...m.reactions };
				if (emoji) reactions.yuri = emoji;
				else delete reactions.yuri;
				return this.#store({ ...m, reactions });
			}
			case "council.chat.pin": {
				const { messageId, pinned } = params as { messageId: string; pinned: boolean };
				const m = this.#message(messageId);
				const already = (this.messages.get(m.chatId) ?? []).filter(x => x.pinned && x.id !== m.id).length;
				if (pinned && already >= 3) throw new RpcError(-32602, "pin limit 3");
				return this.#store({ ...m, pinned });
			}
			case "council.chat.star": {
				const { messageId, starred } = params as { messageId: string; starred: boolean };
				return this.#store({ ...this.#message(messageId), starred });
			}
			case "council.chat.stop": {
				const { chatId } = params as { chatId: string };
				const timers = this.streams.get(chatId) ?? [];
				for (const t of timers) {
					clearTimeout(t);
					this.#timers.delete(t);
				}
				this.streams.delete(chatId);
				for (const id of this.chats.find(c => c.id === chatId)?.personaIds ?? []) this.#setActivity(id, "idle");
				return { stopped: timers.length > 0 };
			}
			case "council.search": {
				const q = String((params as { query: string }).query).toLowerCase();
				const hits = [];
				for (const [chatId, list] of this.messages) {
					for (const m of list) {
						if (m.text.toLowerCase().includes(q))
							hits.push({ kind: "chat" as const, id: m.id, chatId, snippet: m.text, at: m.at });
					}
				}
				for (const m of this.memory) {
					if (m.text.toLowerCase().includes(q))
						hits.push({
							kind: "memory" as const,
							id: m.id,
							personaId: m.personaId,
							snippet: m.text,
							at: m.recordedAt,
						});
				}
				return hits;
			}
			case "council.card.resolve": {
				const { cardId, decision, answer } = params as { cardId: string; decision: string; answer?: string };
				for (const list of this.messages.values()) {
					for (const m of list) {
						const card = m.cards?.find(c => c.id === cardId);
						if (!card) continue;
						const cards = m.cards?.map(c => {
							if (c.id !== cardId) return c;
							if (c.type === "question") return { ...c, answer };
							if (c.type === "approval" || c.type === "draft")
								return { ...c, state: decision === "approve" ? ("approved" as const) : ("rejected" as const) };
							return c;
						});
						this.#store({ ...m, cards });
						return { ok: true };
					}
				}
				throw new RpcError(-32602, "no card");
			}
			case "council.call.start": {
				const { chatId } = params as { chatId: string };
				const callId = this.#id("call");
				this.calls_.set(callId, { chatId, startedAt: Date.now() });
				this.#startCallStream(callId, chatId);
				return { callId };
			}
			case "council.call.end": {
				const { callId, rating } = params as { callId: string; rating?: string };
				const call = this.calls_.get(callId);
				if (!call) throw new RpcError(-32602, "no call");
				if (!call.ended) {
					call.ended = {
						durationMs: Date.now() - call.startedAt,
						transcriptPath: path.join(this.opts.root, `${callId}.md`),
					};
					fs.writeFileSync(call.ended.transcriptPath, "# Call transcript\n");
					this.emit({ topic: "call", callId, state: "ended" });
					this.#emitPerception();
				}
				if (rating) call.rating = rating;
				return call.ended;
			}
			case "council.call.rate": {
				const { callId, rating } = params as { callId: string; rating: string };
				const call = this.calls_.get(callId);
				if (!call) throw new RpcError(-32602, "no call");
				call.rating = rating;
				return { ok: true };
			}
			case "council.call.invite": {
				const { callId, personaId } = params as { callId: string; personaId: string };
				const call = this.calls_.get(callId);
				const chat = this.chats.find(c => c.id === call?.chatId);
				if (!call || !chat) throw new RpcError(-32602, "no call");
				if (!chat.personaIds.includes(personaId)) chat.personaIds = [...chat.personaIds, personaId];
				return { ok: true };
			}
			case "council.call.settings":
				return { ok: true };
			case "council.controls.get": {
				const { personaId } = params as { personaId?: string };
				return personaId ? (this.personaControls.get(personaId) ?? { ...NO_CONTROLS }) : this.controls;
			}
			case "council.controls.set": {
				const { personaId, controls } = params as { personaId?: string; controls: Partial<Controls> };
				if (personaId) {
					const next = { ...(this.personaControls.get(personaId) ?? NO_CONTROLS), ...controls };
					this.personaControls.set(personaId, next);
					this.emit({ topic: "controls", personaId, controls: next });
					this.#emitPerception();
					return next;
				}
				this.controls = { ...this.controls, ...controls };
				this.emit({ topic: "controls", controls: this.controls });
				this.#emitPerception();
				return this.controls;
			}
			case "council.controls.stopAll":
				this.controls = { mute: true, deaf: true, blind: true, dnd: true, paused: true };
				this.emit({ topic: "controls", controls: this.controls });
				this.#emitPerception();
				return { ok: true };
			case "council.live.switch":
				return { live: (params as { install: "main" | "local" }).install };
			case "council.memory.query": {
				const { personaId, query, partition } = params as { personaId: string; query: string; partition?: string };
				const q = query.toLowerCase();
				return this.memory.filter(
					m =>
						m.personaId === personaId &&
						(!partition || m.partition === partition) &&
						(!q || m.text.toLowerCase().includes(q)),
				);
			}
			case "council.memory.forget": {
				const { itemId } = params as { itemId: string };
				const before = this.memory.length;
				this.memory = this.memory.filter(m => m.id !== itemId);
				return { ok: this.memory.length < before };
			}
			case "council.memory.write": {
				const w = params as {
					personaId: string;
					partition: MemoryItem["partition"];
					text: string;
					kind: "yuri_said" | "testimony";
				};
				const now = new Date().toISOString();
				const item = {
					id: this.#id("mem"),
					personaId: w.personaId,
					partition: w.partition,
					text: w.text,
					source: "council-gui",
					kind: w.kind,
					recordedAt: now,
					validFrom: now,
					legalBasis: "consent",
					signature: "hmac:new",
					authoredBy: "yuri",
				} as MemoryItem;
				this.memory.push(item);
				return item;
			}
			case "council.memory.supersede": {
				const { itemId } = params as { itemId: string };
				const item = this.memory.find(m => m.id === itemId);
				if (!item) throw new RpcError(-32602, "no item");
				item.validTo = new Date().toISOString();
				return { ok: true };
			}
			case "council.memory.resign": {
				const { itemId } = params as { itemId: string };
				const item = this.memory.find(m => m.id === itemId);
				if (!item) throw new RpcError(-32602, "no item");
				Object.assign(item, { kind: "tool_result", signature: "hmac:resigned" });
				return item;
			}
			case "council.memory.export": {
				// Test double of the OCAR archive: same validation rules, opaque bytes (real crypto lives in core).
				const { path: target, passphrase } = params as { path: string; passphrase: string };
				if ([...passphrase].length < 12 || new Set(passphrase).size < 4) {
					throw new RpcError(-32602, "archive passphrase must have at least 12 characters");
				}
				const bytes = Buffer.concat([Buffer.from("OCAR"), crypto.randomBytes(512)]);
				fs.writeFileSync(target, bytes);
				return {
					path: target,
					bytes: bytes.length,
					sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
				};
			}
			case "council.memory.import": {
				const { source, passphrase, personaIds } = params as {
					source: string;
					passphrase?: string;
					personaIds?: string[];
				};
				if (source === "council" && (!passphrase || passphrase.length < 12)) {
					throw new RpcError(
						-32602,
						"council archive did not authenticate: wrong passphrase or the file was modified",
					);
				}
				return source === "council"
					? {
							imported: 12,
							warnings: ["3 notes were signed by another machine and are read as external_unsigned"],
						}
					: {
							imported: 41,
							warnings: [`imported into ${(personaIds ?? []).join(", ")} as yuri_said relationship memory`],
						};
			}
			case "council.positions":
				return [];
			case "council.watch.list":
				return this.watch;
			case "council.watch.propose": {
				const { personaId, description } = params as { personaId: string; description: string };
				const rule: WatchRule = {
					id: this.#id("w"),
					personaId,
					description,
					trigger: description,
					action: "notify",
					createdBy: "yuri",
					status: "proposed",
				};
				this.watch.push(rule);
				return rule;
			}
			case "council.watch.confirm": {
				const { id, active } = params as { id: string; active: boolean };
				const rule = this.watch.find(w => w.id === id);
				if (!rule) throw new RpcError(-32602, "no rule");
				rule.status = active ? "active" : "revoked";
				return rule;
			}
			case "council.routine.list":
				return this.routines;
			case "council.routine.upsert": {
				const routine = (params as { routine: RoutineInfo }).routine;
				this.routines = [...this.routines.filter(r => r.id !== routine.id), routine];
				return routine;
			}
			case "council.routine.test": {
				const { id } = params as { id: string };
				const runId = this.#id("run");
				this.emit({ topic: "routines", routineId: id, runId, state: "started" });
				this.#later(200, () => {
					const routine = this.routines.find(r => r.id === id);
					if (routine)
						routine.lastRuns = [
							{ runId, at: new Date().toISOString(), ok: true, summary: "test run OK" },
							...routine.lastRuns,
						].slice(0, 20);
					this.emit({ topic: "routines", routineId: id, runId, state: "succeeded" });
				});
				return { runId };
			}
			case "council.mission.start": {
				const m = params as { personaId: string; goal: string; verify: string; tokenBudget: number };
				const mission: MissionInfo = { id: this.#id("mis"), ...m, tokensUsed: 0, runs: 0, state: "running" };
				this.missions.push(mission);
				return { missionId: mission.id };
			}
			case "council.mission.list":
				return this.missions;
			case "council.mission.stop": {
				const mission = this.missions.find(m => m.id === (params as { missionId: string }).missionId);
				if (mission) mission.state = "stopped";
				return { ok: Boolean(mission) };
			}
			case "council.session.list":
				return this.sessions;
			case "council.session.join": {
				const { personaId, sessionRef } = params as { personaId: string; sessionRef: string };
				const joinId = this.#id("join");
				this.joins.set(joinId, { personaId, sessionRef, mode: "preview" });
				return { joinId };
			}
			case "council.session.leave":
				return { ok: this.joins.delete((params as { joinId: string }).joinId) };
			case "council.session.preview":
				return [
					{ at: new Date().toISOString(), role: "user", text: "Почини тест council-gui" },
					{ at: new Date().toISOString(), role: "assistant", text: "Запускаю bun test test/council" },
				];
			case "council.session.takeover": {
				const join = this.joins.get((params as { joinId: string }).joinId);
				if (!join) throw new RpcError(-32602, "no join");
				join.mode = (params as { mode: "preview" | "takeover" }).mode;
				return { ok: true };
			}
			case "council.consent.list":
				return this.consent;
			case "council.consent.record": {
				const record = {
					...(params as { record: Omit<ConsentRecord, "id" | "grantedAt"> }).record,
					id: this.#id("cons"),
					grantedAt: new Date().toISOString(),
				} as ConsentRecord;
				this.consent.push(record);
				return record;
			}
			case "council.consent.revoke": {
				const record = this.consent.find(c => c.id === (params as { id: string }).id);
				if (!record) throw new RpcError(-32602, "no consent");
				record.revokedAt = new Date().toISOString();
				return { receiptPath: path.join(this.opts.root, `receipt-${record.id}.json`) };
			}
			case "council.privacy.captured":
				return this.captured;
			case "council.privacy.delete": {
				const { source } = params as { source?: string };
				const before = this.captured.length;
				this.captured = !source || source === "all" ? [] : this.captured.filter(c => c.source !== source);
				return { deleted: before - this.captured.length };
			}
			case "council.usage":
				return [
					{ personaId: "vera", install: "main", runs: 42, tokens: 512_340, costUsd: 3.18 },
					{ personaId: "ira", install: "main", runs: 7, tokens: 61_002, costUsd: 0.41 },
					{ personaId: "max", install: "local", runs: 11, tokens: 88_000, costUsd: 0 },
				];
			case "council.settings.get":
				return this.settings;
			case "council.settings.set":
				this.settings = { ...this.settings, ...(params as { settings: Partial<CouncilSettings> }).settings };
				return this.settings;
			case "council.gateway.status":
				return {
					enabled: true,
					running: true,
					install: this.opts.install,
					origins: ["https://council.local:18443"],
					fingerprint: "SHA256:aa:bb:cc",
					caFingerprint: "SHA256:dd:ee:ff",
					caCreated: iso(this.opts.epoch - 86_400_000),
					push: false,
				};
			case "council.gateway.pair.begin": {
				const pairingId = this.#id("pair");
				this.#later(300, () =>
					this.emit({ topic: "gateway", kind: "pair_request", pairingId, deviceName: "Pixel 9", sas: "418 207" }),
				);
				return {
					pairingId,
					url: `https://council.local:18443/pair/${pairingId}`,
					qrSvg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 21 21"><rect width="21" height="21" fill="#fff"/><rect x="1" y="1" width="7" height="7" fill="#000"/><rect x="13" y="1" width="7" height="7" fill="#000"/><rect x="1" y="13" width="7" height="7" fill="#000"/></svg>`,
					fingerprint: "SHA256:aa:bb:cc",
					caFingerprint: "SHA256:dd:ee:ff",
					expiresAt: new Date(Date.now() + 300_000).toISOString(),
				};
			}
			case "council.gateway.pair.confirm": {
				const { approve } = params as { pairingId: string; approve: boolean };
				if (!approve) return { ok: true };
				const deviceId = this.#id("dev");
				this.devices.push({ id: deviceId, name: "Pixel 9", createdAt: new Date().toISOString(), push: false });
				this.emit({ topic: "gateway", kind: "paired", deviceId });
				return { ok: true, deviceId };
			}
			case "council.gateway.devices":
				return this.devices;
			case "council.gateway.revoke": {
				const device = this.devices.find(d => d.id === (params as { deviceId: string }).deviceId);
				if (!device) throw new RpcError(-32602, "no device");
				device.revokedAt = new Date().toISOString();
				this.emit({ topic: "gateway", kind: "device_revoked", deviceId: device.id });
				return { ok: true };
			}
			case "council.bench.injectAudio":
				throw new RpcError(-32601, "bench disabled");
			default:
				throw new RpcError(-32601, `method not implemented in test daemon: ${method}`);
		}
	}
}

if (import.meta.main) {
	const args = process.argv.slice(2);
	const arg = (name: string) => {
		const i = args.indexOf(name);
		return i === -1 ? undefined : args[i + 1];
	};
	const runtimeDir = arg("--runtime-dir");
	const root = arg("--root");
	if (!runtimeDir || !root) {
		console.error(
			"usage: test-daemon.ts --runtime-dir <dir> --root <dir> [--install main|local] [--delay-ms N] [--polkit allow|deny]",
		);
		process.exit(2);
	}
	const daemon = new TestDaemon({
		runtimeDir,
		root,
		install: arg("--install") === "local" ? "local" : "main",
		delayMs: Number(arg("--delay-ms") ?? 0),
		polkit: arg("--polkit") === "deny" ? "deny" : "allow",
		empty: args.includes("--empty"),
		logCalls: args.includes("--log-calls"),
		chatless: (arg("--chatless") ?? "").split(",").filter(Boolean),
		replyDelayMs: Number(arg("--reply-delay-ms") ?? 0),
		dropEventsAfterSend: Number(arg("--drop-events-after-send") ?? 0),
		// e2e: seed relative to the current minute so new messages sort after the seeded history.
		...(args.includes("--epoch-today") ? { epoch: Math.floor(Date.now() / 60_000) * 60_000 } : {}),
	});
	await daemon.start();
	console.log(`READY ${daemon.socketPath}`);
	const shutdown = async () => {
		await daemon.stop();
		process.exit(0);
	};
	process.on("SIGTERM", shutdown);
	process.on("SIGINT", shutdown);
}
