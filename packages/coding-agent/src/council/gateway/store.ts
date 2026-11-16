/**
 * Durable gateway state: paired devices (public keys, token hashes, push subscriptions, revocation) under
 * `root/gateway/devices.json`, and the per-device phone-cache keys under `keysDir/gateway/cache-keys.json`.
 * Cache keys are the only way to read the phone's encrypted IndexedDB cache; deleting them (device revoke,
 * persona consent revoke) crypto-shreds that cache. Files are 0600 and replaced atomically.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { StoredCredential } from "./webauthn";

export interface PushSubscriptionRecord {
	endpoint: string;
	keys: { p256dh: string; auth: string };
}

export interface DeviceRecord {
	id: string;
	name: string;
	/** ECDSA P-256 SPKI DER base64url (non-extractable key in the PWA). */
	deviceKey: string;
	credential: StoredCredential;
	/** SHA-256 hex of the per-device bearer token. */
	tokenHash: string;
	createdAt: string;
	lastSeenAt?: string;
	revokedAt?: string;
	/** ms epoch until which reconnects skip the biometric unlock. */
	unlockedUntil?: number;
	push?: PushSubscriptionRecord;
}

/** Public view for the desktop device list. */
export interface DeviceInfo {
	id: string;
	name: string;
	createdAt: string;
	lastSeenAt?: string;
	revokedAt?: string;
	push: boolean;
}

/** Scope of a cache key: "_global" (chat list, settings) or a persona id. */
export const GLOBAL_CACHE_SCOPE = "_global";

function writeAtomic(file: string, data: string): void {
	const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
	fs.writeFileSync(tmp, data, { mode: 0o600 });
	fs.renameSync(tmp, file);
}

function readJson<T>(file: string, fallback: T): T {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8")) as T;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
		throw error;
	}
}

export class GatewayStore {
	readonly #devicesFile: string;
	readonly #cacheKeysFile: string;
	#devices: Record<string, DeviceRecord>;
	#cacheKeys: Record<string, Record<string, string>>;

	constructor(stateDir: string, keyDir: string) {
		fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
		fs.mkdirSync(keyDir, { recursive: true, mode: 0o700 });
		this.#devicesFile = path.join(stateDir, "devices.json");
		this.#cacheKeysFile = path.join(keyDir, "cache-keys.json");
		this.#devices = readJson(this.#devicesFile, {});
		this.#cacheKeys = readJson(this.#cacheKeysFile, {});
	}

	#saveDevices(): void {
		writeAtomic(this.#devicesFile, JSON.stringify(this.#devices, null, "\t"));
	}

	#saveCacheKeys(): void {
		writeAtomic(this.#cacheKeysFile, JSON.stringify(this.#cacheKeys));
	}

	get(deviceId: string): DeviceRecord | undefined {
		return Object.hasOwn(this.#devices, deviceId) ? this.#devices[deviceId] : undefined;
	}

	/** Active (not revoked) device or undefined. */
	active(deviceId: string): DeviceRecord | undefined {
		const device = this.get(deviceId);
		return device && !device.revokedAt ? device : undefined;
	}

	list(): DeviceInfo[] {
		return Object.values(this.#devices).map(d => ({
			id: d.id,
			name: d.name,
			createdAt: d.createdAt,
			lastSeenAt: d.lastSeenAt,
			revokedAt: d.revokedAt,
			push: Boolean(d.push),
		}));
	}

	/** Creates a device; returns the record and its bearer token (shown to the phone once). */
	add(input: { name: string; deviceKey: string; credential: StoredCredential }): {
		device: DeviceRecord;
		token: string;
	} {
		const token = crypto.randomBytes(32).toString("base64url");
		const device: DeviceRecord = {
			id: crypto.randomUUID(),
			name: input.name,
			deviceKey: input.deviceKey,
			credential: input.credential,
			tokenHash: crypto.createHash("sha256").update(token).digest("hex"),
			createdAt: new Date().toISOString(),
		};
		this.#devices[device.id] = device;
		this.#saveDevices();
		return { device, token };
	}

	update(
		deviceId: string,
		patch: Partial<Pick<DeviceRecord, "lastSeenAt" | "unlockedUntil" | "push" | "credential">>,
	): void {
		const device = this.active(deviceId);
		if (!device) return;
		Object.assign(device, patch);
		if ("push" in patch && patch.push === undefined) delete device.push;
		this.#saveDevices();
	}

	tokenMatches(device: DeviceRecord, tokenHashHex: string): boolean {
		const a = Buffer.from(device.tokenHash, "hex");
		const b = Buffer.from(tokenHashHex, "hex");
		return a.length === b.length && crypto.timingSafeEqual(a, b);
	}

	/** Revokes a device: drops token, push subscription, unlock window and every cache key (crypto-shred). */
	revoke(deviceId: string): boolean {
		const device = this.get(deviceId);
		if (!device || device.revokedAt) return false;
		device.revokedAt = new Date().toISOString();
		device.tokenHash = "";
		delete device.push;
		delete device.unlockedUntil;
		this.#saveDevices();
		delete this.#cacheKeys[deviceId];
		this.#saveCacheKeys();
		return true;
	}

	/** Returns (creating when absent) the cache key of a device for a scope. */
	cacheKey(deviceId: string, scope: string): string {
		if (!this.active(deviceId)) throw new Error("device not active");
		const keys = (this.#cacheKeys[deviceId] ??= {});
		let key = Object.hasOwn(keys, scope) ? keys[scope] : undefined;
		if (!key) {
			key = crypto.randomBytes(32).toString("base64url");
			keys[scope] = key;
			this.#saveCacheKeys();
		}
		return key;
	}

	/** Destroys every device's cache key for a persona (consent revoke). Returns affected device ids. */
	destroyScope(scope: string): string[] {
		const affected: string[] = [];
		for (const [deviceId, keys] of Object.entries(this.#cacheKeys)) {
			if (Object.hasOwn(keys, scope)) {
				delete keys[scope];
				affected.push(deviceId);
			}
		}
		if (affected.length > 0) this.#saveCacheKeys();
		return affected;
	}

	hasCacheKey(deviceId: string, scope: string): boolean {
		return Object.hasOwn(this.#cacheKeys[deviceId] ?? {}, scope);
	}
}
