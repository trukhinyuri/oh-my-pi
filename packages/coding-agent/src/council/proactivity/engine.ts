/**
 * Proactivity (spec §6, §12, I13, I16): a 1 Hz local salience gate over
 * perception → value (urgent detectors, active watch rules, persona lens)
 * against interruption cost (typing, focus, meeting, user speaking, DND, hour)
 * → bounded deferral to the next breakpoint with per-urgency deadlines (urgent
 * is immediate) → escalation (expression → bubble → voice line → speech) →
 * hourly budgets, one floor token across personas, and labels that adapt the
 * per-persona threshold. The remark itself comes from the persona's no-tools
 * reader (`CouncilBrain.considerProactive`), which must cite observed events.
 */
import { logger } from "@oh-my-pi/pi-utils";
import type { PerceptionEvent, Persona, ProactivityLevel, WatchRule } from "../types";
import { matchRule } from "./watch-rules";

export type Urgency = "low" | "normal" | "urgent";
export type Escalation = "expression" | "bubble" | "voice_line" | "speech";
export type Breakpoint =
	| "window_switch"
	| "command_finished"
	| "build_finished"
	| "commit"
	| "typing_pause"
	| "utterance_end";
export type ProactiveLabel = "accept" | "ignore" | "not_now" | "barge_in";

export interface SalienceHit {
	urgency: Urgency;
	value: number;
	reason: string;
	eventIds: string[];
	ruleId?: string;
}

const DESTRUCTIVE: Array<[RegExp, string]> = [
	[/\brm\s+(-[a-zA-Z]*[rf][a-zA-Z]*\s+)+(\/|~|\$HOME|\*|\.\s*$)/m, "rm -rf on a broad path"],
	[/\bgit\s+push\b[^\n]*\s(--force\b|-f\b)(?!-with-lease)/, "git push --force"],
	[/\bgit\s+(reset\s+--hard|clean\s+-[a-z]*f[a-z]*d|clean\s+-[a-z]*d[a-z]*f)\b/, "destructive git command"],
	[/\b(drop|truncate)\s+(table|database|schema)\b/i, "SQL drop/truncate"],
	[/\bmkfs(\.\w+)?\s+\/dev\//, "mkfs on a device"],
	[/\bdd\s+[^\n]*\bof=\/dev\/(sd|nvme|mmcblk|vd)/, "dd onto a disk"],
	[/\bkubectl\s+delete\s+(ns|namespace|pvc|pv|--all)\b/, "kubectl delete"],
	[/\bterraform\s+(destroy|apply\s+[^\n]*-auto-approve)\b/, "terraform destroy/auto-approve"],
	[/\bchmod\s+-R\s+777\s+\//, "chmod -R 777 /"],
	[/\bbtrfs\s+filesystem\s+defrag(ment)?\b/, "btrfs defragment (snapshot space)"],
	[/\bdmsetup\s+(suspend|load|reload)\s+root\b/, "dmsetup on the live root"],
];

/** Deterministic urgent detectors (spec §12 Proactivity: destructive command typed, secret on screen). */
export function urgentHits(events: PerceptionEvent[]): SalienceHit[] {
	const hits: SalienceHit[] = [];
	for (const e of events) {
		if (e.secretHit) hits.push({ urgency: "urgent", value: 1, reason: "secret visible on screen", eventIds: [e.id] });
		if (!e.authoredByYuri) continue; // only what Yuri is typing, not output that mentions a command
		for (const [re, reason] of DESTRUCTIVE) {
			if (re.test(e.text)) {
				hits.push({
					urgency: "urgent",
					value: 1,
					reason: `destructive command typed: ${reason}`,
					eventIds: [e.id],
				});
				break;
			}
		}
	}
	return hits;
}

export function salience(persona: Persona, events: PerceptionEvent[], rules: WatchRule[]): SalienceHit[] {
	const hits = urgentHits(events);
	for (const rule of rules) {
		if (rule.personaId !== persona.id || rule.status !== "active") continue;
		const e = matchRule(rule, events);
		if (e)
			hits.push({
				urgency: "normal",
				value: 0.8,
				reason: `watch rule: ${rule.description}`,
				eventIds: [e.id],
				ruleId: rule.id,
			});
	}
	const domains = persona.lens.domains.map(d => d.toLowerCase()).filter(d => d.length >= 3);
	const lensHit = events.find(e => domains.some(d => e.text.toLowerCase().includes(d)));
	if (lensHit) hits.push({ urgency: "low", value: 0.35, reason: "in the persona's domain", eventIds: [lensHit.id] });
	return hits.sort((a, b) => b.value - a.value);
}

export interface InterruptionContext {
	typingRecentlyMs: number | null;
	fullscreen: boolean;
	inMeeting: boolean;
	userSpeaking: boolean;
	dnd: boolean;
	withinActiveHours: boolean;
}

/** 0 (free to interrupt) … 1 (do not interrupt). */
export function interruptionCost(ctx: InterruptionContext): number {
	if (ctx.dnd) return 1;
	let cost = 0;
	if (ctx.userSpeaking) cost = Math.max(cost, 0.95);
	if (ctx.inMeeting) cost = Math.max(cost, 0.9);
	if (ctx.fullscreen) cost = Math.max(cost, 0.6);
	if (ctx.typingRecentlyMs !== null && ctx.typingRecentlyMs < 3_000) cost = Math.max(cost, 0.7);
	if (!ctx.withinActiveHours) cost = Math.max(cost, 0.8);
	return cost;
}

const LEVEL_THRESHOLD: Record<ProactivityLevel, number> = { silent: 2, ask_first: 0.6, normal: 0.5, chatty: 0.35 };
const DEADLINE_MS: Record<Urgency, number> = { urgent: 0, normal: 120_000, low: 600_000 };

/** "08-22" or "08:30-22:15" (wraps past midnight when start > end). */
export function withinActiveHours(spec: string | undefined, now: Date): boolean {
	if (!spec) return true;
	const m = /^(\d{1,2})(?::(\d{2}))?\s*-\s*(\d{1,2})(?::(\d{2}))?$/.exec(spec.trim());
	if (!m) return true;
	const start = Number(m[1]) * 60 + Number(m[2] ?? 0);
	const end = Number(m[3]) * 60 + Number(m[4] ?? 0);
	const t = now.getHours() * 60 + now.getMinutes();
	return start <= end ? t >= start && t < end : t >= start || t < end;
}

export interface Candidate {
	personaId: string;
	hit: SalienceHit;
	events: PerceptionEvent[];
	createdAt: number;
	deadline: number;
}

export interface Delivery {
	personaId: string;
	text: string;
	citesEventIds: string[];
	urgency: Urgency;
	escalation: Escalation;
	reason: string;
}

export interface ProactivityDeps {
	personas: () => Persona[];
	rules: () => WatchRule[];
	context: (personaId: string) => InterruptionContext;
	/** No-tools reader run (core brain); null = silence is correct. */
	consider: (
		persona: Persona,
		events: PerceptionEvent[],
		signal: AbortSignal,
	) => Promise<{ text: string; citesEventIds: string[]; urgency: Urgency } | null>;
	deliver: (delivery: Delivery) => Promise<void>;
	inCall: (personaId: string) => boolean;
	now?: () => number;
	loadThresholds?: () => Record<string, number>;
	/** Speech has GPU priority: non-urgent salience/reader calls wait while a persona speaks. */
	deferWhile?: () => boolean;
	saveThresholds?: (t: Record<string, number>) => void;
}

/** Floor token: at most one persona interrupts at a time. */
export class FloorToken {
	#holder: string | null = null;

	tryAcquire(personaId: string): boolean {
		if (this.#holder && this.#holder !== personaId) return false;
		this.#holder = personaId;
		return true;
	}

	release(personaId: string): void {
		if (this.#holder === personaId) this.#holder = null;
	}

	get holder(): string | null {
		return this.#holder;
	}
}

export class ProactivityEngine {
	readonly #d: ProactivityDeps;
	readonly #now: () => number;
	readonly floor = new FloorToken();
	#queue: Candidate[] = [];
	#sent = new Map<string, number[]>();
	#thresholds: Record<string, number>;
	#abort = new AbortController();

	constructor(deps: ProactivityDeps) {
		this.#d = deps;
		this.#now = deps.now ?? Date.now;
		this.#thresholds = deps.loadThresholds?.() ?? {};
	}

	threshold(persona: Persona): number {
		return this.#thresholds[persona.id] ?? LEVEL_THRESHOLD[persona.proactivity.level];
	}

	pending(): readonly Candidate[] {
		return this.#queue;
	}

	/** Feed one perception batch (screen events from the live daemon). */
	async observe(events: PerceptionEvent[]): Promise<void> {
		if (events.length === 0) return;
		for (const persona of this.#d.personas()) {
			// Hidden personas speak only when addressed.
			if (persona.hidden || persona.proactivity.level === "silent") continue;
			const ctx = this.#d.context(persona.id);
			if (ctx.dnd) continue;
			const [hit] = salience(persona, events, this.#d.rules());
			if (!hit) continue;
			if (hit.urgency !== "urgent" && hit.value < this.threshold(persona)) continue;
			const now = this.#now();
			const cand: Candidate = {
				personaId: persona.id,
				hit,
				events,
				createdAt: now,
				deadline: now + DEADLINE_MS[hit.urgency],
			};
			// One pending candidate per persona: a newer, stronger one replaces it.
			const existing = this.#queue.findIndex(c => c.personaId === persona.id);
			if (existing >= 0) {
				if (this.#queue[existing].hit.value > hit.value) continue;
				this.#queue.splice(existing, 1);
			}
			this.#queue.push(cand);
			if (hit.urgency === "urgent") await this.#flush(c => c === cand, true);
		}
	}

	/** A natural pause in Yuri's work: deliver what waited for it. */
	async breakpoint(kind: Breakpoint): Promise<void> {
		logger.debug("council proactivity: breakpoint", { kind });
		await this.#flush(() => true, false);
	}

	/** Periodic: enforce deferral deadlines (deliver if cost allows, else drop low/escalate normal to a bubble). */
	async tick(): Promise<void> {
		const now = this.#now();
		await this.#flush(c => c.deadline <= now, true);
	}

	label(persona: Persona, label: ProactiveLabel): void {
		const factor: Record<ProactiveLabel, number> = { accept: 0.95, ignore: 1.05, not_now: 1.15, barge_in: 1.25 };
		const next = Math.min(0.95, Math.max(0.2, this.threshold(persona) * factor[label]));
		this.#thresholds = { ...this.#thresholds, [persona.id]: next };
		this.#d.saveThresholds?.(this.#thresholds);
	}

	stop(): void {
		this.#abort.abort();
		this.#abort = new AbortController();
		this.#queue = [];
	}

	#withinBudget(persona: Persona, urgency: Urgency): boolean {
		if (urgency === "urgent") return true;
		const now = this.#now();
		const recent = (this.#sent.get(persona.id) ?? []).filter(t => now - t < 3_600_000);
		this.#sent.set(persona.id, recent);
		return recent.length < persona.proactivity.maxUnsolicitedPerHour;
	}

	async #flush(select: (c: Candidate) => boolean, deadlineReached: boolean): Promise<void> {
		const personas = new Map(this.#d.personas().map(p => [p.id, p]));
		// Snapshot: delivery removes candidates from the queue.
		for (const cand of Array.from(this.#queue)) {
			if (!select(cand)) continue;
			const persona = personas.get(cand.personaId);
			const drop = () => {
				this.#queue = this.#queue.filter(c => c !== cand);
			};
			if (!persona) {
				drop();
				continue;
			}
			const ctx = this.#d.context(persona.id);
			const cost = interruptionCost(ctx);
			const urgent = cand.hit.urgency === "urgent";
			if (ctx.dnd) {
				drop();
				continue;
			}
			if (!urgent && cost >= cand.hit.value) {
				if (deadlineReached && cand.hit.urgency === "low") drop();
				if (!deadlineReached || cand.hit.urgency === "low") continue;
			}
			if (!this.#withinBudget(persona, cand.hit.urgency)) {
				drop();
				continue;
			}
			if (!urgent && this.#d.deferWhile?.()) continue;
			if (!this.floor.tryAcquire(persona.id)) continue;
			drop();
			try {
				const remark = await this.#d.consider(persona, cand.events, this.#abort.signal);
				// I16: a proactive remark must cite at least one observed event it was given.
				const given = new Set(cand.events.map(e => e.id));
				if (!remark || !remark.text.trim() || !remark.citesEventIds.some(id => given.has(id))) continue;
				const urgency: Urgency = urgent ? "urgent" : remark.urgency === "urgent" ? "normal" : remark.urgency;
				await this.#d.deliver({
					personaId: persona.id,
					text: remark.text,
					citesEventIds: remark.citesEventIds.filter(id => given.has(id)),
					urgency,
					escalation: escalationFor(urgency, persona.proactivity.level, this.#d.inCall(persona.id), cost),
					reason: cand.hit.reason,
				});
				this.#sent.set(persona.id, [...(this.#sent.get(persona.id) ?? []), this.#now()]);
			} catch (error) {
				logger.debug("council proactivity: delivery failed", { error: String(error) });
			} finally {
				this.floor.release(persona.id);
			}
		}
	}
}

/** Escalation ladder: the least intrusive form that fits urgency, level and context. */
export function escalationFor(urgency: Urgency, level: ProactivityLevel, inCall: boolean, cost: number): Escalation {
	if (level === "ask_first") return urgency === "urgent" ? "voice_line" : "bubble";
	if (urgency === "urgent") return inCall ? "speech" : "voice_line";
	if (urgency === "normal") return inCall && cost < 0.5 ? "voice_line" : "bubble";
	return level === "chatty" && cost < 0.3 ? "bubble" : "expression";
}
