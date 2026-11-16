/**
 * Minimal IndexedDB access for the phone app. Two stores: `device` (pairing record with the non-extractable
 * device key, structured-cloned as a CryptoKey) and `cache` (AES-GCM ciphertext only; keys are never stored here).
 */
const DB_NAME = "omp-council";
const DB_VERSION = 1;
export const DEVICE_STORE = "device";
export const CACHE_STORE = "cache";

export interface KeyValueStore {
	get<T>(store: string, key: string): Promise<T | undefined>;
	put(store: string, key: string, value: unknown): Promise<void>;
	delete(store: string, key: string): Promise<void>;
	keys(store: string): Promise<string[]>;
	clear(store: string): Promise<void>;
}

function request<T>(req: IDBRequest<T>): Promise<T> {
	const { promise, resolve, reject } = Promise.withResolvers<T>();
	req.onsuccess = () => resolve(req.result);
	req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
	return promise;
}

export async function openIndexedDb(factory: IDBFactory = indexedDB): Promise<KeyValueStore> {
	const open = factory.open(DB_NAME, DB_VERSION);
	open.onupgradeneeded = () => {
		const db = open.result;
		if (!db.objectStoreNames.contains(DEVICE_STORE)) db.createObjectStore(DEVICE_STORE);
		if (!db.objectStoreNames.contains(CACHE_STORE)) db.createObjectStore(CACHE_STORE);
	};
	const db = await request(open);
	const tx = (store: string, mode: IDBTransactionMode) => db.transaction(store, mode).objectStore(store);
	return {
		get: async <T>(store: string, key: string) => (await request(tx(store, "readonly").get(key))) as T | undefined,
		put: async (store, key, value) => {
			await request(tx(store, "readwrite").put(value, key));
		},
		delete: async (store, key) => {
			await request(tx(store, "readwrite").delete(key));
		},
		keys: async store => (await request(tx(store, "readonly").getAllKeys())).map(String),
		clear: async store => {
			await request(tx(store, "readwrite").clear());
		},
	};
}
