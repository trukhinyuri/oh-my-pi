/**
 * Public ACP transport for bytes already stored as a session artifact.
 *
 * The path is only what `SessionManager.getArtifactPath` reports for the
 * explicitly loaded session. A miss is not a license to scan another session,
 * a seance source, or a path the client supplied. Ownership is separate: it is
 * the allocator's canonical owner of that id (`getArtifactOwnerSessionId`),
 * which is the adopted parent for a subagent and unknown for a fork's copied,
 * a seance source or a legacy capture. Unknown is never filled in with the
 * loaded session. The response is a bounded base64 page of those stored
 * bytes. It is not a claim that the capture is the exhaustive source:
 * head/tail samples stay samples.
 */
import { type BigIntStats, constants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";

export const ACP_ARTIFACT_READ_METHOD = "_omp/artifacts/read";
export const ARTIFACT_READ_DEFAULT_MAX_BYTES = 32_768;
export const ARTIFACT_READ_MAX_BYTES = 1_048_576;

const MANAGED_ARTIFACT_ID = /^(0|[1-9][0-9]*)$/;
const MANAGED_ARTIFACT_NAME = /^([0-9]+)\.[A-Za-z0-9_-]+\.log$/;

export interface ArtifactReadOwner {
	getSessionId(): string;
	getSessionFile(): string | null | undefined;
	getArtifactsDir(): string | null;
	getArtifactPath(id: string): Promise<string | null>;
	/** Allocator owner of this id in the loaded namespace; null when it cannot be attributed. */
	getArtifactOwnerSessionId(id: string): Promise<string | null>;
}

export interface ArtifactReadRequest {
	sessionId: string;
	artifactId: string;
	offset?: number;
	maxBytes?: number;
	ifVersion?: string;
	ifOwnerSessionId?: string;
}

export type ArtifactReadPage = {
	sessionId: string;
	/** Canonical allocator owner of the stored capture; null when unknown (legacy, copied by a fork, seance source). */
	ownerSessionId: string | null;
	artifactId: string;
	encoding: "base64";
	data: string;
	offset: number;
	nextOffset: number;
	totalBytes: number;
	eof: boolean;
	version: string;
};

export interface ArtifactReadHooks {
	/** Test seam: runs after the file is open and version-checked, before bytes are copied. */
	beforeBytes?: () => Promise<void>;
	/** Test seam: runs after the pre-open type check, before open. */
	beforeOpen?: () => Promise<void>;
}

interface OwnerIdentity {
	sessionId: string;
	sessionFile: string;
}

interface FileIdentity {
	dev: bigint;
	ino: bigint;
	size: bigint;
	mtimeNs: bigint;
	ctimeNs: bigint;
}

const ARTIFACT_READ_ERRORS: Record<string, true> = {
	"sessionId is required.": true,
	"artifactId must be a numeric managed id.": true,
	"offset must be a non-negative safe integer.": true,
	"ifVersion must be a version token.": true,
	"Session is not loaded.": true,
	"Source session changed during artifact read.": true,
	"ifOwnerSessionId must be a session id.": true,
	"Artifact owner session conflict.": true,
	"Artifact ownership changed during read.": true,
	"Artifact ownership cannot be established for this session.": true,
	"Artifact not found for this session.": true,
	"Artifact is not a regular file owned by this session.": true,
	"Artifact version conflict.": true,
	"Artifact is too large to page safely.": true,
	"offset is past the end of the artifact.": true,
	"Artifact changed during read.": true,
	"Artifact file is missing.": true,
	"Artifact file could not be read.": true,
};

function isArtifactReadError(error: unknown): boolean {
	return (
		error instanceof Error &&
		(ARTIFACT_READ_ERRORS[error.message] === true ||
			error.message.startsWith("maxBytes must be an integer from 1 to "))
	);
}

function fail(message: string): never {
	throw new Error(message);
}

function ownerIdentity(owner: ArtifactReadOwner): OwnerIdentity {
	const sessionId = owner.getSessionId();
	const sessionFile = owner.getSessionFile();
	if (!sessionId || !sessionFile) {
		fail("Session is not loaded.");
	}
	return { sessionId, sessionFile };
}

function assertSameOwner(before: OwnerIdentity, owner: ArtifactReadOwner): void {
	const current = ownerIdentity(owner);
	if (current.sessionId !== before.sessionId || current.sessionFile !== before.sessionFile) {
		fail("Source session changed during artifact read.");
	}
}

/** The allocator's owner, or null. A failing lookup is an unknown owner, never the loaded session. */
async function ownerOf(owner: ArtifactReadOwner, artifactId: string): Promise<string | null> {
	try {
		const value = await owner.getArtifactOwnerSessionId(artifactId);
		return typeof value === "string" && value.length > 0 ? value : null;
	} catch {
		return null;
	}
}

/**
 * The namespace directory as it stands before its ownership record is read: a
 * real directory, not a symlink. Undefined when it does not exist yet; nothing
 * can be attributed or found there.
 */
async function namespaceDirectory(artifactsDir: string): Promise<BigIntStats | undefined> {
	try {
		const stat = await fs.lstat(artifactsDir, { bigint: true });
		if (!stat.isDirectory()) fail("Artifact ownership cannot be established for this session.");
		return stat;
	} catch (error) {
		if (isArtifactReadError(error)) throw error;
		if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return undefined;
		return fail("Artifact file could not be read.");
	}
}

export function parseManagedArtifactId(value: unknown): string {
	if (typeof value !== "string" || !MANAGED_ARTIFACT_ID.test(value) || !Number.isSafeInteger(Number(value))) {
		fail("artifactId must be a numeric managed id.");
	}
	return value;
}

function parseOffset(value: unknown): number {
	if (value === undefined) return 0;
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
		fail("offset must be a non-negative safe integer.");
	}
	return value;
}

function parseMaxBytes(value: unknown): number {
	if (value === undefined) return ARTIFACT_READ_DEFAULT_MAX_BYTES;
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > ARTIFACT_READ_MAX_BYTES) {
		fail(`maxBytes must be an integer from 1 to ${ARTIFACT_READ_MAX_BYTES}.`);
	}
	return value;
}

function artifactVersion(stat: FileIdentity): string {
	return `v1:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function sameIdentity(left: FileIdentity, right: FileIdentity): boolean {
	return (
		left.dev === right.dev &&
		left.ino === right.ino &&
		left.size === right.size &&
		left.mtimeNs === right.mtimeNs &&
		left.ctimeNs === right.ctimeNs
	);
}

function identityOf(stat: {
	dev: bigint;
	ino: bigint;
	size: bigint;
	mtimeNs: bigint;
	ctimeNs: bigint;
	isFile(): boolean;
	isSymbolicLink(): boolean;
}): FileIdentity {
	if (stat.isSymbolicLink() || !stat.isFile()) {
		fail("Artifact is not a regular file owned by this session.");
	}
	return {
		dev: stat.dev,
		ino: stat.ino,
		size: stat.size,
		mtimeNs: stat.mtimeNs,
		ctimeNs: stat.ctimeNs,
	};
}

/**
 * `ArtifactManager.getPath` matches `${id}.`, so id `1` does not select
 * `10.….log`. A custom or stale lookup can still return another name. That
 * mismatch is a refusal: scanning the directory for a better name would be a
 * second lookup.
 */
function assertCanonicalChild(artifactsDir: string, artifactId: string, artifactPath: string): string {
	if (
		artifactPath.includes("\0") ||
		path.isAbsolute(artifactId) ||
		artifactId.includes("/") ||
		artifactId.includes("\\")
	) {
		fail("artifactId must be a numeric managed id.");
	}
	const dir = path.resolve(artifactsDir);
	const resolved = path.resolve(artifactPath);
	const name = path.basename(resolved);
	const match = MANAGED_ARTIFACT_NAME.exec(name);
	if (path.dirname(resolved) !== dir || !match || match[1] !== artifactId) {
		fail("Artifact ownership cannot be established for this session.");
	}
	return resolved;
}

async function readBounded(handle: fs.FileHandle, offset: number, length: number): Promise<Buffer> {
	const buffer = Buffer.allocUnsafe(length);
	let filled = 0;
	while (filled < length) {
		const { bytesRead } = await handle.read(buffer, filled, length - filled, offset + filled);
		if (bytesRead === 0) break;
		filled += bytesRead;
	}
	return buffer.subarray(0, filled);
}

export async function readOwnedSessionArtifact(
	owner: ArtifactReadOwner,
	request: ArtifactReadRequest,
	hooks?: ArtifactReadHooks,
): Promise<ArtifactReadPage> {
	if (typeof request.sessionId !== "string" || request.sessionId.length === 0) {
		fail("sessionId is required.");
	}
	const artifactId = parseManagedArtifactId(request.artifactId);
	const offset = parseOffset(request.offset);
	const maxBytes = parseMaxBytes(request.maxBytes);
	if (request.ifVersion !== undefined && (typeof request.ifVersion !== "string" || request.ifVersion.length === 0)) {
		fail("ifVersion must be a version token.");
	}

	const before = ownerIdentity(owner);
	if (request.ifOwnerSessionId !== undefined) {
		if (typeof request.ifOwnerSessionId !== "string" || request.ifOwnerSessionId.length === 0) {
			fail("ifOwnerSessionId must be a session id.");
		}
	}
	const artifactsDir = owner.getArtifactsDir();
	if (!artifactsDir) {
		fail("Artifact ownership cannot be established for this session.");
	}
	// Resolved before the capture is opened, and only inside a real directory: a
	// pinned card whose owner differs or is unknown fails without reading bytes.
	const initialDir = await namespaceDirectory(artifactsDir);
	const allocatedOwner = initialDir ? await ownerOf(owner, artifactId) : null;
	assertSameOwner(before, owner);
	if (request.ifOwnerSessionId !== undefined) {
		if (allocatedOwner === null) fail("Artifact ownership cannot be established for this session.");
		if (allocatedOwner !== request.ifOwnerSessionId) fail("Artifact owner session conflict.");
	}

	let handle: fs.FileHandle | undefined;
	try {
		const artifactPath = await owner.getArtifactPath(artifactId);
		assertSameOwner(before, owner);
		if (!artifactPath) {
			fail("Artifact not found for this session.");
		}
		const canonical = assertCanonicalChild(artifactsDir, artifactId, artifactPath);
		const dirStat = await fs.lstat(artifactsDir, { bigint: true });
		if (!dirStat.isDirectory()) {
			fail("Artifact ownership cannot be established for this session.");
		}
		if (initialDir && (initialDir.dev !== dirStat.dev || initialDir.ino !== dirStat.ino)) {
			fail("Artifact ownership changed during read.");
		}
		const linkStat = await fs.lstat(canonical);
		if (linkStat.isSymbolicLink() || !linkStat.isFile()) {
			fail("Artifact is not a regular file owned by this session.");
		}
		await hooks?.beforeOpen?.();
		// O_NONBLOCK is a no-op for a regular file. It stops a file→FIFO swap
		// between lstat and open from blocking this thread until a writer appears.
		handle = await fs.open(canonical, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		const opened = identityOf(await handle.stat({ bigint: true }));
		const version = artifactVersion(opened);
		if (request.ifVersion !== undefined && request.ifVersion !== version) {
			fail("Artifact version conflict.");
		}
		if (!Number.isSafeInteger(Number(opened.size))) {
			fail("Artifact is too large to page safely.");
		}
		const totalBytes = Number(opened.size);
		if (offset > totalBytes) {
			fail("offset is past the end of the artifact.");
		}
		const want = Math.min(maxBytes, totalBytes - offset);
		await hooks?.beforeBytes?.();
		assertSameOwner(before, owner);
		const bytes = want === 0 ? Buffer.alloc(0) : await readBounded(handle, offset, want);
		const after = identityOf(await handle.stat({ bigint: true }));
		if (!sameIdentity(opened, after)) {
			fail("Artifact changed during read.");
		}
		const linked = await fs.lstat(canonical, { bigint: true });
		if (linked.isSymbolicLink() || !linked.isFile() || !sameIdentity(opened, identityOf(linked))) {
			fail("Artifact changed during read.");
		}
		const finalDir = await fs.lstat(artifactsDir, { bigint: true });
		if (!finalDir.isDirectory() || finalDir.dev !== dirStat.dev || finalDir.ino !== dirStat.ino) {
			fail("Artifact ownership changed during read.");
		}
		assertSameOwner(before, owner);
		if ((await ownerOf(owner, artifactId)) !== allocatedOwner || owner.getArtifactsDir() !== artifactsDir) {
			fail("Artifact ownership changed during read.");
		}
		assertSameOwner(before, owner);
		const nextOffset = offset + bytes.length;
		return {
			sessionId: request.sessionId,
			ownerSessionId: allocatedOwner,
			artifactId,
			encoding: "base64",
			data: bytes.toString("base64"),
			offset,
			nextOffset,
			totalBytes,
			eof: nextOffset === totalBytes,
			version,
		};
	} catch (error) {
		if (isArtifactReadError(error)) throw error;
		const fsError =
			typeof error === "object" && error !== null
				? (error as { code?: unknown; syscall?: unknown; path?: unknown })
				: null;
		if (!fsError || (fsError.code === undefined && fsError.syscall === undefined && fsError.path === undefined)) {
			throw error;
		}
		const code = typeof fsError.code === "string" ? fsError.code : "";
		if (code === "ENOENT") fail("Artifact file is missing.");
		if (code === "ELOOP" || code === "EPERM" || code === "EINVAL" || code === "ENOTDIR" || code === "ENXIO") {
			fail("Artifact is not a regular file owned by this session.");
		}
		return fail("Artifact file could not be read.");
	} finally {
		await handle?.close();
	}
}
