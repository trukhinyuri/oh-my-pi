import {
	type EnterWhileBusy,
	type PromptDispatchMode,
	routePrompt,
	runningTurnHint,
} from "../electron/prompt-routing.mjs";
import type { OmpBaseMode, OmpOverlayMode } from "./types";

export type { EnterWhileBusy, PromptDispatchMode };
export { runningTurnHint };

/**
 * Renderer entry to the shared routing table (electron/prompt-routing.mjs — the main process uses the
 * same function). Throws when the route must be refused, so the composer keeps the draft and shows why.
 */
export function resolvePromptDispatch(
	requested: PromptDispatchMode,
	running: boolean,
	base: OmpBaseMode,
	overlays: OmpOverlayMode[],
	enterWhileBusy?: EnterWhileBusy,
): PromptDispatchMode {
	const route = routePrompt({ requested, running, base, overlays, enterWhileBusy });
	if (route.error) throw new Error(route.error);
	return route.mode;
}

export function requireAccepted(result: unknown): void {
	if (!result || typeof result !== "object") throw new Error("No dispatch acknowledgement received.");
	const response = result as {
		success?: boolean;
		accepted?: boolean;
		unsupported?: boolean;
		outcome?: string;
		error?: string;
		stopReason?: string;
	};
	if (
		response.success === false ||
		response.accepted === false ||
		response.unsupported ||
		response.error ||
		response.stopReason === "refusal" ||
		(response.outcome && ["failed", "offline", "rejected", "promptRequired"].includes(response.outcome))
	) {
		throw new Error(
			response.error || `Request was not accepted (${response.outcome || response.stopReason || "unsupported"}).`,
		);
	}
	if (
		response.success !== true &&
		response.accepted !== true &&
		!["started", "injected", "completed"].includes(response.outcome || "")
	) {
		throw new Error("Backend did not acknowledge the request.");
	}
}

/** Run acceptance-dependent UI changes only after a positive transport acknowledgement. */
export async function dispatchAccepted(dispatch: () => Promise<void>, accepted: () => void): Promise<void> {
	await dispatch();
	accepted();
}
