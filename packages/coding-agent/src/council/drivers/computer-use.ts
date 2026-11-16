/**
 * ComputerUseDriver (I10, A12): a persona types into another harness window
 * (Codex, Claude Code, a terminal) through `agent-desktop`, which delivers
 * background input to one Hyprland window.
 *  - The join allowlist pins window address + class + pid.
 *  - The target is re-verified from `hyprctl clients` before every keystroke batch.
 *  - Submit/approval keystrokes (Enter, `y`, `1`, a newline inside text) need a
 *    per-action approval from the council window (presence tier).
 *  - Chat/browser/mail windows and the council GUI itself are hard-denied.
 */
import type { WindowInfo } from "../perception/desktop";
import { COUNCIL_GUI_WINDOW_CLASS } from "../perception/policy";

/** Window classes no persona may ever type into (I10) — chat, browser, mail, and the council GUI (A12). */
export const HARD_DENIED_WINDOW_CLASSES: readonly RegExp[] = [
	new RegExp(`^${COUNCIL_GUI_WINDOW_CLASS}$`, "i"),
	/slack/i,
	/telegram/i,
	/whatsapp/i,
	/discord/i,
	/signal/i,
	/element/i,
	/teams/i,
	/zoom/i,
	/(google-)?chrom(e|ium)/i,
	/firefox|librewolf|zen-browser|brave|vivaldi|opera|microsoft-edge|epiphany|qutebrowser/i,
	/^omp-browser-/i,
	/thunderbird|evolution|geary|mailspring|betterbird|kmail/i,
	/bitwarden|keepassxc|1password|pinentry|polkit/i,
];

export function isHardDeniedWindowClass(cls: string): boolean {
	return HARD_DENIED_WINDOW_CLASSES.some(re => re.test(cls));
}

/** Keys that submit a prompt or answer an approval in a TUI: never sent without per-action approval. */
const SUBMIT_KEYS = /^(return|enter|kp_enter|ctrl\+m|ctrl\+j|y|n|1|2|3|tab)$/i;

export function isSubmitKey(chord: string): boolean {
	return SUBMIT_KEYS.test(chord.trim());
}

/** Opaque copy of whatever the clipboard held (any MIME type), restored after a paste. */
export interface ClipboardSnapshot {
	mime: string;
	data: Uint8Array;
}

export interface DesktopInput {
	clients(): Promise<WindowInfo[]>;
	type(address: string, text: string): Promise<void>;
	key(address: string, chord: string): Promise<void>;
	/** XKB layouts of the active keyboard, e.g. ["us", "ru"]: decides what `type` can produce. */
	layouts(): Promise<string[]>;
	/** Hyprland address of the window holding keyboard focus (Wayland pastes land only there). */
	activeAddress(): Promise<string | null>;
	readClipboard(): Promise<ClipboardSnapshot | null>;
	writeClipboard(text: string): Promise<void>;
	restoreClipboard(snapshot: ClipboardSnapshot | null): Promise<void>;
	sleep?(ms: number): Promise<void>;
}

/** Characters each XKB layout produces without dead keys or compose. */
const LAYOUT_CHARS: Record<string, RegExp> = {
	us: /[\x20-\x7e]/,
	ru: /[\u0410-\u044f\u0401\u0451\u2116\x20-\x7e]/,
};

/** Plain keyboard forms of typographic characters (applied only when the active keymaps cannot type them). */
const TYPOGRAPHY: Record<string, string> = {
	"\u2014": "-",
	"\u2013": "-",
	"\u2212": "-",
	"\u00ab": '"',
	"\u00bb": '"',
	"\u201c": '"',
	"\u201d": '"',
	"\u201e": '"',
	"\u2018": "'",
	"\u2019": "'",
	"\u201a": "'",
	"\u2026": "...",
	"\u00a0": " ",
	"\u2009": " ",
	"\u202f": " ",
	"\u2022": "*",
	"\u2192": "->",
	"\u2190": "<-",
	"\u2264": "<=",
	"\u2265": ">=",
	"\u00d7": "x",
};

export function normalizeTypography(line: string, layouts: string[]): string {
	let out = "";
	for (const ch of line) {
		const plain = TYPOGRAPHY[ch];
		out += plain !== undefined && splitTypeable(ch, layouts)[0]?.typeable === false ? plain : ch;
	}
	return out;
}

/** Split a line into runs `type` can produce on these layouts and runs that must be pasted (em dash, «», emoji…). */
export function splitTypeable(line: string, layouts: string[]): Array<{ text: string; typeable: boolean }> {
	const sets = layouts.map(l => LAYOUT_CHARS[l.split("(")[0].trim()]).filter((re): re is RegExp => re !== undefined);
	const runs: Array<{ text: string; typeable: boolean }> = [];
	for (const ch of line) {
		const typeable = sets.some(re => re.test(ch));
		const last = runs[runs.length - 1];
		if (last && last.typeable === typeable) last.text += ch;
		else runs.push({ text: ch, typeable });
	}
	return runs;
}

const TERMINAL_PASTE =
	/^(kitty|foot|org\.codeberg\.dnkl\.foot|footclient|com\.mitchellh\.ghostty|ghostty|alacritty|org\.wezfurlong\.wezterm|wezterm|org\.gnome\.terminal|gnome-terminal.*|konsole|org\.kde\.konsole|xterm|tilix|com\.gexperts\.tilix)$/i;
const GUI_PASTE =
	/^(code|code-oss|vscodium|cursor|dev\.zed\.zed|zed|windsurf|sublime_text|jetbrains-.*|codex|claude|org\.gnome\.texteditor|gedit|kate|org\.kde\.kate)$/i;

/** Paste chord for a window class; null when unknown (the driver refuses rather than guessing). */
export function pasteChordFor(windowClass: string): string | null {
	if (TERMINAL_PASTE.test(windowClass)) return "ctrl+shift+v";
	if (GUI_PASTE.test(windowClass)) return "ctrl+v";
	return null;
}

export interface ApprovalGate {
	/** Resolves true only after Yuri approved this exact action in the council window. */
	request(action: { joinId: string; kind: "submit" | "key"; detail: string }): Promise<boolean>;
}

export interface ComputerUseTarget {
	address: string;
	class: string;
	pid: number;
}

export class ComputerUseError extends Error {}

export class ComputerUseDriver {
	readonly joinId: string;
	readonly #target: ComputerUseTarget;
	readonly #input: DesktopInput;
	readonly #approvals: ApprovalGate;

	constructor(joinId: string, target: ComputerUseTarget, input: DesktopInput, approvals: ApprovalGate) {
		if (isHardDeniedWindowClass(target.class)) {
			throw new ComputerUseError(`window class "${target.class}" is hard-denied for persona input`);
		}
		this.joinId = joinId;
		this.#target = target;
		this.#input = input;
		this.#approvals = approvals;
	}

	get target(): ComputerUseTarget {
		return this.#target;
	}

	/** Identity check before each batch: same address, class and pid, still mapped, still allowed. */
	async #verify(): Promise<void> {
		const live = (await this.#input.clients()).find(c => c.address === this.#target.address);
		if (!live) throw new ComputerUseError("joined window is gone");
		if (live.class !== this.#target.class || live.pid !== this.#target.pid) {
			throw new ComputerUseError(`joined window changed identity (${live.class}/${live.pid}); input refused`);
		}
		if (isHardDeniedWindowClass(live.class)) throw new ComputerUseError("joined window became a denied class");
	}

	/**
	 * Type text without submitting it. A newline would submit the composer, so
	 * text is split at newlines and each newline is a separately approved submit.
	 * Typographic punctuation outside the keymaps is written in its plain keyboard
	 * form (— → -, «» → ", … → ...). Anything else (emoji, other scripts) can only
	 * be pasted, and a Wayland paste lands only in the window that holds keyboard
	 * focus: it is pasted when the joined window is focused, otherwise the draft is
	 * refused before any key is sent (a background paste is silently dropped,
	 * measured 31.10 on kitty).
	 */
	async typeDraft(text: string): Promise<void> {
		const layouts = await this.#input.layouts();
		const parts = text.split(/\r?\n/).map(line => normalizeTypography(line, layouts));
		const untypeable = parts.flatMap(line =>
			splitTypeable(line, layouts)
				.filter(r => !r.typeable)
				.map(r => r.text),
		);
		if (untypeable.length > 0) await this.#assertCanPaste(untypeable.join(""));
		for (let i = 0; i < parts.length; i++) {
			if (i > 0) await this.submit(`newline after: ${parts[i - 1].slice(-60)}`);
			if (!parts[i]) continue;
			for (const run of splitTypeable(parts[i], layouts)) {
				if (run.typeable) {
					await this.#verify();
					await this.#input.type(this.#target.address, run.text);
				} else {
					await this.#paste(run.text);
				}
			}
		}
	}

	async #assertCanPaste(fragment: string): Promise<string> {
		const chord = pasteChordFor(this.#target.class);
		if (!chord) {
			throw new ComputerUseError(
				`"${fragment}" cannot be typed on the active keymaps and the paste chord for window class "${this.#target.class}" is unknown; input refused`,
			);
		}
		if ((await this.#input.activeAddress()) !== this.#target.address) {
			throw new ComputerUseError(
				`"${fragment}" cannot be typed on the active keymaps and a paste only reaches the focused window; focus the joined window or remove these characters`,
			);
		}
		return chord;
	}

	async #paste(fragment: string): Promise<void> {
		if (/[\r\n]/.test(fragment)) throw new ComputerUseError("a pasted fragment may not contain a newline");
		const chord = await this.#assertCanPaste(fragment);
		await this.#verify();
		const saved = await this.#input.readClipboard();
		try {
			await this.#input.writeClipboard(fragment);
			await this.#input.key(this.#target.address, chord);
			// The app reads the selection after the key event; restoring too early would paste the old content.
			await (this.#input.sleep ?? Bun.sleep)(250);
		} finally {
			await this.#input.restoreClipboard(saved);
		}
	}

	/** Enter on the composer — only with a per-action approval. */
	async submit(detail: string): Promise<void> {
		const ok = await this.#approvals.request({ joinId: this.joinId, kind: "submit", detail });
		if (!ok) throw new ComputerUseError("submit not approved");
		await this.#verify();
		await this.#input.key(this.#target.address, "Return");
	}

	/** Any key chord; submit/approval keys need approval, others are sent after re-verification. */
	async key(chord: string): Promise<void> {
		if (isSubmitKey(chord)) {
			const ok = await this.#approvals.request({ joinId: this.joinId, kind: "key", detail: chord });
			if (!ok) throw new ComputerUseError(`key "${chord}" not approved`);
		}
		await this.#verify();
		await this.#input.key(this.#target.address, chord);
	}
}

async function runAgentDesktop(args: string[]): Promise<string> {
	const proc = Bun.spawn(["agent-desktop", ...args], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		timeout: 15_000,
	});
	const [out, err, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if (code !== 0) throw new ComputerUseError(`agent-desktop ${args[0]} failed: ${err.trim() || out.trim()}`);
	return out;
}

async function readStdout(cmd: string[]): Promise<{ code: number; out: Uint8Array }> {
	const proc = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 5_000 });
	const [buf, code] = await Promise.all([new Response(proc.stdout).arrayBuffer(), proc.exited]);
	return { code, out: new Uint8Array(buf) };
}

/** wl-copy forks a server that keeps serving the selection: never wait on its stdout. */
async function wlCopy(args: string[], data?: Uint8Array): Promise<number> {
	const proc = Bun.spawn(["wl-copy", ...args], {
		stdin: data ?? "ignore",
		stdout: "ignore",
		stderr: "ignore",
		timeout: 5_000,
	});
	return proc.exited;
}

/** Preferred order when the clipboard offers several types: keep the richest faithful copy. */
const MIME_PREFERENCE = [
	/^image\//,
	/^text\/uri-list$/,
	/^text\/html$/,
	/^text\/plain;charset=utf-8$/,
	/^text\/plain$/,
	/^UTF8_STRING$/,
	/./,
];

/** Real input path: `agent-desktop type|key … <address>` (background input via the omp-input Hyprland plugin), wl-clipboard for pastes. */
export function agentDesktopInput(clients: () => Promise<WindowInfo[]>): DesktopInput {
	return {
		clients,
		type: async (address, text) => {
			await runAgentDesktop(["type", text, address]);
		},
		key: async (address, chord) => {
			await runAgentDesktop(["key", chord, address]);
		},
		activeAddress: async () => {
			const { code, out } = await readStdout(["hyprctl", "-j", "activewindow"]);
			if (code !== 0) return null;
			try {
				const parsed: unknown = JSON.parse(new TextDecoder().decode(out));
				return parsed && typeof parsed === "object" && "address" in parsed && typeof parsed.address === "string"
					? parsed.address
					: null;
			} catch {
				return null;
			}
		},
		layouts: async () => {
			const { code, out } = await readStdout(["hyprctl", "-j", "devices"]);
			if (code !== 0) return ["us"];
			try {
				const parsed: unknown = JSON.parse(new TextDecoder().decode(out));
				if (!parsed || typeof parsed !== "object" || !("keyboards" in parsed) || !Array.isArray(parsed.keyboards))
					return ["us"];
				const keyboards = parsed.keyboards.filter(
					(k: unknown): k is { layout?: string; main?: boolean } => !!k && typeof k === "object",
				);
				const main = keyboards.find(k => k.main) ?? keyboards[0];
				return (main?.layout ?? "us")
					.split(",")
					.map(l => l.trim())
					.filter(Boolean);
			} catch {
				return ["us"];
			}
		},
		readClipboard: async () => {
			const types = await readStdout(["wl-paste", "--list-types"]);
			if (types.code !== 0) return null;
			const offered = new TextDecoder()
				.decode(types.out)
				.split("\n")
				.map(t => t.trim())
				.filter(Boolean);
			const mime = MIME_PREFERENCE.map(re => offered.find(t => re.test(t))).find(
				(t): t is string => t !== undefined,
			);
			if (!mime) return null;
			const data = await readStdout(["wl-paste", "--no-newline", "--type", mime]);
			return data.code === 0 ? { mime, data: data.out } : null;
		},
		writeClipboard: async text => {
			if ((await wlCopy(["--type", "text/plain;charset=utf-8"], new TextEncoder().encode(text))) !== 0) {
				throw new ComputerUseError("wl-copy failed");
			}
		},
		restoreClipboard: async snapshot => {
			if (!snapshot) {
				await wlCopy(["--clear"]);
				return;
			}
			await wlCopy(["--type", snapshot.mime], snapshot.data);
		},
	};
}
