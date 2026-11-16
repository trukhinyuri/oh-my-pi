/**
 * The phone's pairing record. Endpoints change only through {@link confirmEndpoints}, which the UI calls after
 * the user explicitly accepts the new addresses; nothing in a URL or query string can set them.
 */
import type { PairedDevice } from "@oh-my-pi/pi-coding-agent/council/gateway/client";
import type { GatewayEndpoint } from "@oh-my-pi/pi-coding-agent/council/gateway/protocol";
import { DEVICE_STORE, type KeyValueStore } from "./idb";

const KEY = "self";

export async function loadDevice(db: KeyValueStore): Promise<PairedDevice | null> {
	return (await db.get<PairedDevice>(DEVICE_STORE, KEY)) ?? null;
}

export async function saveDevice(db: KeyValueStore, device: PairedDevice): Promise<void> {
	await db.put(DEVICE_STORE, KEY, device);
}

export async function forgetDevice(db: KeyValueStore): Promise<void> {
	await db.delete(DEVICE_STORE, KEY);
}

/** Adopts endpoints the user confirmed; only https origins are kept, primary first. */
export async function confirmEndpoints(
	db: KeyValueStore,
	device: PairedDevice,
	endpoints: GatewayEndpoint[],
): Promise<PairedDevice> {
	const valid = endpoints.filter(e => {
		try {
			const url = new URL(e.origin);
			return url.protocol === "https:" && url.origin === e.origin;
		} catch {
			return false;
		}
	});
	if (valid.length === 0) return device;
	const next = { ...device, endpoints: valid };
	await saveDevice(db, next);
	return next;
}
