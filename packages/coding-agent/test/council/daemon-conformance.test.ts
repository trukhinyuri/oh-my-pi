/**
 * Conformance of the real daemon (IPC server + buildHandlers + real stores) with the real slices:
 * the desktop's Electron IPC client and presence authority (CouncilGui), core's persona registry and
 * secret scanner (CouncilCore), and the phone gateway backend policy (CouncilMobile).
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { BrainInput, BrainOutput, CouncilRuntime } from "@oh-my-pi/pi-coding-agent/council/contracts";
import { ApprovalCards } from "@oh-my-pi/pi-coding-agent/council/daemon/approvals";
import { ensureToken, PresenceVerifier } from "@oh-my-pi/pi-coding-agent/council/daemon/auth";
import { CallManager } from "@oh-my-pi/pi-coding-agent/council/daemon/calls";
import { ChatStore } from "@oh-my-pi/pi-coding-agent/council/daemon/chat-store";
import { ControlsStore } from "@oh-my-pi/pi-coding-agent/council/daemon/controls";
import { ConversationEngine, PerceptionBuffer } from "@oh-my-pi/pi-coding-agent/council/daemon/conversation";
import {
	createEventFanout,
	createGatewayBackend,
	createTierResolver,
} from "@oh-my-pi/pi-coding-agent/council/daemon/dispatch";
import { buildHandlers } from "@oh-my-pi/pi-coding-agent/council/daemon/handlers";
import { CouncilIpcServer, IpcError } from "@oh-my-pi/pi-coding-agent/council/daemon/ipc-server";
import { LiveLock } from "@oh-my-pi/pi-coding-agent/council/daemon/live-lock";
import { ensureDaemonDirs, resolveDaemonPaths } from "@oh-my-pi/pi-coding-agent/council/daemon/paths";
import { CouncilSettingsStore } from "@oh-my-pi/pi-coding-agent/council/daemon/settings-store";
import { SessionJoinManager } from "@oh-my-pi/pi-coding-agent/council/drivers/sessions";
import type { CouncilGatewayBackend, GatewayCaller } from "@oh-my-pi/pi-coding-agent/council/gateway/types";
import { COUNCIL_IPC_ERRORS, type CouncilEvent } from "@oh-my-pi/pi-coding-agent/council/ipc-protocol";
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
import { makeCrypto, makePersona } from "./eval-fakes";

interface GuiClient {
	start(): void;
	stop(): void;
	request(method: string, params?: unknown, opts?: { presence?: unknown }): Promise<unknown>;
	on(name: "online", cb: (hello: unknown) => void): void;
	on(name: "event", cb: (event: CouncilEvent) => void): void;
}
interface GuiModules {
	CouncilIpcClient: new (opts: {
		install: string;
		env: Record<string, string>;
		presenceKey: string;
		clientName?: string;
	}) => GuiClient;
	PresenceAuthority: new () => { keyBase64: string; prove(method: string, params: unknown): unknown };
}

const DESKTOP = path.resolve(import.meta.dir, "../../../desktop/electron");

/** The desktop client ships as plain .mjs in another package (no type declarations): load it by path. */
async function loadGui(): Promise<GuiModules> {
	const clientPath = path.join(DESKTOP, "council-ipc-client.mjs");
	const presencePath = path.join(DESKTOP, "council-presence.mjs");
	const [client, presence] = await Promise.all([import(clientPath), import(presencePath)]);
	return { CouncilIpcClient: client.CouncilIpcClient, PresenceAuthority: presence.PresenceAuthority };
}

async function* scriptedReply(input: BrainInput): AsyncIterable<BrainOutput> {
	yield { type: "activity", activity: "thinking" };
	yield { type: "say_sentence", text: `Принято: ${input.message.text}`, final: true };
}

describe("daemon ↔ real slices conformance", () => {
	let dir: string;
	let server: CouncilIpcServer;
	let polkit: boolean;
	let gui: GuiClient | null;
	let backend: CouncilGatewayBackend;
	let channels: BrainInput["channel"][];
	let memoryWrites: Array<{ personaId: string; kind: string; partition: string; text: string }>;
	let archiveCalls: string[];
	let perceptionState: { screen: boolean; mic: boolean };
	let bmCalls: Array<{ name: string; args: Record<string, unknown> }>;

	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "council-conf-"));
		polkit = false;
		gui = null;
		channels = [];
		memoryWrites = [];
		archiveCalls = [];
		perceptionState = { screen: false, mic: false };
		bmCalls = [];
		const base = {
			root: path.join(dir, "council"),
			memoryRoot: path.join(dir, "memory"),
			keysDir: path.join(dir, "keys"),
			runtimeDir: path.join(dir, "run"),
		};
		const paths = resolveDaemonPaths(base, "main");
		ensureDaemonDirs(paths);
		const token = ensureToken(paths.token);
		const registry = new FilePersonaRegistry(base, { assertAllowed: async () => {} });
		const runtime: CouncilRuntime = {
			install: "main",
			paths: base,
			personas: registry,
			consent: {
				list: async () => [],
				record: async () => {
					throw new Error("not used");
				},
				revoke: async () => ({ receiptPath: path.join(dir, "receipt") }),
				assertAllowed: async () => {},
			},
			memory: {
				write: async item => {
					memoryWrites.push(item);
					return {
						...item,
						id: `m${memoryWrites.length}`,
						recordedAt: new Date().toISOString(),
						signature: "sig",
					};
				},
				query: async () => [],
				forget: async () => {},
				supersede: async () => {},
				verify: () => true,
				sign: () => "sig",
				exportArchive: async (target, passphrase) => {
					archiveCalls.push(`export:${target}:${passphrase}`);
					return { path: target, bytes: 42, sha256: "ab".repeat(32) };
				},
				importArchive: async (source, passphrase) => {
					archiveCalls.push(`import:${source}:${passphrase}`);
					return {
						personas: 1,
						items: 3,
						warnings: ["signed with another council key: items are external_unsigned"],
					};
				},
			},
			brain: {
				respond: input => {
					channels.push(input.channel);
					return scriptedReply(input);
				},
				considerProactive: async () => null,
			},
			verdict: {
				verdict: async () => {
					throw new Error("not used");
				},
				gatherEvidence: async () => ({ items: [], queries: [] }),
			},
			crypto: makeCrypto(dir),
			secrets: createSecretScanner(),
			llmFor: () => {
				throw new Error("not used");
			},
			bm: {
				listTools: async () => [
					{ name: "bm_search", description: "search notes", inputSchema: { type: "object" } },
					{ name: "bm_write", description: "write a note", inputSchema: { type: "object" } },
					{ name: "bm_read", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
				],
				call: async (name, args) => {
					bmCalls.push({ name, args });
					return { content: [{ type: "text", text: `ok:${name}` }] };
				},
			},
			dispose: async () => {},
		};
		const fanout = createEventFanout();
		const publish = (e: CouncilEvent) => {
			server?.publish(e);
			fanout.publish(e);
		};
		const controls = new ControlsStore(paths.controls);
		// These flows exercise relaxing and tightening from an open state; first-run capture-off is covered in daemon-perception.
		controls.set(undefined, { mute: false, blind: false });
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
		const voiceModels = {
			probability: async () => 0,
			reset: async () => {},
			endOfTurn: async () => 0,
			start: async () => {},
		};
		const calls = new CallManager({
			install: "main",
			callsDir: paths.calls,
			brain: runtime.brain,
			chats,
			controls,
			perception,
			personas,
			tts: new TtsEngineRegistry(),
			voiceModels,
			publish,
			isLive: () => false,
			micSource: () => ({ start: () => {}, stop: () => {} }),
		});
		const backendRuns = {
			run: async () => ({ ok: false, text: "", tokens: 0, costUsd: 0, toolCalls: 0, error: "not used" }),
		};
		const routines = new RoutineStore(paths.routines);
		const missions = new MissionStore(paths.missions);
		const inbox = new InboxStore(paths.inbox, paths.deadLetter);
		const usage = new UsageLedger(paths.usage);
		const notifier = { notify: async () => {} };
		const scheduler = new CouncilScheduler({
			install: "main",
			claimsDir: paths.claims,
			locksDir: paths.locks,
			stateFile: paths.schedulerState,
			sessionsDir: paths.sessions,
			personas: () => registry.list(),
			controls,
			backend: backendRuns,
			notifier,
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
			version: "test",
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
			backend: backendRuns,
			activity: new Map(),
			servers: async () => [],
			perception: () => perceptionState,
			bm: runtime.bm,
			degraded: () => [],
			publish,
			stopAll: async () => {
				controls.stopAll();
			},
			bench: false,
		});
		const resolveTier = createTierResolver({ controls: id => controls.get(id), settings: () => settings.get() });
		server = new CouncilIpcServer({
			socketPath: paths.socket,
			token,
			install: "main",
			version: "test",
			isLive: () => live.held,
			handlers,
			presence: new PresenceVerifier(),
			polkit: async () => polkit,
			resolveTier,
		});
		await server.listen();
		backend = createGatewayBackend({
			handlers,
			resolveTier,
			events: fanout,
			attachPhone: () => ({ mic: () => {}, close: () => {} }),
		});
		await registry.upsert(makePersona({ id: "ada", name: "Ada" }));
		chats.createChat("direct", ["ada"], "Ada");
	});

	afterEach(async () => {
		gui?.stop();
		await server.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	async function connectGui(): Promise<{
		client: GuiClient;
		authority: { prove(method: string, params: unknown): unknown };
		events: CouncilEvent[];
	}> {
		const { CouncilIpcClient, PresenceAuthority } = await loadGui();
		const authority = new PresenceAuthority();
		const client = new CouncilIpcClient({
			install: "main",
			env: { OMP_COUNCIL_ROOT: path.join(dir, "council"), XDG_RUNTIME_DIR: path.join(dir, "run") },
			presenceKey: authority.keyBase64,
		});
		gui = client;
		const events: CouncilEvent[] = [];
		client.on("event", e => events.push(e));
		const { promise, resolve } = Promise.withResolvers<void>();
		client.on("online", () => resolve());
		client.start();
		await promise;
		return { client, authority, events };
	}

	it("the Electron client handshakes, registers presence, subscribes and chats end-to-end", async () => {
		const { client, events } = await connectGui();
		const chats = (await client.request("council.chat.list")) as Array<{ id: string; personaIds: string[] }>;
		expect(chats.map(c => c.personaIds)).toEqual([["ada"]]);
		const params = { chatId: chats[0].id, text: "проверь сборку", clientMessageId: "m-1" };
		const sent = (await client.request("council.chat.send", params)) as { id: string; status: string };
		const again = (await client.request("council.chat.send", params)) as { id: string };
		expect(again.id).toBe(sent.id);
		const { promise, resolve } = Promise.withResolvers<void>();
		const check = () => {
			if (
				events.some(
					e => e.topic === "chat" && e.message.text === "Принято: проверь сборку" && e.message.aiGenerated,
				)
			)
				resolve();
		};
		client.on("event", check);
		check();
		await promise;
		// IPC chat.send without a presence proof is plain chat (A12).
		expect(channels).toEqual(["gui_composer"]);
		const history = (await client.request("council.chat.history", { chatId: chats[0].id, limit: 10 })) as Array<{
			text: string;
			status: string;
		}>;
		expect(history.map(m => m.text)).toEqual(["проверь сборку", "Принято: проверь сборку"]);
	});

	it("presence-tier calls need the authority's proof; relaxing controls also needs polkit", async () => {
		const { client, authority } = await connectGui();
		const rule = (await client.request("council.watch.propose", {
			personaId: "ada",
			description: "следи за rm -rf",
		})) as { id: string; status: string };
		expect(rule.status).toBe("proposed");
		const confirm = { id: rule.id, active: true };
		await expect(client.request("council.watch.confirm", confirm)).rejects.toMatchObject({
			code: COUNCIL_IPC_ERRORS.presenceRequired,
		});
		const active = (await client.request("council.watch.confirm", confirm, {
			presence: authority.prove("council.watch.confirm", confirm),
		})) as { status: string };
		expect(active.status).toBe("active");

		await client.request("council.controls.set", { controls: { mute: true } });
		const relax = { controls: { mute: false } };
		await expect(
			client.request("council.controls.set", relax, { presence: authority.prove("council.controls.set", relax) }),
		).rejects.toMatchObject({
			code: COUNCIL_IPC_ERRORS.tierDenied,
		});
		polkit = true;
		const relaxed = (await client.request("council.controls.set", relax, {
			presence: authority.prove("council.controls.set", relax),
		})) as { mute: boolean };
		expect(relaxed.mute).toBe(false);
	});

	it("phone backend: desktop-only and privacy methods are refused, presence needs the gateway proof, chat stays plain", async () => {
		const phone: GatewayCaller = { kind: "phone", deviceId: "fp6", deviceName: "Fairphone", presence: null };
		const chats = (await backend.call("council.chat.list", {}, phone)) as Array<{ id: string }>;
		expect(chats).toHaveLength(1);
		await expect(
			backend.call("council.session.join", { personaId: "ada", sessionRef: "x", route: "collab" }, phone),
		).rejects.toBeInstanceOf(IpcError);
		await expect(
			backend.call(
				"council.controls.set",
				{ controls: { mute: false } },
				{ ...phone, presence: { proofId: "p", verifiedAt: Date.now() } },
			),
		).resolves.toBeDefined();
		await backend.call("council.controls.set", { controls: { blind: true } }, phone);
		await expect(
			backend.call(
				"council.controls.set",
				{ controls: { blind: false } },
				{ ...phone, presence: { proofId: "p", verifiedAt: Date.now() } },
			),
		).rejects.toMatchObject({
			code: COUNCIL_IPC_ERRORS.tierDenied,
		});
		const rule = (await backend.call(
			"council.watch.propose",
			{ personaId: "ada", description: "watch builds" },
			phone,
		)) as { id: string };
		await expect(backend.call("council.watch.confirm", { id: rule.id, active: true }, phone)).rejects.toMatchObject({
			code: COUNCIL_IPC_ERRORS.presenceRequired,
		});
		// Even with a phone presence proof, activation is refused: only the desktop composer channel may activate (A12).
		await expect(
			backend.call(
				"council.watch.confirm",
				{ id: rule.id, active: true },
				{ ...phone, presence: { proofId: "p", verifiedAt: Date.now() } },
			),
		).rejects.toThrow(/council window/);
		const { promise: replied, resolve } = Promise.withResolvers<void>();
		const unsubscribe = backend.subscribe(["chat"], e => {
			if (e.topic === "chat" && e.message.text === "Принято: с телефона") resolve();
		});
		await backend.call(
			"council.chat.send",
			{ chatId: chats[0].id, text: "с телефона", clientMessageId: "p-1" },
			phone,
		);
		await replied;
		unsubscribe();
		expect(channels.at(-1)).toBe("ipc");
	});

	it("memory export/import go through core's encrypted archive and chat-export importer (presence tier)", async () => {
		const { client, authority } = await connectGui();
		const exportParams = { path: path.join(dir, "backup.omparchive"), passphrase: "correct horse battery staple 42" };
		await expect(client.request("council.memory.export", exportParams)).rejects.toMatchObject({
			code: COUNCIL_IPC_ERRORS.presenceRequired,
		});
		expect(
			await client.request("council.memory.export", exportParams, {
				presence: authority.prove("council.memory.export", exportParams),
			}),
		).toEqual({
			path: exportParams.path,
			bytes: 42,
			sha256: "ab".repeat(32),
		});
		const restore = { path: exportParams.path, source: "council", passphrase: exportParams.passphrase };
		expect(
			await client.request("council.memory.import", restore, {
				presence: authority.prove("council.memory.import", restore),
			}),
		).toEqual({
			imported: 3,
			warnings: ["signed with another council key: items are external_unsigned"],
		});
		const noPass = { path: exportParams.path, source: "council" };
		await expect(
			client.request("council.memory.import", noPass, {
				presence: authority.prove("council.memory.import", noPass),
			}),
		).rejects.toThrow(/passphrase/);
		expect(archiveCalls).toEqual([
			`export:${exportParams.path}:${exportParams.passphrase}`,
			`import:${exportParams.path}:${exportParams.passphrase}`,
		]);

		const chatgpt = path.join(dir, "conversations.json");
		fs.writeFileSync(
			chatgpt,
			JSON.stringify([
				{
					title: "Миграция",
					create_time: 1_790_000_000,
					mapping: {
						a: {
							message: {
								author: { role: "user" },
								content: { parts: ["как откатить миграцию?"] },
								create_time: 1_790_000_001,
							},
						},
						b: { message: { author: { role: "assistant" }, content: { parts: ["ответ ассистента"] } } },
					},
				},
			]),
		);
		const fromChatGpt = { path: chatgpt, source: "chatgpt" };
		expect(
			await client.request("council.memory.import", fromChatGpt, {
				presence: authority.prove("council.memory.import", fromChatGpt),
			}),
		).toEqual({
			imported: 1,
			warnings: [],
		});
		// Default target: the primary (here the only) persona; Yuri's turns only, as yuri_said relationship memory (I6).
		expect(memoryWrites).toHaveLength(1);
		expect(memoryWrites[0]).toMatchObject({ personaId: "ada", kind: "yuri_said", partition: "relationship" });
		expect(memoryWrites[0].text).toContain("как откатить миграцию?");
		expect(memoryWrites[0].text).not.toContain("ответ ассистента");
		const unknownPersona = { path: chatgpt, source: "chatgpt", personaIds: ["nobody"] };
		await expect(
			client.request("council.memory.import", unknownPersona, {
				presence: authority.prove("council.memory.import", unknownPersona),
			}),
		).rejects.toThrow();
	});

	it("council.status carries the live capture state so late subscribers paint the privacy indicator", async () => {
		const { client } = await connectGui();
		expect(((await client.request("council.status")) as { perception: unknown }).perception).toEqual({
			screen: false,
			mic: false,
		});
		perceptionState = { screen: true, mic: true };
		expect(((await client.request("council.status")) as { perception: unknown }).perception).toEqual({
			screen: true,
			mic: true,
		});
	});

	it("persona.upsert makes the persona visible: its direct chat plus the 'Совет' room", async () => {
		const { client } = await connectGui();
		await client.request("council.persona.upsert", { persona: makePersona({ id: "vera", name: "Вера" }) });
		const list = (await client.request("council.chat.list")) as Array<{
			kind: string;
			title: string;
			personaIds: string[];
		}>;
		expect(
			list
				.filter(c => c.kind === "direct")
				.map(c => c.personaIds[0])
				.sort(),
		).toEqual(["ada", "vera"]);
		const room = list.find(c => c.kind === "group");
		expect(room?.title).toBe("Совет");
		expect([...(room?.personaIds ?? [])].sort()).toEqual(["ada", "vera"]);
		await client.request("council.persona.upsert", { persona: makePersona({ id: "vera", name: "Вера" }) });
		expect(((await client.request("council.chat.list")) as unknown[]).length).toBe(3);
	});

	it("council.bm.* expose only read tools of the daemon-owned BM and pin the council project", async () => {
		const { client } = await connectGui();
		const tools = (await client.request("council.bm.tools")) as Array<{ name: string }>;
		expect(tools.map(t => t.name)).toEqual(["bm_search", "bm_read"]);
		expect(
			await client.request("council.bm.call", {
				tool: "bm_search",
				args: { query: "rollback", project: "other", all_projects: true },
			}),
		).toEqual({
			content: [{ type: "text", text: "ok:bm_search" }],
		});
		expect(bmCalls).toEqual([{ name: "bm_search", args: { query: "rollback" } }]);
		const refused = (await client.request("council.bm.call", { tool: "bm_write", args: { content: "x" } })) as {
			isError?: boolean;
		};
		expect(refused.isError).toBe(true);
		expect(bmCalls).toHaveLength(1);
		// Phones never reach BM forwarding (desktop sessions only).
		await expect(
			backend.call(
				"council.bm.tools",
				{},
				{ kind: "phone", deviceId: "fp6", deviceName: "Fairphone", presence: null },
			),
		).rejects.toBeInstanceOf(IpcError);
	});
});
