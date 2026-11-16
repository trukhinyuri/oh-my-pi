// Council GUI persistence in the desktop's userData directory (0600 files, atomic writes):
// - snapshot: last known personas/chats/last messages/status so the chat list paints on cold start without the daemon
//   (spec §12 GUI gate: chat list ≤ 2 s cold, never waits on models);
// - outbox: chat.send requests not yet acknowledged by the daemon; resent with the same clientMessageId after
//   reconnect (the daemon treats clientMessageId as idempotent), so no user message is lost.

import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";

const SNAPSHOT_VERSION = 1;
const LAST_MESSAGES_PER_CHAT = 30;

async function writeAtomic(file, text) {
	await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
	await fsp.writeFile(tmp, text, { mode: 0o600 });
	await fsp.rename(tmp, file);
}

function readJsonSync(file) {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return null;
	}
}

export function emptySnapshot(install) {
	return {
		version: SNAPSHOT_VERSION,
		install,
		savedAt: null,
		personas: [],
		chats: [],
		messages: {},
		status: null,
		settings: {},
	};
}

export class CouncilCache {
	#dir;
	#snapshot;
	#outbox;
	#saveTimer = null;
	#saving = Promise.resolve();

	constructor(dir, install = "main") {
		this.#dir = dir;
		const loaded = readJsonSync(this.snapshotPath);
		this.#snapshot =
			loaded && loaded.version === SNAPSHOT_VERSION
				? { ...emptySnapshot(install), ...loaded }
				: emptySnapshot(install);
		const outbox = readJsonSync(this.outboxPath);
		this.#outbox = Array.isArray(outbox) ? outbox : [];
	}

	get snapshotPath() {
		return path.join(this.#dir, "council-snapshot.json");
	}

	get outboxPath() {
		return path.join(this.#dir, "council-outbox.json");
	}

	get snapshot() {
		return this.#snapshot;
	}

	get outbox() {
		return this.#outbox;
	}

	/** Applies the result of a successful daemon call to the snapshot. */
	applyResult(method, params, result) {
		const snap = this.#snapshot;
		switch (method) {
			case "council.persona.list":
				snap.personas = result;
				break;
			case "council.persona.upsert":
			case "council.persona.duplicate":
			case "council.persona.rollback":
			case "council.persona.get":
				snap.personas = upsertById(snap.personas, result);
				break;
			case "council.chat.list":
				snap.chats = result;
				break;
			case "council.chat.create":
				snap.chats = upsertById(snap.chats, result);
				break;
			case "council.chat.history":
				if (!params?.before && Array.isArray(result)) {
					snap.messages[params.chatId] = result.slice(-LAST_MESSAGES_PER_CHAT);
				}
				break;
			case "council.chat.send":
			case "council.chat.edit":
			case "council.chat.react":
			case "council.chat.pin":
			case "council.chat.star":
				this.applyMessage(result);
				return;
			case "council.status":
				snap.status = result;
				break;
			default:
				return;
		}
		this.#scheduleSave();
	}

	applyEvent(event) {
		if (event?.topic === "chat" && event.message) this.applyMessage(event.message);
		else if (event?.topic === "status" && event.status) {
			this.#snapshot.status = event.status;
			this.#scheduleSave();
		}
	}

	applyMessage(message) {
		if (!message?.chatId) return;
		const list = this.#snapshot.messages[message.chatId] ?? [];
		this.#snapshot.messages[message.chatId] = upsertById(list, message).slice(-LAST_MESSAGES_PER_CHAT);
		const chat = this.#snapshot.chats.find(c => c.id === message.chatId);
		if (chat && (!chat.lastMessageAt || chat.lastMessageAt <= message.at)) chat.lastMessageAt = message.at;
		this.#scheduleSave();
	}

	setSetting(key, value) {
		this.#snapshot.settings = { ...this.#snapshot.settings, [key]: value };
		this.#scheduleSave();
	}

	setInstall(install) {
		if (this.#snapshot.install === install) return;
		this.#snapshot = { ...emptySnapshot(install), settings: this.#snapshot.settings };
		this.#scheduleSave();
	}

	async enqueue(params) {
		this.#outbox = [...this.#outbox.filter(p => p.clientMessageId !== params.clientMessageId), params];
		await this.#saveOutbox();
	}

	async acknowledge(clientMessageId) {
		const before = this.#outbox.length;
		this.#outbox = this.#outbox.filter(p => p.clientMessageId !== clientMessageId);
		if (this.#outbox.length !== before) await this.#saveOutbox();
	}

	#saveOutbox() {
		this.#saving = this.#saving
			.then(() => writeAtomic(this.outboxPath, JSON.stringify(this.#outbox)))
			.catch(() => {});
		return this.#saving;
	}

	#scheduleSave() {
		this.#snapshot.savedAt = new Date().toISOString();
		clearTimeout(this.#saveTimer);
		this.#saveTimer = setTimeout(() => {
			this.#saveTimer = null;
			this.flush();
		}, 250);
	}

	flush() {
		const text = JSON.stringify(this.#snapshot);
		this.#saving = this.#saving.then(() => writeAtomic(this.snapshotPath, text)).catch(() => {});
		return this.#saving;
	}

	flushSync() {
		clearTimeout(this.#saveTimer);
		try {
			fs.mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
			const tmp = `${this.snapshotPath}.${process.pid}.tmp`;
			fs.writeFileSync(tmp, JSON.stringify(this.#snapshot), { mode: 0o600 });
			fs.renameSync(tmp, this.snapshotPath);
		} catch {
			// best effort at shutdown
		}
	}
}

function upsertById(list, item) {
	if (!item?.id) return list;
	const index = list.findIndex(x => x.id === item.id);
	if (index === -1) return [...list, item];
	const next = list.slice();
	next[index] = item;
	return next;
}
