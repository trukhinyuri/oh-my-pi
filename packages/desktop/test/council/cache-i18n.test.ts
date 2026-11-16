/**
 * §12 GUI gate support: the snapshot cache makes the chat list paintable before the daemon answers, and the
 * durable outbox keeps unacknowledged sends across restarts. Also RU/EN string completeness.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CouncilCache } from "../../electron/council-cache.mjs";
import { en, ru } from "../../src/council/i18n";

let dir: string;
beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "council-cache-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("council snapshot cache", () => {
	test("persists personas, chats and recent messages; a new instance reads them synchronously", async () => {
		const cache = new CouncilCache(dir, "main");
		cache.applyResult("council.persona.list", {}, [{ id: "vera", name: "Вера" }]);
		cache.applyResult("council.chat.list", {}, [
			{ id: "chat-vera", personaIds: ["vera"], lastMessageAt: "2026-10-31T08:00:00Z" },
		]);
		cache.applyMessage({ id: "m1", chatId: "chat-vera", at: "2026-10-31T09:00:00Z", text: "hi" });
		await cache.flush();
		const stat = fs.statSync(cache.snapshotPath);
		expect(stat.mode & 0o777).toBe(0o600);
		const cold = new CouncilCache(dir, "main");
		expect(cold.snapshot.personas.map((p: { id: string }) => p.id)).toEqual(["vera"]);
		expect(cold.snapshot.chats[0].lastMessageAt).toBe("2026-10-31T09:00:00Z");
		expect(cold.snapshot.messages["chat-vera"].map((m: { id: string }) => m.id)).toEqual(["m1"]);
	});

	test("switching install clears data but keeps settings", async () => {
		const cache = new CouncilCache(dir, "main");
		cache.applyResult("council.persona.list", {}, [{ id: "vera" }]);
		cache.setSetting("install", "local");
		cache.setInstall("local");
		expect(cache.snapshot.personas).toEqual([]);
		expect(cache.snapshot.settings.install).toBe("local");
	});

	test("outbox survives restart until acknowledged (zero lost user messages)", async () => {
		const cache = new CouncilCache(dir, "main");
		await cache.enqueue({ chatId: "c", text: "a", clientMessageId: "id-1" });
		await cache.enqueue({ chatId: "c", text: "b", clientMessageId: "id-2" });
		await cache.enqueue({ chatId: "c", text: "b", clientMessageId: "id-2" });
		const restarted = new CouncilCache(dir, "main");
		expect(restarted.outbox.map((p: { clientMessageId: string }) => p.clientMessageId)).toEqual(["id-1", "id-2"]);
		await restarted.acknowledge("id-1");
		expect(new CouncilCache(dir, "main").outbox.map((p: { clientMessageId: string }) => p.clientMessageId)).toEqual([
			"id-2",
		]);
	});
});

describe("council strings", () => {
	const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort();
	test("every RU key has a non-empty EN translation with the same placeholders", () => {
		for (const key of Object.keys(ru) as Array<keyof typeof ru>) {
			expect(en[key]?.trim().length ?? 0).toBeGreaterThan(0);
			expect(placeholders(en[key])).toEqual(placeholders(ru[key]));
		}
		expect(Object.keys(en).sort()).toEqual(Object.keys(ru).sort());
	});
});
