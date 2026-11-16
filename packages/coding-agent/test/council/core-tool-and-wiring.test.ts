import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { orderedSettings } from "../../src/config/all-settings";
import { Settings } from "../../src/config/settings";
import { PresenceVerifier } from "../../src/council/daemon/auth";
import { CouncilIpcServer } from "../../src/council/daemon/ipc-server";
import { COUNCIL_GUI_WINDOW_CLASS } from "../../src/council/perception/policy";
import { CouncilSocketClient, CouncilTool, consultCouncil } from "../../src/council/tool";
import type { Chat, ChatMessage, Persona } from "../../src/council/types";
import { BUILTIN_TOOL_NAMES } from "../../src/tools/builtin-names";
import type {
	ComputerSessionSnapshot,
	ComputerWorkerInbound,
	ComputerWorkerOutbound,
	ComputerWorkerTransport,
} from "../../src/tools/computer/protocol";
import { ComputerWorkerCore, type NativeDesktopSession } from "../../src/tools/computer/worker";
import { BUILTIN_TOOLS, type ToolSession } from "../../src/tools/index";
import type { DesktopCapabilities, DesktopCapture, DesktopDisplay, DesktopWindow } from "@oh-my-pi/pi-natives";
import * as piUtils from "@oh-my-pi/pi-utils";
import { getBaseConfigRoot, TempDir } from "@oh-my-pi/pi-utils";
import { makePersona } from "./eval-fakes";

function makeToolSession(cwd: string, settings: Settings): ToolSession {
	return {
		cwd,
		hasUI: false,
		settings,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
	};
}

describe("council settings, tool, and A12 computer-use wiring", () => {
	const origHome = process.env.HOME;
	const origRuntimeDir = process.env.XDG_RUNTIME_DIR;
	const origProfile = process.env.OMP_PROFILE;
	// The base config root is resolved once per process (the real ~/.omp under bun test): HOME does not move it, so
	// every test that writes council/ipc.token pins it to its temp dir (2026-11-15: the suite overwrote the live token).
	let baseRootSpy: { mockRestore(): void } | undefined;
	const pinBaseRoot = (dir: string) => {
		baseRootSpy = spyOn(piUtils, "getBaseConfigRoot").mockReturnValue(dir);
	};

	afterEach(() => {
		baseRootSpy?.mockRestore();
		baseRootSpy = undefined;
		if (origHome === undefined) delete process.env.HOME;
		else process.env.HOME = origHome;
		if (origRuntimeDir === undefined) delete process.env.XDG_RUNTIME_DIR;
		else process.env.XDG_RUNTIME_DIR = origRuntimeDir;
		if (origProfile === undefined) delete process.env.OMP_PROFILE;
		else process.env.OMP_PROFILE = origProfile;
	});

	it("registers council and council.gateway settings in orderedSettings() and builtin tools", () => {
		const ids = new Set(orderedSettings().map(s => s.id));
		expect(ids.has("council.enabled")).toBe(true);
		expect(ids.has("council.bridge.enabled")).toBe(true);
		expect(ids.has("council.eval.autoRaters")).toBe(true);
		expect(ids.has("council.gateway.enabled")).toBe(true);
		expect(BUILTIN_TOOL_NAMES).toContain("council");
		expect(BUILTIN_TOOLS.council).toBe(CouncilTool.createIf);
	});

	it("gates CouncilTool.createIf on council.enabled and ipc.token presence", () => {
		using dir = TempDir.createSync("@council-tool-gate-");
		process.env.HOME = dir.path();
		pinBaseRoot(dir.path());

		const enabledSession = makeToolSession(dir.path(), Settings.isolated({ "council.enabled": true }));
		const disabledSession = makeToolSession(dir.path(), Settings.isolated({ "council.enabled": false }));

		// No ipc.token yet -> null even when enabled
		expect(CouncilTool.createIf(enabledSession)).toBeNull();

		const councilDir = path.join(getBaseConfigRoot(), "council");
		fs.mkdirSync(councilDir, { recursive: true });
		fs.writeFileSync(path.join(councilDir, "ipc.token"), "tok_test_123\n", { mode: 0o600 });

		expect(CouncilTool.createIf(disabledSession)).toBeNull();
		const tool = CouncilTool.createIf(enabledSession);
		expect(tool).toBeInstanceOf(CouncilTool);
		expect(tool?.name).toBe("council");
		expect(tool?.approval).toBe("read");
	});

	it("consults the council daemon over Unix socket as plain chat (I11) and formats settled replies", async () => {
		using dir = TempDir.createSync("@council-consult-");
		process.env.HOME = dir.path();
		pinBaseRoot(dir.path());
		process.env.XDG_RUNTIME_DIR = dir.path();
		delete process.env.OMP_PROFILE;

		const token = "tok_live_secret";
		const councilDir = path.join(getBaseConfigRoot(), "council");
		fs.mkdirSync(councilDir, { recursive: true });
		fs.writeFileSync(path.join(councilDir, "ipc.token"), `${token}\n`, { mode: 0o600 });

		const socketPath = path.join(dir.path(), "omp-council-main.sock");
		const anna: Persona = makePersona({ id: "anna", name: "Анна", title: "SRE lead", primary: true });
		const hiddenPersona: Persona = makePersona({ id: "shadow", name: "Shadow", hidden: true });
		const chats: Chat[] = [];
		const messages: ChatMessage[] = [];
		let sendSeenPresence: unknown = "uncalled";
		let historyPolls = 0;

		const server = new CouncilIpcServer({
			socketPath,
			token,
			install: "main",
			version: "test",
			isLive: () => true,
			presence: new PresenceVerifier(),
			polkit: async () => false,
			resolveTier: () => "act",
			handlers: {
				"council.persona.list": async () => [anna, hiddenPersona],
				"council.chat.list": async () => chats,
				"council.chat.create": async params => {
					const created: Chat = {
						id: "chat_anna",
						kind: params.kind,
						personaIds: params.personaIds,
						title: params.title ?? "Анна",
						pinned: false,
						muted: false,
						unread: 0,
						needsAttention: false,
					};
					chats.push(created);
					return created;
				},
				"council.chat.send": async (params, ctx) => {
					sendSeenPresence = ctx.presenceVerified;
					const userMsg: ChatMessage = {
						id: "msg_user_1",
						chatId: params.chatId,
						author: { type: "yuri" },
						at: "2026-11-06T12:00:00.000Z",
						text: params.text,
						status: "sent",
						reactions: {},
						aiGenerated: false,
					};
					const replyMsg: ChatMessage = {
						id: "msg_persona_1",
						chatId: params.chatId,
						author: { type: "persona", personaId: "anna" },
						at: "2026-11-06T12:00:01.000Z",
						text: "Рекомендую вариант Б.",
						status: "pending",
						verdictChip: {
							issueId: "iss_1",
							label: "Вариант Б",
							choice: 1,
							confidence: 0.91,
						},
						cards: [
							{
								type: "evidence",
								id: "ev_card_1",
								items: [
									{
										id: "ev_1",
										text: "Запас 25%",
										source: "prometheus:node",
										kind: "tool_result",
										tag: "O",
										queryId: "q1",
										authoredBy: "third_party",
									},
								],
							},
							{
								type: "position_change",
								id: "pc_1",
								change: {
									personaId: "anna",
									issueId: "iss_1",
									from: null,
									to: 1,
									at: "2026-11-06T12:00:01.000Z",
									deltaType: "initial",
									causeEvidenceIds: ["ev_1"],
								},
								explanation: "проверено по метрикам",
							},
						],
						reactions: {},
						aiGenerated: true,
					};
					messages.push(userMsg, replyMsg);
					return userMsg;
				},
				"council.chat.history": async () => {
					historyPolls += 1;
					if (historyPolls >= 2) {
						const reply = messages.find(m => m.id === "msg_persona_1");
						if (reply) reply.status = "sent";
					}
					return messages;
				},
			},
		});

		await server.listen();
		try {
			// 1. Listing personas omits hidden personas
			const listed = await consultCouncil({});
			expect(listed.text).toContain("anna: Анна — SRE lead (colleague, primary); lens: sre");
			expect(listed.text).not.toContain("shadow");

			// 2. Unknown persona lists available personas
			const unknown = await consultCouncil({ persona: "nonexistent", question: "Что думаешь?" });
			expect(unknown.text).toContain('No persona "nonexistent". Available:');
			expect(unknown.text).toContain("anna: Анна");

			// 3. Consulting a known persona waits for pending -> sent settlement and formats chip, evidence, and reply
			const tool = new CouncilTool();
			const result = await tool.execute("call_1", { persona: "Анна", question: "Какой вариант выбрать?" });
			const outText = result.content.map(c => (c.type === "text" ? c.text : "")).join("\n");
			expect(sendSeenPresence).toBe(false);
			expect(outText).toContain("[position: Вариант Б, confidence 0.91]");
			expect(outText).toContain("[evidence O] Запас 25% — prometheus:node");
			expect(outText).toContain("[first assessment: проверено по метрикам]");
			expect(outText).toContain("Анна: Рекомендую вариант Б.");
			expect(result.details).toEqual({ chatId: "chat_anna", personaId: "anna" });
		} finally {
			await server.close();
		}
	});

	it("rejects pending CouncilSocketClient calls when the daemon returns an RPC error or closes the socket", async () => {
		using dir = TempDir.createSync("@council-socket-fault-");
		const socketPath = path.join(dir.path(), "fault.sock");
		const token = "tok_fault";
		const server = new CouncilIpcServer({
			socketPath,
			token,
			install: "main",
			version: "test",
			isLive: () => true,
			presence: new PresenceVerifier(),
			polkit: async () => false,
			resolveTier: () => "read",
			handlers: {
				"council.persona.list": async () => {
					throw new Error("simulated database corruption");
				},
			},
		});
		await server.listen();
		try {
			const client = await CouncilSocketClient.connect(socketPath, token);
			await expect(client.call("council.persona.list", {})).rejects.toThrow("simulated database corruption");
			client.close();
		} finally {
			await server.close();
		}
	});

	it("denies computer-use input to COUNCIL_GUI_WINDOW_CLASS windows (A12)", async () => {
		const display: DesktopDisplay = {
			id: "display-1",
			name: "Primary",
			x: 0,
			y: 0,
			width: 100,
			height: 100,
			scale: 1,
			pixelX: 0,
			pixelY: 0,
			pixelWidth: 100,
			pixelHeight: 100,
			isPrimary: true,
		};
		const councilWin: DesktopWindow = {
			id: "win-council",
			title: "OMP Desktop — Council",
			app: COUNCIL_GUI_WINDOW_CLASS,
			pid: 4242,
			x: 0,
			y: 0,
			width: 100,
			height: 100,
			focused: true,
		};
		const editorWin: DesktopWindow = {
			id: "win-editor",
			title: "Editor",
			app: "Code",
			pid: 4243,
			x: 0,
			y: 0,
			width: 100,
			height: 100,
			focused: false,
		};
		let clicks = 0;
		const captureFrame = (target: string): DesktopCapture => ({
			data: Uint8Array.of(137, 80, 78, 71),
			width: 100,
			height: 100,
			coordinateWidth: 100,
			coordinateHeight: 100,
			sourceWidth: 100,
			sourceHeight: 100,
			target,
			displays: [display],
			backend: "fake",
			screenLocked: false,
		});
		const capabilities: DesktopCapabilities = {
			backend: "fake",
			displayServer: "memory",
			capture: true,
			input: true,
			secureInput: false,
			ax: true,
			backgroundWindowInput: true,
			takeover: true,
			globalEscape: true,
			capturePermission: "granted",
			inputPermission: "granted",
			axPermission: "granted",
			displayCount: 1,
			applications: true,
			menus: true,
			heldInput: true,
			spaces: true,
			screenLocked: false,
			displayAsleep: false,
		};
		const fakeNative: NativeDesktopSession = {
			capabilities,
			screenState: { screenLocked: false, displayAsleep: false },
			escapeStops: 0,
			async listDisplays() {
				return [display];
			},
			async listWindows() {
				return [councilWin, editorWin];
			},
			async capture(target) {
				return captureFrame(target);
			},
			async captureRegion(target) {
				return captureFrame(target);
			},
			cancel() {},
			retire() {},
			holdDisplayUntilReleased() {},
			releaseDisplayAwake() {},
			setRunDeadline() {},
			async listApplications() {
				return [];
			},
			async openApplication() {
				return { id: "code", name: "Code", path: "/usr/bin/code", running: true, pid: 4243, window: editorWin };
			},
			async menuItems() {
				return [];
			},
			async menuSelect() {},
			async observe(target) {
				return {
					capture: captureFrame(target),
					accessibility: { text: "", nodeCount: 0, truncated: false },
				};
			},
			async holdKeys() {},
			async holdMouse() {},
			async acquireControl() {
				return { active: true };
			},
			releaseControl() {},
			controlState() {
				return { active: true };
			},
			async bringToCurrentSpace() {},
			async click() {
				clicks += 1;
			},
			async moveMouse() {},
			async drag() {},
			async scroll() {},
			async typeText() {},
			async keyChord() {},
			async raiseWindow() {},
			async axSnapshot() {
				return { text: "" };
			},
			async axQuery() {
				return [];
			},
			async axElementAt() {
				return null;
			},
			async axFocused() {
				return null;
			},
			async axNode() {
				throw new Error("not used");
			},
			async axAttributes() {
				return [];
			},
			async axChildren() {
				return [];
			},
			async axParent() {
				return null;
			},
			async axPerform() {},
			async axSetValue() {},
			async axSelectText(_ref, text) {
				return { start: 0, length: text.length, text, focused: true };
			},
			async axFocus() {},
			async axClick() {},
			async axType() {},
			async axKeyChord() {},
			async close() {},
		};

		const waiters = new Map<string, (msg: Extract<ComputerWorkerOutbound, { type: "result" }>) => void>();
		let inboundHandler: ((msg: ComputerWorkerInbound) => void) | undefined;
		const transport: ComputerWorkerTransport = {
			send(msg) {
				if (msg.type === "result") {
					const resolve = waiters.get(msg.id);
					if (resolve) {
						waiters.delete(msg.id);
						resolve(msg);
					}
				}
			},
			onMessage(handler) {
				inboundHandler = handler;
				return () => {
					inboundHandler = undefined;
				};
			},
			close() {},
		};
		new ComputerWorkerCore(transport, () => fakeNative);

		const runCode = (id: string, code: string) => {
			const session: ComputerSessionSnapshot = {
				cwd: import.meta.dir,
				sessionId: "sess-a12",
				captureMaxWidth: 1280,
				captureMaxHeight: 896,
				display: "active",
				readOnly: false,
				backgroundFallback: "takeover",
			};
			const pending = Promise.withResolvers<Extract<ComputerWorkerOutbound, { type: "result" }>>();
			waiters.set(id, pending.resolve);
			inboundHandler?.({
				type: "run",
				id,
				code,
				timeoutMs: 2_000,
				session,
				escape: { key: `a12-${id}`, acknowledged: 0 },
			});
			return pending.promise;
		};

		const denied = await runCode(
			"deny-council",
			`const w = await desktop.window({ app: ${JSON.stringify(COUNCIL_GUI_WINDOW_CLASS)} }); await w.screenshot(); await w.click(10, 10);`,
		);
		expect(denied.ok).toBe(false);
		if (!denied.ok) {
			expect(denied.error.message).toContain(
				`click: input to the council window ("${COUNCIL_GUI_WINDOW_CLASS}") is denied (A12)`,
			);
		}
		expect(clicks).toBe(0);

		const allowed = await runCode(
			"allow-editor",
			`const w = await desktop.window({ app: "Code" }); await w.screenshot(); await w.click(10, 10);`,
		);
		expect(allowed.ok).toBe(true);
		expect(clicks).toBe(1);
	});
});
