export type PromptDispatchMode = "send" | "steer" | "queue" | "background";
export type EnterWhileBusy = "steer" | "background";

export const PROMPT_DISPATCH_MODES: PromptDispatchMode[];
export const PLAN_BACKGROUND_ERROR: string;

export function normalizeEnterWhileBusy(value: unknown): EnterWhileBusy;

export interface PromptRoute {
	mode: PromptDispatchMode;
	/** Set when the resolved mode must be refused; nothing is dispatched. */
	error?: string;
}

export function routePrompt(input: {
	requested?: string;
	running?: boolean;
	base?: string;
	overlays?: readonly string[];
	enterWhileBusy?: unknown;
}): PromptRoute;

export interface PromptKeyEvent {
	key: string;
	altKey?: boolean;
	ctrlKey?: boolean;
	metaKey?: boolean;
	shiftKey?: boolean;
}

export function promptRequestForKey(event: PromptKeyEvent, running: boolean): PromptDispatchMode | null;

export interface OmpCapabilities {
	independentFork: boolean;
	preparedQueueTransfer: boolean;
}

export function ompCapabilities(initializeResult: unknown): OmpCapabilities;
export function missingBackgroundCapability(
	capabilities: OmpCapabilities | null | undefined,
	queued: boolean,
): string | undefined;

export function runningTurnHint(input?: {
	base?: string;
	overlays?: readonly string[];
	enterWhileBusy?: unknown;
	backgroundAvailable?: boolean;
}): string;
