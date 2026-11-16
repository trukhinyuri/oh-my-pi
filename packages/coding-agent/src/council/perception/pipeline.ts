/**
 * Screen perception (spec §6 as measured by LocalVisionProbe 31.10):
 * 1 Hz `grim -t ppm -` of the focused output → Hyprland `activewindow` →
 * window policy (sensitive windows are never captured or read) → triggers:
 * window/title switch (scene summary + exact text) or a settled changed region
 * (16×10 tile diff with debounce) → text stage (exact text first, then local
 * VLM, tesseract fallback) → deterministic secret scan BEFORE anything is
 * persisted, logged with content or shown to a model (I14: a hit drops the
 * frame text) → authorship split (A1) → `PerceptionEvent`s, which consumers
 * wrap as untrusted data (I13). `blind`/`paused` are checked before capture (I11).
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import type { SecretScanner } from "../contracts";
import type { ControlsStore } from "../daemon/controls";
import { appendJsonl } from "../daemon/jsonl";
import type { PerceptionEvent } from "../types";
import type { DesktopProbe, MonitorInfo, WindowInfo } from "./desktop";
import { cropFrame, downscale, parsePpm, type Rect, type RgbFrame } from "./frame";
import { classifyWindow, type WindowClassification } from "./policy";
import type { TextExtractor, TextSegment } from "./text-stage";
import { TileChangeDetector } from "./tiles";

export interface PerceivedBatch {
	events: PerceptionEvent[];
	classification: WindowClassification;
	window: WindowInfo;
	trigger: "window_switch" | "region_change";
}

export interface PrivacyLogEntry {
	at: string;
	source: "screen" | "mic";
	window?: string;
	category: string;
	redacted: boolean;
	secretHit: boolean;
	chars: number;
}

export interface ScreenPerceptionOptions {
	probe: DesktopProbe;
	/** Region reads: exact-text extractors first, then the local VLM/OCR. */
	regionExtractor: TextExtractor;
	/** Scene summary on window switch (local VLM). */
	sceneExtractor: TextExtractor;
	secrets: SecretScanner;
	controls: ControlsStore;
	/** Personas sharing perception; capture runs only while at least one of them is not blind. */
	personaIds: () => string[];
	privacyLog: string;
	/** Redacted perception text, retained per settings (default 30 days). */
	perceptionDir: string;
	onBatch: (batch: PerceivedBatch) => void;
	onIndicator: (screen: boolean) => void;
	intervalMs?: number;
	sceneMaxWidth?: number;
	now?: () => Date;
	detector?: TileChangeDetector;
	/** Speech has GPU priority: while true, no frame is taken and no VLM call is made this tick. */
	deferWhile?: () => boolean;
}

export class ScreenPerception {
	readonly #o: Required<Omit<ScreenPerceptionOptions, "now" | "detector" | "deferWhile">> & {
		now: () => Date;
		deferWhile?: () => boolean;
	};
	readonly #detector: TileChangeDetector;
	#timer: Timer | null = null;
	#busy = false;
	#lastWindowKey = "";
	#capturing = false;
	#abort = new AbortController();

	constructor(opts: ScreenPerceptionOptions) {
		this.#o = { intervalMs: 1_000, sceneMaxWidth: 1920, now: () => new Date(), ...opts };
		this.#detector = opts.detector ?? new TileChangeDetector();
	}

	start(): void {
		if (this.#timer) return;
		this.#abort = new AbortController();
		this.#timer = setInterval(() => void this.tick(), this.#o.intervalMs);
	}

	stop(): void {
		clearInterval(this.#timer ?? undefined);
		this.#timer = null;
		this.#abort.abort();
		this.#setIndicator(false);
		this.#detector.reset();
		this.#lastWindowKey = "";
	}

	#setIndicator(on: boolean): void {
		if (this.#capturing === on) return;
		this.#capturing = on;
		this.#o.onIndicator(on);
	}

	/** One perception step (the 1 Hz loop calls it; tests drive it directly). Overlapping ticks are skipped. */
	async tick(): Promise<PerceivedBatch[]> {
		if (this.#busy) return [];
		this.#busy = true;
		try {
			return await this.#tick();
		} catch (error) {
			logger.debug("council perception: tick failed", { error: String(error) });
			return [];
		} finally {
			this.#busy = false;
		}
	}

	async #tick(): Promise<PerceivedBatch[]> {
		const { controls, probe } = this.#o;
		const global = controls.effective();
		// I11: enforced before capture — no grim call, no frame in memory.
		if (global.blind || global.paused || !controls.anyAllows("blind", this.#o.personaIds())) {
			this.#setIndicator(false);
			this.#detector.reset();
			return [];
		}
		if (this.#o.deferWhile?.()) return [];
		if (await probe.locked()) {
			this.#setIndicator(false);
			return [];
		}
		const window = await probe.activeWindow();
		if (!window) return [];
		const classification = classifyWindow(window);
		const at = this.#o.now().toISOString();
		if (classification.category === "sensitive" || classification.category === "self") {
			if (classification.category === "sensitive") {
				await appendJsonl(this.#o.privacyLog, {
					at,
					source: "screen",
					window: window.class,
					category: classification.category,
					redacted: true,
					secretHit: false,
					chars: 0,
				} satisfies PrivacyLogEntry);
			}
			this.#detector.reset();
			this.#lastWindowKey = "";
			return [];
		}
		const monitors = await probe.monitors();
		const monitor = monitors.find(m => m.id === window.monitor) ?? monitors.find(m => m.focused);
		if (!monitor) return [];
		this.#setIndicator(true);
		const frame = parsePpm(await probe.captureOutput(monitor.name));
		const windowRect = windowInFrame(window, monitor, frame);
		const windowKey = `${window.address}\u0000${window.title}`;
		const signal = this.#abort.signal;
		const batches: PerceivedBatch[] = [];

		if (windowKey !== this.#lastWindowKey) {
			this.#lastWindowKey = windowKey;
			this.#detector.reset();
			this.#detector.update(frame, Date.now());
			const scene = await this.#o.sceneExtractor.extract({
				window,
				mode: "scene",
				frame: downscale(frame, this.#o.sceneMaxWidth),
				signal,
			});
			const exact = await this.#o.regionExtractor.extract({
				window,
				mode: "region",
				frame: toLogical(cropFrame(frame, windowRect), monitor.scale),
				signal,
			});
			const segments = [...(scene?.segments ?? []), ...(exact?.segments ?? [])];
			const batch = await this.#emit(segments, window, classification, at, "window_switch");
			if (batch) batches.push(batch);
			return batches;
		}

		const regions = this.#detector
			.update(frame, Date.now())
			.map(r => intersect(r, windowRect))
			.filter((r): r is Rect => r !== null);
		for (const region of regions) {
			const read = await this.#o.regionExtractor.extract({
				window,
				mode: "region",
				frame: toLogical(cropFrame(frame, region), monitor.scale),
				signal,
			});
			const batch = await this.#emit(read?.segments ?? [], window, classification, at, "region_change");
			if (batch) batches.push(batch);
		}
		return batches;
	}

	async #emit(
		segments: TextSegment[],
		window: WindowInfo,
		classification: WindowClassification,
		at: string,
		trigger: PerceivedBatch["trigger"],
	): Promise<PerceivedBatch | null> {
		const events = scanToEvents(this.#o.secrets, segments, window, at);
		if (events.length === 0) return null;
		await appendJsonl(this.#o.privacyLog, {
			at,
			source: "screen",
			window: window.class,
			category: classification.category,
			redacted: events.some(e => e.redacted),
			secretHit: events.some(e => e.secretHit),
			chars: events.reduce((n, e) => n + e.text.length, 0),
		} satisfies PrivacyLogEntry);
		const file = path.join(this.#o.perceptionDir, `${at.slice(0, 10)}.jsonl`);
		for (const event of events) await appendJsonl(file, event);
		const batch: PerceivedBatch = { events, classification, window, trigger };
		this.#o.onBatch(batch);
		return batch;
	}
}

/**
 * I14 + A1: the whole extracted text is scanned first and any hit drops all of
 * it (the event keeps only the fact that a secret was on screen); otherwise one
 * event per authorship run, unknown authorship counted as Yuri's (excluded from V).
 */
export function scanToEvents(
	secrets: SecretScanner,
	segments: TextSegment[],
	window: Pick<WindowInfo, "class" | "title" | "pid">,
	at: string,
): PerceptionEvent[] {
	if (segments.length === 0) return [];
	const scan = secrets.scan(segments.map(s => s.text).join("\n"));
	const win = { class: window.class, title: window.title, pid: window.pid };
	if (scan.hit) {
		return [
			{
				id: crypto.randomUUID(),
				at,
				source: "screen",
				window: win,
				text: "",
				redacted: true,
				secretHit: true,
				authoredByYuri: false,
			},
		];
	}
	return segments
		.filter(s => s.text.trim())
		.map(s => ({
			id: crypto.randomUUID(),
			at,
			source: "screen" as const,
			window: win,
			text: s.text,
			redacted: false,
			secretHit: false,
			authoredByYuri: s.authoredBy !== "third_party",
		}));
}

function windowInFrame(window: WindowInfo, monitor: MonitorInfo, frame: RgbFrame): Rect {
	const sx = frame.width / Math.max(1, monitor.width / monitor.scale);
	const sy = frame.height / Math.max(1, monitor.height / monitor.scale);
	return {
		x: (window.at[0] - monitor.x) * sx,
		y: (window.at[1] - monitor.y) * sy,
		width: window.size[0] * sx,
		height: window.size[1] * sy,
	};
}

function intersect(a: Rect, b: Rect): Rect | null {
	const x = Math.max(a.x, b.x);
	const y = Math.max(a.y, b.y);
	const r = Math.min(a.x + a.width, b.x + b.width);
	const bottom = Math.min(a.y + a.height, b.y + b.height);
	return r - x >= 8 && bottom - y >= 8 ? { x, y, width: r - x, height: bottom - y } : null;
}

/** Crops go to the VLM at 1× logical px (measured CER 0 at 1×; physical px only cost encoder time). */
function toLogical(frame: RgbFrame, scale: number): RgbFrame {
	return scale > 1 ? downscale(frame, frame.width / scale) : frame;
}

/** Delete persisted perception text older than the retention (privacy dashboard + settings). */
export function prunePerception(dir: string, retentionDays: number | "forever", now = new Date()): number {
	if (retentionDays === "forever") return 0;
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return 0;
	}
	const cutoff = new Date(now.getTime() - retentionDays * 86_400_000).toISOString().slice(0, 10);
	let removed = 0;
	for (const name of names) {
		const m = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
		if (m && m[1] < cutoff) {
			fs.rmSync(path.join(dir, name), { force: true });
			removed++;
		}
	}
	return removed;
}
