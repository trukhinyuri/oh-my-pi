/**
 * Opus for phone calls: a bun:ffi binding to the system libopus (Xiph reference implementation, BSD-3-Clause,
 * `opus` package on Arch; verified on linux-arm64). The PWA side uses WebCodecs AudioEncoder/AudioDecoder with
 * raw Opus packets, 48 kHz mono, 20 ms frames.
 */
import { dlopen, FFIType, type Library, type Pointer } from "bun:ffi";

export const OPUS_SAMPLE_RATE = 48_000;
export const OPUS_FRAME_SAMPLES = 960; // 20 ms at 48 kHz
const OPUS_APPLICATION_VOIP = 2048;
const OPUS_SET_BITRATE_REQUEST = 4002;
/** Largest decoded frame (120 ms). */
const MAX_DECODED_SAMPLES = 5760;
const MAX_PACKET_BYTES = 4000;

const SYMBOLS = {
	opus_get_version_string: { args: [], returns: FFIType.cstring },
	opus_strerror: { args: [FFIType.i32], returns: FFIType.cstring },
	opus_encoder_create: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.ptr },
	opus_encoder_ctl: { args: [FFIType.ptr, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
	opus_encode: { args: [FFIType.ptr, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
	opus_encoder_destroy: { args: [FFIType.ptr], returns: FFIType.void },
	opus_decoder_create: { args: [FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.ptr },
	opus_decode: {
		args: [FFIType.ptr, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.i32],
		returns: FFIType.i32,
	},
	opus_decoder_destroy: { args: [FFIType.ptr], returns: FFIType.void },
} as const;

type OpusLib = Library<typeof SYMBOLS>["symbols"];

let lib: OpusLib | undefined;

function opus(): OpusLib {
	if (lib) return lib;
	const errors: string[] = [];
	for (const name of ["libopus.so.0", "libopus.so", "libopus.0.dylib", "libopus.dylib"]) {
		try {
			lib = dlopen(name, SYMBOLS).symbols;
			return lib;
		} catch (error) {
			errors.push(`${name}: ${(error as Error).message}`);
		}
	}
	throw new Error(`libopus not found (install the system "opus" package): ${errors.join("; ")}`);
}

/** Version string of the loaded libopus, e.g. "libopus 1.6.1". Throws when libopus is unavailable. */
export function opusVersion(): string {
	return String(opus().opus_get_version_string());
}

function check(code: number, what: string): number {
	if (code < 0) throw new Error(`${what}: ${String(opus().opus_strerror(code))}`);
	return code;
}

/** FFI pointer returns are typed `Pointer | bigint | null`; libopus handles are always plain pointers or null. */
function handleOf(value: Pointer | bigint | null, what: string): Pointer {
	if (value === null || typeof value === "bigint" || !value) throw new Error(`${what} returned no handle`);
	return value;
}

export class OpusEncoder {
	#handle: Pointer | null;
	readonly #out = new Uint8Array(MAX_PACKET_BYTES);

	constructor(bitrate = 24_000) {
		const err = new Int32Array(1);
		const handle = opus().opus_encoder_create(OPUS_SAMPLE_RATE, 1, OPUS_APPLICATION_VOIP, err);
		check(err[0]!, "opus_encoder_create");
		this.#handle = handleOf(handle, "opus_encoder_create");
		check(opus().opus_encoder_ctl(this.#handle, OPUS_SET_BITRATE_REQUEST, bitrate), "OPUS_SET_BITRATE");
	}

	/** Encodes exactly one 20 ms frame (960 samples) into a raw Opus packet. */
	encode(pcm: Int16Array): Uint8Array {
		if (!this.#handle) throw new Error("encoder closed");
		if (pcm.length !== OPUS_FRAME_SAMPLES)
			throw new Error(`expected ${OPUS_FRAME_SAMPLES} samples, got ${pcm.length}`);
		const n = check(
			opus().opus_encode(this.#handle, pcm, OPUS_FRAME_SAMPLES, this.#out, this.#out.length),
			"opus_encode",
		);
		return this.#out.slice(0, n);
	}

	close(): void {
		if (this.#handle) opus().opus_encoder_destroy(this.#handle);
		this.#handle = null;
	}
}

export class OpusDecoder {
	#handle: Pointer | null;
	readonly #out = new Int16Array(MAX_DECODED_SAMPLES);

	constructor() {
		const err = new Int32Array(1);
		const handle = opus().opus_decoder_create(OPUS_SAMPLE_RATE, 1, err);
		check(err[0]!, "opus_decoder_create");
		this.#handle = handleOf(handle, "opus_decoder_create");
	}

	/** Decodes one raw Opus packet to 48 kHz mono PCM. */
	decode(packet: Uint8Array): Int16Array {
		if (!this.#handle) throw new Error("decoder closed");
		if (packet.length === 0 || packet.length > MAX_PACKET_BYTES) throw new Error("invalid Opus packet size");
		const n = check(
			opus().opus_decode(this.#handle, packet, packet.length, this.#out, MAX_DECODED_SAMPLES, 0),
			"opus_decode",
		);
		return this.#out.slice(0, n);
	}

	close(): void {
		if (this.#handle) opus().opus_decoder_destroy(this.#handle);
		this.#handle = null;
	}
}

/** Re-chunks arbitrary-length PCM into 20 ms frames for the encoder. */
export class FrameChunker {
	readonly #frame = new Int16Array(OPUS_FRAME_SAMPLES);
	#fill = 0;

	push(pcm: Int16Array, onFrame: (frame: Int16Array) => void): void {
		let offset = 0;
		while (offset < pcm.length) {
			const take = Math.min(OPUS_FRAME_SAMPLES - this.#fill, pcm.length - offset);
			this.#frame.set(pcm.subarray(offset, offset + take), this.#fill);
			this.#fill += take;
			offset += take;
			if (this.#fill === OPUS_FRAME_SAMPLES) {
				onFrame(this.#frame);
				this.#fill = 0;
			}
		}
	}
}
