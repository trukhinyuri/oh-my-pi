/**
 * Filesystem layout of the council feature (spec §4).
 *
 * `~/.omp/council` is profile-independent: the main and the local install share personas, consent,
 * keys and the positions ledger. Persona memory that Yuri reads lives in the vault under `90 Council/`.
 */
import * as os from "node:os";
import * as path from "node:path";
import { getBaseConfigRoot } from "@oh-my-pi/pi-utils";
import type { CouncilPaths } from "./contracts";

export const DEFAULT_MEMORY_ROOT = path.join(os.homedir(), "Documents", "Knowledge", "90 Council");

function defaultRuntimeDir(): string {
	const xdg = process.env.XDG_RUNTIME_DIR;
	if (xdg && xdg.trim().length > 0) return xdg;
	const uid = typeof process.getuid === "function" ? process.getuid() : 0;
	return path.join(os.tmpdir(), `omp-runtime-${uid}`);
}

/** Resolve every council directory; `overrides` win (eval sandboxes, tests). */
export function resolveCouncilPaths(overrides: Partial<CouncilPaths> = {}): CouncilPaths {
	const root = overrides.root ?? path.join(getBaseConfigRoot(), "council");
	return {
		root,
		memoryRoot: overrides.memoryRoot ?? DEFAULT_MEMORY_ROOT,
		keysDir: overrides.keysDir ?? path.join(root, "keys"),
		runtimeDir: overrides.runtimeDir ?? defaultRuntimeDir(),
	};
}

const PERSONA_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** Persona ids are path segments everywhere; reject anything that could escape a directory. */
export function assertPersonaId(id: string): void {
	if (!PERSONA_ID_RE.test(id)) {
		throw new Error(`Invalid persona id "${id}": use lowercase letters, digits and dashes (max 63)`);
	}
}

export const councilPath = {
	personasDir: (p: CouncilPaths) => path.join(p.root, "personas"),
	personaDir: (p: CouncilPaths, id: string) => {
		assertPersonaId(id);
		return path.join(p.root, "personas", id);
	},
	consentDir: (p: CouncilPaths) => path.join(p.root, "consent"),
	receiptsDir: (p: CouncilPaths) => path.join(p.root, "consent", "receipts"),
	privateDir: (p: CouncilPaths, id: string) => {
		assertPersonaId(id);
		return path.join(p.root, "private", id);
	},
	positions: (p: CouncilPaths) => path.join(p.root, "positions.jsonl"),
	verdictRuns: (p: CouncilPaths) => path.join(p.root, "verdicts.jsonl"),
	evidenceLog: (p: CouncilPaths) => path.join(p.root, "evidence-queries.jsonl"),
	brainState: (p: CouncilPaths) => path.join(p.root, "brain"),
	verdictCwd: (p: CouncilPaths) => path.join(p.root, "verdict-cwd"),
} as const;
