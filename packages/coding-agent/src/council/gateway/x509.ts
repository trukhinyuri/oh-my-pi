/**
 * Minimal DER/X.509 v3 builder for the gateway's local CA and its TLS leaf (ECDSA P-256 / SHA-256).
 * Only the extensions the gateway needs: basicConstraints, keyUsage, extKeyUsage, subjectAltName,
 * nameConstraints (CA limited to the configured hostnames, so installing it on the phone cannot be used to
 * impersonate public sites by name), subject/authority key identifiers.
 */
import * as crypto from "node:crypto";
import * as net from "node:net";

function derLength(length: number): Buffer {
	if (length < 0x80) return Buffer.from([length]);
	const bytes: number[] = [];
	for (let n = length; n > 0; n >>= 8) bytes.unshift(n & 0xff);
	return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag: number, value: Buffer): Buffer {
	return Buffer.concat([Buffer.from([tag]), derLength(value.length), value]);
}

const seq = (...items: Buffer[]) => tlv(0x30, Buffer.concat(items));
const set = (...items: Buffer[]) => tlv(0x31, Buffer.concat(items));
const octets = (value: Buffer) => tlv(0x04, value);
const bool = (value: boolean) => tlv(0x01, Buffer.from([value ? 0xff : 0x00]));
const explicit = (n: number, value: Buffer) => tlv(0xa0 | n, value);

function integer(value: Buffer | number): Buffer {
	let bytes = typeof value === "number" ? Buffer.from([value]) : value;
	let start = 0;
	while (start < bytes.length - 1 && bytes[start] === 0 && bytes[start + 1]! < 0x80) start++;
	bytes = bytes.subarray(start);
	if (bytes[0]! & 0x80) bytes = Buffer.concat([Buffer.from([0]), bytes]);
	return tlv(0x02, bytes);
}

function oid(dotted: string): Buffer {
	const parts = dotted.split(".").map(Number);
	const out = [40 * parts[0]! + parts[1]!];
	for (const part of parts.slice(2)) {
		const chunk: number[] = [part & 0x7f];
		for (let n = part >>> 7; n > 0; n >>>= 7) chunk.unshift(0x80 | (n & 0x7f));
		out.push(...chunk);
	}
	return tlv(0x06, Buffer.from(out));
}

function bitString(value: Buffer, unusedBits = 0): Buffer {
	return tlv(0x03, Buffer.concat([Buffer.from([unusedBits]), value]));
}

function time(date: Date): Buffer {
	const iso = date.toISOString().replace(/[-:T]/g, "").slice(0, 14);
	const year = date.getUTCFullYear();
	return year >= 1950 && year < 2050 ? tlv(0x17, Buffer.from(`${iso.slice(2)}Z`)) : tlv(0x18, Buffer.from(`${iso}Z`));
}

function name(commonName: string): Buffer {
	return seq(set(seq(oid("2.5.4.3"), tlv(0x0c, Buffer.from(commonName, "utf8")))));
}

function ipBytes(address: string): Buffer {
	if (net.isIPv4(address)) return Buffer.from(address.split(".").map(Number));
	if (!net.isIPv6(address)) throw new Error(`not an IP address: ${address}`);
	const parseWords = (text: string): number[] => {
		if (!text) return [];
		return text.split(":").flatMap(part => {
			if (!part.includes(".")) return [Number.parseInt(part, 16)];
			const v4 = ipBytes(part);
			return [(v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!];
		});
	};
	const [head = "", tail] = address.split("::");
	const headWords = parseWords(head);
	const tailWords = tail === undefined ? [] : parseWords(tail);
	const fill = Array.from({ length: 8 - headWords.length - tailWords.length }, () => 0);
	const words = [...headWords, ...fill, ...tailWords];
	const out = Buffer.alloc(16);
	words.forEach((word, i) => out.writeUInt16BE(word, i * 2));
	return out;
}

function generalName(entry: string): Buffer {
	return net.isIP(entry) ? tlv(0x87, ipBytes(entry)) : tlv(0x82, Buffer.from(entry, "ascii"));
}

function extension(id: string, critical: boolean, value: Buffer): Buffer {
	return critical ? seq(oid(id), bool(true), octets(value)) : seq(oid(id), octets(value));
}

function keyIdentifier(spkiDer: Buffer): Buffer {
	// RFC 5280 §4.2.1.2 method 1: SHA-1 of the subjectPublicKey BIT STRING contents.
	const key = crypto.createPublicKey({ key: spkiDer, format: "der", type: "spki" });
	const jwk = key.export({ format: "jwk" }) as { x: string; y: string };
	const point = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]);
	return crypto.createHash("sha1").update(point).digest();
}

const ECDSA_SHA256 = seq(oid("1.2.840.10045.4.3.2"));

export interface CertificateSpec {
	subject: string;
	issuer: string;
	subjectKey: crypto.KeyObject;
	issuerKey: crypto.KeyObject;
	issuerPublicKey: crypto.KeyObject;
	notBefore: Date;
	notAfter: Date;
	ca: boolean;
	/** Leaf: DNS names and IP addresses for subjectAltName. */
	altNames?: string[];
	/**
	 * CA: permitted DNS subtrees. iPAddress subtrees are deliberately absent: BoringSSL-based clients (Bun, and
	 * Chrome builds that use it) reject them with UNSUPPORTED_CONSTRAINT_TYPE, failing the whole chain.
	 */
	permittedDns?: string[];
}

/** Builds and signs a certificate; returns DER. */
export function buildCertificate(spec: CertificateSpec): Buffer {
	const spki = spec.subjectKey.export({ format: "der", type: "spki" });
	const issuerSpki = spec.issuerPublicKey.export({ format: "der", type: "spki" });
	const extensions: Buffer[] = [];
	if (spec.ca) {
		extensions.push(extension("2.5.29.19", true, seq(bool(true), integer(0))));
		// keyCertSign (bit 5) | cRLSign (bit 6)
		extensions.push(extension("2.5.29.15", true, bitString(Buffer.from([0x06]), 1)));
		if (spec.permittedDns && spec.permittedDns.length > 0) {
			const subtrees = spec.permittedDns.map(dns => seq(tlv(0x82, Buffer.from(dns, "ascii"))));
			extensions.push(extension("2.5.29.30", true, seq(tlv(0xa0, Buffer.concat(subtrees)))));
		}
	} else {
		extensions.push(extension("2.5.29.19", true, seq()));
		// digitalSignature (bit 0)
		extensions.push(extension("2.5.29.15", true, bitString(Buffer.from([0x80]), 7)));
		extensions.push(extension("2.5.29.37", false, seq(oid("1.3.6.1.5.5.7.3.1"))));
		extensions.push(extension("2.5.29.17", false, seq(...(spec.altNames ?? []).map(generalName))));
	}
	extensions.push(extension("2.5.29.14", false, octets(keyIdentifier(spki))));
	extensions.push(extension("2.5.29.35", false, seq(tlv(0x80, keyIdentifier(issuerSpki)))));

	const serial = crypto.randomBytes(16);
	serial[0] = (serial[0]! & 0x7f) | 0x01;
	const tbs = seq(
		explicit(0, integer(2)),
		integer(serial),
		ECDSA_SHA256,
		name(spec.issuer),
		seq(time(spec.notBefore), time(spec.notAfter)),
		name(spec.subject),
		spki,
		explicit(3, seq(...extensions)),
	);
	const signature = crypto.sign("sha256", tbs, { key: spec.issuerKey, dsaEncoding: "der" });
	return seq(tbs, ECDSA_SHA256, bitString(signature));
}

export function derToPem(der: Buffer, label = "CERTIFICATE"): string {
	const body = der
		.toString("base64")
		.match(/.{1,64}/g)!
		.join("\n");
	return `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----\n`;
}
