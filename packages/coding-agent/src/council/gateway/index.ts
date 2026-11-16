/**
 * Council mobile gateway (Android PWA over HTTPS/WSS on LAN and tailnet only). The daemon starts it with
 * {@link startCouncilGateway} and wires desktop-only `council.gateway.*` IPC methods to `handle.ipc`.
 */
export { GatewayConfigError, type GatewaySettings, resolveBindAddresses, validateHostnames } from "./net";
export { opusVersion } from "./opus";
export { PHONE_EVENT_TOPICS, PHONE_METHOD_RULES } from "./policy";
export { startCouncilGateway } from "./server";
export { readGatewaySettings } from "./settings";
export type {
	CallAudioLink,
	CouncilGatewayBackend,
	CouncilGatewayHandle,
	CouncilGatewayOptions,
	GatewayCaller,
	GatewayDesktopEvent,
	GatewayIpcHandlers,
	GatewayIpcMethod,
	Pcm48kMono,
} from "./types";
