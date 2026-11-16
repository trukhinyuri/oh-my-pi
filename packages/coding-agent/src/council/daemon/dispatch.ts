/**
 * Shared dispatch policy for the two ways into the daemon: the IPC socket
 * (desktop GUI, CLI) and the in-process mobile gateway backend. Both resolve the
 * same tier (with escalation) and run the same handlers; the phone path is
 * stricter (A12): no desktop-only methods, no relax_privacy/consent, presence
 * only with a verified phone proof, and phone chat is never a consequential channel.
 */
import type { CouncilGatewayBackend, GatewayCaller } from "../gateway/types";
import {
	COUNCIL_DESKTOP_ONLY_METHODS,
	COUNCIL_IPC_ERRORS,
	COUNCIL_IPC_TIERS,
	type CouncilEvent,
	type CouncilEventTopic,
	type CouncilSettings,
	controlsSetTier,
	councilSettingsTier,
	type IpcTier,
} from "../ipc-protocol";
import type { Controls } from "../types";
import type { CallAudioLinkLike } from "./calls";
import {
	type CouncilMethod,
	type IpcCallContext,
	IpcError,
	type MethodHandler,
	type MethodHandlers,
} from "./ipc-server";

/** Desktop-session plumbing a phone never needs, beyond the contract's desktop-only list. */
const PHONE_DENIED: Partial<Record<CouncilMethod, true>> = { "council.bm.tools": true, "council.bm.call": true };

export interface TierSources {
	controls: (personaId: string | undefined) => Controls;
	settings: () => CouncilSettings;
}

/** Static tier, escalated for control relaxations and retention growth. */
export function createTierResolver(src: TierSources): (method: CouncilMethod, params: unknown) => IpcTier {
	return (method, params) => {
		const p = params && typeof params === "object" ? (params as Record<string, unknown>) : {};
		if (method === "council.controls.set") {
			const personaId = typeof p.personaId === "string" ? p.personaId : undefined;
			const next = p.controls && typeof p.controls === "object" ? (p.controls as Partial<Controls>) : {};
			return controlsSetTier(src.controls(personaId), next);
		}
		if (method === "council.settings.set") {
			const next = p.settings && typeof p.settings === "object" ? (p.settings as Partial<CouncilSettings>) : {};
			return councilSettingsTier(src.settings(), next);
		}
		return COUNCIL_IPC_TIERS[method];
	};
}

export interface EventFanout {
	publish(event: CouncilEvent): void;
	subscribe(topics: CouncilEventTopic[], onEvent: (event: CouncilEvent) => void): () => void;
}

export function createEventFanout(): EventFanout {
	const subs = new Set<{ topics: Set<CouncilEventTopic>; onEvent: (e: CouncilEvent) => void }>();
	return {
		publish(event) {
			for (const sub of subs) if (sub.topics.has(event.topic)) sub.onEvent(event);
		},
		subscribe(topics, onEvent) {
			const sub = { topics: new Set(topics), onEvent };
			subs.add(sub);
			return () => {
				subs.delete(sub);
			};
		},
	};
}

export interface GatewayBackendDeps {
	handlers: MethodHandlers;
	resolveTier: (method: CouncilMethod, params: unknown) => IpcTier;
	events: EventFanout;
	attachPhone: (callId: string, speaker: (pcm: Int16Array) => void) => CallAudioLinkLike;
}

export function createGatewayBackend(d: GatewayBackendDeps): CouncilGatewayBackend {
	const call = async (method: string, params: unknown, caller: GatewayCaller): Promise<unknown> => {
		const m = method as CouncilMethod;
		if (!(m in COUNCIL_IPC_TIERS) || COUNCIL_DESKTOP_ONLY_METHODS[m] || PHONE_DENIED[m]) {
			throw new IpcError(COUNCIL_IPC_ERRORS.tierDenied, `${method} is not available from a phone`);
		}
		const tier = d.resolveTier(m, params);
		if (tier === "relax_privacy" || tier === "consent") {
			throw new IpcError(COUNCIL_IPC_ERRORS.tierDenied, "privacy relaxations and consent are desktop-only", {
				reason: "phone",
			});
		}
		if (tier === "presence" && !caller.presence)
			throw new IpcError(COUNCIL_IPC_ERRORS.presenceRequired, "presence required");
		const handler = d.handlers[m] as MethodHandler<typeof m> | undefined;
		if (!handler) throw new IpcError(-32601, `method ${method} is not available`);
		// A12: phone chat is plain chat, never a consequential-command channel.
		const ctx: IpcCallContext = {
			connectionId: `phone:${caller.deviceId}`,
			peer: null,
			client: "phone",
			presenceVerified: false,
		};
		return handler(params as never, ctx);
	};
	return {
		// The generic signature only narrows the result type; the dispatch is identical for every method.
		call: call as CouncilGatewayBackend["call"],
		subscribe: (topics, onEvent) => d.events.subscribe(topics, onEvent),
		attachCallAudio: (callId, _caller, speaker) => d.attachPhone(callId, speaker),
	};
}
