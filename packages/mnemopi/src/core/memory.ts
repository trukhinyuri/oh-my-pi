import type { Database } from "bun:sqlite";
import type { Api, ApiKey, Model } from "@oh-my-pi/pi-ai";
import {
	type FileLockOptions,
	logger,
	popLoopPhase,
	pushLoopPhase,
	Serial,
	withFileLock,
	withLoopPhase,
} from "@oh-my-pi/pi-utils";

import { dbPath as configuredDbPath } from "../config";
import { closeQuietly, transaction } from "../db";
import type { MemoryInput, Metadata } from "../types";
import { toUtcIso } from "../util/datetime";
import { AnnotationStore } from "./annotations";
import { BankManager } from "./banks";
import { withPreparedConsolidation } from "./beam/consolidate";
import { generateId } from "./beam/helpers";
import { BeamMemory, initBeam } from "./beam/index";
import { reconcileEmbeddingModel, scheduleFactExtraction } from "./beam/store";
import type { RecallEnhancedOptions, RecallOptions, RecallResult, RememberOptions, SleepResult } from "./beam/types";
import { EpisodicGraph } from "./episodic-graph";
import {
	type DeferredEntry,
	type DeferredRememberOptions,
	type DeferredRetain,
	clearRetry,
	deferredEntryName,
	deferredFileExists,
	forgetAppliedEntry,
	hasRetainJournal,
	isDeferredEntry,
	isEntryApplied,
	isPermanentStorageError,
	isTransientStorageError,
	listDeferredEntries,
	markEntryApplied,
	noteRetry,
	readDeferredEntries,
	removeDeferredEntry,
	retriedEntries,
	setAsideDeferredEntry,
	sweepRetainJournal,
	writeDeferredEntries,
} from "./retain-journal";
import {
	isPiAiModel,
	type MnemopiEmbeddingRuntimeOptions,
	type MnemopiLlmCompletion,
	type MnemopiLlmRuntimeOptions,
	type ResolvedMnemopiRuntimeOptions,
	resolveEmbeddingProvider,
	withMnemopiRuntimeOptions,
} from "./runtime-options";

export interface MnemopiOptions {
	readonly db?: Database;
	readonly dbPath?: string;
	readonly db_path?: string;
	readonly sessionId?: string;
	readonly session_id?: string;
	readonly bank?: string | null;
	readonly authorId?: string | null;
	readonly author_id?: string | null;
	readonly authorType?: string | null;
	readonly author_type?: string | null;
	readonly channelId?: string | null;
	readonly channel_id?: string | null;
	readonly noEmbeddings?: boolean;
	readonly embeddingModel?: string;
	readonly embeddingApiUrl?: string;
	readonly embeddingApiKey?: ApiKey;
	readonly embeddings?: false | MnemopiEmbeddingRuntimeOptions;
	readonly llmEnabled?: boolean;
	readonly llmBaseUrl?: string;
	readonly llmApiKey?: ApiKey;
	readonly llmModel?: string | Model<Api>;
	readonly llm?: false | MnemopiLlmRuntimeOptions | Model<Api> | MnemopiLlmCompletion;
	readonly proactiveLinking?: boolean;
	/**
	 * Route `recallEnhanced` through polyphonic recall for this instance. Unset
	 * defers to `configureRecallFeatures`; `MNEMOPI_POLYPHONIC_RECALL` wins when set.
	 */
	readonly polyphonicRecall?: boolean;
	/**
	 * Cache `recallEnhanced` results for this instance. Unset defers to
	 * `configureRecallFeatures`; `MNEMOPI_ENHANCED_RECALL` wins when set.
	 */
	readonly enhancedRecall?: boolean;
	/** Escalate best-effort failure logs (embedding pipeline) from debug to warn. */
	readonly debug?: boolean;
	/**
	 * When `false`, skip the embedding-model reconcile (wipe-and-rebuild) on open.
	 * Read-only / ephemeral consumers (e.g. a stats snapshot) set this so an open
	 * never triggers a destructive migration whose background rebuild the process
	 * would exit before completing. Defaults to `true`.
	 */
	readonly reconcile?: boolean;
	/**
	 * How long an operation waits for the bank's cross-process operation lease before it gives
	 * up (attempts and the delay between them). Defaults to the file lock's own: 50 attempts,
	 * 100 ms apart. A `remember` that gives up is kept for a later write, not dropped.
	 */
	readonly operationLease?: Pick<FileLockOptions, "retries" | "retryDelayMs">;
}

export interface RememberInput extends MemoryInput {
	readonly extract?: boolean;
	readonly extractEntities?: boolean;
	readonly extract_entities?: boolean;
	readonly extractText?: string | null;
	readonly extract_text?: string | null;
	readonly embedText?: string | null;
	readonly embed_text?: string | null;
	readonly trustTier?: string | null;
	readonly trust_tier?: string | null;
	readonly memoryType?: string | null;
	readonly memory_type?: string | null;
}

export interface RememberFacadeOptions {
	readonly source?: string | null;
	readonly importance?: number;
	readonly metadata?: Metadata | null;
	readonly validUntil?: string | Date | null;
	readonly valid_until?: string | Date | null;
	readonly scope?: string | null;
	readonly extractEntities?: boolean;
	readonly extract_entities?: boolean;
	readonly extract?: boolean;
	/**
	 * Override the text passed to fact/entity extraction. When unset, the
	 * stored content is used. See {@link RememberOptions.extractText}.
	 */
	readonly extractText?: string | null;
	readonly extract_text?: string | null;
	/**
	 * Override the text passed to embeddings and FTS indexing. Stored content
	 * remains unchanged; when unset, embeddings and FTS use stored content.
	 */
	readonly embedText?: string | null;
	readonly embed_text?: string | null;
	readonly trustTier?: string | null;
	readonly trust_tier?: string | null;
	readonly timestamp?: string | Date | null;
	readonly veracity?: string | null;
	readonly memoryType?: string | null;
	readonly memory_type?: string | null;
}

export interface RecallFacadeOptions extends Omit<
	RecallOptions,
	"temporalHalflife" | "vecWeight" | "ftsWeight" | "importanceWeight"
> {
	readonly from_date?: string | null;
	readonly to_date?: string | null;
	readonly source?: string | null;
	readonly topic?: string | null;
	readonly temporalWeight?: number;
	readonly temporal_weight?: number;
	readonly query_time?: string | Date | null;
	readonly temporalHalflife?: number | null;
	readonly temporal_halflife?: number | null;
	readonly vecWeight?: number | null;
	readonly vec_weight?: number | null;
	readonly ftsWeight?: number | null;
	readonly fts_weight?: number | null;
	readonly importanceWeight?: number | null;
	readonly importance_weight?: number | null;
}

export interface MemoryFacadeStats {
	total_memories: number;
	total_sessions: number;
	sources: Record<string, number>;
	last_memory: string | null;
	database: string;
	mode: "beam";
	banks: string[];
	beam: {
		working_memory: unknown;
		episodic_memory: unknown;
		triples: { total: number };
	};
}

type Row = Record<string, unknown>;
type BeamRecallFacadeOptions = RecallOptions & {
	source?: string | null;
	topic?: string | null;
	temporalWeight?: number;
	temporalHalflife?: number;
	vecWeight?: number;
	ftsWeight?: number;
	importanceWeight?: number;
};

type ModuleRememberOptions = RememberFacadeOptions & { readonly bank?: string | null };
type ModuleRecallOptions = RecallFacadeOptions & { readonly bank?: string | null };
type ModuleRecallEnhancedOptions = RecallFacadeOptions & RecallEnhancedOptions & { readonly bank?: string | null };
type FacadeRememberOptions = {
	source: string;
	importance: number;
	metadata: Metadata | null;
	valid_until: string | null | undefined;
	scope: string;
	extractEntities: boolean;
	extract: boolean;
	extractText: string | undefined;
	embedText: string | undefined;
	trustTier: string | undefined;
	veracity: string | undefined;
	memoryType: string | undefined;
	timestamp?: string;
};

function hasOwn(options: MnemopiOptions, key: keyof MnemopiOptions): boolean {
	return Object.hasOwn(options, key);
}

function resolveRuntimeOptions(options: MnemopiOptions): ResolvedMnemopiRuntimeOptions | undefined {
	const nestedEmbeddings =
		options.embeddings !== false && options.embeddings !== undefined ? options.embeddings : undefined;
	const embeddingDisabled =
		options.embeddings === false
			? true
			: hasOwn(options, "noEmbeddings")
				? options.noEmbeddings
				: nestedEmbeddings?.disabled;
	const embeddingModel = options.embeddingModel ?? nestedEmbeddings?.model;
	const embeddingAllowRemote = nestedEmbeddings?.allowRemote;
	const embeddingAllowLocal = nestedEmbeddings?.allowLocal;
	const embeddingAllowLocalLoad = nestedEmbeddings?.allowLocalLoad;
	const embeddingApiUrl = options.embeddingApiUrl ?? nestedEmbeddings?.apiUrl;
	const embeddingApiKey = options.embeddingApiKey ?? nestedEmbeddings?.apiKey;
	const embeddingProvider = resolveEmbeddingProvider(nestedEmbeddings?.provider);
	const embeddingMaxInputChars = nestedEmbeddings?.maxInputChars;
	const embeddingBatchSize = nestedEmbeddings?.batchSize;

	const embeddings =
		embeddingDisabled !== undefined ||
		embeddingModel !== undefined ||
		embeddingAllowRemote !== undefined ||
		embeddingAllowLocal !== undefined ||
		embeddingAllowLocalLoad !== undefined ||
		embeddingApiUrl !== undefined ||
		embeddingApiKey !== undefined ||
		embeddingProvider !== undefined ||
		embeddingMaxInputChars !== undefined ||
		embeddingBatchSize !== undefined
			? {
					disabled: embeddingDisabled,
					model: embeddingModel,
					allowRemote: embeddingAllowRemote,
					allowLocal: embeddingAllowLocal,
					allowLocalLoad: embeddingAllowLocalLoad,
					apiUrl: embeddingApiUrl,
					apiKey: embeddingApiKey,
					provider: embeddingProvider,
					maxInputChars: embeddingMaxInputChars,
					batchSize: embeddingBatchSize,
				}
			: undefined;

	let llm: ResolvedMnemopiRuntimeOptions["llm"];
	if (options.llm === false) {
		llm = { enabled: false };
	} else if (typeof options.llm === "function") {
		llm = { enabled: true, complete: options.llm };
	} else if (isPiAiModel(options.llm)) {
		llm = { enabled: true, model: options.llm };
	} else {
		const nestedLlm = options.llm !== undefined && !isPiAiModel(options.llm) ? options.llm : undefined;
		const llmModel = nestedLlm?.model ?? options.llmModel;
		const llmEnabled = hasOwn(options, "llmEnabled")
			? options.llmEnabled
			: (nestedLlm?.enabled ??
				  (nestedLlm?.baseUrl !== undefined ||
						nestedLlm?.apiKey !== undefined ||
						nestedLlm?.maxTokens !== undefined ||
						nestedLlm?.complete !== undefined ||
						llmModel !== undefined ||
						hasOwn(options, "llmBaseUrl") ||
						hasOwn(options, "llmApiKey") ||
						hasOwn(options, "llmModel")))
				? true
				: undefined;
		const llmAllowRemote = nestedLlm?.allowRemote;
		const llmBaseUrl = options.llmBaseUrl ?? nestedLlm?.baseUrl;
		const llmApiKey = options.llmApiKey ?? nestedLlm?.apiKey;
		const llmMaxTokens = nestedLlm?.maxTokens;
		const llmComplete = nestedLlm?.complete;
		const llmExtractionPrompt = nestedLlm?.extractionPrompt;
		const llmConsolidationPrompt = nestedLlm?.consolidationPrompt;
		if (
			llmEnabled !== undefined ||
			llmAllowRemote !== undefined ||
			llmBaseUrl !== undefined ||
			llmApiKey !== undefined ||
			llmModel !== undefined ||
			llmMaxTokens !== undefined ||
			llmComplete !== undefined ||
			llmExtractionPrompt !== undefined ||
			llmConsolidationPrompt !== undefined
		) {
			llm = {
				enabled: llmEnabled,
				allowRemote: llmAllowRemote,
				baseUrl: llmBaseUrl,
				apiKey: llmApiKey,
				model: llmModel,
				maxTokens: llmMaxTokens,
				complete: llmComplete,
				extractionPrompt: llmExtractionPrompt,
				consolidationPrompt: llmConsolidationPrompt,
			};
		}
	}

	const debug = options.debug ? true : undefined;
	if (embeddings === undefined && llm === undefined && debug === undefined) {
		return undefined;
	}
	return { embeddings, llm, debug };
}

let defaultInstance: Mnemopi | null = null;
let defaultBank = "default";

function normalizeDate(value: string | Date | null | undefined): string | null | undefined {
	if (value instanceof Date) return value.toISOString();
	return value ?? undefined;
}

function resolveDbPath(options: MnemopiOptions, bank: string): string | undefined {
	const explicit = options.dbPath ?? options.db_path;
	if (explicit !== undefined) return explicit;
	if (options.db !== undefined) return undefined;
	if (bank !== "default") return new BankManager().getBankDbPath(bank);
	return configuredDbPath();
}

function toRememberOptions(input: string | RememberInput, options: RememberFacadeOptions) {
	const memory = typeof input === "string" ? null : input;
	const timestamp = normalizeDate(options.timestamp ?? memory?.timestamp);
	const extractText =
		options.extractText ?? options.extract_text ?? memory?.extractText ?? memory?.extract_text ?? null;
	const embedText = options.embedText ?? options.embed_text ?? memory?.embedText ?? memory?.embed_text ?? null;
	const rememberOptions: FacadeRememberOptions = {
		source: options.source ?? memory?.source ?? "conversation",
		importance: options.importance ?? memory?.importance ?? 0.5,
		metadata: options.metadata ?? memory?.metadata ?? null,
		valid_until: normalizeDate(options.valid_until ?? options.validUntil ?? memory?.valid_until),
		scope: options.scope ?? memory?.scope ?? "session",
		extractEntities:
			options.extractEntities ??
			options.extract_entities ??
			memory?.extractEntities ??
			memory?.extract_entities ??
			false,
		extract: options.extract ?? memory?.extract ?? false,
		extractText: extractText ?? undefined,
		embedText: embedText ?? undefined,
		trustTier: options.trustTier ?? options.trust_tier ?? memory?.trustTier ?? memory?.trust_tier ?? undefined,
		veracity: options.veracity ?? memory?.veracity ?? undefined,
		memoryType: options.memoryType ?? options.memory_type ?? memory?.memoryType ?? memory?.memory_type ?? undefined,
	};
	if (timestamp !== null && timestamp !== undefined) rememberOptions.timestamp = timestamp;
	return rememberOptions;
}

function toRecallOptions(options: RecallFacadeOptions): BeamRecallFacadeOptions {
	const beamOptions: BeamRecallFacadeOptions = {
		fromDate: options.fromDate ?? options.from_date ?? null,
		toDate: options.toDate ?? options.to_date ?? null,
		authorId: options.authorId ?? null,
		authorType: options.authorType ?? null,
		channelId: options.channelId ?? null,
		includeWorking: options.includeWorking,
		queryTime: options.queryTime ?? options.query_time ?? null,
		source: options.source ?? null,
		topic: options.topic ?? null,
		temporalWeight: options.temporalWeight ?? options.temporal_weight ?? undefined,
		temporalHalflife: options.temporalHalflife ?? options.temporal_halflife ?? undefined,
		vecWeight: options.vecWeight ?? options.vec_weight ?? undefined,
		ftsWeight: options.ftsWeight ?? options.fts_weight ?? undefined,
		importanceWeight: options.importanceWeight ?? options.importance_weight ?? undefined,
		contentPreviewChars: options.contentPreviewChars,
	};
	// Preserve the three-state semantics (`undefined` = auto-derive, `null` = explicitly
	// FTS-only, `number[]` = caller-supplied) so callers can opt out of `recall()`'s
	// auto-embed without being forced into it.
	if ("queryEmbedding" in options) beamOptions.queryEmbedding = options.queryEmbedding;
	return beamOptions;
}

function countRows(db: Database, sql: string, ...params: (string | number | null)[]): number {
	using statement = db.prepare(sql);
	const row = statement.get(...params) as { total?: number; count?: number } | null;
	return row?.total ?? row?.count ?? 0;
}

function dataDirForDbPath(path: string): string | undefined {
	const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
	if (slash < 0) return undefined;
	const parent = path.slice(0, slash);
	const marker = `${parent.includes("\\") ? "\\" : "/"}banks${parent.includes("\\") ? "\\" : "/"}`;
	const bankIndex = parent.lastIndexOf(marker);
	return bankIndex < 0 ? parent : parent.slice(0, bankIndex);
}

function sourceCounts(db: Database): Record<string, number> {
	const counts: Record<string, number> = {};
	using statement = db.prepare("SELECT source, COUNT(*) AS total FROM working_memory GROUP BY source");
	for (const row of statement.all() as Row[]) {
		counts[String(row.source ?? "") || "conversation"] = Number(row.total ?? 0);
	}
	return counts;
}

function buildBeamAnnotations(db: Database, dbPath: string | undefined): BeamMemory["annotations"] {
	const annotationStore = dbPath === undefined ? new AnnotationStore({ db }) : new AnnotationStore({ db, dbPath });
	return {
		add: (memoryId, kind, value, writeOptions) =>
			annotationStore.add(memoryId, kind, value, writeOptions?.source, writeOptions?.confidence),
		addMany: (memoryId, kind, values, writeOptions) =>
			annotationStore.addMany(memoryId, kind, values, writeOptions?.source, writeOptions?.confidence),
		queryByMemory: (memoryId, kind) => annotationStore.queryByMemory(memoryId, kind),
		queryByKind: (kind, value) => annotationStore.queryByKind(kind, { value }),
		getDistinctValues: kind => annotationStore.getDistinctValues(kind),
	};
}

function buildEpisodicGraph(db: Database, dbPath: string | undefined): EpisodicGraph {
	return dbPath === undefined ? new EpisodicGraph({ db }) : new EpisodicGraph({ db, dbPath });
}

function defaultFor(bank: string | null | undefined = null): Mnemopi {
	const targetBank = bank ?? defaultBank ?? "default";
	if (defaultInstance === null || defaultInstance.bank !== targetBank) {
		defaultInstance?.close();
		defaultBank = targetBank;
		defaultInstance = new Mnemopi({ bank: targetBank });
	}
	return defaultInstance;
}

const memoryOperations = new Map<string | Database, { serial: Serial; pending: number }>();

/** A `remember` whose row is not written yet; `deferredId` is set once it was handed to the next owner. */
interface UncommittedRemember {
	readonly content: string;
	readonly options: FacadeRememberOptions;
	/** When `remember` was called: the time a deferred row carries. */
	readonly requestedAt: string;
	deferredId?: string;
}

/**
 * Another process kept the bank's operation lease for the whole wait: the operation never ran,
 * so nothing of it was written.
 */
class BankLeaseUnavailableError extends Error {}

/**
 * How long a `remember` waits for deferred work to be applied first, so an owner's new rows do
 * not land ahead of older ones it inherited. Bounded: a replay stuck behind another process's
 * lease must not hold up this owner's own writes.
 */
const REPLAY_GATE_MS = 1_000;

export class Mnemopi {
	readonly sessionId: string;
	readonly bank: string;
	readonly dbPath?: string;
	readonly authorId: string | null;
	readonly authorType: string | null;
	readonly channelId: string;
	readonly beam: BeamMemory;
	readonly conn: Database;
	readonly db: Database;
	readonly runtimeOptions?: ResolvedMnemopiRuntimeOptions;
	#ownsDb: boolean;
	#operationKey: string | Database;
	#closed = false;
	#pendingOperations = 0;
	#closeSignal = new AbortController();
	/** `remember` calls accepted but not committed, in call order. */
	readonly #uncommittedRemembers = new Set<UncommittedRemember>();
	/** Set by {@link deferPendingOperations}: later `remember` calls go to the next owner too. */
	#deferring = false;
	#deferredOperationCount = 0;
	/** Applying what a previous owner deferred; settled once nothing is left for this owner. */
	#deferredReplay: Promise<void> = Promise.resolve();
	/** `remember` calls this live owner deferred because the lease was not free; applied once it is. */
	#leaseDeferrals = 0;
	/** A replay of deferred work is running: live writes queue behind it, see {@link REPLAY_GATE_MS}. */
	#replayRunning = false;
	#replayGate: Promise<void> | undefined;
	readonly #leaseOptions: Pick<FileLockOptions, "retries" | "retryDelayMs">;

	constructor(options: MnemopiOptions = {}) {
		pushLoopPhase("mnemopi.open");
		try {
			this.sessionId = options.sessionId ?? options.session_id ?? "default";
			this.bank = options.bank ?? "default";

			this.authorId = options.authorId ?? options.author_id ?? null;
			this.authorType = options.authorType ?? options.author_type ?? null;
			this.channelId = options.channelId ?? options.channel_id ?? this.sessionId;
			this.dbPath = resolveDbPath(options, this.bank);
			this.runtimeOptions = resolveRuntimeOptions(options);
			this.#leaseOptions = {
				...(options.operationLease?.retries === undefined ? {} : { retries: options.operationLease.retries }),
				...(options.operationLease?.retryDelayMs === undefined
					? {}
					: { retryDelayMs: options.operationLease.retryDelayMs }),
			};

			this.beam = new BeamMemory({
				sessionId: this.sessionId,
				dbPath: options.db === undefined ? this.dbPath : ":memory:",
				ownerSignal: this.#closeSignal.signal,
				authorId: this.authorId,
				authorType: this.authorType,
				channelId: this.channelId,
				proactiveLinking: options.proactiveLinking,
				polyphonicRecall: options.polyphonicRecall,
				enhancedRecall: options.enhancedRecall,
			});
			this.#ownsDb = options.db === undefined;
			if (options.db !== undefined) {
				const opened = this.beam.db;
				initBeam(options.db);
				Object.defineProperty(this.beam, "db", { value: options.db });
				Object.defineProperty(this.beam, "annotations", {
					value: buildBeamAnnotations(options.db, this.dbPath),
				});
				Object.defineProperty(this.beam, "episodicGraph", {
					value: buildEpisodicGraph(options.db, this.dbPath),
				});
				closeQuietly(opened);
			}
			this.conn = this.beam.db;
			this.db = this.beam.db;
			// SQLite resolves filesystem aliases; Bun's filename retains the caller's
			// spelling. Owners opened through a symlink must share the same queue/lease.
			const databases = this.db.query("PRAGMA database_list").all() as Array<{ name: string; file: string }>;
			this.#operationKey = databases.find(database => database.name === "main")?.file || this.db;
			// Wipe-and-rebuild stale embeddings when the configured model changed since
			// the vectors were written. Runs inside the runtime scope so
			// `currentEmbeddingModel()` reflects this instance's configured model.
			// Skipped for read-only opens (`reconcile: false`) so an ephemeral stats
			// reader never triggers a destructive migration whose async rebuild it would
			// exit before completing — which would otherwise lose the embeddings.
			if (options.reconcile !== false) {
				withMnemopiRuntimeOptions(this.runtimeOptions, () => reconcileEmbeddingModel(this.beam));
				// Finish what a previous owner of this bank handed over when its shutdown budget ran
				// out; `flushExtractions()` waits for it. A bank without a journal pays one stat.
				const journalPath = this.#journalPath();
				if (journalPath !== undefined && hasRetainJournal(journalPath)) this.#startReplay();
			}
		} finally {
			popLoopPhase();
		}
	}

	close(): void {
		withLoopPhase("mnemopi.close", () => {
			if (this.#closed) return;
			this.#closed = true;
			this.#closeSignal.abort(new Error("Mnemopi closed"));
			// Preparation has not written claims or graph rows. Let it observe cancellation
			// before closing its connection; queued operations reject without executing.
			if (this.#ownsDb && this.#pendingOperations === 0) this.beam.close();
		});
	}

	/** Stop this owner's queued/preparing work without waiting for another owner's queue. */
	cancelPendingOperations(): void {
		this.#closeSignal.abort(new Error("Mnemopi disposing"));
	}

	/**
	 * {@link cancelPendingOperations} for an owner that must leave now but whose work still
	 * matters: every `remember` that has not written its row, and every fact extraction still
	 * waiting on its model, is first written next to the bank database, and the next owner that
	 * opens the bank finishes it. A deferred `remember` resolves with the id its row will get, and
	 * so does any `remember` called on this owner afterwards. Embeddings need no hand-off: an open
	 * re-derives every vector a live row is missing. Returns how many operations were handed over;
	 * an owner without a database file of its own has nowhere to write them and only cancels.
	 */
	deferPendingOperations(): number {
		try {
			if (!this.#closed && !this.#deferring && this.#journalPath() !== undefined) {
				this.#deferring = true;
				// Nothing below yields, and a commit is synchronous: each pending `remember` either
				// wrote its row already (and left the set) or cannot write it after the abort.
				const batch: DeferredEntry[] = [];
				const retains: Array<{ pending: UncommittedRemember; memoryId: string }> = [];
				for (const pending of this.#uncommittedRemembers) {
					const entry = this.#deferredRetain(pending.content, pending.options, pending.requestedAt);
					batch.push(entry);
					retains.push({ pending, memoryId: entry.options.memoryId });
				}
				// Under the session that asked for it: an extraction this owner inherited is not its own.
				for (const [memoryId, { content, sessionId }] of this.beam.pendingFactExtractions) {
					batch.push({ kind: "extract", sessionId, memoryId, content });
				}
				// One file for the whole queue: the cost of leaving does not grow with its length.
				if (batch.length > 0 && this.#writeDeferred(batch)) {
					for (const { pending, memoryId } of retains) pending.deferredId = memoryId;
				}
			}
		} catch (error) {
			// Leaving must not depend on the hand-off: whatever went wrong, the owner still cancels.
			logger.warn("mnemopi: could not hand pending operations to the next owner", {
				bank: this.bank,
				error: String(error),
			});
		} finally {
			this.cancelPendingOperations();
		}
		return this.#deferredOperationCount;
	}

	/** Operations this owner handed to the next owner of the bank. */
	get deferredOperationCount(): number {
		return this.#deferredOperationCount;
	}

	async flushExtractions(): Promise<void> {
		// Replayed retains schedule embeddings and extractions of their own: drain them after.
		await this.#deferredReplay;
		await this.beam.flushExtractions();
	}

	remember(memory: string | RememberInput, options: RememberFacadeOptions = {}): Promise<string> {
		const content = typeof memory === "string" ? memory : memory.content;
		const rememberOptions = toRememberOptions(memory, options);
		if (this.#deferring && !this.#closed) {
			const deferredId = this.#deferRemember(content, rememberOptions, toUtcIso());
			if (deferredId !== undefined) return Promise.resolve(deferredId);
		}
		const pending: UncommittedRemember = { content, options: rememberOptions, requestedAt: toUtcIso() };
		this.#uncommittedRemembers.add(pending);
		const write = (): Promise<string> =>
			this.#operation("mnemopi.retain", () =>
				this.#commitRemember(content, rememberOptions, () => this.#uncommittedRemembers.delete(pending)),
			);
		// What this owner had to keep while the lease was busy is older than this write: try it first.
		if (this.#leaseDeferrals > 0 && !this.#closed) {
			this.#leaseDeferrals = 0;
			this.#startReplay();
		}
		// Deferred work is older than this write too. A `remember` deferred while it waited here
		// (the owner is leaving) is already in the journal and must not be written a second time.
		const stored = this.#replayRunning
			? this.#afterReplay().then(() => (pending.deferredId === undefined ? write() : pending.deferredId))
			: write();
		return stored.then(
			id => {
				this.#uncommittedRemembers.delete(pending);
				return id;
			},
			error => {
				this.#uncommittedRemembers.delete(pending);
				// Handed to the next owner before the cancellation that rejected the operation.
				if (pending.deferredId !== undefined) return pending.deferredId;
				// The lease never came, so no part of the row exists: keep the memory instead of
				// dropping it. This owner writes it after its next operation that does get the
				// lease; otherwise the next owner of the bank does.
				if (error instanceof BankLeaseUnavailableError && !this.#closed) {
					const deferredId = this.#deferRemember(content, rememberOptions, pending.requestedAt);
					if (deferredId !== undefined) {
						this.#leaseDeferrals++;
						logger.warn("mnemopi: bank is busy in another process; memory kept for a later write", {
							bank: this.bank,
							memoryId: deferredId,
						});
						return deferredId;
					}
				}
				throw error;
			},
		);
	}

	/**
	 * Write the row, preparing proactive links first when they are on. `onCommit` runs as the
	 * write starts. `withRow` runs in the row's transaction, so what it records commits with it.
	 */
	#commitRemember(
		content: string,
		options: RememberOptions,
		onCommit?: () => void,
		withRow?: () => void,
		beam: BeamMemory = this.beam,
	): string | Promise<string> {
		const commit = () => {
			onCommit?.();
			return this.#withRuntimeOptions("mnemopi.retain", () => {
				if (withRow === undefined) return beam.remember(content, options);
				return transaction(this.db, () => {
					const id = beam.remember(content, options);
					withRow();
					return id;
				});
			});
		};
		const linking =
			process.env.MNEMOPI_PROACTIVE_LINKING === undefined
				? this.beam.config.proactiveLinking
				: process.env.MNEMOPI_PROACTIVE_LINKING === "1";
		return linking && this.beam.episodicGraph instanceof EpisodicGraph
			? this.beam.episodicGraph.withPreparedMemoryLinks(commit, this.#closeSignal.signal, "mnemopi.retain")
			: commit();
	}

	/** Where this owner hands work over: its own database file. Shared handles and `:memory:` have none. */
	#journalPath(): string | undefined {
		if (!this.#ownsDb || this.dbPath === undefined || this.dbPath === ":memory:") return undefined;
		return this.dbPath;
	}

	#writeDeferred(entries: readonly DeferredEntry[]): boolean {
		const journalPath = this.#journalPath();
		if (journalPath === undefined) return false;
		try {
			writeDeferredEntries(journalPath, entries);
			this.#deferredOperationCount += entries.length;
			return true;
		} catch (error) {
			logger.warn("mnemopi: could not hand pending operations to the next owner", {
				bank: this.bank,
				count: entries.length,
				error: String(error),
			});
			return false;
		}
	}

	/** The journal entry of one `remember`, with the id and timestamp its row will get. */
	#deferredRetain(content: string, options: FacadeRememberOptions, requestedAt: string): DeferredRetain {
		// Fixed now, so the row carries the time it was said and replay can tell it is already there.
		// A caller's timestamp that is not a date would fail the write at every replay: the time the
		// memory was handed in stands in for it.
		const requested = options.timestamp ?? requestedAt;
		const timestamp = Number.isNaN(Date.parse(requested)) ? requestedAt : requested;
		return {
			kind: "retain",
			sessionId: this.sessionId,
			content,
			options: {
				...options,
				timestamp,
				memoryId: generateId(content, new Date(timestamp)),
				authorId: this.authorId,
				authorType: this.authorType,
				channelId: this.channelId,
			},
		};
	}

	/** Hand one `remember` over; returns the id its row will get, or undefined when it could not be written. */
	#deferRemember(content: string, options: FacadeRememberOptions, requestedAt: string): string | undefined {
		try {
			const entry = this.#deferredRetain(content, options, requestedAt);
			return this.#writeDeferred([entry]) ? entry.options.memoryId : undefined;
		} catch (error) {
			logger.warn("mnemopi: could not hand a pending operation to the next owner", {
				bank: this.bank,
				error: String(error),
			});
			return undefined;
		}
	}

	/** Run a replay of deferred work after any replay already running; live writes queue behind it. */
	#startReplay(): void {
		this.#replayRunning = true;
		const replay = this.#deferredReplay.then(() => this.#replayDeferredOperations());
		this.#deferredReplay = replay;
		void replay.then(() => {
			if (this.#deferredReplay !== replay) return;
			this.#replayRunning = false;
			this.#replayGate = undefined;
		});
	}

	/** Settles when the running replay does, or after {@link REPLAY_GATE_MS}, whichever is first. */
	#afterReplay(): Promise<void> {
		if (this.#replayGate === undefined) {
			const gate = Promise.withResolvers<void>();
			// Unreferenced and cleared with the replay: the bound must never be what keeps a
			// finished process alive.
			const bound = setTimeout(gate.resolve, REPLAY_GATE_MS);
			bound.unref();
			void this.#deferredReplay.then(() => {
				clearTimeout(bound);
				gate.resolve();
			});
			this.#replayGate = gate.promise;
		}
		return this.#replayGate;
	}

	/** The bank as the owner with `sessionId` sees it: same database, rows written under that session. */
	#beamFor(sessionId: string): BeamMemory {
		if (sessionId === this.sessionId) return this.beam;
		const beam: BeamMemory = Object.create(this.beam, { sessionId: { value: sessionId, enumerable: true } });
		return beam;
	}

	/** Whether a failed replay step should be tried again later instead of setting its entry aside. */
	#retryLater(error: unknown): boolean {
		return (
			this.#closed ||
			this.#closeSignal.signal.aborted ||
			error instanceof BankLeaseUnavailableError ||
			isTransientStorageError(error)
		);
	}

	/**
	 * Apply what was deferred, oldest first. Each entry is applied under the bank's operation
	 * lease, so two owners cannot both apply it, and under the session id of the owner that
	 * deferred it, so any owner of the bank can finish it. The bank records an applied entry in
	 * the transaction that writes its row; an entry found with that record (the owner stopped
	 * between the write and the removal) is skipped, whatever happened to the row since. An entry
	 * that cannot be applied is set aside with the reason and the ones after it still run; a busy
	 * bank, a storage fault or this owner's cancellation leave everything in place for a later
	 * try. Never rejects.
	 */
	async #replayDeferredOperations(): Promise<void> {
		const journalPath = this.#journalPath();
		if (journalPath === undefined) return;
		try {
			await sweepRetainJournal(journalPath);
			for (const file of await listDeferredEntries(journalPath)) {
				if (!(await this.#replayDeferredFile(file))) return;
			}
		} catch (error) {
			if (this.#closed || this.#closeSignal.signal.aborted) return;
			logger.warn("mnemopi: the retain journal could not be read; the next open retries", {
				bank: this.bank,
				error: String(error),
			});
		}
	}

	/** Apply the entries of one journal file; false when the rest has to wait for a later try. */
	async #replayDeferredFile(file: string): Promise<boolean> {
		// A published file is never rewritten, only removed: read and parse it once, not per entry.
		const entries = readDeferredEntries(file);
		if (entries === null) return true;
		const retried = retriedEntries(file);
		let postponed = false;
		for (let index = 0; index <= entries.length; index++) {
			if (this.#closed || this.#closeSignal.signal.aborted) return false;
			let finished = false;
			try {
				// One operation per entry: the lease is free for other owners between entries.
				await this.#operation("mnemopi.retain", async () => {
					// Under the lease the only thing that can have happened to the file is another
					// owner finishing it; its record of applied entries went with it.
					if (!deferredFileExists(file)) {
						finished = true;
						return;
					}
					if (index === entries.length) {
						// An entry waiting for its second try keeps the file for the next open.
						if (!postponed) {
							removeDeferredEntry(file);
							for (let applied = 0; applied < entries.length; applied++) {
								forgetAppliedEntry(this.db, deferredEntryName(file, applied));
							}
						}
						finished = true;
						return;
					}
					const name = deferredEntryName(file, index);
					if (isEntryApplied(this.db, name)) return;
					const entry = entries[index];
					let failure: string;
					if (isDeferredEntry(entry)) {
						try {
							await this.#applyDeferredEntry(entry, name);
							if (retried.has(index)) clearRetry(file, index);
							return;
						} catch (error) {
							if (this.#retryLater(error)) throw error;
							failure = String(error);
							// Only a row the database itself rejects is known to fail every time. Any
							// other failure may have been passing: one more try at the next open.
							if (!isPermanentStorageError(error) && !retried.has(index)) {
								noteRetry(file, index, failure);
								postponed = true;
								logger.warn("mnemopi: a deferred entry failed; the next open tries it once more", {
									bank: this.bank,
									file,
									index,
									error: failure,
								});
								return;
							}
						}
					} else {
						failure = "not a deferred retain or extraction";
					}
					const aside = setAsideDeferredEntry(file, index, entry, failure);
					markEntryApplied(this.db, name);
					if (retried.has(index)) clearRetry(file, index);
					logger.warn("mnemopi: a deferred entry cannot be applied; set aside", {
						bank: this.bank,
						file: aside,
						error: failure,
					});
				});
			} catch (error) {
				if (this.#closed || this.#closeSignal.signal.aborted) return false;
				// Still busy elsewhere: try again around this owner's next write.
				if (error instanceof BankLeaseUnavailableError) this.#leaseDeferrals++;
				logger.warn("mnemopi: deferred retains were not applied; a later operation or the next open retries", {
					bank: this.bank,
					error: String(error),
				});
				return false;
			}
			if (finished) return true;
		}
		return true;
	}

	/** Apply one entry and record it as applied, in one transaction when it writes a row. */
	async #applyDeferredEntry(entry: DeferredEntry, name: string): Promise<void> {
		const beam = this.#beamFor(entry.sessionId);
		if (entry.kind === "extract") {
			if (beam.get(entry.memoryId) !== null) {
				this.#withRuntimeOptions("mnemopi.retain", () =>
					scheduleFactExtraction(beam, entry.memoryId, entry.content),
				);
			}
			markEntryApplied(this.db, name);
		} else if (beam.get(entry.options.memoryId) === null) {
			await this.#commitRemember(
				entry.content,
				this.#replayOptions(entry.options),
				undefined,
				() => markEntryApplied(this.db, name),
				beam,
			);
		} else {
			markEntryApplied(this.db, name);
		}
	}

	/**
	 * Every write trims working-memory rows older than the bank's working-memory lifetime (24 h by
	 * default) that were never consolidated, so a row replayed that late would be stored and
	 * removed by the same write. An entry older than half that lifetime (12 h by default) is
	 * therefore stored as of the replay, with the time it was said kept in its metadata
	 * (`deferred_at`), and ages into consolidation like any fresh row. Half, not the whole
	 * lifetime: a row just under the limit would be trimmed by the next write instead.
	 */
	#replayOptions(options: DeferredRememberOptions): DeferredRememberOptions {
		const lifetimeMs = this.beam.config.workingMemoryTtlHours * 3_600_000;
		const ageMs = Date.now() - Date.parse(options.timestamp);
		if (!(lifetimeMs > 0) || !(ageMs >= lifetimeMs / 2)) return options;
		return {
			...options,
			timestamp: toUtcIso(),
			metadata: { ...options.metadata, deferred_at: options.timestamp },
		};
	}

	recall(query: string, topK = 5, options: RecallFacadeOptions = {}): Promise<RecallResult[]> {
		return this.#operation(
			"mnemopi.recall",
			signal =>
				this.beam.recall(query, topK, {
					...toRecallOptions(options),
					signal,
				}),
			options.signal,
		);
	}

	recallEnhanced(
		query: string,
		topK = 5,
		options: RecallFacadeOptions & RecallEnhancedOptions = {},
	): Promise<RecallResult[]> {
		return this.#operation(
			"mnemopi.recall",
			signal =>
				this.beam.recallEnhanced(query, topK, {
					...toRecallOptions(options),
					useCache: options.useCache,
					includeFacts: options.includeFacts,
					signal,
				}),
			options.signal,
		);
	}

	getContext(limit = 10): unknown[] {
		return this.#withRuntimeOptions("mnemopi.read", () => this.beam.getContext(limit));
	}

	getStats(
		authorId: string | null = null,
		authorType: string | null = null,
		channelId: string | null = null,
	): MemoryFacadeStats {
		return this.#withRuntimeOptions("mnemopi.stats", () => {
			const working = withMnemopiRuntimeOptions(this.runtimeOptions, () =>
				this.beam.getWorkingStats(authorId, authorType, channelId),
			);
			const episodic = withMnemopiRuntimeOptions(this.runtimeOptions, () =>
				this.beam.getEpisodicStats(authorId, authorType, channelId),
			);
			const totalMemories = countRows(this.conn, "SELECT COUNT(*) AS total FROM working_memory");
			const totalSessions = countRows(this.conn, "SELECT COUNT(DISTINCT session_id) AS total FROM working_memory");
			using lastStatement = this.conn.prepare(
				"SELECT timestamp FROM working_memory ORDER BY timestamp DESC LIMIT 1",
			);
			const last = lastStatement.get() as {
				timestamp: string | null;
			} | null;
			const tripleTotal = countRows(this.conn, "SELECT COUNT(*) AS total FROM triples");
			let banks = ["default"];
			if (this.dbPath !== undefined && this.dbPath !== ":memory:") {
				const dataDir = dataDirForDbPath(this.dbPath);
				banks = new BankManager(dataDir).listBanks();
			}
			return {
				total_memories: totalMemories,
				total_sessions: totalSessions,
				sources: sourceCounts(this.conn),
				last_memory: last?.timestamp ?? null,
				database: this.dbPath ?? ":memory:",
				mode: "beam",
				banks,
				beam: { working_memory: working, episodic_memory: episodic, triples: { total: tripleTotal } },
			};
		});
	}

	get(memoryId: string): unknown | null {
		return this.#withRuntimeOptions("mnemopi.read", () => this.beam.get(memoryId));
	}

	forget(memoryId: string): Promise<boolean> {
		return this.#operation("mnemopi.edit", () => this.beam.forgetWorking(memoryId));
	}

	update(memoryId: string, content: string | null = null, importance: number | null = null): Promise<boolean> {
		return this.#operation("mnemopi.edit", () => this.beam.updateWorking(memoryId, content, importance));
	}

	invalidate(memoryId: string, replacementId: string | null = null): Promise<boolean> {
		return this.#operation("mnemopi.edit", () => this.beam.invalidate(memoryId, replacementId));
	}

	sleep(dryRun = false): Promise<SleepResult> {
		return this.#operation("mnemopi.consolidate", () =>
			withPreparedConsolidation(
				this.beam,
				false,
				dryRun,
				() => withLoopPhase("mnemopi.consolidate", () => this.beam.sleep(dryRun)),
				this.#closeSignal.signal,
			),
		);
	}

	sleepAllSessions(dryRun = false): Promise<SleepResult> {
		return this.#operation("mnemopi.consolidate", () =>
			withPreparedConsolidation(
				this.beam,
				true,
				dryRun,
				() => withLoopPhase("mnemopi.consolidate", () => this.beam.sleepAllSessions(dryRun)),
				this.#closeSignal.signal,
			),
		);
	}

	scratchpadWrite(content: string): Promise<string> {
		return this.#operation("mnemopi.retain", () => this.beam.scratchpadWrite(content));
	}

	scratchpadRead(): unknown[] {
		return this.#withRuntimeOptions("mnemopi.read", () => this.beam.scratchpadRead());
	}

	scratchpadClear(): Promise<void> {
		return this.#operation("mnemopi.edit", () => this.beam.scratchpadClear());
	}

	addMemory(memory: string | RememberInput, options: RememberFacadeOptions = {}): Promise<string> {
		return this.remember(memory, options);
	}

	saveMemory(memory: string | RememberInput, options: RememberFacadeOptions = {}): Promise<string> {
		return this.remember(memory, options);
	}

	storeMemory(memory: string | RememberInput, options: RememberFacadeOptions = {}): Promise<string> {
		return this.remember(memory, options);
	}

	search(query: string, topK = 5, options: RecallFacadeOptions = {}): Promise<RecallResult[]> {
		return this.recall(query, topK, options);
	}

	query(query: string, topK = 5, options: RecallFacadeOptions = {}): Promise<RecallResult[]> {
		return this.recall(query, topK, options);
	}

	consolidate(dryRun = false): Promise<SleepResult> {
		return this.sleep(dryRun);
	}
	#operation<T>(label: string, fn: (signal: AbortSignal) => T | Promise<T>, callerSignal?: AbortSignal): Promise<T> {
		if (this.#closed) return Promise.reject(new Error("Mnemopi closed"));
		const key = this.#operationKey;
		let entry = memoryOperations.get(key);
		if (!entry) {
			entry = { serial: new Serial(), pending: 0 };
			memoryOperations.set(key, entry);
		}
		const owner = entry;
		owner.pending++;
		this.#pendingOperations++;
		const completion = Promise.withResolvers<T>();
		let started = false;
		let settled = false;
		const signal = callerSignal
			? AbortSignal.any([callerSignal, this.#closeSignal.signal])
			: this.#closeSignal.signal;
		const finish = (outcome: { value: T } | { error: unknown }): void => {
			if (settled) return;
			settled = true;
			signal.removeEventListener("abort", cancelQueued);
			owner.pending--;
			this.#pendingOperations--;
			if (owner.pending === 0) memoryOperations.delete(key);
			if (this.#closed && this.#ownsDb && this.#pendingOperations === 0) {
				withLoopPhase("mnemopi.close", () => this.beam.close());
			}
			if ("error" in outcome) completion.reject(outcome.error);
			else {
				completion.resolve(outcome.value);
				// The lease was just free: write what this owner had to keep while it was not.
				if (this.#leaseDeferrals > 0 && !this.#closed && !this.#deferring) {
					this.#leaseDeferrals = 0;
					this.#startReplay();
				}
			}
		};
		const cancelQueued = (): void => {
			if (!started) finish({ error: signal.reason });
		};
		signal.addEventListener("abort", cancelQueued, { once: true });
		if (signal.aborted) cancelQueued();
		// Serial's own promise still consumes a cancelled placeholder later; it
		// checks cancellation before touching the connection and cannot restart embeds.
		void owner.serial
			.run(async () => {
				started = true;
				signal.throwIfAborted();
				// Cooperating processes share the OS-backed lease, which is released on
				// crash. No durable consolidation claim or SQLite write lock spans awaits.
				// Explicit transaction owners use the existing synchronous Beam primitives.
				if (typeof key === "string" && !this.db.inTransaction) {
					let leased = false;
					try {
						return await withFileLock(
							`${key}.mnemopi-operations`,
							async () => {
								leased = true;
								signal.throwIfAborted();
								return this.#withRuntimeOptions(label, () => fn(signal));
							},
							{ ...this.#leaseOptions, signal },
						);
					} catch (error) {
						if (leased || signal.aborted) throw error;
						throw new BankLeaseUnavailableError(error instanceof Error ? error.message : String(error), {
							cause: error,
						});
					}
				}
				return this.#withRuntimeOptions(label, () => fn(signal));
			})
			.then(
				value => finish({ value }),
				error => finish({ error }),
			);
		return completion.promise;
	}

	#withRuntimeOptions<T>(label: string, fn: () => T): T {
		if (this.#closed) throw new Error("Mnemopi closed");
		return withLoopPhase(label, () => withMnemopiRuntimeOptions(this.runtimeOptions, fn));
	}
}

export function setBank(bank: string): void {
	defaultBank = bank;
	defaultInstance?.close();
	defaultInstance = null;
}

export function getBank(): string {
	return defaultBank || "default";
}

export function getDefaultInstance(bank: string | null = null): Mnemopi {
	return defaultFor(bank);
}

export function remember(content: string | RememberInput, options: ModuleRememberOptions = {}): Promise<string> {
	return defaultFor(options.bank).remember(content, options);
}

export function recall(query: string, topK = 5, options: ModuleRecallOptions = {}): Promise<RecallResult[]> {
	return defaultFor(options.bank).recall(query, topK, options);
}

export function recallEnhanced(
	query: string,
	topK = 5,
	options: ModuleRecallEnhancedOptions = {},
): Promise<RecallResult[]> {
	return defaultFor(options.bank).recallEnhanced(query, topK, options);
}

export function getContext(limit = 10, bank: string | null = null): unknown[] {
	return defaultFor(bank).getContext(limit);
}

export function getStats(bank: string | null = null): MemoryFacadeStats {
	return defaultFor(bank).getStats();
}

export function get(memoryId: string, bank: string | null = null): unknown | null {
	return defaultFor(bank).get(memoryId);
}

export function forget(memoryId: string, bank: string | null = null): Promise<boolean> {
	return defaultFor(bank).forget(memoryId);
}

export function update(
	memoryId: string,
	content: string | null = null,
	importance: number | null = null,
	bank: string | null = null,
): Promise<boolean> {
	return defaultFor(bank).update(memoryId, content, importance);
}

export function sleep(dryRun = false, bank: string | null = null): Promise<SleepResult> {
	return defaultFor(bank).sleep(dryRun);
}

export function sleepAllSessions(dryRun = false, bank: string | null = null): Promise<SleepResult> {
	return defaultFor(bank).sleepAllSessions(dryRun);
}

export function flushExtractions(bank: string | null = null): Promise<void> {
	return defaultFor(bank).flushExtractions();
}

export function scratchpadWrite(content: string, bank: string | null = null): Promise<string> {
	return defaultFor(bank).scratchpadWrite(content);
}

export function scratchpadRead(bank: string | null = null): unknown[] {
	return defaultFor(bank).scratchpadRead();
}

export function scratchpadClear(bank: string | null = null): Promise<void> {
	return defaultFor(bank).scratchpadClear();
}
export function addMemory(memory: string | RememberInput, options: ModuleRememberOptions = {}): Promise<string> {
	return remember(memory, options);
}

export function saveMemory(memory: string | RememberInput, options: ModuleRememberOptions = {}): Promise<string> {
	return remember(memory, options);
}

export function storeMemory(memory: string | RememberInput, options: ModuleRememberOptions = {}): Promise<string> {
	return remember(memory, options);
}

export function search(query: string, topK = 5, options: ModuleRecallOptions = {}): Promise<RecallResult[]> {
	return recall(query, topK, options);
}

export function query(query: string, topK = 5, options: ModuleRecallOptions = {}): Promise<RecallResult[]> {
	return recall(query, topK, options);
}

export function resetDefaultInstanceForTests(): void {
	defaultInstance?.close();
	defaultInstance = null;
	defaultBank = "default";
}

export function resetMemoryForTests(): void {
	resetDefaultInstanceForTests();
}

export function resetModuleStateForTests(): void {
	resetDefaultInstanceForTests();
}

export type { MemoryInput, MemoryStats } from "../types";
export default Mnemopi;
