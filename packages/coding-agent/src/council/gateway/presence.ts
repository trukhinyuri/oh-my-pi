/**
 * Phone PresenceProof verification: bound to the device key, the method and canonicalJson(params); single-use;
 * |now − at| ≤ 30 s; WebAuthn assertion with user presence and user verification (biometric) over the same
 * challenge. Consumed proof ids are remembered for twice the skew window, so a replay is rejected even at the edge.
 */
import {
	ecdsaVerify,
	importEcdsaPublic,
	PRESENCE_MAX_SKEW_MS,
	type PhonePresenceProof,
	presenceChallenge,
} from "./protocol";
import type { DeviceRecord } from "./store";
import { verifyAssertion, WebAuthnError } from "./webauthn";

export class PresenceError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PresenceError";
	}
}

export class PresenceVerifier {
	readonly #used = new Map<string, number>();

	constructor(private readonly now: () => number = Date.now) {}

	#sweep(now: number): void {
		for (const [id, expiresAt] of this.#used) if (expiresAt <= now) this.#used.delete(id);
	}

	/**
	 * Verifies `proof` for `method`/`params` from `device`. On success records the proof id as used and returns
	 * the new WebAuthn signature counter (persist it on the device).
	 */
	async verify(
		proof: PhonePresenceProof,
		device: DeviceRecord,
		method: string,
		params: unknown,
		allowedOrigins: ReadonlySet<string>,
	): Promise<number> {
		const now = this.now();
		this.#sweep(now);
		if (typeof proof?.id !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(proof.id)) {
			throw new PresenceError("proof id must be 16 random bytes (base64url)");
		}
		if (
			typeof proof.at !== "number" ||
			!Number.isFinite(proof.at) ||
			Math.abs(now - proof.at) > PRESENCE_MAX_SKEW_MS
		) {
			throw new PresenceError("presence proof is stale");
		}
		const replayKey = `${device.id}:${proof.id}`;
		if (this.#used.has(replayKey)) throw new PresenceError("presence proof already used");
		const challenge = await presenceChallenge(device.id, proof.id, proof.at, method, params);
		const deviceKey = await importEcdsaPublic(device.deviceKey);
		if (!(await ecdsaVerify(deviceKey, challenge, proof.deviceSig))) {
			throw new PresenceError("presence proof is not signed by this device");
		}
		let signCount: number;
		try {
			signCount = verifyAssertion(proof.webauthn, device.credential, challenge, allowedOrigins);
		} catch (error) {
			if (error instanceof WebAuthnError)
				throw new PresenceError(`biometric confirmation invalid: ${error.message}`);
			throw error;
		}
		this.#used.set(replayKey, now + 2 * PRESENCE_MAX_SKEW_MS);
		return signCount;
	}
}
