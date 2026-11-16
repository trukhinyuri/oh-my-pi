import type { OmpBaseMode, OmpOverlayMode } from "./types";

export type PromptDispatchMode = "send" | "steer" | "queue" | "background";

export function resolvePromptDispatch(
	requested: PromptDispatchMode,
	running: boolean,
	base: OmpBaseMode,
	overlays: OmpOverlayMode[],
): PromptDispatchMode {
	const mode =
		requested === "send" && running
			? base !== "plan" && overlays.includes("multitask")
				? "background"
				: "steer"
			: requested;
	if (mode === "background" && base === "plan") {
		throw new Error(
			"Plan mode is read-only. Approve the plan with Build in Parallel before starting background work.",
		);
	}
	return mode;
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
