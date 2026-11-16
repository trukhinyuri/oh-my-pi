/**
 * Durable chat storage (spec §12 Reliability: zero lost user/persona messages).
 * Messages are event-sourced into `messages/<chatId>.jsonl` (each line is the
 * full current snapshot of one message; the last line per id wins), written
 * and fsynced before any acknowledgement. `clientMessageId` makes
 * `chat.send` idempotent across reconnects and daemon restarts. User messages
 * that never reached `processed` are the outbox replayed after a restart.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Chat, ChatMessage } from "../types";
import { appendJsonl, readJson, readJsonl, writeJsonAtomic } from "./jsonl";

/** The group room every persona joins once there are two of them. */
export const COUNCIL_ROOM_ID = "council-room";
export const COUNCIL_ROOM_TITLE = "Совет";

interface StoredMessage {
	message: ChatMessage;
	clientMessageId?: string;
	deleted?: boolean;
}

export class ChatStore {
	readonly #chatsFile: string;
	readonly #dir: string;
	#chats = new Map<string, Chat>();
	#messages = new Map<string, Map<string, StoredMessage>>();
	#byClientId = new Map<string, string>();
	#messageChat = new Map<string, string>();

	constructor(chatsFile: string, messagesDir: string) {
		this.#chatsFile = chatsFile;
		this.#dir = messagesDir;
		fs.mkdirSync(messagesDir, { recursive: true, mode: 0o700 });
		for (const chat of readJson<Chat[]>(chatsFile, [])) this.#chats.set(chat.id, chat);
	}

	listChats(): Chat[] {
		return [...this.#chats.values()].sort((a, b) => (b.lastMessageAt ?? "").localeCompare(a.lastMessageAt ?? ""));
	}

	getChat(chatId: string): Chat {
		const chat = this.#chats.get(chatId);
		if (!chat) throw new Error(`unknown chat ${chatId}`);
		return chat;
	}

	findDirectChat(personaId: string): Chat | undefined {
		return [...this.#chats.values()].find(c => c.kind === "direct" && c.personaIds[0] === personaId);
	}

	createChat(kind: Chat["kind"], personaIds: string[], title: string): Chat {
		if (personaIds.length === 0) throw new Error("a chat needs at least one persona");
		if (kind === "direct" && personaIds.length !== 1) throw new Error("a direct chat has exactly one persona");
		if (kind === "direct") {
			const existing = this.findDirectChat(personaIds[0]);
			if (existing) return existing;
		}
		const chat: Chat = {
			id: crypto.randomUUID(),
			kind,
			personaIds,
			title,
			pinned: false,
			muted: false,
			unread: 0,
			needsAttention: false,
		};
		this.#chats.set(chat.id, chat);
		this.#persistChats();
		return chat;
	}

	updateChat(chatId: string, patch: Partial<Omit<Chat, "id" | "kind" | "personaIds">>): Chat {
		const chat = { ...this.getChat(chatId), ...patch };
		this.#chats.set(chatId, chat);
		this.#persistChats();
		return chat;
	}

	/**
	 * Every persona appears in the chat list: exactly one direct chat per persona
	 * (titled with its name), and with two or more visible personas one group room
	 * "Совет" holding all of them. Idempotent; returns whether anything changed.
	 */
	syncPersonaChats(personas: Array<{ id: string; name: string; hidden?: boolean }>): boolean {
		let changed = false;
		for (const p of personas) {
			const direct = this.findDirectChat(p.id);
			if (!direct) {
				this.createChat("direct", [p.id], p.name);
				changed = true;
			} else if (direct.title !== p.name && direct.title === p.id) {
				// Chats created before the persona was known carry the id as title.
				this.updateChat(direct.id, { title: p.name });
				changed = true;
			}
		}
		const members = personas.filter(p => !p.hidden).map(p => p.id);
		const room = this.#chats.get(COUNCIL_ROOM_ID);
		if (members.length >= 2) {
			if (!room) {
				this.#chats.set(COUNCIL_ROOM_ID, {
					id: COUNCIL_ROOM_ID,
					kind: "group",
					personaIds: members,
					title: COUNCIL_ROOM_TITLE,
					pinned: false,
					muted: false,
					unread: 0,
					needsAttention: false,
				});
				changed = true;
			} else if (room.personaIds.length !== members.length || room.personaIds.some((id, i) => id !== members[i])) {
				this.#chats.set(COUNCIL_ROOM_ID, { ...room, personaIds: members });
				changed = true;
			}
		}
		if (changed) this.#persistChats();
		return changed;
	}

	#load(chatId: string): Map<string, StoredMessage> {
		let map = this.#messages.get(chatId);
		if (map) return map;
		map = new Map();
		for (const rec of readJsonl<StoredMessage>(this.#file(chatId))) {
			map.set(rec.message.id, rec);
			this.#messageChat.set(rec.message.id, chatId);
			if (rec.clientMessageId) this.#byClientId.set(rec.clientMessageId, rec.message.id);
		}
		this.#messages.set(chatId, map);
		return map;
	}

	#file(chatId: string): string {
		if (!/^[A-Za-z0-9-]+$/.test(chatId)) throw new Error("invalid chat id");
		return path.join(this.#dir, `${chatId}.jsonl`);
	}

	/** Idempotent append of Yuri's message; a repeated clientMessageId returns the stored message. */
	async appendUserMessage(
		chatId: string,
		input: Pick<ChatMessage, "text" | "replyTo" | "threadId" | "attachments" | "voiceNote">,
		clientMessageId: string,
	): Promise<{ message: ChatMessage; duplicate: boolean }> {
		this.getChat(chatId);
		this.#load(chatId);
		const existingId = this.#byClientId.get(clientMessageId);
		if (existingId) {
			const rec = this.#messages.get(this.#messageChat.get(existingId) ?? chatId)?.get(existingId);
			if (rec) return { message: rec.message, duplicate: true };
		}
		const message: ChatMessage = {
			id: crypto.randomUUID(),
			chatId,
			author: { type: "yuri" },
			at: new Date().toISOString(),
			text: input.text,
			status: "sent",
			reactions: {},
			aiGenerated: false,
			...(input.replyTo ? { replyTo: input.replyTo } : {}),
			...(input.threadId ? { threadId: input.threadId } : {}),
			...(input.attachments?.length ? { attachments: input.attachments } : {}),
			...(input.voiceNote ? { voiceNote: input.voiceNote } : {}),
		};
		await this.#write({ message, clientMessageId });
		return { message, duplicate: false };
	}

	async appendPersonaMessage(
		chatId: string,
		personaId: string,
		patch: Partial<Omit<ChatMessage, "id" | "chatId" | "author" | "aiGenerated">>,
	): Promise<ChatMessage> {
		this.getChat(chatId);
		this.#load(chatId);
		const message: ChatMessage = {
			id: crypto.randomUUID(),
			chatId,
			author: { type: "persona", personaId },
			at: new Date().toISOString(),
			text: "",
			status: "sent",
			reactions: {},
			// I12: every persona output carries ai_generated metadata.
			aiGenerated: true,
			...patch,
		};
		await this.#write({ message });
		return message;
	}

	getMessage(messageId: string): ChatMessage {
		const chatId = this.#messageChat.get(messageId);
		const rec = chatId ? this.#load(chatId).get(messageId) : undefined;
		if (!rec || rec.deleted) throw new Error(`unknown message ${messageId}`);
		return rec.message;
	}

	async updateMessage(
		messageId: string,
		patch: Partial<Omit<ChatMessage, "id" | "chatId" | "author">>,
	): Promise<ChatMessage> {
		const chatId = this.#messageChat.get(messageId);
		if (!chatId) throw new Error(`unknown message ${messageId}`);
		const rec = this.#load(chatId).get(messageId);
		if (!rec || rec.deleted) throw new Error(`unknown message ${messageId}`);
		const message: ChatMessage = { ...rec.message, ...patch };
		await this.#write({ ...rec, message });
		return message;
	}

	history(chatId: string, limit: number, before?: string): ChatMessage[] {
		const all = [...this.#load(chatId).values()]
			.filter(r => !r.deleted && !isExpired(r.message))
			.map(r => r.message)
			.sort((a, b) => a.at.localeCompare(b.at));
		const end = before ? all.findIndex(m => m.id === before) : all.length;
		const stop = end < 0 ? all.length : end;
		return all.slice(Math.max(0, stop - Math.max(1, Math.min(limit, 500))), stop);
	}

	/** Messages from Yuri that were stored but not yet answered: replayed after a restart. */
	unprocessed(): ChatMessage[] {
		const out: ChatMessage[] = [];
		for (const chat of this.#chats.values()) {
			for (const rec of this.#load(chat.id).values()) {
				if (!rec.deleted && rec.message.author.type === "yuri" && rec.message.status !== "processed") {
					out.push(rec.message);
				}
			}
		}
		return out.sort((a, b) => a.at.localeCompare(b.at));
	}

	search(query: string, limit = 50): ChatMessage[] {
		const q = query.toLowerCase();
		const hits: ChatMessage[] = [];
		for (const chat of this.#chats.values()) {
			for (const rec of this.#load(chat.id).values()) {
				if (rec.deleted || isExpired(rec.message)) continue;
				if (rec.message.text.toLowerCase().includes(q)) hits.push(rec.message);
			}
		}
		return hits.sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit);
	}

	async #write(rec: StoredMessage): Promise<void> {
		const chatId = rec.message.chatId;
		await appendJsonl(this.#file(chatId), rec);
		this.#load(chatId).set(rec.message.id, rec);
		this.#messageChat.set(rec.message.id, chatId);
		if (rec.clientMessageId) this.#byClientId.set(rec.clientMessageId, rec.message.id);
		const chat = this.#chats.get(chatId);
		if (chat && (!chat.lastMessageAt || chat.lastMessageAt < rec.message.at)) {
			this.#chats.set(chatId, { ...chat, lastMessageAt: rec.message.at });
			this.#persistChats();
		}
	}

	#persistChats(): void {
		writeJsonAtomic(this.#chatsFile, [...this.#chats.values()]);
	}
}

function isExpired(message: ChatMessage): boolean {
	return message.expiresAt !== undefined && Date.parse(message.expiresAt) <= Date.now();
}
