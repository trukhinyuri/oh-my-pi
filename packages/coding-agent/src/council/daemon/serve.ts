/**
 * `omp council serve` — the per-install council daemon (spec §6, §12, A5, A10–A12).
 * Serves chat/routines for its install over the IPC socket; when it holds
 * `live.lock` it also runs perception, audio, proactivity and the scheduler.
 * Restarts gracefully (exit 75 → systemd restart) when the omp binary is
 * replaced by the 15-minute rebuild.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { logger, VERSION } from "@oh-my-pi/pi-utils";
import { sttClient } from "../../stt/asr-client";
import { isSttModelCached } from "../../stt/downloader";
import { DEFAULT_STT_MODEL_KEY } from "../../stt/models";
import { resolveExecutablePath } from "../../subprocess/worker-client";
import runContractTemplate from "../../prompts/council/run-contract.md" with { type: "text" };
import { prompt } from "@oh-my-pi/pi-utils";
import * as os from "node:os";
import { Settings } from "../../config/settings";
import type { CouncilPaths, CreateCouncilRuntime } from "../contracts";
import { GatewayConfigError, readGatewaySettings, startCouncilGateway } from "../gateway";
import { adapterGate, adapterServedModelId } from "../models";
import type { CouncilGatewayHandle } from "../gateway/types";
import type { CouncilEvent, CouncilStatus } from "../ipc-protocol";
import { agentDesktopInput } from "../drivers/computer-use";
import { SessionJoinManager } from "../drivers/sessions";
import { AmbientMicPerception } from "../perception/ambient-mic";
import { SessionBridgeExtractor } from "../perception/bridge-extractor";
import { hyprlandProbe } from "../perception/desktop";
import { activeMeeting } from "../perception/policy";
import { ScreenPerception, prunePerception } from "../perception/pipeline";
import { AtspiExtractor, ChainExtractor } from "../perception/text-stage";
import { TesseractExtractor, VlmExtractor, VlmWithOcrFallback } from "../perception/vlm";
import { ProactivityEngine, withinActiveHours } from "../proactivity/engine";
import { WatchRuleStore } from "../proactivity/watch-rules";
import { decideCheckin } from "../scheduler/checkin";
import { RoutineEventSources } from "../scheduler/events";
import { OmarchyNotifier } from "../scheduler/notify";
import { ensureRunOverlay, RpcRunBackend } from "../scheduler/runner";
import { TTS_UNIT, VLM_UNIT } from "../install/templates";
import { computeServerDemand, ModelServerManager, systemdModelServerHost } from "./model-servers";
import { CouncilScheduler } from "../scheduler/scheduler";
import { InboxStore, MissionStore, RoutineStore, UsageLedger } from "../scheduler/stores";
import type { Install, Persona, PersonaActivity } from "../types";
import { type AudioSource, NativeMicSource, PipeWireSource } from "../voice/audio-io";
import { EchoCancelHost } from "../voice/aec";
import { QWEN_TTS_SOCKET, QwenTtsEngine } from "../voice/qwen-tts";
import { KokoroEngine, TtsEngineRegistry } from "../voice/tts-engine";
import { createVoiceReferenceResolver } from "./voices";
import { VoiceModelsClient } from "../voice/voice-models-client";
import { ApprovalCards } from "./approvals";
import { PresenceVerifier, ensureToken, pkcheckPeer } from "./auth";
import { CallManager } from "./calls";
import { ChatStore } from "./chat-store";
import { tryClaim } from "./claims";
import { ControlsStore } from "./controls";
import { ConversationEngine, PerceptionBuffer } from "./conversation";
import { createEventFanout, createGatewayBackend, createTierResolver } from "./dispatch";
import { buildHandlers } from "./handlers";
import { CouncilIpcServer, type MethodHandlers } from "./ipc-server";
import { appendJsonl, readJson, writeJsonAtomic } from "./jsonl";
import { LiveLock } from "./live-lock";
import { type DaemonPaths, ensureDaemonDirs, resolveDaemonPaths } from "./paths";
import { CouncilSettingsStore } from "./settings-store";

/** Exit code that asks systemd to restart the unit (binary replaced). */
export const EXIT_RESTART = 75;

export interface CouncilServeOptions {
	install: Install;
	bench?: boolean;
	createRuntime: CreateCouncilRuntime;
	templates: () => Array<{ id: string; title: string; persona: Partial<Persona> }>;
	paths?: Partial<CouncilPaths>;
}

function binaryIdentity(): string {
	try {
		const st = fs.statSync(resolveExecutablePath());
		return `${st.ino}:${st.size}:${st.mtimeMs}`;
	} catch {
		return "missing";
	}
}

async function rebuildInProgress(): Promise<boolean> {
	const proc = Bun.spawn(["pgrep", "-f", "rebuild-omp.sh"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
	return (await proc.exited) === 0;
}

async function httpOk(url: string): Promise<boolean> {
	try {
		return (await fetch(url, { signal: AbortSignal.timeout(1_500) })).ok;
	} catch {
		return false;
	}
}

interface HerdrPane {
	pane_id: string;
	agent?: string;
	terminal_title_stripped?: string;
}

/** `herdr pane list` prints `{"result":{"panes":[…]}}`; anything else is no panes. */
export function parseHerdrPanes(out: string): HerdrPane[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(out);
	} catch {
		return [];
	}
	if (!parsed || typeof parsed !== "object" || !("result" in parsed)) return [];
	const result = parsed.result;
	if (!result || typeof result !== "object" || !("panes" in result) || !Array.isArray(result.panes)) return [];
	return result.panes.filter(
		(p: unknown): p is HerdrPane => !!p && typeof p === "object" && "pane_id" in p && typeof p.pane_id === "string",
	);
}

export async function runCouncilServe(opts: CouncilServeOptions): Promise<number> {
	const install = opts.install;
	const runtime = await opts.createRuntime({ install, ...(opts.paths ? { paths: opts.paths } : {}) });
	const paths: DaemonPaths = resolveDaemonPaths(runtime.paths, install);
	ensureDaemonDirs(paths);
	const token = ensureToken(paths.token);
	const startedAt = Date.now();
	const bootBinary = binaryIdentity();

	let server: CouncilIpcServer | null = null;
	const fanout = createEventFanout();
	const publish = (event: CouncilEvent) => {
		server?.publish(event);
		fanout.publish(event);
	};

	const controls = new ControlsStore(paths.controls);
	const chats = new ChatStore(paths.chats, paths.messages);
	const watch = new WatchRuleStore(paths.watchRules);
	const routines = new RoutineStore(paths.routines);
	const missions = new MissionStore(paths.missions);
	const inbox = new InboxStore(paths.inbox, paths.deadLetter);
	const usage = new UsageLedger(paths.usage);
	const settings = new CouncilSettingsStore(paths.settings);
	const activity = new Map<string, PersonaActivity>();
	const perceptionBuffer = new PerceptionBuffer();
	const degraded = new Set<string>();
	const personasById = async (ids: string[]) => Promise.all(ids.map(id => runtime.personas.get(id)));

	const tts = new TtsEngineRegistry();
	tts.register(new KokoroEngine());
	const qwenDegradedPrefix = "GPU contention: persona voices";
	const qwen = new QwenTtsEngine({
		socketPath: path.join(paths.runtimeDir, QWEN_TTS_SOCKET),
		reference: createVoiceReferenceResolver({ voicesDir: path.join(paths.root, "voices") }),
		onDegraded: message => {
			for (const d of Array.from(degraded)) if (d.startsWith(qwenDegradedPrefix)) degraded.delete(d);
			if (message) degraded.add(message);
		},
	});
	tts.register(qwen);
	const modelServers = new ModelServerManager({
		specs: [
			{ name: "vlm", unit: VLM_UNIT, idleStopMs: 5 * 60_000 },
			{ name: "tts", unit: TTS_UNIT, idleStopMs: 15 * 60_000 },
		],
		host: systemdModelServerHost,
	});
	const voiceModels = new VoiceModelsClient(paths.models);

	const live = new LiveLock({
		install,
		lockPath: paths.liveLock,
		preferencePath: paths.livePreference,
		onChange: isLive => (isLive ? startLive() : stopLive()),
	});

	const conversation = new ConversationEngine({
		install,
		brain: runtime.brain,
		chats,
		personas: personasById,
		perception: perceptionBuffer,
		publish: e => {
			if (e.topic === "activity") activity.set(e.personaId, e.activity);
			publish(e);
		},
		isPaused: id => controls.effective(id).paused,
	});

	const aecHost = new EchoCancelHost(paths.root);
	let micNode: string | null = null;
	const micSource = (): AudioSource => (micNode ? new PipeWireSource(micNode) : new NativeMicSource());

	const calls = new CallManager({
		install,
		callsDir: paths.calls,
		brain: runtime.brain,
		chats,
		controls,
		perception: perceptionBuffer,
		personas: personasById,
		tts,
		voiceModels,
		publish,
		isLive: () => live.held,
		micSource,
	});

	const sessions: SessionJoinManager = new SessionJoinManager({
		runtimeDir: paths.runtimeDir,
		clients: () => hyprlandProbe.clients(),
		desktopInput: agentDesktopInput(() => hyprlandProbe.clients()),
		approvals: { request: a => approvals.request(a) },
		herdrPanes: async () => {
			const proc = Bun.spawn(["herdr", "pane", "list"], {
				stdin: "ignore",
				stdout: "pipe",
				stderr: "ignore",
				timeout: 5_000,
			});
			const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
			if (code !== 0) return [];
			return parseHerdrPanes(out);
		},
	});

	const approvals = new ApprovalCards({
		chats,
		publish: message => publish({ topic: "chat", message }),
		chatFor: joinId => {
			const join = sessions.joins().find(j => j.joinId === joinId);
			if (!join) return null;
			const chat =
				chats.findDirectChat(join.personaId) ?? chats.createChat("direct", [join.personaId], join.personaId);
			return { chatId: chat.id, personaId: join.personaId };
		},
	});

	const backend = new RpcRunBackend({
		sessionsDir: paths.sessions,
		overlayConfig: ensureRunOverlay(paths.runOverlay),
		appendPrompt: (persona, kind) =>
			prompt.render(runContractTemplate, {
				name: persona.name,
				kind: persona.kind,
				runKind: kind,
				soul: persona.soul,
			}),
	});
	const notifier = new OmarchyNotifier(paths.feed, paths.latest);
	const postToChat = async (personaId: string, text: string) => {
		const chat = chats.findDirectChat(personaId) ?? chats.createChat("direct", [personaId], personaId);
		const message = await chats.appendPersonaMessage(chat.id, personaId, { text, status: "sent" });
		chats.updateChat(chat.id, { needsAttention: true, unread: chats.getChat(chat.id).unread + 1 });
		publish({ topic: "chat", message });
	};

	const scheduler = new CouncilScheduler({
		install,
		claimsDir: paths.claims,
		locksDir: paths.locks,
		stateFile: paths.schedulerState,
		sessionsDir: paths.sessions,
		personas: () => runtime.personas.list(),
		controls,
		backend,
		notifier,
		routines,
		missions,
		inbox,
		usage,
		isLive: () => live.held,
		postToChat,
		publish,
		rebuildInProgress,
		chatSince: (personaId, sinceIso) => {
			const chat = chats.findDirectChat(personaId);
			return chat ? chats.history(chat.id, 50).filter(message => message.at > sinceIso) : [];
		},
		decideCheckin: (persona, changes, signal) =>
			decideCheckin(runtime.llmFor(persona, install), persona, changes, signal),
		saveReflections: async (persona, items) => {
			for (const item of items) {
				if (runtime.secrets.scan(item.text).hit) continue;
				await runtime.memory.write({
					personaId: persona.id,
					partition: "relationship",
					text: item.text,
					source: `dream: ${item.source}`,
					kind: "agent_inferred",
					validFrom: new Date().toISOString(),
					legalBasis: "own data (Yuri)",
					authoredBy: "unknown",
				});
			}
		},
	});
	const eventSources = new RoutineEventSources((source, detail) => scheduler.fireEvent(source, detail));

	let cachedPersonas: Persona[] = await runtime.personas.list();
	let lastTypingAt = 0;
	let lastWindowFullscreen = false;
	let meetingActive = false;
	let lastWindowAddress = "";
	const proactivity = new ProactivityEngine({
		personas: () => cachedPersonas,
		rules: () => watch.active(),
		context: personaId => {
			const c = controls.effective(personaId);
			const persona = cachedPersonas.find(p => p.id === personaId);
			return {
				typingRecentlyMs: lastTypingAt ? Date.now() - lastTypingAt : null,
				fullscreen: lastWindowFullscreen,
				inMeeting: meetingActive,
				userSpeaking: calls.inCall(personaId),
				dnd: c.dnd || c.paused,
				withinActiveHours: withinActiveHours(persona?.proactivity.activeHours, new Date()),
			};
		},
		consider: async (persona, events, signal) => {
			const remark = await runtime.brain.considerProactive(persona, install, events, signal);
			if (!remark) return null;
			return { text: remark.text, citesEventIds: remark.citesEventIds, urgency: remark.urgency };
		},
		deliver: async delivery => {
			const persona = cachedPersonas.find(p => p.id === delivery.personaId);
			if (!persona) return;
			const chat = chats.findDirectChat(persona.id) ?? chats.createChat("direct", [persona.id], persona.name);
			const message = await chats.appendPersonaMessage(chat.id, persona.id, {
				text: delivery.text,
				status: "sent",
				// Proactive remarks derive from perception: never mirrored to the phone (residency).
				residency: "desktop_only",
			});
			publish({ topic: "chat", message });
			publish({ topic: "activity", personaId: persona.id, activity: "speaking", detail: delivery.escalation });
			if (delivery.urgency !== "low") {
				publish({
					topic: "notifications",
					chatId: chat.id,
					text: delivery.text,
					urgency: delivery.urgency === "urgent" ? "critical" : "normal",
				});
				await notifier.notify({
					personaId: persona.id,
					personaName: persona.name,
					chatId: chat.id,
					title: delivery.reason,
					body: delivery.text,
					urgency: delivery.urgency === "urgent" ? "critical" : "normal",
					kind: "proactive",
				});
			}
		},
		inCall: id => calls.inCall(id),
		deferWhile: () => calls.speechActive(),
		loadThresholds: () => readJson<Record<string, number>>(paths.proactivity, {}),
		saveThresholds: t => writeJsonAtomic(paths.proactivity, t),
	});

	let indicator = { screen: false, mic: false };
	const setIndicator = (patch: Partial<typeof indicator>) => {
		indicator = { ...indicator, ...patch };
		publish({ topic: "perception_indicator", ...indicator });
	};

	const vlm = new VlmExtractor({ usernames: [process.env.USER ?? ""] });
	const ocr = new TesseractExtractor([process.env.USER ?? ""]);
	const screen = new ScreenPerception({
		probe: hyprlandProbe,
		regionExtractor: new ChainExtractor([
			new SessionBridgeExtractor(paths.runtimeDir),
			new AtspiExtractor(),
			new VlmWithOcrFallback(vlm, ocr),
		]),
		sceneExtractor: vlm,
		secrets: runtime.secrets,
		controls,
		personaIds: () => cachedPersonas.map(p => p.id),
		privacyLog: paths.privacyLog,
		perceptionDir: paths.perception,
		onIndicator: on => setIndicator({ screen: on }),
		deferWhile: () => calls.speechActive(),
		onBatch: batch => {
			lastWindowFullscreen = batch.window.fullscreen;
			if (batch.events.some(e => e.authoredByYuri)) lastTypingAt = Date.now();
			perceptionBuffer.push(batch.events.map(event => ({ event, localOnly: batch.classification.localOnly })));
			const events = install === "local" ? batch.events : batch.events.filter(() => !batch.classification.localOnly);
			if (batch.window.address !== lastWindowAddress) {
				lastWindowAddress = batch.window.address;
				void proactivity.breakpoint("window_switch");
			}
			// Urgent detectors run on every batch, including company windows (deterministic, local).
			void proactivity.observe(events.length ? events : batch.events.filter(e => e.secretHit));
		},
	});
	const ambient = new AmbientMicPerception({
		source: micSource,
		classifier: voiceModels,
		transcribe: audio => sttClient.transcribe(DEFAULT_STT_MODEL_KEY, audio),
		secrets: runtime.secrets,
		controls,
		personaIds: () => cachedPersonas.map(p => p.id),
		meeting: async () => {
			const m = activeMeeting(await hyprlandProbe.clients());
			meetingActive = m !== null;
			return m;
		},
		inCall: () => calls.active().length > 0,
		meetingOverride: () => false,
		privacyLog: paths.privacyLog,
		onEvents: events => {
			perceptionBuffer.push(events.map(event => ({ event, localOnly: true })));
			void proactivity.breakpoint("utterance_end");
		},
		onIndicator: on => setIndicator({ mic: on }),
	});

	/**
	 * Certified LoRA adapters must be served by omp-local under adapterServedModelId(persona).
	 * omp-local's vLLM runs without --enable-lora / runtime LoRA updating and without the
	 * adapter directory mounted, so the daemon cannot load them; it reports every certified
	 * adapter that the server does not list instead of pretending it is in use.
	 */
	const checkAdapters = async (): Promise<void> => {
		for (const d of Array.from(degraded)) if (d.startsWith("adapter ")) degraded.delete(d);
		const withAdapters = cachedPersonas.filter(p => p.adapter);
		if (withAdapters.length === 0) return;
		let served: string[] = [];
		try {
			const res = await fetch("http://127.0.0.1:18080/v1/models", { signal: AbortSignal.timeout(2_000) });
			const body: unknown = res.ok ? await res.json() : null;
			if (body && typeof body === "object" && "data" in body && Array.isArray(body.data)) {
				served = body.data.flatMap((m: unknown) =>
					m && typeof m === "object" && "id" in m && typeof m.id === "string" ? [m.id] : [],
				);
			}
		} catch {
			served = [];
		}
		for (const persona of withAdapters) {
			const gate = await adapterGate(persona, "local", runtime.paths.root);
			if (gate.degraded) degraded.add(gate.degraded);
			else if (gate.selector && !served.includes(adapterServedModelId(persona) ?? "")) {
				degraded.add(
					`adapter ${adapterServedModelId(persona)} is certified but omp-local does not serve it (vLLM needs --enable-lora, VLLM_ALLOW_RUNTIME_LORA_UPDATING and the adapter mounted); base model used`,
				);
			}
		}
	};

	/** Which model servers something needs right now (memory is shared with omp-local's vLLM). */
	const serverDemand = () =>
		computeServerDemand({
			live: live.held,
			personas: cachedPersonas,
			effective: id => controls.effective(id),
			anyAllows: (key, ids) => controls.anyAllows(key, ids),
			activeCalls: calls.active().length,
		});
	const syncServerDegraded = () => {
		for (const d of Array.from(degraded)) if (d.includes(" server parked: ")) degraded.delete(d);
		for (const reason of modelServers.parkedReasons()) degraded.add(reason);
	};
	const reconcileServers = async () => {
		await modelServers.reconcile(serverDemand());
		syncServerDegraded();
	};

	let liveTimers: Timer[] = [];
	async function startLive(): Promise<void> {
		logger.info("council: live lock acquired", { install });
		cachedPersonas = await runtime.personas.list();
		micNode = await aecHost.ensure();
		const noAec =
			"echo cancellation unavailable (no omp_council_aec_source): the default mic is used, barge-in may hear the persona";
		if (micNode) degraded.delete(noAec);
		else degraded.add(noAec);
		screen.start();
		ambient.start();
		scheduler.start();
		eventSources.sync(routines.list());
		liveTimers = [
			setInterval(() => void proactivity.tick(), 1_000),
			setInterval(() => void reconcileServers(), 5_000),
			setInterval(async () => {
				cachedPersonas = await runtime.personas.list();
				eventSources.sync(routines.list());
				if (install === "local") await checkAdapters();
				const retention = settings.get().retention.perceptionDays;
				prunePerception(paths.perception, retention);
			}, 60_000),
		];
		if (install === "local") await checkAdapters();
		await reconcileServers();
		publish({ topic: "status", status: await status() });
	}
	async function stopLive(): Promise<void> {
		logger.info("council: live lock released", { install });
		for (const t of liveTimers) clearInterval(t);
		liveTimers = [];
		screen.stop();
		ambient.stop();
		scheduler.stop();
		eventSources.stop();
		proactivity.stop();
		perceptionBuffer.clear();
		await calls.endAll();
		aecHost.stop();
		micNode = null;
		await modelServers.stopAll();
		syncServerDegraded();
	}

	const servers = async (): Promise<CouncilStatus["servers"]> => [
		{ name: "stt", ok: await isSttModelCached(DEFAULT_STT_MODEL_KEY), detail: DEFAULT_STT_MODEL_KEY },
		...modelServers.states().map(st => ({
			name: st.name,
			ok: st.running,
			detail: [
				st.parked ? `parked: ${st.parked}` : st.detail,
				st.name === "tts"
					? `engines ${tts
							.list()
							.map(e => `${e.id}:${e.languages.join("+")}${e.available?.() === false ? " (off)" : ""}`)
							.join(", ")}`
					: "",
			]
				.filter(Boolean)
				.join("; "),
		})),
		...(install === "local"
			? [{ name: "llm" as const, ok: await httpOk("http://127.0.0.1:18080/health"), detail: "omp-local-llm" }]
			: []),
	];

	let gateway: CouncilGatewayHandle | null = null;
	const stopAll = async () => {
		controls.stopAll();
		conversation.stopAll();
		approvals.rejectAll();
		scheduler.stop();
		await calls.endAll();
		await sessions.closeAll();
		setIndicator({ screen: false, mic: false });
	};

	const handlers: MethodHandlers = buildHandlers({
		install,
		version: VERSION,
		startedAt,
		paths,
		runtime,
		templates: opts.templates,
		chats,
		controls,
		conversation,
		approvals,
		calls,
		watch,
		routines,
		missions,
		inbox,
		usage,
		scheduler,
		sessions,
		settings,
		live,
		backend,
		activity,
		servers,
		perception: () => indicator,
		bm: runtime.bm,
		degraded: () => [...degraded],
		publish,
		stopAll,
		onConsentRevoked: personaId => void gateway?.revokePersonaKeys(personaId),
		bench: Boolean(opts.bench),
	});
	const status = handlers["council.status"] as () => Promise<CouncilStatus>;

	const resolveTier = createTierResolver({ controls: id => controls.get(id), settings: () => settings.get() });

	controls.onChange((personaId, c) => {
		publish({ topic: "controls", ...(personaId ? { personaId } : {}), controls: c });
		if (live.held) {
			void ambient.reconcile();
			void reconcileServers();
		}
	});

	// In-process dispatch for the phone gateway: same handlers, stricter tier policy (dispatch.ts).
	const gatewayBackend = createGatewayBackend({
		handlers,
		resolveTier,
		events: fanout,
		attachPhone: (callId, speaker) => calls.attachPhone(callId, speaker),
	});

	let gatewayError: string | undefined;
	const gatewaySettings = readGatewaySettings(await Settings.init({ cwd: os.homedir() }));
	if (gatewaySettings.enabled) {
		try {
			const handle = await startCouncilGateway({
				install,
				version: VERSION,
				paths: runtime.paths,
				settings: gatewaySettings,
				backend: gatewayBackend,
				secrets: runtime.secrets,
			});
			gateway = handle;
			const gatewayHandlers: MethodHandlers = {
				"council.gateway.status": () => handle.status(),
				"council.gateway.pair.begin": params => handle.ipc["council.gateway.pair.begin"](params),
				"council.gateway.pair.confirm": params => handle.ipc["council.gateway.pair.confirm"](params),
				"council.gateway.devices": params => handle.ipc["council.gateway.devices"](params),
				"council.gateway.revoke": params => handle.ipc["council.gateway.revoke"](params),
			};
			Object.assign(handlers, gatewayHandlers);
			handle.onDesktopEvent(publish);
		} catch (error) {
			gatewayError = error instanceof GatewayConfigError || error instanceof Error ? error.message : String(error);
			degraded.add(`mobile gateway failed to start: ${gatewayError}`);
		}
	}
	if (!gateway) {
		handlers["council.gateway.status"] = () => ({
			enabled: gatewaySettings.enabled,
			running: false,
			install,
			origins: [],
			fingerprint: "",
			caFingerprint: "",
			caCreated: "",
			push: gatewaySettings.push,
			error:
				gatewayError ??
				(gatewaySettings.enabled
					? "mobile gateway is not running"
					: "mobile gateway is disabled (council.gateway.enabled)"),
		});
	}

	server = new CouncilIpcServer({
		socketPath: paths.socket,
		token,
		install,
		version: VERSION,
		isLive: () => live.held,
		handlers,
		presence: new PresenceVerifier(),
		polkit: pkcheckPeer,
		resolveTier,
	});
	// Every persona is visible in the chat list (direct chat + the "Совет" room), also for personas made by the CLI.
	chats.syncPersonaChats(await runtime.personas.list());
	const chatSync = setInterval(async () => {
		try {
			chats.syncPersonaChats(await runtime.personas.list());
		} catch (error) {
			logger.debug("council: persona chat sync failed", { error: String(error) });
		}
	}, 30_000);
	await server.listen();
	await live.start();
	await appendJsonl(paths.uptimeLog, {
		at: new Date().toISOString(),
		event: "start",
		pid: process.pid,
		version: VERSION,
		live: live.held,
	});

	// Outbox replay: Yuri's messages stored but not answered before a crash/restart.
	for (const message of chats.unprocessed()) {
		const claim = tryClaim(paths.claims, `chat-replay:${message.id}:${bootBinary}:${startedAt}`, {
			install,
			ttlMs: 30 * 60_000,
		});
		if (claim) void conversation.enqueue(message, "gui_composer").then(() => claim.finish("done"));
	}

	const { promise: exit, resolve: finish } = Promise.withResolvers<number>();
	const heartbeat = setInterval(() => {
		void appendJsonl(paths.uptimeLog, { at: new Date().toISOString(), event: "alive", live: live.held });
		if (binaryIdentity() !== bootBinary) {
			logger.info("council: omp binary replaced, restarting gracefully");
			finish(EXIT_RESTART);
		}
	}, 30_000);
	const onSignal = () => finish(0);
	process.once("SIGTERM", onSignal);
	process.once("SIGINT", onSignal);

	const code = await exit;
	clearInterval(heartbeat);
	clearInterval(chatSync);
	await server.close();
	await live.stop();
	await calls.endAll();
	await sessions.closeAll();
	await gateway?.close();
	await voiceModels.stop();
	await appendJsonl(paths.uptimeLog, { at: new Date().toISOString(), event: "stop", code });
	await runtime.dispose();
	return code;
}
export { runCouncilDoctor, runCouncilStatus } from "./doctor";
