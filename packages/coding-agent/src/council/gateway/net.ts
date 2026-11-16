/**
 * Bind-address policy: the gateway listens only on explicit LAN / tailnet / loopback addresses that are
 * assigned to a local interface. Unspecified (0.0.0.0, ::), public and foreign addresses are refused, and
 * there is no relay: the phone reaches the daemon directly.
 */
import * as net from "node:net";
import * as os from "node:os";

export interface GatewaySettings {
	enabled: boolean;
	lan: readonly string[];
	tailnet: readonly string[];
	hostnames: readonly string[];
	port: number;
	push: boolean;
}

export type AddressKind = "lan" | "tailnet" | "loopback";

export interface BindAddress {
	address: string;
	kind: AddressKind;
}

const blockList = (ranges: Array<[string, number, "ipv4" | "ipv6"]>) => {
	const list = new net.BlockList();
	for (const [address, prefix, family] of ranges) list.addSubnet(address, prefix, family);
	return list;
};

const LAN_RANGES = blockList([
	["10.0.0.0", 8, "ipv4"],
	["172.16.0.0", 12, "ipv4"],
	["192.168.0.0", 16, "ipv4"],
	["fc00::", 7, "ipv6"],
]);
const TAILNET_RANGES = blockList([
	["100.64.0.0", 10, "ipv4"],
	["fd7a:115c:a1e0::", 48, "ipv6"],
]);
const LOOPBACK_RANGES = blockList([
	["127.0.0.0", 8, "ipv4"],
	["::1", 128, "ipv6"],
]);

export function classifyAddress(address: string): AddressKind | null {
	const family = net.isIPv4(address) ? "ipv4" : net.isIPv6(address) ? "ipv6" : null;
	if (!family) return null;
	if (LOOPBACK_RANGES.check(address, family)) return "loopback";
	if (TAILNET_RANGES.check(address, family)) return "tailnet";
	if (LAN_RANGES.check(address, family)) return "lan";
	return null;
}

function localAddresses(): Set<string> {
	const out = new Set<string>();
	for (const entries of Object.values(os.networkInterfaces())) {
		for (const entry of entries ?? []) out.add(entry.address.toLowerCase());
	}
	return out;
}

export class GatewayConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "GatewayConfigError";
	}
}

/**
 * Validates `council.gateway.lan` / `council.gateway.tailnet`. Every entry must be an IP literal of the declared
 * kind (loopback is accepted in either list) and currently assigned to a local interface.
 */
export function resolveBindAddresses(settings: Pick<GatewaySettings, "lan" | "tailnet">): BindAddress[] {
	const assigned = localAddresses();
	const out: BindAddress[] = [];
	const seen = new Set<string>();
	const check = (address: string, expected: "lan" | "tailnet") => {
		const normalized = address.trim().toLowerCase();
		if (!net.isIP(normalized))
			throw new GatewayConfigError(`council.gateway.${expected}: "${address}" is not an IP literal`);
		const kind = classifyAddress(normalized);
		if (kind === null) {
			throw new GatewayConfigError(
				`council.gateway.${expected}: ${address} is not a LAN, tailnet or loopback address (unspecified/public addresses are refused)`,
			);
		}
		if (kind !== "loopback" && kind !== expected) {
			throw new GatewayConfigError(`council.gateway.${expected}: ${address} is a ${kind} address`);
		}
		if (!assigned.has(normalized)) {
			throw new GatewayConfigError(`council.gateway.${expected}: ${address} is not assigned to any local interface`);
		}
		if (seen.has(normalized)) return;
		seen.add(normalized);
		out.push({ address: normalized, kind });
	};
	for (const address of settings.lan) check(address, "lan");
	for (const address of settings.tailnet) check(address, "tailnet");
	if (out.length === 0) throw new GatewayConfigError("council.gateway: no lan or tailnet address configured");
	return out;
}

const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

export function validateHostnames(hostnames: readonly string[]): string[] {
	return hostnames.map(raw => {
		const name = raw.trim().toLowerCase().replace(/\.$/, "");
		if (!HOSTNAME.test(name) || net.isIP(name)) {
			throw new GatewayConfigError(`council.gateway.hostnames: "${raw}" is not a DNS hostname`);
		}
		return name;
	});
}

/** `https://host[:port]` as browsers serialize Origin. */
export function originFor(host: string, port: number): string {
	const h = net.isIPv6(host) ? `[${host}]` : host;
	return port === 443 ? `https://${h}` : `https://${h}:${port}`;
}
