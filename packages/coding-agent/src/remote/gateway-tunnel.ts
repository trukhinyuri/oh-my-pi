/**
 * SSH reverse-tunnel + per-run scoped client token for `omp auth-gateway`.
 *
 * Ensures that a local `omp auth-broker` and `omp auth-gateway` are running on
 * loopback (`127.0.0.1`), mints a unique per-run scoped client bearer whose
 * SHA-256 digest is atomically persisted in the gateway's `--clients` file
 * under a cross-process file lock, and opens an OpenSSH ControlMaster reverse
 * port-forward (`ssh -O forward -R 127.0.0.1:<remotePort>:127.0.0.1:<gatewayPort>`)
 * to the remote host.
 *
 * Credentials never leave the coordinator host (`ai`): the remote `omp`
 * receives only `OMP_REMOTE_GATEWAY` and `OMP_REMOTE_GATEWAY_TOKEN` via its
 * process environment (never in the tunnel argv or in remote credential files),
 * and `close()` (as well as process-exit postmortem cleanup) revokes the client
 * entry from `clients.json` and cancels the reverse forward without killing
 * reused or user-owned services.
 */

import { spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as path from "node:path";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { AuthBrokerClient, DEFAULT_AUTH_BROKER_BIND } from "@oh-my-pi/pi-ai/auth-broker";
import { type AuthGatewayClient, parseAuthGatewayClients } from "@oh-my-pi/pi-ai/auth-gateway/clients";
import { DEFAULT_AUTH_GATEWAY_BIND } from "@oh-my-pi/pi-ai/auth-gateway/types";
import { type GeneratedProvider, getBundledModels, getBundledProviders } from "@oh-my-pi/pi-catalog/models";
import { DEFAULT_MODEL_PER_PROVIDER } from "@oh-my-pi/pi-catalog/provider-models";
import {
	MAX_THINKING_SUFFIX_OPTIONS,
	splitThinkingSuffix,
	splitUpstreamRouting,
} from "@oh-my-pi/pi-tui/overlays/model-selector";
import {
	getRemoteDir,
	isEnoent,
	isRecord,
	logger,
	postmortem,
	ptree,
	withFileLock,
	withFileLockSync,
} from "@oh-my-pi/pi-utils";
import type { Subprocess } from "bun";
import * as capability from "../capability";
import { type SSHHost, sshCapability } from "../capability/ssh";
import { generateToken, readTokenFile } from "../cli/token-file";
import { normalizeModelPatternList, parseModelPattern, resolveConfiguredModelPatterns } from "../config/model-resolver";
import type { Settings } from "../config/settings";
import {
	getAuthBrokerTokenFilePath,
	REMOTE_GATEWAY_TOKEN_ENV,
	REMOTE_GATEWAY_URL_ENV,
	resolveAuthBrokerConfig,
} from "../session/auth-broker-config";
import * as connectionManager from "../ssh/connection-manager";
import type { SSHConnectionTarget } from "../ssh/connection-manager";
import { resolveCliEntryCmd, workerEnvFromParent } from "../subprocess/worker-client";

export { REMOTE_GATEWAY_TOKEN_ENV, REMOTE_GATEWAY_URL_ENV };

/** Header sent on internal gateway readiness/identity probes. */
export const GATEWAY_PROBE_HEADER = "x-omp-gateway-probe";

/** Per-run model and OAuth account scope enforced by `omp auth-gateway`. */
export interface GatewayTunnelScope {
	/**
	 * Allowed canonical `provider/id` or `provider/*` model grants. Must be a
	 * non-empty list; missing, empty, wildcard (`*`), role-alias (`@role`), or
	 * unstripped (`:thinkingLevel` / `@upstream`) grants are rejected.
	 */
	models?: string[];
	/**
	 * Provider id -> allowed OAuth `identityKey` values. When present, also acts
	 * as a provider allow-list on the gateway.
	 */
	accounts?: Record<string, string[]>;
}

/** Active reverse tunnel + scoped token handle returned by {@link ensureGatewayTunnel}. */
export interface GatewayTunnelHandle {
	/**
	 * Environment variables for the remote `omp` process
	 * (`OMP_REMOTE_GATEWAY` and `OMP_REMOTE_GATEWAY_TOKEN`). Pass via the
	 * remote execution environment, never in the tunnel argv.
	 */
	env: Record<string, string>;
	/** Remote loopback URL (`http://127.0.0.1:<remotePort>`). */
	url: string;
	/** Remote loopback port bound by the SSH reverse forward. */
	remotePort: number;
	/** Unique per-run client name recorded in the gateway `--clients` file. */
	clientName: string;
	/** Revoke the per-run token from `clients.json` and cancel the SSH reverse forward. */
	close(): Promise<void>;
}

export interface GatewayTunnelOptions {
	/**
	 * Override the local gateway URL (e.g. `http://127.0.0.1:4000` or a test stub).
	 * When provided and verified as an authenticated `omp auth-gateway` serving
	 * `clientsPath`, local broker/gateway child processes are not spawned.
	 */
	gatewayUrl?: string;
	/** Override the path to the gateway `clients.json` file. */
	clientsPath?: string;
	/**
	 * Preferred loopback port on the remote host (`127.0.0.1:<remotePort>`).
	 * Defaults to the local gateway port, falling back to high ephemeral ports
	 * if the port is already bound on the remote.
	 */
	remotePort?: number;
	/** Skip starting/probing local broker & gateway daemons (unit-test hook). */
	skipLocalDaemons?: boolean;
	/** Working directory used when resolving a string host name via `ssh` capability. */
	cwd?: string;
	/** Optional run identifier included in the unique per-run client key. */
	runId?: string;
	/** Explicit client name override (defaults to a unique per-run key). */
	clientName?: string;
}

interface StoredClientsEntry {
	tokenSha256: string;
	models?: readonly string[];
	accounts?: Readonly<Record<string, readonly string[]>>;
}

type StoredClientsMap = Record<string, StoredClientsEntry>;

interface GatewayStateRecord {
	pid: number;
	brokerUrl: string;
	gatewayUrl: string;
	clientsPath: string;
}

interface ActiveTunnelCleanupEntry {
	clientsPath: string;
	clientName: string;
	tokenSha256: string;
	target: SSHConnectionTarget;
	forwardSpec: string;
	close(): Promise<void>;
}

const DAEMON_READY_TIMEOUT_MS = 15_000;
const DAEMON_POLL_INTERVAL_MS = 100;
const HEALTH_PROBE_TIMEOUT_MS = 1_500;
const FORWARD_PORT_ATTEMPTS = 5;
const CLIENTS_LOCK_OPTIONS = { retries: 400, retryDelayMs: 25 } as const;
const CLIENTS_LOCK_SYNC_OPTIONS = { retries: 200, retryDelayMs: 10 } as const;

let ownedBrokerProc: Subprocess | null = null;
let ownedGatewayProc: Subprocess | null = null;
let ownedGatewayUrl: string | null = null;
let ownedClientsPath: string | null = null;
let postmortemRegistered = false;
let daemonStartPromise: Promise<{ gatewayUrl: string; clientsPath: string }> | null = null;
const activeTunnels = new Set<ActiveTunnelCleanupEntry>();

/** Serialize concurrent `clients.json` read-modify-write operations in this process. */
let clientsFileMutex: Promise<void> = Promise.resolve();

async function withClientsFileLock<T>(clientsPath: string, fn: () => Promise<T>): Promise<T> {
	const resolvedPath = path.resolve(clientsPath);
	const runLocked = async (): Promise<T> => {
		await fs.mkdir(path.dirname(resolvedPath), { recursive: true, mode: 0o700 });
		return withFileLock(resolvedPath, fn, CLIENTS_LOCK_OPTIONS);
	};
	const next = clientsFileMutex.then(runLocked, runLocked);
	clientsFileMutex = next.then(
		() => {},
		() => {},
	);
	return next;
}

function withClientsFileLockSync<T>(clientsPath: string, fn: () => T): T {
	const resolvedPath = path.resolve(clientsPath);
	fsSync.mkdirSync(path.dirname(resolvedPath), { recursive: true, mode: 0o700 });
	return withFileLockSync(resolvedPath, fn, CLIENTS_LOCK_SYNC_OPTIONS);
}

/** Default directory holding `clients.json` and `state.json` for remote gateway tunnels. */
export function getRemoteGatewayStateDir(): string {
	return path.join(getRemoteDir(), "gateway");
}

/** Default `--clients` file path passed to `omp auth-gateway serve`. */
export function getDefaultGatewayClientsPath(): string {
	return path.join(getRemoteGatewayStateDir(), "clients.json");
}

/** Compute the hex SHA-256 digest of a raw bearer token as required by `clients.json`. */
export function hashGatewayClientToken(token: string): string {
	return crypto.createHash("sha256").update(token).digest("hex");
}

/** Strip C0 control characters and DEL so a host name is always a valid gateway client key. */
export function sanitizeGatewayClientName(name: string): string {
	const cleaned = name.replace(/[\u0000-\u001f\u007f]/g, "").trim();
	return cleaned.length > 0 ? cleaned : "remote-host";
}

/**
 * Allocate a unique per-run gateway client key so concurrent runs on the same
 * remote host never overwrite or revoke one another in `clients.json`.
 */
export function allocateGatewayClientName(hostName: string, runId?: string): string {
	const base = sanitizeGatewayClientName(hostName);
	const runPart = runId ? sanitizeGatewayClientName(runId) : `${process.pid}-${Date.now().toString(36)}`;
	const nonce = crypto.randomBytes(4).toString("hex");
	return `${base}-${runPart}-${nonce}`;
}

/**
 * Validate a {@link GatewayTunnelScope} before minting a client token.
 *
 * Rejects missing or empty `models` (no silent wildcard broadening), role
 * aliases (`@smol`, `pi/slow`, `default`, `*`), unstripped `:thinkingLevel` or
 * `@upstream` suffixes, and invalid or mismatched `accounts` bindings.
 */
export function validateGatewayTunnelScope(
	scope: GatewayTunnelScope | undefined,
	clientName = "client",
): { models: string[]; accounts?: Record<string, string[]> } {
	if (!scope || typeof scope !== "object" || Array.isArray(scope)) {
		throw new Error(
			`Invalid auth-gateway clients: ${clientName}.models: scope must specify a non-empty list of "provider/id" or "provider/*" grants`,
		);
	}
	if (!Array.isArray(scope.models) || scope.models.length === 0) {
		throw new Error(
			`Invalid auth-gateway clients: ${clientName}.models: must be a non-empty list of "provider/id" or "provider/*" grants (wildcard broadening is not allowed)`,
		);
	}

	const validatedModels: string[] = [];
	const grantedProviders = new Set<string>();

	for (const grant of scope.models) {
		if (typeof grant !== "string" || grant.length === 0 || grant.trim() !== grant) {
			throw new Error(
				`Invalid auth-gateway clients: ${clientName}.models: each grant must be "provider/id" or "provider/*"`,
			);
		}
		if (grant === "*" || grant === "default" || grant.startsWith("@") || grant.startsWith("pi/")) {
			throw new Error(
				`Invalid auth-gateway clients: ${clientName}.models: unresolved role alias or wildcard "${grant}" is not allowed; expand to "provider/id" before minting`,
			);
		}
		const thinkingSplit = splitThinkingSuffix(grant, -1, MAX_THINKING_SUFFIX_OPTIONS);
		if (thinkingSplit.level !== undefined) {
			throw new Error(
				`Invalid auth-gateway clients: ${clientName}.models: unstripped thinking suffix in "${grant}"; strip ":${thinkingSplit.level}" before minting`,
			);
		}
		if (splitUpstreamRouting(grant) !== undefined || grant.includes("@")) {
			throw new Error(
				`Invalid auth-gateway clients: ${clientName}.models: unstripped upstream routing suffix in "${grant}"; strip "@upstream" before minting`,
			);
		}
		const slash = grant.indexOf("/");
		const provider = slash > 0 ? grant.slice(0, slash) : "";
		const id = slash > 0 ? grant.slice(slash + 1) : "";
		if (
			slash <= 0 ||
			id.length === 0 ||
			provider.trim() !== provider ||
			id.trim() !== id ||
			provider.includes("*") ||
			(id.includes("*") && id !== "*")
		) {
			throw new Error(
				`Invalid auth-gateway clients: ${clientName}.models: each grant must be "provider/id" or "provider/*" (got "${grant}")`,
			);
		}
		validatedModels.push(grant);
		grantedProviders.add(provider);
	}

	let validatedAccounts: Record<string, string[]> | undefined;
	if (scope.accounts !== undefined) {
		if (!isRecord(scope.accounts)) {
			throw new Error(
				`Invalid auth-gateway clients: ${clientName}.accounts: expected an object mapping provider to identity keys`,
			);
		}
		validatedAccounts = {};
		for (const [provider, keys] of Object.entries(scope.accounts)) {
			if (provider.length === 0 || provider.trim() !== provider) {
				throw new Error(
					`Invalid auth-gateway clients: ${clientName}.accounts: a provider id must be non-empty with no surrounding whitespace`,
				);
			}
			if (
				!Array.isArray(keys) ||
				keys.length === 0 ||
				!keys.every(key => typeof key === "string" && key.length > 0 && key.trim() === key)
			) {
				throw new Error(
					`Invalid auth-gateway clients: ${clientName}.accounts.${provider}: expected a non-empty list of OAuth identity keys`,
				);
			}
			validatedAccounts[provider] = [...keys];
		}
		for (const provider of grantedProviders) {
			if (!Object.hasOwn(validatedAccounts, provider)) {
				throw new Error(
					`Invalid auth-gateway clients: ${clientName}.models: grants provider "${provider}", which "accounts" does not list`,
				);
			}
		}
	}

	return {
		models: validatedModels,
		...(validatedAccounts !== undefined ? { accounts: validatedAccounts } : {}),
	};
}

/**
 * Expand role aliases (`@smol`, `@slow`, `@default`, …), strip `:thinkingLevel`
 * and `@upstream` suffixes, and resolve bare model selectors into canonical
 * `provider/id` or `provider/*` grants suitable for {@link ensureGatewayTunnel}.
 */
export function normalizeGatewayModelGrants(
	rawPatterns: string | readonly string[],
	options?: {
		settings?: Settings;
		availableModels?: readonly Model<Api>[];
	},
): string[] {
	const inputList = normalizeModelPatternList(Array.isArray(rawPatterns) ? [...rawPatterns] : (rawPatterns as string));
	if (inputList.length === 0) {
		throw new Error("Gateway model scope cannot be empty");
	}

	const availableModels = options?.availableModels
		? [...options.availableModels]
		: getBundledProviders().flatMap(provider => getBundledModels(provider as GeneratedProvider) as Model<Api>[]);
	const canonical = new Set<string>();

	for (const raw of inputList) {
		const trimmed = raw.trim();
		if (!trimmed || trimmed === "*" || trimmed.startsWith("*/")) {
			throw new Error(`Invalid gateway model selector "${raw}": wildcard broadening is not allowed`);
		}

		const isRoleShaped =
			trimmed === "default" ||
			trimmed.startsWith("default:") ||
			trimmed.startsWith("@") ||
			trimmed.startsWith("pi/");
		let expandedList = isRoleShaped ? resolveConfiguredModelPatterns(trimmed, options?.settings) : [trimmed];
		if (isRoleShaped && expandedList.length === 0) {
			const roleBase = splitThinkingSuffix(trimmed, -1, MAX_THINKING_SUFFIX_OPTIONS).base;
			if (
				roleBase === "default" ||
				roleBase === "@default" ||
				roleBase === "pi/default" ||
				roleBase === "@task" ||
				roleBase === "pi/task"
			) {
				expandedList = Object.entries(DEFAULT_MODEL_PER_PROVIDER)
					.filter(([, modelId]) => typeof modelId === "string" && modelId.length > 0 && !modelId.includes("@"))
					.map(([provider, modelId]) => `${provider}/${modelId}`);
			}
		}
		if (expandedList.length === 0) {
			throw new Error(`Unresolved gateway model role or selector "${raw}"`);
		}

		let resolvedForEntry = 0;
		for (const expanded of expandedList) {
			const withoutThinking = splitThinkingSuffix(expanded.trim(), -1, MAX_THINKING_SUFFIX_OPTIONS).base.trim();
			const base = (splitUpstreamRouting(withoutThinking)?.base ?? withoutThinking).trim();
			if (
				!base ||
				base === "*" ||
				base === "default" ||
				base.startsWith("@") ||
				base.startsWith("pi/") ||
				base.startsWith("*/")
			) {
				throw new Error(`Unresolved gateway model role or selector "${raw}" (expanded to "${expanded}")`);
			}

			const slash = base.indexOf("/");
			if (slash > 0 && base.slice(slash + 1) === "*") {
				const provider = base.slice(0, slash);
				if (
					provider.trim() !== provider ||
					provider.includes("*") ||
					provider.includes("@") ||
					provider.includes(":")
				) {
					throw new Error(`Invalid gateway provider wildcard "${expanded}"`);
				}
				canonical.add(`${provider}/*`);
				resolvedForEntry++;
				continue;
			}

			if (slash > 0) {
				const provider = base.slice(0, slash);
				const modelId = base.slice(slash + 1);
				if (modelId.includes(":")) {
					const parsed = parseModelPattern(base, availableModels, undefined, {
						allowInvalidThinkingSelectorFallback: false,
					});
					if (!parsed.model) {
						if (isRoleShaped) continue;
						throw new Error(`Unrecognized model or thinking selector "${expanded}"`);
					}
					canonical.add(`${parsed.model.provider}/${parsed.model.id}`);
					resolvedForEntry++;
					continue;
				}
				const parsed = parseModelPattern(base, availableModels, undefined, {
					allowInvalidThinkingSelectorFallback: false,
				});
				if (parsed.model && parsed.model.provider.toLowerCase() === provider.toLowerCase()) {
					canonical.add(`${parsed.model.provider}/${parsed.model.id}`);
				} else {
					canonical.add(`${provider}/${modelId}`);
				}
				resolvedForEntry++;
				continue;
			}

			const parsed = parseModelPattern(base, availableModels, undefined, {
				allowInvalidThinkingSelectorFallback: false,
			});
			if (!parsed.model) {
				if (isRoleShaped) continue;
				throw new Error(`Cannot resolve model selector "${expanded}" to a canonical "provider/id" grant`);
			}
			canonical.add(`${parsed.model.provider}/${parsed.model.id}`);
			resolvedForEntry++;
		}
		if (resolvedForEntry === 0) {
			throw new Error(`Cannot resolve model selector "${raw}" to any canonical "provider/id" grant`);
		}
	}

	const models = [...canonical];
	validateGatewayTunnelScope({ models });
	return models;
}

async function readClientsMap(clientsPath: string): Promise<StoredClientsMap> {
	try {
		const raw = await fs.readFile(clientsPath, "utf8");
		const trimmed = raw.trim();
		if (!trimmed) return {};
		const parsed: unknown = JSON.parse(trimmed);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			return {};
		}
		return { ...(parsed as StoredClientsMap) };
	} catch (err) {
		if (isEnoent(err)) return {};
		throw err;
	}
}

function readClientsMapSync(clientsPath: string): StoredClientsMap {
	try {
		const raw = fsSync.readFileSync(clientsPath, "utf8");
		const trimmed = raw.trim();
		if (!trimmed) return {};
		const parsed: unknown = JSON.parse(trimmed);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			return {};
		}
		return { ...(parsed as StoredClientsMap) };
	} catch (err) {
		if (isEnoent(err)) return {};
		throw err;
	}
}

/**
 * Atomically write `clients.json` (mode `0600`) via a sibling temporary file +
 * `fs.rename`, validating the serialized document with
 * {@link parseAuthGatewayClients} before it replaces the live file.
 */
export async function writeGatewayClientsAtomic(clientsPath: string, map: StoredClientsMap): Promise<void> {
	const serialized = `${JSON.stringify(map, null, "\t")}\n`;
	// Validate against the canonical gateway parser before touching disk.
	parseAuthGatewayClients(serialized);

	const dir = path.dirname(clientsPath);
	await fs.mkdir(dir, { recursive: true, mode: 0o700 });
	const nonce = crypto.randomBytes(6).toString("hex");
	const tmpPath = path.join(dir, `.${path.basename(clientsPath)}.${process.pid}.${nonce}.tmp`);
	try {
		await fs.writeFile(tmpPath, serialized, { mode: 0o600, flag: "wx" });
		try {
			await fs.chmod(tmpPath, 0o600);
		} catch {
			// Best-effort on platforms without POSIX mode bits.
		}
		await fs.rename(tmpPath, clientsPath);
	} catch (err) {
		await fs.rm(tmpPath, { force: true }).catch(() => {});
		throw err;
	}
}

function writeGatewayClientsAtomicSync(clientsPath: string, map: StoredClientsMap): void {
	const serialized = `${JSON.stringify(map, null, "\t")}\n`;
	parseAuthGatewayClients(serialized);

	const dir = path.dirname(clientsPath);
	fsSync.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const nonce = crypto.randomBytes(6).toString("hex");
	const tmpPath = path.join(dir, `.${path.basename(clientsPath)}.${process.pid}.${nonce}.tmp`);
	try {
		fsSync.writeFileSync(tmpPath, serialized, { mode: 0o600, flag: "wx" });
		try {
			fsSync.chmodSync(tmpPath, 0o600);
		} catch {}
		fsSync.renameSync(tmpPath, clientsPath);
	} catch (err) {
		try {
			fsSync.rmSync(tmpPath, { force: true });
		} catch {}
		throw err;
	}
}

/**
 * Mint a new bearer token for `clientName` and atomically persist its SHA-256
 * digest + validated model/account scope in `clientsPath` under a cross-process lock.
 */
export async function mintGatewayClientToken(
	clientsPath: string,
	clientName: string,
	scope?: GatewayTunnelScope,
): Promise<{ token: string; tokenSha256: string; client: AuthGatewayClient }> {
	const normalizedName = sanitizeGatewayClientName(clientName);
	const validated = validateGatewayTunnelScope(scope, normalizedName);
	const token = generateToken();
	const tokenSha256 = hashGatewayClientToken(token);

	const entry: StoredClientsEntry = {
		tokenSha256,
		models: [...validated.models],
	};
	if (validated.accounts !== undefined) {
		const accountsCopy: Record<string, readonly string[]> = {};
		for (const [provider, ids] of Object.entries(validated.accounts)) {
			accountsCopy[provider] = [...ids];
		}
		entry.accounts = accountsCopy;
	}

	await withClientsFileLock(clientsPath, async () => {
		const current = await readClientsMap(clientsPath);
		current[normalizedName] = entry;
		await writeGatewayClientsAtomic(clientsPath, current);
	});

	return {
		token,
		tokenSha256,
		client: {
			name: normalizedName,
			tokenSha256,
			...(entry.models !== undefined ? { models: entry.models } : {}),
			...(entry.accounts !== undefined ? { accounts: entry.accounts } : {}),
		},
	};
}

/**
 * Remove `clientName` from `clientsPath` when its `tokenSha256` still matches
 * `expectedTokenSha256` (so closing an older tunnel never clobbers a newer
 * token minted for the same client key).
 */
export async function revokeGatewayClientToken(
	clientsPath: string,
	clientName: string,
	expectedTokenSha256?: string,
): Promise<boolean> {
	const normalizedName = sanitizeGatewayClientName(clientName);
	return withClientsFileLock(clientsPath, async () => {
		const current = await readClientsMap(clientsPath);
		const existing = current[normalizedName];
		if (!existing) return false;
		if (expectedTokenSha256 !== undefined && existing.tokenSha256 !== expectedTokenSha256) {
			return false;
		}
		delete current[normalizedName];
		await writeGatewayClientsAtomic(clientsPath, current);
		return true;
	});
}

/**
 * Synchronous counterpart of {@link revokeGatewayClientToken} for `postmortem`
 * exit handlers where the event loop can no longer await promises.
 */
export function revokeGatewayClientTokenSync(
	clientsPath: string,
	clientName: string,
	expectedTokenSha256?: string,
): boolean {
	const normalizedName = sanitizeGatewayClientName(clientName);
	return withClientsFileLockSync(clientsPath, () => {
		const current = readClientsMapSync(clientsPath);
		const existing = current[normalizedName];
		if (!existing) return false;
		if (expectedTokenSha256 !== undefined && existing.tokenSha256 !== expectedTokenSha256) {
			return false;
		}
		delete current[normalizedName];
		writeGatewayClientsAtomicSync(clientsPath, current);
		return true;
	});
}

/**
 * Verify that `url` is a live `omp auth-broker` that accepts `token` by
 * validating both `/v1/healthz` and an authenticated `/v1/snapshot` read.
 */
export async function probeAuthenticatedBroker(url: string, token: string): Promise<boolean> {
	if (!url || !token) return false;
	try {
		const client = new AuthBrokerClient({
			url,
			token,
			timeoutMs: HEALTH_PROBE_TIMEOUT_MS,
			maxRetries: 0,
		});
		const health = await client.healthz(AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS));
		if (!health.ok) return false;
		const snapshot = await client.fetchSnapshot({
			signal: AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS),
		});
		return snapshot.status === 200 && Array.isArray(snapshot.snapshot.credentials);
	} catch {
		return false;
	}
}

async function probeGatewayHealthJson(gatewayUrl: string): Promise<boolean> {
	try {
		const res = await fetch(`${gatewayUrl.replace(/\/+$/, "")}/healthz`, {
			headers: { [GATEWAY_PROBE_HEADER]: "1" },
			signal: AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS),
		});
		if (!res.ok) return false;
		const contentType = res.headers.get("content-type")?.toLowerCase() ?? "";
		if (!contentType.includes("application/json")) return false;
		const body: unknown = await res.json();
		return isRecord(body) && (body.ok === true || body.status === "ok");
	} catch {
		return false;
	}
}

/**
 * Verify that `gatewayUrl` is an authentic `omp auth-gateway` instance AND is
 * actively enforcing `clientsPath`:
 *   1. `GET /healthz` returns HTTP 200 JSON with `{ ok: true }`.
 *   2. `GET /v1/models` with an unconfigured bearer token is rejected with HTTP 401.
 *   3. A short-lived probe client minted in `clientsPath` is immediately admitted
 *      on `GET /v1/models` (HTTP 200 JSON) and revoked before returning.
 */
export async function probeAuthenticatedGateway(gatewayUrl: string, clientsPath: string): Promise<boolean> {
	const base = gatewayUrl.replace(/\/+$/, "");
	if (!(await probeGatewayHealthJson(base))) return false;

	try {
		const invalidBearer = `invalid-probe-${crypto.randomBytes(12).toString("hex")}`;
		const unauthRes = await fetch(`${base}/v1/models`, {
			headers: {
				Authorization: `Bearer ${invalidBearer}`,
				[GATEWAY_PROBE_HEADER]: "1",
			},
			signal: AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS),
		});
		await unauthRes.body?.cancel().catch(() => {});
		if (unauthRes.status !== 401) {
			return false;
		}
	} catch {
		return false;
	}

	const probeClientName = `__omp_probe_${process.pid}_${crypto.randomBytes(6).toString("hex")}`;
	let minted: { token: string; tokenSha256: string } | undefined;
	try {
		minted = await mintGatewayClientToken(clientsPath, probeClientName, {
			models: ["anthropic/__omp_gateway_probe__"],
		});
		const authRes = await fetch(`${base}/v1/models`, {
			headers: {
				Authorization: `Bearer ${minted.token}`,
				[GATEWAY_PROBE_HEADER]: "1",
			},
			signal: AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS),
		});
		if (!authRes.ok) {
			await authRes.body?.cancel().catch(() => {});
			return false;
		}
		const contentType = authRes.headers.get("content-type")?.toLowerCase() ?? "";
		if (!contentType.includes("application/json")) {
			await authRes.body?.cancel().catch(() => {});
			return false;
		}
		const payload: unknown = await authRes.json();
		return isRecord(payload) && payload.object === "list";
	} catch {
		return false;
	} finally {
		if (minted) {
			await revokeGatewayClientToken(clientsPath, probeClientName, minted.tokenSha256).catch(() => {});
		}
	}
}

function isGatewayProcessAlive(pid: number, expectedClientsPath?: string): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
	} catch {
		return false;
	}
	if (process.platform === "linux") {
		try {
			const cmdline = fsSync.readFileSync(`/proc/${pid}/cmdline`, "utf8");
			if (cmdline && !cmdline.includes("auth-gateway")) {
				return false;
			}
			if (cmdline && expectedClientsPath && !cmdline.includes(expectedClientsPath)) {
				return false;
			}
		} catch {
			// Ignore unreadable /proc entries and rely on probeAuthenticatedGateway.
		}
	}
	return true;
}

async function isTcpPortListening(hostname: string, port: number): Promise<boolean> {
	const { promise, resolve } = Promise.withResolvers<boolean>();
	const socket = net.createConnection({ host: hostname, port });
	let settled = false;
	const finish = (listening: boolean): void => {
		if (settled) return;
		settled = true;
		socket.destroy();
		resolve(listening);
	};
	socket.setTimeout(400);
	socket.once("connect", () => finish(true));
	socket.once("timeout", () => finish(false));
	socket.once("error", () => finish(false));
	return promise;
}

async function allocateFreeLoopbackBind(hostname = "127.0.0.1"): Promise<string> {
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	const srv = net.createServer();
	srv.once("error", reject);
	srv.listen(0, hostname, () => {
		const address = srv.address();
		const port = typeof address === "object" && address ? address.port : 0;
		srv.close(err => {
			if (err || !port) reject(err ?? new Error("Failed to allocate loopback port"));
			else resolve(`${hostname}:${port}`);
		});
	});
	return promise;
}

function parseBindHostPort(bindSpec: string): { hostname: string; port: number } {
	const parsed = new URL(`http://${bindSpec}`);
	return {
		hostname: parsed.hostname || "127.0.0.1",
		port: parseGatewayPort(`http://${bindSpec}`),
	};
}

async function waitForBrokerReady(url: string, proc: Subprocess): Promise<string> {
	const deadline = Date.now() + DAEMON_READY_TIMEOUT_MS;
	while (Date.now() < deadline) {
		if (proc.exitCode !== null) {
			throw new Error(`omp auth-broker serve exited prematurely with code ${proc.exitCode}`);
		}
		const token = await readTokenFile(getAuthBrokerTokenFilePath());
		if (token && (await probeAuthenticatedBroker(url, token))) {
			return token;
		}
		await Bun.sleep(DAEMON_POLL_INTERVAL_MS);
	}
	throw new Error(`Timed out waiting for authenticated omp auth-broker serve at ${url}`);
}

async function waitForGatewayReady(gatewayUrl: string, clientsPath: string, proc: Subprocess): Promise<void> {
	const deadline = Date.now() + DAEMON_READY_TIMEOUT_MS;
	while (Date.now() < deadline) {
		if (proc.exitCode !== null) {
			throw new Error(`omp auth-gateway serve exited prematurely with code ${proc.exitCode}`);
		}
		if (await probeAuthenticatedGateway(gatewayUrl, clientsPath)) {
			return;
		}
		await Bun.sleep(DAEMON_POLL_INTERVAL_MS);
	}
	throw new Error(`Timed out waiting for authenticated omp auth-gateway serve at ${gatewayUrl}`);
}

/**
 * Revoke all active per-run tokens and cancel reverse forwards owned by this
 * process without killing reused or user-owned broker/gateway daemons.
 */
export async function cleanupActiveGatewayTunnelsForExit(
	reason: postmortem.Reason = postmortem.Reason.MANUAL,
): Promise<void> {
	const entries = [...activeTunnels];
	activeTunnels.clear();

	for (const entry of entries) {
		try {
			revokeGatewayClientTokenSync(entry.clientsPath, entry.clientName, entry.tokenSha256);
		} catch {}
	}

	if (reason === postmortem.Reason.EXIT) {
		for (const entry of entries) {
			try {
				const sshTarget = entry.target.username
					? `${entry.target.username}@${entry.target.host}`
					: entry.target.host;
				spawnSync("ssh", ["-O", "cancel", "-R", entry.forwardSpec, sshTarget], {
					stdio: "ignore",
					timeout: 1_500,
				});
			} catch {}
		}
	} else {
		await Promise.allSettled(entries.map(entry => entry.close()));
	}

	// Only stop child daemons spawned by this process when no other client tokens remain active.
	let otherClientsActive = false;
	if (ownedClientsPath) {
		try {
			const remaining = readClientsMapSync(ownedClientsPath);
			otherClientsActive = Object.keys(remaining).length > 0;
		} catch {}
	}
	if (!otherClientsActive) {
		try {
			ownedGatewayProc?.kill();
		} catch {}
		try {
			ownedBrokerProc?.kill();
		} catch {}
	}
}

function registerDaemonCleanup(): void {
	if (postmortemRegistered) return;
	postmortemRegistered = true;
	postmortem.register("remote-gateway-daemons", reason => cleanupActiveGatewayTunnelsForExit(reason));
}

async function readGatewayStateRecord(): Promise<GatewayStateRecord | null> {
	try {
		const raw = await fs.readFile(path.join(getRemoteGatewayStateDir(), "state.json"), "utf8");
		const parsed: unknown = JSON.parse(raw);
		if (
			typeof parsed === "object" &&
			parsed !== null &&
			typeof (parsed as GatewayStateRecord).pid === "number" &&
			typeof (parsed as GatewayStateRecord).gatewayUrl === "string" &&
			typeof (parsed as GatewayStateRecord).clientsPath === "string"
		) {
			return parsed as GatewayStateRecord;
		}
		return null;
	} catch {
		return null;
	}
}

async function writeGatewayStateRecord(record: GatewayStateRecord): Promise<void> {
	const file = path.join(getRemoteGatewayStateDir(), "state.json");
	await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	await fs.writeFile(file, `${JSON.stringify(record, null, "\t")}\n`, { mode: 0o600 });
}

/**
 * Ensure `omp auth-broker serve` and `omp auth-gateway serve --clients=<clientsPath>`
 * are running on loopback (`127.0.0.1`), reusing healthy authenticated processes
 * when present and binding ephemeral loopback ports when default ports are occupied.
 */
export async function ensureLocalGatewayDaemons(options?: {
	gatewayUrl?: string;
	clientsPath?: string;
}): Promise<{ gatewayUrl: string; clientsPath: string }> {
	const clientsPath = path.resolve(options?.clientsPath ?? getDefaultGatewayClientsPath());
	// Ensure `clients.json` exists and is valid before `auth-gateway serve` reads it.
	await withClientsFileLock(clientsPath, async () => {
		const existing = await readClientsMap(clientsPath);
		await writeGatewayClientsAtomic(clientsPath, existing);
	});

	const explicitGatewayUrl = options?.gatewayUrl ?? process.env.OMP_AUTH_GATEWAY_URL?.trim();
	if (explicitGatewayUrl) {
		const normalized = explicitGatewayUrl.replace(/\/+$/, "");
		if (await probeAuthenticatedGateway(normalized, clientsPath)) {
			return { gatewayUrl: normalized, clientsPath };
		}
		const parsed = new URL(normalized);
		const port = parseGatewayPort(normalized);
		if (await isTcpPortListening(parsed.hostname || "127.0.0.1", port)) {
			throw new Error(
				`Refusing to use gateway at ${normalized}: endpoint is occupied by a service that failed omp auth-gateway identity and --clients (${clientsPath}) verification`,
			);
		}
	}

	if (
		ownedGatewayUrl &&
		ownedClientsPath === clientsPath &&
		ownedGatewayProc?.exitCode === null &&
		(await probeAuthenticatedGateway(ownedGatewayUrl, clientsPath))
	) {
		return { gatewayUrl: ownedGatewayUrl, clientsPath };
	}

	const recorded = await readGatewayStateRecord();
	if (
		recorded &&
		path.resolve(recorded.clientsPath) === clientsPath &&
		isGatewayProcessAlive(recorded.pid, clientsPath) &&
		(await probeAuthenticatedGateway(recorded.gatewayUrl, clientsPath))
	) {
		return { gatewayUrl: recorded.gatewayUrl.replace(/\/+$/, ""), clientsPath };
	}

	if (daemonStartPromise) return daemonStartPromise;

	daemonStartPromise = (async () => {
		registerDaemonCleanup();
		const cliCmd = resolveCliEntryCmd();

		// 1. Resolve or start auth-broker on 127.0.0.1.
		let brokerUrl: string | undefined;
		let brokerToken: string | undefined;
		try {
			const configuredBroker = await resolveAuthBrokerConfig();
			if (configuredBroker && (await probeAuthenticatedBroker(configuredBroker.url, configuredBroker.token))) {
				brokerUrl = configuredBroker.url;
				brokerToken = configuredBroker.token;
			}
		} catch {
			// Fall through to local broker probe/startup.
		}

		if (!brokerUrl || !brokerToken) {
			const defaultBrokerUrl = `http://${DEFAULT_AUTH_BROKER_BIND}`;
			const existingToken = await readTokenFile(getAuthBrokerTokenFilePath());
			if (existingToken && (await probeAuthenticatedBroker(defaultBrokerUrl, existingToken))) {
				brokerUrl = defaultBrokerUrl;
				brokerToken = existingToken;
			} else {
				const defaultBrokerHostPort = parseBindHostPort(DEFAULT_AUTH_BROKER_BIND);
				const brokerOccupied = await isTcpPortListening(defaultBrokerHostPort.hostname, defaultBrokerHostPort.port);
				const brokerBind = brokerOccupied
					? await allocateFreeLoopbackBind(defaultBrokerHostPort.hostname)
					: DEFAULT_AUTH_BROKER_BIND;
				const candidateUrl = `http://${brokerBind}`;
				const proc = Bun.spawn({
					cmd: [...cliCmd, "auth-broker", "serve", "--bind", brokerBind],
					stdin: "ignore",
					stdout: "ignore",
					stderr: "ignore",
					env: workerEnvFromParent(),
				});
				ownedBrokerProc = proc;
				brokerToken = await waitForBrokerReady(candidateUrl, proc);
				brokerUrl = candidateUrl;
			}
		}

		// 2. Start auth-gateway on 127.0.0.1 with `--clients=<clientsPath>`.
		let gatewayBind: string;
		if (options?.gatewayUrl) {
			gatewayBind = new URL(options.gatewayUrl).host;
		} else {
			const defaultGwHostPort = parseBindHostPort(DEFAULT_AUTH_GATEWAY_BIND);
			const gwOccupied = await isTcpPortListening(defaultGwHostPort.hostname, defaultGwHostPort.port);
			gatewayBind = gwOccupied
				? await allocateFreeLoopbackBind(defaultGwHostPort.hostname)
				: DEFAULT_AUTH_GATEWAY_BIND;
		}
		const gatewayUrl = `http://${gatewayBind}`;
		const gatewayProc = Bun.spawn({
			cmd: [...cliCmd, "auth-gateway", "serve", "--bind", gatewayBind, "--clients", clientsPath],
			stdin: "ignore",
			stdout: "ignore",
			stderr: "ignore",
			env: workerEnvFromParent({
				OMP_AUTH_BROKER_URL: brokerUrl,
				OMP_AUTH_BROKER_TOKEN: brokerToken,
			}),
		});
		ownedGatewayProc = gatewayProc;
		await waitForGatewayReady(gatewayUrl, clientsPath, gatewayProc);
		ownedGatewayUrl = gatewayUrl;
		ownedClientsPath = clientsPath;

		await writeGatewayStateRecord({
			pid: gatewayProc.pid,
			brokerUrl,
			gatewayUrl,
			clientsPath,
		}).catch(err => {
			logger.debug("Failed to persist remote gateway state record", { error: String(err) });
		});

		return { gatewayUrl, clientsPath };
	})();

	try {
		return await daemonStartPromise;
	} finally {
		daemonStartPromise = null;
	}
}

/**
 * Construct the `ssh` argv for a ControlMaster reverse-forward action
 * (`-O forward` or `-O cancel`) using {@link connectionManager.buildRemoteCommand}
 * so the host's resolved `ControlPath`, port, identity key, and `fakeSshTransport`
 * test doubles are respected.
 */
export async function buildReverseForwardArgv(
	host: SSHConnectionTarget,
	action: "forward" | "cancel",
	forwardSpec: string,
): Promise<string[]> {
	const marker = `: # ssh -O ${action} -R ${forwardSpec}`;
	const remoteArgs = await connectionManager.buildRemoteCommand(host, marker);
	if (remoteArgs[0] === "--fixture") {
		// `fakeSshTransport` intercepts `command[0] === "ssh" && command[1] === "--fixture"`
		// and executes `command[2]` under `sh -c`. Keep the fixture prefix in
		// slots 1..2 and append the `-O <action> -R <spec>` flags so both
		// `fake.commands` and `ptree.spawn` spies observe the exact forward flags.
		return ["ssh", "--fixture", remoteArgs[1] ?? ":", "-O", action, "-R", forwardSpec];
	}
	// Strip the trailing command argument (`marker`) leaving `[...commonArgs, sshTarget]`.
	const baseArgs = remoteArgs.slice(0, -1);
	return ["ssh", "-O", action, "-R", forwardSpec, ...baseArgs];
}

async function runReverseForwardAction(
	host: SSHConnectionTarget,
	action: "forward" | "cancel",
	forwardSpec: string,
): Promise<{ ok: boolean; stderr: string }> {
	const argv = await buildReverseForwardArgv(host, action, forwardSpec);
	const child = ptree.spawn(argv, { stderr: "full" });
	const result = await child.wait({ allowNonZero: true, allowAbort: true, stderr: "full" });
	return { ok: result.ok, stderr: result.stderr.trim() };
}

/**
 * Resolve a host name or {@link SSHConnectionTarget} via the `ssh` capability
 * when a string is passed.
 */
export async function resolveTunnelTarget(
	host: SSHConnectionTarget | string,
	cwd?: string,
): Promise<SSHConnectionTarget> {
	if (typeof host !== "string") return host;
	const { items } = await capability.loadCapability<SSHHost>(sshCapability.id, cwd ? { cwd } : {});
	const match = items.find(entry => entry.name === host);
	if (match) {
		return {
			name: match.name,
			host: match.host,
			username: match.username,
			port: match.port,
			keyPath: match.keyPath,
			compat: match.compat,
		};
	}
	return { name: host, host };
}

function parseGatewayPort(gatewayUrl: string): number {
	const parsed = new URL(gatewayUrl);
	if (parsed.port) {
		const port = Number(parsed.port);
		if (Number.isInteger(port) && port > 0 && port <= 65_535) return port;
	}
	return parsed.protocol === "https:" ? 443 : 80;
}

function candidateRemotePorts(preferredPort: number, explicitRemotePort?: number): number[] {
	if (explicitRemotePort !== undefined) return [explicitRemotePort];
	const ports = [preferredPort];
	for (let i = 0; i < FORWARD_PORT_ATTEMPTS - 1; i++) {
		ports.push(20_000 + crypto.randomInt(0, 40_000));
	}
	return ports;
}

/**
 * Ensure the local auth-broker + auth-gateway are running, mint a unique
 * per-run scoped client token in `clients.json`, and open a reverse
 * port-forward on the host's SSH ControlMaster.
 */
export async function ensureGatewayTunnel(
	host: SSHConnectionTarget | string,
	scope?: GatewayTunnelScope,
	options?: GatewayTunnelOptions,
): Promise<GatewayTunnelHandle> {
	const target = await resolveTunnelTarget(host, options?.cwd);
	const runClientName = options?.clientName
		? sanitizeGatewayClientName(options.clientName)
		: allocateGatewayClientName(target.name, options?.runId);

	// Fail closed on missing/invalid/unstripped scopes before touching daemons or SSH.
	validateGatewayTunnelScope(scope, runClientName);

	const clientsPath = path.resolve(options?.clientsPath ?? getDefaultGatewayClientsPath());
	registerDaemonCleanup();

	let gatewayUrl: string;
	if (options?.skipLocalDaemons) {
		gatewayUrl = (options.gatewayUrl ?? `http://${DEFAULT_AUTH_GATEWAY_BIND}`).replace(/\/+$/, "");
	} else {
		const ensured = await ensureLocalGatewayDaemons({
			gatewayUrl: options?.gatewayUrl,
			clientsPath,
		});
		gatewayUrl = ensured.gatewayUrl;
	}

	const gatewayPort = parseGatewayPort(gatewayUrl);
	const { token, tokenSha256, client } = await mintGatewayClientToken(clientsPath, runClientName, scope);

	const portsToTry = candidateRemotePorts(gatewayPort, options?.remotePort);
	let boundRemotePort: number | undefined;
	let boundForwardSpec: string | undefined;
	let lastError = "";

	try {
		await connectionManager.ensureConnection(target);
		for (const candidatePort of portsToTry) {
			const spec = `127.0.0.1:${candidatePort}:127.0.0.1:${gatewayPort}`;
			const res = await runReverseForwardAction(target, "forward", spec);
			if (res.ok) {
				boundRemotePort = candidatePort;
				boundForwardSpec = spec;
				break;
			}
			lastError = res.stderr;
		}
		if (boundRemotePort === undefined || boundForwardSpec === undefined) {
			const detail = lastError ? `: ${lastError}` : "";
			throw new Error(`Failed to open SSH reverse forward to ${target.host}${detail}`);
		}
	} catch (err) {
		await revokeGatewayClientToken(clientsPath, client.name, tokenSha256).catch(() => {});
		throw err;
	}

	const remoteGatewayUrl = `http://127.0.0.1:${boundRemotePort}`;
	const activeSpec = boundForwardSpec;
	let closed = false;

	const cleanupEntry: ActiveTunnelCleanupEntry = {
		clientsPath,
		clientName: client.name,
		tokenSha256,
		target,
		forwardSpec: activeSpec,
		async close(): Promise<void> {
			if (closed) return;
			closed = true;
			activeTunnels.delete(cleanupEntry);
			const [, cancelResult] = await Promise.allSettled([
				revokeGatewayClientToken(clientsPath, client.name, tokenSha256),
				runReverseForwardAction(target, "cancel", activeSpec),
			]);
			if (cancelResult.status === "rejected") {
				logger.debug("Failed to cancel SSH reverse forward", {
					host: target.name,
					error: String(cancelResult.reason),
				});
			}
		},
	};
	activeTunnels.add(cleanupEntry);

	return {
		env: {
			[REMOTE_GATEWAY_URL_ENV]: remoteGatewayUrl,
			[REMOTE_GATEWAY_TOKEN_ENV]: token,
		},
		url: remoteGatewayUrl,
		remotePort: boundRemotePort,
		clientName: client.name,
		close: () => cleanupEntry.close(),
	};
}
