/**
 * WebAuthn with the Android platform authenticator (fingerprint / face / screen lock), user verification
 * required. Used for pairing (registration), unlocking a session and every presence-tier action.
 */
import type { PhoneAuthenticator } from "@oh-my-pi/pi-coding-agent/council/gateway/client";
import {
	fromB64u,
	randomBytes,
	toB64u,
	type WebAuthnAssertion,
	type WebAuthnRegistration,
} from "@oh-my-pi/pi-coding-agent/council/gateway/protocol";

const TIMEOUT_MS = 60_000;

export class BrowserAuthenticator implements PhoneAuthenticator {
	async register(challenge: Uint8Array<ArrayBuffer>, rpId: string, userName: string): Promise<WebAuthnRegistration> {
		const credential = await navigator.credentials.create({
			publicKey: {
				challenge,
				rp: { id: rpId, name: "omp council" },
				user: { id: randomBytes(16), name: userName, displayName: userName },
				pubKeyCredParams: [
					{ type: "public-key", alg: -7 },
					{ type: "public-key", alg: -257 },
				],
				authenticatorSelection: {
					authenticatorAttachment: "platform",
					userVerification: "required",
					residentKey: "discouraged",
				},
				attestation: "none",
				timeout: TIMEOUT_MS,
			},
		});
		if (!(credential instanceof PublicKeyCredential)) throw new Error("passkey creation was cancelled");
		const response = credential.response;
		if (!(response instanceof AuthenticatorAttestationResponse)) throw new Error("unexpected WebAuthn response");
		const publicKey = response.getPublicKey();
		if (!publicKey) throw new Error("authenticator did not return a public key");
		return {
			credentialId: toB64u(credential.rawId),
			publicKey: toB64u(publicKey),
			alg: response.getPublicKeyAlgorithm(),
			authenticatorData: toB64u(response.getAuthenticatorData()),
			clientDataJSON: toB64u(response.clientDataJSON),
		};
	}

	async assert(challenge: Uint8Array<ArrayBuffer>, rpId: string, credentialId: string): Promise<WebAuthnAssertion> {
		const credential = await navigator.credentials.get({
			publicKey: {
				challenge,
				rpId,
				allowCredentials: [{ type: "public-key", id: fromB64u(credentialId) }],
				userVerification: "required",
				timeout: TIMEOUT_MS,
			},
		});
		if (!(credential instanceof PublicKeyCredential)) throw new Error("biometric confirmation was cancelled");
		const response = credential.response;
		if (!(response instanceof AuthenticatorAssertionResponse)) throw new Error("unexpected WebAuthn response");
		return {
			credentialId: toB64u(credential.rawId),
			authenticatorData: toB64u(response.authenticatorData),
			clientDataJSON: toB64u(response.clientDataJSON),
			signature: toB64u(response.signature),
		};
	}
}
