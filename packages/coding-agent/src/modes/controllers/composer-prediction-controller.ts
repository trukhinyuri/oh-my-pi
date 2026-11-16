import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, StopReason } from "@oh-my-pi/pi-ai";
import type { MeterProvider } from "@opentelemetry/api";
import { logger, prompt, sanitizeText } from "@oh-my-pi/pi-utils";
import composerPredictionPrompt from "../../prompts/system/composer-prediction-user.md" with { type: "text" };
import type { AgentViewSession } from "../../session/agent-session-handle";
import { isAdvisorCard } from "../../session/queued-messages";
import type { SessionEntry } from "../../session/session-entries";
import {
	cfgComposerPredictionAlternatives,
	cfgComposerPredictionsOnResume,
	cfgComposerPredictionTimeoutSeconds,
	cfgComposerPredictions,
} from "../settings";
import type { InteractiveModeContext } from "../types";
import {
	type PredictionOutcome,
	recordPredictionRequest,
	recordPredictionResolved,
	recordPredictionShown,
} from "./composer-prediction-telemetry";

/** Reply the prediction prompt asks for when the model has no confident guess. */
const SKIP_REPLY = "NO_PREDICTION";
/** The prompt's own one-line limit; a longer reply broke it and is rambling, not a message the user would type. */
const MAX_PREDICTION_LENGTH = 240;
/** Most alternatives one request asks for and the composer offers. */
export const MAX_PREDICTION_CHOICES = 4;
/**
 * Output cap for the side turn. Providers key prompt caches on reasoning parameters, so the
 * prediction runs at the lowest effort only where that change rides a per-message control (see
 * `minimizeEffort`), keeps the session's reasoning elsewhere, and sends this cap only where it
 * leaves reasoning unchanged. Leaves room for a short reasoning pass on effort models.
 */
const PREDICTION_MAX_TOKENS = 1024;
/** Bounds on `composer.predictionTimeoutSeconds`: a prediction needs a few seconds, and past two minutes the user has moved on. */
const MIN_PREDICTION_TIMEOUT_SECONDS = 5;
const MAX_PREDICTION_TIMEOUT_SECONDS = 120;
/** Usage-ledger purpose, so session totals and `/stats` include prediction requests. */
const USAGE_PURPOSE = "composer-prediction";
/** Whether the user can follow up on a turn that ended this way; errors, interrupts, and pending tool calls cannot. */
const FOLLOWS_UP: Record<StopReason, boolean> = {
	stop: true,
	length: true,
	toolUse: false,
	error: false,
	aborted: false,
};
/**
 * Whether a journal entry changes the conversation a prediction reads. Exhaustive, so a new entry
 * type must be classified here; neutral ones (bookkeeping and request settings) keep a hidden
 * prediction reusable on catch-up.
 */
const REWRITES_CONVERSATION: Record<SessionEntry["type"], boolean> = {
	message: true,
	custom_message: true,
	compaction: true,
	branch_summary: true,
	reset_boundary: true,
	ttsr_injection: true,
	mode_change: true,
	session_init: true,
	model_usage: false,
	label: false,
	title_change: false,
	custom: false,
	credential_pin: false,
	model_change: false,
	thinking_level_change: false,
	service_tier_change: false,
};
/** `customType` of the advisor card's journal entry; {@link isAdvisorCard} matches its message. */
const ADVISOR_CUSTOM_TYPE = "advisor";
/**
 * Whether a journal entry leaves the conversation a prediction reads as it was. Advisor cards are
 * `custom_message` entries, but they land silently after the turn and the prediction's anchor skips
 * them ({@link predictionAnchor}); treating their entry as a rewrite retired a prediction already
 * on screen the moment the card arrived.
 */
function isNeutralEntry(entry: SessionEntry): boolean {
	if (entry.type === "custom_message") return entry.customType === ADVISOR_CUSTOM_TYPE;
	return !REWRITES_CONVERSATION[entry.type];
}
/** One pair of double quotes or backticks around the whole reply. */
const WRAPPING_QUOTES = /^(?:"([^"]*)"|“([^“”]*)”|`([^`]*)`)$/;
/** A list marker some models put before each alternative despite the prompt. */
const LIST_MARKER = /^\s*(?:[-*•]|\d{1,2}[.)])\s+/;
/** Everything but letters and digits, so alternatives differing only in case or punctuation fold together. */
const NON_WORD = /[^\p{L}\p{N}]+/gu;

/**
 * The message a prediction is keyed on: the last one that is not an advisor card. Silent advisor
 * notes land after the turn without changing what the user would reply to.
 */
function predictionAnchor(session: AgentViewSession): AgentMessage | undefined {
	const messages = session.messages;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (!isAdvisorCard(messages[i])) return messages[i];
	}
	return undefined;
}

/** The conversation point a prediction was made for: a new message or session invalidates it. */
interface PredictionSource {
	session: AgentViewSession;
	lastMessage: AgentMessage | undefined;
	/** Session file and entry the request branched from; its usage is recorded there. */
	sessionId: string;
	leafId: string | null;
	/** `provider/model` serving the request, for metrics. */
	model: string;
}

/** A conversation point whose prediction came back. */
interface Prediction {
	/**
	 * Alternatives, most likely first; one unless `composer.predictionAlternatives` is on. `undefined`
	 * when the model skipped: the point is still settled, so catch-up does not pay for it again.
	 */
	choices: readonly string[] | undefined;
	source: PredictionSource;
	/** `performance.now()` when the composer first displayed the prediction; unset while never displayed. */
	shownAt: number | undefined;
	/** Time from first display to the first insert; unset while not inserted or inserted before any display. */
	acceptDelayMs: number | undefined;
	/** Rank of the alternative the user inserted last; unset while none was inserted. */
	rank: number | undefined;
}

/** A prediction request in flight. */
interface PendingPrediction {
	abort: AbortController;
	source: PredictionSource;
}

type PredictionContext = Pick<
	InteractiveModeContext,
	"settings" | "viewSession" | "focusedAgentId" | "collabGuest" | "editor" | "ui"
>;

/**
 * Deadline for one prediction from `composer.predictionTimeoutSeconds`, clamped so a zero,
 * negative, or runaway value can neither abort every request at once nor keep paying for a reply
 * nobody waits for.
 */
export function composerPredictionDeadlineMs(seconds: number): number {
	const bounded = Number.isFinite(seconds) ? seconds : MIN_PREDICTION_TIMEOUT_SECONDS;
	return Math.max(MIN_PREDICTION_TIMEOUT_SECONDS, Math.min(MAX_PREDICTION_TIMEOUT_SECONDS, bounded)) * 1000;
}

/**
 * Normalize a prediction reply to the single line the composer shows, or
 * `undefined` when the model skipped, rambled, or replied with nothing usable.
 */
export function parseComposerPrediction(reply: string): string | undefined {
	let text = sanitizeText(reply).replace(/\s+/g, " ").trim();
	const quoted = WRAPPING_QUOTES.exec(text);
	if (quoted) text = (quoted[1] ?? quoted[2] ?? quoted[3] ?? "").trim();
	// Characters as the prompt states the limit: code points, so an emoji is one, not two UTF-16 units.
	if (!text || text.includes(SKIP_REPLY) || [...text].length > MAX_PREDICTION_LENGTH) return undefined;
	return text;
}

/**
 * Normalize an alternatives reply (one message per line, most likely first) to at most `max` distinct
 * lines, or `undefined` when the model skipped or nothing usable remains. List markers and wrapping
 * quotes are stripped per line; a leading preamble line ending in a colon, lines that ramble, repeat an
 * earlier one up to case and punctuation, or carry the skip reply are dropped.
 */
export function parseComposerPredictions(reply: string, max: number): string[] | undefined {
	const lines = reply
		.split(/\r?\n/)
		.map(raw => raw.replace(LIST_MARKER, ""))
		.filter(line => line.trim());
	const choices: string[] = [];
	const seen = new Set<string>();
	for (const [i, line] of lines.entries()) {
		if (choices.length === max) break;
		// A skip in place of the most likely message declines the whole prediction.
		if (choices.length === 0 && line.includes(SKIP_REPLY)) return undefined;
		const text = parseComposerPrediction(line);
		if (!text) continue;
		// "Here are some options:" introducing the alternatives below it, despite the prompt.
		if (i === 0 && i < lines.length - 1 && text.endsWith(":")) continue;
		// Lines with no letters or digits (an emoji, "?") fold to nothing; compare those verbatim.
		const key = text.toLowerCase().replace(NON_WORD, " ").trim() || text;
		if (seen.has(key)) continue;
		seen.add(key);
		choices.push(text);
	}
	return choices.length > 0 ? choices : undefined;
}

/** The reply's alternatives, or its single prediction as the only one when alternatives are off. */
function parseReply(reply: string, alternatives: boolean): string[] | undefined {
	if (alternatives) return parseComposerPredictions(reply, MAX_PREDICTION_CHOICES);
	const text = parseComposerPrediction(reply);
	return text === undefined ? undefined : [text];
}

/**
 * Composer predictions: once a turn completes, run an ephemeral side turn on
 * the session's model and context (the same prompt prefix, so it reads the
 * prompt cache) asking for the user's likely next message, or with
 * `composer.predictionAlternatives` up to four of them, then offer them in the
 * empty composer. Tab or Right inserts one; nothing is sent.
 * Opening a finished conversation ({@link catchUp}) offers the same prediction
 * for it, requesting one only when that conversation point has none yet.
 */
export class ComposerPredictionController {
	readonly #ctx: PredictionContext;
	readonly #deadlineMs: number | undefined;
	/** Metrics sink; the global provider when unset. */
	readonly #meterProvider: MeterProvider | undefined;
	#pending: PendingPrediction | undefined;
	#prediction: Prediction | undefined;
	/** The prediction kept across an idle compaction, re-keyed to the compacted history when it ends. */
	#heldForCompaction: Prediction | undefined;
	/** {@link hide} hides the settled prediction while another conversation is on screen; {@link catchUp} shows it again. */
	#hidden = false;

	/** `deadlineMs` overrides `composer.predictionTimeoutSeconds`. */
	constructor(ctx: PredictionContext, options: { deadlineMs?: number; meterProvider?: MeterProvider } = {}) {
		this.#ctx = ctx;
		this.#deadlineMs = options.deadlineMs;
		this.#meterProvider = options.meterProvider;
	}

	/** The prediction's alternatives for the conversation as it stands now, most likely first, if one is ready. */
	get choices(): readonly string[] | undefined {
		return this.#offered()?.choices;
	}

	/** Predict the next message for the turn that just completed, superseding any earlier prediction. */
	request(): void {
		this.cancel();
		if (!cfgComposerPredictions.get(this.#ctx.settings)) return;
		// A focused subagent's "user" is the parent agent, not the person at the composer.
		if (this.#ctx.focusedAgentId !== undefined) return;
		// A read-only collab guest cannot send what it would accept.
		if (this.#ctx.collabGuest?.readOnly) return;
		const session = this.#ctx.viewSession;
		// Any draft, even whitespace, keeps the ghost hidden (it shows only over a prefix of the
		// prediction), and a compaction would rewrite the history the prediction reads: skip the
		// billed request either way.
		const model = session.model;
		if (!model || session.isStreaming || session.isCompacting || this.#ctx.editor.getText()) return;
		const source: PredictionSource = {
			session,
			lastMessage: predictionAnchor(session),
			// The journal id: after `/fresh` or with an SDK provider id, `session.sessionId` is the
			// provider-facing id, which the usage ledger rejects.
			sessionId: session.sessionManager.getSessionId(),
			leafId: session.sessionManager.getLeafId(),
			model: `${model.provider}/${model.id}`,
		};
		const pending: PendingPrediction = { abort: new AbortController(), source };
		this.#pending = pending;
		void this.#run(pending, cfgComposerPredictionAlternatives.get(this.#ctx.settings));
	}

	/**
	 * Offer a prediction for a conversation the user just opened (startup resume, `/resume`,
	 * returning from a subagent) when its last turn finished. A conversation point that already
	 * has a prediction, or one on the way, is not requested again.
	 */
	catchUp(): void {
		const pending = this.#pending;
		if (pending && !this.#isCurrent(pending.source)) {
			pending.abort.abort();
			this.#pending = undefined;
		}
		const settings = this.#ctx.settings;
		if (!cfgComposerPredictions.get(settings) || !cfgComposerPredictionsOnResume.get(settings)) return;
		const last = predictionAnchor(this.#ctx.viewSession);
		if (last?.role !== "assistant" || !FOLLOWS_UP[last.stopReason]) return;
		if (this.#pending) return;
		const prediction = this.#prediction;
		if (prediction && this.#isCurrent(prediction.source)) {
			if (!this.#hidden) return;
			this.#hidden = false;
			if (prediction.choices) this.#ctx.ui.requestRender();
			return;
		}
		this.request();
	}

	/** The composer painted the current prediction; its first painted frame counts it as shown. */
	shown(): void {
		const prediction = this.#offered();
		if (!prediction?.choices || prediction.shownAt !== undefined) return;
		prediction.shownAt = performance.now();
		recordPredictionShown(prediction.source.model, prediction.choices.length, this.#meterProvider);
	}

	/** The user inserted the alternative at `rank` (Tab or Right); the last insert before retirement counts. */
	accepted(rank: number): void {
		const prediction = this.#offered();
		if (!prediction) return;
		// Inserted before any frame painted it: outside the shown population the rate is taken over.
		if (prediction.rank === undefined && prediction.shownAt !== undefined) {
			prediction.acceptDelayMs = performance.now() - prediction.shownAt;
		}
		prediction.rank = rank;
	}

	/**
	 * Abort the in-flight prediction for the conversation on screen and retire the shown one. Turn
	 * starts and resets in another conversation (a focused subagent's) leave the main session's
	 * request running and its prediction kept: both are for {@link catchUp}.
	 */
	cancel(): void {
		const pending = this.#pending;
		if (pending && pending.source.session === this.#ctx.viewSession) {
			pending.abort.abort();
			this.#pending = undefined;
		}
		const prediction = this.#prediction;
		if (!prediction) return;
		if (prediction.source.session !== this.#ctx.viewSession) {
			this.hide();
			return;
		}
		this.#retire(prediction);
	}

	/**
	 * An idle compaction is rewriting the viewed conversation's history while the user is away. The
	 * conversation they return to ends where it did, so a prediction for that point is kept and
	 * re-keyed to the compacted history by {@link compactionEnded} instead of being retired: idle
	 * compaction runs minutes after the turn, before most users come back, and used to take every
	 * such prediction with it. Anything else is cancelled as for other compactions.
	 */
	holdForCompaction(): void {
		const prediction = this.#prediction;
		if (!prediction?.choices || this.#hidden || !this.#isCurrent(prediction.source)) {
			this.cancel();
			return;
		}
		this.#heldForCompaction = prediction;
	}

	/**
	 * A compaction ended. A prediction held by {@link holdForCompaction} is re-keyed to the history the
	 * compaction left when that conversation is still on screen, idle, and in the same session file;
	 * otherwise it is retired. Turns that start meanwhile cancel it through {@link cancel} as usual.
	 */
	compactionEnded(): void {
		const held = this.#heldForCompaction;
		this.#heldForCompaction = undefined;
		if (!held || this.#prediction !== held) return;
		const { session } = held.source;
		const sessionManager = session.sessionManager;
		if (
			session !== this.#ctx.viewSession ||
			session.isStreaming ||
			session.isCompacting ||
			sessionManager.getSessionId() !== held.source.sessionId
		) {
			this.#retire(held);
			return;
		}
		held.source = { ...held.source, leafId: sessionManager.getLeafId(), lastMessage: predictionAnchor(session) };
		this.#ctx.ui.requestRender();
	}

	/** Hide the shown prediction while the view moves to another conversation; nothing is aborted or retired. */
	hide(): void {
		if (this.#hidden) return;
		this.#hidden = true;
		if (this.#prediction?.choices) this.#ctx.ui.requestRender();
	}

	/** Abort any in-flight prediction and retire the kept one, whichever conversation is on screen. */
	dispose(): void {
		this.#pending?.abort.abort();
		this.#pending = undefined;
		const prediction = this.#prediction;
		if (prediction) this.#retire(prediction);
		else this.#hidden = false;
	}

	/** Resolve the prediction's outcome for metrics and drop it. */
	#retire(prediction: Prediction): void {
		// Resolved on retirement, so an accepted prediction counts the alternative the user kept.
		const { source, choices, shownAt, rank, acceptDelayMs } = prediction;
		if (choices) {
			if (rank === undefined) {
				// Only a prediction the user saw can have been ignored.
				if (shownAt !== undefined) {
					recordPredictionResolved(
						{ result: "ignored" },
						source.model,
						choices.length,
						performance.now() - shownAt,
						this.#meterProvider,
					);
				}
			} else if (acceptDelayMs !== undefined) {
				recordPredictionResolved(
					{ result: "accepted", rank },
					source.model,
					choices.length,
					acceptDelayMs,
					this.#meterProvider,
				);
			}
		}
		this.#prediction = undefined;
		this.#heldForCompaction = undefined;
		this.#hidden = false;
		this.#ctx.ui.requestRender();
	}

	/** The settled prediction the composer may paint now: it has alternatives, is not hidden, and is for the conversation on screen. */
	#offered(): Prediction | undefined {
		const prediction = this.#prediction;
		if (!prediction?.choices || this.#hidden || !this.#isCurrent(prediction.source)) return undefined;
		return prediction;
	}

	async #run(pending: PendingPrediction, alternatives: boolean): Promise<void> {
		const { abort, source } = pending;
		const startedAt = performance.now();
		const deadlineMs =
			this.#deadlineMs ?? composerPredictionDeadlineMs(cfgComposerPredictionTimeoutSeconds.get(this.#ctx.settings));
		const deadline = AbortSignal.timeout(deadlineMs);
		// The view can be on a subagent, whose events never reach this session's cancel(): a turn or
		// compaction starting in the prediction's own session makes it obsolete, so stop paying for it.
		const unsubscribe = source.session.subscribe(event => {
			if (event.type === "agent_start" || event.type === "auto_compaction_start") abort.abort();
		});
		let outcome: PredictionOutcome;
		let offered: number | undefined;
		try {
			const { replyText } = await source.session.runEphemeralTurn({
				promptText: prompt.render(composerPredictionPrompt, {
					skip: SKIP_REPLY,
					maxLength: MAX_PREDICTION_LENGTH,
					choices: alternatives ? MAX_PREDICTION_CHOICES : undefined,
				}),
				maxTokens: source.session.ephemeralMaxTokensPreservesRequest() ? PREDICTION_MAX_TOKENS : undefined,
				minimizeEffort: true,
				signal: AbortSignal.any([abort.signal, deadline]),
				onUsage: message => this.#recordUsage(source, message),
			});
			const choices = parseReply(replyText, alternatives);
			outcome = this.#offer(pending, choices);
			if (outcome === "offered") offered = choices?.length;
		} catch (error) {
			outcome = abort.signal.aborted ? "cancelled" : deadline.aborted ? "timeout" : "error";
			if (outcome === "error") logger.debug("Composer prediction failed", { error: String(error) });
		} finally {
			unsubscribe();
			if (this.#pending === pending) this.#pending = undefined;
		}
		recordPredictionRequest(outcome, source.model, performance.now() - startedAt, offered, this.#meterProvider);
	}

	/**
	 * Settle the conversation point with the reply's alternatives when the request is still wanted,
	 * and offer them as the composer prediction when that conversation is on screen; returns how it
	 * settled. A reply that lands while a subagent is on screen is kept hidden until catch-up.
	 */
	#offer(pending: PendingPrediction, choices: string[] | undefined): PredictionOutcome {
		if (this.#pending !== pending) return "cancelled";
		const { source } = pending;
		if (!this.#isAtPoint(source)) return "stale";
		// Counted as shown by the composer's first frame that paints it (`shown()`), not here.
		this.#prediction = { choices, source, shownAt: undefined, acceptDelayMs: undefined, rank: undefined };
		this.#hidden = this.#ctx.viewSession !== source.session;
		if (!choices) return "skipped";
		if (!this.#hidden) this.#ctx.ui.requestRender();
		return "offered";
	}

	#recordUsage(source: PredictionSource, message: AssistantMessage): void {
		try {
			source.session.sessionManager.appendModelUsage(
				{
					purpose: USAGE_PURPOSE,
					api: message.api,
					provider: message.provider,
					model: message.model,
					usage: message.usage,
					stopReason: message.stopReason,
					errorMessage: message.errorMessage,
				},
				{ sessionId: source.sessionId, parentId: source.leafId },
			);
		} catch (error) {
			logger.debug("Failed to persist composer prediction usage", { error: String(error) });
		}
	}

	#isCurrent(source: PredictionSource): boolean {
		return this.#ctx.viewSession === source.session && this.#isAtPoint(source);
	}

	/** Whether the prediction's own conversation still ends where it was made, whichever is on screen. */
	#isAtPoint(source: PredictionSource): boolean {
		if (!this.#isUnchanged(source)) return false;
		const last = predictionAnchor(source.session);
		if (last === source.lastMessage) return true;
		// Reloading the open session (`/resume` of itself) rebuilds every message object; the point
		// is still current when the journal leaf is the same and the tail kept its role and timestamp.
		return (
			last !== undefined && last.role === source.lastMessage?.role && last.timestamp === source.lastMessage.timestamp
		);
	}

	/**
	 * Whether the journal still ends where the prediction branched. A compaction, branch summary,
	 * or `/tree` move appends or switches entries, so a hidden prediction for the old history is
	 * not offered again on catch-up even when the tail message survives the rewrite. Entries that
	 * leave the conversation as it was (usage, labels, titles, model switches, advisor cards) are skipped.
	 */
	#isUnchanged(source: PredictionSource): boolean {
		const sessionManager = source.session.sessionManager;
		if (sessionManager.getSessionId() !== source.sessionId) return false;
		let entry = sessionManager.getLeafEntry();
		while (entry && entry.id !== source.leafId && isNeutralEntry(entry)) {
			entry = entry.parentId ? sessionManager.getEntry(entry.parentId) : undefined;
		}
		return (entry?.id ?? null) === source.leafId;
	}
}
