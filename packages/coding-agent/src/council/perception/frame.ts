/**
 * Screen frames: binary PPM (P6) from `grim -t ppm -` at physical resolution,
 * a 480×300 luma grid for the tile change detector, crops/downscales for the
 * VLM and a minimal PNG encoder for its `image_url` payload.
 */
import * as zlib from "node:zlib";

export interface RgbFrame {
	width: number;
	height: number;
	/** Packed RGB, 3 bytes per pixel, row-major. */
	rgb: Uint8Array;
}

/** Parse a binary P6 PPM with maxval 255 (what grim emits). */
export function parsePpm(data: Uint8Array): RgbFrame {
	let pos = 0;
	const isSpace = (b: number) => b === 0x20 || b === 0x0a || b === 0x0d || b === 0x09;
	const token = (): string => {
		for (;;) {
			while (pos < data.length && isSpace(data[pos])) pos++;
			if (data[pos] !== 0x23) break;
			while (pos < data.length && data[pos] !== 0x0a) pos++;
		}
		const start = pos;
		while (pos < data.length && !isSpace(data[pos])) pos++;
		return new TextDecoder().decode(data.subarray(start, pos));
	};
	if (token() !== "P6") throw new Error("not a binary PPM (P6)");
	const width = Number(token());
	const height = Number(token());
	const maxval = Number(token());
	if (!(width > 0 && height > 0) || maxval !== 255) throw new Error("unsupported PPM header");
	pos++; // the single whitespace byte after maxval
	const size = width * height * 3;
	if (data.length - pos < size) throw new Error("truncated PPM");
	return { width, height, rgb: data.subarray(pos, pos + size) };
}

/** Area-sampled Rec. 601 luma grid (0–255), e.g. 480×300 for change detection. */
export function lumaGrid(frame: RgbFrame, outW: number, outH: number): Float32Array {
	const out = new Float32Array(outW * outH);
	for (let oy = 0; oy < outH; oy++) {
		const y0 = Math.floor((oy * frame.height) / outH);
		const y1 = Math.max(y0 + 1, Math.floor(((oy + 1) * frame.height) / outH));
		const sy = Math.max(1, Math.floor((y1 - y0) / 4));
		for (let ox = 0; ox < outW; ox++) {
			const x0 = Math.floor((ox * frame.width) / outW);
			const x1 = Math.max(x0 + 1, Math.floor(((ox + 1) * frame.width) / outW));
			const sx = Math.max(1, Math.floor((x1 - x0) / 4));
			let sum = 0;
			let n = 0;
			for (let y = y0; y < y1; y += sy) {
				for (let x = x0; x < x1; x += sx) {
					const i = (y * frame.width + x) * 3;
					sum += 0.299 * frame.rgb[i] + 0.587 * frame.rgb[i + 1] + 0.114 * frame.rgb[i + 2];
					n++;
				}
			}
			out[oy * outW + ox] = sum / n;
		}
	}
	return out;
}

export interface Rect {
	x: number;
	y: number;
	width: number;
	height: number;
}

/** Crop a frame to a rectangle (clamped to the frame). */
export function cropFrame(frame: RgbFrame, r: Rect): RgbFrame {
	const cx = Math.max(0, Math.min(frame.width, Math.round(r.x)));
	const cy = Math.max(0, Math.min(frame.height, Math.round(r.y)));
	const cw = Math.max(0, Math.min(frame.width - cx, Math.round(r.width)));
	const ch = Math.max(0, Math.min(frame.height - cy, Math.round(r.height)));
	const rgb = new Uint8Array(cw * ch * 3);
	for (let row = 0; row < ch; row++) {
		const src = ((cy + row) * frame.width + cx) * 3;
		rgb.set(frame.rgb.subarray(src, src + cw * 3), row * cw * 3);
	}
	return { width: cw, height: ch, rgb };
}

/** Box-filter downscale by an integer-free factor (≤ 1); returns the input when no shrink is needed. */
export function downscale(frame: RgbFrame, maxWidth: number): RgbFrame {
	if (frame.width <= maxWidth) return frame;
	const outW = Math.max(1, Math.round(maxWidth));
	const outH = Math.max(1, Math.round((frame.height * outW) / frame.width));
	const rgb = new Uint8Array(outW * outH * 3);
	for (let oy = 0; oy < outH; oy++) {
		const y0 = Math.floor((oy * frame.height) / outH);
		const y1 = Math.max(y0 + 1, Math.floor(((oy + 1) * frame.height) / outH));
		for (let ox = 0; ox < outW; ox++) {
			const x0 = Math.floor((ox * frame.width) / outW);
			const x1 = Math.max(x0 + 1, Math.floor(((ox + 1) * frame.width) / outW));
			let r = 0;
			let g = 0;
			let b = 0;
			let n = 0;
			for (let y = y0; y < y1; y++) {
				for (let x = x0; x < x1; x++) {
					const i = (y * frame.width + x) * 3;
					r += frame.rgb[i];
					g += frame.rgb[i + 1];
					b += frame.rgb[i + 2];
					n++;
				}
			}
			const o = (oy * outW + ox) * 3;
			rgb[o] = r / n;
			rgb[o + 1] = g / n;
			rgb[o + 2] = b / n;
		}
	}
	return { width: outW, height: outH, rgb };
}

/** Serialize back to binary PPM (tesseract/leptonica reads it from stdin). */
export function encodePpm(frame: RgbFrame): Uint8Array {
	const header = new TextEncoder().encode(`P6\n${frame.width} ${frame.height}\n255\n`);
	const out = new Uint8Array(header.length + frame.rgb.length);
	out.set(header);
	out.set(frame.rgb, header.length);
	return out;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
	const out = new Uint8Array(12 + data.length);
	const view = new DataView(out.buffer);
	view.setUint32(0, data.length);
	out.set(new TextEncoder().encode(type), 4);
	out.set(data, 8);
	view.setUint32(8 + data.length, Bun.hash.crc32(out.subarray(4, 8 + data.length)) >>> 0);
	return out;
}

/** Minimal truecolour PNG (filter 0 per row, zlib level 3): fast enough for crops sent to the VLM. */
export function encodePng(frame: RgbFrame): Uint8Array {
	const stride = frame.width * 3;
	const raw = new Uint8Array((stride + 1) * frame.height);
	for (let y = 0; y < frame.height; y++)
		raw.set(frame.rgb.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
	const ihdr = new Uint8Array(13);
	const v = new DataView(ihdr.buffer);
	v.setUint32(0, frame.width);
	v.setUint32(4, frame.height);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 2; // truecolour
	const parts = [
		Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		pngChunk("IHDR", ihdr),
		pngChunk("IDAT", new Uint8Array(zlib.deflateSync(raw, { level: 3 }))),
		pngChunk("IEND", new Uint8Array(0)),
	];
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let off = 0;
	for (const p of parts) {
		out.set(p, off);
		off += p.length;
	}
	return out;
}
