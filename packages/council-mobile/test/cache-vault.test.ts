import { describe, expect, test } from "bun:test";
import { toB64u } from "@oh-my-pi/pi-coding-agent/council/gateway/protocol";
import { CacheVault, GLOBAL_SCOPE } from "../src/cache-vault";
import { CACHE_STORE } from "../src/idb";
import { MemoryKeyValueStore } from "./memory-store";

const key = () => toB64u(crypto.getRandomValues(new Uint8Array(32)));

describe("encrypted phone cache", () => {
	test("stores only ciphertext and decrypts with the server-held key", async () => {
		const db = new MemoryKeyValueStore();
		const vault = new CacheVault(db);
		vault.setKeys({ [GLOBAL_SCOPE]: key(), p1: key() });
		await vault.put("messages:c1", ["p1"], [{ text: "секрет переписки" }]);
		const stored = JSON.stringify([...db.stores.get(CACHE_STORE)!.values()]);
		expect(stored).not.toContain("секрет");
		expect(await vault.get<Array<{ text: string }>>("messages:c1")).toEqual([{ text: "секрет переписки" }]);
	});

	test("without the key (locked or destroyed) nothing is readable", async () => {
		const db = new MemoryKeyValueStore();
		const writer = new CacheVault(db);
		writer.setKeys({ p1: key() });
		await writer.put("persona:p1", ["p1"], { name: "Ада" });
		writer.lock();
		expect(await writer.get("persona:p1")).toBeUndefined();
		const other = new CacheVault(db);
		other.setKeys({ p1: key() });
		expect(await other.get("persona:p1")).toBeUndefined();
	});

	test("revoking a persona shreds its records, including group chats it belongs to", async () => {
		const db = new MemoryKeyValueStore();
		const vault = new CacheVault(db);
		vault.setKeys({ [GLOBAL_SCOPE]: key(), p1: key(), p2: key() });
		await vault.put("messages:solo1", ["p1"], ["a"]);
		await vault.put("messages:solo2", ["p2"], ["b"]);
		await vault.put("messages:group", ["p2", "p1"], ["c"]);
		await vault.put("global", [GLOBAL_SCOPE], { chats: [] });
		await vault.revokeScopes(["p1"]);
		expect(await db.keys(CACHE_STORE)).toEqual(["messages:solo2", "global"]);
		expect(vault.hasKey("p1")).toBe(false);
		expect(await vault.get<string[]>("messages:solo2")).toEqual(["b"]);
		expect(await vault.put("messages:solo1", ["p1"], ["x"])).toBe(false);
	});

	test("records are bound to their id (no swapping ciphertexts between records)", async () => {
		const db = new MemoryKeyValueStore();
		const vault = new CacheVault(db);
		vault.setKeys({ p1: key() });
		await vault.put("a", ["p1"], "first");
		await vault.put("b", ["p1"], "second");
		await db.put(CACHE_STORE, "a", await db.get(CACHE_STORE, "b"));
		expect(await vault.get("a")).toBeUndefined();
	});

	test("wipe deletes everything", async () => {
		const db = new MemoryKeyValueStore();
		const vault = new CacheVault(db);
		vault.setKeys({ p1: key() });
		await vault.put("a", ["p1"], 1);
		await vault.wipe();
		expect(await db.keys(CACHE_STORE)).toEqual([]);
	});
});
