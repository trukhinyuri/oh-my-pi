/**
 * Per-action approvals (I10): a submit keystroke, a draft to send or any other
 * consequential action becomes an approval card in the persona's chat and
 * waits until Yuri resolves it with `council.card.resolve` (presence tier).
 * Unresolved cards expire as rejected; nothing proceeds on silence.
 */
import * as crypto from "node:crypto";
import type { ChatCard, ChatMessage } from "../types";
import type { ApprovalGate } from "../drivers/computer-use";
import type { ChatStore } from "./chat-store";

interface Waiter {
	messageId: string;
	resolve: (approved: boolean, answer?: string) => void;
	timer: Timer;
}

export class ApprovalCards implements ApprovalGate {
	readonly #chats: ChatStore;
	readonly #chatFor: (joinId: string) => { chatId: string; personaId: string } | null;
	readonly #publish: (message: ChatMessage) => void;
	readonly #timeoutMs: number;
	#waiters = new Map<string, Waiter>();

	constructor(opts: {
		chats: ChatStore;
		chatFor: (joinId: string) => { chatId: string; personaId: string } | null;
		publish: (message: ChatMessage) => void;
		timeoutMs?: number;
	}) {
		this.#chats = opts.chats;
		this.#chatFor = opts.chatFor;
		this.#publish = opts.publish;
		this.#timeoutMs = opts.timeoutMs ?? 10 * 60_000;
	}

	async request(action: { joinId: string; kind: "submit" | "key"; detail: string }): Promise<boolean> {
		const target = this.#chatFor(action.joinId);
		if (!target) return false;
		const card: ChatCard = {
			type: "approval",
			id: crypto.randomUUID(),
			action: action.kind === "submit" ? "Отправить в сессию (Enter)" : `Нажать ${action.detail}`,
			payload: { joinId: action.joinId, detail: action.detail },
			state: "pending",
		};
		const { approved } = await this.ask(target.chatId, target.personaId, card);
		return approved;
	}

	/** Post a card and wait for Yuri's decision. */
	async ask(chatId: string, personaId: string, card: ChatCard): Promise<{ approved: boolean; answer?: string }> {
		const message = await this.#chats.appendPersonaMessage(chatId, personaId, { text: "", cards: [card] });
		this.#publish(message);
		const { promise, resolve } = Promise.withResolvers<{ approved: boolean; answer?: string }>();
		const timer = setTimeout(() => void this.resolve(card.id, "reject"), this.#timeoutMs);
		this.#waiters.set(card.id, {
			messageId: message.id,
			resolve: (approved, answer) => resolve({ approved, answer }),
			timer,
		});
		return promise;
	}

	/** `council.card.resolve`: update the stored card and release the waiter. */
	async resolve(cardId: string, decision: "approve" | "reject" | "answer", answer?: string): Promise<boolean> {
		const waiter = this.#waiters.get(cardId);
		if (!waiter) return false;
		this.#waiters.delete(cardId);
		clearTimeout(waiter.timer);
		const message = this.#chats.getMessage(waiter.messageId);
		const cards = (message.cards ?? []).map(c => {
			if (c.id !== cardId) return c;
			if (c.type === "approval" || c.type === "draft")
				return { ...c, state: decision === "approve" ? ("approved" as const) : ("rejected" as const) };
			if (c.type === "question") return { ...c, answer };
			return c;
		});
		const updated = await this.#chats.updateMessage(message.id, { cards });
		this.#publish(updated);
		waiter.resolve(decision === "approve" || (decision === "answer" && Boolean(answer)), answer);
		return true;
	}

	rejectAll(): void {
		for (const id of Array.from(this.#waiters.keys())) void this.resolve(id, "reject");
	}
}
