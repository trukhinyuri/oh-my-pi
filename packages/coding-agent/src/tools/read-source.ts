import * as path from "node:path";
import type { ClientBridge } from "../session/client-bridge";
import type { ToolSession } from "../sdk";
import { parseHeifImageMimeType, parseImageMetadata } from "@oh-my-pi/pi-utils";
import { ToolError } from "@oh-my-pi/pi-tui/tools/tool-errors";

/** An advertised text reader is authoritative, not an optional fallback. */
export function getReadTextFileBridge(session: ToolSession): ClientBridge | undefined {
	const bridge = session.getClientBridge?.();
	if (!bridge?.capabilities.readTextFile) return undefined;
	if (typeof bridge.readTextFile !== "function") {
		throw new ToolError(
			"Client advertises readTextFile but provides no readTextFile method; local fallback is not permitted.",
		);
	}
	return bridge;
}

export function routeReadThroughBridge(
	session: ToolSession,
	absolutePath: string,
	options?: { line?: number; limit?: number },
): Promise<string> | undefined {
	const bridge = getReadTextFileBridge(session);
	if (!bridge) return undefined;
	return Promise.resolve(bridge.readTextFile!({ path: absolutePath, ...options })).then(content => {
		if (typeof content !== "string") {
			throw new ToolError("Client readTextFile returned a non-string response; local fallback is not permitted.");
		}
		return content;
	});
}

/** Full text acquired once from its owner. Passing this to a renderer never reopens the path. */
export interface ReadTextSource {
	readonly text: string;
}

export async function readTextSource(session: ToolSession, absolutePath: string): Promise<ReadTextSource> {
	const fromClient = routeReadThroughBridge(session, absolutePath);
	return { text: fromClient === undefined ? await Bun.file(absolutePath).text() : await fromClient };
}

/** ACP v1 supplies text, not a byte-read capability or permission to reopen disk. */
export function rejectClientBinaryRead(): never {
	throw new ToolError(
		"This read requires local binary bytes; ACP readTextFile supplies text only. No local fallback was attempted. Use a client-provided binary tool or a separately authorized local read session.",
	);
}

/** Raster formats the local reader routes as images; their client text is never the file's bytes. */
const RASTER_IMAGE_EXTENSIONS: Record<string, true> = {
	".png": true,
	".jpg": true,
	".jpeg": true,
	".gif": true,
	".webp": true,
	".heic": true,
	".heif": true,
	".avif": true,
};
const CLIENT_RASTER_SNIFF_CHARS = 8192;
/**
 * Raster magic after a lossy UTF-8 decode: each high signature byte became U+FFFD
 * (PNG 0x89, JPEG FF D8 FF), and multi-byte length fields shrink to 1–4 code units.
 */
const LOSSY_RASTER_SIGNATURE =
	/^(?:\uFFFDPNG\r\n\x1a\n|\uFFFD{3}|GIF8[79]a|RIFF[\s\S]{1,4}WEBP|[\s\S]{4}ftyp(?:hei[cxms]|hev[cx]|avi[fs]|m[is]f1))/;
/** WHATWG `latin1` is windows-1252: these code points stand for bytes 0x80–0x9F. */
const WINDOWS_1252_BYTES = new Map<number, number>([
	[0x20ac, 0x80],
	[0x201a, 0x82],
	[0x0192, 0x83],
	[0x201e, 0x84],
	[0x2026, 0x85],
	[0x2020, 0x86],
	[0x2021, 0x87],
	[0x02c6, 0x88],
	[0x2030, 0x89],
	[0x0160, 0x8a],
	[0x2039, 0x8b],
	[0x0152, 0x8c],
	[0x017d, 0x8e],
	[0x2018, 0x91],
	[0x2019, 0x92],
	[0x201c, 0x93],
	[0x201d, 0x94],
	[0x2022, 0x95],
	[0x2013, 0x96],
	[0x2014, 0x97],
	[0x02dc, 0x98],
	[0x2122, 0x99],
	[0x0161, 0x9a],
	[0x203a, 0x9b],
	[0x0153, 0x9c],
	[0x017e, 0x9e],
	[0x0178, 0x9f],
]);

/** Bytes of a Latin-1 / windows-1252 decode, up to the first code unit no single byte decodes to. */
function singleByteHeader(head: string): Buffer {
	const bytes = Buffer.allocUnsafe(head.length);
	let length = 0;
	for (; length < head.length; length++) {
		const code = head.charCodeAt(length);
		const byte = code < 0x100 ? code : WINDOWS_1252_BYTES.get(code);
		if (byte === undefined) break;
		bytes[length] = byte;
	}
	return bytes.subarray(0, length);
}

/**
 * Whether client text is a decoded raster image. Re-encoding it as UTF-8 cannot restore the
 * magic bytes, so this recognizes the signature as UTF-8 (replacement characters), Latin-1 or
 * windows-1252 decoders leave it. A raster file name decides only together with decode damage
 * (U+FFFD or NUL), so valid editor text under a misleading extension still reads as text.
 */
export function isClientRasterText(text: string, ...paths: string[]): boolean {
	const head = text.slice(0, CLIENT_RASTER_SNIFF_CHARS);
	if (LOSSY_RASTER_SIGNATURE.test(head)) return true;
	for (const header of [singleByteHeader(head), Buffer.from(head, "utf-8")]) {
		if (parseImageMetadata(header) || parseHeifImageMimeType(header)) return true;
	}
	return (
		/[\uFFFD\x00]/.test(head) &&
		paths.some(file => RASTER_IMAGE_EXTENSIONS[path.extname(file).toLowerCase()] === true)
	);
}
