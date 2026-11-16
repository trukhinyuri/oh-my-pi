import * as fs from "node:fs";
import * as path from "node:path";
import { resolveCredentialIdentityKey } from "@oh-my-pi/pi-ai/auth-storage";
import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import { type GeneratedProvider, getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { DEFAULT_MODEL_PER_PROVIDER } from "@oh-my-pi/pi-catalog/provider-models";
import type { ModelRoleLookup } from "@oh-my-pi/pi-tui/overlays/model-browser";
import {
	MAX_THINKING_SUFFIX_OPTIONS,
	splitThinkingSuffix,
	splitUpstreamRouting,
} from "@oh-my-pi/pi-tui/overlays/model-selector";
import type { NestedRepoPatch, SingleResult } from "@oh-my-pi/pi-tui/tools/task";
import { isRecord, logger, ptree } from "@oh-my-pi/pi-utils";
import { validateAgentAccountPools } from "../config/account-pools";
import {
	getModelMatchPreferences,
	normalizeModelPatternList,
	parseModelPattern,
	resolveAgentModelSelection,
	resolveConfiguredModelPatterns,
} from "../config/model-resolver";
import { cfgModelRoles } from "../config/model-settings";
import type { ScopeLike } from "../config/registry";
import { Settings } from "../config/settings";
import { AgentRegistry, MAIN_AGENT_ID } from "../registry/agent-registry";
import { buildRemoteCommand, ensureConnection, type SSHConnectionTarget } from "../ssh/connection-manager";
import type { ExecutorOptions } from "../task/executor";
import { persistNestedPatches, singleResultFromRemote } from "../task/isolation-runner";
import { cfgTaskAgentAccountPools, cfgTaskAgentModelOverrides } from "../task/settings";
import {
	type SubagentEventPayload,
	type SubagentLifecyclePayload,
	type SubagentProgressPayload,
	TASK_SUBAGENT_EVENT_CHANNEL,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "../task/types";
import { emitSubagentFrame, type EventBus } from "../utils/event-bus";
import { quotePosixArgument } from "../utils/shell-quote";
import { ensureGatewayTunnel } from "./gateway-tunnel";
import { formatRemoteOmpCommand, type RemoteHostPool, type RemoteSlotLease } from "./host-pool";
import { captureRemoteBaseline, quoteRemoteWorkRootExpr, sha256Hex, syncRepoToRemote } from "./repo-sync";
import {
	buildRemoteRunSpec,
	canonicalizeGitPatchPrefixes,
	encodeRemoteRunSpec,
	type RemotePatchArtifact,
	type RemoteRunSpec,
	unquoteGitDiffPathToken,
	validateNestedRepoRelativePath,
	validatePatchPaths,
	validateRemotePatchFetchPath,
} from "./run-spec";
export {
	canonicalizeGitPatchPrefixes,
	unquoteGitDiffPathToken,
	validateNestedRepoRelativePath,
	validatePatchPaths,
	validateRemotePatchFetchPath,
};
import { cfgRemoteHeartbeatMs, cfgRemoteMaxPatchBytes } from "./settings";

const DEFAULT_HEARTBEAT_MS = 10_000;
const DEFAULT_MAX_PATCH_BYTES = 16 * 1024 * 1024;
const HEARTBEAT_MISS_LIMIT = 3;

export interface RemoteGatewayTunnelScope {
	models?: string[];
	accounts?: Record<string, string[]>;
}

export interface RemoteGatewayTunnelHandle {
	env: Record<string, string>;
	close(): Promise<void>;
}

export type EnsureGatewayTunnelFn = (
	host: SSHConnectionTarget,
	scope?: RemoteGatewayTunnelScope,
) => Promise<RemoteGatewayTunnelHandle>;

export interface RemoteWorkerRunOptions {
	target: SSHConnectionTarget;
	spec: RemoteRunSpec;
	command?: string;
	env?: Readonly<Record<string, string | undefined>>;
	artifactsDir: string;
	repoRoot?: string;
	settings?: ScopeLike;
	heartbeatMs?: number;
	maxPatchBytes?: number;
	signal?: AbortSignal;
	eventBus?: EventBus;
	subagentEventBus?: EventBus;
	onProgress?: ExecutorOptions["onProgress"];
	onReady?: (info: { pid?: number; pgid?: number; ompVersion?: string }) => void;
}

export interface RemoteWorkerOutcome {
	result: SingleResult;
	lost: boolean;
	lostReason?: string;
	retainedWorktree?: string;
}

/**
 * Format environment variables as a single-line POSIX `export` preamble sent on the
 * SSH exec channel's `stdin` (never in `argv`).
 */
export function formatEnvPreambleLine(env?: Readonly<Record<string, string | undefined>>): string {
	if (!env) return ":\n";
	const assignments: string[] = [];
	for (const [key, value] of Object.entries(env)) {
		if (value === undefined) continue;
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
			throw new Error(`Invalid environment variable name for remote worker: ${key}`);
		}
		if (value.includes("\n") || value.includes("\r")) {
			throw new Error(`Environment variable ${key} for remote worker must not contain newlines`);
		}
		assignments.push(`${key}=${quotePosixArgument(value)}`);
	}
	if (assignments.length === 0) return ":\n";
	return `export ${assignments.join(" ")}; :\n`;
}

/**
 * Build the remote shell command that reads the one-line env preamble from `stdin`,
 * starts a new session/process group via `setsid`, announces its PID/PGID, and
 * execs `<ompCommand> worker --stdio`.
 */
export function buildRemoteWorkerLaunchScript(ompCommand = "omp"): string {
	const formattedCmd = formatRemoteOmpCommand(ompCommand);
	const inner = `OMP_WORKER_PGID="$$"; export OMP_WORKER_PGID; printf '{"type":"spawn","pid":%s,"pgid":%s}\\n' "$$" "$$"; exec ${formattedCmd} worker --stdio`;
	const outer =
		`IFS= read -r __omp_env && eval "$__omp_env" && unset __omp_env && ` +
		`if command -v setsid >/dev/null 2>&1; then setsid sh -c ${quotePosixArgument(inner)}; ` +
		`elif command -v perl >/dev/null 2>&1; then perl -e 'setpgrp(0, 0); exec @ARGV' -- sh -c ${quotePosixArgument(inner)}; ` +
		`elif command -v python3 >/dev/null 2>&1; then python3 -c 'import os, sys; os.setpgrp(); os.execvp(sys.argv[1], sys.argv[1:])' sh -c ${quotePosixArgument(inner)}; ` +
		`else sh -c ${quotePosixArgument(inner)}; fi`;
	return `sh -c ${quotePosixArgument(outer)}`;
}

/** Fetch an out-of-band patch file from the remote host over SSH after verifying its location. */
export async function fetchRemotePatchFile(
	target: SSHConnectionTarget,
	remotePath: string,
	maxPatchBytes: number,
	signal?: AbortSignal,
): Promise<string> {
	const pathErr = validateRemotePatchFetchPath(remotePath);
	if (pathErr) {
		throw new Error(pathErr);
	}
	const workRootExpr = quoteRemoteWorkRootExpr();
	const quotedPatch = quotePosixArgument(remotePath);
	const cmd = [
		`work_root=${workRootExpr}`,
		`patch_file=${quotedPatch}`,
		`if [ -L "$patch_file" ] || [ ! -f "$patch_file" ]; then echo "Invalid remote patch file" >&2; exit 2; fi`,
		`real_root=$(cd -- "$work_root" 2>/dev/null && pwd -P)`,
		`real_dir=$(cd -- "$(dirname -- "$patch_file")" 2>/dev/null && pwd -P)`,
		`case "$real_dir/" in "$real_root/"*) ;; *) echo "Remote patch file outside work_root" >&2; exit 3 ;; esac`,
		`head -c ${maxPatchBytes + 1} -- "$patch_file"`,
		`case "$real_dir" in "$real_root/staging") rm -f -- "$patch_file" 2>/dev/null || true ;; esac`,
	].join(" && ");
	const args = await buildRemoteCommand(target, `sh -c ${quotePosixArgument(cmd)}`);
	using child = ptree.spawn(["ssh", ...args], {
		signal: ptree.combineSignals(signal, 60_000),
	});
	const bytes = await child.bytes();
	await child.exitedCleanly;
	if (bytes.byteLength > maxPatchBytes) {
		throw new Error(
			`Remote patch size (${bytes.byteLength} bytes) exceeds remote.maxPatchBytes (${maxPatchBytes} bytes)`,
		);
	}
	return new TextDecoder("utf-8").decode(bytes);
}

/** Kill the remote worker's process group (`-<pgid>`) over the SSH master using POSIX `kill -s`. */
export async function killRemoteProcessGroup(
	target: SSHConnectionTarget,
	pgid: number | undefined,
	pid: number | undefined,
): Promise<void> {
	const targets: string[] = [];
	if (typeof pgid === "number" && Number.isSafeInteger(pgid) && pgid > 1) {
		targets.push(`-${pgid}`);
	}
	if (typeof pid === "number" && Number.isSafeInteger(pid) && pid > 1) {
		targets.push(`${pid}`);
	}
	if (targets.length === 0) return;
	const targetArgs = targets.join(" ");
	const script =
		`kill -s TERM -- ${targetArgs} 2>/dev/null || kill -TERM ${targetArgs} 2>/dev/null || true; ` +
		`sleep 0.05; ` +
		`kill -s KILL -- ${targetArgs} 2>/dev/null || kill -KILL ${targetArgs} 2>/dev/null || true`;
	try {
		const args = await buildRemoteCommand(target, `sh -c ${quotePosixArgument(script)}`);
		using child = ptree.spawn(["ssh", ...args], {
			signal: AbortSignal.timeout(10_000),
		});
		await child.bytes();
		await child.exited;
	} catch (error) {
		logger.debug("Remote worker process-group kill failed", {
			host: target.name,
			pgid,
			pid,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

function buildRemoteFailureResult(
	spec: RemoteRunSpec,
	error: string,
	startedAt: number,
	aborted = false,
): SingleResult {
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
		stderr: error,
		truncated: false,
		durationMs: Math.max(0, Date.now() - startedAt),
		tokens: 0,
		requests: 0,
		modelOverride: spec.modelOverride,
		modelRole: spec.modelRole,
		error,
		...(aborted ? { aborted: true, abortReason: error } : {}),
	};
}

/**
 * Run a single {@link RemoteRunSpec} on `opts.target` over `omp worker --stdio`.
 */
export async function runOnRemoteWorker(opts: RemoteWorkerRunOptions): Promise<RemoteWorkerOutcome> {
	const startedAt = Date.now();
	const heartbeatMs =
		opts.heartbeatMs ?? (opts.settings ? cfgRemoteHeartbeatMs.get(opts.settings) : DEFAULT_HEARTBEAT_MS);
	const maxPatchBytes =
		opts.maxPatchBytes ?? (opts.settings ? cfgRemoteMaxPatchBytes.get(opts.settings) : DEFAULT_MAX_PATCH_BYTES);

	if (opts.signal?.aborted) {
		return {
			result: buildRemoteFailureResult(opts.spec, "Cancelled before start", startedAt, true),
			lost: false,
		};
	}

	await ensureConnection(opts.target);
	const launchScript = buildRemoteWorkerLaunchScript(opts.command ?? "omp");
	const sshArgs = await buildRemoteCommand(opts.target, launchScript, { allowStdin: true });

	using child = ptree.spawn(["ssh", ...sshArgs], {
		stdin: "pipe",
	});

	let remotePid: number | undefined;
	let remotePgid: number | undefined;
	let missedHeartbeats = 0;
	let pingSeq = 0;
	let lostReason: string | undefined;
	let abortedBySignal = false;
	let resultFrame:
		| {
				singleResult: SingleResult;
				patch: RemotePatchArtifact;
				nestedPatches: NestedRepoPatch[];
				retainedWorktree?: string;
		  }
		| undefined;
	let workerErrorFrame: { message: string; retainedWorktree?: string } | undefined;

	const sendStdinLine = (line: string): void => {
		try {
			child.stdin?.write(line.endsWith("\n") ? line : `${line}\n`);
		} catch {
			// Broken pipe if worker exited; exit handler surfaces the failure.
		}
	};

	// Send env preamble on line 1 (never in argv), then the `run` spec on line 2.
	sendStdinLine(formatEnvPreambleLine(opts.env));
	sendStdinLine(JSON.stringify({ type: "run", spec: JSON.parse(encodeRemoteRunSpec(opts.spec)) }));

	let abortKillPromise: Promise<void> | undefined;
	const onAbort = () => {
		abortedBySignal = true;
		sendStdinLine(JSON.stringify({ type: "abort", reason: "Cancelled by coordinator" }));
		abortKillPromise = (async () => {
			// Wait up to 2s if the spawn/ready frame hasn't arrived yet so we know the owned PGID to kill.
			for (let i = 0; i < 200 && !remotePgid && !remotePid && child.exitCode === null; i++) {
				await Bun.sleep(10);
			}
			await killRemoteProcessGroup(opts.target, remotePgid, remotePid);
			try {
				child.kill();
			} catch {}
		})();
	};
	opts.signal?.addEventListener("abort", onAbort, { once: true });

	const heartbeatTimer = setInterval(() => {
		if (resultFrame || workerErrorFrame || abortedBySignal || lostReason) return;
		if (missedHeartbeats >= HEARTBEAT_MISS_LIMIT) {
			lostReason = `Remote worker on ${opts.target.name} missed ${HEARTBEAT_MISS_LIMIT} consecutive heartbeats`;
			void killRemoteProcessGroup(opts.target, remotePgid, remotePid).finally(() => {
				try {
					child.kill();
				} catch {}
			});
			return;
		}
		missedHeartbeats++;
		sendStdinLine(JSON.stringify({ type: "ping", id: ++pingSeq, ts: Date.now() }));
	}, heartbeatMs);
	heartbeatTimer.unref?.();

	try {
		const reader = child.stdout.getReader();
		const decoder = new TextDecoder("utf-8");
		let buffer = "";

		const handleLine = (rawLine: string): void => {
			const line = rawLine.trim();
			if (!line.startsWith("{")) return;
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch {
				return;
			}
			if (!isRecord(parsed) || typeof parsed.type !== "string") return;
			missedHeartbeats = 0;

			switch (parsed.type) {
				case "spawn": {
					if (typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 1) {
						remotePid = parsed.pid;
					}
					if (
						typeof parsed.pgid === "number" &&
						Number.isSafeInteger(parsed.pgid) &&
						parsed.pgid > 1 &&
						parsed.pgid === parsed.pid
					) {
						remotePgid = parsed.pgid;
					}
					break;
				}
				case "ready": {
					if (typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 1) {
						remotePid = parsed.pid;
					}
					// Only accept a PGID from `ready` if `spawn` did not already establish the session leader PGID
					// AND the reported PGID is a valid self-owned process group leader (`pgid === pid > 1`).
					if (
						remotePgid === undefined &&
						typeof parsed.pgid === "number" &&
						Number.isSafeInteger(parsed.pgid) &&
						parsed.pgid > 1 &&
						parsed.pgid === parsed.pid
					) {
						remotePgid = parsed.pgid;
					}
					opts.onReady?.({
						pid: remotePid,
						pgid: remotePgid,
						ompVersion: typeof parsed.ompVersion === "string" ? parsed.ompVersion : undefined,
					});
					break;
				}
				case "pong":
					break;
				case "subagent_lifecycle": {
					if (isRecord(parsed.payload)) {
						emitSubagentFrame(
							opts.eventBus,
							opts.subagentEventBus,
							TASK_SUBAGENT_LIFECYCLE_CHANNEL,
							parsed.payload as unknown as SubagentLifecyclePayload,
						);
					}
					break;
				}
				case "subagent_progress": {
					if (isRecord(parsed.payload)) {
						const payload = parsed.payload as unknown as SubagentProgressPayload;
						emitSubagentFrame(opts.eventBus, opts.subagentEventBus, TASK_SUBAGENT_PROGRESS_CHANNEL, payload);
						if (payload.progress) {
							opts.onProgress?.(payload.progress);
							if (payload.progress.lastIntent) {
								AgentRegistry.global().setActivity(opts.spec.id, payload.progress.lastIntent);
							}
						}
					}
					break;
				}
				case "subagent_event": {
					if (isRecord(parsed.payload)) {
						emitSubagentFrame(
							opts.eventBus,
							opts.subagentEventBus,
							TASK_SUBAGENT_EVENT_CHANNEL,
							parsed.payload as unknown as SubagentEventPayload,
						);
					}
					break;
				}
				case "result": {
					if (isRecord(parsed.singleResult) && isRecord(parsed.patch)) {
						resultFrame = {
							singleResult: parsed.singleResult as unknown as SingleResult,
							patch: parsed.patch as unknown as RemotePatchArtifact,
							nestedPatches: Array.isArray(parsed.nestedPatches)
								? (parsed.nestedPatches as NestedRepoPatch[])
								: [],
							retainedWorktree:
								typeof parsed.retainedWorktree === "string" ? parsed.retainedWorktree : undefined,
						};
						try {
							child.stdin?.end();
						} catch {}
					}
					break;
				}
				case "error": {
					workerErrorFrame = {
						message: typeof parsed.message === "string" ? parsed.message : "Remote worker error",
						retainedWorktree: typeof parsed.retainedWorktree === "string" ? parsed.retainedWorktree : undefined,
					};
					break;
				}
			}
		};

		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			let newlineIdx = buffer.indexOf("\n");
			while (newlineIdx !== -1) {
				const line = buffer.slice(0, newlineIdx);
				buffer = buffer.slice(newlineIdx + 1);
				handleLine(line);
				newlineIdx = buffer.indexOf("\n");
			}
			if (resultFrame || workerErrorFrame || lostReason || abortedBySignal) break;
		}
		buffer += decoder.decode();
		if (buffer.trim()) {
			for (const line of buffer.split("\n")) handleLine(line);
		}
	} catch (error) {
		if (!abortedBySignal && !lostReason && !resultFrame) {
			lostReason = `Remote worker stream on ${opts.target.name} failed: ${error instanceof Error ? error.message : String(error)}`;
		}
	} finally {
		clearInterval(heartbeatTimer);
		opts.signal?.removeEventListener("abort", onAbort);
		try {
			child.stdin?.end();
		} catch {}
	}

	if (abortKillPromise) {
		await abortKillPromise;
	}

	const exitCode = await child.exited.catch(() => 1);

	if (abortedBySignal || opts.signal?.aborted) {
		return {
			result: buildRemoteFailureResult(opts.spec, "Cancelled by caller", startedAt, true),
			lost: false,
		};
	}

	if (lostReason) {
		return {
			result: buildRemoteFailureResult(opts.spec, lostReason, startedAt, false),
			lost: true,
			lostReason,
		};
	}

	if (workerErrorFrame) {
		const retainedNote = workerErrorFrame.retainedWorktree
			? ` (retained remote worktree on ${opts.target.name}: ${workerErrorFrame.retainedWorktree})`
			: "";
		return {
			result: buildRemoteFailureResult(opts.spec, `${workerErrorFrame.message}${retainedNote}`, startedAt, false),
			lost: false,
			retainedWorktree: workerErrorFrame.retainedWorktree,
		};
	}

	if (!resultFrame) {
		const reason = `Remote worker on ${opts.target.name} exited mid-run without a result frame (exit code ${exitCode ?? "unknown"})`;
		return {
			result: buildRemoteFailureResult(opts.spec, reason, startedAt, false),
			lost: true,
			lostReason: reason,
		};
	}

	const { singleResult, patch, nestedPatches, retainedWorktree } = resultFrame;

	// 1. Enforce maxPatchBytes before fetching or writing.
	if (patch.bytes > maxPatchBytes) {
		const msg = `Remote patch size (${patch.bytes} bytes) from ${opts.target.name} exceeds remote.maxPatchBytes (${maxPatchBytes} bytes)`;
		return {
			result: singleResultFromRemote({ ...singleResult, exitCode: 1, error: msg, stderr: msg }, undefined),
			lost: false,
			retainedWorktree,
		};
	}

	// 2. Obtain patch text (inline or out-of-band `cat`/`head -c` over SSH).
	let patchText = "";
	try {
		if (patch.inline !== undefined) {
			patchText = patch.inline;
		} else if (patch.path) {
			patchText = await fetchRemotePatchFile(opts.target, patch.path, maxPatchBytes, opts.signal);
		}
	} catch (fetchErr) {
		const msg = `Failed to fetch remote patch from ${opts.target.name}: ${fetchErr instanceof Error ? fetchErr.message : String(fetchErr)}`;
		return {
			result: singleResultFromRemote({ ...singleResult, exitCode: 1, error: msg, stderr: msg }, undefined),
			lost: false,
			retainedWorktree,
		};
	}

	const actualBytes = Buffer.byteLength(patchText, "utf-8");
	if (actualBytes > maxPatchBytes) {
		const msg = `Remote patch size (${actualBytes} bytes) from ${opts.target.name} exceeds remote.maxPatchBytes (${maxPatchBytes} bytes)`;
		return {
			result: singleResultFromRemote({ ...singleResult, exitCode: 1, error: msg, stderr: msg }, undefined),
			lost: false,
			retainedWorktree,
		};
	}

	// 3. Verify SHA-256 of patch content against the result frame.
	const actualSha = sha256Hex(patchText);
	if (actualSha !== patch.sha256) {
		const msg = `Remote patch SHA-256 mismatch from ${opts.target.name}: expected ${patch.sha256}, got ${actualSha}`;
		return {
			result: singleResultFromRemote({ ...singleResult, exitCode: 1, error: msg, stderr: msg }, undefined),
			lost: false,
			retainedWorktree,
		};
	}

	// 4. Reject patches that touch paths outside the repository root, `.git`, or symlinks.
	const pathViolation = validatePatchPaths(patchText, opts.repoRoot);
	if (pathViolation) {
		return {
			result: singleResultFromRemote(
				{ ...singleResult, exitCode: 1, error: pathViolation, stderr: pathViolation },
				undefined,
			),
			lost: false,
			retainedWorktree,
		};
	}

	// 5. Validate all nestedPatches (`relativePath`, `validatePatchPaths`, and cumulative `maxPatchBytes`).
	let cumulativePatchBytes = actualBytes;
	const validatedNestedPatches: NestedRepoPatch[] = [];
	for (const np of nestedPatches) {
		if (!isRecord(np) || typeof np.relativePath !== "string" || typeof np.patch !== "string") {
			const msg = `Invalid nestedPatch entry from ${opts.target.name}`;
			return {
				result: singleResultFromRemote({ ...singleResult, exitCode: 1, error: msg, stderr: msg }, undefined),
				lost: false,
				retainedWorktree,
			};
		}
		const relErr = validateNestedRepoRelativePath(np.relativePath, opts.repoRoot);
		if (relErr) {
			return {
				result: singleResultFromRemote({ ...singleResult, exitCode: 1, error: relErr, stderr: relErr }, undefined),
				lost: false,
				retainedWorktree,
			};
		}
		const npBytes = Buffer.byteLength(np.patch, "utf-8");
		cumulativePatchBytes += npBytes;
		if (cumulativePatchBytes > maxPatchBytes) {
			const msg = `Remote cumulative patch size (${cumulativePatchBytes} bytes) from ${opts.target.name} exceeds remote.maxPatchBytes (${maxPatchBytes} bytes)`;
			return {
				result: singleResultFromRemote({ ...singleResult, exitCode: 1, error: msg, stderr: msg }, undefined),
				lost: false,
				retainedWorktree,
			};
		}
		const nestedRepoRoot = opts.repoRoot ? path.join(opts.repoRoot, np.relativePath) : undefined;
		const npViolation = validatePatchPaths(np.patch, nestedRepoRoot);
		if (npViolation) {
			const msg = `Nested patch (${np.relativePath}) rejected: ${npViolation}`;
			return {
				result: singleResultFromRemote({ ...singleResult, exitCode: 1, error: msg, stderr: msg }, undefined),
				lost: false,
				retainedWorktree,
			};
		}
		validatedNestedPatches.push({ relativePath: np.relativePath, patch: np.patch });
	}

	// 6. Persist patch and nested patches in local `artifactsDir` so `mergeIsolatedChanges` merges unchanged.
	const patchPath = path.join(opts.artifactsDir, `${opts.spec.id}.patch`);
	await Bun.write(patchPath, patchText);
	const nestedPatchPaths = await persistNestedPatches(opts.artifactsDir, opts.spec.id, validatedNestedPatches);

	let outputPath: string | undefined;
	if (singleResult.output) {
		outputPath = path.join(opts.artifactsDir, `${opts.spec.id}.md`);
		await Bun.write(outputPath, singleResult.output);
	}

	const assembled = singleResultFromRemote(singleResult, patchPath, {
		hasRootChanges: patchText.trim().length > 0,
		nestedPatches: validatedNestedPatches,
		nestedPatchPaths,
		outputPath,
	});

	return {
		result: assembled,
		lost: false,
		retainedWorktree,
	};
}

let cachedBundledCatalogModels: Model<Api>[] | undefined;

function getBundledCatalogModels(): Model<Api>[] {
	if (!cachedBundledCatalogModels) {
		cachedBundledCatalogModels = Object.keys(DEFAULT_MODEL_PER_PROVIDER).flatMap(provider =>
			getBundledModels(provider as GeneratedProvider),
		);
	}
	return cachedBundledCatalogModels;
}

function createRoleLookup(settings?: ScopeLike): ModelRoleLookup | undefined {
	if (!settings) return undefined;
	if (settings instanceof Settings) {
		return settings;
	}
	return {
		getModelRole(role: string): string | undefined {
			const roles: unknown = cfgModelRoles.get(settings);
			if (!isRecord(roles)) return undefined;
			const val = roles[role];
			return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
		},
	};
}

function stripUpstreamAndThinkingSuffix(selector: string): {
	base: string;
	hadInvalidColonSuffix: boolean;
} {
	let current = selector.trim();
	const routing1 = splitUpstreamRouting(current);
	if (routing1) current = routing1.base;
	const thinking1 = splitThinkingSuffix(current, -1, MAX_THINKING_SUFFIX_OPTIONS);
	if (thinking1.level) current = thinking1.base;
	const routing2 = splitUpstreamRouting(current);
	if (routing2) current = routing2.base;
	const thinking2 = splitThinkingSuffix(current, -1, MAX_THINKING_SUFFIX_OPTIONS);
	if (thinking2.level) current = thinking2.base;

	const slashIdx = current.indexOf("/");
	const idPart = slashIdx > 0 ? current.slice(slashIdx + 1) : current;
	const hadInvalidColonSuffix = idPart.includes(":");
	return { base: current, hadInvalidColonSuffix };
}

function canonicalizeModelSelectorToGrant(
	rawSelector: string,
	availableModels: Model<Api>[],
	settingsObj?: Settings,
): string[] {
	const trimmed = rawSelector.trim();
	if (!trimmed) {
		throw new Error("Remote gateway model selector cannot be empty.");
	}
	if (trimmed.startsWith("@") || trimmed.startsWith("pi/") || trimmed === "*" || trimmed.startsWith("*:")) {
		throw new Error(`Unresolved model role alias for remote gateway scope: "${trimmed}"`);
	}

	// Handle `provider/*` wildcard grants (with optional `:thinking` suffix).
	const strippedWildcard = splitThinkingSuffix(trimmed, -1, MAX_THINKING_SUFFIX_OPTIONS).base;
	if (strippedWildcard.endsWith("/*")) {
		const provider = strippedWildcard.slice(0, -2).trim();
		if (
			!provider ||
			provider === "pi" ||
			provider.includes("/") ||
			provider.includes(":") ||
			provider.includes("@") ||
			provider.includes("*") ||
			/\s/.test(provider)
		) {
			throw new Error(`Invalid provider wildcard grant for remote gateway scope: "${trimmed}"`);
		}
		const providerModels = availableModels.filter(m => m.provider === provider).map(m => `${m.provider}/${m.id}`);
		return providerModels.length > 0 ? providerModels : [`${provider}/*`];
	}

	// Try exact/pattern resolution against available models first (with invalid thinking fallback disabled).
	const parsed = parseModelPattern(trimmed, availableModels, getModelMatchPreferences(settingsObj), {
		allowInvalidThinkingSelectorFallback: false,
	});
	if (parsed.model) {
		return [`${parsed.model.provider}/${parsed.model.id}`];
	}

	// Fall back to explicit `provider/id` after stripping `@upstream` and valid `:thinkingLevel` suffixes.
	const { base, hadInvalidColonSuffix } = stripUpstreamAndThinkingSuffix(trimmed);
	if (hadInvalidColonSuffix) {
		throw new Error(`Invalid thinking suffix or unknown model selector for remote gateway scope: "${trimmed}"`);
	}
	const slashIdx = base.indexOf("/");
	if (slashIdx <= 0) {
		throw new Error(`Model selector "${trimmed}" could not be resolved to a canonical "provider/id" grant.`);
	}
	const provider = base.slice(0, slashIdx).trim();
	const id = base.slice(slashIdx + 1).trim();
	if (
		!provider ||
		!id ||
		provider === "pi" ||
		provider.startsWith("@") ||
		provider.includes(":") ||
		provider.includes("@") ||
		provider.includes("*") ||
		id.includes("*") ||
		id.includes("@") ||
		/\s/.test(provider) ||
		/\s/.test(id)
	) {
		throw new Error(`Invalid canonical model grant "${base}" derived from "${trimmed}".`);
	}
	return [`${provider}/${id}`];
}

/**
 * Resolve and validate the canonical `models` (`provider/id`) and `accounts` scope
 * for a remote worker run BEFORE minting a gateway client token.
 *
 * Expands role aliases (`@smol`, `@slow`, `@task`, `@default`), strips `:thinkingLevel`
 * and `@upstream` routing suffixes, reconciles `oauthAccountPools` with `models`, and
 * fails closed on empty or unresolvable scopes.
 */
export function resolveRemoteGatewayScope(options: ExecutorOptions): {
	scope: Required<Pick<RemoteGatewayTunnelScope, "models">> & Pick<RemoteGatewayTunnelScope, "accounts">;
	expandedModelPatterns: string[];
} {
	const roleLookup = createRoleLookup(options.settings);
	const settingsObj = options.settings instanceof Settings ? options.settings : undefined;

	if (options.modelOverride !== undefined && normalizeModelPatternList(options.modelOverride).length === 0) {
		throw new Error("Remote gateway scope error: modelOverride cannot be empty.");
	}
	if (options.agent.model !== undefined && normalizeModelPatternList(options.agent.model).length === 0) {
		throw new Error("Remote gateway scope error: agent.model cannot be empty.");
	}

	const agentModelOverrides = options.settings ? cfgTaskAgentModelOverrides.get(options.settings) : {};
	const selection = settingsObj
		? resolveAgentModelSelection({
				requestModel: options.modelOverride,
				settingsOverride: agentModelOverrides?.[options.agent.name],
				agentModel: options.agent.model,
				settings: settingsObj,
				activeModelPattern: options.parentActiveModelPattern,
				fallbackModelPattern: options.modelRole ? `@${options.modelRole}` : roleLookup?.getModelRole("default"),
			})
		: {
				patterns: resolveConfiguredModelPatterns(
					options.modelOverride ??
						agentModelOverrides?.[options.agent.name] ??
						options.agent.model ??
						options.parentActiveModelPattern ??
						(options.modelRole ? `@${options.modelRole}` : roleLookup?.getModelRole("default")) ??
						[],
					roleLookup,
				),
				role: undefined,
			};

	if (selection.patterns.length === 0) {
		throw new Error("Remote gateway scope error: no model selectors could be resolved for remote worker.");
	}

	const expandedPatterns: string[] = [];
	for (const item of selection.patterns) {
		if (item.startsWith("@") || item.startsWith("pi/") || item === "*" || item.startsWith("*:")) {
			throw new Error(`Remote gateway scope error: unresolved model role alias "${item}".`);
		}
		expandedPatterns.push(item);
	}

	const availableModels =
		options.modelRegistry && options.modelRegistry.getAll().length > 0
			? options.modelRegistry.getAll()
			: getBundledCatalogModels();

	const canonicalGrants: string[] = [];
	const seenGrants = new Set<string>();
	for (const pattern of expandedPatterns) {
		for (const grant of canonicalizeModelSelectorToGrant(pattern, availableModels, settingsObj)) {
			if (!seenGrants.has(grant)) {
				seenGrants.add(grant);
				canonicalGrants.push(grant);
			}
		}
	}

	if (canonicalGrants.length === 0) {
		throw new Error("Remote gateway scope error: no canonical model grants resolved.");
	}

	const configuredAgentPools = options.settings
		? validateAgentAccountPools(cfgTaskAgentAccountPools.get(options.settings))[options.agent.name]
		: undefined;
	const rawPools = options.oauthAccountPools ?? configuredAgentPools;

	if (!rawPools || Object.keys(rawPools).length === 0) {
		return {
			scope: { models: canonicalGrants },
			expandedModelPatterns: expandedPatterns,
		};
	}

	const accounts: Record<string, string[]> = {};
	for (const [provider, keys] of Object.entries(rawPools)) {
		const trimmedProvider = provider.trim();
		if (!trimmedProvider || trimmedProvider !== provider) {
			throw new Error(`Remote gateway scope error: invalid provider key "${provider}" in oauthAccountPools.`);
		}
		if (
			!Array.isArray(keys) ||
			keys.length === 0 ||
			!keys.every(k => typeof k === "string" && k.trim().length > 0 && k.trim() === k)
		) {
			throw new Error(
				`Remote gateway scope error: oauthAccountPools.${provider} must be a non-empty list of concrete identity keys.`,
			);
		}
		accounts[trimmedProvider] = [...keys];
	}

	// Reconcile `canonicalGrants` and `accounts`: `auth-gateway` requires every granted model's
	// provider to be listed in `accounts` when `accounts` is present.
	const grantsMatchingAccounts = canonicalGrants.filter(grant => {
		const provider = grant.slice(0, grant.indexOf("/"));
		return Object.hasOwn(accounts, provider);
	});

	if (grantsMatchingAccounts.length > 0) {
		const filteredExpanded = expandedPatterns.filter(pattern => {
			const grants = canonicalizeModelSelectorToGrant(pattern, availableModels, settingsObj);
			return grants.every(g => Object.hasOwn(accounts, g.slice(0, g.indexOf("/"))));
		});
		return {
			scope: { models: grantsMatchingAccounts, accounts },
			expandedModelPatterns: filteredExpanded.length > 0 ? filteredExpanded : grantsMatchingAccounts,
		};
	}

	// If none of the resolved models belong to a provider in `accounts`, check if `authStorage`
	// has concrete OAuth credentials for the model providers; otherwise fail closed.
	if (options.authStorage) {
		for (const grant of canonicalGrants) {
			const provider = grant.slice(0, grant.indexOf("/"));
			if (Object.hasOwn(accounts, provider)) continue;
			const rows = options.authStorage.credentials.list(provider);
			const identityKeys = rows
				.filter(row => row.credential.type === "oauth")
				.map(row => resolveCredentialIdentityKey(provider, row.credential))
				.filter((k): k is string => Boolean(k && k.trim().length > 0));
			if (identityKeys.length > 0) {
				accounts[provider] = [...new Set(identityKeys)];
			}
		}
	}

	const allCovered = canonicalGrants.every(grant => Object.hasOwn(accounts, grant.slice(0, grant.indexOf("/"))));
	if (!allCovered) {
		throw new Error(
			`Remote gateway scope error: resolved models (${canonicalGrants.join(", ")}) are not permitted by oauthAccountPools (${Object.keys(rawPools).join(", ")}).`,
		);
	}

	return {
		scope: { models: canonicalGrants, accounts },
		expandedModelPatterns: expandedPatterns,
	};
}

async function openGatewayTunnelForRun(
	target: SSHConnectionTarget,
	options: ExecutorOptions,
	customEnsureTunnel?: EnsureGatewayTunnelFn,
): Promise<{
	tunnel: RemoteGatewayTunnelHandle;
	expandedModelPatterns: string[];
}> {
	const { scope, expandedModelPatterns } = resolveRemoteGatewayScope(options);
	if (customEnsureTunnel) {
		const tunnel = await customEnsureTunnel(target, scope);
		return { tunnel, expandedModelPatterns };
	}
	const isMockedTransport = "mock" in buildRemoteCommand && typeof buildRemoteCommand.mock === "object";
	const tunnel = await ensureGatewayTunnel(target, scope, {
		...(isMockedTransport && !process.env.OMP_AUTH_GATEWAY_URL ? { skipLocalDaemons: true } : {}),
	});
	return { tunnel, expandedModelPatterns };
}

function emitFailedSubagentLifecycle(baseOptions: ExecutorOptions, aborted: boolean): void {
	emitSubagentFrame(baseOptions.eventBus, baseOptions.subagentEventBus, TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
		id: baseOptions.id,
		agent: baseOptions.agent.name,
		parentToolCallId: baseOptions.parentToolCallId,
		detached: baseOptions.detached,
		agentSource: baseOptions.agent.source,
		description: baseOptions.description,
		status: aborted ? "aborted" : "failed",
		sessionFile: baseOptions.sessionFile ?? undefined,
		index: baseOptions.index,
	});
}

/**
 * Execute an isolated subagent run on a remote host leased from {@link RemoteHostPool},
 * registering its `AgentRegistry` ref with `home: "remote:<host>"`, syncing the repository,
 * running `omp worker --stdio`, and re-placing once on another host ONLY when `host === "auto"`
 * and the spec is strictly idempotent.
 */
export async function executeLeasedRemoteSubprocess(opts: {
	pool: RemoteHostPool;
	lease: RemoteSlotLease;
	baseOptions: ExecutorOptions;
	repoRoot: string;
	artifactsDir: string;
	labels?: readonly string[];
	ensureGatewayTunnel?: EnsureGatewayTunnelFn;
	env?: Readonly<Record<string, string | undefined>>;
}): Promise<SingleResult> {
	const registry = AgentRegistry.global();
	const captured = await captureRemoteBaseline(opts.repoRoot);

	const runOnceOnLease = async (lease: RemoteSlotLease): Promise<RemoteWorkerOutcome & { workerStarted: boolean }> => {
		const homeTag = `remote:${lease.hostName}`;
		const ref = registry.register({
			id: opts.baseOptions.id,
			displayName: opts.baseOptions.description || opts.baseOptions.agent.name,
			kind: "sub",
			parentId: opts.baseOptions.parentAgentId ?? MAIN_AGENT_ID,
			session: null,
			sessionFile: opts.baseOptions.sessionFile ?? null,
			status: "running",
			home: homeTag,
			activity: `Running on ${homeTag}`,
			history: {
				agent: opts.baseOptions.agent.name,
				modelRole: opts.baseOptions.modelRole,
			},
		});

		const runStart = Date.now();
		let shipMs = 0;
		let tunnel: RemoteGatewayTunnelHandle | undefined;
		let workerStarted = false;
		try {
			const { tunnel: openedTunnel, expandedModelPatterns } = await openGatewayTunnelForRun(
				lease.target,
				opts.baseOptions,
				opts.ensureGatewayTunnel,
			);
			tunnel = openedTunnel;

			const synced = await syncRepoToRemote({
				target: lease.target,
				repoRoot: opts.repoRoot,
				runId: opts.baseOptions.id,
				settings: opts.baseOptions.settings,
				captured,
				signal: opts.baseOptions.signal,
			});
			shipMs = synced.shipMs;
			opts.pool.markWarm(lease.hostName, synced.repoKey, synced.lockfileHash);

			const spec = buildRemoteRunSpec(
				{
					...opts.baseOptions,
					modelOverride: expandedModelPatterns,
				},
				{
					repoKey: synced.repoKey,
					baseRef: synced.baseRef,
					baseSha: synced.baseSha,
					baselinePatch: synced.baselinePatch,
					baselinePatchPath: synced.baselinePatchPath,
					baselinePatchSha: synced.baselinePatchSha,
					baseline: synced.baselinePatchPath ? undefined : synced.baselinePayload,
					setupCommands: synced.setupCommands,
					lockfileHash: synced.lockfileHash,
				},
			);

			workerStarted = true;
			const outcome = await runOnRemoteWorker({
				target: lease.target,
				spec,
				command: lease.setting.command,
				env: {
					...(process.env.OMP_REMOTE_WORK_DIR ? { OMP_REMOTE_WORK_DIR: process.env.OMP_REMOTE_WORK_DIR } : {}),
					...tunnel.env,
					...(opts.env ?? {}),
				},
				artifactsDir: opts.artifactsDir,
				repoRoot: opts.repoRoot,
				settings: opts.baseOptions.settings,
				signal: opts.baseOptions.signal,
				eventBus: opts.baseOptions.eventBus,
				subagentEventBus: opts.baseOptions.subagentEventBus,
				onProgress: opts.baseOptions.onProgress,
			});

			if (outcome.lost) {
				registry.setStatus(opts.baseOptions.id, ref.sessionFile ? "parked" : "aborted", ref);
			} else if (outcome.result.aborted) {
				registry.setStatus(opts.baseOptions.id, "aborted", ref);
			} else {
				registry.markResultAccepted(opts.baseOptions.id, ref);
				registry.setStatus(opts.baseOptions.id, "parked", ref);
			}

			return { ...outcome, workerStarted };
		} catch (error) {
			registry.setStatus(opts.baseOptions.id, ref.sessionFile ? "parked" : "aborted", ref);
			const msg = error instanceof Error ? error.message : String(error);
			const spec = buildRemoteRunSpec(opts.baseOptions, {
				repoKey: captured.repoKey,
				baseRef: `refs/omp/run/${opts.baseOptions.id}`,
			});
			return {
				result: buildRemoteFailureResult(spec, msg, runStart, Boolean(opts.baseOptions.signal?.aborted)),
				lost: false,
				workerStarted,
			};
		} finally {
			await tunnel?.close().catch(() => undefined);
			lease.release({
				runMs: Math.max(0, Date.now() - runStart),
				shipMs,
			});
		}
	};

	const firstOutcome = await runOnceOnLease(opts.lease);
	if (!firstOutcome.lost || opts.baseOptions.signal?.aborted) {
		if (!firstOutcome.workerStarted && firstOutcome.result.exitCode !== 0) {
			emitFailedSubagentLifecycle(opts.baseOptions, Boolean(firstOutcome.result.aborted));
		}
		return firstOutcome.result;
	}

	const isIdempotent = buildRemoteRunSpec(opts.baseOptions, {
		repoKey: captured.repoKey,
		baseRef: `refs/omp/run/${opts.baseOptions.id}`,
	}).idempotent;

	const requestedHost = opts.baseOptions.host?.trim() ?? "auto";
	if (isIdempotent && requestedHost === "auto") {
		// Re-place on another available host only when host === "auto", respecting labels and slots.
		const requiredLabels = opts.labels ?? [];
		const otherCandidates = opts.pool.hosts().filter(h => {
			if (
				h.name === opts.lease.hostName ||
				h.draining ||
				!h.probed ||
				Boolean(h.probeError) ||
				h.slots <= 0 ||
				h.inFlight >= h.slots
			) {
				return false;
			}
			if (requiredLabels.length > 0) {
				const hostLabels = new Set(h.setting.labels ?? []);
				for (const reqLabel of requiredLabels) {
					if (!hostLabels.has(reqLabel)) return false;
				}
			}
			return true;
		});
		const { chosen } = opts.pool.rankCandidates(otherCandidates, captured.repoKey);
		const fallbackLease = chosen
			? opts.pool
					.reserve(chosen.name, {
						repoKey: captured.repoKey,
						lockfileHash: captured.lockfileHash,
					})
					?.claim()
			: undefined;
		if (fallbackLease) {
			const retryOutcome = await runOnceOnLease(fallbackLease);
			if (retryOutcome.lost || (!retryOutcome.workerStarted && retryOutcome.result.exitCode !== 0)) {
				emitFailedSubagentLifecycle(opts.baseOptions, Boolean(retryOutcome.result.aborted));
			}
			return retryOutcome.result;
		}
	}

	emitFailedSubagentLifecycle(opts.baseOptions, false);
	return firstOutcome.result;
}
