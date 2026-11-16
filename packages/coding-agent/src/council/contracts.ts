/**
 * Interfaces between council slices (core ↔ daemon ↔ eval ↔ gui).
 * Core implements them; daemon and eval consume them; GUI talks to the daemon over ipc-protocol.ts only.
 */
import type { CouncilLlm } from "./models";
import type {
	ChatMessage,
	ConsentRecord,
	EvidenceBundle,
	Install,
	MemoryItem,
	PerceptionEvent,
	Persona,
	PositionChange,
	Verdict,
	VerdictInput,
} from "./types";

export interface CouncilPaths {
	/** ~/.omp/council */
	root: string;
	/** ~/Documents/Knowledge/90 Council */
	memoryRoot: string;
	/** ~/.omp/council/keys (dedicated btrfs subvolume) */
	keysDir: string;
	/** $XDG_RUNTIME_DIR */
	runtimeDir: string;
}

export interface PersonaRegistry {
	list(): Promise<Persona[]>;
	get(id: string): Promise<Persona>;
	upsert(persona: Persona): Promise<Persona>;
	history(id: string): Promise<Array<{ version: number; at: string; persona: Persona }>>;
	rollback(id: string, version: number): Promise<Persona>;
}

export interface ConsentStore {
	list(): Promise<ConsentRecord[]>;
	record(record: Omit<ConsentRecord, "id" | "grantedAt">): Promise<ConsentRecord>;
	revoke(id: string): Promise<{ receiptPath: string }>;
	/** Throws when invariant I8 forbids this persona. */
	assertAllowed(persona: Persona): Promise<void>;
}

export interface MemoryStore {
	write(item: Omit<MemoryItem, "id" | "signature" | "recordedAt">): Promise<MemoryItem>;
	query(
		personaId: string,
		query: string,
		opts?: { partition?: MemoryItem["partition"]; limit?: number; asOf?: string },
	): Promise<MemoryItem[]>;
	forget(personaId: string, itemId: string): Promise<void>;
	supersede(personaId: string, itemId: string, reason: string): Promise<void>;
	/** Verifies HMAC signatures; unsigned/tampered items are reported as external_unsigned (I7). */
	verify(item: MemoryItem): boolean;
	/** HMAC (I7) over the canonical payload incl. authoredBy; the key stays in core. */
	sign(item: Omit<MemoryItem, "signature">): string;
	/**
	 * Encrypted backup of personas, chats and memory (§12): AES-256-GCM, key from the passphrase via scrypt.
	 * Third-party private data is included only while its persona key exists (crypto-shred stays effective).
	 */
	exportArchive(targetPath: string, passphrase: string): Promise<{ path: string; bytes: number; sha256: string }>;
	importArchive(sourcePath: string, passphrase: string): Promise<{ personas: number; items: number }>;
}

/** One conversational input to a persona. `channel` decides whether consequential commands are allowed (A12). */
export interface BrainInput {
	persona: Persona;
	install: Install;
	chatId: string;
	message: ChatMessage;
	channel: "gui_composer_with_presence" | "gui_composer" | "voice" | "ipc" | "routine" | "proactive";
	recentPerception: PerceptionEvent[];
	signal: AbortSignal;
}

export type BrainOutput =
	| { type: "activity"; activity: "ack" | "thinking" | "working" | "waiting" | "blocked" | "done"; detail?: string }
	| {
			type: "verdict_chip";
			issueId: string;
			verdict: Verdict;
			options: string[];
			label: string;
			/** A3: classified from N only; eval reports Δ separately for testimony items. */
			testimonyDomain: boolean;
	  }
	| { type: "say_sentence"; text: string; final: boolean }
	| { type: "card"; card: NonNullable<ChatMessage["cards"]>[number] }
	| { type: "position_change"; change: PositionChange }
	| { type: "error"; message: string };

export interface CouncilBrain {
	respond(input: BrainInput): AsyncIterable<BrainOutput>;
	/** Proactive path (I16): returns null when silence is correct. */
	considerProactive(
		persona: Persona,
		install: Install,
		events: PerceptionEvent[],
		signal: AbortSignal,
	): Promise<{ text: string; citesEventIds: string[]; urgency: "low" | "normal" | "urgent" } | null>;
}

/** Pure verdict function, exposed for eval (I1). */
export interface VerdictEngine {
	verdict(input: VerdictInput, install: Install, signal: AbortSignal): Promise<Verdict>;
	gatherEvidence(
		issue: VerdictInput["issue"],
		options: string[],
		persona: Persona,
		install: Install,
		signal: AbortSignal,
	): Promise<EvidenceBundle>;
}

export interface SecretScanResult {
	hit: boolean;
	/** Redacted text. */
	text: string;
	findings: Array<{ rule: string; start: number; end: number }>;
}

/** Deterministic secret scanner (I14), shared by perception and ingest. */
export interface SecretScanner {
	scan(text: string): SecretScanResult;
}

/** Per-persona encryption for third-party-derived data (I8, A13). */
export interface PersonaCrypto {
	encrypt(personaId: string, plaintext: Uint8Array): Promise<Uint8Array>;
	decrypt(personaId: string, ciphertext: Uint8Array): Promise<Uint8Array>;
	privateDir(personaId: string): string;
}

export interface CouncilRuntimeOptions {
	install: Install;
	paths?: Partial<CouncilPaths>;
	/** Extra env for child tools (e.g. KB_VAULT for the eval sandbox). */
	env?: Record<string, string>;
}

/** The daemon-owned writable Basic Memory, read side only (A6): council.bm.tools / council.bm.call forward here. */
export interface CouncilBmReadAccess {
	listTools(): Promise<Array<{ name: string; description?: string; inputSchema?: unknown; annotations?: unknown }>>;
	/** The client pins `project` to the council project. */
	call(
		name: string,
		args: Record<string, unknown>,
	): Promise<{ content: Array<{ type: string; text?: string }>; isError?: boolean }>;
}

export interface CouncilRuntime {
	install: Install;
	paths: CouncilPaths;
	personas: PersonaRegistry;
	consent: ConsentStore;
	memory: MemoryStore;
	brain: CouncilBrain;
	verdict: VerdictEngine;
	crypto: PersonaCrypto;
	secrets: SecretScanner;
	bm: CouncilBmReadAccess;
	/** Stage models of a persona (the daemon's lean scheduler calls, e.g. the check-in decision). */
	llmFor(
		persona: Pick<Persona, "id" | "models"> & Partial<Pick<Persona, "version" | "adapter">>,
		install: Install,
	): CouncilLlm;
	dispose(): Promise<void>;
}

/** Implemented by core in src/council/runtime.ts and re-exported from src/council/index.ts. */
export type CreateCouncilRuntime = (opts: CouncilRuntimeOptions) => Promise<CouncilRuntime>;
