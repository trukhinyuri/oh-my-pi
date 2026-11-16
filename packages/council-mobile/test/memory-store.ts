/** In-memory KeyValueStore test double (IndexedDB is unavailable under bun test). */
import type { KeyValueStore } from "../src/idb";

export class MemoryKeyValueStore implements KeyValueStore {
	readonly stores = new Map<string, Map<string, unknown>>();

	#store(name: string): Map<string, unknown> {
		let store = this.stores.get(name);
		if (!store) this.stores.set(name, (store = new Map()));
		return store;
	}

	async get<T>(store: string, key: string): Promise<T | undefined> {
		return this.#store(store).get(key) as T | undefined;
	}

	async put(store: string, key: string, value: unknown): Promise<void> {
		this.#store(store).set(key, structuredClone(value));
	}

	async delete(store: string, key: string): Promise<void> {
		this.#store(store).delete(key);
	}

	async keys(store: string): Promise<string[]> {
		return [...this.#store(store).keys()];
	}

	async clear(store: string): Promise<void> {
		this.#store(store).clear();
	}
}
