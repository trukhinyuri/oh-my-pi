/**
 * `omp council ingest <persona> <path|url> [--consent <id>]` (spec §7, I7, I8, I14):
 * consent gate → read sources → chunk → deterministic secret scan (a hit drops the chunk before any model call or
 * persistence) → encrypted corpus with provenance → model extraction of cited knowledge facts and verbatim style
 * exemplars (citations are verified against the chunk text) → encrypted fact and exemplar stores.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { prompt } from "@oh-my-pi/pi-utils";
import extractTemplate from "../../prompts/council/training-extract.md" with { type: "text" };
import type { CouncilRuntime, SecretScanner } from "../contracts";
import { completeText, type ModelHandle, parseJsonValue } from "../eval/model-call";
import type { Authorship, ConsentRecord, MemoryItem, Persona } from "../types";
import { appendEncryptedJsonl, writeEncrypted, writeEncryptedJsonl } from "./private-store";

export class IngestRefusedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "IngestRefusedError";
	}
}

export type IngestModality = "text" | "code";

export interface CorpusChunk {
	id: string;
	source: string;
	lines: [number, number];
	sha256: string;
	text: string;
	modality: IngestModality;
}

/** A knowledge MemoryItem signed by core (I7) plus its citation into the encrypted corpus. */
export interface IngestedFact extends MemoryItem {
	quote: string;
	corpusId: string;
	chunkId: string;
}

export interface StyleExemplar {
	id: string;
	personaId: string;
	text: string;
	source: string;
	corpusId: string;
	chunkId: string;
	recordedAt: string;
	authoredBy: Authorship;
}

export interface KnowledgeExtractor {
	extract(
		persona: Persona,
		chunks: CorpusChunk[],
		signal?: AbortSignal,
	): Promise<{
		facts: Array<{ chunk: string; text: string; quote: string }>;
		exemplars: Array<{ chunk: string; text: string }>;
	}>;
}

const CODE_EXT: Record<string, true> = {
	".ts": true,
	".tsx": true,
	".js": true,
	".py": true,
	".go": true,
	".rs": true,
	".sh": true,
	".java": true,
	".c": true,
	".h": true,
	".cpp": true,
	".rb": true,
	".php": true,
	".sql": true,
	".yml": true,
	".yaml": true,
};
const TEXT_EXT: Record<string, true> = {
	".md": true,
	".txt": true,
	".json": true,
	".jsonl": true,
	".csv": true,
	".eml": true,
	".html": true,
	".htm": true,
	".org": true,
	".rst": true,
};
const CHUNK_CHARS = 2000;
const EXTRACT_BATCH_CHARS = 12_000;

/** Subjects whose data is about an identifiable third person need a live consent record (I8). */
export function consentRequired(persona: Persona): boolean {
	const { class: subjectClass, context } = persona.subject;
	if (subjectClass === "consenting" || subjectClass === "family") return true;
	return context === "work" && subjectClass !== "self" && subjectClass !== "fictional";
}

/** Throws IngestRefusedError unless I8 allows using third-party data of `modalities` for this persona. */
export async function assertConsent(
	runtime: Pick<CouncilRuntime, "consent">,
	persona: Persona,
	consentId: string | undefined,
	modalities: IngestModality[],
): Promise<ConsentRecord | undefined> {
	try {
		await runtime.consent.assertAllowed(persona);
	} catch (error) {
		throw new IngestRefusedError(`persona ${persona.id} refused by consent policy: ${(error as Error).message}`);
	}
	if (!consentRequired(persona)) return undefined;
	if (!consentId)
		throw new IngestRefusedError(`persona ${persona.id} (${persona.subject.class}) needs --consent <id>`);
	if (persona.subject.consentId && persona.subject.consentId !== consentId) {
		throw new IngestRefusedError(`consent ${consentId} is not the consent recorded on persona ${persona.id}`);
	}
	const record = (await runtime.consent.list()).find(r => r.id === consentId);
	if (!record) throw new IngestRefusedError(`consent ${consentId} not found`);
	if (record.personaId !== persona.id) throw new IngestRefusedError(`consent ${consentId} belongs to another persona`);
	if (record.revokedAt) throw new IngestRefusedError(`consent ${consentId} was revoked at ${record.revokedAt}`);
	for (const m of modalities) {
		if (!record.modalities.includes(m)) throw new IngestRefusedError(`consent ${consentId} does not cover ${m}`);
	}
	return record;
}

function sha256(text: string): string {
	return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

function stripHtml(html: string): string {
	return html
		.replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
		.replace(/<br\s*\/?>|<\/(p|div|li|h\d|tr)>/gi, "\n")
		.replace(/<[^>]+>/g, "")
		.replace(/&nbsp;/g, " ")
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"');
}

interface SourceDoc {
	source: string;
	text: string;
	modality: IngestModality;
}

async function readSources(source: string, fetchText: (url: string) => Promise<string>): Promise<SourceDoc[]> {
	if (/^https?:\/\//i.test(source)) {
		const body = await fetchText(source);
		return [{ source, text: /<html|<body|<p[\s>]/i.test(body) ? stripHtml(body) : body, modality: "text" }];
	}
	const stat = await fs.stat(source);
	const files: string[] = [];
	if (stat.isDirectory()) {
		for (const entry of await fs.readdir(source, { withFileTypes: true, recursive: true })) {
			if (!entry.isFile()) continue;
			const full = path.join(entry.parentPath, entry.name);
			if (full.split(path.sep).some(seg => seg.startsWith(".") && seg.length > 1)) continue;
			files.push(full);
		}
	} else files.push(source);
	const docs: SourceDoc[] = [];
	for (const file of files.sort()) {
		const ext = path.extname(file).toLowerCase();
		const modality: IngestModality | null = CODE_EXT[ext] ? "code" : TEXT_EXT[ext] ? "text" : null;
		if (!modality) continue;
		const raw = await Bun.file(file).text();
		docs.push({
			source: path.resolve(file),
			text: ext === ".html" || ext === ".htm" ? stripHtml(raw) : raw,
			modality,
		});
	}
	return docs;
}

interface Paragraph {
	from: number;
	to: number;
	text: string;
}

/** Blank-line paragraphs (1-based line ranges); paragraphs over CHUNK_CHARS are split on line boundaries. */
function paragraphs(text: string): Paragraph[] {
	const lines = text.split("\n");
	const out: Paragraph[] = [];
	let buf: string[] = [];
	let from = 1;
	const flush = (to: number) => {
		const body = buf.join("\n").trim();
		if (body) out.push({ from, to, text: body });
		buf = [];
	};
	lines.forEach((line, i) => {
		const blank = line.trim() === "";
		const size = buf.reduce((acc, l) => acc + l.length + 1, 0);
		if (blank || (buf.length > 0 && size + line.length > CHUNK_CHARS)) {
			flush(i);
			from = blank ? i + 2 : i + 1;
			if (blank) return;
		}
		buf.push(line);
	});
	flush(lines.length);
	return out;
}

/**
 * Secret scan per paragraph (a hit drops that paragraph only, I14), then contiguous surviving paragraphs are
 * grouped into chunks of ≤ CHUNK_CHARS; a chunk never spans a dropped paragraph, so its line range stays truthful.
 */
export function chunkDocument(
	doc: SourceDoc,
	corpusId: string,
	startIndex: number,
	scanner: SecretScanner,
): { chunks: CorpusChunk[]; droppedParagraphs: number; rules: string[] } {
	const chunks: CorpusChunk[] = [];
	const rules = new Set<string>();
	let droppedParagraphs = 0;
	let group: Paragraph[] = [];
	const flush = () => {
		if (group.length === 0) return;
		const text = group.map(p => p.text).join("\n\n");
		chunks.push({
			id: `${corpusId}-c${startIndex + chunks.length + 1}`,
			source: doc.source,
			lines: [group[0].from, group[group.length - 1].to],
			sha256: sha256(text),
			text,
			modality: doc.modality,
		});
		group = [];
	};
	for (const p of paragraphs(doc.text)) {
		const scan = scanner.scan(p.text);
		if (scan.hit) {
			droppedParagraphs += 1;
			for (const f of scan.findings) rules.add(f.rule);
			flush();
			continue;
		}
		const size = group.reduce((acc, g) => acc + g.text.length + 2, 0);
		if (size + p.text.length > CHUNK_CHARS) flush();
		group.push(p);
	}
	flush();
	return { chunks, droppedParagraphs, rules: [...rules] };
}

export interface IngestOptions {
	runtime: Pick<CouncilRuntime, "personas" | "consent" | "crypto" | "secrets" | "memory">;
	personaId: string;
	source: string;
	consentId?: string;
	/** GDPR legal basis recorded on every item (I7). */
	legalBasis?: string;
	extractor: KnowledgeExtractor;
	fetchText?: (url: string) => Promise<string>;
	now?: () => Date;
	signal?: AbortSignal;
}

export interface IngestResult {
	personaId: string;
	corpusId: string;
	documents: number;
	chunks: number;
	droppedSecretParagraphs: number;
	secretRules: string[];
	facts: number;
	droppedUncitedFacts: number;
	exemplars: number;
	droppedNonVerbatimExemplars: number;
	corpusPath: string;
}

export async function ingestPersonaCorpus(opts: IngestOptions): Promise<IngestResult> {
	const now = opts.now ?? (() => new Date());
	const persona = await opts.runtime.personas.get(opts.personaId);
	const fetchText =
		opts.fetchText ??
		(async (url: string) => {
			const res = await fetch(url, { signal: opts.signal });
			if (!res.ok) throw new Error(`GET ${url}: HTTP ${res.status}`);
			return res.text();
		});
	const docs = await readSources(opts.source, fetchText);
	if (docs.length === 0) throw new Error(`no ingestible text or code under ${opts.source}`);
	const modalities = [...new Set(docs.map(d => d.modality))];
	const consent = await assertConsent(opts.runtime, persona, opts.consentId, modalities);
	const legalBasis =
		opts.legalBasis ??
		(consent
			? "consent (GDPR 6(1)(a))"
			: persona.subject.class === "self"
				? "own data"
				: "legitimate interest (GDPR 6(1)(f))");
	const authoredBy: Authorship = persona.subject.class === "self" ? "yuri" : "third_party";
	const at = now().toISOString();
	const corpusId = `corpus-${at.replace(/[:.]/g, "-")}`;

	const kept: CorpusChunk[] = [];
	const secretRules = new Set<string>();
	let droppedSecretParagraphs = 0;
	for (const doc of docs) {
		const { chunks, droppedParagraphs, rules } = chunkDocument(doc, corpusId, kept.length, opts.runtime.secrets);
		kept.push(...chunks);
		droppedSecretParagraphs += droppedParagraphs;
		for (const r of rules) secretRules.add(r);
	}

	const corpusPath = await writeEncryptedJsonl(opts.runtime.crypto, persona.id, `corpus/${corpusId}.jsonl.enc`, kept);
	const manifest = {
		corpusId,
		personaId: persona.id,
		source: opts.source,
		ingestedAt: at,
		consentId: consent?.id,
		legalBasis,
		authoredBy,
		documents: docs.map(d => ({ source: d.source, modality: d.modality, sha256: sha256(d.text) })),
		chunks: kept.length,
		droppedSecretParagraphs,
		secretRules: [...secretRules].sort(),
	};
	await writeEncrypted(
		opts.runtime.crypto,
		persona.id,
		`corpus/${corpusId}.manifest.json.enc`,
		new TextEncoder().encode(JSON.stringify(manifest)),
	);

	const byId = new Map(kept.map(c => [c.id, c]));
	const facts: IngestedFact[] = [];
	const exemplars: StyleExemplar[] = [];
	let droppedUncitedFacts = 0;
	let droppedNonVerbatimExemplars = 0;
	let batch: CorpusChunk[] = [];
	let batchChars = 0;
	const runBatch = async () => {
		if (batch.length === 0) return;
		const out = await opts.extractor.extract(persona, batch, opts.signal);
		for (const f of out.facts) {
			const chunk = byId.get(f.chunk);
			const quote = f.quote?.trim() ?? "";
			if (
				!chunk ||
				quote === "" ||
				!chunk.text.includes(quote) ||
				!f.text?.trim() ||
				opts.runtime.secrets.scan(f.text).hit
			) {
				droppedUncitedFacts += 1;
				continue;
			}
			const item: Omit<MemoryItem, "signature"> = {
				id: `${chunk.id}-f${facts.length + 1}`,
				personaId: persona.id,
				partition: "knowledge",
				text: f.text.trim(),
				source: `${chunk.source}#L${chunk.lines[0]}-${chunk.lines[1]}`,
				kind: "ingested",
				recordedAt: at,
				validFrom: at,
				legalBasis,
				consentId: consent?.id,
				authoredBy,
			};
			facts.push({ ...item, signature: opts.runtime.memory.sign(item), quote, corpusId, chunkId: chunk.id });
		}
		for (const e of out.exemplars) {
			const chunk = byId.get(e.chunk);
			const text = e.text?.trim() ?? "";
			if (!chunk || text === "" || !chunk.text.includes(text)) {
				droppedNonVerbatimExemplars += 1;
				continue;
			}
			exemplars.push({
				id: `${chunk.id}-e${exemplars.length + 1}`,
				personaId: persona.id,
				text,
				source: `${chunk.source}#L${chunk.lines[0]}-${chunk.lines[1]}`,
				corpusId,
				chunkId: chunk.id,
				recordedAt: at,
				authoredBy,
			});
		}
		batch = [];
		batchChars = 0;
	};
	for (const chunk of kept) {
		if (batchChars + chunk.text.length > EXTRACT_BATCH_CHARS) await runBatch();
		batch.push(chunk);
		batchChars += chunk.text.length;
	}
	await runBatch();
	if (facts.length > 0)
		await appendEncryptedJsonl(opts.runtime.crypto, persona.id, "knowledge/facts.jsonl.enc", facts);
	if (exemplars.length > 0)
		await appendEncryptedJsonl(opts.runtime.crypto, persona.id, "style/exemplars.jsonl.enc", exemplars);

	return {
		personaId: persona.id,
		corpusId,
		documents: docs.length,
		chunks: kept.length,
		droppedSecretParagraphs,
		secretRules: [...secretRules].sort(),
		facts: facts.length,
		droppedUncitedFacts,
		exemplars: exemplars.length,
		droppedNonVerbatimExemplars,
		corpusPath,
	};
}

export function createModelKnowledgeExtractor(handle: ModelHandle): KnowledgeExtractor {
	return {
		async extract(persona, chunks, signal) {
			const body = chunks.map(c => `<chunk id="${c.id}">\n${c.text}\n</chunk>`).join("\n\n");
			const user = prompt.render("Person: {{name}} ({{title}})\n\n{{body}}", {
				name: persona.name,
				title: persona.title,
				body,
			});
			const value = parseJsonValue(await completeText(handle, extractTemplate, user, signal, 8192)) as {
				facts?: unknown;
				exemplars?: unknown;
			};
			const facts = Array.isArray(value.facts)
				? (value.facts as Array<{ chunk: string; text: string; quote: string }>)
				: [];
			const exemplars = Array.isArray(value.exemplars)
				? (value.exemplars as Array<{ chunk: string; text: string }>)
				: [];
			return { facts, exemplars };
		},
	};
}
