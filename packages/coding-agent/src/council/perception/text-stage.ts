/**
 * Pluggable text stage of perception (spec §6): AT-SPI text where the app
 * exposes it, otherwise a local OCR/VLM extractor (the engine chosen by the
 * LocalVisionProbe registers through `TextExtractor`). Every segment carries
 * authorship (A1) so Yuri-authored and unknown text never reaches V.
 */
import type { Authorship } from "../types";
import type { WindowInfo } from "./desktop";
import type { RgbFrame } from "./frame";

export interface TextSegment {
	text: string;
	authoredBy: Authorship;
}

export interface ExtractedText {
	engine: string;
	segments: TextSegment[];
}

export interface TextExtractorInput {
	window: WindowInfo;
	/** `region`: a changed area at 1× logical px, transcribe it; `scene`: whole output ≤1920 wide, summarise it. */
	mode: "region" | "scene";
	/** Image for model-based extractors; null for structure-based ones. */
	frame: RgbFrame | null;
	signal: AbortSignal;
}

export interface TextExtractor {
	readonly id: string;
	/** Model engines must be local (I14); `local` is asserted at registration. */
	readonly local: true;
	extract(input: TextExtractorInput): Promise<ExtractedText | null>;
}

const TERMINAL_CLASSES =
	/^(kitty|foot|alacritty|com\.mitchellh\.ghostty|ghostty|org\.wezfurlong\.wezterm|wezterm|xterm|konsole|gnome-terminal.*)$/i;
/** Shell / REPL / agent-TUI input prompts: the rest of such a line was typed by Yuri. */
const PROMPT_LINE = /^\s*(?:[^\s]*[$#%❯›»>λ]\s|>>>\s|\.\.\.\s|In \[\d+\]:\s|❯|›\s)/u;

export function isTerminalClass(cls: string): boolean {
	return TERMINAL_CLASSES.test(cls);
}

/**
 * A1 authorship for OCR'd/plain text: terminal prompt lines (and the composer
 * line of an agent TUI) are Yuri's; every other line of a terminal is program
 * output (third party); for non-terminal windows OCR cannot tell who wrote a
 * line, so it is `unknown` (excluded from V by default).
 */
export function segmentByAuthorship(text: string, windowClass: string, usernames: string[] = []): TextSegment[] {
	const terminal = isTerminalClass(windowClass);
	const out: TextSegment[] = [];
	const own = usernames.filter(Boolean).map(u => u.toLowerCase());
	for (const line of text.split(/\r?\n/)) {
		if (!line.trim()) continue;
		let authoredBy: Authorship;
		if (terminal) authoredBy = PROMPT_LINE.test(line) ? "yuri" : "third_party";
		else if (own.some(u => line.toLowerCase().startsWith(`${u}:`) || line.toLowerCase().startsWith(`${u} `))) {
			authoredBy = "yuri";
		} else authoredBy = "unknown";
		const last = out[out.length - 1];
		if (last && last.authoredBy === authoredBy) last.text += `\n${line}`;
		else out.push({ text: line, authoredBy });
	}
	return out;
}

interface AxNode {
	role?: string;
	name?: string;
	text?: string;
	value?: string;
	states?: string[];
	children?: AxNode[];
}

const EDITABLE_ROLES = /^(entry|text|password text|editbar|terminal|document text|paragraph)$/i;

/** Walk an AT-SPI tree: focused editable nodes are Yuri's composer (A1), static text is third party. */
export function segmentsFromAx(root: AxNode): TextSegment[] {
	const out: TextSegment[] = [];
	const walk = (node: AxNode, insideFocusedEditable: boolean): void => {
		const states = node.states ?? [];
		if (/password/i.test(node.role ?? "")) return; // never read password fields
		const editable = EDITABLE_ROLES.test(node.role ?? "") && states.includes("editable");
		const focused = insideFocusedEditable || (editable && states.includes("focused"));
		const content = [node.text, node.value].find(v => typeof v === "string" && v.trim()) ?? "";
		if (content.trim())
			out.push({ text: content.trim(), authoredBy: focused ? "yuri" : editable ? "unknown" : "third_party" });
		else if (node.name?.trim() && !node.children?.length) {
			out.push({ text: node.name.trim(), authoredBy: focused ? "yuri" : "third_party" });
		}
		for (const child of node.children ?? []) walk(child, focused);
	};
	walk(root, false);
	return out;
}

/** AT-SPI text via `agent-desktop --json ax <window>` (works for GTK/Qt apps; Chrome/Electron/kitty expose none). */
export class AtspiExtractor implements TextExtractor {
	readonly id = "atspi";
	readonly local = true as const;
	readonly #bin: string;

	constructor(bin = "agent-desktop") {
		this.#bin = bin;
	}

	async extract({ window, signal }: TextExtractorInput): Promise<ExtractedText | null> {
		const proc = Bun.spawn([this.#bin, "--json", "ax", window.address, "40"], {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "ignore",
			timeout: 4_000,
			signal,
		});
		const [raw, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
		if (code !== 0) return null;
		let parsed: { apps?: AxNode[] };
		try {
			parsed = JSON.parse(raw) as { apps?: AxNode[] };
		} catch {
			return null;
		}
		const segments = (parsed.apps ?? []).flatMap(app => segmentsFromAx(app));
		return segments.length ? { engine: this.id, segments } : null;
	}
}

/** First extractor that yields text wins (AT-SPI first, then the OCR/VLM engine). */
export class ChainExtractor implements TextExtractor {
	readonly id: string;
	readonly local = true as const;
	readonly #stages: TextExtractor[];

	constructor(stages: TextExtractor[]) {
		this.#stages = stages;
		this.id = stages.map(s => s.id).join("+");
	}

	async extract(input: TextExtractorInput): Promise<ExtractedText | null> {
		for (const stage of this.#stages) {
			input.signal.throwIfAborted();
			const result = await stage.extract(input);
			if (result?.segments.length) return result;
		}
		return null;
	}
}
