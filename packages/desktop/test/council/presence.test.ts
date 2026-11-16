/**
 * I11 / A12: presence proofs are minted only after OS-originated input on a trusted council webContents,
 * one gesture authorises one call, and the desktop's wire helpers stay byte-identical to the contract.
 */
import { describe, expect, test } from "bun:test";
import {
	COUNCIL_IPC_TIERS as CONTRACT_TIERS,
	canonicalJson as contractCanonicalJson,
	controlsSetTier as contractControlsTier,
	councilSettingsTier as contractSettingsTier,
} from "@oh-my-pi/pi-coding-agent/council/ipc-protocol";
import { COUNCIL_GUI_WINDOW_CLASS } from "@oh-my-pi/pi-coding-agent/council/perception/policy";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	COUNCIL_IPC_TIERS,
	PresenceAuthority,
	TRUSTED_INPUT_WINDOW_MS,
	canonicalJson,
	controlsSetTier,
	councilSettingsTier,
	verifyPresenceProof,
} from "../../electron/council-presence.mjs";

describe("A12 window identity", () => {
	test("the app's desktop name gives every window the app_id that the computer-use denies block", () => {
		const main = fs.readFileSync(path.resolve(import.meta.dir, "../../electron/main.mjs"), "utf8");
		const calls = [...main.matchAll(/app\.setDesktopName\("([^"]+)"\)/g)].map(m => m[1]);
		// Exactly one, before any window: Electron's GetXdgAppId strips ".desktop" for the Wayland app_id.
		expect(calls).toEqual([`${COUNCIL_GUI_WINDOW_CLASS}.desktop`]);
		expect(main.indexOf("app.setDesktopName(")).toBeLessThan(main.indexOf("new BrowserWindow("));
		expect(main.indexOf("app.setDesktopName(")).toBeLessThan(main.indexOf("requestSingleInstanceLock"));
	});
});

function clock(start = 1_000_000) {
	let now = start;
	return { now: () => now, advance: (ms: number) => (now += ms) };
}

describe("council presence authority", () => {
	test("no proof without a trusted input event", () => {
		const presence = new PresenceAuthority();
		expect(presence.consume(1, true)).toBe(false);
	});

	test("left mouseDown and Enter/Space keyDown count; other input types do not", () => {
		const c = clock();
		const presence = new PresenceAuthority({ now: c.now });
		for (const input of [
			{ type: "mouseUp" },
			{ type: "mouseMove" },
			{ type: "char", keyCode: "a" },
			{ type: "keyDown", keyCode: "a" },
			{ type: "mouseDown", button: "right" },
		]) {
			presence.noteInput(7, input);
			expect(presence.consume(7, true)).toBe(false);
		}
		for (const input of [
			{ type: "mouseDown", button: "left" },
			{ type: "keyDown", keyCode: "Enter" },
			{ type: "rawKeyDown", keyCode: "Space" },
		]) {
			presence.noteInput(7, input);
			expect(presence.consume(7, true)).toBe(true);
		}
	});

	test("one gesture authorises exactly one call and expires after the window", () => {
		const c = clock();
		const presence = new PresenceAuthority({ now: c.now });
		presence.noteInput(3, { type: "mouseDown", button: "left" });
		expect(presence.consume(3, true)).toBe(true);
		expect(presence.consume(3, true)).toBe(false);
		presence.noteInput(3, { type: "mouseDown", button: "left" });
		c.advance(TRUSTED_INPUT_WINDOW_MS + 1);
		expect(presence.consume(3, true)).toBe(false);
	});

	test("input on one webContents never authorises another", () => {
		const presence = new PresenceAuthority();
		presence.noteInput(1, { type: "mouseDown", button: "left" });
		expect(presence.consume(2, true)).toBe(false);
		expect(presence.consume(1, true)).toBe(true);
	});

	test("A12: input into a window without the user's focus (background/synthetic input) mints nothing", () => {
		const presence = new PresenceAuthority();
		presence.noteInput(5, { type: "mouseDown", button: "left" });
		expect(presence.consume(5, false)).toBe(false);
		// The refused gesture is spent: focusing the window afterwards does not revive it.
		expect(presence.consume(5, true)).toBe(false);
		presence.noteInput(5, { type: "keyDown", keyCode: "Enter" });
		expect(presence.consume(5, undefined as unknown as boolean)).toBe(false);
		// Blur drops a pending gesture (council-main forgets on 'blur').
		presence.noteInput(5, { type: "mouseDown", button: "left" });
		presence.forget(5);
		expect(presence.consume(5, true)).toBe(false);
	});

	test("proof verifies for the exact method and params, rejects tampering, staleness and replay", () => {
		const key = Buffer.alloc(32, 9);
		const c = clock(Date.now());
		const presence = new PresenceAuthority({ now: c.now, key });
		const params = { chatId: "chat-1", nested: { b: 2, a: 1 } };
		const proof = presence.prove("council.call.start", params);
		const seen = new Set<string>();
		expect(
			verifyPresenceProof(key, "council.call.start", { nested: { a: 1, b: 2 }, chatId: "chat-1" }, proof, {
				now: c.now(),
				seen,
			}),
		).toEqual({ ok: true });
		expect(verifyPresenceProof(key, "council.call.start", params, proof, { now: c.now(), seen }).reason).toBe(
			"replay",
		);
		const fresh = presence.prove("council.call.start", params);
		expect(verifyPresenceProof(key, "council.call.start", { chatId: "chat-2" }, fresh, { now: c.now() }).reason).toBe(
			"bad_mac",
		);
		expect(verifyPresenceProof(key, "council.session.join", params, fresh, { now: c.now() }).reason).toBe("bad_mac");
		expect(
			verifyPresenceProof(Buffer.alloc(32, 1), "council.call.start", params, fresh, { now: c.now() }).reason,
		).toBe("bad_mac");
		expect(verifyPresenceProof(key, "council.call.start", params, fresh, { now: c.now() + 31_000 }).reason).toBe(
			"stale",
		);
	});
});

describe("desktop wire helpers match the contract", () => {
	test("canonicalJson is byte-identical to ipc-protocol.ts", () => {
		const samples: unknown[] = [
			null,
			0,
			-1.5,
			'текст "quoted" \n',
			true,
			[],
			{},
			[1, undefined, { z: 1, a: [3, { y: undefined, x: "x" }] }],
			{ b: { d: 1, c: [null, "c"] }, a: undefined, ключ: "значение", "": 0 },
		];
		let seed = 42;
		const rand = () => (seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31;
		const gen = (depth: number): unknown => {
			const r = rand();
			if (depth > 3 || r < 0.3)
				return [null, Math.floor(rand() * 1000) - 500, `s${Math.floor(rand() * 99)}`, rand() < 0.5][
					Math.floor(rand() * 4)
				];
			if (r < 0.6) return Array.from({ length: Math.floor(rand() * 4) }, () => gen(depth + 1));
			return Object.fromEntries(
				Array.from({ length: Math.floor(rand() * 5) }, (_, i) => [
					`k${Math.floor(rand() * 9)}${i}`,
					gen(depth + 1),
				]),
			);
		};
		for (let i = 0; i < 300; i++) samples.push(gen(0));
		for (const sample of samples) expect(canonicalJson(sample)).toBe(contractCanonicalJson(sample));
	});

	test("tier table equals COUNCIL_IPC_TIERS", () => {
		const desktop: Record<string, string> = { ...COUNCIL_IPC_TIERS };
		const contract: Record<string, string> = { ...CONTRACT_TIERS };
		expect(desktop).toEqual(contract);
	});

	test("controls and settings escalation rules equal the contract", () => {
		const base = { mute: true, deaf: false, blind: true, dnd: false, paused: false };
		const cases = [{ mute: false }, { mute: true }, { deaf: true }, { blind: false, dnd: true }, {}];
		for (const next of cases) expect(controlsSetTier(base, next)).toBe(contractControlsTier(base, next));
		const settings = {
			hotkeys: { pushToTalk: "", stopAll: "", palette: "", toggleMic: "", toggleScreen: "" },
			retention: { perceptionDays: 30, transcriptsDays: 90 },
			locale: "auto" as const,
			models: {},
		};
		const nexts = [
			{},
			{ retention: { perceptionDays: 7, transcriptsDays: 90 } },
			{ retention: { perceptionDays: 31, transcriptsDays: 90 } },
			{ retention: { perceptionDays: 30, transcriptsDays: "forever" as const } },
		];
		for (const next of nexts) expect(councilSettingsTier(settings, next)).toBe(contractSettingsTier(settings, next));
	});
});
