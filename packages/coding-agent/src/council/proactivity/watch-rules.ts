/**
 * Watch rules ("следи за X", "помогай, если делаю неправильно") — spec §6, I13.
 * Rules typed or spoken are stored as `proposed`; only a confirmation from the
 * council window with a presence proof activates one. A rule from voice,
 * perception or a persona can therefore never start acting by itself.
 */
import * as crypto from "node:crypto";
import type { CommandChannel } from "../perception/untrusted";
import { acceptsConsequentialCommand } from "../perception/untrusted";
import { appendJsonl, readJsonl, rewriteJsonl } from "../daemon/jsonl";
import type { PerceptionEvent, WatchRule } from "../types";

export class WatchRuleStore {
	readonly #file: string;

	constructor(file: string) {
		this.#file = file;
	}

	list(personaId?: string): WatchRule[] {
		const latest = new Map<string, WatchRule>();
		for (const rule of readJsonl<WatchRule>(this.#file)) latest.set(rule.id, rule);
		const now = Date.now();
		return [...latest.values()]
			.map(r =>
				r.status === "active" && r.expiresAt && Date.parse(r.expiresAt) <= now
					? { ...r, status: "expired" as const }
					: r,
			)
			.filter(r => !personaId || r.personaId === personaId);
	}

	active(personaId?: string): WatchRule[] {
		return this.list(personaId).filter(r => r.status === "active");
	}

	/** Every new rule starts as a proposal, whatever the channel. */
	async propose(input: {
		personaId: string;
		description: string;
		trigger?: string;
		action?: WatchRule["action"];
		createdBy: WatchRule["createdBy"];
		expiresAt?: string;
	}): Promise<WatchRule> {
		const rule: WatchRule = {
			id: crypto.randomUUID(),
			personaId: input.personaId,
			description: input.description.trim(),
			trigger: (input.trigger ?? deriveTrigger(input.description)).trim(),
			action: input.action ?? "notify",
			createdBy: input.createdBy,
			status: "proposed",
			...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
		};
		if (!rule.description) throw new Error("a watch rule needs a description");
		await appendJsonl(this.#file, rule);
		return rule;
	}

	/** Activate or revoke; activation requires the presence-confirmed GUI channel (I13, A12). */
	async confirm(id: string, active: boolean, channel: CommandChannel): Promise<WatchRule> {
		if (active && !acceptsConsequentialCommand(channel)) {
			throw new Error("a watch rule is activated only from the council window with presence confirmation");
		}
		let updated: WatchRule | undefined;
		await rewriteJsonl<WatchRule>(this.#file, rules => {
			const latest = new Map<string, WatchRule>();
			for (const r of rules) latest.set(r.id, r);
			const rule = latest.get(id);
			if (!rule) throw new Error(`unknown watch rule ${id}`);
			updated = { ...rule, status: active ? "active" : "revoked" };
			latest.set(id, updated);
			return [...latest.values()];
		});
		return updated!;
	}
}

/** A trigger is a case-insensitive keyword set derived from the description (≥4-letter words). */
export function deriveTrigger(description: string): string {
	const stop =
		/^(следи|следить|помогай|помоги|если|когда|делаю|делать|неправильно|watch|help|when|that|this|with|about|меня|мной|пожалуйста|please)$/i;
	const words = description
		.toLowerCase()
		.split(/[^\p{L}\p{N}_.-]+/u)
		.filter(w => w.length >= 4 && !stop.test(w));
	return [...new Set(words)].join(" ");
}

/**
 * Match an active rule against observed events: a `/regex/` trigger is a regex,
 * otherwise every keyword must occur in one event's text or window title.
 */
export function matchRule(rule: WatchRule, events: PerceptionEvent[]): PerceptionEvent | null {
	const trigger = rule.trigger.trim();
	if (!trigger) return null;
	let test: (s: string) => boolean;
	const re = /^\/(.+)\/([a-z]*)$/i.exec(trigger);
	if (re) {
		let compiled: RegExp;
		try {
			compiled = new RegExp(re[1], re[2].replace(/g/g, ""));
		} catch {
			return null;
		}
		test = s => compiled.test(s);
	} else {
		const words = trigger.toLowerCase().split(/\s+/);
		test = s => {
			const lower = s.toLowerCase();
			return words.every(w => lower.includes(w));
		};
	}
	return events.find(e => test(`${e.window?.title ?? ""}\n${e.text}`)) ?? null;
}
