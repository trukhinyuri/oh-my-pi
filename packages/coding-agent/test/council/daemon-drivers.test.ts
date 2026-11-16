import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	SessionBridgeClient,
	SessionBridgeServer,
	listBridges,
} from "@oh-my-pi/pi-coding-agent/council/bridge/session-bridge";
import { COUNCIL_ROOM_ID, ChatStore } from "@oh-my-pi/pi-coding-agent/council/daemon/chat-store";
import { descendantPids, SessionBridgeExtractor } from "@oh-my-pi/pi-coding-agent/council/perception/bridge-extractor";
import {
	type ApprovalGate,
	ComputerUseDriver,
	type DesktopInput,
	isHardDeniedWindowClass,
	pasteChordFor,
	splitTypeable,
} from "@oh-my-pi/pi-coding-agent/council/drivers/computer-use";
import type { WindowInfo } from "@oh-my-pi/pi-coding-agent/council/perception/desktop";

const codex: WindowInfo = {
	address: "0xc0de",
	class: "kitty",
	title: "codex",
	pid: 777,
	at: [0, 0],
	size: [800, 600],
	monitor: 0,
	workspace: "3",
	fullscreen: false,
};

function input(windows: () => WindowInfo[], focused: string | null = null): DesktopInput & { sent: string[] } {
	const sent: string[] = [];
	return {
		sent,
		activeAddress: async () => focused,
		clients: async () => windows(),
		type: async (address, text) => {
			sent.push(`type:${address}:${text}`);
		},
		key: async (address, chord) => {
			sent.push(`key:${address}:${chord}`);
		},
		layouts: async () => ["us", "ru"],
		readClipboard: async () => {
			sent.push("clip:read");
			return { mime: "image/png", data: Uint8Array.from([1, 2, 3]) };
		},
		writeClipboard: async text => {
			sent.push(`clip:write:${text}`);
		},
		restoreClipboard: async snap => {
			sent.push(`clip:restore:${snap?.mime ?? "empty"}`);
		},
		sleep: async () => {},
	};
}

const gate = (answer: boolean): ApprovalGate & { asked: string[] } => {
	const asked: string[] = [];
	return {
		asked,
		request: async a => {
			asked.push(`${a.kind}:${a.detail}`);
			return answer;
		},
	};
};

describe("ComputerUseDriver (I10, A12)", () => {
	it("hard-denies chat, browser, mail windows and the council GUI", () => {
		for (const cls of [
			"omp-desktop",
			"Slack",
			"org.telegram.desktop",
			"google-chrome",
			"firefox",
			"thunderbird",
			"omp-browser-w10-t15",
			"Bitwarden",
		]) {
			expect(isHardDeniedWindowClass(cls)).toBe(true);
			expect(
				() =>
					new ComputerUseDriver(
						"j",
						{ address: "0x1", class: cls, pid: 1 },
						input(() => []),
						gate(true),
					),
			).toThrow(/hard-denied/);
		}
		expect(isHardDeniedWindowClass("kitty")).toBe(false);
	});

	it("types a draft without submitting; submit needs a per-action approval", async () => {
		const io = input(() => [codex]);
		const denied = gate(false);
		const d = new ComputerUseDriver("j1", { address: codex.address, class: codex.class, pid: codex.pid }, io, denied);
		await d.typeDraft("fix the flaky test");
		expect(io.sent).toEqual(["type:0xc0de:fix the flaky test"]);
		await expect(d.submit("fix the flaky test")).rejects.toThrow(/not approved/);
		await expect(d.key("Return")).rejects.toThrow(/not approved/);
		await expect(d.key("y")).rejects.toThrow(/not approved/);
		// A newline inside text is a submit too, so it is never typed without approval.
		await expect(d.typeDraft("line one\nline two")).rejects.toThrow(/not approved/);
		expect(io.sent.filter(s => s.startsWith("key:"))).toEqual([]);
		expect(denied.asked.length).toBe(4);
		const approved = new ComputerUseDriver(
			"j2",
			{ address: codex.address, class: codex.class, pid: codex.pid },
			io,
			gate(true),
		);
		await approved.submit("go");
		expect(io.sent.at(-1)).toBe("key:0xc0de:Return");
		await approved.key("ctrl+c"); // not a submit key: no approval needed
		expect(io.sent.at(-1)).toBe("key:0xc0de:ctrl+c");
	});

	it("writes typographic punctuation in keyboard form and refuses untypeable characters in a background window", async () => {
		const io = input(() => [codex]);
		const d = new ComputerUseDriver(
			"j",
			{ address: codex.address, class: codex.class, pid: codex.pid },
			io,
			gate(true),
		);
		await d.typeDraft("Проверь тесты — «быстро»… ok");
		expect(io.sent).toEqual(['type:0xc0de:Проверь тесты - "быстро"... ok']);
		// A background paste never reaches a Wayland client without keyboard focus: refuse before any key is sent.
		const bg = input(() => [codex]);
		const d2 = new ComputerUseDriver(
			"j",
			{ address: codex.address, class: codex.class, pid: codex.pid },
			bg,
			gate(true),
		);
		await expect(d2.typeDraft("готово 🙂")).rejects.toThrow(/focused window/);
		expect(bg.sent).toEqual([]);
	});

	it("pastes untypeable characters only into the focused joined window and restores the user's clipboard", async () => {
		const io = input(() => [codex], codex.address);
		const d = new ComputerUseDriver(
			"j",
			{ address: codex.address, class: codex.class, pid: codex.pid },
			io,
			gate(true),
		);
		await d.typeDraft("готово 🙂 ok");
		expect(io.sent).toEqual([
			"type:0xc0de:готово ",
			"clip:read",
			"clip:write:🙂",
			"key:0xc0de:ctrl+shift+v",
			"clip:restore:image/png",
			"type:0xc0de: ok",
		]);
	});

	it("paste chord follows the window class; an unknown class is refused, never guessed", async () => {
		expect(pasteChordFor("kitty")).toBe("ctrl+shift+v");
		expect(pasteChordFor("com.mitchellh.ghostty")).toBe("ctrl+shift+v");
		expect(pasteChordFor("code")).toBe("ctrl+v");
		expect(pasteChordFor("some.unknown.App")).toBeNull();
		const unknown = { ...codex, class: "some.unknown.App" };
		const io = input(() => [unknown], unknown.address);
		const d = new ComputerUseDriver(
			"j",
			{ address: unknown.address, class: unknown.class, pid: unknown.pid },
			io,
			gate(true),
		);
		await d.typeDraft("plain ascii — with a dash is fine");
		await expect(d.typeDraft("but 🙂 needs a paste")).rejects.toThrow(/paste chord .* unknown/);
		expect(io.sent.some(s => s.startsWith("clip:"))).toBe(false);
	});

	it("newlines are never pasted: they stay separately approved submits", async () => {
		expect(splitTypeable("a 🙂 b", ["us"])).toEqual([
			{ text: "a ", typeable: true },
			{ text: "🙂", typeable: false },
			{ text: " b", typeable: true },
		]);
		const io = input(() => [codex], codex.address);
		const d = new ComputerUseDriver(
			"j",
			{ address: codex.address, class: codex.class, pid: codex.pid },
			io,
			gate(false),
		);
		await expect(d.typeDraft("первая 🙂 строка\nвторая")).rejects.toThrow(/not approved/);
		expect(io.sent.filter(s => s.startsWith("clip:write")).every(s => !s.includes("\n"))).toBe(true);
		expect(io.sent.filter(s => s.startsWith("key:")).every(s => s.endsWith("ctrl+shift+v"))).toBe(true);
	});

	it("re-verifies the target before every batch and refuses when the window changed identity", async () => {
		let windows: WindowInfo[] = [codex];
		const io = input(() => windows);
		const d = new ComputerUseDriver(
			"j",
			{ address: codex.address, class: codex.class, pid: codex.pid },
			io,
			gate(true),
		);
		await d.typeDraft("a");
		windows = [{ ...codex, pid: 999 }];
		await expect(d.typeDraft("b")).rejects.toThrow(/changed identity/);
		windows = [{ ...codex, class: "slack" }];
		await expect(d.typeDraft("c")).rejects.toThrow(/changed identity|denied/);
		windows = [];
		await expect(d.submit("x")).rejects.toThrow(/gone/);
		expect(io.sent).toEqual(["type:0xc0de:a"]);
	});
});

describe("session bridge (A11)", () => {
	let dir: string;
	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "council-bridge-"));
	});
	afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

	it("serves transcript and posts follow-ups with the token; refuses commands and missing tokens", async () => {
		const posted: string[] = [];
		let dispose = () => {};
		const server = new SessionBridgeServer(
			{
				sessionId: "s-123",
				cwd: "/tmp",
				harness: "omp",
				title: () => "work",
				transcript: limit =>
					[{ at: "2026-10-31T10:00:00.000Z", role: "user" as const, text: "hello" }].slice(-limit),
				post: async (text, from) => {
					posted.push(`${from}:${text}`);
				},
				onDispose: cb => {
					dispose = cb;
				},
			},
			dir,
		);
		server.start();
		expect(fs.statSync(server.socketPath).mode & 0o777).toBe(0o600);
		expect(fs.statSync(`${server.socketPath}.token`).mode & 0o777).toBe(0o600);
		expect(listBridges(dir).map(b => b.sessionId)).toEqual(["s-123"]);
		const client = new SessionBridgeClient(server.socketPath);
		expect(await client.transcript(10)).toEqual([{ at: "2026-10-31T10:00:00.000Z", role: "user", text: "hello" }]);
		expect(await client.post("look at line 40", "Ada")).toEqual({ ok: true });
		await expect(client.post("/exit", "Ada")).rejects.toThrow(/not accepted/);
		await expect(client.post("!rm -rf ~", "Ada")).rejects.toThrow(/not accepted/);
		expect(posted).toEqual(["Ada:look at line 40"]);
		// Perception reads the TUI's exact text through the bridge when the window's process tree owns it (A1 roles).
		const read = await new SessionBridgeExtractor(dir).extract({
			window: {
				address: "0x1",
				class: "kitty",
				title: "omp",
				pid: process.ppid,
				at: [0, 0],
				size: [1, 1],
				monitor: 0,
				workspace: "1",
				fullscreen: false,
			},
			mode: "region",
			frame: null,
			signal: new AbortController().signal,
		});
		expect(read).toEqual({ engine: "session-bridge", segments: [{ text: "hello", authoredBy: "yuri" }] });
		fs.writeFileSync(`${server.socketPath}.token`, "0".repeat(64));
		await expect(client.transcript(1)).rejects.toThrow(/bad token/);
		dispose();
		expect(fs.existsSync(server.socketPath)).toBe(false);
		expect(listBridges(dir)).toEqual([]);
	});
});

describe("process tree walk", () => {
	it("collects every descendant once, even with cycles in the input", () => {
		const tree: Record<number, number[]> = { 1: [2, 3], 2: [4], 3: [], 4: [2] };
		expect([...descendantPids(1, pid => tree[pid] ?? [])].sort()).toEqual([2, 3, 4]);
	});
});

describe("durable chat outbox (spec §12 Reliability)", () => {
	it("clientMessageId is idempotent across restarts and unanswered messages are replayed", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "council-chat-"));
		const mk = () => new ChatStore(path.join(dir, "chats.json"), path.join(dir, "messages"));
		const a = mk();
		const chat = a.createChat("direct", ["ada"], "Ada");
		const first = await a.appendUserMessage(chat.id, { text: "hi" }, "client-1");
		expect(first.duplicate).toBe(false);
		const b = mk(); // daemon restarted
		const again = await b.appendUserMessage(chat.id, { text: "hi" }, "client-1");
		expect(again).toEqual({ message: first.message, duplicate: true });
		expect(b.history(chat.id, 10)).toHaveLength(1);
		expect(b.unprocessed().map(m => m.id)).toEqual([first.message.id]);
		await b.updateMessage(first.message.id, { status: "processed" });
		const reply = await b.appendPersonaMessage(chat.id, "ada", { text: "hello" });
		expect(reply.aiGenerated).toBe(true);
		const c = mk();
		expect(c.unprocessed()).toEqual([]);
		expect(c.history(chat.id, 10).map(m => m.text)).toEqual(["hi", "hello"]);
		fs.rmSync(dir, { recursive: true, force: true });
	});
});

describe("persona chats are always listed", () => {
	it("one direct chat per persona and one 'Совет' room for ≥2 visible personas, idempotently", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "council-chats-"));
		const store = new ChatStore(path.join(dir, "chats.json"), path.join(dir, "messages"));
		expect(store.syncPersonaChats([{ id: "vera", name: "Вера" }])).toBe(true);
		expect(store.listChats().map(c => [c.kind, c.title])).toEqual([["direct", "Вера"]]);
		store.syncPersonaChats([
			{ id: "vera", name: "Вера" },
			{ id: "maks", name: "Макс" },
		]);
		const room = store.getChat(COUNCIL_ROOM_ID);
		expect(room).toMatchObject({ kind: "group", title: "Совет", personaIds: ["vera", "maks"] });
		expect(store.listChats().filter(c => c.kind === "direct")).toHaveLength(2);
		// New personas join the room; hidden ones leave it; nothing is duplicated.
		store.syncPersonaChats([
			{ id: "vera", name: "Вера" },
			{ id: "maks", name: "Макс", hidden: true },
			{ id: "ada", name: "Ada" },
		]);
		expect(store.getChat(COUNCIL_ROOM_ID).personaIds).toEqual(["vera", "ada"]);
		expect(
			store.syncPersonaChats([
				{ id: "vera", name: "Вера" },
				{ id: "maks", name: "Макс", hidden: true },
				{ id: "ada", name: "Ada" },
			]),
		).toBe(false);
		expect(store.listChats()).toHaveLength(4);
		// Survives a restart.
		const reloaded = new ChatStore(path.join(dir, "chats.json"), path.join(dir, "messages"));
		expect(reloaded.listChats()).toHaveLength(4);
		fs.rmSync(dir, { recursive: true, force: true });
	});
});
