import type { Agent, AgentMessage } from "@oh-my-pi/pi-agent-core";
import { isRecord, prompt } from "@oh-my-pi/pi-utils";
import { type IrcMessage } from "@oh-my-pi/pi-tui/tools/irc";
import parentIrcSteerTemplate from "../prompts/steering/parent-irc.md" with { type: "text" };
import ircIncomingTemplate from "../prompts/system/irc-incoming.md" with { type: "text" };
import { AgentRegistry, MAIN_AGENT_ID } from "../registry/agent-registry";
import type { AgentSessionEvent } from "./agent-session-events";
import { escapeHarnessTags } from "./harness-tags";
import type { CustomMessage } from "./messages";
import type { SessionManager } from "./session-manager";

/** A request to hand the result back now (English, Russian). */
const FINISH_VERB =
	/\b(?:yield|submit|return|emit|publish|finish|finali[sz]e|wrap\s+(?:it\s+)?up|hand\s+(?:back|in|over))\b|(?:^|\s)(?:верни|выдай|отдавай|отдай|сдай|заверши)/iu;
const FINISH_NOW =
	/\b(?:now|immediately|right\s+away|at\s+once|asap|promptly|this\s+turn|within\s+~?\d+\s*(?:min|minutes?))\b|with\s+what\s+you\s+(?:already\s+)?have|(?:^|\s)(?:сразу|немедленно|сейчас|в\s+этом\s+ходе)/iu;
/** Guidance for getting a refused `yield` through a result guard; an accepted result makes it moot. */
const RESULT_GUARD =
	/partial[-\s](?:output|scope)|completeness\s+guard|yield\s+gate|unresolved\s+partial|byte-cut|tool_call_id|passes?\s+(?:the\s+)?json\s+schema/i;
/** A stop on further work, a time budget, or "you already have enough": satisfied once the run ends. */
const STOP_WORK =
	/^(?:please\s+)?(?:stop|wrap\s+up|no\s+(?:more|further|extra)\s|do\s+not\s|don'?t\s|avoid\s)|^(?:прекращай|прекрати|хватит|не\s)/iu;
const TIME_BUDGET = /^(?:the\s+)?(?:\d+-minute\s+)?(?:time|budget)\b.*\b(?:is\s+up|is\s+over|box)\b/i;
const HAVE_ENOUGH = /^you\s+have\s+(?:already\s+)?(?:enough|gathered|completed|read)\b/i;
/** Where to put what the run could not check: shapes gaps in the result, asks for no new work. */
const GAP_FALLBACK = /\b(?:inconclusive|not[_\s]checked|not\s+documented|unknowns?|неподтвержд)/iu;
const IGNORE_EARLIER = /^ignore\s+(?:the|that|my)\s+(?:broadcast|previous|earlier|last)\b/i;
/** Asks for work beyond handing back the result; checked outside negated spans. */
const OTHER_WORK =
	/\b(?:write|create|save|implement|add|fix|edit|change|correct|update|run|read|check|verify|investigate|inspect|search|open|test|expand|judge|compare|explain|clarify|send|patch|commit|refactor|install|build|deploy|rename|delete|remove)\b|(?:^|\s)(?:запиши|проверь|исправь|добавь|прочитай|сделай)/iu;
/** Work that guard guidance never needs: code changes and writing files. */
const CODE_WORK =
	/\b(?:implement|edit|patch|commit|refactor|install|build|deploy|rename|delete|remove|add)\b|\b(?:write|save|create)\s+(?:to\s+)?`?(?:[\w.~-]*:\/\/|[\w./~-]+\.\w+)|(?:^|\s)запиши\s+файл/iu;
const NEGATED_SPAN =
	/\b(?:do\s+not|don'?t|no\s+(?:more|further|extra)|without|stop|avoid|never)\s+(?:\S+\s+){0,3}\S+|(?:^|\s)(?:без|не)\s+\S+(?:\s+\S+){0,2}/giu;
const SPEAKER_LABEL = /^(?:main|coordinator(?:\s+note)?|from\s+the\s+main\s+session|note)\s*[:.,]\s*/i;
const PRAISE = /^(?:great|good|excellent|nice|отличн|хорош)/iu;

/**
 * Whether a parent's message only asks its subagent to finish: hand back the result now, stop
 * further work, or get a refused `yield` through its guard. An accepted result satisfies it.
 *
 * Conservative by design: every clause must be one of those, a time-budget remark, or a fallback
 * for unchecked parts, and a clause that asks for any other work keeps the whole message an
 * instruction. A message wrongly kept as an instruction costs one wake turn; one wrongly read as a
 * finish request would drop the parent's request, so anything unrecognized is an instruction.
 */
export function isParentFinishNudge(body: string): boolean {
	let text = body.trim();
	if (text.length === 0 || text.length > 600) return false;
	for (let label = SPEAKER_LABEL.exec(text); label; label = SPEAKER_LABEL.exec(text)) {
		text = text.slice(label[0].length).trimStart();
	}
	// A guard's message also says how to pass it (read the rest, state why a slice sufficed),
	// which the accepted result made moot; it still must not ask for code changes or files.
	const otherWork = RESULT_GUARD.test(text) ? CODE_WORK : OTHER_WORK;
	const clauses = text
		// A colon inside a code span (`yield({ data: … })`) does not end a clause.
		.replace(/`[^`]*`/g, span => span.replace(/:\s+/g, ":"))
		.split(/(?<=[.!?])\s+|[;\n]+|\s[—–]\s|:\s/u)
		.map(clause => clause.trim().replace(SPEAKER_LABEL, ""))
		.filter(clause => clause.length > 0 && /[\p{L}\p{N}]/u.test(clause));
	let asksToFinish = false;
	for (const clause of clauses) {
		// "You have already read …" reports past work; only what follows it can ask for more.
		const outsideNegation = clause.replace(HAVE_ENOUGH, " ").replace(NEGATED_SPAN, " ");
		if (RESULT_GUARD.test(clause)) {
			if (CODE_WORK.test(outsideNegation)) return false;
			asksToFinish = true;
			continue;
		}
		if (FINISH_VERB.test(clause) && FINISH_NOW.test(clause)) {
			if (otherWork.test(outsideNegation)) return false;
			asksToFinish = true;
			continue;
		}
		if (STOP_WORK.test(clause) || TIME_BUDGET.test(clause) || HAVE_ENOUGH.test(clause)) {
			if (otherWork.test(outsideNegation)) return false;
			continue;
		}
		if (GAP_FALLBACK.test(clause) && !otherWork.test(outsideNegation)) continue;
		if (IGNORE_EARLIER.test(clause)) continue;
		if (clause.length <= 40 && PRAISE.test(clause)) continue;
		return false;
	}
	return asksToFinish;
}

/** Capabilities the IRC bridge borrows from its owning session. */
export interface IrcBridgeHost {
	agent: Agent;
	sessionManager: SessionManager;
	isDisposed(): boolean;
	isStreaming(): boolean;
	planModeEnabled(): boolean;
	emitSessionEvent(event: AgentSessionEvent): Promise<void>;
	wakeForIrc(records: AgentMessage[]): void;
}

/** Owns incoming IRC queues and the session's non-interrupting aside queue. */
export class IrcBridge {
	/** Tracks parent IRC steers by object identity without trusting prompt text or publication on receipt. */
	readonly #parentSteers = new WeakSet<AgentMessage>();
	/** A subagent's records from anyone but its parent: answered in their own turn, never by
	 *  extending a finished one (whose text is the subagent's result). */
	readonly #peerMessages = new WeakSet<AgentMessage>();
	/** Queued broadcast legs and progress notes: they ask nothing of the recipient, so they
	 *  inject at the next step boundary like any record but never cut a `wait` short. */
	readonly #quietRecords = new WeakSet<AgentMessage>();
	/** The IRC message behind each parent steer, to rebuild it as a wake record when the
	 *  subagent's result was accepted before the steer was read. */
	readonly #parentSteerSources = new WeakMap<AgentMessage, IrcMessage>();
	/** Parent records re-delivered after an accepted result: like a peer's message, they get a
	 *  monitored wake turn of their own once the run that produced the result lets go. */
	readonly #afterResultRecords = new WeakSet<AgentMessage>();

	readonly #host: IrcBridgeHost;
	#interrupts: AgentMessage[] = [];
	#asides: AgentMessage[] = [];
	/** Wake-intended records parked while a pooled yield contract owns the worker or a
	 *  driven run holds wakes (`AgentSession.holdIrcWakes`). Turns must not flush these
	 *  (no observer would reply to the sender); they resume into a monitored wake once
	 *  the contract clears or the hold is released. */
	#deferredWakes: AgentMessage[] = [];
	/** In-flight wake-turn relays owed to peers. */
	readonly #pendingReplies = new Set<Promise<void>>();

	constructor(host: IrcBridgeHost) {
		this.#host = host;
	}

	/** Identifies a consumed user-role steer as an actual parent IRC request, not another agent-authored steer. */
	isParentSteer(message: AgentMessage): boolean {
		return this.#parentSteers.has(message);
	}

	/** Whether `record` came to a subagent from anyone but its parent, or as a broadcast leg. */
	isPeerMessage(record: AgentMessage): boolean {
		return this.#peerMessages.has(record);
	}

	/** Whether `record` must wait for the driven run to release its wake hold before it wakes a
	 *  turn: a peer's message, or a parent request re-delivered after the run's accepted result. */
	waitsForRunRelease(record: AgentMessage): boolean {
		return this.#peerMessages.has(record) || this.#afterResultRecords.has(record);
	}

	/**
	 * Rebuilds a parent steer that was still queued when the subagent's result was accepted as an
	 * idle wake record: its reply is relayed to the parent when the woken turn stops. Returns
	 * `undefined` for a message that is not a parent IRC steer.
	 */
	parentSteerWakeRecord(steer: AgentMessage): CustomMessage | undefined {
		const msg = this.#parentSteerSources.get(steer);
		if (!msg) return undefined;
		const record: CustomMessage = {
			role: "custom",
			customType: "irc:incoming",
			content: prompt.render(ircIncomingTemplate, {
				from: msg.from,
				message: escapeHarnessTags(msg.body),
				replyTo: msg.replyTo ?? "",
				progress: false,
				interrupting: false,
				relayOnStop: msg.to !== MAIN_AGENT_ID,
				afterResult: true,
			}),
			display: true,
			details: {
				id: msg.id,
				from: msg.from,
				message: msg.body,
				...(msg.replyTo ? { replyTo: msg.replyTo } : {}),
				fromParent: true,
				afterResult: true,
			},
			attribution: "agent",
			timestamp: msg.ts,
		};
		this.#afterResultRecords.add(record);
		return record;
	}

	/** Whether an incoming message can interrupt a wait: anything queued but a broadcast or progress note. */
	hasInterrupts(): boolean {
		return this.#interrupts.some(record => !this.#quietRecords.has(record));
	}

	/** Whether an aside is ready for step-boundary injection (not a parked wake). */
	hasAsides(): boolean {
		return this.#asides.length > 0;
	}

	/** Whether any undelivered IRC record remains queued. */
	hasPending(): boolean {
		return this.#interrupts.length > 0 || this.#asides.length > 0 || this.#deferredWakes.length > 0;
	}

	/** Whether an IRC message from `from` is still queued for a turn yet to run. */
	hasQueuedFrom(from: string): boolean {
		return [this.#interrupts, this.#asides, this.#deferredWakes].some(queue =>
			queue.some(
				record =>
					record.role === "custom" &&
					record.customType === "irc:incoming" &&
					isRecord(record.details) &&
					record.details.from === from,
			),
		);
	}

	/** Distinct senders with an IRC message still queued for a turn yet to run (see {@link hasQueuedFrom}). */
	queuedSenders(): string[] {
		const senders = new Set<string>();
		for (const queue of [this.#interrupts, this.#asides, this.#deferredWakes]) {
			for (const record of queue) {
				if (record.role !== "custom" || record.customType !== "irc:incoming" || !isRecord(record.details)) continue;
				const from = record.details.from;
				if (typeof from === "string") senders.add(from);
			}
		}
		return [...senders];
	}

	/** Waits until every in-flight wake-turn relay has settled. */
	async waitForReplies(): Promise<void> {
		while (this.#pendingReplies.size > 0) {
			await Promise.all(this.#pendingReplies);
		}
	}

	/** Registers a reply obligation that {@link waitForReplies} must outlast. */
	trackReply(pending: Promise<void>): void {
		this.#pendingReplies.add(pending);
		void pending.finally(() => this.#pendingReplies.delete(pending));
	}

	/** Takes queued IRC records in interrupt-before-aside order; `keepPeerMessages` leaves a
	 *  subagent's non-parent messages queued for their own wake turn. */
	drainPending(options?: { keepPeerMessages?: boolean }): AgentMessage[] {
		if (options?.keepPeerMessages) {
			const isPeer = (record: AgentMessage) => this.isPeerMessage(record);
			const records = [...this.#interrupts, ...this.#asides].filter(record => !isPeer(record));
			this.#interrupts = this.#interrupts.filter(isPeer);
			this.#asides = this.#asides.filter(isPeer);
			return records;
		}
		const records = [...this.#interrupts, ...this.#asides];
		this.#interrupts = [];
		this.#asides = [];
		return records;
	}

	/** Snapshots and discards every queued IRC record — used when a session-boundary transition
	 *  (new/switch) begins, since an aborted turn skips its final aside poll and would otherwise
	 *  leak the outgoing transcript's extension/peer content into the next session via the first
	 *  ordinary prompt's `flushPending()`. Deferred wakes ride along: without them a later
	 *  contract clear could wake the new transcript with a peer message belonging to the
	 *  previous session. Pass the snapshot to `restorePending` to undo the clear
	 *  if the transition is rolled back. */
	clearPending(): { interrupts: AgentMessage[]; asides: AgentMessage[]; deferredWakes: AgentMessage[] } {
		const snapshot = { interrupts: this.#interrupts, asides: this.#asides, deferredWakes: this.#deferredWakes };
		this.#interrupts = [];
		this.#asides = [];
		this.#deferredWakes = [];
		return snapshot;
	}

	/** Restores a snapshot taken by `clearPending`, for a rolled-back session transition. Merges
	 *  ahead of whatever queued in the meantime (e.g. an in-flight IRC auto-reply appending while
	 *  the rolled-back switch's async load/hooks were still running) instead of overwriting it, so
	 *  those newly arrived records aren't silently discarded — snapshot records precede them since
	 *  they arrived first. */
	restorePending(snapshot: {
		interrupts: AgentMessage[];
		asides: AgentMessage[];
		deferredWakes: AgentMessage[];
	}): void {
		this.#interrupts = [...snapshot.interrupts, ...this.#interrupts];
		this.#asides = [...snapshot.asides, ...this.#asides];
		this.#deferredWakes = [...snapshot.deferredWakes, ...this.#deferredWakes];
	}

	/** Queues records for the next step-boundary aside injection: IRC wakes deferred by a
	 *  session transition, and extension `deliverAs: "aside"` sends. */
	queueAside(records: AgentMessage[]): void {
		this.#asides.push(...records);
	}

	/** Parks wake-intended records while a pooled contract owns the worker. Unlike
	 *  asides, these are invisible to turn injection (`flushPending`, the loop
	 *  aside poll) and resume into a monitored wake once the contract clears. */
	queueDeferredWake(records: AgentMessage[]): void {
		this.#deferredWakes.push(...records);
	}

	/** Takes parked wake records for a post-clear monitored wake, oldest first. */
	drainDeferredWakes(): AgentMessage[] {
		const records = this.#deferredWakes;
		this.#deferredWakes = [];
		return records;
	}

	/** Delivers an IRC message into the recipient session without awaiting any wake turn. */
	async deliver(msg: IrcMessage): Promise<"injected" | "woken"> {
		if (this.#host.isDisposed()) throw new Error("Recipient session is disposed.");
		const streaming = this.#host.isStreaming();
		const planModeIdle = !streaming && this.#host.planModeEnabled();
		const registry = AgentRegistry.global();
		const parentId = registry.get(msg.to)?.parentId;
		const fromParent = parentId === msg.from;
		// A subagent's result answers its parent, and its run may be waiting on its
		// own descendants, whose questions it must see in-run. Anyone else's
		// message, or a broadcast leg (which asks no one in particular), gets a
		// turn of its own.
		let fromDescendant = false;
		const seen = new Set<string>();
		for (
			let id = registry.get(msg.from)?.parentId;
			id !== undefined && !seen.has(id);
			id = registry.get(id)?.parentId
		) {
			if (id === msg.to) {
				fromDescendant = true;
				break;
			}
			seen.add(id);
		}
		const peerMessage = parentId !== undefined && (msg.broadcast === true || (!fromParent && !fromDescendant));
		// An idle subagent runs a monitored wake turn whose output is relayed
		// back to the sender (task executor `relayWakeTurnOutput`); the main
		// agent, mid-turn asides, relays, broadcast legs and progress notes have no such relay.
		const relayOnStop =
			!streaming &&
			!planModeIdle &&
			msg.to !== MAIN_AGENT_ID &&
			msg.wakeRelay !== true &&
			msg.broadcast !== true &&
			msg.progress !== true;
		// A broadcast leg or progress note asks nothing of the recipient, so a
		// busy one reads it at its next step boundary without being interrupted.
		const quiet = msg.broadcast === true || msg.progress === true;
		// The body is agent-authored (a peer's message, or a wake relay's
		// `<task-result>` around a subagent's output), so it must not close the
		// harness envelope it is rendered into or open a forged one, e.g. a parent
		// steer. `details.message` keeps the raw body for the transcript card and inbox.
		const envelopeBody = escapeHarnessTags(msg.body);
		const record: CustomMessage = {
			role: "custom",
			customType: "irc:incoming",
			content: prompt.render(ircIncomingTemplate, {
				from: msg.from,
				message: envelopeBody,
				replyTo: msg.replyTo ?? "",
				progress: msg.progress === true,
				interrupting: streaming && !quiet,
				relayOnStop,
			}),
			// The parent steer becomes the transcript card when consumed; keep this
			// observation available to listeners without also painting a live card.
			display: !(streaming && fromParent && !peerMessage),
			details: {
				id: msg.id,
				from: msg.from,
				message: msg.body,
				...(msg.replyTo ? { replyTo: msg.replyTo } : {}),
				...(msg.wakeRelay ? { wakeRelay: true } : {}),
				...(msg.broadcast ? { broadcast: true } : {}),
				...(msg.progress ? { progress: true } : {}),
				...(fromParent ? { fromParent: true } : {}),
			},
			attribution: "agent",
			timestamp: msg.ts,
		};
		if (peerMessage) this.#peerMessages.add(record);
		void this.#host.emitSessionEvent({ type: "irc_message", message: record });
		if (streaming) {
			if (fromParent && !peerMessage) {
				const steer: AgentMessage = {
					role: "user",
					content: prompt.render(parentIrcSteerTemplate, { from: msg.from, message: envelopeBody }),
					parentIrc: { from: msg.from, body: msg.body },
					attribution: "agent",
					timestamp: msg.ts,
					steering: true,
				};
				this.#parentSteers.add(steer);
				this.#parentSteerSources.set(steer, msg);
				this.#host.agent.steer(steer);
			} else {
				if (quiet) this.#quietRecords.add(record);
				this.#interrupts.push(record);
			}
			return "injected";
		}
		if (this.#host.planModeEnabled()) {
			this.#host.agent.appendMessage(record);
			this.#host.sessionManager.appendCustomMessageEntry(
				record.customType,
				record.content,
				record.display,
				record.details,
				record.attribution ?? "agent",
			);
			return "injected";
		}
		this.#host.wakeForIrc([record]);
		return "woken";
	}

	/** Emits an IRC relay observation for rendering without persisting it. */
	emitRelayObservation(record: CustomMessage): void {
		void this.#host.emitSessionEvent({ type: "irc_message", message: record });
	}

	/** Persists queued IRC records that missed their step-boundary injection. */
	flushPending(): void {
		for (const record of this.drainPending()) {
			this.#host.agent.emitExternalEvent({ type: "message_start", message: record });
			this.#host.agent.emitExternalEvent({ type: "message_end", message: record });
		}
	}
}
