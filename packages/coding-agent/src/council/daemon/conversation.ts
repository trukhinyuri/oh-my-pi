/**
 * Chat turns: Yuri's stored message → each persona of the chat runs its own
 * `CouncilBrain.respond` independently (group room: no shared drafts, no
 * consensus round) → persona messages streamed into the durable chat store and
 * published as `chat` events. Perception context obeys I14: on the cloud
 * install, events from company/local-only windows never reach the brain.
 */
import { logger } from "@oh-my-pi/pi-utils";
import type { BrainInput, CouncilBrain } from "../contracts";
import type { CouncilEvent } from "../ipc-protocol";
import type {
	ChatCard,
	ChatMessage,
	Install,
	PerceptionEvent,
	Persona,
	PersonaActivity,
	PositionChange,
} from "../types";
import type { ChatStore } from "./chat-store";

export interface PerceivedEvent {
	event: PerceptionEvent;
	localOnly: boolean;
}

/** Recent perception kept in memory for conversational context (never persisted here). */
export class PerceptionBuffer {
	#items: PerceivedEvent[] = [];
	readonly #max: number;
	readonly #maxAgeMs: number;

	constructor(max = 50, maxAgeMs = 10 * 60_000) {
		this.#max = max;
		this.#maxAgeMs = maxAgeMs;
	}

	push(items: PerceivedEvent[]): void {
		this.#items.push(...items);
		if (this.#items.length > this.#max) this.#items = this.#items.slice(-this.#max);
	}

	/** I14: the cloud install never sees local-only (company app) observations. */
	forInstall(install: Install, now = Date.now()): PerceivedEvent[] {
		return this.#items.filter(
			i => now - Date.parse(i.event.at) <= this.#maxAgeMs && (install === "local" || !i.localOnly),
		);
	}

	clear(): void {
		this.#items = [];
	}
}

export interface ConversationDeps {
	install: Install;
	brain: CouncilBrain;
	chats: ChatStore;
	personas: (ids: string[]) => Promise<Persona[]>;
	perception: PerceptionBuffer;
	publish: (event: CouncilEvent) => void;
	isPaused: (personaId: string) => boolean;
}

export class ConversationEngine {
	readonly #d: ConversationDeps;
	#queues = new Map<string, Promise<void>>();
	#aborts = new Map<string, AbortController>();

	constructor(deps: ConversationDeps) {
		this.#d = deps;
	}

	/** Queue processing of a stored Yuri message; per-chat FIFO. */
	enqueue(message: ChatMessage, channel: BrainInput["channel"]): Promise<void> {
		const prev = this.#queues.get(message.chatId) ?? Promise.resolve();
		const next = prev
			.then(() => this.#process(message, channel))
			.catch(error => {
				logger.error("council: chat turn failed", { chatId: message.chatId, error: String(error) });
			});
		this.#queues.set(message.chatId, next);
		return next;
	}

	stop(chatId: string): boolean {
		const ctl = this.#aborts.get(chatId);
		ctl?.abort();
		return Boolean(ctl);
	}

	stopAll(): void {
		for (const ctl of this.#aborts.values()) ctl.abort();
	}

	#activity(personaId: string, activity: PersonaActivity, detail?: string): void {
		this.#d.publish({ topic: "activity", personaId, activity, ...(detail ? { detail } : {}) });
	}

	async #process(message: ChatMessage, channel: BrainInput["channel"]): Promise<void> {
		const { chats, publish } = this.#d;
		const chat = chats.getChat(message.chatId);
		const ctl = new AbortController();
		this.#aborts.set(chat.id, ctl);
		try {
			const delivered = await chats.updateMessage(message.id, { status: "delivered" });
			publish({ topic: "chat", message: delivered });
			const perceived = this.#d.perception.forInstall(this.#d.install);
			const personas = (await this.#d.personas(chat.personaIds)).filter(p => !this.#d.isPaused(p.id));
			await Promise.all(personas.map(p => this.#personaTurn(p, message, channel, perceived, ctl.signal)));
			const processed = await chats.updateMessage(message.id, { status: "processed" });
			publish({ topic: "chat", message: processed });
		} finally {
			if (this.#aborts.get(chat.id) === ctl) this.#aborts.delete(chat.id);
		}
	}

	async #personaTurn(
		persona: Persona,
		message: ChatMessage,
		channel: BrainInput["channel"],
		perceived: PerceivedEvent[],
		signal: AbortSignal,
	): Promise<void> {
		const { chats, publish } = this.#d;
		const residency = perceived.some(p => p.localOnly || p.event.secretHit) ? ("desktop_only" as const) : undefined;
		let reply: ChatMessage | null = null;
		const write = async (patch: Partial<ChatMessage>) => {
			reply = reply
				? await chats.updateMessage(reply.id, patch)
				: await chats.appendPersonaMessage(message.chatId, persona.id, {
						replyTo: message.id,
						...(residency ? { residency } : {}),
						...patch,
					});
			publish({ topic: "chat", message: reply });
		};
		let text = "";
		const cards: ChatCard[] = [];
		try {
			for await (const out of this.#d.brain.respond({
				persona,
				install: this.#d.install,
				chatId: message.chatId,
				message,
				channel,
				recentPerception: perceived.map(p => p.event),
				signal,
			})) {
				if (signal.aborted) break;
				switch (out.type) {
					case "activity":
						this.#activity(persona.id, out.activity, out.detail);
						break;
					case "verdict_chip":
						await write({
							verdictChip: {
								issueId: out.issueId,
								choice: out.verdict.choice,
								label: out.label,
								confidence: out.verdict.confidence,
							},
						});
						break;
					case "say_sentence":
						if (out.text) text += (text ? " " : "") + out.text;
						await write({ text, status: out.final ? "sent" : "pending" });
						break;
					case "card": {
						const card = out.card;
						// The brain's own position card carries the reason; it replaces the bare marker made for the
						// same change from its position_change output, so the message shows one row per change.
						const marker =
							card.type === "position_change"
								? cards.findIndex(
										c => c.type === "position_change" && samePositionChange(c.change, card.change),
									)
								: -1;
						if (marker === -1) cards.push(card);
						else cards[marker] = card;
						await write({ cards: [...cards] });
						break;
					}
					case "position_change": {
						const change = out.change;
						if (cards.some(c => c.type === "position_change" && samePositionChange(c.change, change))) break;
						// No explanation is invented here: the GUI words the row from `change`; a reason comes only
						// from the brain's card.
						cards.push({
							type: "position_change",
							id: `${change.issueId}:${change.at}`,
							change,
							explanation: "",
						});
						await write({ cards: [...cards] });
						break;
					}
					case "error":
						await write({ text: text ? `${text}\n\n⚠ ${out.message}` : `⚠ ${out.message}`, status: "sent" });
						break;
				}
			}
			if (reply && (reply as ChatMessage).status !== "sent") await write({ status: "sent" });
		} finally {
			this.#activity(persona.id, signal.aborted ? "idle" : "done");
		}
	}
}

function samePositionChange(a: PositionChange, b: PositionChange): boolean {
	return a.personaId === b.personaId && a.issueId === b.issueId && a.at === b.at;
}
