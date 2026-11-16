/**
 * Server-side implementations of every council IPC method (ipc-protocol.ts).
 * Tiers are enforced by the IPC server before a handler runs; handlers only
 * add method-specific rules (I8 consent check on persona upsert, I13/A12
 * channel for chat and watch rules, pin/edit limits).
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { CouncilRuntime } from "../contracts";
import { importChatExport } from "../memory/chat-import";
import { type BmReadAccess, bmCall, bmTools } from "./bm-forward";
import {
	type CouncilEvent,
	type CouncilStatus,
	type MissionInfo,
	type RoutineInfo,
	type SearchHit,
	COUNCIL_IPC_PROTOCOL_VERSION,
} from "../ipc-protocol";
import type { CouncilScheduler } from "../scheduler/scheduler";
import type { InboxStore, MissionRecord, MissionStore, RoutineStore, UsageLedger } from "../scheduler/stores";
import type { RunBackend } from "../scheduler/runner";
import type { SessionJoinManager } from "../drivers/sessions";
import type { WatchRuleStore } from "../proactivity/watch-rules";
import type { PrivacyLogEntry } from "../perception/pipeline";
import type { ChatMessage, Install, MemoryItem, Persona, PersonaActivity, PositionChange } from "../types";
import type { ApprovalCards } from "./approvals";
import type { CallManager } from "./calls";
import type { ChatStore } from "./chat-store";
import type { ControlsStore } from "./controls";
import type { ConversationEngine } from "./conversation";
import type { IpcCallContext, MethodHandlers } from "./ipc-server";
import { IpcError } from "./ipc-server";
import { readJsonl, rewriteJsonl } from "./jsonl";
import type { LiveLock } from "./live-lock";
import type { DaemonPaths } from "./paths";
import type { CouncilSettingsStore } from "./settings-store";

export interface HandlerDeps {
	install: Install;
	version: string;
	startedAt: number;
	paths: DaemonPaths;
	runtime: CouncilRuntime;
	templates: () => Array<{ id: string; title: string; persona: Partial<Persona> }>;
	chats: ChatStore;
	controls: ControlsStore;
	conversation: ConversationEngine;
	approvals: ApprovalCards;
	calls: CallManager;
	watch: WatchRuleStore;
	routines: RoutineStore;
	missions: MissionStore;
	inbox: InboxStore;
	usage: UsageLedger;
	scheduler: CouncilScheduler;
	sessions: SessionJoinManager;
	settings: CouncilSettingsStore;
	live: LiveLock;
	backend: RunBackend;
	activity: Map<string, PersonaActivity>;
	servers: () => Promise<CouncilStatus["servers"]>;
	/** Daemon-owned Basic Memory, read side (council.bm.*, A6). */
	bm: BmReadAccess;
	/** Live capture state, identical to the last perception_indicator event. */
	perception: () => CouncilStatus["perception"];
	degraded: () => string[];
	publish: (event: CouncilEvent) => void;
	stopAll: () => Promise<void>;
	onConsentRevoked?: (personaId: string) => void;
	bench: boolean;
}

const EDIT_WINDOW_MS = 15 * 60_000;
const MAX_PINNED = 3;

function newPersonaId(name: string): string {
	const slug = name
		.toLowerCase()
		.normalize("NFKD")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40);
	return `${slug || "persona"}-${crypto.randomBytes(3).toString("hex")}`;
}

function chatResult(message: ChatMessage, deps: HandlerDeps): ChatMessage {
	deps.publish({ topic: "chat", message });
	return message;
}

export function buildHandlers(d: HandlerDeps): MethodHandlers {
	const { runtime, chats, controls } = d;
	const persona = (id: string) => runtime.personas.get(id);

	const status = async (): Promise<CouncilStatus> => {
		const personas = await runtime.personas.list();
		return {
			install: d.install,
			live: d.live.held,
			version: d.version,
			protocol: COUNCIL_IPC_PROTOCOL_VERSION,
			uptimeMs: Date.now() - d.startedAt,
			controls: controls.get(),
			personas: personas.map(p => ({ id: p.id, activity: d.activity.get(p.id) ?? "idle" })),
			servers: await d.servers(),
			degraded: d.degraded(),
			perception: { ...d.perception() },
		};
	};

	return {
		"council.status": status,

		"council.persona.list": () => runtime.personas.list(),
		"council.persona.get": ({ id }) => persona(id),
		"council.persona.upsert": async ({ persona: p }) => {
			// I8: personas of real people need consent; company colleagues without consent are refused.
			await runtime.consent.assertAllowed(p);
			const now = new Date().toISOString();
			const next: Persona = {
				...p,
				id: p.id || newPersonaId(p.name),
				createdAt: p.createdAt || now,
				updatedAt: now,
			};
			const saved = await runtime.personas.upsert(next);
			chats.syncPersonaChats(await runtime.personas.list());
			return saved;
		},
		"council.persona.duplicate": async ({ id, name }) => {
			const src = await persona(id);
			const now = new Date().toISOString();
			const copy: Persona = {
				...structuredClone(src),
				id: newPersonaId(name),
				name,
				primary: false,
				version: 1,
				createdAt: now,
				updatedAt: now,
			};
			await runtime.consent.assertAllowed(copy);
			const saved = await runtime.personas.upsert(copy);
			chats.syncPersonaChats(await runtime.personas.list());
			return saved;
		},
		"council.persona.rollback": ({ id, version }) => runtime.personas.rollback(id, version),
		"council.persona.templates": () => d.templates(),
		"council.persona.generateAvatar": async ({ id, prompt: description }) => {
			const p = await persona(id);
			const out = path.join(d.paths.root, "personas", p.id, `avatar-${Date.now()}.png`);
			const result = await d.backend.run(
				{
					runId: crypto.randomUUID(),
					persona: p,
					install: d.install,
					kind: "test",
					prompt: `Generate one square avatar image (512×512, no text, no real person's likeness) for a council persona described as: ${description}\nSave it as PNG exactly at ${out} using your image generation tool, then reply with the path only.`,
					deadlineMs: 5 * 60_000,
				},
				AbortSignal.timeout(6 * 60_000),
			);
			if (!result.ok || !fs.existsSync(out))
				throw new Error(`avatar generation failed: ${result.error ?? "no image was written"}`);
			return { path: out };
		},

		"council.chat.list": () => chats.listChats(),
		"council.chat.create": async ({ kind, personaIds, title }) => {
			const ps = await Promise.all(personaIds.map(persona));
			return chats.createChat(kind, personaIds, title ?? ps.map(p => p.name).join(", "));
		},
		"council.chat.history": ({ chatId, before, limit }) => chats.history(chatId, limit, before),
		"council.chat.send": async (params, ctx: IpcCallContext) => {
			const chat = chats.getChat(params.chatId);
			const expiresAt = chat.disappearingHours
				? new Date(Date.now() + chat.disappearingHours * 3_600_000).toISOString()
				: undefined;
			const { message, duplicate } = await chats.appendUserMessage(
				params.chatId,
				{
					text: params.text,
					replyTo: params.replyTo,
					threadId: params.threadId,
					attachments: params.attachments,
					...(params.voiceNotePath
						? { voiceNote: { path: params.voiceNotePath, durationMs: 0, transcript: params.text } }
						: {}),
				},
				params.clientMessageId,
			);
			const stored = expiresAt && !duplicate ? await chats.updateMessage(message.id, { expiresAt }) : message;
			if (!duplicate) {
				chatResult(stored, d);
				// A12: only a GUI composer message carrying a presence proof may contain consequential commands.
				void d.conversation.enqueue(
					stored,
					ctx.presenceVerified ? "gui_composer_with_presence" : ctx.client === "phone" ? "ipc" : "gui_composer",
				);
			}
			return stored;
		},
		"council.chat.edit": async ({ messageId, text }) => {
			const m = chats.getMessage(messageId);
			if (m.author.type !== "yuri") throw new IpcError(-32602, "only your own messages can be edited");
			if (Date.now() - Date.parse(m.at) > EDIT_WINDOW_MS)
				throw new IpcError(-32602, "messages can be edited for 15 minutes");
			return chatResult(await chats.updateMessage(messageId, { text, editedAt: new Date().toISOString() }), d);
		},
		"council.chat.react": async ({ messageId, emoji }) => {
			const m = chats.getMessage(messageId);
			const reactions = { ...m.reactions };
			if (emoji) reactions.yuri = emoji;
			else delete reactions.yuri;
			return chatResult(await chats.updateMessage(messageId, { reactions }), d);
		},
		"council.chat.pin": async ({ messageId, pinned }) => {
			const m = chats.getMessage(messageId);
			if (pinned) {
				const count = chats.history(m.chatId, 500).filter(x => x.pinned && x.id !== messageId).length;
				if (count >= MAX_PINNED) throw new IpcError(-32602, "at most 3 pinned messages per chat");
			}
			return chatResult(await chats.updateMessage(messageId, { pinned }), d);
		},
		"council.chat.star": async ({ messageId, starred }) =>
			chatResult(await chats.updateMessage(messageId, { starred }), d),
		"council.chat.stop": ({ chatId }) => ({ stopped: d.conversation.stop(chatId) }),
		"council.chat.settings": ({ chatId, disappearingHours, muted, pinned }) => {
			if (pinned) {
				const pinnedChats = chats.listChats().filter(c => c.pinned && c.id !== chatId).length;
				if (pinnedChats >= MAX_PINNED) throw new IpcError(-32602, "at most 3 pinned chats");
			}
			return chats.updateChat(chatId, {
				...(disappearingHours !== undefined ? { disappearingHours } : {}),
				...(muted !== undefined ? { muted } : {}),
				...(pinned !== undefined ? { pinned } : {}),
			});
		},
		"council.search": async ({ query, scope }) => {
			const hits: SearchHit[] = [];
			if (scope.includes("chats")) {
				for (const m of chats.search(query, 50)) {
					hits.push({
						kind: "chat",
						id: m.id,
						chatId: m.chatId,
						snippet: m.text.slice(0, 200),
						at: m.at,
						...(m.author.type === "persona" ? { personaId: m.author.personaId } : {}),
					});
				}
			}
			if (scope.includes("memory")) {
				for (const p of await runtime.personas.list()) {
					for (const item of await runtime.memory.query(p.id, query, { limit: 10 })) {
						hits.push({
							kind: "memory",
							id: item.id,
							personaId: p.id,
							snippet: item.text.slice(0, 200),
							at: item.recordedAt,
						});
					}
				}
			}
			if (scope.includes("transcripts")) {
				const q = query.toLowerCase();
				for (const name of fs.existsSync(d.paths.calls) ? fs.readdirSync(d.paths.calls) : []) {
					for (const rec of readJsonl<{ at: string; text?: string }>(path.join(d.paths.calls, name))) {
						if (rec.text?.toLowerCase().includes(q))
							hits.push({
								kind: "transcript",
								id: name.replace(/\.jsonl$/, ""),
								snippet: rec.text.slice(0, 200),
								at: rec.at,
							});
					}
				}
			}
			return hits.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 100);
		},

		"council.card.resolve": async ({ cardId, decision, answer }) => ({
			ok: await d.approvals.resolve(cardId, decision, answer),
		}),

		"council.call.start": ({ chatId }) => d.calls.start(chatId),
		"council.call.end": ({ callId, rating }) => d.calls.end(callId, rating),
		"council.call.settings": ({ callId, personaId, ...s }) => {
			d.calls.settings(callId, personaId, s);
			return { ok: true };
		},
		"council.call.invite": ({ callId, personaId }) => {
			d.calls.invite(callId, personaId);
			return { ok: true };
		},
		"council.call.rate": async ({ callId, rating, note }) => {
			await d.calls.rate(callId, rating, note);
			return { ok: true };
		},
		...(d.bench
			? { "council.bench.injectAudio": ({ callId, wavPath }) => d.calls.injectAudio(callId, wavPath) }
			: {}),

		"council.controls.get": ({ personaId }) => controls.get(personaId),
		"council.controls.set": ({ personaId, controls: patch }) => controls.set(personaId, patch),
		"council.controls.stopAll": async () => {
			await d.stopAll();
			return { ok: true };
		},
		"council.live.switch": async ({ install }) => {
			d.live.setPreferred(install);
			await d.live.reconcile();
			return { live: install };
		},

		"council.memory.query": ({ personaId, query, partition }) =>
			runtime.memory.query(personaId, query, { partition, limit: 50 }),
		"council.memory.forget": async ({ personaId, itemId }) => {
			await runtime.memory.forget(personaId, itemId);
			return { ok: true };
		},
		"council.memory.write": ({ personaId, partition, text, kind }) => {
			const now = new Date().toISOString();
			return runtime.memory.write({
				personaId,
				partition,
				text,
				source: "council-memory-editor",
				kind,
				validFrom: now,
				legalBasis: "own data (Yuri)",
				authoredBy: "yuri",
			});
		},
		"council.memory.supersede": async ({ personaId, itemId, reason }) => {
			await runtime.memory.supersede(personaId, itemId, reason);
			return { ok: true };
		},
		"council.memory.resign": async ({ personaId, itemId }) => {
			const [item] = (await runtime.memory.query(personaId, itemId, { limit: 200 })).filter(i => i.id === itemId);
			if (!item) throw new IpcError(-32602, `memory item ${itemId} not found`);
			const { signature: _old, ...unsigned } = item;
			const resigned: MemoryItem = { ...unsigned, signature: runtime.memory.sign(unsigned) };
			if (!runtime.memory.verify(resigned)) throw new Error("re-signed item failed verification");
			return resigned;
		},
		// Encrypted archive (AES-256-GCM, scrypt passphrase); core excludes keys and shredded personas.
		"council.memory.export": ({ path: target, passphrase }) =>
			runtime.memory.exportArchive(path.resolve(target), passphrase),
		"council.memory.import": async ({ path: source, source: kind, passphrase, personaIds }) => {
			if (kind === "council") {
				if (!passphrase) throw new IpcError(-32602, "a council archive needs its passphrase");
				const result = await runtime.memory.importArchive(path.resolve(source), passphrase);
				// The daemon's Basic Memory child watches 90 Council/, so restored notes are re-indexed by its watcher.
				const warnings = "warnings" in result && Array.isArray(result.warnings) ? result.warnings.map(String) : [];
				return { imported: result.items, warnings };
			}
			let targets = personaIds ?? [];
			if (targets.length === 0) {
				const personas = await runtime.personas.list();
				const primary = personas.find(p => p.primary) ?? personas[0];
				if (!primary) throw new IpcError(-32602, "create a persona before importing memory");
				targets = [primary.id];
			}
			for (const id of targets) await runtime.personas.get(id);
			const { imported } = await importChatExport(runtime.memory, targets, path.resolve(source), kind);
			return { imported, warnings: [] };
		},
		"council.positions": ({ personaId, issueId }) =>
			readJsonl<PositionChange>(d.paths.positions).filter(
				p => p.personaId === personaId && (!issueId || p.issueId === issueId),
			),

		"council.watch.list": ({ personaId }) => d.watch.list(personaId),
		"council.watch.propose": ({ personaId, description }) =>
			d.watch.propose({ personaId, description, createdBy: "yuri" }),
		"council.watch.confirm": ({ id, active }, ctx) =>
			d.watch.confirm(id, active, ctx.presenceVerified ? "gui_composer_with_presence" : "ipc"),

		"council.routine.list": ({ personaId }) => d.routines.list(personaId),
		"council.routine.upsert": async ({ routine }) => {
			await persona(routine.personaId);
			const saved: RoutineInfo = d.routines.upsert(routine);
			return saved;
		},
		"council.routine.test": async ({ id }) => ({ runId: await d.scheduler.testRoutine(id) }),
		"council.mission.start": async ({ personaId, goal, verify, tokenBudget }) => {
			await persona(personaId);
			if (!verify.trim()) throw new IpcError(-32602, "a mission needs a verify command (done when it exits 0)");
			const m: MissionRecord = {
				id: crypto.randomUUID(),
				personaId,
				goal,
				verify,
				tokenBudget,
				tokensUsed: 0,
				runs: 0,
				state: "running",
				install: d.install,
				createdAt: new Date().toISOString(),
				stalls: 0,
				maxRuns: 20,
			};
			d.missions.save(m);
			return { missionId: m.id };
		},
		"council.mission.list": ({ personaId }) =>
			d.missions.list(personaId).map((m): MissionInfo => ({
				id: m.id,
				personaId: m.personaId,
				goal: m.goal,
				verify: m.verify,
				tokenBudget: m.tokenBudget,
				tokensUsed: m.tokensUsed,
				runs: m.runs,
				state: m.state,
				...(m.lastRunAt ? { lastRunAt: m.lastRunAt } : {}),
				...(m.lastSummary ? { lastSummary: m.lastSummary } : {}),
			})),
		"council.mission.stop": ({ missionId }) => {
			const m = d.missions.get(missionId);
			d.missions.save({ ...m, state: "stopped" });
			return { ok: true };
		},

		"council.session.list": () => d.sessions.list(),
		"council.session.join": async ({ personaId, sessionRef, route }) => {
			await persona(personaId);
			const rec = await d.sessions.join(personaId, sessionRef, route);
			return { joinId: rec.joinId };
		},
		"council.session.leave": async ({ joinId }) => {
			await d.sessions.leave(joinId);
			return { ok: true };
		},
		"council.session.preview": async ({ joinId, limit }) =>
			(await d.sessions.preview(joinId, limit)).map(e => ({ at: e.at, role: e.role, text: e.text })),
		"council.session.takeover": ({ joinId, mode }) => {
			d.sessions.setMode(joinId, mode);
			return { ok: true };
		},

		"council.consent.list": () => runtime.consent.list(),
		"council.consent.record": ({ record }) => runtime.consent.record(record),
		"council.consent.revoke": async ({ id }) => {
			const rec = (await runtime.consent.list()).find(c => c.id === id);
			const result = await runtime.consent.revoke(id);
			if (rec) d.onConsentRevoked?.(rec.personaId);
			return result;
		},

		"council.privacy.captured": ({ since }) =>
			readJsonl<PrivacyLogEntry>(d.paths.privacyLog)
				.filter(e => !since || e.at >= since)
				.map(e => ({
					at: e.at,
					source: e.source,
					...(e.window ? { window: e.window } : {}),
					redacted: e.redacted,
				})),
		"council.privacy.delete": async ({ before, source }) => {
			const cutoff = before ?? new Date(Date.now() + 1000).toISOString();
			let deleted = 0;
			await rewriteJsonl<PrivacyLogEntry>(d.paths.privacyLog, entries =>
				entries.filter(e => {
					const drop = e.at < cutoff && (!source || source === "all" || e.source === source);
					if (drop) deleted++;
					return !drop;
				}),
			);
			if (!source || source === "all" || source === "screen") {
				for (const name of fs.existsSync(d.paths.perception) ? fs.readdirSync(d.paths.perception) : []) {
					const day = name.slice(0, 10);
					if (`${day}T23:59:59.999Z` < cutoff) {
						fs.rmSync(path.join(d.paths.perception, name), { force: true });
						deleted++;
					}
				}
			}
			return { deleted };
		},

		"council.bm.tools": () => bmTools(d.bm),
		"council.bm.call": ({ tool, args }) => bmCall(d.bm, tool, args ?? {}),
		"council.usage": ({ since }) => d.usage.summary(since),
		"council.settings.get": () => d.settings.get(),
		"council.settings.set": ({ settings }) => d.settings.set(settings),
	};
}
