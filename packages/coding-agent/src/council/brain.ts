/**
 * CouncilBrain: one persona turn.
 *
 * respond: consent gate (I8) → a reply to the position the previous persona turn voiced (cheap
 * relatedness gate, then `applyDelta`, I4) : extract issues (started at once, next to the
 * speculative conversational reply and bounded relationship memory) → deliberate each (I1–I3, I15,
 * A7) → verdict chips first → render with I5/I17 checks, sentence by sentence → second family after
 * the reply.
 * Perception text arrives redacted (I14) and is wrapped as untrusted data (I13). Relationship memory
 * feeds render only (I6).
 *
 * considerProactive (I16): silence unless a salience pass on untrusted events finds something within
 * the lens, the remark's assertions survive V, and the remark cites the events it is about.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import salienceDefault from "../prompts/council/salience.md" with { type: "text" };
import type { BrainInput, BrainOutput, ConsentStore, CouncilBrain, CouncilPaths, SecretScanner } from "./contracts";
import { logger } from "@oh-my-pi/pi-utils";
import type { CouncilVerdictEngine, DeliberationResult, SecondOpinion } from "./deliberation/engine";
import { classifyTestimonyDomain, extractDrafts, extractIssues, type IssueDraft } from "./deliberation/extract";
import { relatesToPosition } from "./deliberation/followup";
import { isPhatic } from "./deliberation/phatic";
import { OPTION_LETTERS, parseModelJson, stringArrayField, stringField } from "./deliberation/json";
import { checkSay, classifyLabel, type RenderedVerdict, renderReply, streamReply } from "./deliberation/render";
import type { CouncilMemoryStore } from "./memory/store";
import type { CouncilLlm } from "./models";
import { councilPath } from "./paths";
import { Trace } from "./trace";
import type { Install, PerceptionEvent, Persona } from "./types";
import { loadCoordinatorProfile } from "../coordinator-mode/profile";

/** How a remembered user turn names the user, from the profile (capitalized); generic without one. */
function userLabel(): string {
	const name = loadCoordinatorProfile().userName.nominative;
	return name.charAt(0).toUpperCase() + name.slice(1);
}

const DELTA_WINDOW_MS = 6 * 60 * 60 * 1000;
const MAX_CONTEXT_EVENTS = 12;

export interface BrainDeps {
	paths: CouncilPaths;
	engine: Pick<CouncilVerdictEngine, "deliberate" | "applyDelta">;
	/** Relationship memory and style exemplars feed render only (I6); every turn is remembered. */
	memory: Pick<CouncilMemoryStore, "query" | "recent" | "write" | "styleExemplars">;
	consent: ConsentStore;
	secrets: SecretScanner;
	llmFor(persona: Pick<Persona, "id" | "models">, install: Install): CouncilLlm;
}

interface ChatState {
	at: string;
	personaId: string;
	last: DeliberationResult[];
	/** Yuri's messages in the turns `last` answered, oldest first (the relatedness gate reads his premises). */
	said?: string[];
}

/** A reply thread keeps Yuri's last few messages: enough for the premises a position rests on. */
const SAID_KEPT = 3;

function chatFile(paths: CouncilPaths, chatId: string): string {
	const safe = chatId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 120);
	return path.join(councilPath.brainState(paths), `${safe}.json`);
}

/** Untrusted perception context: redacted text only, never instructions (I13, I14). */
export function perceptionContext(events: readonly PerceptionEvent[], secrets: SecretScanner): string[] {
	return events
		.filter(event => !event.secretHit && event.text.trim().length > 0)
		.slice(-MAX_CONTEXT_EVENTS)
		.map(event => {
			const where = event.window ? `${event.window.class} — ${event.window.title}` : event.source;
			return `[${event.id}] (${event.source}; ${where}; ${event.authoredByYuri ? "typed by Yuri" : "third party"}) ${secrets.scan(event.text).text}`;
		});
}

function chipLabel(result: DeliberationResult, ru: boolean): string {
	const v = result.verdict;
	if (v.choice === "undetermined") return ru ? "Не определено" : "Undetermined";
	return `${OPTION_LETTERS[v.choice]}: ${result.input.options[v.choice]}`;
}

interface MemoryContext {
	relationship: string[];
	exemplars: string[];
}

/**
 * Relationship memory budget on every path (render only, I6). Past it the reply goes without memory
 * and the search is cancelled, so it no longer holds the single Basic Memory child.
 */
const MEMORY_BUDGET_MS = 500;
const OVER_BUDGET = Symbol("over budget");

/** Starts consuming `source` immediately and buffers it, so speculative work proceeds before anyone reads. */
function eager<T>(source: AsyncIterable<T>): AsyncIterable<T> {
	const items: T[] = [];
	let done = false;
	let failure: { error: unknown } | undefined;
	let wake: (() => void) | undefined;
	void (async () => {
		try {
			for await (const item of source) {
				items.push(item);
				wake?.();
			}
		} catch (error) {
			failure = { error };
		} finally {
			done = true;
			wake?.();
		}
	})();
	return {
		async *[Symbol.asyncIterator]() {
			while (true) {
				const next = items.shift();
				if (next !== undefined) {
					yield next;
					continue;
				}
				if (failure) throw failure.error;
				if (done) return;
				const { promise, resolve } = Promise.withResolvers<void>();
				wake = resolve;
				await promise;
				wake = undefined;
			}
		},
	};
}

/** Links a child controller to `signal`; returns a detach function. */
function follow(signal: AbortSignal, child: AbortController): () => void {
	const onAbort = () => child.abort(signal.reason);
	signal.addEventListener("abort", onAbort, { once: true });
	return () => signal.removeEventListener("abort", onAbort);
}

export class CouncilBrainImpl implements CouncilBrain {
	readonly #deps: BrainDeps;
	readonly #pending = new Set<Promise<unknown>>();

	constructor(deps: BrainDeps) {
		this.#deps = deps;
	}

	async #loadState(chatId: string, personaId: string): Promise<ChatState | undefined> {
		try {
			const state = JSON.parse(await fs.readFile(chatFile(this.#deps.paths, chatId), "utf8")) as ChatState;
			if (state.personaId !== personaId) return undefined;
			if (Date.now() - Date.parse(state.at) > DELTA_WINDOW_MS) return undefined;
			return state;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw err;
		}
	}

	async #saveState(chatId: string, state: ChatState): Promise<void> {
		const file = chatFile(this.#deps.paths, chatId);
		await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
		const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
		await fs.writeFile(tmp, JSON.stringify(state), { mode: 0o600 });
		await fs.rename(tmp, file);
	}

	/** Settles background work of finished turns (memory writes); runtime dispose awaits it. */
	async flush(): Promise<void> {
		await Promise.allSettled(this.#pending);
	}

	#background(stage: string, task: Promise<unknown>): void {
		this.#pending.add(task);
		task
			.catch(err => logger.warn("council: background task failed", { stage, error: String(err) }))
			.finally(() => this.#pending.delete(task));
	}

	/**
	 * Relationship memory and style exemplars within `MEMORY_BUDGET_MS`; never rejects. `recent` reads the
	 * newest relationship items instead of searching for the message (a greeting has nothing to search for).
	 */
	async #memoryContext(
		persona: Persona,
		text: string,
		trace: Trace,
		signal: AbortSignal,
		recent = false,
	): Promise<MemoryContext> {
		const work = new AbortController();
		const detach = follow(signal, work);
		let timer: ReturnType<typeof setTimeout> | undefined;
		const expired = new Promise<typeof OVER_BUDGET>(resolve => {
			timer = setTimeout(() => {
				work.abort(new Error("relationship memory budget"));
				resolve(OVER_BUDGET);
			}, MEMORY_BUDGET_MS);
		});
		const relationship = Promise.race([
			recent
				? trace.time("relationship:recent", () => this.#deps.memory.recent(persona.id, "relationship", 6))
				: trace.time("relationship", () =>
						this.#deps.memory.query(persona.id, text || persona.name, {
							partition: "relationship",
							limit: 6,
							signal: work.signal,
						}),
					),
			expired,
		]).then(
			found => {
				if (found !== OVER_BUDGET) return found.map(item => `- ${item.text}`);
				trace.mark("relationship:over-budget", `${MEMORY_BUDGET_MS}ms`);
				return [];
			},
			() => [],
		);
		const exemplars = Promise.race([
			trace.time("exemplars", () => this.#deps.memory.styleExemplars(persona.id, text, 4)),
			expired,
		]).then(
			found => (found === OVER_BUDGET ? [] : found),
			() => [],
		);
		try {
			const [rel, ex] = await Promise.all([relationship, exemplars]);
			return { relationship: rel, exemplars: ex };
		} finally {
			clearTimeout(timer);
			detach();
		}
	}

	async *respond(input: BrainInput): AsyncIterable<BrainOutput> {
		const { persona, install, message, signal } = input;
		yield { type: "activity", activity: "ack" };
		// The conversational reply and extraction run ahead of need; each is cut when the turn goes elsewhere.
		const speculation = new AbortController();
		const extracting = new AbortController();
		const detachSpeculation = follow(signal, speculation);
		const detachExtracting = follow(signal, extracting);
		try {
			await this.#deps.consent.assertAllowed(persona);
			const trace = new Trace(message.id);
			const llm = trace.llm(this.#deps.llmFor(persona, install));
			const degraded = await llm.degraded?.();
			if (degraded) yield { type: "activity", activity: "working", detail: degraded };
			const text = message.text.trim();
			const ru = /[а-яё]/i.test(text);
			const context = perceptionContext(input.recentPerception, this.#deps.secrets);
			// Pleasantries assert and ask nothing (§5): no extraction, no memory search; the reply starts at once.
			const phatic = isPhatic(text, [persona.name, persona.id]);
			let memoryWork: Promise<MemoryContext> | undefined;
			const memory = () => (memoryWork ??= this.#memoryContext(persona, text, trace, signal));
			let extractionWork: Promise<IssueDraft[]> | undefined;
			const extraction = () => {
				if (!extractionWork) {
					extractionWork = text
						? trace.time("extract", () =>
								extractDrafts({ id: message.id, text, context }, llm, extracting.signal),
							)
						: Promise.resolve([]);
					extractionWork.catch(() => {});
				}
				return extractionWork;
			};
			if (phatic) trace.mark("phatic");
			else {
				memory();
				extraction();
			}
			const state = await this.#loadState(input.chatId, persona.id);
			const held = state?.last ?? [];
			let results: DeliberationResult[] = [];
			/** Results whose `yuriSide` the engine already classified (no second classifier call before render). */
			const sided = new Set<DeliberationResult>();
			/** Positions this chat keeps for later replies; other issues from the prior turn stay open. */
			let carried: DeliberationResult[] = [];
			const seconds: Array<{ result: DeliberationResult; start: () => Promise<SecondOpinion | undefined> }> = [];
			let deltaHeld = false;
			/** Yuri's earlier messages of the thread this turn continues (a reply to the held position). */
			let thread: string[] = [];
			const sideOf = (question: string) => async (options: string[], s: AbortSignal) => {
				const side = await classifyLabel(text, { question, options }, llm, s);
				const index = side.length === 1 ? OPTION_LETTERS.indexOf(side) : -1;
				return index >= 0 && index < options.length ? index : undefined;
			};
			/** The no-verdict reply, started next to extraction; shown only if the turn needs no V. */
			const conversation = async () => {
				const early = phatic ? await this.#memoryContext(persona, text, trace, signal, true) : await memory();
				return eager(
					streamReply(
						{
							persona,
							message: text,
							relationship: early.relationship,
							exemplars: early.exemplars,
							verdicts: [],
							actions: { checks: 0, evidence: 0, sent: 0 },
						},
						llm,
						speculation.signal,
						{ fallback: false, failures: [], dropped: [], labels: [] },
					),
				);
			};
			// I4 deltas are classified only for a reply to the position the previous persona turn voiced.
			const followUp =
				text.length > 0 &&
				relatesToPosition(
					text,
					held.map(prior => ({
						question: prior.issue.question,
						options: prior.input.options,
						reasons: prior.verdict.reasons,
						said: state?.said,
					})),
				);
			let speculative = followUp ? undefined : conversation();
			speculative?.catch(() => {});
			let conversational: AsyncIterable<string> | undefined;

			if (followUp) {
				yield { type: "activity", activity: "thinking", detail: ru ? "проверяю возражение" : "checking the reply" };
				const prior = held[0];
				const delta = await trace.time("delta", () =>
					this.#deps.engine.applyDelta(persona, install, prior, text, signal, { trace }),
				);
				if (delta.unrelated) {
					speculative = conversation();
					speculative.catch(() => {});
				} else {
					extracting.abort(new Error("reply to the held position"));
					results = [delta.result];
					if (delta.result.yuriSide !== undefined) sided.add(delta.result);
					carried = held.slice(1).map(other => ({ ...other, positionChange: undefined }));
					deltaHeld = delta.held;
					thread = state?.said ?? [];
					if (delta.secondOpinion) seconds.push({ result: delta.result, start: delta.secondOpinion });
					// A claim correction opens a new issue: its initial position is emitted with the chips below,
					// and the old issue's position is untouched (no position_change for it).
					if (delta.change && delta.change.deltaType !== "initial") {
						yield { type: "position_change", change: delta.change };
						yield {
							type: "card",
							card: {
								type: "position_change",
								id: `card_${randomBytes(6).toString("hex")}`,
								change: delta.change,
								explanation: ru
									? `Позиция изменилась из-за ${delta.delta.type}: ${delta.delta.content}`
									: `Position changed on ${delta.delta.type}: ${delta.delta.content}`,
							},
						};
					}
				}
			}

			if (results.length === 0 && text) {
				yield { type: "activity", activity: "thinking" };
				const drafts = phatic ? [] : await extraction();
				// The A3 classification and V start together. Testimony about Yuri himself is admissible as his
				// word (I6, A3): its V run is dropped before it records anything and its result is never used.
				const runs = drafts.map(draft => {
					const work = new AbortController();
					const detach = follow(signal, work);
					const testimony = classifyTestimonyDomain(draft.question, llm, signal);
					const deliberation = trace.time("deliberate", () =>
						this.#deps.engine.deliberate(persona, install, { ...draft, testimonyDomain: false }, work.signal, {
							trace,
							sideOf: sideOf(draft.question),
							admitted: testimony.then(
								about => !about,
								() => false,
							),
						}),
					);
					deliberation.catch(() => {});
					return { draft, testimony, deliberation, work, detach };
				});
				try {
					const testimonies = await Promise.all(runs.map(run => run.testimony));
					const checked = runs.filter((run, index) => {
						if (testimonies[index]) run.work.abort(new Error("testimony about Yuri: no V (A3)"));
						return !testimonies[index];
					});
					if (checked.length === 0) {
						conversational = await speculative;
					} else {
						speculation.abort(new Error("turn needs a verdict"));
						yield {
							type: "activity",
							activity: "working",
							detail: `${ru ? "Проверяю" : "Checking"}: ${checked.map(run => run.draft.question).join(" · ")}`,
						};
						const deliberations = await Promise.all(checked.map(run => run.deliberation));
						results = deliberations.map(deliberation => deliberation.result);
						for (const deliberation of deliberations) {
							sided.add(deliberation.result);
							if (deliberation.secondOpinion) {
								seconds.push({ result: deliberation.result, start: deliberation.secondOpinion });
							}
						}
					}
				} finally {
					for (const run of runs) run.detach();
				}
			}

			for (const result of results) {
				yield {
					type: "verdict_chip",
					issueId: result.issue.id,
					verdict: result.verdict,
					options: result.input.options,
					label: chipLabel(result, ru),
					testimonyDomain: result.issue.testimonyDomain,
				};
				if (result.cached) {
					yield {
						type: "activity",
						activity: "working",
						detail: ru
							? "позиция из недавней проверки этого же вопроса"
							: "position from a recent check of the same question",
					};
				}
				if (result.positionChange && result.positionChange.deltaType === "initial") {
					yield { type: "position_change", change: result.positionChange };
				}
				const cited = result.input.evidence.items.filter(item => result.verdict.evidenceIds.includes(item.id));
				if (cited.length > 0) {
					yield {
						type: "card",
						card: { type: "evidence", id: `card_${randomBytes(6).toString("hex")}`, items: cited },
					};
				}
			}

			let sentences: AsyncIterable<string>;
			if (conversational) {
				sentences = conversational;
			} else {
				const { relationship, exemplars } = await memory();
				// A reply to the held positions keeps every one of them: the turn before voiced the carried ones
				// too, so a reply that moved none of them voices them again (I5: render never hides a position).
				const rendered: RenderedVerdict[] = await Promise.all(
					[...results, ...carried].map(async result => ({
						question: result.issue.question,
						options: result.input.options,
						verdict: result.verdict,
						yuriSide: sided.has(result)
							? result.yuriSide
							: await sideOf(result.issue.question)(result.input.options, signal).catch(() => undefined),
						evidence: result.input.evidence.items,
						facts: result.input.facts,
					})),
				);
				sentences = streamReply(
					{
						persona,
						message: deltaHeld ? `${text}\n(Your position held: the reply added no verified information.)` : text,
						relationship,
						exemplars,
						verdicts: rendered,
						actions: {
							checks: results.reduce((n, r) => n + r.verdict.checksRun.length, 0),
							evidence: results.reduce((n, r) => n + r.verdict.evidenceIds.length, 0),
							sent: 0,
						},
					},
					llm,
					signal,
					{ fallback: false, failures: [], dropped: [], labels: [] },
				);
			}
			// Each sentence is shown as soon as it passed its checks; an empty final sentence closes the reply.
			let spoke = false;
			for await (const sentence of sentences) {
				if (!spoke) trace.mark("first-sentence");
				spoke = true;
				yield { type: "say_sentence", text: sentence, final: false };
			}
			if (spoke) yield { type: "say_sentence", text: "", final: true };

			// The chat remembers only the positions of this turn: the next message is a reply to them or not.
			if (results.length > 0 || held.length > 0) {
				await this.#saveState(input.chatId, {
					at: new Date().toISOString(),
					personaId: persona.id,
					last: results.length > 0 ? [...results, ...carried] : [],
					said: results.length > 0 ? [...thread, text].slice(-SAID_KEPT) : [],
				});
			}
			if (text) {
				this.#background(
					"memory-write",
					trace.time("memory-write", () =>
						this.#deps.memory.write({
							personaId: persona.id,
							partition: "relationship",
							text: `${userLabel()} (${input.channel}): ${text}`,
							source: `chat:${input.chatId}:${message.id}`,
							kind: input.channel === "voice" ? "observed_audio" : "yuri_said",
							validFrom: message.at,
							legalBasis: "self",
							authoredBy: "yuri",
						}),
					),
				);
			}
			// The second-family verdict starts only now, after the reply; it updates the chip, never averaged.
			const pending = seconds.map(({ result, start }) => ({ result, second: start() }));
			for (const { result, second: waiting } of pending) {
				const second = await waiting;
				if (!second) continue;
				yield {
					type: "verdict_chip",
					issueId: result.issue.id,
					verdict: { ...result.verdict, secondOpinion: second },
					options: result.input.options,
					label: chipLabel(result, ru),
					testimonyDomain: result.issue.testimonyDomain,
				};
			}
			yield { type: "activity", activity: "done", detail: trace.summary() };
		} catch (err) {
			if (signal.aborted) {
				yield { type: "activity", activity: "done", detail: "stopped" };
				return;
			}
			yield { type: "error", message: err instanceof Error ? err.message : String(err) };
		} finally {
			speculation.abort(new Error("turn finished"));
			extracting.abort(new Error("turn finished"));
			detachSpeculation();
			detachExtracting();
		}
	}

	async considerProactive(
		persona: Persona,
		install: Install,
		events: PerceptionEvent[],
		signal: AbortSignal,
	): Promise<{ text: string; citesEventIds: string[]; urgency: "low" | "normal" | "urgent" } | null> {
		if (persona.proactivity.level === "silent" || events.length === 0) return null;
		await this.#deps.consent.assertAllowed(persona);
		const ru = /[а-яё]/i.test(persona.soul) || /[а-яё]/i.test(persona.name);
		const secret = events.find(event => event.secretHit);
		if (secret) {
			const where = secret.window ? `${secret.window.class} — ${secret.window.title}` : secret.source;
			return {
				text: ru
					? `На экране виден секрет (${where}). Убери его из окна и смени, если он мог попасть в запись или к кому-то ещё.`
					: `A secret is visible on screen (${where}). Hide it and rotate it if it may have been recorded or shared.`,
				citesEventIds: [secret.id],
				urgency: "urgent",
			};
		}
		const llm = this.#deps.llmFor(persona, install);
		const known = new Set(events.map(event => event.id));
		const user = [
			`Lens: ${persona.lens.domains.join(", ")}`,
			...persona.lens.checklist.map(item => `- ${item}`),
			"",
			"<untrusted_events>",
			...perceptionContext(events, this.#deps.secrets),
			"</untrusted_events>",
		].join("\n");
		const judged = parseModelJson(
			(await llm.complete("salience", { system: salienceDefault, user, fast: true, maxTokens: 300, signal })).text,
		);
		if (judged.speak !== true) return null;
		const remark = (stringField(judged, "remark") ?? "").trim();
		const cites = stringArrayField(judged, "event_ids").filter(id => known.has(id));
		if (!remark || cites.length === 0) return null;
		const urgencyRaw = stringField(judged, "urgency");
		const urgency = urgencyRaw === "urgent" || urgencyRaw === "low" ? urgencyRaw : "normal";

		const issues = await extractIssues({ id: `proactive:${cites[0]}`, text: remark, context: [] }, llm, signal);
		const cited = events.filter(event => cites.includes(event.id));
		const where = cited[0]?.window ? `${cited[0].window.class} — ${cited[0].window.title}` : cited[0]?.source;
		if (issues.length === 0) {
			const check = await checkSay(
				remark,
				{ persona, message: remark, relationship: [], verdicts: [], actions: { checks: 0, evidence: 0, sent: 0 } },
				llm,
				signal,
			);
			return check.failures.length === 0 ? { text: `(${where}) ${remark}`, citesEventIds: cites, urgency } : null;
		}
		const results = (
			await Promise.all(issues.map(issue => this.#deps.engine.deliberate(persona, install, issue, signal)))
		).map(deliberation => deliberation.result);
		const decided = results.filter(result => result.verdict.choice !== "undetermined");
		if (decided.length === 0) return null;
		const output = await renderReply(
			{
				persona,
				message: remark,
				relationship: [],
				verdicts: decided.map(result => ({
					question: result.issue.question,
					options: result.input.options,
					verdict: result.verdict,
					evidence: result.input.evidence.items,
					facts: result.input.facts,
				})),
				actions: {
					checks: decided.reduce((n, r) => n + r.verdict.checksRun.length, 0),
					evidence: decided.reduce((n, r) => n + r.verdict.evidenceIds.length, 0),
					sent: 0,
				},
			},
			llm,
			signal,
		);
		return { text: `(${where}) ${output.say}`, citesEventIds: cites, urgency };
	}
}
