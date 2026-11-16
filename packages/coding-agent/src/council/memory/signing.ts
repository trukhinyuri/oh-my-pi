/**
 * Provenance signatures (I7): HMAC-SHA256 over the canonical JSON of every provenance field of a
 * memory item, keyed by the council signing key that only the daemon holds. Notes in `90 Council/`
 * whose signature does not verify are `external_unsigned` (or `yuri_edited`, A9) and never evidence.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { canonicalJson } from "../ipc-protocol";
import type { MemoryItem } from "../types";

export type SignableItem = Omit<MemoryItem, "signature">;

export function signaturePayload(item: SignableItem): string {
	return canonicalJson({
		v: 1,
		id: item.id,
		personaId: item.personaId,
		partition: item.partition,
		text: item.text.trim(),
		source: item.source,
		kind: item.kind,
		recordedAt: item.recordedAt,
		validFrom: item.validFrom,
		validTo: item.validTo,
		legalBasis: item.legalBasis,
		consentId: item.consentId,
		authoredBy: item.authoredBy,
	});
}

export function signItem(key: Uint8Array, item: SignableItem): string {
	return createHmac("sha256", key).update(signaturePayload(item)).digest("hex");
}

export function verifyItemSignature(key: Uint8Array, item: MemoryItem): boolean {
	if (!/^[0-9a-f]{64}$/.test(item.signature)) return false;
	const expected = Buffer.from(signItem(key, item), "hex");
	const actual = Buffer.from(item.signature, "hex");
	return expected.length === actual.length && timingSafeEqual(expected, actual);
}
