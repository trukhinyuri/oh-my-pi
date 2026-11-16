/**
 * Daemon-side council settings (audio devices, monitor, hotkeys, retention, DND
 * schedule, locale, per-install stage models) exposed through
 * `council.settings.get|set`. Retention growth is a `relax_privacy` change
 * (councilSettingsTier); shrinking it applies immediately.
 */
import type { CouncilSettings } from "../ipc-protocol";
import { readJson, writeJsonAtomic } from "./jsonl";

export const DEFAULT_COUNCIL_SETTINGS: CouncilSettings = {
	hotkeys: {
		pushToTalk: "SUPER+ALT+SPACE",
		stopAll: "SUPER+ALT+ESCAPE",
		palette: "CTRL+K",
		toggleMic: "SUPER+ALT+M",
		toggleScreen: "SUPER+ALT+S",
	},
	retention: { perceptionDays: 30, transcriptsDays: "forever" },
	locale: "auto",
	models: {},
};

function validRetention(v: unknown): v is number | "forever" {
	return v === "forever" || (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 36_500);
}

export class CouncilSettingsStore {
	readonly #file: string;
	#value: CouncilSettings;

	constructor(file: string) {
		this.#file = file;
		const loaded = readJson<Partial<CouncilSettings>>(file, {});
		this.#value = {
			...DEFAULT_COUNCIL_SETTINGS,
			...loaded,
			hotkeys: { ...DEFAULT_COUNCIL_SETTINGS.hotkeys, ...loaded.hotkeys },
			retention: { ...DEFAULT_COUNCIL_SETTINGS.retention, ...loaded.retention },
		};
	}

	get(): CouncilSettings {
		return structuredClone(this.#value);
	}

	set(patch: Partial<CouncilSettings>): CouncilSettings {
		const next: CouncilSettings = {
			...this.#value,
			...patch,
			hotkeys: { ...this.#value.hotkeys, ...patch.hotkeys },
			retention: { ...this.#value.retention, ...patch.retention },
			models: patch.models ?? this.#value.models,
		};
		if (!validRetention(next.retention.perceptionDays) || !validRetention(next.retention.transcriptsDays)) {
			throw new Error('retention must be a whole number of days (0–36500) or "forever"');
		}
		if (!["ru", "en", "auto"].includes(next.locale)) throw new Error("locale must be ru, en or auto");
		this.#value = next;
		writeJsonAtomic(this.#file, next);
		return this.get();
	}
}
