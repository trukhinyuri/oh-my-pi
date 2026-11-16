import { afterEach, describe, expect, test } from "bun:test";
import {
	OPUS_FRAME_SAMPLES,
	OPUS_SAMPLE_RATE,
	OpusDecoder,
	OpusEncoder,
	opusVersion,
} from "../../src/council/gateway/opus";
import { FRAME_MIC_OPUS } from "../../src/council/gateway/protocol";
import { type Harness, startHarness } from "./gateway-helpers";

function sine(frames: number, hz: number): Int16Array {
	const pcm = new Int16Array(frames * OPUS_FRAME_SAMPLES);
	for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(8000 * Math.sin((2 * Math.PI * hz * i) / OPUS_SAMPLE_RATE));
	return pcm;
}

/** Best normalized cross-correlation over a small lag window (Opus adds algorithmic delay). */
function bestCorrelation(a: Int16Array, b: Int16Array, maxLag: number): number {
	let best = 0;
	for (let lag = 0; lag <= maxLag; lag++) {
		let dot = 0;
		let na = 0;
		let nb = 0;
		for (let i = 0; i + lag < b.length && i < a.length; i++) {
			dot += a[i]! * b[i + lag]!;
			na += a[i]! * a[i]!;
			nb += b[i + lag]! * b[i + lag]!;
		}
		best = Math.max(best, dot / Math.sqrt(na * nb));
	}
	return best;
}

let h: Harness | undefined;
afterEach(async () => {
	await h?.stop();
	h = undefined;
});

describe("council gateway Opus", () => {
	test(`libopus loads and round-trips 48 kHz mono on ${process.platform}-${process.arch}`, () => {
		expect(opusVersion()).toMatch(/^libopus \d+\.\d+/);
		const encoder = new OpusEncoder();
		const decoder = new OpusDecoder();
		const input = sine(50, 440);
		const output = new Int16Array(input.length);
		let offset = 0;
		for (let f = 0; f < 50; f++) {
			const packet = encoder.encode(input.subarray(f * OPUS_FRAME_SAMPLES, (f + 1) * OPUS_FRAME_SAMPLES));
			expect(packet.length).toBeGreaterThan(0);
			expect(packet.length).toBeLessThan(400);
			const pcm = decoder.decode(packet);
			expect(pcm.length).toBe(OPUS_FRAME_SAMPLES);
			output.set(pcm, offset);
			offset += pcm.length;
		}
		encoder.close();
		decoder.close();
		// Skip the first 5 frames (encoder warm-up) and allow up to 10 ms of codec delay.
		const corr = bestCorrelation(
			input.subarray(5 * OPUS_FRAME_SAMPLES),
			output.subarray(5 * OPUS_FRAME_SAMPLES),
			480,
		);
		expect(corr).toBeGreaterThan(0.9);
	});

	test("phone mic Opus reaches the daemon as PCM and persona PCM returns as Opus", async () => {
		h = await startHarness();
		const { device, auth } = await h.pair();
		const speaker = Promise.withResolvers<Uint8Array>();
		const session = await h.connect(device, auth, { onSpeakerOpus: packet => speaker.resolve(packet) });
		await session.request({ t: "call_audio_open", callId: "call-1" } as never);
		const encoder = new OpusEncoder();
		await session.sendMicOpus(encoder.encode(sine(1, 300)));
		encoder.close();
		// Persona audio from the daemon (any length) is re-chunked into 20 ms Opus packets for the phone.
		h.backend.speaker!(sine(1, 500));
		const packet = await speaker.promise;
		const decoder = new OpusDecoder();
		expect(decoder.decode(packet).length).toBe(OPUS_FRAME_SAMPLES);
		decoder.close();
		// The mic frame was processed in order before the speaker frame arrived back only if the server is alive.
		await session.request({ t: "call_audio_close" } as never);
		expect(h.backend.mic).toHaveLength(1);
		expect(h.backend.mic[0]!.length).toBe(OPUS_FRAME_SAMPLES);
		expect(FRAME_MIC_OPUS).toBe(2);
		session.close();
	});
});
