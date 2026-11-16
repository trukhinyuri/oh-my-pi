/**
 * Markdown form of a memory item in `90 Council/<persona>/<partition>/<yyyy-mm>/<id>.md`:
 * signed provenance in frontmatter, the fact or episode as the body. Basic Memory may add its own
 * frontmatter keys (permalink, title); they are outside the signature and ignored here.
 */
import { YAML } from "bun";
import type { Authorship, MemoryItem, ProvenanceKind } from "../types";

const PROVENANCE_KINDS: Record<ProvenanceKind, true> = {
	yuri_said: true,
	testimony: true,
	observed_screen: true,
	observed_audio: true,
	tool_result: true,
	ingested: true,
	agent_inferred: true,
	external_unsigned: true,
	yuri_edited: true,
};

export function memoryNotePath(item: Pick<MemoryItem, "personaId" | "partition" | "id" | "recordedAt">): string {
	return `${item.personaId}/${item.partition}/${item.recordedAt.slice(0, 7)}/${item.id}.md`;
}

export function renderMemoryNote(item: MemoryItem & { supersededReason?: string }): string {
	const front: Record<string, unknown> = {
		title: item.id,
		type: "council-memory",
		council_id: item.id,
		persona: item.personaId,
		partition: item.partition,
		kind: item.kind,
		source: item.source,
		recorded_at: item.recordedAt,
		valid_from: item.validFrom,
		legal_basis: item.legalBasis,
		authored_by: item.authoredBy,
		signature: item.signature,
	};
	if (item.validTo) front.valid_to = item.validTo;
	if (item.consentId) front.consent_id = item.consentId;
	if (item.supersededReason) front.superseded_reason = item.supersededReason;
	return `---\n${YAML.stringify(front, null, 2).trimEnd()}\n---\n\n${item.text.trim()}\n`;
}

function str(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Basic Memory's form of a frontmatter datetime: `2026-11-01 18:45:42.222000+00:00`. */
const BM_DATETIME_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/;

/**
 * Basic Memory rewrites the ISO timestamps a note was signed with into its own datetime form when it
 * saves the note (`2026-11-01T18:45:42.222Z` → `2026-11-01 18:45:42.222000+00:00`): the same instant,
 * another spelling. It is read back as the ISO string the signature covers; any other value is kept
 * as written, so a changed instant still fails verification (I7).
 */
function timestamp(value: unknown): string | undefined {
	const text = str(value);
	if (!text || !BM_DATETIME_RE.test(text)) return text;
	const instant = new Date(text.replace(" ", "T"));
	return Number.isNaN(instant.getTime()) ? text : instant.toISOString();
}

/** Parse a note written by {@link renderMemoryNote}; `undefined` when it is not a council memory note. */
export function parseMemoryNote(content: string): (MemoryItem & { supersededReason?: string }) | undefined {
	if (!content.startsWith("---\n")) return undefined;
	const end = content.indexOf("\n---", 4);
	if (end < 0) return undefined;
	let front: Record<string, unknown>;
	try {
		front = (YAML.parse(content.slice(4, end)) ?? {}) as Record<string, unknown>;
	} catch {
		return undefined;
	}
	const id = str(front.council_id);
	const personaId = str(front.persona);
	const partition = front.partition;
	if (!id || !personaId || (partition !== "knowledge" && partition !== "relationship")) return undefined;
	const rawKind = str(front.kind);
	const kind: ProvenanceKind =
		rawKind && Object.hasOwn(PROVENANCE_KINDS, rawKind) ? (rawKind as ProvenanceKind) : "external_unsigned";
	const rawAuthor = str(front.authored_by);
	const authoredBy: Authorship = rawAuthor === "yuri" || rawAuthor === "third_party" ? rawAuthor : "unknown";
	const bodyStart = content.indexOf("\n", end + 4);
	return {
		id,
		personaId,
		partition,
		text: (bodyStart < 0 ? "" : content.slice(bodyStart + 1)).trim(),
		source: str(front.source) ?? "unknown",
		kind,
		recordedAt: timestamp(front.recorded_at) ?? "",
		validFrom: timestamp(front.valid_from) ?? "",
		validTo: timestamp(front.valid_to),
		legalBasis: str(front.legal_basis) ?? "",
		consentId: str(front.consent_id),
		authoredBy,
		signature: str(front.signature) ?? "",
		supersededReason: str(front.superseded_reason),
	};
}
