import type { MnemopiSessionState } from "../mnemopi/state";
import type { ToolSession } from ".";

/** Read current state, or ask the owning real session to retry a failed backend start. */
export async function getOrInitializeMnemopiSessionState(
	session: ToolSession,
): Promise<MnemopiSessionState | undefined> {
	return session.getMnemopiSessionState?.() ?? (await session.ensureMnemopiSessionState?.());
}
