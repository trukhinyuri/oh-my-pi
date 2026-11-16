/**
 * Chat turns turn brain position output into exactly one position row per change: the brain's own card (with its
 * reason) replaces the marker made from its position_change output, and no placeholder explanation is invented.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { BrainOutput } from "@oh-my-pi/pi-coding-agent/council/contracts";
import { ChatStore } from "@oh-my-pi/pi-coding-agent/council/daemon/chat-store";
import { ConversationEngine, PerceptionBuffer } from "@oh-my-pi/pi-coding-agent/council/daemon/conversation";
import type { ChatCard, ChatMessage, PositionChange } from "@oh-my-pi/pi-coding-agent/council/types";
import { makePersona } from "./eval-fakes";

const persona = makePersona({ id: "vera", name: "Вера" });
const at = "2026-10-31T20:21:23.240Z";
const argument: PositionChange = {
	personaId: "vera",
	issueId: "iss_ceph",
	from: 1,
	to: 0,
	at,
	deltaType: "argument",
	causeEvidenceIds: ["ev_snapshots"],
};
const initial: PositionChange = {
	personaId: "vera",
	issueId: "iss_days",
	from: null,
	to: 1,
	at,
	deltaType: "initial",
	causeEvidenceIds: ["vrun_1", "ev_calendar"],
};
const argumentCard: ChatCard = {
	type: "position_change",
	id: "card_brain",
	change: argument,
	explanation: "Позиция изменилась из-за argument: снапшоты занимают 9%, не 20%",
};

describe("conversation: position rows", () => {
	let dir: string;
	let chats: ChatStore;
	let chatId: string;

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "council-conv-"));
		chats = new ChatStore(path.join(dir, "chats.json"), path.join(dir, "messages"));
		chatId = chats.createChat("direct", ["vera"], "Вера").id;
	});

	afterEach(() => {
		fs.rmSync(dir, { recursive: true, force: true });
	});

	async function turn(outputs: BrainOutput[]): Promise<ChatMessage> {
		const engine = new ConversationEngine({
			install: "main",
			brain: {
				async *respond() {
					yield* outputs;
				},
				considerProactive: async () => null,
			},
			chats,
			personas: async () => [persona],
			perception: new PerceptionBuffer(),
			publish: () => {},
			isPaused: () => false,
		});
		const { message } = await chats.appendUserMessage(chatId, { text: "Хватит места?" }, crypto.randomUUID());
		await engine.enqueue(message, "gui_composer");
		const reply = chats.history(chatId, 10).find(m => m.author.type === "persona");
		if (!reply) throw new Error("no persona reply stored");
		return reply;
	}

	const positionRows = (m: ChatMessage) => (m.cards ?? []).filter(c => c.type === "position_change");

	it("a non-initial delta with the brain's card yields exactly one row, carrying the brain's reason", async () => {
		const reply = await turn([
			{ type: "position_change", change: argument },
			{ type: "card", card: argumentCard },
			{ type: "say_sentence", text: "Вывод тот же.", final: true },
		]);
		expect(positionRows(reply)).toEqual([argumentCard]);
	});

	it("the brain's card arriving first is not duplicated by the later position_change", async () => {
		const reply = await turn([
			{ type: "card", card: argumentCard },
			{ type: "position_change", change: argument },
			{ type: "say_sentence", text: "Вывод тот же.", final: true },
		]);
		expect(positionRows(reply)).toEqual([argumentCard]);
	});

	it("an initial position without a brain card becomes one row with no invented explanation", async () => {
		const reply = await turn([
			{ type: "position_change", change: initial },
			{ type: "say_sentence", text: "Девять.", final: true },
		]);
		expect(positionRows(reply)).toEqual([
			{ type: "position_change", id: `${initial.issueId}:${initial.at}`, change: initial, explanation: "" },
		]);
	});
});
