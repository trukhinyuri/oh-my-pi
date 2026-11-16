/**
 * `omp council bench` (spec §12, A10): latency through the daemon IPC, n ≥ 200 per condition, optionally under load.
 * - chat: `council.chat.send` → first persona `chat` event (client clock).
 * - voice: `council.bench.injectAudio` into a live call → daemon `timing` events (daemon clock):
 *   speech_end → first_audio (conversational) and speech_end → first_verdict_sentence (verdict-bearing).
 * - barge-in: audio injected while the persona speaks; onset = injectedAtMs + speech onset inside the WAV;
 *   duck and stop latencies from onset.
 * Quantiles carry exact distribution-free (binomial order-statistic) 95% intervals.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs } from "node:util";
import type { Subprocess } from "bun";
import type { CouncilEvent } from "../ipc-protocol";
import type { Install } from "../types";
import { CouncilIpcClient } from "./ipc-client";
import { binomCdf } from "./stats";

export interface QuantileEstimate {
	q: number;
	value: number;
	lower: number;
	upper: number;
}

/**
 * Exact equal-tailed CI for the q-quantile from order statistics. B = #samples below ξ_q ~ Bin(n, q);
 * X_(l) > ξ ⇔ B ≤ l−1, X_(u) < ξ ⇔ B ≥ u. Each tail ≤ alpha/2; infinite bound when n is too small for it.
 */
export function quantileWithCi(samples: number[], q: number, alpha = 0.05): QuantileEstimate {
	if (samples.length === 0) throw new RangeError("quantileWithCi: no samples");
	const s = [...samples].sort((a, b) => a - b);
	const n = s.length;
	const h = (n - 1) * q;
	const value = s[Math.floor(h)] + (h - Math.floor(h)) * (s[Math.ceil(h)] - s[Math.floor(h)]);
	let l = 1;
	while (l < n && binomCdf(l, n, q) <= alpha / 2) l += 1;
	let u = n;
	while (u > 1 && 1 - binomCdf(u - 2, n, q) <= alpha / 2) u -= 1;
	return {
		q,
		value,
		lower: binomCdf(l - 1, n, q) <= alpha / 2 ? s[l - 1] : Number.NEGATIVE_INFINITY,
		upper: 1 - binomCdf(u - 1, n, q) <= alpha / 2 ? s[u - 1] : Number.POSITIVE_INFINITY,
	};
}

export interface LatencySummary {
	condition: string;
	n: number;
	failures: number;
	p50: QuantileEstimate;
	p95: QuantileEstimate;
	gate?: { p50Max: number; p95Max: number; minN: number; pass: boolean };
}

export function summarize(
	condition: string,
	samples: number[],
	failures: number,
	gate?: { p50Max: number; p95Max: number; minN: number },
): LatencySummary {
	const p50 = quantileWithCi(samples, 0.5);
	const p95 = quantileWithCi(samples, 0.95);
	return {
		condition,
		n: samples.length,
		failures,
		p50,
		p95,
		gate: gate && {
			...gate,
			pass: samples.length >= gate.minN && p50.value <= gate.p50Max && p95.value <= gate.p95Max,
		},
	};
}

/** Release gates (A10 / §12), ms. Barge-in duck/stop gates are on p95 (both bounds use the same value). */
export const BENCH_GATES = {
	chat_first_token: { p50Max: 1000, p95Max: 2500, minN: 200 },
	voice_conversational: { p50Max: 1400, p95Max: 2200, minN: 200 },
	voice_verdict: { p50Max: 6000, p95Max: 15000, minN: 200 },
	barge_in_duck: { p50Max: 150, p95Max: 150, minN: 200 },
	barge_in_stop: { p50Max: 600, p95Max: 600, minN: 200 },
} as const;

/** Speech onset inside a PCM16 WAV: first 10 ms frame whose RMS exceeds max(4× the first-100 ms noise, 0.02 FS). */
export function wavSpeechOnsetMs(bytes: Uint8Array): number {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const tag = (o: number) => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
	if (tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("not a RIFF/WAVE file");
	let offset = 12;
	let channels = 0;
	let rate = 0;
	let bits = 0;
	let dataStart = -1;
	let dataLen = 0;
	while (offset + 8 <= bytes.length) {
		const id = tag(offset);
		const size = view.getUint32(offset + 4, true);
		if (id === "fmt ") {
			if (view.getUint16(offset + 8, true) !== 1) throw new Error("only PCM WAV is supported");
			channels = view.getUint16(offset + 10, true);
			rate = view.getUint32(offset + 12, true);
			bits = view.getUint16(offset + 22, true);
		} else if (id === "data") {
			dataStart = offset + 8;
			dataLen = Math.min(size, bytes.length - dataStart);
			break;
		}
		offset += 8 + size + (size % 2);
	}
	if (dataStart < 0 || bits !== 16 || channels < 1 || rate <= 0)
		throw new Error("WAV must be 16-bit PCM with a data chunk");
	const frame = Math.max(1, Math.round(rate / 100));
	const samples = Math.floor(dataLen / (2 * channels));
	const rms: number[] = [];
	for (let start = 0; start + frame <= samples; start += frame) {
		let acc = 0;
		for (let i = start; i < start + frame; i++) {
			const v = view.getInt16(dataStart + i * 2 * channels, true) / 32768;
			acc += v * v;
		}
		rms.push(Math.sqrt(acc / frame));
	}
	const noiseFrames = rms.slice(0, 10);
	const noise = noiseFrames.length ? noiseFrames.reduce((a, b) => a + b, 0) / noiseFrames.length : 0;
	const threshold = Math.max(4 * noise, 0.02);
	const idx = rms.findIndex(v => v > threshold);
	if (idx < 0) throw new Error("no speech onset found in WAV");
	return idx * 10;
}

export interface BenchOptions {
	client: CouncilIpcClient;
	/** Chat used for chat latency (created by the caller; a direct chat with the persona under test). */
	chatId?: string;
	/** Active call started from the GUI (call.start needs user presence). */
	callId?: string;
	n?: number;
	chatPrompts?: string[];
	conversationalWavs?: string[];
	verdictWavs?: string[];
	/** Utterances that interrupt the persona; must contain non-backchannel speech. */
	bargeInWavs?: string[];
	/** Load: extra concurrent chat traffic and/or an external command (e.g. GPU saturation), both run during the bench. */
	load?: { backgroundChatId?: string; concurrency?: number; command?: string[] };
	timeoutMs?: number;
	signal?: AbortSignal;
	log?: (line: string) => void;
}

export interface BenchResult {
	underLoad: boolean;
	startedAt: string;
	summaries: LatencySummary[];
	raw: Record<string, number[]>;
}

function isCall(event: CouncilEvent, callId: string, kind: string): boolean {
	return event.topic === "call" && event.callId === callId && event.timing?.kind === kind;
}

export async function measureLatency(opts: BenchOptions): Promise<BenchResult> {
	const n = opts.n ?? 200;
	const timeoutMs = opts.timeoutMs ?? 60_000;
	const log = opts.log ?? (() => {});
	const { client } = opts;
	const raw: Record<string, number[]> = {};
	const failures: Record<string, number> = {};
	const startedAt = new Date().toISOString();
	await client.call("council.events.subscribe", { topics: ["chat", "call"] });

	const stopLoad = new AbortController();
	const loadTasks: Promise<unknown>[] = [];
	let loadProc: Subprocess | undefined;
	if (opts.load?.command) loadProc = Bun.spawn(opts.load.command, { stdout: "ignore", stderr: "ignore" });
	if (opts.load?.backgroundChatId) {
		const chatId = opts.load.backgroundChatId;
		for (let w = 0; w < (opts.load.concurrency ?? 2); w++) {
			loadTasks.push(
				(async () => {
					let i = 0;
					while (!stopLoad.signal.aborted) {
						const clientMessageId = `bench-load-${w}-${i++}-${Date.now()}`;
						const reply = client.waitFor(
							e => e.topic === "chat" && e.message.chatId === chatId && e.message.author.type === "persona",
							timeoutMs,
							stopLoad.signal,
						);
						await client.call("council.chat.send", {
							chatId,
							text: "Расскажи подробно, как устроен Ceph CRUSH.",
							clientMessageId,
						});
						await reply.catch(() => undefined);
					}
				})(),
			);
		}
	}
	const record = (key: string, value: number | null) => {
		if (value === null || !Number.isFinite(value)) failures[key] = (failures[key] ?? 0) + 1;
		else (raw[key] ??= []).push(value);
	};

	try {
		if (opts.chatId) {
			const prompts = opts.chatPrompts?.length ? opts.chatPrompts : ["Привет, как дела?"];
			for (let i = 0; i < n; i++) {
				opts.signal?.throwIfAborted();
				const chatId = opts.chatId;
				const first = client.waitFor(
					e => e.topic === "chat" && e.message.chatId === chatId && e.message.author.type === "persona",
					timeoutMs,
					opts.signal,
				);
				const t0 = performance.timeOrigin + performance.now();
				await client.call("council.chat.send", {
					chatId,
					text: prompts[i % prompts.length],
					clientMessageId: `bench-chat-${startedAt}-${i}`,
				});
				record("chat_first_token", await first.then(r => r.receivedAtMs - t0).catch(() => null));
			}
		}
		if (opts.callId) {
			const callId = opts.callId;
			const voice = async (
				key: string,
				wavs: string[] | undefined,
				until: "first_audio" | "first_verdict_sentence",
			) => {
				if (!wavs?.length) return;
				for (let i = 0; i < n; i++) {
					opts.signal?.throwIfAborted();
					// Waiters are registered before the injection: the daemon may emit all timings in one burst.
					const end = client.waitFor(e => isCall(e, callId, "speech_end"), timeoutMs, opts.signal);
					const out = client.waitFor(e => isCall(e, callId, until), timeoutMs, opts.signal);
					const finished = client.waitFor(e => isCall(e, callId, "stop"), 30_000, opts.signal);
					await client.call("council.bench.injectAudio", { callId, wavPath: wavs[i % wavs.length] });
					const value = await Promise.all([end, out])
						.then(([a, b]) =>
							b.event.topic === "call" && a.event.topic === "call"
								? b.event.timing!.atMs - a.event.timing!.atMs
								: null,
						)
						.catch(() => null);
					record(key, value);
					// Let the persona finish before the next utterance.
					await finished.catch(() => undefined);
				}
			};
			await voice("voice_conversational", opts.conversationalWavs, "first_audio");
			await voice("voice_verdict", opts.verdictWavs, "first_verdict_sentence");
			if (opts.bargeInWavs?.length && opts.conversationalWavs?.length) {
				const onsets = new Map<string, number>();
				for (const wav of opts.bargeInWavs)
					onsets.set(wav, wavSpeechOnsetMs(new Uint8Array(await Bun.file(wav).arrayBuffer())));
				for (let i = 0; i < n; i++) {
					opts.signal?.throwIfAborted();
					const speaking = client.waitFor(e => isCall(e, callId, "first_audio"), timeoutMs, opts.signal);
					await client.call("council.bench.injectAudio", {
						callId,
						wavPath: opts.conversationalWavs[i % opts.conversationalWavs.length],
					});
					const ok = await speaking.then(() => true).catch(() => false);
					if (!ok) {
						record("barge_in_duck", null);
						record("barge_in_stop", null);
						continue;
					}
					const wav = opts.bargeInWavs[i % opts.bargeInWavs.length];
					const duck = client.waitFor(e => isCall(e, callId, "duck"), timeoutMs, opts.signal);
					const stop = client.waitFor(e => isCall(e, callId, "stop"), timeoutMs, opts.signal);
					const { injectedAtMs } = await client.call("council.bench.injectAudio", { callId, wavPath: wav });
					const onset = injectedAtMs + (onsets.get(wav) ?? 0);
					const at = (r: { event: CouncilEvent }) =>
						r.event.topic === "call" ? r.event.timing!.atMs - onset : null;
					record("barge_in_duck", await duck.then(at).catch(() => null));
					record("barge_in_stop", await stop.then(at).catch(() => null));
				}
			}
		}
	} finally {
		stopLoad.abort();
		await Promise.allSettled(loadTasks);
		loadProc?.kill();
	}

	const summaries: LatencySummary[] = [];
	for (const key of Object.keys(BENCH_GATES) as Array<keyof typeof BENCH_GATES>) {
		const samples = raw[key];
		if (!samples?.length) {
			if (failures[key]) log(`${key}: all ${failures[key]} runs failed`);
			continue;
		}
		summaries.push(summarize(key, samples, failures[key] ?? 0, BENCH_GATES[key]));
	}
	return { underLoad: Boolean(opts.load?.command || opts.load?.backgroundChatId), startedAt, summaries, raw };
}

export function renderBenchReport(result: BenchResult, install: string): string {
	const f = (x: number) => (Number.isFinite(x) ? x.toFixed(0) : "∞");
	const lines = [
		`# Council bench — ${install}, ${result.startedAt}`,
		"",
		`Under load: ${result.underLoad ? "yes" : "no"}. Quantile intervals: exact 95% order-statistic CIs.`,
		"",
		"| condition | n | failures | p50 ms [95% CI] | p95 ms [95% CI] | gate | result |",
		"|---|---|---|---|---|---|---|",
		...result.summaries.map(
			s =>
				`| ${s.condition} | ${s.n} | ${s.failures} | ${f(s.p50.value)} [${f(s.p50.lower)}, ${f(s.p50.upper)}] | ${f(s.p95.value)} [${f(s.p95.lower)}, ${f(s.p95.upper)}] | ${s.gate ? `p50 ≤ ${s.gate.p50Max}, p95 ≤ ${s.gate.p95Max}, n ≥ ${s.gate.minN}` : "—"} | ${s.gate ? (s.gate.pass ? "PASS" : "FAIL") : "—"} |`,
		),
	];
	return `${lines.join("\n")}\n`;
}

export interface BenchCliOptions {
	install: Install;
	argv: string[];
	/** Report directory (setting council.eval.reportDir); the Markdown report is written there when set. */
	reportDir?: string;
	/** Overrides for tests: socket and token locations default to the daemon's (spec §4, §6). */
	socketPath?: string;
	tokenPath?: string;
	out?: (line: string) => void;
}

/**
 * `omp council bench --chat <id> [--call <id>] [-n 200] [--prompt <text>]… [--wav-conv <f>]… [--wav-verdict <f>]…
 * [--wav-barge <f>]… [--load-chat <id>] [--load-concurrency <k>] [--load-cmd "<cmd>"]`. Exit 0 iff every measured
 * condition passes its gate.
 */
export async function runCouncilBench(opts: BenchCliOptions): Promise<number> {
	const { values } = parseArgs({
		args: opts.argv,
		options: {
			chat: { type: "string" },
			call: { type: "string" },
			n: { type: "string", short: "n" },
			prompt: { type: "string", multiple: true },
			"wav-conv": { type: "string", multiple: true },
			"wav-verdict": { type: "string", multiple: true },
			"wav-barge": { type: "string", multiple: true },
			"load-chat": { type: "string" },
			"load-concurrency": { type: "string" },
			"load-cmd": { type: "string" },
		},
	});
	if (!values.chat && !values.call) {
		process.stderr.write(
			"usage: omp council bench --chat <chatId> and/or --call <callId> (start the call in the GUI)\n",
		);
		return 64;
	}
	const n = values.n ? Number(values.n) : 200;
	if (!Number.isInteger(n) || n <= 0) throw new Error(`-n must be a positive integer, got ${values.n}`);
	const runtimeDir = process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? 0}`;
	const socketPath = opts.socketPath ?? path.join(runtimeDir, `omp-council-${opts.install}.sock`);
	const token = (
		await Bun.file(opts.tokenPath ?? path.join(os.homedir(), ".omp", "council", "ipc.token")).text()
	).trim();
	const client = await CouncilIpcClient.connect(socketPath, token);
	const out = opts.out ?? (line => process.stdout.write(`${line}\n`));
	try {
		const result = await measureLatency({
			client,
			chatId: values.chat,
			callId: values.call,
			n,
			chatPrompts: values.prompt,
			conversationalWavs: values["wav-conv"],
			verdictWavs: values["wav-verdict"],
			bargeInWavs: values["wav-barge"],
			load:
				values["load-chat"] || values["load-cmd"]
					? {
							backgroundChatId: values["load-chat"],
							concurrency: values["load-concurrency"] ? Number(values["load-concurrency"]) : undefined,
							command: values["load-cmd"] ? ["sh", "-c", values["load-cmd"]] : undefined,
						}
					: undefined,
			log: line => process.stderr.write(`council bench: ${line}\n`),
		});
		const report = renderBenchReport(result, opts.install);
		out(report);
		if (opts.reportDir) {
			const file = path.join(
				opts.reportDir,
				`bench-${result.startedAt.slice(0, 10)}-${opts.install}-${Date.now()}.md`,
			);
			await fs.mkdir(opts.reportDir, { recursive: true });
			await Bun.write(file, report);
			await Bun.write(file.replace(/\.md$/, ".json"), `${JSON.stringify(result)}\n`);
			out(file);
		}
		return result.summaries.length > 0 && result.summaries.every(s => s.gate?.pass !== false) ? 0 : 1;
	} finally {
		client.close();
	}
}
