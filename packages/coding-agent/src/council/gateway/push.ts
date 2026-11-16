/**
 * Web Push with VAPID (RFC 8292) and NO payload: the push service (FCM on Android) only learns that "something
 * happened"; the service worker shows a generic notification and the content is fetched over the gateway after
 * unlock. Endpoints are restricted to known push services (no SSRF via a device-supplied URL). Disabled under
 * install=local because every push service is a cloud path.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { PushSubscriptionRecord } from "./store";

const PUSH_HOSTS = [
	/^fcm\.googleapis\.com$/,
	/^(updates\.)?push\.services\.mozilla\.com$/,
	/^[a-z0-9-]+\.notify\.windows\.com$/,
	/^web\.push\.apple\.com$/,
];
const VAPID_SUBJECT = "https://omp.sh";
const JWT_LIFETIME_S = 12 * 3600;

export function isAllowedPushEndpoint(endpoint: string): boolean {
	let url: URL;
	try {
		url = new URL(endpoint);
	} catch {
		return false;
	}
	return url.protocol === "https:" && url.port === "" && PUSH_HOSTS.some(re => re.test(url.hostname));
}

export class VapidPusher {
	readonly #key: crypto.KeyObject;
	readonly publicKey: string;

	constructor(
		keyDir: string,
		private readonly fetchImpl: typeof fetch,
	) {
		fs.mkdirSync(keyDir, { recursive: true, mode: 0o700 });
		const file = path.join(keyDir, "vapid-key.pem");
		let pem: string;
		try {
			pem = fs.readFileSync(file, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
			pem = privateKey.export({ format: "pem", type: "pkcs8" }) as string;
			fs.writeFileSync(file, pem, { mode: 0o600 });
		}
		this.#key = crypto.createPrivateKey(pem);
		const jwk = crypto.createPublicKey(this.#key).export({ format: "jwk" }) as { x: string; y: string };
		this.publicKey = Buffer.concat([
			Buffer.from([4]),
			Buffer.from(jwk.x, "base64url"),
			Buffer.from(jwk.y, "base64url"),
		]).toString("base64url");
	}

	#jwt(audience: string): string {
		const header = Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })).toString("base64url");
		const claims = Buffer.from(
			JSON.stringify({ aud: audience, exp: Math.floor(Date.now() / 1000) + JWT_LIFETIME_S, sub: VAPID_SUBJECT }),
		).toString("base64url");
		const signingInput = `${header}.${claims}`;
		const signature = crypto.sign("sha256", Buffer.from(signingInput), { key: this.#key, dsaEncoding: "ieee-p1363" });
		return `${signingInput}.${signature.toString("base64url")}`;
	}

	/**
	 * Sends an empty push. Returns "gone" when the subscription no longer exists (404/410) so the caller drops it.
	 */
	async send(subscription: PushSubscriptionRecord): Promise<"sent" | "gone" | "failed"> {
		if (!isAllowedPushEndpoint(subscription.endpoint)) return "gone";
		const audience = new URL(subscription.endpoint).origin;
		const response = await this.fetchImpl(subscription.endpoint, {
			method: "POST",
			headers: {
				Authorization: `vapid t=${this.#jwt(audience)}, k=${this.publicKey}`,
				TTL: "86400",
				Urgency: "normal",
				"Content-Length": "0",
			},
			redirect: "error",
		});
		if (response.status === 404 || response.status === 410) return "gone";
		return response.ok ? "sent" : "failed";
	}
}
