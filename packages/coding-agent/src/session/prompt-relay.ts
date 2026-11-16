/**
 * Prompts of sessions that have no UI of their own, shown in the UI of the
 * session they work for.
 *
 * A background request or a subagent runs headless. When one of its tool calls
 * needs an approval (a rule that asks in every approval mode), or it asks the
 * user a question, the prompt is relayed to the nearest ancestor session that
 * has a UI — in practice the main session — named by the agent that asked, and
 * the answer goes back to exactly that agent.
 *
 * - Every session registers as a possible host ({@link PromptRelayBroker.registerHost});
 *   whether it has a UI is asked when a prompt arrives, so a UI attached later counts.
 * - A headless session resolves its host by walking its ancestors in the agent
 *   registry ({@link PromptRelayBroker.relayFor}). No ancestor with a UI means
 *   no relay, and the caller keeps its headless refusal.
 * - Prompts for one host are shown one at a time, in arrival order.
 * - While a prompt waits or is shown, the asking agent's registry ref carries
 *   `needsInput` (see {@link AgentNeedsInput}).
 * - When the host session ends, its pending prompts are rejected with
 *   {@link PromptRelayClosedError}; callers turn that into a denial.
 */
import type { ExtensionApprovalPrompt, ExtensionUIContext } from "../extensibility/extensions/types";
import type { AgentRegistryApi } from "../registry/agent-registry";

/** What a relayed prompt is, for the state shown beside the asking agent. */
export type PromptRelayKind = "approval" | "question";

/** The UI of a session that can show prompts; `undefined` while it has none. */
export type PromptRelayHost = () => ExtensionUIContext | undefined;

export interface PromptRelayRequest {
	kind: PromptRelayKind;
	/** One line saying what is asked, for the asking agent's `needsInput` state. */
	summary: string;
	/** Aborting withdraws the prompt: a waiting one leaves the queue, a shown one is closed. */
	signal?: AbortSignal;
}

/** The relay of one headless session, bound to the session that will show its prompts. */
export interface PromptRelay {
	/** Id of the session whose UI shows the prompts. */
	readonly hostId: string;
	/** How the asking agent is named to the user. */
	readonly source: string;
	/**
	 * Show one prompt in the host's UI and return what `show` returns. `ui` is
	 * the host's UI with the dialogs' texts headed by {@link source}; `signal`
	 * also aborts when the host session ends. Rejects with
	 * {@link PromptRelayClosedError} when the host ended first.
	 */
	request<T>(
		request: PromptRelayRequest,
		show: (ui: ExtensionUIContext, signal: AbortSignal) => Promise<T>,
	): Promise<T>;
}

/** The host session ended before the prompt was answered. */
export class PromptRelayClosedError extends Error {
	constructor(readonly source: string) {
		super(`The main session ended before it answered the prompt from ${source}.`);
		this.name = "PromptRelayClosedError";
	}
}

interface HostEntry {
	host: PromptRelayHost;
	/** Aborted when this host unregisters. */
	closed: AbortController;
	/** Tail of the prompts shown through this host, so they follow each other in arrival order. */
	tail: Promise<void>;
}

/** How the asking agent is named to the user: its display name and, when different, its id. */
function sourceLabel(agentId: string, registry: AgentRegistryApi): string {
	const displayName = registry.get(agentId)?.displayName;
	return displayName && displayName !== agentId ? `${displayName} (${agentId})` : agentId;
}

/** The first line of every relayed dialog. */
export function promptRelayHeading(source: string): string {
	return `Asked by background agent ${source}`;
}

/** `html` with the relay heading as the first paragraph of its form. */
function headForm(html: string, heading: string): string {
	const paragraph = `<p><strong>${heading.replace(/[&<>]/g, ch => (ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : "&gt;"))}</strong></p>`;
	const open = /<form\b[^>]*>/i.exec(html);
	if (!open) return `${paragraph}${html}`;
	const at = open.index + open[0].length;
	return `${html.slice(0, at)}${paragraph}${html.slice(at)}`;
}

/**
 * `ui` with every dialog's text headed by `heading`, so the user sees who asks.
 * Everything that is not a dialog goes to `ui` unchanged.
 */
function headedUi(ui: ExtensionUIContext, heading: string): ExtensionUIContext {
	const head = (text: string): string => `${heading}\n${text}`;
	const overrides: Partial<ExtensionUIContext> = {
		select: (title, options, dialogOptions) => ui.select(head(title), options, dialogOptions),
		confirm: (title, message, dialogOptions) => ui.confirm(head(title), message, dialogOptions),
		input: (title, placeholder, dialogOptions) => ui.input(head(title), placeholder, dialogOptions),
	};
	if (ui.approve) {
		const approve = ui.approve.bind(ui);
		overrides.approve = (prompt: ExtensionApprovalPrompt, dialogOptions) =>
			approve({ ...prompt, full: head(prompt.full), compact: head(prompt.compact) }, dialogOptions);
	}
	if (ui.formDialog) {
		const formDialog = ui.formDialog.bind(ui);
		overrides.formDialog = (html, dialogOptions) => formDialog(headForm(html, heading), dialogOptions);
	}
	return new Proxy(ui, {
		get(target, property, receiver) {
			if (typeof property === "string" && Object.hasOwn(overrides, property)) {
				return overrides[property as keyof ExtensionUIContext];
			}
			const value: unknown = Reflect.get(target, property, receiver);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

export class PromptRelayBroker {
	static #global: PromptRelayBroker | undefined;

	static global(): PromptRelayBroker {
		PromptRelayBroker.#global ??= new PromptRelayBroker();
		return PromptRelayBroker.#global;
	}

	static resetGlobalForTests(): void {
		PromptRelayBroker.#global = undefined;
	}

	/** Hosts by agent id, newest last: several top-level sessions can share one id. */
	readonly #hosts = new Map<string, HostEntry[]>();

	/**
	 * Register the session `agentId` as a possible host. The returned function
	 * unregisters it and rejects the prompts still pending on it.
	 */
	registerHost(agentId: string, host: PromptRelayHost): () => void {
		const entry: HostEntry = { host, closed: new AbortController(), tail: Promise.resolve() };
		const entries = this.#hosts.get(agentId) ?? [];
		entries.push(entry);
		this.#hosts.set(agentId, entries);
		return () => {
			const current = this.#hosts.get(agentId);
			if (current) {
				const index = current.indexOf(entry);
				if (index !== -1) current.splice(index, 1);
				if (current.length === 0) this.#hosts.delete(agentId);
			}
			entry.closed.abort();
		};
	}

	/** The host registered under `agentId` that has a UI now, newest first. */
	#hostWithUi(agentId: string): HostEntry | undefined {
		const entries = this.#hosts.get(agentId);
		if (!entries) return undefined;
		for (let index = entries.length - 1; index >= 0; index--) {
			if (entries[index].host()) return entries[index];
		}
		return undefined;
	}

	/**
	 * The relay for the headless session `agentId` whose parent is `parentId`:
	 * the nearest ancestor with a UI, following `parentId` links of `registry`.
	 * `undefined` when no ancestor has a UI (print mode, a headless host).
	 */
	relayFor(agentId: string, parentId: string | undefined, registry: AgentRegistryApi): PromptRelay | undefined {
		const seen = new Set<string>([agentId]);
		let hostId = parentId;
		let entry: HostEntry | undefined;
		while (hostId !== undefined && !seen.has(hostId)) {
			seen.add(hostId);
			entry = this.#hostWithUi(hostId);
			if (entry) break;
			hostId = registry.get(hostId)?.parentId;
		}
		if (!entry || hostId === undefined) return undefined;
		const host = entry;
		const source = sourceLabel(agentId, registry);
		return {
			hostId,
			source,
			request: (request, show) => this.#request(host, agentId, source, registry, request, show),
		};
	}

	async #request<T>(
		host: HostEntry,
		agentId: string,
		source: string,
		registry: AgentRegistryApi,
		request: PromptRelayRequest,
		show: (ui: ExtensionUIContext, signal: AbortSignal) => Promise<T>,
	): Promise<T> {
		const closed = host.closed.signal;
		const signal = request.signal ? AbortSignal.any([request.signal, closed]) : closed;
		const turn = Promise.withResolvers<void>();
		const before = host.tail;
		// The next prompt waits for this one to settle, whatever its outcome.
		host.tail = before.then(() => turn.promise);
		const since = Date.now();
		registry.setNeedsInput?.(agentId, { kind: request.kind, summary: request.summary, since });
		try {
			await waitTurn(before, signal);
			if (closed.aborted) throw new PromptRelayClosedError(source);
			request.signal?.throwIfAborted();
			const ui = host.host();
			// The host lost its UI while the prompt waited: nobody can answer it there.
			if (!ui) throw new PromptRelayClosedError(source);
			try {
				return await show(headedUi(ui, promptRelayHeading(source)), signal);
			} catch (error) {
				// A dialog closed because the host ended reports an abort; say why instead.
				if (closed.aborted && !request.signal?.aborted) throw new PromptRelayClosedError(source);
				throw error;
			}
		} finally {
			registry.setNeedsInput?.(agentId, undefined);
			turn.resolve();
		}
	}
}

/** Resolve when `before` settles, or as soon as `signal` aborts. */
async function waitTurn(before: Promise<void>, signal: AbortSignal): Promise<void> {
	if (signal.aborted) return;
	const aborted = Promise.withResolvers<void>();
	const onAbort = () => aborted.resolve();
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		await Promise.race([before, aborted.promise]);
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}
