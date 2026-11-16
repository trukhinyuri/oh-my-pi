/**
 * Region change detector (LocalVisionProbe, 31.10): 480×300 luma, 16×10 tiles,
 * mean-abs-diff threshold ≈2/255. A global dHash is blind to text edits (fired
 * on 0/60 live ticks vs 30/60 for tiles), so it is not used as the gate.
 * Debounce: a changed tile fires once it has been stable for 2 ticks, or after
 * 3 s of continuous change; tiles that change on almost every tick (clocks,
 * spinners, tok/s counters) are masked.
 */
import { lumaGrid, type Rect, type RgbFrame } from "./frame";

export const GRID_W = 480;
export const GRID_H = 300;
export const TILES_X = 16;
export const TILES_Y = 10;

export interface TileDetectorOptions {
	threshold?: number;
	stableTicks?: number;
	maxPendingMs?: number;
	/** Mask a tile that changed on at least `maskHits` of the last `maskWindow` ticks. */
	maskWindow?: number;
	maskHits?: number;
}

interface TileState {
	pendingSince: number | null;
	stable: number;
	history: number;
}

export class TileChangeDetector {
	readonly #threshold: number;
	readonly #stableTicks: number;
	readonly #maxPendingMs: number;
	readonly #maskWindow: number;
	readonly #maskHits: number;
	#prev: Float32Array | null = null;
	#tiles: TileState[] = [];

	constructor(opts: TileDetectorOptions = {}) {
		this.#threshold = opts.threshold ?? 2;
		this.#stableTicks = opts.stableTicks ?? 2;
		this.#maxPendingMs = opts.maxPendingMs ?? 3_000;
		this.#maskWindow = Math.min(30, opts.maskWindow ?? 20);
		this.#maskHits = opts.maskHits ?? 16;
		this.reset();
	}

	reset(): void {
		this.#prev = null;
		this.#tiles = Array.from({ length: TILES_X * TILES_Y }, () => ({ pendingSince: null, stable: 0, history: 0 }));
	}

	/** Per-tile mean absolute luma difference between two grids. */
	static tileDiffs(a: Float32Array, b: Float32Array): Float32Array {
		const tw = GRID_W / TILES_X;
		const th = GRID_H / TILES_Y;
		const out = new Float32Array(TILES_X * TILES_Y);
		for (let ty = 0; ty < TILES_Y; ty++) {
			for (let tx = 0; tx < TILES_X; tx++) {
				let sum = 0;
				for (let y = ty * th; y < (ty + 1) * th; y++) {
					const row = y * GRID_W;
					for (let x = tx * tw; x < (tx + 1) * tw; x++) sum += Math.abs(a[row + x] - b[row + x]);
				}
				out[ty * TILES_X + tx] = sum / (tw * th);
			}
		}
		return out;
	}

	/** Feed one frame; returns the frame-pixel rectangles whose change has settled (empty when nothing fired). */
	update(frame: RgbFrame, nowMs: number): Rect[] {
		const luma = lumaGrid(frame, GRID_W, GRID_H);
		const prev = this.#prev;
		this.#prev = luma;
		if (!prev) return [];
		const diffs = TileChangeDetector.tileDiffs(luma, prev);
		const fired: boolean[] = Array.from({ length: diffs.length }, () => false);
		const windowMask = (1 << this.#maskWindow) - 1;
		for (let i = 0; i < diffs.length; i++) {
			const t = this.#tiles[i];
			const changed = diffs[i] > this.#threshold;
			t.history = ((t.history << 1) | (changed ? 1 : 0)) & windowMask;
			if (popcount(t.history) >= this.#maskHits) {
				t.pendingSince = null;
				t.stable = 0;
				continue;
			}
			if (changed) {
				t.pendingSince ??= nowMs;
				t.stable = 0;
				if (nowMs - t.pendingSince >= this.#maxPendingMs) {
					fired[i] = true;
					t.pendingSince = nowMs;
				}
			} else if (t.pendingSince !== null) {
				t.stable++;
				if (t.stable >= this.#stableTicks) {
					fired[i] = true;
					t.pendingSince = null;
					t.stable = 0;
				}
			}
		}
		return regions(fired, frame.width, frame.height);
	}
}

function popcount(x: number): number {
	let n = 0;
	for (let v = x; v; v &= v - 1) n++;
	return n;
}

/** 4-connected components of fired tiles → bounding rectangles in frame pixels. */
function regions(fired: boolean[], width: number, height: number): Rect[] {
	const seen: boolean[] = Array.from({ length: fired.length }, () => false);
	const out: Rect[] = [];
	const tw = width / TILES_X;
	const th = height / TILES_Y;
	for (let start = 0; start < fired.length; start++) {
		if (!fired[start] || seen[start]) continue;
		let minX = TILES_X;
		let minY = TILES_Y;
		let maxX = -1;
		let maxY = -1;
		const stack = [start];
		seen[start] = true;
		while (stack.length) {
			const i = stack.pop()!;
			const x = i % TILES_X;
			const y = Math.floor(i / TILES_X);
			minX = Math.min(minX, x);
			maxX = Math.max(maxX, x);
			minY = Math.min(minY, y);
			maxY = Math.max(maxY, y);
			for (const [nx, ny] of [
				[x - 1, y],
				[x + 1, y],
				[x, y - 1],
				[x, y + 1],
			]) {
				if (nx < 0 || ny < 0 || nx >= TILES_X || ny >= TILES_Y) continue;
				const j = ny * TILES_X + nx;
				if (fired[j] && !seen[j]) {
					seen[j] = true;
					stack.push(j);
				}
			}
		}
		out.push({ x: minX * tw, y: minY * th, width: (maxX - minX + 1) * tw, height: (maxY - minY + 1) * th });
	}
	return out;
}
