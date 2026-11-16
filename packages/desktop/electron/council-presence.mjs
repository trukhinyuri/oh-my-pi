// Council user-presence authority (spec I11, A12).
// The desktop main process is the only holder of the presence key. A PresenceProof is minted only when an
// OS-originated input event (mouse down or Enter/Space key down) reached a trusted council webContents within
// TRUSTED_INPUT_WINDOW_MS; renderer-supplied data never counts as presence. Each input event yields at most one proof.

import { execFile } from "node:child_process";
import * as crypto from "node:crypto";

export const TRUSTED_INPUT_WINDOW_MS = 1500;
export const PRESENCE_MAX_SKEW_MS = 30_000;
export const POLKIT_ACTION_ID = "com.omp.council.relax";

/** Mirrors COUNCIL_IPC_TIERS in packages/coding-agent/src/council/ipc-protocol.ts (equality is unit-tested). */
export const COUNCIL_IPC_TIERS = Object.freeze({
	"council.hello": "read",
	"council.presence.register": "act",
	"council.bench.injectAudio": "act",
	"council.bm.tools": "read",
	"council.bm.call": "read",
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
});

const CONTROL_KEYS = ["mute", "deaf", "blind", "dnd", "paused"];

/** Same rule as controlsSetTier(): relaxing any control (true → false) needs relax_privacy. */
export function controlsSetTier(current, next) {
	for (const key of CONTROL_KEYS) {
		if (current?.[key] === true && next?.[key] === false) return "relax_privacy";
	}
	return "act";
}

/** Same rule as councilSettingsTier(): growing any retention period needs relax_privacy. */
export function councilSettingsTier(current, next) {
	if (!next?.retention) return "act";
	const days = v => (v === "forever" ? Number.POSITIVE_INFINITY : v);
	const grows =
		days(next.retention.perceptionDays) > days(current.retention.perceptionDays) ||
		days(next.retention.transcriptsDays) > days(current.retention.transcriptsDays);
	return grows ? "relax_privacy" : "act";
}

export function tierOf(method) {
	return COUNCIL_IPC_TIERS[method] ?? null;
}

export function isElevatedTier(tier) {
	return tier === "presence" || tier === "relax_privacy" || tier === "consent";
}

/** Deterministic JSON identical to canonicalJson() in ipc-protocol.ts (equality is unit-tested). */
export function canonicalJson(value) {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(v => canonicalJson(v === undefined ? null : v)).join(",")}]`;
	const entries = Object.entries(value)
		.filter(([, v]) => v !== undefined)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export function sha256hex(text) {
	return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

export function presenceMac(key, id, at, method, params) {
	const material = `${id}.${at}.${method}.${sha256hex(canonicalJson(params ?? {}))}`;
	return crypto.createHmac("sha256", key).update(material, "utf8").digest("base64");
}

/**
 * Verifies a proof the way the daemon does (used by the test daemon fixture and unit tests).
 * `seen` is a Set of consumed proof ids (replay protection).
 * @param {Buffer} key
 * @param {string} method
 * @param {unknown} params
 * @param {unknown} proof
 * @param {{ now?: number, seen?: Set<string> }} [opts]
 * @returns {{ ok: boolean, reason?: string }}
 */
export function verifyPresenceProof(key, method, params, proof, { now = Date.now(), seen } = {}) {
	if (!proof || typeof proof !== "object") return { ok: false, reason: "missing" };
	if (typeof proof.id !== "string" || typeof proof.at !== "number" || typeof proof.mac !== "string") {
		return { ok: false, reason: "malformed" };
	}
	if (Math.abs(now - proof.at) > PRESENCE_MAX_SKEW_MS) return { ok: false, reason: "stale" };
	if (seen?.has(proof.id)) return { ok: false, reason: "replay" };
	const expected = Buffer.from(presenceMac(key, proof.id, proof.at, method, params), "base64");
	const actual = Buffer.from(proof.mac, "base64");
	if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
		return { ok: false, reason: "bad_mac" };
	}
	seen?.add(proof.id);
	return { ok: true };
}

function isTrustedInput(input) {
	if (!input || typeof input !== "object") return false;
	if (input.type === "mouseDown") return input.button === undefined || input.button === "left";
	if (input.type === "keyDown" || input.type === "rawKeyDown") {
		const code = String(input.keyCode ?? input.key ?? "");
		return code === "Enter" || code === "Return" || code === "Space" || code === " ";
	}
	return false;
}

export class PresenceAuthority {
	#key;
	#now;
	#lastInput = new Map();

	constructor({ now = Date.now, key = crypto.randomBytes(32) } = {}) {
		this.#key = key;
		this.#now = now;
	}

	get keyBase64() {
		return this.#key.toString("base64");
	}

	/** Called from webContents 'input-event' (browser-process, OS-originated). */
	noteInput(webContentsId, input) {
		if (isTrustedInput(input)) this.#lastInput.set(webContentsId, this.#now());
	}

	forget(webContentsId) {
		this.#lastInput.delete(webContentsId);
	}

	/**
	 * True when a trusted input happened recently in a window that holds the user's focus now; consumes it so
	 * one gesture authorises one call. `focused` is BrowserWindow.isFocused() at consume time: on Wayland it
	 * follows the compositor's keyboard focus (wl_keyboard enter/leave), which background input injected into an
	 * unfocused window (virtual pointer / per-window input, as computer-use agents do) never moves. Input events
	 * themselves carry no "synthetic" flag in Electron, so focus is the only browser-side signal available.
	 * @param {number} webContentsId
	 * @param {boolean} focused
	 * @returns {boolean}
	 */
	consume(webContentsId, focused) {
		const at = this.#lastInput.get(webContentsId);
		if (at === undefined) return false;
		this.#lastInput.delete(webContentsId);
		if (focused !== true) return false;
		return this.#now() - at <= TRUSTED_INPUT_WINDOW_MS;
	}

	prove(method, params) {
		const id = crypto.randomBytes(16).toString("base64url");
		const at = this.#now();
		return { id, at, mac: presenceMac(this.#key, id, at, method, params) };
	}
}

/**
 * Client-side polkit check for relax_privacy/consent (A12): interactive prompt for this process.
 * Resolves { ok, reason }. The daemon re-checks the peer pid non-interactively.
 */
export function polkitCheck({
	pid = process.pid,
	bin = process.env.OMP_COUNCIL_PKCHECK || "pkcheck",
	run = execFile,
} = {}) {
	const { promise, resolve } = Promise.withResolvers();
	run(
		bin,
		["--action-id", POLKIT_ACTION_ID, "--process", String(pid), "--allow-user-interaction"],
		{ timeout: 120_000 },
		err => {
			if (!err) resolve({ ok: true });
			else if (err.code === "ENOENT") resolve({ ok: false, reason: "polkit_unavailable" });
			else resolve({ ok: false, reason: "polkit_denied" });
		},
	);
	return promise;
}
