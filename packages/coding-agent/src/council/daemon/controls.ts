/**
 * Hard controls (I11): global and per-persona `mute | deaf | blind | dnd | paused`
 * plus stop-all. The effective state for a persona is the OR of the global and
 * persona flags, so a per-persona relax can never override a global block.
 * Semantics enforced in capture/playback code:
 *   mute  — Yuri's mic: every captured audio frame is dropped before VAD/STT;
 *   deaf  — "Audio off (captions)": every persona TTS frame is dropped before the speaker;
 *   blind — no screen frame is captured;
 *   dnd   — no proactive remark or notification;
 *   paused — no scheduled or proactive work.
 */
import type { Controls } from "../types";
import { readJson, writeJsonAtomic } from "./jsonl";

export const CONTROL_KEYS = ["mute", "deaf", "blind", "dnd", "paused"] as const satisfies ReadonlyArray<keyof Controls>;

export const OPEN_CONTROLS: Controls = { mute: false, deaf: false, blind: false, dnd: false, paused: false };
export const STOP_ALL_CONTROLS: Controls = { mute: true, deaf: true, blind: true, dnd: true, paused: true };
/**
 * A fresh install captures nothing: the global scope starts with the mic off (`mute`) and the screen off (`blind`)
 * until Yuri relaxes it in the GUI (relax_privacy: presence + polkit), after onboarding has explained screen and mic
 * capture (§12 onboarding). Semantics shared with the GUI: mute = mic off, deaf = persona audio off (captions only).
 */
export const FIRST_RUN_GLOBAL_CONTROLS: Controls = { mute: true, deaf: false, blind: true, dnd: false, paused: false };

interface ControlsFile {
	global: Controls;
	personas: Record<string, Controls>;
	stopAllAt?: string;
}

export type ControlsListener = (personaId: string | undefined, controls: Controls) => void;

export class ControlsStore {
	readonly #file: string;
	#state: ControlsFile;
	#listeners = new Set<ControlsListener>();
	#stopHandlers = new Set<() => void>();

	constructor(file: string) {
		this.#file = file;
		const loaded = readJson<Partial<ControlsFile> | undefined>(file, undefined);
		this.#state = loaded
			? {
					global: sanitize(loaded.global),
					personas: Object.fromEntries(Object.entries(loaded.personas ?? {}).map(([id, c]) => [id, sanitize(c)])),
					stopAllAt: loaded.stopAllAt,
				}
			: { global: { ...FIRST_RUN_GLOBAL_CONTROLS }, personas: {} };
	}

	/** Raw flags for one scope (global when personaId is undefined). */
	get(personaId?: string): Controls {
		return { ...(personaId ? (this.#state.personas[personaId] ?? OPEN_CONTROLS) : this.#state.global) };
	}

	/** What capture/playback code must obey for a persona (global OR persona). */
	effective(personaId?: string): Controls {
		const g = this.#state.global;
		if (!personaId) return { ...g };
		const p = this.#state.personas[personaId] ?? OPEN_CONTROLS;
		return {
			mute: g.mute || p.mute,
			deaf: g.deaf || p.deaf,
			blind: g.blind || p.blind,
			dnd: g.dnd || p.dnd,
			paused: g.paused || p.paused,
		};
	}

	/** True when any persona (or the global scope) still allows the flag to be off. */
	anyAllows(key: keyof Controls, personaIds: string[]): boolean {
		if (this.#state.global[key]) return false;
		return personaIds.length === 0 || personaIds.some(id => !this.effective(id)[key]);
	}

	set(personaId: string | undefined, patch: Partial<Controls>): Controls {
		const current = this.get(personaId);
		const next: Controls = { ...current };
		for (const key of CONTROL_KEYS) {
			const v = patch[key];
			if (typeof v === "boolean") next[key] = v;
		}
		if (personaId) this.#state.personas[personaId] = next;
		else this.#state.global = next;
		this.#persist();
		for (const listener of this.#listeners) listener(personaId, { ...next });
		return { ...next };
	}

	/** Stop-all: every global flag on, every registered in-flight activity aborted. */
	stopAll(): void {
		this.#state.global = { ...STOP_ALL_CONTROLS };
		this.#state.stopAllAt = new Date().toISOString();
		this.#persist();
		for (const handler of this.#stopHandlers) handler();
		for (const listener of this.#listeners) listener(undefined, { ...STOP_ALL_CONTROLS });
	}

	onChange(listener: ControlsListener): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Activities (calls, runs, playback) register an abort hook that stop-all fires. */
	onStopAll(handler: () => void): () => void {
		this.#stopHandlers.add(handler);
		return () => this.#stopHandlers.delete(handler);
	}

	#persist(): void {
		writeJsonAtomic(this.#file, this.#state);
	}
}

function sanitize(value: Partial<Controls> | undefined): Controls {
	const out = { ...OPEN_CONTROLS };
	for (const key of CONTROL_KEYS) if (value?.[key] === true) out[key] = true;
	return out;
}
