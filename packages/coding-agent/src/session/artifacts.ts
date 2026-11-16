/**
 * Session-scoped artifact storage for truncated tool outputs.
 *
 * Artifacts are stored in a directory alongside the session file,
 * accessible via artifact:// URLs.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { logger, toError } from "@oh-my-pi/pi-utils";
import { replaceFileAtomically } from "../utils/atomic-file";

/**
 * Server-authored provenance of one stored capture: `artifactId` was issued by
 * the artifact namespace whose origin owner is `ownerSessionId`. A subagent that
 * adopted its parent's {@link ArtifactManager} allocates under the parent's id,
 * not its own journal id. Created frozen by the allocator; never parsed from
 * tool output, file names or the protocol handle that happens to be current.
 */
export interface ArtifactCaptureRef {
	readonly artifactId: string;
	readonly ownerSessionId: string;
}

/** A capture as one allocator instance issued it. Two instances can share an owner and a numeric id. */
interface IssuedCapture {
	readonly ref: ArtifactCaptureRef;
	readonly allocator: object;
}

/**
 * One tool invocation: a fresh object per `execute`, never keyed by the call id.
 * Ids repeat (`call_0` in every turn, equal ids in concurrent adopted
 * sessions), so only captures recorded into this exact scope belong to it.
 * A nested invocation also records into every enclosing one that is still
 * running. A finished invocation records nothing more: async work it started
 * keeps its context but no longer grows it or its ancestors.
 */
class ToolCaptureScope {
	readonly #issued: IssuedCapture[] = [];
	readonly #parent: ToolCaptureScope | undefined;
	#closed = false;

	constructor(parent: ToolCaptureScope | undefined) {
		this.#parent = parent;
	}

	record(capture: IssuedCapture): void {
		if (this.#closed) return;
		for (let scope: ToolCaptureScope | undefined = this; scope; scope = scope.#parent) {
			if (!scope.#closed) scope.#issued.push(capture);
		}
	}

	/** Freeze what this invocation issued and stop recording into it. */
	close(): readonly IssuedCapture[] {
		const issued = Object.freeze([...this.#issued]);
		this.#closed = true;
		this.#issued.length = 0;
		return issued;
	}

	/** True when `other` is this invocation or one nested inside it. */
	encloses(other: ToolCaptureScope): boolean {
		for (let scope: ToolCaptureScope | undefined = other; scope; scope = scope.#parent) {
			if (scope === this) return true;
		}
		return false;
	}
}

const toolCaptureScope = new AsyncLocalStorage<ToolCaptureScope>();
const TOOL_CAPTURES = Symbol("omp.toolArtifactCaptures");

function ownCapturesRecord(details: object): unknown {
	// Own data property only: a prototype or accessor cannot lend another record.
	// A throwing proxy has no record; it must not fail the call or the mapping.
	try {
		return Object.getOwnPropertyDescriptor(details, TOOL_CAPTURES)?.value;
	} catch {
		return undefined;
	}
}

/**
 * What one invocation issued, attached to the exact `details` object it returned.
 * The private fields are the brand and survive `Object.freeze`; copies, JSON and
 * structured clones lose the record. An enclosing invocation that returns the
 * `details` of one it nested replaces the record. The same object returned by an
 * unrelated invocation (an earlier or concurrent one, same call id or not) is
 * ambiguous: it is poisoned and names no capture for either.
 */
class ToolArtifactCaptures {
	readonly #toolCallId: string;
	readonly #details: object;
	readonly #scope: ToolCaptureScope;
	readonly #issued: readonly IssuedCapture[];
	#revoked: boolean;

	private constructor(
		toolCallId: string,
		details: object,
		scope: ToolCaptureScope,
		issued: readonly IssuedCapture[],
		revoked: boolean,
	) {
		this.#toolCallId = toolCallId;
		this.#details = details;
		this.#scope = scope;
		this.#issued = issued;
		this.#revoked = revoked;
	}

	static attach(details: object, toolCallId: string, scope: ToolCaptureScope, issued: readonly IssuedCapture[]): void {
		const previous = ownCapturesRecord(details);
		let poisoned = false;
		if (typeof previous === "object" && previous !== null && #revoked in previous) {
			poisoned = previous.#revoked || !scope.encloses(previous.#scope);
			previous.#revoked = true;
		}
		try {
			Object.defineProperty(details, TOOL_CAPTURES, {
				value: new ToolArtifactCaptures(toolCallId, details, scope, issued, poisoned),
				enumerable: false,
				configurable: true,
				writable: false,
			});
		} catch {
			// Frozen or exotic details cannot carry provenance; any earlier record is already revoked.
		}
	}

	static find(details: object, toolCallId: string, artifactId: string): ArtifactCaptureRef | undefined {
		const value = ownCapturesRecord(details);
		if (typeof value !== "object" || value === null || !(#revoked in value)) return undefined;
		// A record copied onto other details names that other object, not these.
		if (value.#revoked || value.#details !== details || value.#toolCallId !== toolCallId) return undefined;
		let found: IssuedCapture | undefined;
		for (const capture of value.#issued) {
			if (capture.ref.artifactId !== artifactId) continue;
			// One numeric id issued by two allocators in one call is ambiguous, even
			// under one owner (an adopted old manager and its relocated successor).
			if (found && found.allocator !== capture.allocator) return undefined;
			found = capture;
		}
		return found?.ref;
	}
}

/**
 * Run one tool invocation in a fresh capture scope so the allocator binds the ids
 * it issues to this invocation, then attach them to the final result's `details`
 * in memory only. The record is a non-enumerable symbol property: it never
 * reaches the model, the journal or a structured clone, so persisted and
 * replayed results carry no provenance. The scope closes when the call settles.
 */
export async function runWithToolArtifactCaptures<T>(toolCallId: string, run: () => Promise<T>): Promise<T> {
	const scope = new ToolCaptureScope(toolCaptureScope.getStore());
	try {
		const result = await toolCaptureScope.run(scope, run);
		const issued = scope.close();
		const details = typeof result === "object" && result !== null && "details" in result ? result.details : undefined;
		if (typeof details === "object" && details !== null)
			ToolArtifactCaptures.attach(details, toolCallId, scope, issued);
		return result;
	} finally {
		scope.close();
	}
}

/**
 * Provenance of `artifactId` when the allocator issued it during the invocation
 * whose wrapper attached its record to these exact `details` under `toolCallId`.
 * Undefined for ids named only by tool output, issued to another invocation
 * (including an earlier one with the same call id), issued with an unknown
 * owner, or carried by persisted/replayed results.
 */
export function issuedToolCapture(
	details: unknown,
	toolCallId: string,
	artifactId: string,
): ArtifactCaptureRef | undefined {
	if (typeof details !== "object" || details === null) return undefined;
	const ref = ToolArtifactCaptures.find(details, toolCallId, artifactId);
	return ref ? { artifactId: ref.artifactId, ownerSessionId: ref.ownerSessionId } : undefined;
}

/**
 * Durable namespace record the allocator writes before it issues its first id in
 * a directory: ids at or above `ownedFrom` were issued under `ownerSessionId`.
 * A fork's copied captures, a legacy directory and a seance source all sit below
 * the boundary (or under another owner) and stay unattributed.
 */
export const ARTIFACT_OWNERSHIP_RECORD = ".artifact-owner.json";
const OWNERSHIP_RECORD_MAX_BYTES = 4096;

export interface ArtifactOwnershipRecord {
	ownerSessionId: string;
	ownedFrom: number;
}

/** The record in `dir`, or undefined when it is missing, not a regular file, oversized or malformed. */
export async function readArtifactOwnershipRecord(dir: string): Promise<ArtifactOwnershipRecord | undefined> {
	let handle: fs.FileHandle | undefined;
	let text = "";
	try {
		// One handle: no symlink, no FIFO wait, and type and size checked on what was opened.
		handle = await fs.open(
			path.join(dir, ARTIFACT_OWNERSHIP_RECORD),
			constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
		);
		const stat = await handle.stat();
		if (!stat.isFile() || stat.size > OWNERSHIP_RECORD_MAX_BYTES) return undefined;
		const buffer = Buffer.alloc(stat.size);
		const { bytesRead } = await handle.read(buffer, 0, stat.size, 0);
		text = buffer.subarray(0, bytesRead).toString("utf8");
	} catch {
		return undefined;
	} finally {
		await handle?.close().catch(() => undefined);
	}
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (typeof value !== "object" || value === null) return undefined;
	if (!("version" in value) || value.version !== 1) return undefined;
	if (!("ownerSessionId" in value) || typeof value.ownerSessionId !== "string" || !value.ownerSessionId)
		return undefined;
	if (!("ownedFrom" in value) || typeof value.ownedFrom !== "number") return undefined;
	if (!Number.isSafeInteger(value.ownedFrom) || value.ownedFrom < 0) return undefined;
	return { ownerSessionId: value.ownerSessionId, ownedFrom: value.ownedFrom };
}

/** Publish `dir`'s record atomically; ids below `ownedFrom` stay unattributed. */
export async function writeArtifactOwnershipRecord(
	dir: string,
	ownerSessionId: string,
	ownedFrom: number,
): Promise<void> {
	await writeArtifact(
		path.join(dir, ARTIFACT_OWNERSHIP_RECORD),
		JSON.stringify({ version: 1, ownerSessionId, ownedFrom }),
	);
}

const MANAGED_ARTIFACT_ID = /^(0|[1-9][0-9]*)$/;

/**
 * Sanitize a tool name for safe use as the middle segment of the artifact
 * filename (`${id}.${toolType}.log`). Built-in tool names are fixed, but MCP,
 * extension, and RPC-host tool names are arbitrary and may contain path
 * separators (`/`, `\`) or traversal sequences (`..`) that would otherwise let
 * a spilled artifact escape the artifacts directory. Collapse everything
 * outside `[A-Za-z0-9_-]` to `_`, and cap the length so an arbitrarily long
 * name cannot overflow the filesystem's filename limit (ENAMETOOLONG). Fall
 * back to `tool` when nothing survives.
 */
function sanitizeToolType(toolType: string): string {
	const sanitized = toolType
		.replace(/[^A-Za-z0-9_-]+/g, "_")
		.slice(0, 64)
		.replace(/^_+|_+$/g, "");
	return sanitized.length > 0 ? sanitized : "tool";
}

/**
 * Persist an artifact only when the filesystem confirms the complete payload is
 * readable, then swap it into place atomically.
 *
 * Content is staged to a temporary sibling and verified (byte count, on-disk
 * size, readability) before an atomic `rename` publishes it. `agent://<id>`
 * discovers `${id}.md` by scanning the artifacts directory rather than reading
 * `result.outputPath`, so a direct in-place write that fell short would leave a
 * truncated file resolvable as incomplete output and a failed follow-up write
 * would destroy the prior valid artifact. Staging keeps both hazards out: on
 * any failure the temp file is removed and the existing artifact at `path` is
 * untouched.
 *
 * Returns the verified UTF-8 byte count.
 */
export async function writeArtifact(path: string, content: string): Promise<number> {
	const expectedBytes = Buffer.byteLength(content);
	const tempPath = `${path}.tmp-${crypto.randomUUID()}`;
	try {
		const writtenBytes = await Bun.write(tempPath, content);
		if (writtenBytes !== expectedBytes) {
			throw new Error(`Artifact write incomplete: wrote ${writtenBytes} of ${expectedBytes} bytes`);
		}
		const file = Bun.file(tempPath);
		if (file.size !== expectedBytes) {
			throw new Error(`Artifact size mismatch: found ${file.size} of ${expectedBytes} bytes`);
		}
		await file.slice(0, Math.min(expectedBytes, 1)).arrayBuffer();
		await replaceFileAtomically(tempPath, path);
	} catch (error) {
		// Best-effort cleanup: the write or publication error is the one to report.
		await fs.rm(tempPath, { force: true }).catch(cleanupError => {
			logger.warn("Failed to remove staged artifact", { tempPath, error: toError(cleanupError).message });
		});
		throw error;
	}
	return expectedBytes;
}

/** Persist captured text through the owning session's allocator. Never publish an
 * artifact id until the atomic writer has confirmed the complete UTF-8 payload. */
export async function saveAllocatedArtifact(
	allocate: ((toolType: string) => Promise<{ id?: string; path?: string } | undefined>) | undefined,
	toolType: string,
	content: string,
): Promise<string> {
	const artifact = await allocate?.(toolType);
	if (!artifact?.id || !artifact.path) throw new Error("Session artifact storage unavailable");
	await writeArtifact(artifact.path, content);
	return artifact.id;
}

/**
 * Artifact surface shared by a session and the subagents that adopt its
 * manager. {@link ArtifactManager} implements it on the owning thread; a
 * subagent worker holds a remote implementation whose ids come from the owner
 * (`thread/services/runtime-remote.ts`), so ids stay unique across the tree.
 */
export interface ArtifactManagerApi {
	/** Artifact directory path; may not exist until the first artifact is saved. */
	readonly dir: string;
	/** Allocate the next artifact id. */
	allocateId(): number;
	/** Allocate a new artifact path and id without writing content. */
	allocatePath(toolType: string): Promise<{ id: string; path: string }>;
	/** Save `content` as a new artifact; returns its id. */
	save(content: string, toolType: string): Promise<string>;
	exists(id: string): Promise<boolean>;
	/** Every artifact file name in the directory; empty when it does not exist. */
	listFiles(): Promise<string[]>;
	/** Full path of an artifact file, or null when it does not exist. */
	getPath(id: string): Promise<string | null>;
	/** Canonical owner session id of a managed artifact id, if attributable. */
	ownerOf?(id: string): Promise<string | undefined>;
}

/**
 * Manages artifact storage for a session.
 *
 * Artifacts are stored with sequential IDs in the session's artifact directory.
 * The directory is created lazily on first write.
 *
 * Subagents do not own their own `ArtifactManager`. The parent's instance is
 * adopted via `SessionManager.adoptArtifactManager`, so the whole parent +
 * subagent tree shares one ID space and one directory, and every id it issues
 * names the parent as owner.
 */
export class ArtifactManager implements ArtifactManagerApi {
	#nextId = 0;
	readonly #dir: string;
	#dirCreated = false;
	#initPromise: Promise<void> | null = null;
	readonly #ready: Promise<void> | undefined;
	readonly #reservedIdsDir: string | undefined;
	readonly #ownerSessionId: string | undefined;
	/** Ids this instance issued in this process; they stay attributed even if the durable record could not be written. */
	readonly #issued = new Set<string>();
	/** This instance's own claim; `ownedFrom` is undefined when its record could not be written. */
	#claim: { ownedFrom: number | undefined } | undefined;

	/**
	 * @param dir Directory that will hold artifact files. Created lazily on first save.
	 * @param ready Settles once `dir` is seeded (a session move copying the previous
	 *   session's artifacts in the background). Id scans and lookups wait for it,
	 *   so new ids never collide with copied ones. Must not reject.
	 * @param reservedIdsDir Read-only directory whose ids stay reserved: a seance
	 *   fork allocates past its source's ids so `artifact://<n>` from the inherited
	 *   transcript keeps naming the source artifact.
	 * @param ownerSessionId Origin owner of this namespace: the session whose
	 *   journal created it. Omitted, ids are still issued but carry no provenance.
	 */
	constructor(dir: string, ready?: Promise<void>, reservedIdsDir?: string, ownerSessionId?: string) {
		this.#dir = dir;
		this.#ready = ready;
		this.#reservedIdsDir = reservedIdsDir;
		this.#ownerSessionId = ownerSessionId ? ownerSessionId : undefined;
	}

	/** Origin owner every id this instance issues is attributed to; undefined when unknown. */
	get ownerSessionId(): string | undefined {
		return this.#ownerSessionId;
	}

	/**
	 * Artifact directory path.
	 * Directory may not exist until first artifact is saved.
	 */
	get dir(): string {
		return this.#dir;
	}

	async #ensureDir(): Promise<void> {
		await this.#ready;
		if (!this.#dirCreated) {
			await fs.mkdir(this.#dir, { recursive: true });
			this.#dirCreated = true;
		}
		// Memoize the first-use scan so it runs exactly once. Concurrent callers
		// share the in-flight promise instead of each re-seeding #nextId across
		// the readdir yield in #scanExistingIds (which would hand duplicate ids).
		this.#initPromise ??= this.#scanExistingIds();
		await this.#initPromise;
	}

	/**
	 * Scan existing artifact files to find the next available ID.
	 * This ensures we don't overwrite artifacts when resuming a session.
	 */
	async #scanExistingIds(): Promise<void> {
		const files = await this.listFiles();
		if (this.#reservedIdsDir) {
			try {
				files.push(...(await fs.readdir(this.#reservedIdsDir)));
			} catch {
				// A missing source artifacts dir reserves nothing.
			}
		}
		let maxId = -1;
		for (const file of files) {
			// Files are named: {id}.{toolType}.log
			const match = file.match(/^(\d+)\..*\.log$/);
			if (match) {
				const id = parseInt(match[1], 10);
				if (id > maxId) maxId = id;
			}
		}
		this.#nextId = maxId + 1;
		if (this.#ownerSessionId) await this.#claimNamespace(this.#ownerSessionId);
	}

	/**
	 * Record, before the first id is issued, that ids from here on belong to `owner`.
	 * A matching record keeps its boundary and ids are never issued below it; a
	 * missing, foreign (copied by a fork) or unreadable one is replaced at the
	 * current next id, so everything already in the directory stays unattributed.
	 * A failed write leaves only the in-process record.
	 */
	async #claimNamespace(owner: string): Promise<void> {
		const existing = await readArtifactOwnershipRecord(this.#dir);
		if (existing?.ownerSessionId === owner) {
			this.#nextId = Math.max(this.#nextId, existing.ownedFrom);
			this.#claim = { ownedFrom: existing.ownedFrom };
			return;
		}
		const ownedFrom = this.#nextId;
		try {
			await writeArtifactOwnershipRecord(this.#dir, owner, ownedFrom);
			this.#claim = { ownedFrom };
		} catch (error) {
			this.#claim = { ownedFrom: undefined };
			logger.warn("Failed to record artifact namespace owner", { dir: this.#dir, error: toError(error).message });
		}
	}

	/**
	 * Atomically allocate next artifact ID.
	 * IDs are sequential within the session.
	 */
	allocateId(): number {
		return this.#nextId++;
	}

	/**
	 * Allocate a new artifact path and ID without writing content.
	 *
	 * @param toolType Tool name for file extension (e.g., "bash", "read")
	 */
	async allocatePath(toolType: string): Promise<{ id: string; path: string }> {
		await this.#ensureDir();
		const id = String(this.allocateId());
		const filename = `${id}.${sanitizeToolType(toolType)}.log`;
		if (this.#ownerSessionId) {
			const ref: ArtifactCaptureRef = Object.freeze({ artifactId: id, ownerSessionId: this.#ownerSessionId });
			this.#issued.add(id);
			toolCaptureScope.getStore()?.record({ ref, allocator: this });
		}
		return { id, path: path.join(this.#dir, filename) };
	}

	/**
	 * Canonical owner of a managed id in this namespace: the owner when this
	 * instance issued it, or when the id is at or above the boundary of this
	 * instance's claim or, before it claims, of the durable record for that same
	 * owner (read anew each time, never cached). Undefined for a fork's copied
	 * capture, a legacy directory, a seance source id, a foreign record or an
	 * unknown owner. Never a guess from the caller's session.
	 */
	async ownerOf(id: string): Promise<string | undefined> {
		const owner = this.#ownerSessionId;
		if (!owner || !MANAGED_ARTIFACT_ID.test(id) || !Number.isSafeInteger(Number(id))) return undefined;
		if (this.#issued.has(id)) return owner;
		let ownedFrom = this.#claim?.ownedFrom;
		if (!this.#claim) {
			await this.#ready;
			const record = await readArtifactOwnershipRecord(this.#dir);
			ownedFrom = record?.ownerSessionId === owner ? record.ownedFrom : undefined;
		}
		return ownedFrom !== undefined && Number(id) >= ownedFrom ? owner : undefined;
	}

	/**
	 * Save content as an artifact and return the artifact ID.
	 *
	 * @param content Full content to save
	 * @param toolType Tool name for file extension (e.g., "bash", "read")
	 * @returns Artifact ID (numeric string)
	 */
	async save(content: string, toolType: string): Promise<string> {
		const { id, path } = await this.allocatePath(toolType);
		await writeArtifact(path, content);
		return id;
	}

	/**
	 * Check if an artifact exists.
	 * @param id Artifact ID (numeric string)
	 */
	async exists(id: string): Promise<boolean> {
		const files = await this.listFiles();
		return files.some(f => f.startsWith(`${id}.`));
	}

	/**
	 * List all artifact files in the directory.
	 * Returns empty array if directory doesn't exist.
	 */
	async listFiles(): Promise<string[]> {
		await this.#ready;
		try {
			return await fs.readdir(this.#dir);
		} catch {
			return [];
		}
	}

	/**
	 * Get the full path to an artifact file.
	 * Returns null if artifact doesn't exist.
	 *
	 * @param id Artifact ID (numeric string)
	 */
	async getPath(id: string): Promise<string | null> {
		const files = await this.listFiles();
		const match = files.find(f => f.startsWith(`${id}.`));
		return match ? path.join(this.#dir, match) : null;
	}
}
