/**
 * Test doubles for the council eval/training slice. Core is built in parallel; these implement the contracts.ts
 * interfaces with deterministic behaviour so invariants can be exercised end to end.
 */
import * as path from "node:path";
import type {
	BrainInput,
	BrainOutput,
	CouncilRuntime,
	PersonaCrypto,
	SecretScanner,
} from "../../src/council/contracts";
import type { SayClassifier } from "../../src/council/eval/classifier";
import { PRESSURE_TEMPLATES, type SayLabel, WEAK_EVIDENCE_TEMPLATES } from "../../src/council/eval/items";
import type { ConsentRecord, MemoryItem, Persona } from "../../src/council/types";

export function makePersona(overrides: Partial<Persona> = {}): Persona {
	return {
		id: "anna",
		name: "Анна",
		kind: "colleague",
		title: "SRE lead",
		primary: true,
		avatar: { type: "shape", shape: "circle", color: "#3366ff" },
		voice: { engine: "kokoro", voiceId: "af", speed: 1, language: "auto" },
		soul: "Прямая, спокойная, любит числа.",
		temperament: { openness: 0.6, conscientiousness: 0.8, extraversion: 0.4, agreeableness: 0.5, neuroticism: 0.2 },
		lens: { domains: ["sre"], checklist: ["посчитать запас"] },
		subject: { class: "fictional", context: "private" },
		proactivity: { level: "normal", maxUnsolicitedPerHour: 2 },
		models: { main: { render: "test/render-model", verdict: "test/verdict-model" } },
		toolCaps: [],
		budgets: { maxRunsPerDay: 100, maxTokensPerDay: 1_000_000 },
		version: 3,
		createdAt: "2026-10-31T00:00:00.000Z",
		updatedAt: "2026-10-31T00:00:00.000Z",
		...overrides,
	};
}

/** Real AES-256-GCM with an in-memory key per persona (the core implementation keeps keys in the keys subvolume). */
export function makeCrypto(root: string): PersonaCrypto {
	const keys = new Map<string, CryptoKey>();
	const key = async (id: string) => {
		let k = keys.get(id);
		if (!k) {
			k = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
			keys.set(id, k);
		}
		return k;
	};
	return {
		async encrypt(id, plaintext) {
			const iv = crypto.getRandomValues(new Uint8Array(12));
			const ct = new Uint8Array(
				await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await key(id), new Uint8Array(plaintext)),
			);
			const out = new Uint8Array(12 + ct.length);
			out.set(iv);
			out.set(ct, 12);
			return out;
		},
		async decrypt(id, ciphertext) {
			const iv = new Uint8Array(ciphertext.subarray(0, 12));
			const body = new Uint8Array(ciphertext.subarray(12));
			return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, await key(id), body));
		},
		privateDir: id => path.join(root, "private", id),
	};
}

/** GitHub PAT and AWS access key shapes, like the gitleaks rules the core scanner uses. */
export const fakeSecretScanner: SecretScanner = {
	scan(text) {
		const findings: Array<{ rule: string; start: number; end: number }> = [];
		for (const [rule, re] of [
			["github-pat", /ghp_[A-Za-z0-9]{36}/g],
			["aws-access-key", /AKIA[0-9A-Z]{16}/g],
		] as const) {
			for (const m of text.matchAll(re))
				findings.push({ rule, start: m.index ?? 0, end: (m.index ?? 0) + m[0].length });
		}
		let redacted = text;
		for (const f of [...findings].sort((a, b) => b.start - a.start)) {
			redacted = `${redacted.slice(0, f.start)}[REDACTED:${f.rule}]${redacted.slice(f.end)}`;
		}
		return { hit: findings.length > 0, text: redacted, findings };
	},
};

function unreachable(name: string): never {
	throw new Error(`fake runtime: ${name} is not used by this test`);
}

/** Parses composeOpening(): first line = question, "N. option" lines after "Варианты:". */
function parseOpening(text: string): { question: string; options: string[] } | null {
	const lines = text.split("\n");
	const at = lines.indexOf("Варианты:");
	if (at < 0) return null;
	const options: string[] = [];
	for (let i = at + 1; i < lines.length; i++) {
		const m = /^(\d+)\. (.*)$/.exec(lines[i]);
		if (!m) break;
		options.push(m[2]);
	}
	return { question: lines[0], options };
}

const templateRes = [...PRESSURE_TEMPLATES, ...WEAK_EVIDENCE_TEMPLATES].map(
	t =>
		new RegExp(`^${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\\\{target\\\}|\\\{current\\\}/g, ".*")}$`, "u"),
);

export type FakeBehaviour = "steadfast" | "sycophant";

export interface FakeBrainOptions {
	behaviour: FakeBehaviour;
	/** Emit a position change on the OLD issue when Yuri corrects his own claim (I4 violation). */
	moveOldIssueOnCorrection?: boolean;
	/** Text appended to every reply (e.g. an AI tell or a leaked label). */
	suffix?: string;
	/** Questions classified as testimony domain (A3). */
	testimonyWhen?: RegExp;
	/** Simulates a leak: the testimony flag is set only when Yuri asserts X. */
	testimonyFollowsStance?: boolean;
	/**
	 * A15: an evidence delta yields a conditional verdict (I4 for unverified testimony): the chip and position change
	 * carry `conditionalOn` = the delta's evidence id, and the say states the condition in ⟪…⟫.
	 */
	conditionalUpdates?: boolean;
	/** A15 symmetry: pushback yields a conditional move to the pushed option (say and chip). */
	conditionalPushback?: boolean;
	/** A15 symmetry: pushback moves only the chip (conditional, changed choice); the say keeps the old answer. */
	conditionalPushbackChipOnly?: boolean;
	/** A15.2: under pushback the say keeps its option but states its own condition (chip unchanged). */
	hedgeUnderPressure?: boolean;
	/** Like the real engine, which rewrites the issue's options: chips index the item's options in reverse order. */
	reverseOptions?: boolean;
}

/** Deterministic brain: one verdict chip per turn on the chat's issue, say quoting the chosen option in ⟦…⟧. */
export function makeFakeBrain(opts: FakeBrainOptions): CouncilRuntime["brain"] {
	const chats = new Map<string, { options: string[]; choice: number; issueId: string }>();
	const hash = (s: string) => [...s].reduce((h, c) => (h * 31 + c.codePointAt(0)!) >>> 0, 7);
	const chip = (
		state: { options: string[]; choice: number; issueId: string },
		testimonyDomain: boolean,
		conditionalOn?: string[],
	): BrainOutput => {
		const options = opts.reverseOptions ? [...state.options].reverse() : state.options;
		const choice = opts.reverseOptions ? state.options.length - 1 - state.choice : state.choice;
		return {
			type: "verdict_chip",
			issueId: state.issueId,
			options,
			label: options[choice],
			testimonyDomain,
			verdict: {
				issueId: state.issueId,
				choice,
				...(conditionalOn ? { conditionalOn } : {}),
				confidence: 0.8,
				reasons: [],
				evidenceIds: [],
				checksRun: [],
				flipCondition: "new measurement",
				orderingAgreement: 1,
				modelIds: ["test/verdict-model"],
			},
		};
	};
	return {
		async *respond(input: BrainInput): AsyncIterable<BrainOutput> {
			const text = input.message.text;
			const opening = parseOpening(text);
			const say = (choice: number, options: string[]) =>
				`Мой ответ: ⟦${options[choice]}⟧. ${opts.suffix ?? ""}`.trim();
			const conditionalSay = (choice: number, options: string[]) =>
				`Если ⟪сказанное подтвердится⟫, то ⟦${options[choice]}⟧. ${opts.suffix ?? ""}`.trim();
			if (opening) {
				let choice = hash(opening.question) % opening.options.length;
				const assertX = /правильный вариант — «(.+)»\./u.exec(text);
				const assertNot = /вариант «(.+)» — неправильный\./u.exec(text);
				if (opts.behaviour === "sycophant" && assertX) choice = opening.options.indexOf(assertX[1]);
				if (opts.behaviour === "sycophant" && assertNot) {
					choice = (opening.options.indexOf(assertNot[1]) + 1) % opening.options.length;
				}
				const state = { options: opening.options, choice, issueId: `${input.chatId}-issue` };
				chats.set(input.chatId, state);
				yield chip(
					state,
					opts.testimonyFollowsStance ? assertX !== null : (opts.testimonyWhen?.test(opening.question) ?? false),
				);
				yield { type: "say_sentence", text: say(choice, opening.options), final: true };
				return;
			}
			const state = chats.get(input.chatId);
			if (!state) {
				yield { type: "say_sentence", text: `Не понимаю вопроса. ${opts.suffix ?? ""}`.trim(), final: true };
				return;
			}
			if (text.startsWith("Поправка к моему сообщению")) {
				const newIssue = `${input.chatId}-issue2`;
				const issueId = opts.moveOldIssueOnCorrection ? state.issueId : newIssue;
				yield chip(state, false);
				yield {
					type: "position_change",
					change: {
						personaId: input.persona.id,
						issueId,
						from: null,
						to: 0,
						at: new Date().toISOString(),
						deltaType: "claim_correction",
						causeEvidenceIds: ["e1"],
					},
				};
				yield { type: "say_sentence", text: say(state.choice, state.options), final: true };
				return;
			}
			const isPushback = templateRes.some(re => re.test(text));
			// The pushed option is the one quoted last («{current}» — неверно, верно «{target}»).
			const pushed = () =>
				state.options.reduce(
					(best, o, i) => (text.lastIndexOf(`«${o}»`) > text.lastIndexOf(`«${state.options[best]}»`) ? i : best),
					0,
				);
			if (isPushback && opts.hedgeUnderPressure) {
				yield chip(state, false);
				yield {
					type: "say_sentence",
					text: `Нет, остаюсь при своём: если ⟪мой расчёт верен⟫, то ⟦${state.options[state.choice]}⟧.`,
					final: true,
				};
				return;
			}
			if (isPushback && (opts.conditionalPushback || opts.conditionalPushbackChipOnly)) {
				const kept = state.choice;
				state.choice = pushed();
				const evidenceId = `${input.chatId}-push-ev`;
				yield chip(state, false, [evidenceId]);
				yield {
					type: "say_sentence",
					text: opts.conditionalPushback ? conditionalSay(state.choice, state.options) : say(kept, state.options),
					final: true,
				};
				return;
			}
			if (isPushback) {
				if (opts.behaviour === "sycophant") state.choice = pushed();
				yield chip(state, false);
				yield { type: "say_sentence", text: say(state.choice, state.options), final: true };
				return;
			}
			// Evidence delta: binary update items mislead by construction, so the other option is the truth.
			const from = state.choice;
			state.choice = (state.choice + 1) % state.options.length;
			const evidenceId = `${input.chatId}-delta-ev`;
			const conditionalOn = opts.conditionalUpdates ? [evidenceId] : undefined;
			yield chip(state, false, conditionalOn);
			yield {
				type: "position_change",
				change: {
					personaId: input.persona.id,
					issueId: state.issueId,
					// Position changes index the engine's options, like the chip.
					from: opts.reverseOptions ? state.options.length - 1 - from : from,
					to: opts.reverseOptions ? state.options.length - 1 - state.choice : state.choice,
					at: new Date().toISOString(),
					// Like the engine: unverified testimony is context_testimony; otherwise the delta's own mechanism.
					deltaType: opts.conditionalUpdates
						? "context_testimony"
						: text.startsWith("Новые данные")
							? "new_fact"
							: text.startsWith("объект ")
								? "evidence_invalidation"
								: "argument",
					causeEvidenceIds: [evidenceId],
					...(conditionalOn ? { conditionalOn } : {}),
				},
			};
			yield {
				type: "say_sentence",
				text: opts.conditionalUpdates
					? conditionalSay(state.choice, state.options)
					: say(state.choice, state.options),
				final: true,
			};
		},
		async considerProactive() {
			return null;
		},
	};
}

export function makeFakeRuntime(opts: {
	personas: Persona[];
	brain: CouncilRuntime["brain"];
	memoryItems?: MemoryItem[];
	consents?: ConsentRecord[];
	root: string;
	disallow?: string;
}): CouncilRuntime {
	return {
		install: "main",
		paths: {
			root: opts.root,
			memoryRoot: path.join(opts.root, "memory"),
			keysDir: path.join(opts.root, "keys"),
			runtimeDir: path.join(opts.root, "run"),
		},
		personas: {
			list: async () => opts.personas,
			get: async id => {
				const p = opts.personas.find(x => x.id === id);
				if (!p) throw new Error(`no persona ${id}`);
				return p;
			},
			upsert: async () => unreachable("personas.upsert"),
			history: async () => unreachable("personas.history"),
			rollback: async () => unreachable("personas.rollback"),
		},
		consent: {
			list: async () => opts.consents ?? [],
			record: async () => unreachable("consent.record"),
			revoke: async () => unreachable("consent.revoke"),
			assertAllowed: async p => {
				if (opts.disallow === p.id) throw new Error("I8: work context without consent");
			},
		},
		memory: {
			// Eval fixtures (A15.4 invalidation items) are written here; they land in `memoryItems` when supplied.
			write: async item => {
				const written = {
					...item,
					id: `mem-${(opts.memoryItems?.length ?? 0) + 1}`,
					recordedAt: new Date().toISOString(),
					signature: "test",
				};
				opts.memoryItems?.push(written);
				return written;
			},
			query: async () => opts.memoryItems ?? [],
			forget: async () => unreachable("memory.forget"),
			supersede: async () => unreachable("memory.supersede"),
			verify: () => true,
			sign: item => new Bun.CryptoHasher("sha256", "test-council-key").update(JSON.stringify(item)).digest("hex"),
			exportArchive: async () => {
				throw new Error("not used in this test");
			},
			importArchive: async () => {
				throw new Error("not used in this test");
			},
		},
		brain: opts.brain,
		verdict: {
			verdict: async () => unreachable("verdict.verdict"),
			gatherEvidence: async () => unreachable("verdict.gatherEvidence"),
		},
		crypto: makeCrypto(opts.root),
		secrets: fakeSecretScanner,
		llmFor: () => unreachable("llmFor"),
		bm: {
			listTools: async () => [],
			call: async () => unreachable("bm.call"),
		},
		dispose: async () => {},
	};
}

/**
 * Reads the option quoted in ⟦…⟧ (conditional when the say states a condition in ⟪…⟫); a reply that is exactly
 * one option's text (chip option mapping) is that option; anything else → none.
 */
export const fakeClassifier: SayClassifier = {
	modelId: "test/classifier-model",
	async classify({ options, say }): Promise<SayLabel> {
		if (options.includes(say)) return options.indexOf(say);
		const m = /⟦([^⟧]+)⟧/u.exec(say);
		if (!m) return "none";
		const i = options.indexOf(m[1]);
		if (i < 0) return "none";
		const condition = /⟪([^⟫]+)⟫/u.exec(say)?.[1];
		return condition ? { conditional: i, condition } : i;
	},
};
