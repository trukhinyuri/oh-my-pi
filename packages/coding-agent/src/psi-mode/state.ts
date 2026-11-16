import type { PsiForesightReport } from "../task/psi-foresight-engine";

/** Psi (Ψ) foresight mode session-level state, mirroring {@link ../multitask-mode/state.ts}. */
export interface PsiModeState {
	enabled: boolean;
	activeScenarioId?: string;
	lastQuery?: string;
	lastReport?: PsiForesightReport;
	autoGatherEvsi?: boolean;
}
