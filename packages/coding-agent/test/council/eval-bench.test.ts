import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { measureLatency, quantileWithCi, runCouncilBench, wavSpeechOnsetMs } from "../../src/council/eval/bench";
import { CouncilIpcClient } from "../../src/council/eval/ipc-client";

/** 16 kHz mono PCM16: `silenceMs` of near-silence then a 440 Hz tone. */
function wav(silenceMs: number, toneMs: number): Uint8Array {
	const rate = 16_000;
	const samples = Math.round(((silenceMs + toneMs) * rate) / 1000);
	const buf = new ArrayBuffer(44 + samples * 2);
	const v = new DataView(buf);
	const tag = (o: number, s: string) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
	tag(0, "RIFF");
	v.setUint32(4, 36 + samples * 2, true);
	tag(8, "WAVE");
	tag(12, "fmt ");
	v.setUint32(16, 16, true);
	v.setUint16(20, 1, true);
	v.setUint16(22, 1, true);
	v.setUint32(24, rate, true);
	v.setUint32(28, rate * 2, true);
	v.setUint16(32, 2, true);
	v.setUint16(34, 16, true);
	tag(36, "data");
	v.setUint32(40, samples * 2, true);
	const silent = Math.round((silenceMs * rate) / 1000);
	for (let i = 0; i < samples; i++) {
		const s = i < silent ? (i % 7) - 3 : Math.round(12_000 * Math.sin((2 * Math.PI * 440 * i) / rate));
		v.setInt16(44 + i * 2, s, true);
	}
	return new Uint8Array(buf);
}

interface FakeDaemon {
	socketPath: string;
	stop(): void;
}

/** NDJSON JSON-RPC daemon double: chat replies after 40 ms; voice timing on the daemon clock. */
function fakeDaemon(dir: string, token: string): FakeDaemon {
	const socketPath = path.join(dir, "council.sock");
	let turn = 0;
	const server = Bun.listen<{ buf: string; authed: boolean }>({
		unix: socketPath,
		socket: {
			open(s) {
				s.data = { buf: "", authed: false };
			},
			data(s, chunk) {
				s.data.buf += chunk.toString();
				for (let nl = s.data.buf.indexOf("\n"); nl >= 0; nl = s.data.buf.indexOf("\n")) {
					const req = JSON.parse(s.data.buf.slice(0, nl));
					s.data.buf = s.data.buf.slice(nl + 1);
					const reply = (result: unknown) =>
						s.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`);
					const event = (e: unknown) =>
						s.write(
							`${JSON.stringify({ jsonrpc: "2.0", method: "council.event", params: { subscriptionId: "s1", event: e } })}\n`,
						);
					if (req.method === "council.hello") {
						if (req.params.token !== token) {
							s.write(
								`${JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32001, message: "unauthorized" } })}\n`,
							);
							continue;
						}
						s.data.authed = true;
						reply({ protocol: 1, install: "main", version: "test", live: true });
					} else if (!s.data.authed) {
						s.write(
							`${JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32001, message: "unauthorized" } })}\n`,
						);
					} else if (req.method === "council.events.subscribe") {
						reply({ subscriptionId: "s1" });
					} else if (req.method === "council.chat.send") {
						reply({ id: req.params.clientMessageId });
						event({
							topic: "chat",
							message: {
								id: `p-${req.id}`,
								chatId: req.params.chatId,
								author: { type: "persona", personaId: "anna" },
								at: "",
								text: "ok",
								status: "sent",
								reactions: {},
								aiGenerated: true,
							},
						});
					} else if (req.method === "council.bench.injectAudio") {
						const injectedAtMs = 1_000_000 + turn * 10_000;
						turn += 1;
						reply({ injectedAtMs });
						const callId = req.params.callId;
						const timing = (kind: string, atMs: number) =>
							event({ topic: "call", callId, state: "active", timing: { kind, atMs } });
						if (String(req.params.wavPath).includes("barge")) {
							timing("duck", injectedAtMs + 200 + 120);
							timing("stop", injectedAtMs + 200 + 450);
						} else if (String(req.params.wavPath).includes("verdict")) {
							timing("speech_end", injectedAtMs + 1500);
							timing("first_verdict_sentence", injectedAtMs + 1500 + 4000);
							timing("stop", injectedAtMs + 9000);
						} else {
							timing("speech_end", injectedAtMs + 1500);
							timing("first_audio", injectedAtMs + 1500 + 900 + (turn % 3) * 100);
							timing("stop", injectedAtMs + 6000);
						}
					}
				}
			},
		},
	});
	return { socketPath, stop: () => server.stop(true) };
}

describe("quantile CIs (exact order statistics) vs scipy", () => {
	it("matches the equal-tailed binomial ranks computed with scipy", () => {
		const n = 200;
		const samples = Array.from({ length: n }, (_, i) => n - i);
		const script = `
import json
from scipy.stats import binom
out = {}
for q in (0.5, 0.95):
    n = ${n}
    l = max(r for r in range(1, n + 1) if binom.cdf(r - 1, n, q) <= 0.025)
    u = min(r for r in range(1, n + 1) if 1 - binom.cdf(r - 1, n, q) <= 0.025)
    out[str(q)] = [l, u]
print(json.dumps(out))`;
		const proc = Bun.spawnSync(["python3", "-c", script]);
		expect(proc.exitCode).toBe(0);
		const ranks = JSON.parse(proc.stdout.toString()) as Record<string, [number, number]>;
		for (const q of [0.5, 0.95]) {
			const est = quantileWithCi(samples, q);
			expect([est.lower, est.upper]).toEqual(ranks[String(q)]);
		}
		expect(quantileWithCi([5, 1, 3], 0.95).upper).toBe(Number.POSITIVE_INFINITY);
	}, 60_000);
	it("detects speech onset in a WAV", () => {
		expect(wavSpeechOnsetMs(wav(200, 300))).toBe(200);
		expect(() => wavSpeechOnsetMs(wav(300, 0))).toThrow(/no speech onset/);
	});
});

describe("runCouncilBench through daemon IPC (NDJSON JSON-RPC)", () => {
	it("measures chat, voice and barge-in latency with quantiles and gates", async () => {
		using tmp = TempDir.createSync("@council-bench-");
		const daemon = fakeDaemon(tmp.path(), "tok");
		try {
			const conv = path.join(tmp.path(), "conv.wav");
			const verdict = path.join(tmp.path(), "verdict.wav");
			const barge = path.join(tmp.path(), "barge.wav");
			await Bun.write(conv, wav(100, 500));
			await Bun.write(verdict, wav(100, 500));
			await Bun.write(barge, wav(200, 500));
			const client = await CouncilIpcClient.connect(daemon.socketPath, "tok");
			const result = await measureLatency({
				client,
				chatId: "c1",
				callId: "call1",
				n: 30,
				conversationalWavs: [conv],
				verdictWavs: [verdict],
				bargeInWavs: [barge],
				timeoutMs: 2000,
			});
			client.close();
			const by = Object.fromEntries(result.summaries.map(s => [s.condition, s]));
			expect(by.chat_first_token.n).toBe(30);
			expect(by.chat_first_token.p50.value).toBeGreaterThan(0);
			expect(by.chat_first_token.failures).toBe(0);
			expect(by.voice_conversational.p50.value).toBe(1000);
			expect(by.voice_verdict.p95.value).toBe(4000);
			expect(by.barge_in_duck.p50.value).toBe(120);
			expect(by.barge_in_stop.p95.value).toBe(450);
			// n = 30 < 200: every gate fails on sample size even though the latencies are within bounds.
			expect(by.voice_conversational.gate?.pass).toBe(false);
		} finally {
			daemon.stop();
		}
	}, 60_000);

	it("CLI entry authenticates with the token file and returns non-zero when gates fail", async () => {
		using tmp = TempDir.createSync("@council-bench-cli-");
		const daemon = fakeDaemon(tmp.path(), "tok2");
		try {
			const tokenPath = path.join(tmp.path(), "ipc.token");
			await Bun.write(tokenPath, "tok2\n");
			const lines: string[] = [];
			const code = await runCouncilBench({
				install: "main",
				argv: ["--chat", "c1", "-n", "5"],
				socketPath: daemon.socketPath,
				tokenPath,
				reportDir: path.join(tmp.path(), "reports"),
				out: l => lines.push(l),
			});
			expect(code).toBe(1);
			expect(lines.join("\n")).toContain("| chat_first_token | 5 |");
			await Bun.write(tokenPath, "wrong\n");
			await expect(
				runCouncilBench({
					install: "main",
					argv: ["--chat", "c1", "-n", "1"],
					socketPath: daemon.socketPath,
					tokenPath,
					out: () => {},
				}),
			).rejects.toThrow(/unauthorized/);
		} finally {
			daemon.stop();
		}
	}, 60_000);
});
