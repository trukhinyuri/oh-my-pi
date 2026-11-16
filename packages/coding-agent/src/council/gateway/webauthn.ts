/**
 * Server-side WebAuthn checks for phone user verification (biometric). Registration uses attestation "none":
 * the credential is trusted because it arrives inside a pairing authenticated by the one-time QR secret and is
 * confirmed by a desktop presence click. Every assertion must carry UP and UV flags, the expected challenge,
 * an allowed origin, the rpId hash of that origin and a valid signature.
 */
import * as crypto from "node:crypto";
import { fromB64u, toB64u, type WebAuthnAssertion, type WebAuthnRegistration } from "./protocol";

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;
const SUPPORTED_ALGS = new Set([-7, -8, -257]);

export interface StoredCredential {
	id: string;
	/** SPKI DER base64url. */
	publicKey: string;
	alg: number;
	signCount: number;
}

export class WebAuthnError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "WebAuthnError";
	}
}

interface ClientData {
	type: string;
	challenge: string;
	origin: string;
	crossOrigin?: boolean;
}

function parseClientData(b64u: string): ClientData {
	try {
		const parsed = JSON.parse(new TextDecoder().decode(fromB64u(b64u))) as ClientData;
		if (
			typeof parsed.type !== "string" ||
			typeof parsed.challenge !== "string" ||
			typeof parsed.origin !== "string"
		) {
			throw new Error("missing fields");
		}
		return parsed;
	} catch {
		throw new WebAuthnError("malformed clientDataJSON");
	}
}

function checkClientData(
	clientData: ClientData,
	type: "webauthn.create" | "webauthn.get",
	challenge: Uint8Array,
	allowedOrigins: ReadonlySet<string>,
): string {
	if (clientData.type !== type) throw new WebAuthnError(`clientData type ${clientData.type}`);
	if (clientData.challenge !== toB64u(challenge)) throw new WebAuthnError("challenge mismatch");
	if (clientData.crossOrigin) throw new WebAuthnError("cross-origin ceremony");
	if (!allowedOrigins.has(clientData.origin)) throw new WebAuthnError(`origin ${clientData.origin} not allowed`);
	return new URL(clientData.origin).hostname;
}

function checkAuthenticatorData(authData: Buffer, rpId: string): { flags: number; signCount: number } {
	if (authData.length < 37) throw new WebAuthnError("authenticatorData too short");
	const rpIdHash = crypto.createHash("sha256").update(rpId).digest();
	if (!crypto.timingSafeEqual(authData.subarray(0, 32), rpIdHash)) throw new WebAuthnError("rpId hash mismatch");
	const flags = authData[32]!;
	if (!(flags & FLAG_UP)) throw new WebAuthnError("user presence flag missing");
	if (!(flags & FLAG_UV)) throw new WebAuthnError("user verification flag missing");
	return { flags, signCount: authData.readUInt32BE(33) };
}

function publicKeyObject(spkiB64u: string): crypto.KeyObject {
	try {
		return crypto.createPublicKey({ key: Buffer.from(fromB64u(spkiB64u)), format: "der", type: "spki" });
	} catch {
		throw new WebAuthnError("credential public key is not SPKI");
	}
}

/** Validates a pairing-time registration; returns the credential to store. */
export function verifyRegistration(
	reg: WebAuthnRegistration,
	challenge: Uint8Array,
	allowedOrigins: ReadonlySet<string>,
): StoredCredential {
	if (!SUPPORTED_ALGS.has(reg.alg)) throw new WebAuthnError(`unsupported COSE alg ${reg.alg}`);
	const rpId = checkClientData(parseClientData(reg.clientDataJSON), "webauthn.create", challenge, allowedOrigins);
	const authData = Buffer.from(fromB64u(reg.authenticatorData));
	const { flags, signCount } = checkAuthenticatorData(authData, rpId);
	if (!(flags & FLAG_AT)) throw new WebAuthnError("attested credential data missing");
	const idLength = authData.readUInt16BE(53);
	const credentialId = authData.subarray(55, 55 + idLength);
	if (credentialId.length !== idLength || toB64u(credentialId) !== reg.credentialId) {
		throw new WebAuthnError("credential id does not match authenticatorData");
	}
	const key = publicKeyObject(reg.publicKey);
	const expectedType = reg.alg === -7 ? "ec" : reg.alg === -8 ? "ed25519" : "rsa";
	if (key.asymmetricKeyType !== expectedType) throw new WebAuthnError("public key type does not match alg");
	if (expectedType === "ec" && key.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
		throw new WebAuthnError("ES256 key is not P-256");
	}
	return { id: reg.credentialId, publicKey: reg.publicKey, alg: reg.alg, signCount };
}

/** Verifies an assertion with user verification; returns the new signature counter. */
export function verifyAssertion(
	assertion: WebAuthnAssertion,
	credential: StoredCredential,
	challenge: Uint8Array,
	allowedOrigins: ReadonlySet<string>,
): number {
	if (assertion.credentialId !== credential.id) throw new WebAuthnError("unknown credential");
	const rpId = checkClientData(parseClientData(assertion.clientDataJSON), "webauthn.get", challenge, allowedOrigins);
	const authData = Buffer.from(fromB64u(assertion.authenticatorData));
	const { signCount } = checkAuthenticatorData(authData, rpId);
	const clientHash = crypto.createHash("sha256").update(fromB64u(assertion.clientDataJSON)).digest();
	const signed = Buffer.concat([authData, clientHash]);
	const key = publicKeyObject(credential.publicKey);
	const signature = Buffer.from(fromB64u(assertion.signature));
	const ok =
		credential.alg === -8
			? crypto.verify(null, signed, key, signature)
			: credential.alg === -7
				? crypto.verify("sha256", signed, { key, dsaEncoding: "der" }, signature)
				: crypto.verify("sha256", signed, key, signature);
	if (!ok) throw new WebAuthnError("assertion signature invalid");
	if ((signCount !== 0 || credential.signCount !== 0) && signCount <= credential.signCount) {
		throw new WebAuthnError("signature counter did not increase (cloned authenticator?)");
	}
	return signCount;
}
