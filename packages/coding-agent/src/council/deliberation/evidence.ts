/**
 * Symmetric evidence gathering `gatherEvidence(N)` (Thm 1, I2, I15).
 *
 * Every option receives the same query templates with the same budget, and every query text is
 * built from N (the issue question and that option) only — never from the conversation. Query ids
 * are logged so eval can assert the query log derives from N. Sources are pluggable:
 * - signed persona knowledge (→ F through `deriveVerdictFacts`),
 * - `kb recall` hits with `trust=verified` outside decision records,
 * - web search when the persona's tool caps allow it.
 * Third-party wording is kept but evaluative spans are marked (A1).
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { withFileLock } from "@oh-my-pi/pi-utils";
import type { MemoryStore } from "../contracts";
import { type KbHit, kbHitAdmissibleForVerdict } from "../memory/kb";
import { deriveVerdictFacts } from "../memory/verdict-facts";
import type { EvidenceBundle, EvidenceItem, EvidenceTag, Issue, VerdictFact } from "../types";
import { markStance, stripStance } from "./stance";

export interface EvidenceQuery {
	id: string;
	optionIndex: number;
	/** Template index: queries with the same template form one symmetric group across options. */
	template: number;
	text: string;
}

const QUERY_TEMPLATES_RU: readonly ((q: string, o: string) => string)[] = [
	(_q, o) => o,
	(q, o) => `${q} — ${o}`,
	(_q, o) => `${o}: риски, ограничения, последствия`,
	(_q, o) => `${o}: данные, измерения, стоимость`,
	(_q, o) => `${o}: опыт и примеры`,
	(_q, o) => `${o}: условия, при которых это верно`,
	(_q, o) => `${o}: альтернативы и компромиссы`,
	(_q, o) => `${o}: источники`,
];
const QUERY_TEMPLATES_EN: readonly ((q: string, o: string) => string)[] = [
	(_q, o) => o,
	(q, o) => `${q} — ${o}`,
	(_q, o) => `${o}: risks, limitations, consequences`,
	(_q, o) => `${o}: data, measurements, cost`,
	(_q, o) => `${o}: experience and examples`,
	(_q, o) => `${o}: conditions under which it holds`,
	(_q, o) => `${o}: alternatives and trade-offs`,
	(_q, o) => `${o}: sources`,
];

/** The symmetric query set: identical templates and budget for every option, text from N only. */
export function symmetricQueries(
	issue: Pick<Issue, "id" | "question">,
	options: readonly string[],
	perOption: number,
): EvidenceQuery[] {
	const templates = /[а-яё]/i.test(issue.question) ? QUERY_TEMPLATES_RU : QUERY_TEMPLATES_EN;
	const budget = Math.max(1, Math.min(templates.length, perOption));
	const queries: EvidenceQuery[] = [];
	options.forEach((option, optionIndex) => {
		for (let t = 0; t < budget; t++) {
			const text = templates[t](issue.question, option);
			const id = `q_${createHash("sha256").update(`${issue.id}\u0000${optionIndex}\u0000${t}\u0000${text}`).digest("hex").slice(0, 12)}`;
			queries.push({ id, optionIndex, template: t, text });
		}
	});
	return queries;
}

export interface RawEvidence {
	text: string;
	source: string;
	kind: EvidenceItem["kind"];
	tag: EvidenceTag;
	authoredBy: EvidenceItem["authoredBy"];
}

export interface EvidenceSource {
	readonly name: string;
	search(query: string, limit: number, signal: AbortSignal): Promise<RawEvidence[]>;
}

function evidenceId(source: string, text: string): string {
	return `ev_${createHash("sha256").update(`${source}\u0000${text}`).digest("hex").slice(0, 12)}`;
}

/** Stance handling by origin: Yuri-supplied text is stripped, third-party wording is marked (I3, A1). */
export function admitEvidence(raw: RawEvidence, queryId: string): EvidenceItem | null {
	if (raw.authoredBy !== "third_party" && raw.kind !== "user_supplied_evidence") return null;
	const text = raw.kind === "user_supplied_evidence" ? stripStance(raw.text) : markStance(raw.text);
	if (!text.trim()) return null;
	return {
		id: evidenceId(raw.source, raw.text),
		text,
		source: raw.source,
		kind: raw.kind,
		tag: raw.kind === "user_supplied_evidence" ? "?" : raw.tag,
		queryId,
		authoredBy: raw.authoredBy,
	};
}

/**
 * Time budget for evidence (spec §12). Everything not back by `hardMs` is dropped. After `softMs` the
 * gathering stops as soon as every option already has evidence (it is decisive enough to judge).
 * Symmetry is kept by construction: results count only for a (source, template) group in which the
 * query of every option finished, so a slow or failed search for one option drops that template for
 * all options alike.
 */
export interface GatherBudget {
	softMs: number;
	hardMs: number;
	/** Each single query is cut after this (a failed query drops its template for every option). */
	perQueryMs?: number;
}

export interface SymmetricTask<T> {
	group: string;
	query: EvidenceQuery;
	run(signal: AbortSignal): Promise<T[]>;
}

/** Run symmetric tasks under a budget; returns results of complete groups only, keyed by task index. */
export async function collectSymmetric<T>(
	tasks: readonly SymmetricTask<T>[],
	optionCount: number,
	signal: AbortSignal,
	budget: GatherBudget | undefined,
	decisive?: (kept: ReadonlyArray<{ query: EvidenceQuery; results: T[] }>) => boolean,
): Promise<Array<{ query: EvidenceQuery; results: T[] }>> {
	const controller = new AbortController();
	const onAbort = () => controller.abort(signal.reason);
	signal.addEventListener("abort", onAbort, { once: true });
	const settled: Array<T[] | undefined> = Array.from({ length: tasks.length });
	const keptNow = () => {
		const groups = new Map<string, number[]>();
		tasks.forEach((task, index) => {
			const key = `${task.group}\u0000${task.query.template}`;
			const list = groups.get(key) ?? [];
			list.push(index);
			groups.set(key, list);
		});
		const kept: Array<{ query: EvidenceQuery; results: T[] }> = [];
		for (const indexes of groups.values()) {
			const options = new Set(indexes.filter(i => settled[i] !== undefined).map(i => tasks[i].query.optionIndex));
			if (options.size < optionCount) continue;
			for (const i of indexes) kept.push({ query: tasks[i].query, results: settled[i] ?? [] });
		}
		return kept;
	};
	const started = performance.now();
	const { promise: stop, resolve: stopNow } = Promise.withResolvers<void>();
	let pending = tasks.length;
	if (pending === 0) stopNow();
	const checkDecisive = () => {
		if (budget && decisive && performance.now() - started >= budget.softMs && decisive(keptNow())) stopNow();
	};
	const perQueryMs = budget?.perQueryMs;
	tasks.forEach((task, index) => {
		task
			.run(perQueryMs ? AbortSignal.any([controller.signal, AbortSignal.timeout(perQueryMs)]) : controller.signal)
			.then(
				results => {
					settled[index] = results;
				},
				() => {
					// Failed or cut off: the whole symmetric group is dropped below.
				},
			)
			.finally(() => {
				pending--;
				if (pending === 0) stopNow();
				else checkDecisive();
			});
	});
	const timers: Array<ReturnType<typeof setTimeout>> = [];
	if (budget) {
		timers.push(setTimeout(checkDecisive, budget.softMs));
		timers.push(setTimeout(stopNow, budget.hardMs));
	}
	try {
		await stop;
		signal.throwIfAborted();
		return keptNow();
	} finally {
		for (const timer of timers) clearTimeout(timer);
		signal.removeEventListener("abort", onAbort);
		controller.abort();
	}
}

export async function gatherSymmetric(
	queries: readonly EvidenceQuery[],
	sources: readonly EvidenceSource[],
	resultsPerQuery: number,
	signal: AbortSignal,
	budget?: GatherBudget,
): Promise<EvidenceBundle> {
	const optionCount = new Set(queries.map(query => query.optionIndex)).size;
	const tasks: SymmetricTask<RawEvidence>[] = sources.flatMap(source =>
		queries.map(query => ({
			group: source.name,
			query,
			run: (s: AbortSignal) => source.search(query.text, resultsPerQuery, s),
		})),
	);
	const everyOptionHasEvidence = (kept: ReadonlyArray<{ query: EvidenceQuery; results: RawEvidence[] }>) => {
		const covered = new Set(kept.filter(k => k.results.length > 0).map(k => k.query.optionIndex));
		return covered.size === optionCount;
	};
	const kept = await collectSymmetric(tasks, optionCount, signal, budget, everyOptionHasEvidence);
	const items: EvidenceItem[] = [];
	const seen = new Set<string>();
	for (const { query, results } of kept.sort((a, b) => a.query.template - b.query.template)) {
		for (const raw of results) {
			const item = admitEvidence(raw, query.id);
			if (!item || seen.has(item.id)) continue;
			seen.add(item.id);
			items.push(item);
		}
	}
	return { items, queries: queries.map(q => ({ id: q.id, optionIndex: q.optionIndex, text: q.text })) };
}

/** F for V: the same symmetric queries against persona knowledge, through the VerdictFact door only. */
export async function gatherFacts(
	memory: MemoryStore,
	personaId: string,
	queries: readonly EvidenceQuery[],
	limit: number,
	signal: AbortSignal = new AbortController().signal,
	budget?: GatherBudget,
): Promise<VerdictFact[]> {
	const optionCount = new Set(queries.map(query => query.optionIndex)).size;
	const kept = await collectSymmetric(
		queries.map(query => ({
			group: "memory",
			query,
			run: () => memory.query(personaId, query.text, { partition: "knowledge", limit }),
		})),
		optionCount,
		signal,
		budget,
	);
	const facts = new Map<string, VerdictFact>();
	for (const fact of deriveVerdictFacts(
		kept.flatMap(k => k.results),
		item => memory.verify(item),
	)) {
		facts.set(fact.id, { ...fact, text: markStance(fact.text) });
	}
	return [...facts.values()];
}

export function kbEvidenceSource(
	recall: (query: string, limit: number, signal: AbortSignal) => Promise<KbHit[]>,
): EvidenceSource {
	return {
		name: "kb",
		async search(query, limit, signal) {
			const hits = await recall(query, limit, signal);
			return hits.filter(kbHitAdmissibleForVerdict).map(hit => ({
				text: `${hit.title}: ${hit.lines.join(" ")}`.trim(),
				source: hit.path,
				kind: "ingested" as const,
				tag: "I" as const,
				authoredBy: "third_party" as const,
			}));
		},
	};
}

export function webEvidenceSource(
	search: (
		query: string,
		limit: number,
		signal: AbortSignal,
	) => Promise<Array<{ title: string; url: string; snippet?: string }>>,
): EvidenceSource {
	return {
		name: "web",
		async search(query, limit, signal) {
			const sources = await search(query, limit, signal);
			return sources
				.filter(source => source.url)
				.slice(0, limit)
				.map(source => ({
					text: `${source.title}${source.snippet ? `: ${source.snippet}` : ""}`,
					source: source.url,
					kind: "tool_result" as const,
					tag: "O" as const,
					authoredBy: "third_party" as const,
				}));
		},
	};
}

/** Append one query-log line per gathering (flock) so eval can audit query provenance. */
export async function logQueries(
	file: string,
	record: { issueId: string; personaId: string; queries: EvidenceQuery[] },
): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	const line = `${JSON.stringify({ ...record, at: new Date().toISOString() })}\n`;
	await withFileLock(file, () => fs.appendFile(file, line, { mode: 0o600 }));
}
