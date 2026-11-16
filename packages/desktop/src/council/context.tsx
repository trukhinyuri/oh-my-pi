/** Council React context: store, client, i18n, theme preferences. */
import type { Persona } from "@oh-my-pi/pi-coding-agent/council/types";
import { createContext, useContext } from "react";
import type { CouncilClient } from "./client";
import { CouncilError } from "./client";
import type { StringKey, Translate } from "./i18n";
import { type CouncilState, type CouncilStore, useCouncil } from "./store";

export type ThemePref = "system" | "light" | "dark";
export type LocalePref = "auto" | "ru" | "en";

export interface CouncilUi {
	store: CouncilStore;
	client: CouncilClient;
	themePref: ThemePref;
	setThemePref(pref: ThemePref): void;
	localePref: LocalePref;
	setLocalePref(pref: LocalePref): void;
	/** False until Yuri picks a language once (onboarding / first-run banner ask until then). */
	localeChosen: boolean;
	/** Resolved theme after applying the preference to Omarchy/desktop mode. */
	theme: "light" | "dark";
}

export const CouncilUiContext = createContext<CouncilUi | null>(null);

export function useUi(): CouncilUi {
	const ui = useContext(CouncilUiContext);
	if (!ui) throw new Error("Council UI context missing");
	return ui;
}

export function useCouncilState<T>(selector: (state: CouncilState) => T): T {
	return useCouncil(useUi().store, selector);
}

export function personaById(personas: Persona[], id: string | undefined): Persona | undefined {
	return id ? personas.find(p => p.id === id) : undefined;
}

/** Persona of a real person (I12): shows the persistent "simulation" badge. */
export function isRealPersonPersona(persona: Persona | undefined): boolean {
	const subject = persona?.subject.class;
	return subject === "consenting" || subject === "public_figure" || subject === "deceased" || subject === "family";
}

/** Maps a failed council call to a user-facing message (no stack traces, no raw codes). */
export function errorText(err: unknown, t: Translate): string {
	if (err instanceof CouncilError) {
		const keyByKind: Partial<Record<CouncilError["kind"], StringKey>> = {
			offline: "conn.offline",
			presence: "presence.needed",
			polkit: "polkit.denied",
			unsupported: "common.unsupported",
		};
		const key = keyByKind[err.kind];
		if (key) return t(key);
		return err.message;
	}
	return err instanceof Error ? err.message : String(err);
}
