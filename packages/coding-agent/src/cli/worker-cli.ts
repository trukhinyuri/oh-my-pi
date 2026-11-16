import { Database } from "bun:sqlite";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";
import { isRecord, ptree } from "@oh-my-pi/pi-utils";
import { getAgentDir, VERSION } from "@oh-my-pi/pi-utils/dirs";
import { ModelRegistry } from "../config/model-registry";
import { Settings } from "../config/settings";
import { ensureRemoteDepsCache, formatCombinedBaselinePatch, sha256Hex } from "../remote/repo-sync";
import {
	canonicalizeGitPatchPrefixes,
	decodeRemoteRunSpec,
	INLINE_PATCH_MAX_BYTES,
	type RemotePatchArtifact,
	type RemoteRunSpec,
	type RemoteWorkerOutboundFrame,
	validatePatchPaths,
} from "../remote/run-spec";
import { discoverAuthStorage } from "../sdk";
import { buildSecretObfuscator } from "../secrets";
import { secretBoundaryOf } from "../secrets/message-transform";
import { cfgSecretsEnabled } from "../secrets/settings";
import { resolveRemoteGatewayEnv } from "../session/auth-broker-config";
import { AuthStorage, SqliteAuthCredentialStore } from "../session/auth-storage";
import type { ExecutorOptions } from "../task/executor";
import { prepareIsolationContext, runIsolatedSubprocess } from "../task/isolation-runner";
import {
	type SubagentEventPayload,
	type SubagentLifecyclePayload,
	type SubagentProgressPayload,
	TASK_SUBAGENT_EVENT_CHANNEL,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "../task/types";
import { EventBus } from "../utils/event-bus";
export interface WorkerCommandFlags {
	stdio?: boolean;
}

function writeFrame(frame: RemoteWorkerOutboundFrame, out: NodeJS.WritableStream = process.stdout): void {
	out.write(`${JSON.stringify(frame)}\n`);
}

function normalizePatchText(patch: string): string {
	const trimmed = patch.trim();
	if (!trimmed) return "";
	const canonical = canonicalizeGitPatchPrefixes(patch);
	return canonical.endsWith("\n") ? canonical : `${canonical}\n`;
}

function assertSafePatchOnWorker(patchText: string, worktreeDir: string, label: string): void {
	const violation = validatePatchPaths(patchText, worktreeDir);
	if (violation) {
		throw new Error(`Invalid ${label} patch on worker: ${violation}`);
	}
}

async function assertSafeBaselinePatchFilePath(baselinePatchPath: string, remoteWorkRoot: string): Promise<string> {
	const stagingDir = path.resolve(remoteWorkRoot, "staging");
	const resolvedPatch = path.resolve(baselinePatchPath);
	if (!resolvedPatch.startsWith(`${stagingDir}${path.sep}`)) {
		throw new Error(`Refusing to read baselinePatchPath outside remote staging directory: ${baselinePatchPath}`);
	}
	const stat = await fs.lstat(resolvedPatch);
	if (stat.isSymbolicLink() || !stat.isFile()) {
		throw new Error(`Refusing non-regular baselinePatchPath on worker: ${baselinePatchPath}`);
	}
	return resolvedPatch;
}

async function applyBaselineToWorktree(
	worktreeDir: string,
	spec: RemoteRunSpec,
	remoteWorkRoot: string,
): Promise<void> {
	const repo = vcs.requireGit(worktreeDir);

	if (spec.baselinePatchPath) {
		const verifiedPath = await assertSafeBaselinePatchFilePath(spec.baselinePatchPath, remoteWorkRoot);
		const rawPatch = await Bun.file(verifiedPath).text();
		if (!spec.baselinePatchSha) {
			throw new Error("Missing baselinePatchSha for out-of-band baselinePatchPath on worker");
		}
		const actualSha = sha256Hex(rawPatch);
		if (actualSha !== spec.baselinePatchSha) {
			throw new Error(
				`Baseline patch SHA-256 mismatch on worker: expected ${spec.baselinePatchSha}, got ${actualSha}`,
			);
		}
		const normalized = normalizePatchText(rawPatch);
		if (normalized) {
			assertSafePatchOnWorker(normalized, worktreeDir, "baselinePatchPath");
			await repo.applyPatch(normalized, {});
		}
		return;
	}

	if (spec.baseline) {
		if (spec.baselinePatchSha) {
			const combined = formatCombinedBaselinePatch(spec.baseline);
			const actualSha = sha256Hex(combined);
			if (actualSha !== spec.baselinePatchSha) {
				throw new Error(
					`Baseline payload SHA-256 mismatch on worker: expected ${spec.baselinePatchSha}, got ${actualSha}`,
				);
			}
		}
		const staged = normalizePatchText(spec.baseline.staged);
		if (staged) {
			assertSafePatchOnWorker(staged, worktreeDir, "baseline.staged");
			await repo.applyPatch(staged, { cached: true });
			await repo.applyPatch(staged, {});
		}
		const unstaged = normalizePatchText(spec.baseline.unstaged);
		if (unstaged) {
			assertSafePatchOnWorker(unstaged, worktreeDir, "baseline.unstaged");
			await repo.applyPatch(unstaged, {});
		}
		const untracked = normalizePatchText(spec.baseline.untrackedPatch);
		if (untracked) {
			assertSafePatchOnWorker(untracked, worktreeDir, "baseline.untrackedPatch");
			await repo.applyPatch(untracked, {});
		}
		return;
	}

	const rawPatch = spec.baselinePatch ?? "";
	if (spec.baselinePatchSha && rawPatch) {
		const actualSha = sha256Hex(rawPatch);
		if (actualSha !== spec.baselinePatchSha) {
			throw new Error(
				`Baseline patch SHA-256 mismatch on worker: expected ${spec.baselinePatchSha}, got ${actualSha}`,
			);
		}
	}
	const normalized = normalizePatchText(rawPatch);
	if (normalized) {
		assertSafePatchOnWorker(normalized, worktreeDir, "baselinePatch");
		await repo.applyPatch(normalized, {});
	}
}

async function materialiseRemoteWorktree(
	spec: RemoteRunSpec,
	remoteWorkRoot: string,
	signal: AbortSignal,
): Promise<{ worktreeDir: string; artifactsDir: string; runDir: string }> {
	const safeRepoKey = spec.repoKey.replace(/[^a-zA-Z0-9._-]/g, "");
	const safeRunId = spec.id.replace(/[^a-zA-Z0-9._-]/g, "_");
	const mirrorDir = path.join(remoteWorkRoot, "mirrors", `${safeRepoKey}.git`);
	const runDir = path.join(remoteWorkRoot, safeRepoKey, `run-${safeRunId}-${Date.now().toString(36)}`);
	const worktreeDir = path.join(runDir, "worktree");
	const artifactsDir = path.join(runDir, "artifacts");

	await fs.mkdir(runDir, { recursive: true });
	await fs.mkdir(artifactsDir, { recursive: true });

	using cloneChild = ptree.spawn(["git", "clone", "--shared", "--no-checkout", mirrorDir, worktreeDir], {
		signal,
	});
	await cloneChild.bytes();
	await cloneChild.exitedCleanly;
	await ptree.exec(["git", "-C", worktreeDir, "config", "diff.mnemonicPrefix", "false"], {
		signal,
		allowNonZero: true,
	});
	await ptree.exec(["git", "-C", worktreeDir, "config", "diff.noprefix", "false"], {
		signal,
		allowNonZero: true,
	});

	using fetchChild = ptree.spawn(["git", "-C", worktreeDir, "fetch", mirrorDir, spec.baseRef], {
		signal,
	});
	await fetchChild.bytes();
	await fetchChild.exitedCleanly;

	using checkoutChild = ptree.spawn(["git", "-C", worktreeDir, "checkout", "--detach", "FETCH_HEAD"], {
		signal,
	});
	await checkoutChild.bytes();
	await checkoutChild.exitedCleanly;

	try {
		await applyBaselineToWorktree(worktreeDir, spec, remoteWorkRoot);

		if (spec.setupCommands && spec.setupCommands.length > 0) {
			await ensureRemoteDepsCache({
				worktreeDir,
				repoKey: safeRepoKey,
				lockfileHash: spec.lockfileHash,
				setupCommands: spec.setupCommands,
				remoteWorkRoot,
				signal,
			});
		}
	} catch (error) {
		if (spec.baselinePatchPath) {
			const stagingDir = path.resolve(remoteWorkRoot, "staging");
			const resolvedPatch = path.resolve(spec.baselinePatchPath);
			if (resolvedPatch.startsWith(`${stagingDir}${path.sep}`)) {
				await fs.rm(resolvedPatch, { force: true }).catch(() => {});
			}
		}
		await fs.rm(runDir, { recursive: true, force: true }).catch(() => {});
		throw error;
	}

	return { worktreeDir, artifactsDir, runDir };
}

function buildFailureSingleResult(spec: RemoteRunSpec, error: unknown, startedAt: number): SingleResult {
	const message = error instanceof Error ? error.message : String(error);
	return {
		index: spec.index,
		id: spec.id,
		agent: spec.agent.name,
		agentSource: spec.agent.source,
		task: spec.task,
		assignment: spec.assignment,
		description: spec.description,
		exitCode: 1,
		output: "",
		stderr: message,
		truncated: false,
		durationMs: Math.max(0, Date.now() - startedAt),
		tokens: 0,
		requests: 0,
		modelOverride: spec.modelOverride,
		modelRole: spec.modelRole,
		error: message,
	};
}

/**
 * Execute one {@link RemoteRunSpec} inside an isolated worktree on the worker host
 * with `apply=false`, streaming subagent frames and returning the final result + patch.
 */
export async function executeRemoteWorkerSpec(
	spec: RemoteRunSpec,
	opts: {
		signal: AbortSignal;
		emit: (frame: RemoteWorkerOutboundFrame) => void;
		remoteWorkRoot?: string;
		runSubprocessOverride?: (
			worktreeDir: string,
			artifactsDir: string,
			eventBus: EventBus,
			signal: AbortSignal,
		) => Promise<SingleResult>;
	},
): Promise<void> {
	const startedAt = Date.now();
	const home = process.env.HOME || os.homedir();
	const remoteWorkRoot =
		opts.remoteWorkRoot ?? process.env.OMP_REMOTE_WORK_DIR?.trim() ?? path.join(home, ".omp", "remote-work");
	const { worktreeDir, artifactsDir, runDir } = await materialiseRemoteWorktree(spec, remoteWorkRoot, opts.signal);

	let retainedWorktree: string | undefined;
	const eventBus = new EventBus();
	const unsubLifecycle = eventBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, payload => {
		opts.emit({ type: "subagent_lifecycle", payload: payload as SubagentLifecyclePayload });
	});
	const unsubProgress = eventBus.on(TASK_SUBAGENT_PROGRESS_CHANNEL, payload => {
		opts.emit({ type: "subagent_progress", payload: payload as SubagentProgressPayload });
	});
	const unsubEvent = eventBus.on(TASK_SUBAGENT_EVENT_CHANNEL, payload => {
		opts.emit({ type: "subagent_event", payload: payload as SubagentEventPayload });
	});

	try {
		let result: SingleResult;
		if (opts.runSubprocessOverride) {
			result = await opts.runSubprocessOverride(worktreeDir, artifactsDir, eventBus, opts.signal);
		} else {
			const remoteGateway = resolveRemoteGatewayEnv();
			const settings = remoteGateway
				? await Settings.loadReadOnly({ cwd: worktreeDir })
				: await Settings.init({ cwd: worktreeDir });
			const authStorage = remoteGateway
				? new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")))
				: await discoverAuthStorage(undefined, { settings, cwd: worktreeDir });
			try {
				const isolatedModelsPath = remoteGateway ? path.join(artifactsDir, ".empty-models.yml") : undefined;
				const modelRegistry = new ModelRegistry(authStorage, isolatedModelsPath, { settings });
				if (!remoteGateway) {
					await modelRegistry.hydrateCredentialScopedModelCaches();
				}
				// A run spec cannot carry the dispatching session's boundary, so the label request — sent before
				// the subagent's session exists — reads the assignment through this host's own secrets, as that
				// session's model will.
				const secretBoundary = cfgSecretsEnabled.get(settings)
					? secretBoundaryOf(await buildSecretObfuscator(worktreeDir, getAgentDir()))
					: undefined;
				const baseOptions: ExecutorOptions = {
					cwd: worktreeDir,
					agent: spec.agent,
					task: spec.task,
					assignment: spec.assignment,
					secretBoundary,
					context: spec.context,
					planReference: spec.planReference,
					description: spec.description,
					index: spec.index,
					id: spec.id,
					parentToolCallId: spec.parentToolCallId,
					detached: spec.detached,
					taskDepth: spec.taskDepth,
					modelOverride: spec.modelOverride,
					modelRole: spec.modelRole,
					modelRoute: spec.modelRoute,
					parentActiveModelPattern: spec.parentActiveModelPattern,
					thinkingLevel: spec.thinkingLevel,
					effort: spec.effort,
					solutionSpace: spec.solutionSpace,
					structured: spec.structured,
					outputSchema: spec.outputSchema,
					outputSchemaMode: spec.outputSchemaMode,
					outputSchemaSource: spec.outputSchemaSource,
					outputSchemaOverridesAgent: spec.outputSchemaOverridesAgent,
					maxRuntimeMs: spec.maxRuntimeMs,
					enableLsp: spec.enableLsp ?? false,
					enableMCP: spec.enableMCP ?? false,
					enableIrc: false,
					restrictToolNames: spec.restrictToolNames,
					noContextFiles: spec.noContextFiles,
					parentAgentId: spec.parentAgentId,
					parentPromptCacheKey: spec.parentPromptCacheKey,
					keepAlive: false,
					persistArtifacts: true,
					artifactsDir,
					eventBus,
					subagentEventBus: eventBus,
					signal: opts.signal,
					settings,
					authStorage,
					modelRegistry,
				};

				const context = await prepareIsolationContext(worktreeDir);
				result = await runIsolatedSubprocess({
					baseOptions,
					context,
					openWorkspace: async () => ({
						dir: worktreeDir,
						retain: async () => {
							retainedWorktree = worktreeDir;
							return { dir: worktreeDir, sidecarOk: true };
						},
						cleanup: async () => {
							await fs.rm(worktreeDir, { recursive: true, force: true });
						},
					}),
					agentId: spec.id,
					mergeMode: "patch",
					artifactsDir,
					description: spec.description,
					buildFailureResult: err => buildFailureSingleResult(spec, err, startedAt),
				});
			} finally {
				authStorage.close();
			}
		}

		const patchFile = result.patchPath ?? path.join(artifactsDir, `${spec.id}.patch`);
		let patchText = "";
		try {
			patchText = await Bun.file(patchFile).text();
		} catch {
			patchText = "";
		}
		const bytes = Buffer.byteLength(patchText, "utf-8");
		const sha256 = sha256Hex(patchText);
		let patch: RemotePatchArtifact;
		if (bytes <= INLINE_PATCH_MAX_BYTES) {
			patch = { inline: patchText, sha256, bytes };
		} else {
			const safeRepoKey = spec.repoKey.replace(/[^a-zA-Z0-9._-]/g, "");
			const safeRunId = spec.id.replace(/[^a-zA-Z0-9._-]/g, "_");
			const stagingDir = path.join(remoteWorkRoot, "staging");
			await fs.mkdir(stagingDir, { recursive: true, mode: 0o700 });
			const stagedPatchPath = path.join(stagingDir, `${safeRepoKey}-${safeRunId}.output.patch`);
			await Bun.write(stagedPatchPath, patchText);
			patch = { path: stagedPatchPath, sha256, bytes };
		}

		const wireResult: SingleResult = {
			...result,
			patchPath: undefined,
			outputPath: undefined,
			nestedPatchPaths: undefined,
		};

		opts.emit({
			type: "result",
			singleResult: wireResult,
			patch,
			nestedPatches: result.nestedPatches ?? [],
			...(retainedWorktree ? { retainedWorktree } : {}),
		});
	} finally {
		unsubLifecycle();
		unsubProgress();
		unsubEvent();
		if (spec.baselinePatchPath) {
			const stagingDir = path.resolve(remoteWorkRoot, "staging");
			const resolvedPatch = path.resolve(spec.baselinePatchPath);
			if (resolvedPatch.startsWith(`${stagingDir}${path.sep}`)) {
				await fs.rm(resolvedPatch, { force: true }).catch(() => {});
			}
		}
		if (!retainedWorktree) {
			await fs.rm(runDir, { recursive: true, force: true }).catch(() => {});
		}
	}
}

/** Entry point for `omp worker --stdio`. */
export async function runWorkerCommand(flags: WorkerCommandFlags): Promise<void> {
	if (!flags.stdio) {
		throw new Error("`omp worker` requires `--stdio`.");
	}

	const abortController = new AbortController();
	let runPromise: Promise<void> | undefined;
	let runFinished = false;

	const envPgid = Number.parseInt(process.env.OMP_WORKER_PGID ?? "", 10);
	const effectivePgid = Number.isSafeInteger(envPgid) && envPgid > 1 ? envPgid : process.pid;
	writeFrame({
		type: "ready",
		pid: process.pid,
		pgid: effectivePgid,
		ompVersion: VERSION,
	});

	const rl = readline.createInterface({
		input: process.stdin,
		crlfDelay: Number.POSITIVE_INFINITY,
	});

	for await (const rawLine of rl) {
		const line = rawLine.trim();
		if (!line) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch (error) {
			writeFrame({
				type: "error",
				message: `Invalid JSON frame on worker stdin: ${error instanceof Error ? error.message : String(error)}`,
			});
			continue;
		}
		if (!isRecord(parsed)) continue;

		if (parsed.type === "ping") {
			const id = typeof parsed.id === "number" ? parsed.id : 0;
			const ts = typeof parsed.ts === "number" ? parsed.ts : Date.now();
			writeFrame({ type: "pong", id, ts });
			continue;
		}

		if (parsed.type === "abort") {
			const reason = typeof parsed.reason === "string" ? parsed.reason : "Aborted by coordinator";
			abortController.abort(new Error(reason));
			continue;
		}

		const specCandidate = parsed.type === "run" ? parsed.spec : parsed.version === 1 ? parsed : undefined;
		if (specCandidate !== undefined && !runPromise) {
			let spec: RemoteRunSpec;
			try {
				spec = decodeRemoteRunSpec(specCandidate);
			} catch (error) {
				writeFrame({
					type: "error",
					message: error instanceof Error ? error.message : String(error),
				});
				process.exitCode = 1;
				break;
			}
			runPromise = executeRemoteWorkerSpec(spec, {
				signal: abortController.signal,
				emit: frame => writeFrame(frame),
			})
				.catch(error => {
					writeFrame({
						type: "error",
						message: error instanceof Error ? error.message : String(error),
					});
					process.exitCode = 1;
				})
				.finally(() => {
					runFinished = true;
					rl.close();
				});
		}
	}

	if (runPromise && !runFinished && !abortController.signal.aborted) {
		abortController.abort(new Error("Coordinator stdin closed before worker completed"));
	}

	if (runPromise) {
		await runPromise;
	}
}
