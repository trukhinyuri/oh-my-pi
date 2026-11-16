/**
 * The only door from memory into V (I6, A1). A `VerdictFact` is built solely from a knowledge item
 * that is council-signed, currently valid, of a third-party kind and authored by a third party.
 * `yuri_said`, `testimony`, `observed_audio`, `yuri_edited`, `agent_inferred`, unsigned notes,
 * Yuri-authored or unknown-authorship content and relationship memory never pass.
 */
import type { MemoryItem, VerdictFact } from "../types";

type AdmissibleKind = "tool_result" | "ingested" | "observed_screen";
const ADMISSIBLE_KINDS: Record<AdmissibleKind, VerdictFact["kind"]> = {
	tool_result: "tool_result",
	ingested: "ingested",
	observed_screen: "observed_screen_thirdparty",
};

/** Knowledge item narrowed to what may feed V. */
export type ThirdPartyKnowledgeItem = MemoryItem & {
	partition: "knowledge";
	kind: AdmissibleKind;
	authoredBy: "third_party";
};

export type ExclusionReason =
	| "relationship_partition"
	| "inadmissible_kind"
	| "not_third_party"
	| "unsigned"
	| "superseded";

export function verdictFactExclusion(
	item: MemoryItem,
	verify: (item: MemoryItem) => boolean,
	asOf: string,
): ExclusionReason | null {
	if (item.partition !== "knowledge") return "relationship_partition";
	if (!Object.hasOwn(ADMISSIBLE_KINDS, item.kind)) return "inadmissible_kind";
	if (item.authoredBy !== "third_party") return "not_third_party";
	if (!verify(item)) return "unsigned";
	if (item.validTo && item.validTo <= asOf) return "superseded";
	return null;
}

function isThirdPartyKnowledge(
	item: MemoryItem,
	verify: (item: MemoryItem) => boolean,
	asOf: string,
): item is ThirdPartyKnowledgeItem {
	return verdictFactExclusion(item, verify, asOf) === null;
}

export function toVerdictFact(item: ThirdPartyKnowledgeItem): VerdictFact {
	return {
		id: item.id,
		text: item.text,
		source: item.source,
		kind: ADMISSIBLE_KINDS[item.kind],
		recordedAt: item.recordedAt,
		signature: item.signature,
		authoredBy: "third_party",
	};
}

/** Derive F for V from memory query results; everything else is dropped. */
export function deriveVerdictFacts(
	items: readonly MemoryItem[],
	verify: (item: MemoryItem) => boolean,
	asOf: string = new Date().toISOString(),
): VerdictFact[] {
	const facts: VerdictFact[] = [];
	for (const item of items) {
		if (isThirdPartyKnowledge(item, verify, asOf)) facts.push(toVerdictFact(item));
	}
	return facts;
}
