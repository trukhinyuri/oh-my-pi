/**
 * Import Yuri's conversation history from ChatGPT or Claude exports (spec §7): his own turns become
 * `relationship` memory of kind `yuri_said` — what he talked about, never knowledge and never V (I6).
 * Assistant turns are not imported: they are another model's claims, not Yuri's words.
 *
 * Formats (official account exports, `conversations.json`):
 * - ChatGPT: `[{ title, create_time, mapping: { <id>: { message: { author: { role }, content: { parts }, create_time } } } }]`
 * - Claude:  `[{ uuid, name, created_at, chat_messages: [{ sender: "human"|"assistant", text, content: [{ type, text }], created_at }] }]`
 */
import * as fs from "node:fs/promises";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { MemoryStore } from "../contracts";

export interface ImportedConversation {
	id: string;
	title: string;
	startedAt: string;
	turns: Array<{ at: string; text: string }>;
}

function epochToIso(value: unknown): string | undefined {
	return typeof value === "number" && Number.isFinite(value) ? new Date(value * 1000).toISOString() : undefined;
}

function isoOrUndefined(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const time = Date.parse(value);
	return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

export function parseChatGptExport(json: unknown): ImportedConversation[] {
	if (!Array.isArray(json)) throw new Error("ChatGPT export: expected the array in conversations.json");
	const out: ImportedConversation[] = [];
	for (const conv of json) {
		if (!isRecord(conv) || !isRecord(conv.mapping)) continue;
		const turns: Array<{ at: string; text: string }> = [];
		for (const node of Object.values(conv.mapping)) {
			if (!isRecord(node) || !isRecord(node.message)) continue;
			const message = node.message;
			if (!isRecord(message.author) || message.author.role !== "user") continue;
			const parts = isRecord(message.content) && Array.isArray(message.content.parts) ? message.content.parts : [];
			const text = parts
				.filter((part): part is string => typeof part === "string")
				.join("\n")
				.trim();
			if (!text) continue;
			turns.push({
				at: epochToIso(message.create_time) ?? epochToIso(conv.create_time) ?? new Date(0).toISOString(),
				text,
			});
		}
		if (turns.length === 0) continue;
		turns.sort((a, b) => a.at.localeCompare(b.at));
		out.push({
			id:
				typeof conv.id === "string"
					? conv.id
					: typeof conv.conversation_id === "string"
						? conv.conversation_id
						: turns[0].at,
			title: typeof conv.title === "string" && conv.title.trim() ? conv.title.trim() : "ChatGPT conversation",
			startedAt: epochToIso(conv.create_time) ?? turns[0].at,
			turns,
		});
	}
	return out;
}

export function parseClaudeExport(json: unknown): ImportedConversation[] {
	if (!Array.isArray(json)) throw new Error("Claude export: expected the array in conversations.json");
	const out: ImportedConversation[] = [];
	for (const conv of json) {
		if (!isRecord(conv) || !Array.isArray(conv.chat_messages)) continue;
		const turns: Array<{ at: string; text: string }> = [];
		for (const message of conv.chat_messages) {
			if (!isRecord(message) || message.sender !== "human") continue;
			const blocks = Array.isArray(message.content)
				? message.content
						.filter(isRecord)
						.filter(block => block.type === "text" && typeof block.text === "string")
						.map(block => String(block.text))
				: [];
			const text = (
				blocks.length > 0 ? blocks.join("\n") : typeof message.text === "string" ? message.text : ""
			).trim();
			if (!text) continue;
			turns.push({
				at: isoOrUndefined(message.created_at) ?? isoOrUndefined(conv.created_at) ?? new Date(0).toISOString(),
				text,
			});
		}
		if (turns.length === 0) continue;
		turns.sort((a, b) => a.at.localeCompare(b.at));
		out.push({
			id: typeof conv.uuid === "string" ? conv.uuid : turns[0].at,
			title: typeof conv.name === "string" && conv.name.trim() ? conv.name.trim() : "Claude conversation",
			startedAt: isoOrUndefined(conv.created_at) ?? turns[0].at,
			turns,
		});
	}
	return out;
}

/** One relationship item per conversation, holding Yuri's turns in order. Returns the number written. */
export async function importChatExport(
	memory: Pick<MemoryStore, "write">,
	personaIds: readonly string[],
	sourcePath: string,
	source: "chatgpt" | "claude",
): Promise<{ imported: number; conversations: number }> {
	if (personaIds.length === 0) throw new Error("import needs at least one persona to remember it");
	const json: unknown = JSON.parse(await fs.readFile(sourcePath, "utf8"));
	const conversations = source === "chatgpt" ? parseChatGptExport(json) : parseClaudeExport(json);
	let imported = 0;
	for (const conv of conversations) {
		const text = [
			`${source === "chatgpt" ? "ChatGPT" : "Claude"}: «${conv.title}»`,
			...conv.turns.map(turn => `- ${turn.text}`),
		].join("\n");
		for (const personaId of personaIds) {
			await memory.write({
				personaId,
				partition: "relationship",
				text,
				source: `${source}:${conv.id}`,
				kind: "yuri_said",
				validFrom: conv.startedAt,
				legalBasis: "self",
				authoredBy: "yuri",
			});
			imported++;
		}
	}
	return { imported, conversations: conversations.length };
}
