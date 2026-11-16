import * as net from "node:net";

/** Userinfo, path, query and fragment delimiters, whitespace and control characters: none belong in `host[:port]`. */
const NON_AUTHORITY = /[\s/\\@#?]|[\x00-\x1f]/;

/**
 * Whether a request's `Host` header lets a loopback server answer it: the header is absent or empty, or names an IP
 * literal (IPv4, or IPv6 in brackets) or `localhost` / `*.localhost` (one trailing dot allowed), with an optional port.
 * No DNS lookup is made.
 *
 * This is the rule Chrome's DevTools HTTP endpoint applies. A page that rebinds its own DNS name to 127.0.0.1 becomes
 * same-origin with a loopback server, so CORS and preflights stop protecting it, but the browser still sends the
 * page's name in `Host`. An IP literal cannot be rebound, and browsers resolve `localhost` names themselves.
 */
export function isLocalRequestHost(host: string | null | undefined): boolean {
	const value = host?.trim();
	if (!value) return true;
	if (NON_AUTHORITY.test(value)) return false;
	let hostname: string;
	try {
		hostname = new URL(`http://${value}`).hostname;
	} catch {
		return false;
	}
	if (hostname.startsWith("[")) return net.isIP(hostname.slice(1, -1)) === 6;
	if (net.isIP(hostname) === 4) return true;
	const name = hostname.endsWith(".") ? hostname.slice(0, -1) : hostname;
	return name === "localhost" || name.endsWith(".localhost");
}
