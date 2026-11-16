/**
 * The single routing decision for a prompt typed in the Desktop composer.
 *
 * Both the renderer (src/multitask-interaction.ts) and the main process (electron/main.mjs) import this
 * module, so the two sides cannot disagree about where a message goes.
 *
 * Rule: a message typed while a turn runs goes to the SAME session. A separate background request is
 * always an explicit act — the Ctrl/Cmd+Alt+Enter chord, the "Start Multitasking" button on a queued
 * follow-up, or the plan's "Build in Parallel" approval (an elicitation answer, not a prompt dispatch).
 * `enterWhileBusy: "background"` is the opt-in that restores the earlier Enter behaviour.
 */

export const PROMPT_DISPATCH_MODES = ["send", "steer", "queue", "background"];

export const PLAN_BACKGROUND_ERROR =
	"Plan mode is read-only. Approve the plan with Build in Parallel before starting background work.";

/** Anything but the explicit opt-in keeps Enter in the same session. */
export function normalizeEnterWhileBusy(value) {
	return value === "background" ? "background" : "steer";
}

/**
 * @returns {{ mode: "send" | "steer" | "queue" | "background", error?: string }}
 * `error` is set when the resolved mode must be refused; the caller surfaces it and dispatches nothing.
 */
export function routePrompt({ requested = "send", running = false, base = "default", overlays = [], enterWhileBusy }) {
	const plan = base === "plan";
	let mode = PROMPT_DISPATCH_MODES.includes(requested) ? requested : "send";
	if (mode === "send" && running) {
		const legacyFork =
			!plan && normalizeEnterWhileBusy(enterWhileBusy) === "background" && overlays.includes("multitask");
		mode = legacyFork ? "background" : "steer";
	}
	if (mode === "background" && plan) return { mode, error: PLAN_BACKGROUND_ERROR };
	return { mode };
}

/**
 * Which dispatch a composer key press asks for; `null` means the key is not a submit (a newline).
 * The chords are checked before plain Enter so a modifier never falls through to a different route.
 */
export function promptRequestForKey(event, running) {
	if (!event || event.key !== "Enter") return null;
	const mod = Boolean(event.ctrlKey || event.metaKey);
	if (event.altKey) return mod ? "background" : "steer";
	if (event.shiftKey) return mod && running ? "queue" : null;
	return "send";
}

/**
 * Extension flags the agent advertised in `initialize._meta.omp`. Only an explicit `true` counts:
 * the agent name, its version and the standard fork capability are not a positive signal.
 */
export function ompCapabilities(initializeResult) {
	const omp = initializeResult?._meta?.omp;
	const flag = name => Boolean(omp) && typeof omp === "object" && omp[name] === true;
	return { independentFork: flag("independentFork"), preparedQueueTransfer: flag("preparedQueueTransfer") };
}

/** A clear refusal when the agent lacks the extension a background request needs, else `undefined`. */
export function missingBackgroundCapability(capabilities, queued) {
	if (!capabilities?.independentFork) {
		return "This omp agent does not support background requests (independent session fork). Nothing was started; press Enter to send the request to this session, or update omp.";
	}
	if (queued && !capabilities.preparedQueueTransfer) {
		return "This omp agent cannot move a queued follow-up into a background request. It stays queued for this session.";
	}
	return undefined;
}

/**
 * The hint shown while a turn runs. It is derived from the routing table above, so it cannot name a key
 * that does something else.
 */
export function runningTurnHint({ base = "default", overlays = [], enterWhileBusy, backgroundAvailable = true } = {}) {
	const enter = routePrompt({ requested: "send", running: true, base, overlays, enterWhileBusy }).mode;
	const chord = routePrompt({ requested: "background", running: true, base, overlays, enterWhileBusy });
	const parts =
		enter === "background" && backgroundAvailable
			? ["Enter starts a background request", "Alt+Enter sends to this session"]
			: ["Enter sends to this session"];
	if (!chord.error && backgroundAvailable && enter !== "background") {
		parts.push("Ctrl/Cmd+Alt+Enter background request");
	}
	parts.push("Ctrl/Cmd+Shift+Enter queue", "Esc stop");
	return `omp is working… ${parts.join(" · ")}`;
}
