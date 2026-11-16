/**
 * Encrypted phone cache. Every record is AES-256-GCM ciphertext in IndexedDB; the keys come from the gateway in
 * the `ready` frame after unlock and live only in memory. The gateway destroys a device's keys on device revoke
 * and a persona's keys on consent revoke, which makes the matching ciphertext on the phone unreadable even if a
 * copy of IndexedDB survives (crypto-shred). Records that involve several personas (group chats) are encrypted
 * under a key derived from all member keys, so revoking any member shreds them.
 */
import { fromB64u, toB64u, utf8 } from "@oh-my-pi/pi-coding-agent/council/gateway/protocol";
import { CACHE_STORE, type KeyValueStore } from "./idb";

export const GLOBAL_SCOPE = "_global";

interface SealedRecord {
	scopes: string[];
	iv: string;
	data: string;
}

export class CacheVault {
	/** Raw key bytes by scope; memory only. */
	readonly #keys = new Map<string, Uint8Array<ArrayBuffer>>();

	constructor(private readonly db: KeyValueStore) {}

	setKeys(keys: Record<string, string>): void {
		for (const [scope, key] of Object.entries(keys)) {
			const raw = fromB64u(key);
			if (raw.length === 32) this.#keys.set(scope, raw);
		}
	}

	hasKey(scope: string): boolean {
		return this.#keys.has(scope);
	}

	/** Forget all keys (lock / disconnect from a revoked device). */
	lock(): void {
		for (const raw of this.#keys.values()) raw.fill(0);
		this.#keys.clear();
	}

	async #key(scopes: string[]): Promise<CryptoKey | null> {
		const sorted = [...new Set(scopes)].sort();
		const raws = sorted.map(s => this.#keys.get(s));
		if (sorted.length === 0 || raws.some(r => !r)) return null;
		if (sorted.length === 1)
			return crypto.subtle.importKey("raw", raws[0]!, "AES-GCM", false, ["encrypt", "decrypt"]);
		const total = raws.reduce((n, r) => n + r!.length, 0);
		const ikm = new Uint8Array(new ArrayBuffer(total));
		let offset = 0;
		for (const r of raws) {
			ikm.set(r!, offset);
			offset += r!.length;
		}
		const base = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveKey"]);
		ikm.fill(0);
		return crypto.subtle.deriveKey(
			{ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: utf8(`council-cache|${sorted.join("|")}`) },
			base,
			{ name: "AES-GCM", length: 256 },
			false,
			["encrypt", "decrypt"],
		);
	}

	/** Encrypts and stores `value` under `id`; silently skips when a scope key is missing (revoked). */
	async put(id: string, scopes: string[], value: unknown): Promise<boolean> {
		const key = await this.#key(scopes);
		if (!key) return false;
		const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
		const data = await crypto.subtle.encrypt(
			{ name: "AES-GCM", iv, additionalData: utf8(id) },
			key,
			utf8(JSON.stringify(value)),
		);
		const record: SealedRecord = { scopes: [...new Set(scopes)].sort(), iv: toB64u(iv), data: toB64u(data) };
		await this.db.put(CACHE_STORE, id, record);
		return true;
	}

	/** Decrypts `id`; returns undefined when absent, keyless (shredded) or tampered. */
	async get<T>(id: string): Promise<T | undefined> {
		const record = await this.db.get<SealedRecord>(CACHE_STORE, id);
		if (!record) return undefined;
		const key = await this.#key(record.scopes);
		if (!key) return undefined;
		try {
			const plain = await crypto.subtle.decrypt(
				{ name: "AES-GCM", iv: fromB64u(record.iv), additionalData: utf8(id) },
				key,
				fromB64u(record.data),
			);
			return JSON.parse(new TextDecoder().decode(plain)) as T;
		} catch {
			return undefined;
		}
	}

	/** Drops keys for revoked scopes and deletes every record that depended on them. */
	async revokeScopes(scopes: string[]): Promise<void> {
		const revoked = new Set(scopes);
		for (const scope of scopes) {
			this.#keys.get(scope)?.fill(0);
			this.#keys.delete(scope);
		}
		for (const id of await this.db.keys(CACHE_STORE)) {
			const record = await this.db.get<SealedRecord>(CACHE_STORE, id);
			if (!record || record.scopes.some(s => revoked.has(s))) await this.db.delete(CACHE_STORE, id);
		}
	}

	/** Deletes everything (device revoked / unpaired). */
	async wipe(): Promise<void> {
		this.lock();
		await this.db.clear(CACHE_STORE);
	}
}
