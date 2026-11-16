import type { AssistantMessage } from "@oh-my-pi/pi-ai";

export type AssistantDiscardResult =
	| { status: "discarded" | "absent" | "retained" }
	| { status: "cancelled" }
	| { status: "failed"; error: Error };

/** Scoped token for one validated recovery target; callbacks revalidate the owning lifecycle. */
export interface AssistantDiscardTarget {
	entryId: string;
	identity: string;
	isCurrent(): boolean;
	canStage(): boolean;
}

/** A recovery commit failed; callers must not try another compaction method or continue. */
export class AssistantRecoveryCommitError extends Error {
	constructor(cause: unknown) {
		super(`Recovery history commit failed: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
		this.name = "AssistantRecoveryCommitError";
	}
}

export function discardAllowsContinuation(result: AssistantDiscardResult): boolean {
	return result.status !== "cancelled" && result.status !== "failed";
}

/** Recovery identity excludes mutable accounting/diagnostic fields, not provider replay state. */
export function assistantDiscardIdentity(message: AssistantMessage): string {
	return JSON.stringify([
		message.timestamp,
		message.api,
		message.provider,
		message.model,
		message.responseId,
		message.stopReason,
		message.content,
		message.providerPayload,
	]);
}

/**
 * Display-reference binding over the physical entry ID and stable envelope.
 * Persistence may truncate content or remove duplicate reasoning signatures;
 * neither payload bytes nor mutable audit/accounting fields belong here.
 * This is not content authentication. Cleanup still uses the full identity.
 */
export function assistantDiscardIdentityDigest(message: AssistantMessage, entryId: string): string {
	return new Bun.CryptoHasher("sha256")
		.update(
			JSON.stringify([
				entryId,
				message.timestamp,
				message.api,
				message.provider,
				message.model,
				message.responseId,
				message.stopReason,
			]),
		)
		.digest("hex");
}
