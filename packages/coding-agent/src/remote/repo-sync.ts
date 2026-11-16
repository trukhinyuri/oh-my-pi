import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent, ptree } from "@oh-my-pi/pi-utils";
import type { ScopeLike } from "../config/registry";
import { buildRemoteCommand, ensureConnection, type SSHConnectionTarget } from "../ssh/connection-manager";
import { captureBaseline, ISOLATION_BASELINE_MAX_CONTENT_BYTES, type WorktreeBaseline } from "../task/worktree";
import { quotePosixArgument } from "../utils/shell-quote";
import { INLINE_PATCH_MAX_BYTES, type RemoteBaselinePayload } from "./run-spec";
import { cfgRemoteRepos } from "./settings";

const LOCKFILE_CANDIDATES = [
	"bun.lock",
	"bun.lockb",
	"package-lock.json",
	"pnpm-lock.yaml",
	"yarn.lock",
	"Cargo.lock",
	"uv.lock",
	"poetry.lock",
	"go.sum",
] as const;

const DEFAULT_SYNC_TIMEOUT_MS = 120_000;

export interface CapturedRepoBaseline {
	repoKey: string;
	repoRoot: string;
	headCommit: string;
	baseline: WorktreeBaseline;
	baselinePayload: RemoteBaselinePayload;
	baselinePatch: string;
	baselinePatchSha: string;
	lockfileHash?: string;
}

export interface SyncedRemoteRepo {
	repoKey: string;
	baseRef: string;
	baseSha: string;
	remoteMirrorDir: string;
	baselinePayload?: RemoteBaselinePayload;
	baselinePatch?: string;
	baselinePatchPath?: string;
	baselinePatchSha: string;
	setupCommands?: string[];
	lockfileHash?: string;
	shipMs: number;
}

/** Deterministic SHA-256 hex digest of a string or byte buffer. */
export function sha256Hex(input: string | Uint8Array): string {
	return new Bun.CryptoHasher("sha256").update(input).digest("hex");
}

/** Compute the canonical remote mirror key for a local `repoRoot`. */
export function computeRepoKey(repoRoot: string): string {
	return sha256Hex(path.resolve(repoRoot));
}

/**
 * Compute a SHA-256 hash across any standard lockfiles present in `repoRoot`.
 * Returns `undefined` when the repository has no recognized lockfile.
 */
export async function computeLockfileHash(repoRoot: string): Promise<string | undefined> {
	const hasher = new Bun.CryptoHasher("sha256");
	let found = false;
	for (const candidate of LOCKFILE_CANDIDATES) {
		const fullPath = path.join(repoRoot, candidate);
		try {
			const bytes = await fs.readFile(fullPath);
			found = true;
			hasher.update(candidate);
			hasher.update("\0");
			hasher.update(bytes);
			hasher.update("\0");
		} catch (error) {
			if (isEnoent(error)) continue;
			throw error;
		}
	}
	return found ? hasher.digest("hex") : undefined;
}

/** Resolve configured `remote.repos` setup commands for `repoRoot` / `repoKey`. */
export function resolveRepoSetupCommands(
	settings: ScopeLike | undefined,
	repoRoot: string,
	repoKey: string,
): string[] | undefined {
	if (!settings) return undefined;
	const repos = cfgRemoteRepos.get(settings);
	const resolvedRoot = path.resolve(repoRoot);
	const baseName = path.basename(resolvedRoot);
	const entry = repos[repoKey] ?? repos[resolvedRoot] ?? repos[baseName] ?? repos["*"];
	if (!entry?.setup || entry.setup.length === 0) return undefined;
	return [...entry.setup];
}

/** Combine staged, unstaged, and untracked patches from `captureBaseline` into one patch string. */
export function formatCombinedBaselinePatch(payload: RemoteBaselinePayload): string {
	const parts = [payload.staged, payload.unstaged, payload.untrackedPatch]
		.map(part => part.trimEnd())
		.filter(part => part.length > 0);
	if (parts.length === 0) return "";
	return `${parts.join("\n")}\n`;
}

/**
 * Capture the local repository baseline for shipping to a remote worker, reusing
 * {@link captureBaseline} from `task/worktree.ts` (never reading or shipping `node_modules`).
 */
export async function captureRemoteBaseline(
	repoRoot: string,
	budgetBytes: number = ISOLATION_BASELINE_MAX_CONTENT_BYTES,
): Promise<CapturedRepoBaseline> {
	const resolvedRoot = path.resolve(repoRoot);
	const repoKey = computeRepoKey(resolvedRoot);
	const [baseline, lockfileHash] = await Promise.all([
		captureBaseline(resolvedRoot, budgetBytes),
		computeLockfileHash(resolvedRoot),
	]);
	const baselinePayload: RemoteBaselinePayload = {
		staged: baseline.root.staged,
		unstaged: baseline.root.unstaged,
		untrackedPatch: baseline.root.untrackedPatch,
	};
	const baselinePatch = formatCombinedBaselinePatch(baselinePayload);
	const baselinePatchSha = sha256Hex(baselinePatch);
	return {
		repoKey,
		repoRoot: resolvedRoot,
		headCommit: baseline.root.headCommit,
		baseline,
		baselinePayload,
		baselinePatch,
		baselinePatchSha,
		...(lockfileHash ? { lockfileHash } : {}),
	};
}

/**
 * Return a safe POSIX shell expression for the remote work root directory:
 * - When `customWorkRoot` (or `process.env.OMP_REMOTE_WORK_DIR`) is non-empty, returns it
 *   single-quoted via {@link quotePosixArgument} so `$`, `"`, `` ` ``, `\`, and spaces are never expanded.
 * - Otherwise returns `"$HOME/.omp/remote-work"` so `$HOME` expands on the remote host.
 */
export function quoteRemoteWorkRootExpr(customWorkRoot = process.env.OMP_REMOTE_WORK_DIR?.trim()): string {
	if (customWorkRoot) {
		return quotePosixArgument(customWorkRoot);
	}
	return '"$HOME/.omp/remote-work"';
}

/**
 * Construct a properly bracketed and URI-encoded `ssh://[user@]host/path` URL for `git push`,
 * supporting IPv6 host literals and special characters or spaces in `remoteMirrorDir`.
 */
export function buildRemoteGitPushUrl(target: SSHConnectionTarget, remoteMirrorDir: string): string {
	const rawHost = target.host.trim();
	const unbracketedHost = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
	const hostPart = unbracketedHost.includes(":")
		? `[${unbracketedHost.replace(/%/g, "%25")}]`
		: encodeURIComponent(unbracketedHost);
	const userPart = target.username ? `${encodeURIComponent(target.username)}@` : "";
	const portPart =
		target.port !== undefined && Number.isSafeInteger(target.port) && target.port > 0 ? `:${target.port}` : "";
	const normalizedMirror = remoteMirrorDir.startsWith("/") ? remoteMirrorDir : `/${remoteMirrorDir}`;
	const encodedPath = normalizedMirror
		.split("/")
		.map(segment => encodeURIComponent(segment))
		.join("/");
	return `ssh://${userPart}${hostPart}${portPart}${encodedPath}`;
}

/**
 * Ensure the bare mirror `~/.omp/remote-work/mirrors/<repoKey>.git` exists on `target`
 * and return its absolute path on the remote host.
 */
export async function ensureRemoteMirror(
	target: SSHConnectionTarget,
	repoKey: string,
	opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<string> {
	const safeKey = repoKey.replace(/[^a-zA-Z0-9._-]/g, "");
	const workRootExpr = quoteRemoteWorkRootExpr();
	const script = [
		`work_root=${workRootExpr}`,
		`mirror="$work_root/mirrors/${safeKey}.git"`,
		`mkdir -p -- "$mirror"`,
		`if [ ! -f "$mirror/HEAD" ]; then git init --bare -- "$mirror" >/dev/null 2>&1; fi`,
		`printf 'OMP_MIRROR\\t%s\\n' "$mirror"`,
	].join(" && ");

	await ensureConnection(target);
	const args = await buildRemoteCommand(target, `sh -c ${quotePosixArgument(script)}`);
	using child = ptree.spawn(["ssh", ...args], {
		signal: ptree.combineSignals(opts.signal, opts.timeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS),
	});
	const stdout = new TextDecoder("utf-8").decode(await child.bytes());
	await child.exitedCleanly;
	const line = stdout
		.split("\n")
		.map(l => l.trim())
		.find(l => l.startsWith("OMP_MIRROR\t"));
	if (!line) {
		throw new Error(`Failed to initialize remote git mirror on ${target.name}`);
	}
	return line.slice("OMP_MIRROR\t".length).trim();
}

/**
 * Push `HEAD` of `repoRoot` to `refs/omp/run/<runId>` in the remote bare mirror
 * over the multiplexed SSH master, and upload the baseline patch out-of-band if it
 * exceeds {@link INLINE_PATCH_MAX_BYTES}. Never uses rsync and never ships `node_modules`.
 */
export async function syncRepoToRemote(opts: {
	target: SSHConnectionTarget;
	repoRoot: string;
	runId: string;
	settings?: ScopeLike;
	captured?: CapturedRepoBaseline;
	signal?: AbortSignal;
	timeoutMs?: number;
}): Promise<SyncedRemoteRepo> {
	const startedAt = Date.now();
	const timeoutMs = opts.timeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS;
	const captured = opts.captured ?? (await captureRemoteBaseline(opts.repoRoot));
	const safeRunId = opts.runId.replace(/[^a-zA-Z0-9._-]/g, "_");
	const baseRef = `refs/omp/run/${safeRunId}`;

	const remoteMirrorDir = await ensureRemoteMirror(opts.target, captured.repoKey, {
		signal: opts.signal,
		timeoutMs,
	});

	// Determine whether buildRemoteCommand is operating against fakeSshTransport (`--fixture`)
	// or real OpenSSH, and push `HEAD:refs/omp/run/<id>` accordingly.
	const sshArgs = await buildRemoteCommand(opts.target, `git-receive-pack ${quotePosixArgument(remoteMirrorDir)}`, {
		allowStdin: true,
	});
	if (sshArgs[0] === "--fixture") {
		using pushChild = ptree.spawn(
			["git", "-C", captured.repoRoot, "push", "--force", remoteMirrorDir, `HEAD:${baseRef}`],
			{
				signal: ptree.combineSignals(opts.signal, timeoutMs),
			},
		);
		await pushChild.bytes();
		await pushChild.exitedCleanly;
	} else {
		const sshOptionArgs = sshArgs.slice(0, -2);
		const gitSshCommand = ["ssh", ...sshOptionArgs].map(quotePosixArgument).join(" ");
		const remoteUrl = buildRemoteGitPushUrl(opts.target, remoteMirrorDir);
		using pushChild = ptree.spawn(["git", "-C", captured.repoRoot, "push", "--force", remoteUrl, `HEAD:${baseRef}`], {
			env: { ...process.env, GIT_SSH_COMMAND: gitSshCommand },
			signal: ptree.combineSignals(opts.signal, timeoutMs),
		});
		await pushChild.bytes();
		await pushChild.exitedCleanly;
	}

	const safeRepoKey = captured.repoKey.replace(/[^a-zA-Z0-9._-]/g, "");
	let baselinePatch: string | undefined = captured.baselinePatch;
	let baselinePayload: RemoteBaselinePayload | undefined = captured.baselinePayload;
	let baselinePatchPath: string | undefined;
	const patchBytes = Buffer.byteLength(captured.baselinePatch, "utf-8");

	if (patchBytes > INLINE_PATCH_MAX_BYTES) {
		baselinePatch = undefined;
		baselinePayload = undefined;
		const workRootExpr = quoteRemoteWorkRootExpr();
		const patchFileName = `${safeRepoKey}-${safeRunId}.baseline.patch`;
		const uploadScript = [
			`work_root=${workRootExpr}`,
			`stage_dir="$work_root/staging"`,
			`patch_file="$stage_dir/${patchFileName}"`,
			`mkdir -p -m 700 -- "$stage_dir"`,
			`umask 077`,
			`cat > "$patch_file"`,
			`printf '%s' "$patch_file"`,
		].join(" && ");
		const uploadArgs = await buildRemoteCommand(opts.target, `sh -c ${quotePosixArgument(uploadScript)}`, {
			allowStdin: true,
		});
		using uploadChild = ptree.spawn(["ssh", ...uploadArgs], {
			stdin: "pipe",
			signal: ptree.combineSignals(opts.signal, timeoutMs),
		});
		if (uploadChild.stdin) {
			uploadChild.stdin.write(captured.baselinePatch);
			await uploadChild.stdin.end();
		}
		baselinePatchPath = (await uploadChild.text()).trim();
		await uploadChild.exitedCleanly;
	}

	const setupCommands = resolveRepoSetupCommands(opts.settings, captured.repoRoot, captured.repoKey);

	return {
		repoKey: captured.repoKey,
		baseRef,
		baseSha: captured.headCommit,
		remoteMirrorDir,
		...(baselinePayload !== undefined ? { baselinePayload } : {}),
		...(baselinePatch !== undefined ? { baselinePatch } : {}),
		...(baselinePatchPath !== undefined ? { baselinePatchPath } : {}),
		baselinePatchSha: captured.baselinePatchSha,
		...(setupCommands ? { setupCommands } : {}),
		...(captured.lockfileHash ? { lockfileHash: captured.lockfileHash } : {}),
		shipMs: Math.max(0, Date.now() - startedAt),
	};
}

/**
 * Execute per-repo dependency setup commands in `worktreeDir` on the worker,
 * caching the result under `<remoteWorkRoot>/deps/<repoKey>/<lockfileHash>`.
 */
export async function ensureRemoteDepsCache(opts: {
	worktreeDir: string;
	repoKey: string;
	lockfileHash?: string;
	setupCommands?: readonly string[];
	remoteWorkRoot?: string;
	signal?: AbortSignal;
}): Promise<{ cacheHit: boolean; setupMs: number }> {
	const commands = opts.setupCommands ?? [];
	if (commands.length === 0) return { cacheHit: true, setupMs: 0 };

	const startedAt = Date.now();
	const home = process.env.HOME || "/tmp";
	const workRoot =
		opts.remoteWorkRoot ?? process.env.OMP_REMOTE_WORK_DIR?.trim() ?? path.join(home, ".omp", "remote-work");
	const safeRepoKey = opts.repoKey.replace(/[^a-zA-Z0-9._-]/g, "");
	const rawHashKey = opts.lockfileHash ?? sha256Hex(commands.join("\n"));
	const hashKey = rawHashKey.replace(/[^a-zA-Z0-9._-]/g, "");
	const cacheDir = path.join(workRoot, "deps", safeRepoKey, hashKey);
	const markerPath = path.join(cacheDir, ".ready");
	const cachedNodeModules = path.join(cacheDir, "node_modules");
	const worktreeNodeModules = path.join(opts.worktreeDir, "node_modules");

	try {
		await fs.access(markerPath);
		try {
			await fs.access(cachedNodeModules);
			try {
				await fs.lstat(worktreeNodeModules);
			} catch (err) {
				if (isEnoent(err)) {
					await fs.symlink(cachedNodeModules, worktreeNodeModules, "dir");
				}
			}
		} catch {
			// Setup hook did not produce node_modules; marker alone confirms completion.
		}
		return { cacheHit: true, setupMs: Math.max(0, Date.now() - startedAt) };
	} catch {
		// Cache miss: run setup commands below.
	}

	await fs.mkdir(cacheDir, { recursive: true });
	for (const cmd of commands) {
		using child = ptree.spawn(["sh", "-c", cmd], {
			cwd: opts.worktreeDir,
			signal: opts.signal,
		});
		await child.bytes();
		await child.exitedCleanly;
	}

	// If the setup command created a real `node_modules` directory in the worktree,
	// move it into the cache dir and symlink it back so subsequent runs reuse it.
	try {
		const stat = await fs.lstat(worktreeNodeModules);
		if (stat.isDirectory() && !stat.isSymbolicLink()) {
			await fs.rm(cachedNodeModules, { recursive: true, force: true });
			await fs.rename(worktreeNodeModules, cachedNodeModules);
			await fs.symlink(cachedNodeModules, worktreeNodeModules, "dir");
		}
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}

	await Bun.write(markerPath, `${new Date().toISOString()}\n`);
	return { cacheHit: false, setupMs: Math.max(0, Date.now() - startedAt) };
}
