/**
 * Demand-driven model servers (31.10 live finding): the council VLM (~5.5 GiB) and
 * TTS (0.6B + 1.7B) share the 120 GiB unified pool with omp-local's vLLM, whose
 * guard SIGKILLs it when MemAvailable runs low. So the live daemon starts a server
 * only while something needs it, only when MemAvailable is above a floor and
 * omp-local-llm is not loading, and stops it after an idle period. Every parked
 * server is reported with its reason.
 */
import * as fs from "node:fs";
import type { Controls, Persona } from "../types";

export type ModelServerName = "vlm" | "tts";

export interface ModelServerSpec {
	name: ModelServerName;
	unit: string;
	/** Stop this long after the last moment it was wanted. */
	idleStopMs: number;
}

export interface Demand {
	wanted: boolean;
	/** Why it is wanted (or why not), shown in status. */
	reason: string;
}

export interface ModelServerHost {
	isActive(unit: string): Promise<boolean>;
	start(unit: string): Promise<void>;
	stop(unit: string): Promise<void>;
	memAvailableBytes(): Promise<number>;
	/** omp-local-llm is starting or loading weights (never compete with it for memory then). */
	localLlmLoading(): Promise<boolean>;
}

export interface ServerState {
	name: ModelServerName;
	running: boolean;
	/** Set when wanted but not started: memory floor, omp-local loading, start failure. */
	parked?: string;
	detail: string;
}

export const GIB = 1024 ** 3;

export interface DemandInputs {
	live: boolean;
	personas: Array<Pick<Persona, "id" | "name" | "proactivity">>;
	effective: (personaId?: string) => Controls;
	anyAllows: (key: keyof Controls, personaIds: string[]) => boolean;
	activeCalls: number;
}

/**
 * VLM: while screen capture is allowed for some persona. TTS: while a call is active, or a persona may speak
 * proactively with audio on and something to react to (screen or mic allowed); with nothing perceived TTS is not
 * kept resident.
 */
export function computeServerDemand(d: DemandInputs): Record<ModelServerName, Demand> {
	const ids = d.personas.map(p => p.id);
	const g = d.effective();
	const vlm: Demand =
		d.live && !g.blind && !g.paused && d.anyAllows("blind", ids)
			? { wanted: true, reason: "screen capture is allowed" }
			: { wanted: false, reason: d.live ? "screen capture is off (blind/paused)" : "daemon is not live" };
	const voicePersona = d.personas.find(p => {
		const c = d.effective(p.id);
		const perceives = !c.blind || !c.mute;
		return (
			(p.proactivity.level === "normal" || p.proactivity.level === "chatty") &&
			!c.deaf &&
			!c.paused &&
			!c.dnd &&
			perceives
		);
	});
	const tts: Demand = !d.live
		? { wanted: false, reason: "daemon is not live" }
		: d.activeCalls > 0
			? { wanted: true, reason: "a call is active" }
			: voicePersona
				? { wanted: true, reason: `voice proactivity of ${voicePersona.name}` }
				: {
						wanted: false,
						reason: "no call and no persona with voice proactivity and live perception (or audio is off)",
					};
	return { vlm, tts };
}

export function memFloorBytes(env: Record<string, string | undefined> = process.env): number {
	const gib = Number(env.OMP_COUNCIL_MEM_FLOOR_GIB);
	return (Number.isFinite(gib) && gib > 0 ? gib : 12) * GIB;
}

export class ModelServerManager {
	readonly #specs: ModelServerSpec[];
	readonly #host: ModelServerHost;
	readonly #floor: number;
	readonly #now: () => number;
	#lastWanted = new Map<ModelServerName, number>();
	#state = new Map<ModelServerName, ServerState>();
	#busy = false;

	constructor(opts: { specs: ModelServerSpec[]; host: ModelServerHost; floorBytes?: number; now?: () => number }) {
		this.#specs = opts.specs;
		this.#host = opts.host;
		this.#floor = opts.floorBytes ?? memFloorBytes();
		this.#now = opts.now ?? Date.now;
	}

	states(): ServerState[] {
		return this.#specs.map(
			s => this.#state.get(s.name) ?? { name: s.name, running: false, detail: "not started yet" },
		);
	}

	/** Degraded lines for parked servers. */
	parkedReasons(): string[] {
		return this.states()
			.filter(s => s.parked)
			.map(s => `${s.name} server parked: ${s.parked}`);
	}

	/** One reconciliation pass against the current demand. Returns the states after it. */
	async reconcile(demand: Record<ModelServerName, Demand>): Promise<ServerState[]> {
		if (this.#busy) return this.states();
		this.#busy = true;
		try {
			const now = this.#now();
			for (const spec of this.#specs) {
				const want = demand[spec.name];
				const running = await this.#host.isActive(spec.unit);
				if (want.wanted) {
					this.#lastWanted.set(spec.name, now);
					if (running) {
						this.#state.set(spec.name, { name: spec.name, running: true, detail: want.reason });
						continue;
					}
					if (await this.#host.localLlmLoading()) {
						this.#state.set(spec.name, {
							name: spec.name,
							running: false,
							parked: "omp-local-llm is loading; retrying when it is up",
							detail: want.reason,
						});
						continue;
					}
					const avail = await this.#host.memAvailableBytes();
					if (avail < this.#floor) {
						this.#state.set(spec.name, {
							name: spec.name,
							running: false,
							parked: `MemAvailable ${(avail / GIB).toFixed(1)} GiB is below the ${(this.#floor / GIB).toFixed(0)} GiB floor (protects omp-local-llm)`,
							detail: want.reason,
						});
						continue;
					}
					try {
						await this.#host.start(spec.unit);
						this.#state.set(spec.name, { name: spec.name, running: true, detail: `started: ${want.reason}` });
					} catch (error) {
						this.#state.set(spec.name, {
							name: spec.name,
							running: false,
							parked: `start failed: ${error instanceof Error ? error.message : String(error)}`,
							detail: want.reason,
						});
					}
					continue;
				}
				const idleFor = now - (this.#lastWanted.get(spec.name) ?? 0);
				if (running && idleFor >= spec.idleStopMs) {
					await this.#host.stop(spec.unit);
					this.#state.set(spec.name, {
						name: spec.name,
						running: false,
						detail: `stopped after ${Math.round(idleFor / 60_000)} min idle (${want.reason})`,
					});
				} else {
					this.#state.set(spec.name, {
						name: spec.name,
						running,
						detail: running
							? `idle, stops after ${Math.round(spec.idleStopMs / 60_000)} min`
							: `off: ${want.reason}`,
					});
				}
			}
			return this.states();
		} finally {
			this.#busy = false;
		}
	}

	/** Stop everything this manager started (live lock lost, shutdown). */
	async stopAll(): Promise<void> {
		for (const spec of this.#specs) {
			if (await this.#host.isActive(spec.unit)) await this.#host.stop(spec.unit);
			this.#state.set(spec.name, { name: spec.name, running: false, detail: "stopped: daemon not live" });
		}
	}
}

async function systemctl(args: string[]): Promise<{ code: number; out: string }> {
	const proc = Bun.spawn(["systemctl", "--user", ...args], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		timeout: 30_000,
	});
	const [out, err, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { code, out: `${out}${err}`.trim() };
}

/** Real host: systemd user units, /proc/meminfo, omp-local-llm state + health. */
export const systemdModelServerHost: ModelServerHost = {
	async isActive(unit) {
		return (await systemctl(["is-active", unit])).out === "active";
	},
	async start(unit) {
		const r = await systemctl(["start", unit]);
		if (r.code !== 0) throw new Error(r.out || `systemctl start ${unit} failed`);
	},
	async stop(unit) {
		await systemctl(["stop", unit]);
	},
	async memAvailableBytes() {
		const m = /^MemAvailable:\s+(\d+)\s+kB/m.exec(fs.readFileSync("/proc/meminfo", "utf8"));
		return m ? Number(m[1]) * 1024 : 0;
	},
	async localLlmLoading() {
		const state = (await systemctl(["show", "omp-local-llm.service", "-p", "ActiveState", "--value"])).out;
		if (state === "activating" || state === "reloading") return true;
		if (state !== "active") return false;
		try {
			return !(await fetch("http://127.0.0.1:18080/health", { signal: AbortSignal.timeout(1_500) })).ok;
		} catch {
			return true;
		}
	},
};
