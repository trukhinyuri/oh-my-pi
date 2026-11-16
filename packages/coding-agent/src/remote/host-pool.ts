import { logger, ptree } from "@oh-my-pi/pi-utils";
import { VERSION } from "@oh-my-pi/pi-utils/dirs";
import type { SSHHost } from "../capability/ssh";
import type { ScopeLike } from "../config/registry";
import { buildRemoteCommand, ensureConnection, type SSHConnectionTarget } from "../ssh/connection-manager";
import { quotePosixArgument } from "../utils/shell-quote";
import { quoteRemoteWorkRootExpr } from "./repo-sync";
import {
	cfgRemoteEnabled,
	cfgRemoteHosts,
	cfgRemoteLocalThreshold,
	cfgRemotePlacement,
	cfgRemoteWaitForWarmMs,
	type RemoteHostSetting,
	remoteHostToSshTarget,
} from "./settings";

const DEFAULT_PROBE_TIMEOUT_MS = 15_000;
/** Default expected subagent duration (60 s) when no history has been recorded yet. */
const DEFAULT_EXPECTED_RUN_MS = 60_000;

export interface HostProbeResult {
	ompVersion: string;
	nproc: number;
	memGb: number;
	home: string;
	repoWarm: boolean;
	depsWarm: boolean;
}

export interface HostTimingSample {
	runMs: number;
	shipMs: number;
	setupMs: number;
}

export interface RemoteHostState {
	name: string;
	setting: RemoteHostSetting;
	target: SSHConnectionTarget;
	probed: boolean;
	probeError?: string;
	ompVersion?: string;
	nproc: number;
	memGb: number;
	slots: number;
	home?: string;
	inFlight: number;
	reserved: number;
	draining: boolean;
	warmRepos: Set<string>;
	warmDeps: Set<string>;
	history: HostTimingSample[];
}

export interface RemoteSlotLease {
	readonly hostName: string;
	readonly target: SSHConnectionTarget;
	readonly setting: RemoteHostSetting;
	readonly home?: string;
	readonly repoWarm: boolean;
	readonly depsWarm: boolean;
	release(timing?: Partial<HostTimingSample>): void;
}

export interface RemoteSlotReservation {
	readonly id: string;
	readonly hostName: string;
	readonly target: SSHConnectionTarget;
	readonly setting: RemoteHostSetting;
	readonly repoWarm: boolean;
	readonly depsWarm: boolean;
	readonly cancelled: boolean;
	claim(): RemoteSlotLease | undefined;
	cancel(): void;
}

export interface RemotePlacementRequest {
	/** Specific host name, or `"auto"` for policy-driven placement. */
	host: string | "auto";
	/** Repository key (`sha256(repoRoot)`). */
	repoKey?: string;
	/** Lockfile hash for dependency cache warmth check. */
	lockfileHash?: string;
	/** Required host labels. */
	labels?: readonly string[];
	/** Current number of local runs in flight (for `local-first` threshold). */
	localInFlight?: number;
	/** Optional caller estimate of expected run duration in ms. */
	expectedRunMs?: number;
	signal?: AbortSignal;
}

export interface RemoteHostPoolOptions {
	settings: ScopeLike;
	sshHosts?: () => readonly SSHHost[];
	expectedOmpVersion?: string;
	probeTimeoutMs?: number;
	rng?: () => number;
	localInFlight?: () => number;
}

/**
 * Compute worker slot count from probed CPU cores and RAM in GiB:
 * `slots = min(floor(nproc / 2), floor(memGb / 3))` unless overridden in settings.
 */
export function computeHostSlots(nproc: number, memGb: number, configuredSlots?: number): number {
	if (configuredSlots !== undefined && Number.isSafeInteger(configuredSlots) && configuredSlots > 0) {
		return configuredSlots;
	}
	return Math.max(0, Math.min(Math.floor(nproc / 2), Math.floor(memGb / 3)));
}

const OMP_EXACT_VERSION_RE = /^(?:(?:omp|oh-my-pi)(?:[\s/]+v?)|v)?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/i;
const UNSAFE_COMMAND_METACHAR_RE = /[;|&`<>\\\n\r]|\$\(/;

/**
 * Format a remote `omp` command string for safe invocation inside `sh -c`:
 * - Single executable names or file paths (even with spaces) are POSIX single-quoted.
 * - Multi-token launcher commands (`bun <script>`, `env VAR=val ...`) are validated against shell metacharacters.
 */
export function formatRemoteOmpCommand(rawCommand?: string): string {
	const trimmed = rawCommand?.trim() || "omp";
	if (UNSAFE_COMMAND_METACHAR_RE.test(trimmed)) {
		throw new Error(`Unsafe characters in remote omp command: ${trimmed}`);
	}
	if (!/\s/.test(trimmed) || trimmed.startsWith("/") || trimmed.startsWith("./") || trimmed.startsWith("../")) {
		return quotePosixArgument(trimmed);
	}
	return trimmed;
}

/** Parse the exact `<major>.<minor>.<patch>` version from an `omp --version` line. */
export function parseOmpExactVersion(versionText: string): string | undefined {
	const match = OMP_EXACT_VERSION_RE.exec(versionText.trim());
	return match?.[1];
}

/** Parse `<major>.<minor>` from an `omp --version` string (e.g. `omp/18.17.0` -> `18.17`). */
export function parseOmpMajorMinor(versionText: string): string | undefined {
	const exact = parseOmpExactVersion(versionText);
	if (!exact) return undefined;
	const match = /^(\d+\.\d+)/.exec(exact);
	return match?.[1];
}

/** Check whether the remote `omp --version` output matches the coordinator's exact version. */
export function hasOmpVersionParity(remoteVersion: string, expectedVersion: string = VERSION): boolean {
	const remoteExact = parseOmpExactVersion(remoteVersion);
	const expectedExact = parseOmpExactVersion(expectedVersion);
	return Boolean(remoteExact && expectedExact && remoteExact === expectedExact);
}

function median(values: readonly number[]): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

let nextReservationSeq = 1;

/**
 * Pool of SSH-attached remote worker hosts.
 *
 * Implements:
 * - On-demand probing over the multiplexed SSH ControlMaster (`omp --version`, `nproc`, memory, mirror/deps warmth)
 * - Capacity calculation: `slots = min(floor(nproc/2), floor(memGB/3))` unless configured
 * - Local-first threshold (`remote.localThreshold`) and compute/communication gating (`expectedRunMs >= 2 * (shipMs + setupMs)`)
 * - Ranking by `(repoWarm desc, inFlight/slots asc)` with a random top-2 tie-break (Power of Two Choices)
 * - Bounded delay-scheduling wait (`remote.waitForWarmMs`) when all warm hosts for `repoKey` are busy
 * - Sparrow-style late binding (`reserve` -> `claim` / proactive `cancel`)
 * - Live host table hot-add and drain-on-removal
 */
export class RemoteHostPool {
	readonly #options: RemoteHostPoolOptions;
	readonly #hosts = new Map<string, RemoteHostState>();
	readonly #reservations = new Map<string, { hostName: string; claimed: boolean; cancelled: boolean }>();
	readonly #slotWaiters = new Set<() => void>();
	#localInFlightCount = 0;
	readonly #unsubscribeSettings: () => void;

	constructor(options: RemoteHostPoolOptions) {
		this.#options = options;
		this.syncHosts();
		this.#unsubscribeSettings = cfgRemoteHosts.listen(this.#options.settings, () => {
			this.syncHosts();
		});
	}

	dispose(): void {
		this.#unsubscribeSettings();
	}

	/** Synchronize the live host table with `remote.hosts` (and `ssh.json` worker hosts). */
	syncHosts(): void {
		const configured = cfgRemoteHosts.get(this.#options.settings);
		const sshHosts = this.#options.sshHosts?.() ?? [];
		const desired = new Map<string, RemoteHostSetting>();

		for (const entry of configured) {
			const name = entry.name.trim();
			if (!name) continue;
			desired.set(name, { ...entry, name });
		}
		for (const sshHost of sshHosts) {
			if (sshHost.worker && !desired.has(sshHost.name)) {
				desired.set(sshHost.name, {
					name: sshHost.name,
					ssh: sshHost.name,
					slots: sshHost.slots,
					labels: sshHost.labels,
					enabled: true,
					command: sshHost.command,
				});
			}
		}

		// Mark removed or disabled hosts as draining (or remove immediately when idle).
		for (const [name, state] of this.#hosts.entries()) {
			const next = desired.get(name);
			if (!next || next.enabled === false) {
				this.#cancelUnclaimedReservationsForHost(name);
				if (state.inFlight > 0) {
					state.draining = true;
					state.setting = next ?? { ...state.setting, enabled: false };
				} else {
					this.#hosts.delete(name);
				}
			}
		}

		// Add new hosts (unprobed until next placement) or update existing host settings live.
		for (const [name, setting] of desired.entries()) {
			if (setting.enabled === false) continue;
			const target = remoteHostToSshTarget(setting, sshHosts);
			const existing = this.#hosts.get(name);
			if (!existing) {
				this.#hosts.set(name, {
					name,
					setting,
					target,
					probed: false,
					nproc: 0,
					memGb: 0,
					slots: setting.slots ?? 0,
					inFlight: 0,
					reserved: 0,
					draining: false,
					warmRepos: new Set(),
					warmDeps: new Set(),
					history: [],
				});
				continue;
			}
			const sshChanged = existing.setting.ssh !== setting.ssh || existing.setting.command !== setting.command;
			existing.setting = setting;
			existing.target = target;
			existing.draining = false;
			if (sshChanged) {
				existing.probed = false;
			} else if (existing.probed) {
				existing.slots = computeHostSlots(existing.nproc, existing.memGb, setting.slots);
			} else if (setting.slots !== undefined) {
				existing.slots = setting.slots;
			}
		}
	}

	/** Track a local subagent run for the `local-first` threshold. */
	beginLocalRun(): () => void {
		this.#localInFlightCount++;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.#localInFlightCount--;
		};
	}

	get localInFlight(): number {
		return (this.#options.localInFlight?.() ?? 0) + this.#localInFlightCount;
	}

	/** Snapshot of all currently tracked hosts (including draining ones). */
	hosts(): RemoteHostState[] {
		this.syncHosts();
		return [...this.#hosts.values()];
	}

	/** Look up state for a single host by name. */
	getHost(name: string): RemoteHostState | undefined {
		this.syncHosts();
		return this.#hosts.get(name);
	}

	/** Mark a repo mirror (and optional lockfile deps) as warm on `hostName`. */
	markWarm(hostName: string, repoKey: string, lockfileHash?: string): void {
		const state = this.#hosts.get(hostName);
		if (!state) return;
		state.warmRepos.add(repoKey);
		if (lockfileHash) state.warmDeps.add(`${repoKey}:${lockfileHash}`);
	}

	/** Record a timing sample (`runMs`, `shipMs`, `setupMs`) for `hostName`. */
	recordTiming(hostName: string, sample: Partial<HostTimingSample>): void {
		const state = this.#hosts.get(hostName);
		if (!state) return;
		state.history.push({
			runMs: Math.max(0, sample.runMs ?? DEFAULT_EXPECTED_RUN_MS),
			shipMs: Math.max(0, sample.shipMs ?? 0),
			setupMs: Math.max(0, sample.setupMs ?? 0),
		});
		if (state.history.length > 32) state.history.shift();
	}

	/** Expected run time and shipping+setup overhead for `state` from recorded history. */
	expectedTimings(
		state: RemoteHostState,
		repoKey?: string,
		lockfileHash?: string,
		callerExpectedRunMs?: number,
	): { expectedRunMs: number; shipMs: number; setupMs: number } {
		if (state.history.length === 0) {
			return {
				expectedRunMs: callerExpectedRunMs ?? DEFAULT_EXPECTED_RUN_MS,
				shipMs: 0,
				setupMs: 0,
			};
		}
		const expectedRunMs = callerExpectedRunMs ?? median(state.history.map(h => h.runMs));
		const shipMs = median(state.history.map(h => h.shipMs));
		const depsAlreadyWarm = Boolean(repoKey && lockfileHash && state.warmDeps.has(`${repoKey}:${lockfileHash}`));
		const setupMs = depsAlreadyWarm ? 0 : median(state.history.map(h => h.setupMs));
		return { expectedRunMs, shipMs, setupMs };
	}

	/**
	 * Probe `hostName` over the multiplexed SSH connection:
	 * checks `omp --version` parity, `nproc`, total memory in GiB, and mirror/deps warmth.
	 */
	async probeHost(
		hostName: string,
		opts: { repoKey?: string; lockfileHash?: string; signal?: AbortSignal } = {},
	): Promise<RemoteHostState | undefined> {
		const state = this.#hosts.get(hostName);
		if (!state || state.draining) return undefined;
		try {
			const ompCmd = formatRemoteOmpCommand(state.setting.command);
			const workRootExpr = quoteRemoteWorkRootExpr();
			const safeRepoKey = opts.repoKey ? opts.repoKey.replace(/[^a-zA-Z0-9._-]/g, "") : "";
			const safeLockHash = opts.lockfileHash ? opts.lockfileHash.replace(/[^a-zA-Z0-9._-]/g, "") : "";

			const script = [
				`work_root=${workRootExpr}`,
				`ver=$(${ompCmd} --version 2>/dev/null | head -n 1 || true)`,
				`whelp=$(${ompCmd} worker --help 2>&1 || true)`,
				`case "$whelp" in *--stdio*) wcap=1 ;; *) wstdio=$(${ompCmd} worker --stdio </dev/null 2>/dev/null | head -n 1 || true); case "$wstdio" in *'"type":"ready"'*) wcap=1 ;; *) wcap=0 ;; esac ;; esac`,
				`cores=$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 4)`,
				`mem=$(awk '/MemTotal:/ { printf "%d", int($2 / 1048576) }' /proc/meminfo 2>/dev/null || true)`,
				`if [ -z "$mem" ] || [ "$mem" = "0" ]; then mem=$(sysctl -n hw.memsize 2>/dev/null | awk '{ printf "%d", int($1 / 1073741824) }' || true); fi`,
				`if [ -z "$mem" ] || [ "$mem" = "0" ]; then mem=12; fi`,
				safeRepoKey
					? `if [ -d "$work_root/mirrors/${safeRepoKey}.git" ]; then rwarm=1; else rwarm=0; fi`
					: `rwarm=0`,
				safeRepoKey && safeLockHash
					? `if [ -d "$work_root/deps/${safeRepoKey}/${safeLockHash}" ]; then dwarm=1; else dwarm=0; fi`
					: `dwarm=0`,
				`printf 'OMP_PROBE\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$ver" "$cores" "$mem" "$rwarm" "$dwarm" "$HOME" "$wcap"`,
			].join("; ");

			await ensureConnection(state.target);
			const args = await buildRemoteCommand(state.target, `sh -c ${quotePosixArgument(script)}`);
			using child = ptree.spawn(["ssh", ...args], {
				signal: ptree.combineSignals(opts.signal, this.#options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS),
			});
			const stdout = new TextDecoder("utf-8").decode(await child.bytes());
			await child.exitedCleanly;

			const line = stdout
				.split("\n")
				.map(l => l.trim())
				.find(l => l.startsWith("OMP_PROBE\t"));
			if (!line) {
				state.probed = true;
				state.probeError = `Probe output missing OMP_PROBE marker from ${hostName}`;
				return state;
			}
			const [
				,
				rawVer = "",
				rawCores = "0",
				rawMem = "0",
				rawRwarm = "0",
				rawDwarm = "0",
				rawHome = "",
				rawWcap = "0",
			] = line.split("\t");
			const expectedVersion = this.#options.expectedOmpVersion ?? VERSION;
			if (!hasOmpVersionParity(rawVer, expectedVersion)) {
				state.probed = true;
				state.ompVersion = rawVer;
				state.probeError = `omp version mismatch on ${hostName}: remote="${rawVer}", expected exact version "${expectedVersion}"`;
				return state;
			}
			if (rawWcap !== "1") {
				state.probed = true;
				state.ompVersion = rawVer;
				state.probeError = `omp on ${hostName} (version "${rawVer}") does not support 'omp worker --stdio' protocol`;
				return state;
			}
			const nproc = Math.max(1, Number.parseInt(rawCores, 10) || 1);
			const memGb = Math.max(1, Number.parseInt(rawMem, 10) || 1);
			state.probed = true;
			state.probeError = undefined;
			state.ompVersion = parseOmpExactVersion(rawVer) ?? rawVer;
			state.nproc = nproc;
			state.memGb = memGb;
			state.home = rawHome || state.home;
			state.slots = computeHostSlots(nproc, memGb, state.setting.slots);
			if (opts.repoKey) {
				if (rawRwarm === "1") state.warmRepos.add(opts.repoKey);
				if (opts.lockfileHash && rawDwarm === "1") {
					state.warmDeps.add(`${opts.repoKey}:${opts.lockfileHash}`);
				}
			}
			return state;
		} catch (error) {
			state.probed = true;
			state.probeError = error instanceof Error ? error.message : String(error);
			logger.debug("Remote host probe failed", { host: hostName, error: state.probeError });
			return state;
		}
	}

	/** Probe all unprobed active hosts concurrently. */
	async ensureProbed(opts: { repoKey?: string; lockfileHash?: string; signal?: AbortSignal } = {}): Promise<void> {
		this.syncHosts();
		const toProbe = [...this.#hosts.values()].filter(state => !state.draining && !state.probed);
		if (toProbe.length === 0) return;
		await Promise.all(toProbe.map(state => this.probeHost(state.name, opts)));
	}

	/**
	 * Rank candidate hosts by `(repoWarm desc, inFlight/slots asc)` and pick a winner
	 * using a random top-2 tie-break among tied top candidates.
	 */
	rankCandidates(
		candidates: readonly RemoteHostState[],
		repoKey?: string,
	): { ordered: RemoteHostState[]; chosen?: RemoteHostState } {
		if (candidates.length === 0) return { ordered: [], chosen: undefined };
		const ordered = [...candidates].sort((a, b) => {
			const warmA = repoKey && a.warmRepos.has(repoKey) ? 1 : 0;
			const warmB = repoKey && b.warmRepos.has(repoKey) ? 1 : 0;
			if (warmA !== warmB) return warmB - warmA;
			const ratioA = a.slots > 0 ? a.inFlight / a.slots : Number.POSITIVE_INFINITY;
			const ratioB = b.slots > 0 ? b.inFlight / b.slots : Number.POSITIVE_INFINITY;
			const ratioDiff = ratioA - ratioB;
			if (Math.abs(ratioDiff) > 1e-9) return ratioDiff;
			return a.name.localeCompare(b.name);
		});

		if (ordered.length >= 2) {
			const first = ordered[0]!;
			const second = ordered[1]!;
			const sameWarm =
				Boolean(repoKey && first.warmRepos.has(repoKey)) === Boolean(repoKey && second.warmRepos.has(repoKey));
			const ratioFirst = first.slots > 0 ? first.inFlight / first.slots : Number.POSITIVE_INFINITY;
			const ratioSecond = second.slots > 0 ? second.inFlight / second.slots : Number.POSITIVE_INFINITY;
			const sameRatio = Math.abs(ratioFirst - ratioSecond) <= 1e-9;
			if (sameWarm && sameRatio) {
				const rng = this.#options.rng ?? Math.random;
				const pickIndex = rng() < 0.5 ? 0 : 1;
				const chosen = ordered[pickIndex]!;
				if (pickIndex === 1) {
					ordered[0] = second;
					ordered[1] = first;
				}
				return { ordered, chosen };
			}
		}

		return { ordered, chosen: ordered[0] };
	}

	/**
	 * Create a late-binding reservation on `hostName`. The slot is only occupied when
	 * {@link RemoteSlotReservation.claim} is called; call {@link RemoteSlotReservation.cancel}
	 * to proactively release an unused probe reservation.
	 */
	reserve(
		hostName: string,
		opts: { repoKey?: string; lockfileHash?: string; siblingReservations?: RemoteSlotReservation[] } = {},
	): RemoteSlotReservation | undefined {
		const state = this.#hosts.get(hostName);
		if (!state || state.draining || state.probeError || state.slots <= 0 || state.inFlight >= state.slots) {
			return undefined;
		}
		const id = `res-${nextReservationSeq++}`;
		const record = { hostName, claimed: false, cancelled: false };
		this.#reservations.set(id, record);
		state.reserved++;

		const reservation: RemoteSlotReservation = {
			id,
			hostName,
			target: state.target,
			setting: state.setting,
			repoWarm: Boolean(opts.repoKey && state.warmRepos.has(opts.repoKey)),
			depsWarm: Boolean(
				opts.repoKey && opts.lockfileHash && state.warmDeps.has(`${opts.repoKey}:${opts.lockfileHash}`),
			),
			get cancelled() {
				return record.cancelled;
			},
			claim: (): RemoteSlotLease | undefined => {
				if (record.cancelled || record.claimed) return undefined;
				const current = this.#hosts.get(hostName);
				if (!current || current.draining || current.probeError || current.inFlight >= current.slots) {
					this.#releaseReservationRecord(id);
					return undefined;
				}
				record.claimed = true;
				current.reserved = Math.max(0, current.reserved - 1);
				current.inFlight++;
				this.#reservations.delete(id);

				// Proactively cancel any leftover sibling reservations in the same batch.
				if (opts.siblingReservations) {
					for (const sibling of opts.siblingReservations) {
						if (sibling.id !== id) sibling.cancel();
					}
				}

				let released = false;
				return {
					hostName: current.name,
					target: current.target,
					setting: current.setting,
					home: current.home,
					repoWarm: Boolean(opts.repoKey && current.warmRepos.has(opts.repoKey)),
					depsWarm: Boolean(
						opts.repoKey && opts.lockfileHash && current.warmDeps.has(`${opts.repoKey}:${opts.lockfileHash}`),
					),
					release: (timing?: Partial<HostTimingSample>) => {
						if (released) return;
						released = true;
						current.inFlight = Math.max(0, current.inFlight - 1);
						if (
							timing &&
							(timing.runMs !== undefined || timing.shipMs !== undefined || timing.setupMs !== undefined)
						) {
							this.recordTiming(current.name, timing);
						}
						if (current.draining && current.inFlight === 0) {
							this.#cancelUnclaimedReservationsForHost(current.name);
							this.#hosts.delete(current.name);
						}
						this.#notifySlotWaiters();
					},
				};
			},
			cancel: (): void => {
				this.#releaseReservationRecord(id);
			},
		};
		return reservation;
	}

	/**
	 * Place a remote run according to policy:
	 * - Explicit `host`: probes if needed and claims a slot on that host (waiting if warm and busy).
	 * - `host: "auto"`: checks `remote.localThreshold` (when `remote.placement === "local-first"`),
	 *   filters by compute/communication ratio (`expectedRunMs >= 2 * (shipMs + setupMs)`),
	 *   applies delay scheduling (`remote.waitForWarmMs`) if warm hosts exist but are full,
	 *   ranks by `(repoWarm, inFlight/slots)` with random top-2 tie-break, and late-binds via `reserve`/`claim`.
	 */
	async place(request: RemotePlacementRequest): Promise<RemoteSlotLease | undefined> {
		if (!cfgRemoteEnabled.get(this.#options.settings)) return undefined;
		await this.ensureProbed({
			repoKey: request.repoKey,
			lockfileHash: request.lockfileHash,
			signal: request.signal,
		});

		if (request.host !== "auto") {
			const explicit = this.#hosts.get(request.host);
			if (!explicit || explicit.draining || explicit.probeError || explicit.slots <= 0) {
				return undefined;
			}
			if (request.labels && request.labels.length > 0) {
				const hostLabels = new Set(explicit.setting.labels ?? []);
				for (const reqLabel of request.labels) {
					if (!hostLabels.has(reqLabel)) return undefined;
				}
			}
			if (explicit.inFlight >= explicit.slots) {
				const waitMs = cfgRemoteWaitForWarmMs.get(this.#options.settings);
				if (waitMs > 0) {
					await this.#waitForSlot(
						() => explicit.inFlight < explicit.slots && !explicit.draining,
						waitMs,
						request.signal,
					);
				}
			}
			const res = this.reserve(explicit.name, {
				repoKey: request.repoKey,
				lockfileHash: request.lockfileHash,
			});
			return res?.claim();
		}

		const placementPolicy = cfgRemotePlacement.get(this.#options.settings);
		const localThreshold = cfgRemoteLocalThreshold.get(this.#options.settings);
		const localLoad = request.localInFlight ?? this.localInFlight;
		if (placementPolicy === "local-first" && localLoad < localThreshold) {
			return undefined;
		}

		const matchesBasic = (state: RemoteHostState): boolean => {
			if (state.draining || !state.probed || state.probeError || state.slots <= 0) return false;
			if (request.labels && request.labels.length > 0) {
				const hostLabels = new Set(state.setting.labels ?? []);
				for (const reqLabel of request.labels) {
					if (!hostLabels.has(reqLabel)) return false;
				}
			}
			const { expectedRunMs, shipMs, setupMs } = this.expectedTimings(
				state,
				request.repoKey,
				request.lockfileHash,
				request.expectedRunMs,
			);
			const transferCost = shipMs + setupMs;
			if (transferCost > 0 && expectedRunMs < 2 * transferCost) {
				return false;
			}
			return true;
		};

		let allEligible = [...this.#hosts.values()].filter(matchesBasic);
		if (allEligible.length === 0) return undefined;

		let available = allEligible.filter(state => state.inFlight < state.slots);
		const anyWarmEligible = Boolean(request.repoKey && allEligible.some(s => s.warmRepos.has(request.repoKey!)));
		const anyWarmAvailable = Boolean(request.repoKey && available.some(s => s.warmRepos.has(request.repoKey!)));

		// Delay scheduling: if at least one warm host exists for this repo but all warm hosts
		// are currently full, wait up to `remote.waitForWarmMs` before falling back to a cold host.
		if (anyWarmEligible && !anyWarmAvailable) {
			const waitMs = cfgRemoteWaitForWarmMs.get(this.#options.settings);
			if (waitMs > 0) {
				await this.#waitForSlot(
					() =>
						[...this.#hosts.values()].some(
							state =>
								matchesBasic(state) &&
								Boolean(request.repoKey && state.warmRepos.has(request.repoKey)) &&
								state.inFlight < state.slots,
						),
					waitMs,
					request.signal,
				);
				allEligible = [...this.#hosts.values()].filter(matchesBasic);
				available = allEligible.filter(state => state.inFlight < state.slots);
			}
		}

		if (available.length === 0) return undefined;

		const { ordered } = this.rankCandidates(available, request.repoKey);
		const topCandidates = ordered.slice(0, 2);
		const reservations: RemoteSlotReservation[] = [];
		for (const candidate of topCandidates) {
			const res = this.reserve(candidate.name, {
				repoKey: request.repoKey,
				lockfileHash: request.lockfileHash,
				siblingReservations: reservations,
			});
			if (res) reservations.push(res);
		}
		for (const res of reservations) {
			const lease = res.claim();
			if (lease) return lease;
		}
		for (const res of reservations) res.cancel();
		return undefined;
	}

	#releaseReservationRecord(id: string): void {
		const record = this.#reservations.get(id);
		if (!record) return;
		this.#reservations.delete(id);
		if (!record.cancelled && !record.claimed) {
			record.cancelled = true;
			const state = this.#hosts.get(record.hostName);
			if (state) state.reserved = Math.max(0, state.reserved - 1);
		}
	}

	#cancelUnclaimedReservationsForHost(hostName: string): void {
		for (const [id, record] of [...this.#reservations.entries()]) {
			if (record.hostName === hostName && !record.claimed) {
				this.#releaseReservationRecord(id);
			}
		}
	}

	#notifySlotWaiters(): void {
		for (const wake of [...this.#slotWaiters]) {
			wake();
		}
	}

	async #waitForSlot(predicate: () => boolean, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
		if (predicate()) return true;
		if (signal?.aborted || timeoutMs <= 0) return false;
		const { promise, resolve } = Promise.withResolvers<boolean>();
		let settled = false;
		const finish = (result: boolean) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			this.#slotWaiters.delete(onWake);
			signal?.removeEventListener("abort", onAbort);
			resolve(result);
		};
		const onWake = () => {
			if (predicate()) finish(true);
		};
		const onAbort = () => finish(false);
		const timer = setTimeout(() => finish(predicate()), timeoutMs);
		timer.unref?.();
		this.#slotWaiters.add(onWake);
		signal?.addEventListener("abort", onAbort, { once: true });
		return promise;
	}
}

let processRemotePool: RemoteHostPool | undefined;
let processRemotePoolSettings: ScopeLike | undefined;
let testRemotePool: RemoteHostPool | undefined;

/** Return the process-wide {@link RemoteHostPool} for `settings` (or test override). */
export function remoteHostPool(settings: ScopeLike): RemoteHostPool {
	if (testRemotePool) return testRemotePool;
	if (!processRemotePool || processRemotePoolSettings !== settings) {
		processRemotePoolSettings = settings;
		processRemotePool = new RemoteHostPool({ settings });
	} else {
		processRemotePool.syncHosts();
	}
	return processRemotePool;
}

/** Tests only: override the process-wide {@link RemoteHostPool}. */
export function setRemoteHostPoolForTests(pool: RemoteHostPool | undefined): void {
	testRemotePool = pool;
}
