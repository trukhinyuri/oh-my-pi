/**
 * Phone device policy and data residency.
 *
 * Tier policy: `read` and `act` methods are allowed, `presence` methods only with a verified phone PresenceProof,
 * `relax_privacy` and `consent` never (desktop-only, polkit). On top of the tier, every contract method has an
 * explicit phone rule (the map is exhaustive, so a new contract method fails to compile until it is classified):
 * methods that carry perception data, captured screen text, other sessions' transcripts, desktop file paths or
 * consent records stay on the desktop.
 *
 * Residency: results and events are sanitized before they leave the gateway — perception topics are never
 * forwarded, observed screen/mic memory items and screen-derived evidence are dropped, messages the daemon marks
 * `desktop_only` become placeholders, and any text with a secret-scanner hit is withheld (I14).
 */
import type { SecretScanner } from "../contracts";
import {
	COUNCIL_DESKTOP_ONLY_METHODS,
	COUNCIL_IPC_TIERS,
	type CouncilEvent,
	type CouncilEventTopic,
	type CouncilIpcMethods,
	type IpcTier,
	type SearchHit,
} from "../ipc-protocol";
import type { ChatCard, ChatMessage, MemoryItem, PositionChange, Verdict } from "../types";

type PhoneRule = "allow" | "gateway" | { deny: string };

const DESKTOP_ONLY_PERCEPTION = { deny: "perception data stays on the desktop" } as const;
const DESKTOP_ONLY_SESSIONS = { deny: "joined sessions are desktop-only (other harness content)" } as const;
const DESKTOP_ONLY_CONSENT = { deny: "consent is desktop-only" } as const;
const DESKTOP_ONLY_PATHS = { deny: "desktop file paths are not accepted from the phone" } as const;
const DESKTOP_ONLY = { deny: "desktop-only method" } as const;

export const PHONE_METHOD_RULES: { [K in keyof CouncilIpcMethods]: PhoneRule } = {
	"council.hello": { deny: "the gateway handshake replaces hello" },
	"council.presence.register": DESKTOP_ONLY,
	"council.bench.injectAudio": DESKTOP_ONLY,
	"council.status": "allow",
	"council.persona.list": "allow",
	"council.persona.get": "allow",
	"council.persona.upsert": "allow",
	"council.persona.duplicate": "allow",
	"council.persona.rollback": "allow",
	"council.persona.templates": "allow",
	"council.persona.generateAvatar": DESKTOP_ONLY_PATHS,
	"council.chat.list": "allow",
	"council.chat.create": "allow",
	"council.chat.history": "allow",
	"council.chat.send": "allow",
	"council.chat.edit": "allow",
	"council.chat.react": "allow",
	"council.chat.pin": "allow",
	"council.chat.star": "allow",
	"council.chat.stop": "allow",
	"council.chat.settings": "allow",
	"council.search": "allow",
	"council.card.resolve": "allow",
	"council.call.start": "allow",
	"council.call.end": "allow",
	"council.call.settings": "allow",
	"council.call.invite": "allow",
	"council.call.rate": "allow",
	"council.controls.get": "allow",
	"council.controls.set": "allow",
	"council.controls.stopAll": "allow",
	"council.live.switch": DESKTOP_ONLY,
	"council.memory.query": "allow",
	"council.memory.forget": "allow",
	"council.memory.write": "allow",
	"council.memory.supersede": "allow",
	"council.memory.resign": "allow",
	"council.memory.export": DESKTOP_ONLY_PATHS,
	"council.memory.import": DESKTOP_ONLY_PATHS,
	"council.positions": "allow",
	"council.watch.list": "allow",
	"council.watch.propose": "allow",
	"council.watch.confirm": "allow",
	"council.routine.list": "allow",
	"council.routine.upsert": "allow",
	"council.routine.test": "allow",
	"council.mission.start": "allow",
	"council.mission.list": "allow",
	"council.mission.stop": "allow",
	"council.session.list": DESKTOP_ONLY_SESSIONS,
	"council.session.join": DESKTOP_ONLY_SESSIONS,
	"council.session.leave": DESKTOP_ONLY_SESSIONS,
	"council.session.preview": DESKTOP_ONLY_SESSIONS,
	"council.session.takeover": DESKTOP_ONLY_SESSIONS,
	"council.consent.list": DESKTOP_ONLY_CONSENT,
	"council.consent.record": DESKTOP_ONLY_CONSENT,
	"council.consent.revoke": DESKTOP_ONLY_CONSENT,
	"council.privacy.captured": DESKTOP_ONLY_PERCEPTION,
	"council.privacy.delete": DESKTOP_ONLY_PERCEPTION,
	"council.events.subscribe": "gateway",
	"council.usage": "allow",
	"council.settings.get": DESKTOP_ONLY,
	"council.settings.set": DESKTOP_ONLY,
	"council.gateway.status": DESKTOP_ONLY,
	"council.gateway.pair.begin": DESKTOP_ONLY,
	"council.gateway.pair.confirm": DESKTOP_ONLY,
	"council.gateway.devices": DESKTOP_ONLY,
	"council.gateway.revoke": DESKTOP_ONLY,
	// Read-only BM forwarding exists for desktop omp sessions (bm-proxy), not phones.
	"council.bm.tools": DESKTOP_ONLY,
	"council.bm.call": DESKTOP_ONLY,
};

export type PhoneDecision =
	| { ok: true; tier: "read" | "act" | "presence" }
	| { ok: false; reason: string; presenceRequired?: boolean };

/** Fields that would let a caller claim an identity or channel; identity comes from the authenticated device. */
const IDENTITY_FIELDS = ["author", "sender", "from", "caller", "deviceId", "presence", "channel", "origin"];

export function isCouncilMethod(method: string): method is keyof CouncilIpcMethods {
	return Object.hasOwn(PHONE_METHOD_RULES, method);
}

/**
 * Decides whether a phone may call `method` with `params`. `tier` is the effective tier (callers escalate
 * controls.set via controlsSetTier before calling). `presenceVerified` means a valid proof for exactly this call.
 * `isOwnUpload` accepts only files this device uploaded through the gateway; any other path is refused.
 */
export function decidePhoneCall(
	method: string,
	params: unknown,
	tier: IpcTier,
	presenceVerified: boolean,
	isOwnUpload: (path: string) => boolean = () => false,
): PhoneDecision {
	if (!isCouncilMethod(method)) return { ok: false, reason: `unknown method ${method}` };
	const rule = PHONE_METHOD_RULES[method];
	if (rule === "gateway") return { ok: false, reason: `${method} is handled by the gateway frame protocol` };
	if (rule !== "allow") return { ok: false, reason: rule.deny };
	if (COUNCIL_DESKTOP_ONLY_METHODS[method]) return { ok: false, reason: DESKTOP_ONLY.deny };
	if (params === null || typeof params !== "object" || Array.isArray(params)) {
		return { ok: false, reason: "params must be an object" };
	}
	for (const field of IDENTITY_FIELDS) {
		if (Object.hasOwn(params, field)) return { ok: false, reason: `caller-supplied "${field}" is not accepted` };
	}
	if (method === "council.chat.send") {
		const send = params as CouncilIpcMethods["council.chat.send"]["params"];
		const paths = [...(send.attachments ?? []).map(a => a.path), ...(send.voiceNotePath ? [send.voiceNotePath] : [])];
		if (paths.some(p => typeof p !== "string" || !isOwnUpload(p)))
			return { ok: false, reason: DESKTOP_ONLY_PATHS.deny };
	}
	switch (tier) {
		case "read":
		case "act":
			return { ok: true, tier };
		case "presence":
			return presenceVerified
				? { ok: true, tier }
				: { ok: false, reason: "presence proof required (biometric confirmation)", presenceRequired: true };
		case "relax_privacy":
		case "consent":
			return { ok: false, reason: `${tier} is desktop-only` };
	}
}

export function baseTier(method: keyof CouncilIpcMethods): IpcTier {
	return COUNCIL_IPC_TIERS[method];
}

// ── residency ───────────────────────────────────────────────────────────────

/** Exhaustive: a new contract topic fails to compile until it is classified. */
export const PHONE_EVENT_TOPICS: Record<CouncilEventTopic, boolean> = {
	chat: true,
	activity: true,
	call: true,
	controls: true,
	notifications: true,
	routines: true,
	status: true,
	perception_indicator: false,
	gateway: false,
};

const WITHHELD_SECRET = "[скрыто на телефоне: найден секрет — открой на компьютере]";
const WITHHELD_DESKTOP = "[доступно только на компьютере]";

export class ResidencyFilter {
	constructor(private readonly secrets: SecretScanner | undefined) {}

	text(value: string): string {
		return this.secrets?.scan(value).hit ? WITHHELD_SECRET : value;
	}

	#card(card: ChatCard): ChatCard | null {
		switch (card.type) {
			case "evidence": {
				const items = card.items
					.filter(item => item.kind !== "observed_screen_thirdparty")
					.map(item => ({ ...item, text: this.text(item.text) }));
				return { ...card, items };
			}
			case "draft":
				return { ...card, text: this.text(card.text) };
			case "question":
				return { ...card, prompt: this.text(card.prompt), options: card.options.map(o => this.text(o)) };
			case "position_change":
				return { ...card, explanation: this.text(card.explanation) };
			case "routine_event":
				return { ...card, summary: this.text(card.summary) };
			case "approval": {
				const payloadText = JSON.stringify(card.payload ?? null);
				return this.secrets?.scan(payloadText).hit ? { ...card, payload: WITHHELD_SECRET } : card;
			}
			case "artifact":
				// Artifact paths point into the desktop filesystem; the phone sees the title only.
				return { ...card, path: "" };
		}
	}

	message(message: ChatMessage): ChatMessage {
		if (message.residency === "desktop_only") {
			return {
				...message,
				text: WITHHELD_DESKTOP,
				cards: undefined,
				attachments: undefined,
				voiceNote: undefined,
			};
		}
		const { attachments: _attachments, ...rest } = message;
		return {
			...rest,
			text: this.text(message.text),
			voiceNote: message.voiceNote
				? {
						path: "",
						durationMs: message.voiceNote.durationMs,
						transcript: this.text(message.voiceNote.transcript),
					}
				: undefined,
			cards: message.cards?.map(card => this.#card(card)).filter((card): card is ChatCard => card !== null),
		};
	}

	memory(items: MemoryItem[]): MemoryItem[] {
		return items
			.filter(item => item.kind !== "observed_screen" && item.kind !== "observed_audio")
			.map(item => ({ ...item, text: this.text(item.text) }));
	}

	/** Sanitizes a method result before it is sealed for the phone. */
	result(method: keyof CouncilIpcMethods, result: unknown): unknown {
		switch (method) {
			case "council.chat.history":
				return (result as ChatMessage[]).map(m => this.message(m));
			case "council.chat.send":
			case "council.chat.edit":
			case "council.chat.react":
			case "council.chat.pin":
			case "council.chat.star":
				return this.message(result as ChatMessage);
			case "council.memory.query":
				return this.memory(result as MemoryItem[]);
			case "council.memory.write":
			case "council.memory.resign": {
				const [item] = this.memory([result as MemoryItem]);
				return item ?? null;
			}
			case "council.search":
				return (result as SearchHit[]).map(hit => ({ ...hit, snippet: this.text(hit.snippet) }));
			case "council.positions":
				return (result as Array<PositionChange & { verdict?: Verdict }>).map(p =>
					p.verdict ? { ...p, verdict: { ...p.verdict, reasons: p.verdict.reasons.map(r => this.text(r)) } } : p,
				);
			default:
				return result;
		}
	}

	/** Returns the phone-safe event or null when it must not leave the desktop. */
	event(event: CouncilEvent): CouncilEvent | null {
		if (!PHONE_EVENT_TOPICS[event.topic]) return null;
		switch (event.topic) {
			case "chat":
				return { ...event, message: this.message(event.message) };
			case "activity": {
				// Activity details can name what the persona is looking at on screen.
				const { detail: _detail, ...rest } = event;
				return rest;
			}
			case "call":
				return event.caption
					? { ...event, caption: { ...event.caption, text: this.text(event.caption.text) } }
					: event;
			case "notifications":
				return { ...event, text: this.text(event.text) };
			default:
				return event;
		}
	}
}
