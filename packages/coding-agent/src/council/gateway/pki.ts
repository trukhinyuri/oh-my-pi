/**
 * Local PKI for the gateway: a self-signed CA whose dNSName nameConstraints allow only the configured gateway
 * hostnames (installed once on the phone so Chrome treats the PWA origin as secure; it cannot vouch for any public
 * site name) and a TLS leaf whose key is the gateway identity key the PWA pins. Private keys live in
 * `keysDir/gateway` (the snapshot-excluded key subvolume, A13); certificates in `root/gateway`.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { keyFingerprint } from "./protocol";
import { buildCertificate, derToPem } from "./x509";

const DAY_MS = 86_400_000;
const CA_LIFETIME_DAYS = 3650;
const LEAF_LIFETIME_DAYS = 397;
const LEAF_RENEW_BEFORE_DAYS = 30;

export interface GatewayPki {
	caPem: string;
	caDer: Buffer;
	certPem: string;
	keyPem: string;
	/** SPKI DER of the identity (TLS leaf) key. */
	identitySpki: Buffer;
	identityPrivateKey: crypto.KeyObject;
	/** base64url SHA-256 of identitySpki — pinned by the PWA. */
	fingerprint: string;
	/** SHA-256 of the CA certificate DER as colon-separated hex (how Android shows it after install). */
	caFingerprint: string;
	/** True when this call created a new CA (the phone must install it again). */
	caCreated: boolean;
}

interface PkiMeta {
	caPermittedDns: string[];
	leafAltNames: string[];
}

function writePrivate(file: string, data: string | Buffer): void {
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, data, { mode: 0o600 });
	fs.renameSync(tmp, file);
}

function readIf(file: string): string | null {
	try {
		return fs.readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

function loadOrCreateKey(file: string): { key: crypto.KeyObject; created: boolean } {
	const pem = readIf(file);
	if (pem) return { key: crypto.createPrivateKey(pem), created: false };
	const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
	writePrivate(file, privateKey.export({ format: "pem", type: "pkcs8" }) as string);
	return { key: privateKey, created: true };
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");
}

/**
 * Loads or (re)issues CA and leaf for the given SANs. The identity key never rotates implicitly, so paired
 * phones keep their pin across leaf renewals and address changes.
 */
export async function ensureGatewayPki(opts: {
	certDir: string;
	keyDir: string;
	hostnames: readonly string[];
	addresses: readonly string[];
	now?: Date;
}): Promise<GatewayPki> {
	fs.mkdirSync(opts.certDir, { recursive: true, mode: 0o700 });
	fs.mkdirSync(opts.keyDir, { recursive: true, mode: 0o700 });
	const now = opts.now ?? new Date();
	const notBefore = new Date(now.getTime() - 5 * 60_000);
	const caKeyFile = path.join(opts.keyDir, "ca-key.pem");
	const identityKeyFile = path.join(opts.keyDir, "identity-key.pem");
	const caFile = path.join(opts.certDir, "ca.pem");
	const leafFile = path.join(opts.certDir, "leaf.pem");
	const metaFile = path.join(opts.certDir, "pki.json");

	const meta: PkiMeta = JSON.parse(readIf(metaFile) ?? '{"caPermittedDns":[],"leafAltNames":[]}');
	const altNames = [...new Set([...opts.hostnames, ...opts.addresses])];

	const caKey = loadOrCreateKey(caKeyFile);
	const caPublic = crypto.createPublicKey(caKey.key);
	let caPem = readIf(caFile);
	let caCreated = false;
	const caCovers = opts.hostnames.every(h => meta.caPermittedDns.includes(h));
	const caValid =
		caPem !== null &&
		!caKey.created &&
		new Date(new crypto.X509Certificate(caPem).validTo).getTime() - now.getTime() > 365 * DAY_MS &&
		new crypto.X509Certificate(caPem).publicKey.equals(caPublic);
	if (!caPem || !caValid || !caCovers) {
		// "invalid" (RFC 6761) keeps the constraint present even without hostnames: the CA can then name nothing real.
		const dns = [...new Set(["invalid", ...meta.caPermittedDns, ...opts.hostnames])];
		const der = buildCertificate({
			subject: "omp council local CA",
			issuer: "omp council local CA",
			subjectKey: caPublic,
			issuerKey: caKey.key,
			issuerPublicKey: caPublic,
			notBefore,
			notAfter: new Date(now.getTime() + CA_LIFETIME_DAYS * DAY_MS),
			ca: true,
			permittedDns: dns,
		});
		caPem = derToPem(der);
		fs.writeFileSync(caFile, caPem, { mode: 0o644 });
		meta.caPermittedDns = dns;
		meta.leafAltNames = [];
		caCreated = true;
	}
	const ca = new crypto.X509Certificate(caPem);

	const identity = loadOrCreateKey(identityKeyFile);
	const identityPublic = crypto.createPublicKey(identity.key);
	let leafPem = readIf(leafFile);
	const leafFresh =
		leafPem !== null &&
		!caCreated &&
		sameSet(meta.leafAltNames, altNames) &&
		new crypto.X509Certificate(leafPem).checkIssued(ca) &&
		new crypto.X509Certificate(leafPem).publicKey.equals(identityPublic) &&
		new Date(new crypto.X509Certificate(leafPem).validTo).getTime() - now.getTime() > LEAF_RENEW_BEFORE_DAYS * DAY_MS;
	if (!leafPem || !leafFresh) {
		const der = buildCertificate({
			subject: "omp council gateway",
			issuer: "omp council local CA",
			subjectKey: identityPublic,
			issuerKey: caKey.key,
			issuerPublicKey: caPublic,
			notBefore,
			notAfter: new Date(now.getTime() + LEAF_LIFETIME_DAYS * DAY_MS),
			ca: false,
			altNames,
		});
		leafPem = derToPem(der);
		fs.writeFileSync(leafFile, leafPem, { mode: 0o644 });
		meta.leafAltNames = altNames;
	}
	fs.writeFileSync(metaFile, JSON.stringify(meta, null, "\t"), { mode: 0o600 });

	const identitySpki = identityPublic.export({ format: "der", type: "spki" });
	const caDer = ca.raw;
	return {
		caPem,
		caDer,
		// Chain: leaf then CA, so clients that only trust the CA can build the path.
		certPem: leafPem + caPem,
		keyPem: identity.key.export({ format: "pem", type: "pkcs8" }) as string,
		identitySpki,
		identityPrivateKey: identity.key,
		fingerprint: await keyFingerprint(new Uint8Array(identitySpki)),
		caFingerprint: crypto.createHash("sha256").update(caDer).digest("hex").toUpperCase().match(/.{2}/g)!.join(":"),
		caCreated,
	};
}
