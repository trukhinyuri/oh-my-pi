/**
 * The real council daemon wiring (CouncilIpcServer + buildHandlers + ChatStore + ConversationEngine + stores) with a
 * scripted brain, for GUI e2e that must exercise the daemon's own transport and event order (test-only; never shipped).
 * The scripted turn mirrors a live chat reply: thinking for a while, verdict chip, initial position, evidence card,
 * streamed sentences (`pending` → `sent`), then `done`.
 *
 * CLI: bun real-daemon.ts --runtime-dir <dir> --root <dir> [--reply-delay-ms N] [--evidence-bytes N]
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { BrainInput, BrainOutput, CouncilRuntime } from "@oh-my-pi/pi-coding-agent/council/contracts";
import { ApprovalCards } from "@oh-my-pi/pi-coding-agent/council/daemon/approvals";
import { ensureToken, PresenceVerifier } from "@oh-my-pi/pi-coding-agent/council/daemon/auth";
import { CallManager } from "@oh-my-pi/pi-coding-agent/council/daemon/calls";
import { ChatStore } from "@oh-my-pi/pi-coding-agent/council/daemon/chat-store";
import { ControlsStore } from "@oh-my-pi/pi-coding-agent/council/daemon/controls";
import { ConversationEngine, PerceptionBuffer } from "@oh-my-pi/pi-coding-agent/council/daemon/conversation";
import { createEventFanout, createTierResolver } from "@oh-my-pi/pi-coding-agent/council/daemon/dispatch";
import { buildHandlers } from "@oh-my-pi/pi-coding-agent/council/daemon/handlers";
import { CouncilIpcServer } from "@oh-my-pi/pi-coding-agent/council/daemon/ipc-server";
import { LiveLock } from "@oh-my-pi/pi-coding-agent/council/daemon/live-lock";
import { ensureDaemonDirs, resolveDaemonPaths } from "@oh-my-pi/pi-coding-agent/council/daemon/paths";
import { CouncilSettingsStore } from "@oh-my-pi/pi-coding-agent/council/daemon/settings-store";
import { SessionJoinManager } from "@oh-my-pi/pi-coding-agent/council/drivers/sessions";
import type { CouncilEvent } from "@oh-my-pi/pi-coding-agent/council/ipc-protocol";
import { WatchRuleStore } from "@oh-my-pi/pi-coding-agent/council/proactivity/watch-rules";
import { FilePersonaRegistry } from "@oh-my-pi/pi-coding-agent/council/registry";
import { CouncilScheduler } from "@oh-my-pi/pi-coding-agent/council/scheduler/scheduler";
import {
	InboxStore,
	MissionStore,
	RoutineStore,
	UsageLedger,
} from "@oh-my-pi/pi-coding-agent/council/scheduler/stores";
import { createSecretScanner } from "@oh-my-pi/pi-coding-agent/council/secrets";
import { TtsEngineRegistry } from "@oh-my-pi/pi-coding-agent/council/voice/tts-engine";
import { makeCrypto, makePersona } from "../../../../coding-agent/test/council/eval-fakes";

export interface RealDaemonOptions {
	runtimeDir: string;
	root: string;
	replyDelayMs?: number;
	/** Size of the evidence text in the reply's evidence card (a large card makes every streamed update large). */
	evidenceBytes?: number;
}

export interface RealDaemon {
	socketPath: string;
	close(): Promise<void>;
}

function scriptedBrain(opts: Required<Pick<RealDaemonOptions, "replyDelayMs" | "evidenceBytes">>) {
	return async function* respond(input: BrainInput): AsyncIterable<BrainOutput> {
		const issueId = `iss_${input.message.id.slice(0, 8)}`;
		const at = new Date().toISOString();
		yield { type: "activity", activity: "thinking" };
		await Bun.sleep(opts.replyDelayMs);
		if (input.signal?.aborted) return;
		yield {
			type: "verdict_chip",
			issueId,
			label: "Десять рабочих дней",
			verdict: { choice: 0, confidence: 0.85 },
		} as BrainOutput;
		yield {
			type: "position_change",
			change: {
				personaId: input.persona.id,
				issueId,
				from: null,
				to: 0,
				at,
				deltaType: "initial",
				causeEvidenceIds: ["vrun_test", "ev_calendar"],
			},
		};
		yield {
			type: "card",
			card: {
				type: "evidence",
				id: `card_${issueId}`,
				items: [
					{
						id: "ev_calendar",
						text: `Будние дни 2–13 ноября 2026: 10. ${"·".repeat(opts.evidenceBytes)}`,
						source: "python:calendar",
						kind: "tool_result",
						tag: "O",
						queryId: "q1",
						authoredBy: "third_party",
					},
				],
			},
		};
		const sentences = [
			"Десять.",
			"Со 2 по 13 ноября 2026 года 12 календарных дней, из них 10 будних.",
			"Праздников в Нидерландах в эти даты нет.",
			"Что изменит вывод: другой календарь праздников.",
		];
		for (let i = 0; i < sentences.length; i++) {
			yield { type: "say_sentence", text: sentences[i], final: i === sentences.length - 1 };
			await Bun.sleep(40);
		}
	};
}

export async function startRealDaemon(opts: RealDaemonOptions): Promise<RealDaemon> {
	const replyDelayMs = opts.replyDelayMs ?? 0;
	const evidenceBytes = opts.evidenceBytes ?? 0;
	const base = {
		root: opts.root,
		memoryRoot: path.join(opts.root, "memory"),
		keysDir: path.join(opts.root, "keys"),
		runtimeDir: opts.runtimeDir,
	};
	const paths = resolveDaemonPaths(base, "main");
	ensureDaemonDirs(paths);
	const token = ensureToken(paths.token);
	const registry = new FilePersonaRegistry(base, { assertAllowed: async () => {} });
	const respond = scriptedBrain({ replyDelayMs, evidenceBytes });
	const runtime: CouncilRuntime = {
		install: "main",
		paths: base,
		personas: registry,
		consent: {
			list: async () => [],
			record: async () => {
				throw new Error("not used");
			},
			revoke: async () => ({ receiptPath: path.join(opts.root, "receipt") }),
			assertAllowed: async () => {},
		},
		memory: {
			write: async item => ({ ...item, id: "m1", recordedAt: new Date().toISOString(), signature: "sig" }),
			query: async () => [],
			forget: async () => {},
			supersede: async () => {},
			verify: () => true,
			sign: () => "sig",
			exportArchive: async target => ({ path: target, bytes: 0, sha256: "" }),
			importArchive: async () => ({ personas: 0, items: 0, warnings: [] }),
		},
		brain: { respond, considerProactive: async () => null },
		verdict: {
			verdict: async () => {
				throw new Error("not used");
			},
			gatherEvidence: async () => ({ items: [], queries: [] }),
		},
		crypto: makeCrypto(opts.root),
		secrets: createSecretScanner(),
		llmFor: () => {
			throw new Error("not used");
		},
		bm: { listTools: async () => [], call: async () => ({ content: [] }) },
		dispose: async () => {},
	};
	let server: CouncilIpcServer | null = null;
	const fanout = createEventFanout();
	const activity = new Map<string, string>();
	const publish = (e: CouncilEvent) => {
		if (e.topic === "activity") activity.set(e.personaId, e.activity);
		server?.publish(e);
		fanout.publish(e);
	};
	const controls = new ControlsStore(paths.controls);
	const settings = new CouncilSettingsStore(paths.settings);
	const chats = new ChatStore(paths.chats, paths.messages);
	const live = new LiveLock({ install: "main", lockPath: paths.liveLock, preferencePath: paths.livePreference });
	const perception = new PerceptionBuffer();
	const personas = (ids: string[]) => Promise.all(ids.map(id => registry.get(id)));
	const conversation = new ConversationEngine({
		install: "main",
		brain: runtime.brain,
		chats,
		personas,
		perception,
		publish,
		isPaused: () => false,
	});
	const approvals = new ApprovalCards({
		chats,
		chatFor: () => null,
		publish: m => publish({ topic: "chat", message: m }),
	});
	const calls = new CallManager({
		install: "main",
		callsDir: paths.calls,
		brain: runtime.brain,
		chats,
		controls,
		perception,
		personas,
		tts: new TtsEngineRegistry(),
		voiceModels: {
			probability: async () => 0,
			reset: async () => {},
			endOfTurn: async () => 0,
			start: async () => {},
		},
		publish,
		isLive: () => false,
		micSource: () => ({ start: () => {}, stop: () => {} }),
	});
	const backend = {
		run: async () => ({ ok: false, text: "", tokens: 0, costUsd: 0, toolCalls: 0, error: "not used" }),
	};
	const routines = new RoutineStore(paths.routines);
	const missions = new MissionStore(paths.missions);
	const inbox = new InboxStore(paths.inbox, paths.deadLetter);
	const usage = new UsageLedger(paths.usage);
	const scheduler = new CouncilScheduler({
		install: "main",
		claimsDir: paths.claims,
		locksDir: paths.locks,
		stateFile: paths.schedulerState,
		sessionsDir: paths.sessions,
		personas: () => registry.list(),
		controls,
		backend,
		notifier: { notify: async () => {} },
		routines,
		missions,
		inbox,
		usage,
		isLive: () => false,
		postToChat: async () => {},
		publish,
	});
	const sessions = new SessionJoinManager({
		runtimeDir: base.runtimeDir,
		clients: async () => [],
		desktopInput: {
			clients: async () => [],
			type: async () => {},
			key: async () => {},
			layouts: async () => ["us"],
			activeAddress: async () => null,
			readClipboard: async () => null,
			writeClipboard: async () => {},
			restoreClipboard: async () => {},
		},
		approvals,
	});
	const handlers = buildHandlers({
		install: "main",
		version: "real-fixture",
		startedAt: Date.now(),
		paths,
		runtime,
		templates: () => [],
		chats,
		controls,
		conversation,
		approvals,
		calls,
		watch: new WatchRuleStore(paths.watchRules),
		routines,
		missions,
		inbox,
		usage,
		scheduler,
		sessions,
		settings,
		live,
		backend,
		activity: activity as never,
		servers: async () => [],
		perception: () => ({ screen: false, mic: false }),
		bm: runtime.bm,
		degraded: () => [],
		publish,
		stopAll: async () => {
			controls.stopAll();
			conversation.stopAll();
		},
		bench: false,
	});
	const resolveTier = createTierResolver({ controls: id => controls.get(id), settings: () => settings.get() });
	server = new CouncilIpcServer({
		socketPath: paths.socket,
		token,
		install: "main",
		version: "real-fixture",
		isLive: () => live.held,
		handlers,
		presence: new PresenceVerifier(),
		polkit: async () => true,
		resolveTier,
	});
	if ((await registry.list()).length === 0) {
		await registry.upsert(makePersona({ id: "vera", name: "Вера", title: "Инженер по надёжности" }));
		chats.createChat("direct", ["vera"], "Вера");
	}
	await server.listen();
	return {
		socketPath: paths.socket,
		async close() {
			conversation.stopAll();
			await server?.close();
			server = null;
		},
	};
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
		console.error("usage: real-daemon.ts --runtime-dir <dir> --root <dir> [--reply-delay-ms N] [--evidence-bytes N]");
		process.exit(2);
	}
	fs.mkdirSync(runtimeDir, { recursive: true });
	const daemon = await startRealDaemon({
		runtimeDir,
		root,
		replyDelayMs: Number(arg("--reply-delay-ms") ?? 0),
		evidenceBytes: Number(arg("--evidence-bytes") ?? 0),
	});
	console.log(`READY ${daemon.socketPath}`);
	const shutdown = async () => {
		await daemon.close();
		process.exit(0);
	};
	process.on("SIGTERM", shutdown);
	process.on("SIGINT", shutdown);
}
