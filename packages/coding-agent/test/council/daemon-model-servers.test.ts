import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ControlsStore } from "@oh-my-pi/pi-coding-agent/council/daemon/controls";
import {
	computeServerDemand,
	GIB,
	memFloorBytes,
	type ModelServerHost,
	ModelServerManager,
} from "@oh-my-pi/pi-coding-agent/council/daemon/model-servers";
import { QwenTtsEngine } from "@oh-my-pi/pi-coding-agent/council/voice/qwen-tts";
import { TtsEngineRegistry } from "@oh-my-pi/pi-coding-agent/council/voice/tts-engine";

function host(init: { mem: number; loading?: boolean; failStart?: boolean }) {
	const active = new Set<string>();
	const log: string[] = [];
	const h: ModelServerHost & { mem: number; loading: boolean; log: string[] } = {
		mem: init.mem,
		loading: init.loading ?? false,
		log,
		isActive: async unit => active.has(unit),
		start: async unit => {
			if (init.failStart) throw new Error("unit failed");
			active.add(unit);
			log.push(`start ${unit}`);
		},
		stop: async unit => {
			active.delete(unit);
			log.push(`stop ${unit}`);
		},
		memAvailableBytes: async () => h.mem,
		localLlmLoading: async () => h.loading,
	};
	return h;
}

const specs = [
	{ name: "vlm" as const, unit: "omp-council-vlm.service", idleStopMs: 5 * 60_000 },
	{ name: "tts" as const, unit: "omp-council-tts.service", idleStopMs: 15 * 60_000 },
];
const want = (vlm: boolean, tts: boolean) => ({
	vlm: { wanted: vlm, reason: vlm ? "screen capture is allowed" : "screen off" },
	tts: { wanted: tts, reason: tts ? "a call is active" : "no call" },
});

describe("demand-driven model servers (memory shared with omp-local-llm)", () => {
	it("starts only what is wanted, and only above the MemAvailable floor", async () => {
		const h = host({ mem: 40 * GIB });
		const m = new ModelServerManager({ specs, host: h, floorBytes: 12 * GIB, now: () => 0 });
		await m.reconcile(want(true, false));
		expect(h.log).toEqual(["start omp-council-vlm.service"]);
		h.mem = 8 * GIB;
		await m.reconcile(want(true, true));
		expect(h.log).toEqual(["start omp-council-vlm.service"]);
		expect(m.parkedReasons()).toEqual([
			"tts server parked: MemAvailable 8.0 GiB is below the 12 GiB floor (protects omp-local-llm)",
		]);
		expect(m.states().find(s => s.name === "vlm")?.running).toBe(true);
	});

	it("never starts while omp-local-llm is loading, and reports why", async () => {
		const h = host({ mem: 60 * GIB, loading: true });
		const m = new ModelServerManager({ specs, host: h, floorBytes: 12 * GIB });
		await m.reconcile(want(true, true));
		expect(h.log).toEqual([]);
		expect(m.parkedReasons()).toEqual([
			"vlm server parked: omp-local-llm is loading; retrying when it is up",
			"tts server parked: omp-local-llm is loading; retrying when it is up",
		]);
		h.loading = false;
		await m.reconcile(want(true, true));
		expect(h.log).toEqual(["start omp-council-vlm.service", "start omp-council-tts.service"]);
		expect(m.parkedReasons()).toEqual([]);
	});

	it("stops a server only after its idle period (VLM 5 min, TTS 15 min)", async () => {
		let now = 0;
		const h = host({ mem: 40 * GIB });
		const m = new ModelServerManager({ specs, host: h, floorBytes: 12 * GIB, now: () => now });
		await m.reconcile(want(true, true));
		now = 4 * 60_000;
		await m.reconcile(want(false, false));
		expect(h.log.filter(l => l.startsWith("stop"))).toEqual([]);
		now = 5 * 60_000;
		await m.reconcile(want(false, false));
		expect(h.log.filter(l => l.startsWith("stop"))).toEqual(["stop omp-council-vlm.service"]);
		now = 15 * 60_000;
		await m.reconcile(want(false, false));
		expect(h.log.filter(l => l.startsWith("stop"))).toEqual([
			"stop omp-council-vlm.service",
			"stop omp-council-tts.service",
		]);
		await m.reconcile(want(true, false));
		await m.stopAll();
		expect(h.log.at(-1)).toBe("stop omp-council-vlm.service");
	});

	it("a failing unit is parked with the error, not retried silently", async () => {
		const m = new ModelServerManager({ specs, host: host({ mem: 40 * GIB, failStart: true }), floorBytes: 12 * GIB });
		await m.reconcile(want(true, false));
		expect(m.parkedReasons()).toEqual(["vlm server parked: start failed: unit failed"]);
	});

	it("demand: VLM follows screen capture; TTS follows calls, or voice proactivity with audio on and live perception", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "council-demand-"));
		const controls = new ControlsStore(path.join(dir, "c.json")); // first run: mic and screen off
		const personas = [
			{ id: "vera", name: "Вера", proactivity: { level: "silent" as const, maxUnsolicitedPerHour: 2 } },
			{ id: "maks", name: "Макс", proactivity: { level: "normal" as const, maxUnsolicitedPerHour: 2 } },
		];
		const inputs = (live: boolean, activeCalls: number) => ({
			live,
			personas,
			effective: (id?: string) => controls.effective(id),
			anyAllows: (key: "mute" | "deaf" | "blind" | "dnd" | "paused", ids: string[]) => controls.anyAllows(key, ids),
			activeCalls,
		});
		expect(computeServerDemand(inputs(true, 0)).vlm.wanted).toBe(false);
		// First run captures nothing: a proactive voice persona has nothing to react to, so TTS is not kept resident.
		expect(computeServerDemand(inputs(true, 0)).tts.wanted).toBe(false);
		controls.set(undefined, { blind: false });
		expect(computeServerDemand(inputs(true, 0)).vlm.wanted).toBe(true);
		expect(computeServerDemand(inputs(true, 0)).tts).toEqual({ wanted: true, reason: "voice proactivity of Макс" });
		controls.set("maks", { deaf: true });
		expect(computeServerDemand(inputs(true, 0)).tts.wanted).toBe(false);
		expect(computeServerDemand(inputs(true, 1)).tts).toEqual({ wanted: true, reason: "a call is active" });
		expect(computeServerDemand(inputs(false, 1))).toEqual({
			vlm: { wanted: false, reason: "daemon is not live" },
			tts: { wanted: false, reason: "daemon is not live" },
		});
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it("a parked TTS server is skipped by the engine registry; the floor is configurable", () => {
		const reg = new TtsEngineRegistry();
		reg.register(
			new QwenTtsEngine({
				socketPath: "/nonexistent/omp-council-tts.sock",
				reference: async () => ({ audioPath: "/r.wav", text: "r" }),
			}),
		);
		expect(reg.resolve("qwen3-tts", "ru")).toBeNull();
		expect(memFloorBytes({ OMP_COUNCIL_MEM_FLOOR_GIB: "20" })).toBe(20 * GIB);
		expect(memFloorBytes({})).toBe(12 * GIB);
	});
});
