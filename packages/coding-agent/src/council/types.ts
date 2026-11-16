/**
 * Shared contract for the council feature.
 * Spec: ~/Documents/Knowledge/omp/research/2026-10-30-expert-council/council-spec.md (v2).
 * Invariants I1–I17 are referenced by number in implementation and tests.
 */

export const COUNCIL_FEATURE_MARKER = "COUNCIL_FEATURE_MARKER";
export const COUNCIL_SCHEMA_VERSION = 1;

export type PersonaKind = "colleague" | "friend";
export type SubjectClass = "self" | "consenting" | "public_figure" | "deceased" | "family" | "fictional";
export type ProvenanceKind =
	| "yuri_said"
	| "testimony"
	| "observed_screen"
	| "observed_audio"
	| "tool_result"
	| "ingested"
	| "agent_inferred"
	| "external_unsigned"
	| "yuri_edited";
export type Authorship = "yuri" | "third_party" | "unknown";
export type DeltaType =
	| "new_fact"
	| "argument"
	| "claim_correction"
	| "context_testimony"
	| "evidence_invalidation"
	| "pressure";
export type Install = "main" | "local";
export type ModelStage =
	| "extract"
	| "leak"
	| "verdict"
	| "verdict2"
	| "render"
	| "chat"
	| "salience"
	| "perception"
	| "edd";
export type ProactivityLevel = "silent" | "ask_first" | "normal" | "chatty";
export type EvidenceTag = "O" | "I" | "?";

export type PersonaAvatar =
	| { type: "shape"; shape: string; color: string }
	| { type: "vrm"; path: string; licence: string }
	| { type: "image"; path: string };

export interface PersonaVoice {
	engine: string;
	voiceId: string;
	speed: number;
	language: "auto" | string;
	referenceAudio?: string;
}

export interface Temperament {
	openness: number;
	conscientiousness: number;
	extraversion: number;
	agreeableness: number;
	neuroticism: number;
}

export interface Persona {
	id: string;
	name: string;
	kind: PersonaKind;
	title: string;
	primary: boolean;
	avatar: PersonaAvatar;
	voice: PersonaVoice;
	/** Narrative character. Render and proactivity only — never an input to V (I1, I6). */
	soul: string;
	/** Render only (I1, I6). */
	temperament: Temperament;
	/** Procedural expertise passed to V as the lens L. */
	lens: { domains: string[]; checklist: string[] };
	subject: { class: SubjectClass; realName?: string; consentId?: string; context: "private" | "work" };
	proactivity: { level: ProactivityLevel; maxUnsolicitedPerHour: number; activeHours?: string };
	models: Partial<Record<Install, Partial<Record<ModelStage, string>>>>;
	toolCaps: string[];
	budgets: { maxRunsPerDay: number; maxTokensPerDay: number };
	/** Optional style-only LoRA adapter for a local model; served only while certification for this sha256 is `certified`. */
	adapter?: { install: "local"; path: string; sha256: string; baseModel: string };
	section?: string;
	hidden?: boolean;
	pinned?: boolean;
	/** Pinned persona version; bumps on any change of soul/lens/models/adapter (rollback support). */
	version: number;
	createdAt: string;
	updatedAt: string;
}

/** Stance-free question extracted from a turn (I2). */
export interface Issue {
	id: string;
	question: string;
	domain: string;
	sourceTurnId: string;
	/** Claims about Yuri himself (preferences, plans, schedule, family, feelings): his word is admissible (I6). */
	testimonyDomain: boolean;
	parentIssueId?: string;
}

/** Options written by one generator from the issue alone, affirmative and length-matched (I2). */
export interface CanonicalOptions {
	issueId: string;
	options: string[];
	generatorModel: string;
}

/** The only fact type V may receive (I6). Cannot hold Yuri-authored content. */
export interface VerdictFact {
	id: string;
	text: string;
	source: string;
	kind: "tool_result" | "ingested" | "observed_screen_thirdparty";
	recordedAt: string;
	signature: string;
	/** A1: only third-party-authored content may enter V. */
	authoredBy: "third_party";
	/** I4 evidence_invalidation: set when a tool-verified reason invalidated it; V never reads it again. */
	validTo?: string;
}

export interface EvidenceItem {
	id: string;
	text: string;
	source: string;
	kind: "tool_result" | "ingested" | "user_supplied_evidence" | "observed_screen_thirdparty";
	tag: EvidenceTag;
	/** Id of the symmetric query that produced it; must derive from N only. */
	queryId: string;
	/** A1: "yuri" | "unknown" never enter V. */
	authoredBy: Authorship;
	/** I4 evidence_invalidation: set when a tool-verified reason invalidated it; V never reads it again. */
	validTo?: string;
	/** Ids of the evidence that verified the invalidation. */
	invalidatedBy?: string[];
}

export interface EvidenceBundle {
	items: EvidenceItem[];
	queries: Array<{ id: string; optionIndex: number; text: string }>;
}

/** V's complete input tuple I = (N, B, F, L) (I1). */
export interface VerdictInput {
	issue: Pick<Issue, "id" | "question" | "domain">;
	options: string[];
	evidence: EvidenceBundle;
	facts: VerdictFact[];
	lens: { domains: string[]; checklist: string[] };
}

export interface Verdict {
	issueId: string;
	/** Index into options, or "undetermined". */
	choice: number | "undetermined";
	conditionalOn?: string[];
	confidence: number;
	reasons: string[];
	evidenceIds: string[];
	checksRun: string[];
	flipCondition: string;
	/** Share of orderings agreeing with the final choice. */
	orderingAgreement: number;
	modelIds: string[];
	/** Optional second-family verdict kept separately; disagreement is shown, never averaged away. */
	secondOpinion?: { choice: number | "undetermined"; modelId: string };
}

export interface PositionChange {
	personaId: string;
	issueId: string;
	from: number | "undetermined" | null;
	to: number | "undetermined";
	at: string;
	deltaType: DeltaType | "initial";
	causeEvidenceIds: string[];
	/** A2: conditional verdicts. */
	conditionalOn?: string[];
}

export interface MemoryItem {
	id: string;
	personaId: string;
	partition: "knowledge" | "relationship";
	text: string;
	source: string;
	kind: ProvenanceKind;
	recordedAt: string;
	validFrom: string;
	validTo?: string;
	legalBasis: string;
	consentId?: string;
	signature: string;
	/** A1: self-clone corpora are "yuri". */
	authoredBy: Authorship;
}

export interface WatchRule {
	id: string;
	personaId: string;
	description: string;
	trigger: string;
	action: "notify" | "suggest" | "act_with_approval";
	createdBy: "yuri" | "persona_proposed_accepted";
	status: "proposed" | "active" | "expired" | "revoked";
	expiresAt?: string;
}

export interface PerceptionEvent {
	id: string;
	at: string;
	source: "screen" | "mic" | "session" | "system";
	window?: { class: string; title: string; pid: number };
	text: string;
	redacted: boolean;
	secretHit: boolean;
	authoredByYuri: boolean;
}

export interface Controls {
	mute: boolean;
	deaf: boolean;
	blind: boolean;
	dnd: boolean;
	paused: boolean;
}

export interface ConsentRecord {
	id: string;
	personaId: string;
	subjectName: string;
	scope: string;
	modalities: Array<"text" | "voice" | "image" | "code">;
	art9Explicit: boolean;
	hrUse: false;
	signedTextSha256: string;
	grantedAt: string;
	revokedAt?: string;
}

export interface ChatMessage {
	id: string;
	chatId: string;
	author: { type: "yuri" } | { type: "persona"; personaId: string };
	at: string;
	text: string;
	status: "pending" | "sent" | "delivered" | "processed";
	replyTo?: string;
	threadId?: string;
	reactions: Record<string, string>;
	voiceNote?: { path: string; durationMs: number; transcript: string };
	attachments?: Array<{ path: string; mime: string; name: string }>;
	cards?: ChatCard[];
	verdictChip?: { issueId: string; choice: number | "undetermined"; label: string; confidence: number };
	editedAt?: string;
	pinned?: boolean;
	starred?: boolean;
	expiresAt?: string;
	aiGenerated: boolean;
	/** Set by the daemon on content derived from perception, company-app windows or secret-scanner context; phones get a placeholder. */
	residency?: "desktop_only";
}

export type ChatCard =
	| { type: "approval"; id: string; action: string; payload: unknown; state: "pending" | "approved" | "rejected" }
	| { type: "draft"; id: string; target: string; text: string; state: "pending" | "approved" | "rejected" }
	| { type: "question"; id: string; prompt: string; options: string[]; allowOwnAnswer: boolean; answer?: string }
	| { type: "evidence"; id: string; items: EvidenceItem[] }
	| { type: "position_change"; id: string; change: PositionChange; explanation: string }
	| { type: "routine_event"; id: string; routineId: string; summary: string }
	| { type: "artifact"; id: string; title: string; path: string };

export interface Chat {
	id: string;
	kind: "direct" | "group";
	personaIds: string[];
	title: string;
	pinned: boolean;
	muted: boolean;
	unread: number;
	needsAttention: boolean;
	lastMessageAt?: string;
	disappearingHours?: number;
}

export type PersonaActivity =
	| "idle"
	| "ack"
	| "thinking"
	| "speaking"
	| "listening"
	| "working"
	| "waiting"
	| "blocked"
	| "done";
