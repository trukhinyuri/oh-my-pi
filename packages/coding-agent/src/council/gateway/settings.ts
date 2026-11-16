/**
 * Settings for the council mobile gateway (`council.gateway.*`). Declared here; registered through
 * `config/all-settings.ts`. The daemon reads them and passes {@link GatewaySettings} to `startCouncilGateway`.
 */
import { register } from "../../config/registry";
import type { Settings } from "../../config/settings";
import type { GatewaySettings } from "./net";

export const cfgCouncilGatewayEnabled = register({
	id: "council.gateway.enabled",
	type: "boolean",
	default: false,
	ui: {
		tab: "interaction",
		group: "Council phone",
		label: "Phone Gateway",
		description: "Serve the council phone app (Android PWA) over HTTPS/WSS on the LAN and tailnet addresses below",
	},
});

export const cfgCouncilGatewayLan = register({
	id: "council.gateway.lan",
	type: "array",
	default: [] as readonly string[],
	ui: {
		tab: "interaction",
		group: "Council phone",
		label: "LAN Addresses",
		description: "Explicit LAN IP addresses of this machine to bind (RFC 1918 / IPv6 ULA); never 0.0.0.0",
		editor: "json",
	},
});

export const cfgCouncilGatewayTailnet = register({
	id: "council.gateway.tailnet",
	type: "array",
	default: [] as readonly string[],
	ui: {
		tab: "interaction",
		group: "Council phone",
		label: "Tailnet Addresses",
		description: "Explicit Tailscale IP addresses of this machine to bind (100.64.0.0/10, fd7a:115c:a1e0::/48)",
		editor: "json",
	},
});

export const cfgCouncilGatewayHostnames = register({
	id: "council.gateway.hostnames",
	type: "array",
	default: [] as readonly string[],
	ui: {
		tab: "interaction",
		group: "Council phone",
		label: "Hostnames",
		description:
			"Names the phone uses to reach the gateway (e.g. the MagicDNS name); WebAuthn needs a hostname, not an IP. First = primary",
		editor: "json",
	},
});

export const cfgCouncilGatewayPort = register({
	id: "council.gateway.port",
	type: "number",
	default: 18443,
	ui: {
		tab: "interaction",
		group: "Council phone",
		label: "Port",
		description: "HTTPS/WSS port of the phone gateway",
	},
});

export const cfgCouncilGatewayPush = register({
	id: "council.gateway.push",
	type: "boolean",
	default: true,
	ui: {
		tab: "interaction",
		group: "Council phone",
		label: "Push Notifications",
		description:
			"Content-free Web Push ('new message') via the phone's push service; always off under the local install",
	},
});

/** Reads `council.gateway.*` for `startCouncilGateway`. */
export function readGatewaySettings(settings: Settings): GatewaySettings {
	return {
		enabled: cfgCouncilGatewayEnabled.get(settings),
		lan: cfgCouncilGatewayLan.get(settings),
		tailnet: cfgCouncilGatewayTailnet.get(settings),
		hostnames: cfgCouncilGatewayHostnames.get(settings),
		port: cfgCouncilGatewayPort.get(settings),
		push: cfgCouncilGatewayPush.get(settings),
	};
}
