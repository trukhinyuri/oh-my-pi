import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Database } from "bun:sqlite";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { startAuthBroker } from "@oh-my-pi/pi-ai/auth-broker";
import { parseAuthGatewayClients, startAuthGateway } from "@oh-my-pi/pi-ai/auth-gateway";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { postmortem, ptree } from "@oh-my-pi/pi-utils";
import { createAuthGatewayClientsReloader } from "../../src/cli/auth-gateway-cli";
import { ModelRegistry } from "../../src/config/model-registry";
import {
	allocateGatewayClientName,
	buildReverseForwardArgv,
	cleanupActiveGatewayTunnelsForExit,
	ensureGatewayTunnel,
	ensureLocalGatewayDaemons,
	GATEWAY_PROBE_HEADER,
	hashGatewayClientToken,
	mintGatewayClientToken,
	normalizeGatewayModelGrants,
	probeAuthenticatedBroker,
	probeAuthenticatedGateway,
	REMOTE_GATEWAY_TOKEN_ENV,
	REMOTE_GATEWAY_URL_ENV,
	revokeGatewayClientToken,
	validateGatewayTunnelScope,
} from "../../src/remote/gateway-tunnel";
import { discoverAuthStorage as discoverSdkAuthStorage } from "../../src/sdk";
import { discoverAuthStorage, resolveRemoteGatewayEnv } from "../../src/session/auth-broker-config";
import { AuthStorage, SqliteAuthCredentialStore } from "../../src/session/auth-storage";
import * as connectionManager from "../../src/ssh/connection-manager";
import { fakeSshTransport } from "../helpers/fake-ssh-transport";

const target = { name: "worker-1", host: "203.0.113.5", username: "dev" };

function canSshLocalhost(): boolean {
	if (process.platform === "win32") return false;
	const res = Bun.spawnSync({
		cmd: ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=3", "localhost", "true"],
		stdin: "ignore",
		stdout: "ignore",
		stderr: "ignore",
	});
	return res.exitCode === 0;
}

const sshLocalhostAvailable = canSshLocalhost();

describe("remote/gateway-tunnel unit tests", () => {
	let tmpDir: string;
	let clientsPath: string;

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gateway-tunnel-test-"));
		clientsPath = path.join(tmpDir, "clients.json");
	});

	afterEach(async () => {
		await cleanupActiveGatewayTunnelsForExit(postmortem.Reason.MANUAL);
		vi.restoreAllMocks();
		delete process.env[REMOTE_GATEWAY_URL_ENV];
		delete process.env[REMOTE_GATEWAY_TOKEN_ENV];
		await fs.rm(tmpDir, { recursive: true, force: true });
	});

	it("mints a scoped client token, stores only tokenSha256, and writes clients.json atomically", async () => {
		const scope = {
			models: ["anthropic/claude-sonnet-4-5", "openai-codex/*"],
			accounts: {
				anthropic: ["email:dev@example.com|org:org-1"],
				"openai-codex": ["account:acct-42"],
			},
		};

		const minted = await mintGatewayClientToken(clientsPath, "worker-1", scope);
		expect(minted.token.length).toBeGreaterThanOrEqual(32);
		expect(minted.tokenSha256).toBe(crypto.createHash("sha256").update(minted.token).digest("hex"));
		expect(minted.tokenSha256).toBe(hashGatewayClientToken(minted.token));

		const rawText = await fs.readFile(clientsPath, "utf8");
		expect(rawText).not.toContain(minted.token);
		expect(rawText).toContain(minted.tokenSha256);

		const parsed = parseAuthGatewayClients(rawText);
		expect(parsed).toEqual([
			{
				name: "worker-1",
				tokenSha256: minted.tokenSha256,
				models: ["anthropic/claude-sonnet-4-5", "openai-codex/*"],
				accounts: {
					anthropic: ["email:dev@example.com|org:org-1"],
					"openai-codex": ["account:acct-42"],
				},
			},
		]);

		const dirEntries = await fs.readdir(tmpDir);
		expect(dirEntries).toEqual(["clients.json"]);
		if (process.platform !== "win32") {
			const stat = await fs.stat(clientsPath);
			expect(stat.mode & 0o777).toBe(0o600);
		}
	});

	it("rejects missing scopes, empty models, wildcard broadening, unexpanded role aliases, thinking/upstream suffixes, and mismatched accounts", async () => {
		expect(() => validateGatewayTunnelScope(undefined)).toThrow(/must specify a non-empty list/);
		expect(() => validateGatewayTunnelScope({})).toThrow(/wildcard broadening is not allowed/);
		expect(() => validateGatewayTunnelScope({ models: [] })).toThrow(/wildcard broadening is not allowed/);
		expect(() => validateGatewayTunnelScope({ models: ["*"] })).toThrow(/unresolved role alias or wildcard/);
		expect(() => validateGatewayTunnelScope({ models: ["*/*"] })).toThrow(/each grant must be/);
		expect(() => validateGatewayTunnelScope({ models: ["@smol"] })).toThrow(/unresolved role alias/);
		expect(() => validateGatewayTunnelScope({ models: ["default"] })).toThrow(/unresolved role alias/);
		expect(() => validateGatewayTunnelScope({ models: ["anthropic/claude-sonnet-4-5:high"] })).toThrow(
			/unstripped thinking suffix/,
		);
		expect(() =>
			validateGatewayTunnelScope({ models: ["openrouter/anthropic/claude-sonnet-4-5@anthropic"] }),
		).toThrow(/unstripped upstream routing suffix/);
		expect(() =>
			validateGatewayTunnelScope({
				models: ["anthropic/claude-sonnet-4-5"],
				accounts: { "openai-codex": ["acct-1"] },
			}),
		).toThrow(/grants provider "anthropic", which "accounts" does not list/);
		expect(() =>
			validateGatewayTunnelScope({
				models: ["anthropic/claude-sonnet-4-5"],
				accounts: { anthropic: [] },
			}),
		).toThrow(/expected a non-empty list of OAuth identity keys/);

		await expect(mintGatewayClientToken(clientsPath, "worker-1", {})).rejects.toThrow(
			/wildcard broadening is not allowed/,
		);
		await expect(
			ensureGatewayTunnel(
				target,
				{ models: ["@smol"] },
				{ gatewayUrl: "http://127.0.0.1:4310", clientsPath, skipLocalDaemons: true },
			),
		).rejects.toThrow(/unresolved role alias/);
	});

	it("normalizes role aliases, thinking suffixes, upstream selectors, and bare model names to canonical provider/id grants", () => {
		const grants = normalizeGatewayModelGrants([
			"@smol",
			"anthropic/claude-sonnet-4-5:high",
			"openrouter/anthropic/claude-sonnet-4-5@anthropic:medium",
			"openai-codex/*",
			"claude-sonnet-4-5",
		]);
		expect(grants).toContain("anthropic/claude-sonnet-4-5");
		expect(grants).toContain("openrouter/anthropic/claude-sonnet-4.5");
		expect(grants).toContain("openai-codex/*");
		for (const grant of grants) {
			expect(grant).not.toContain("@");
			expect(grant).not.toMatch(/:(off|minimal|low|medium|high|xhigh|auto)$/);
			expect(grant.indexOf("/")).toBeGreaterThan(0);
		}
		expect(() => validateGatewayTunnelScope({ models: grants })).not.toThrow();
		expect(() => normalizeGatewayModelGrants(["*"])).toThrow(/wildcard broadening is not allowed/);
		expect(() => normalizeGatewayModelGrants(["@nonexistent_role_xyz"])).toThrow(/Unresolved/);
	});

	it("allocates unique per-run client keys so concurrent runs on the same host never collide or clobber each other", async () => {
		fakeSshTransport(() => tmpDir);

		const [tunnel1, tunnel2] = await Promise.all([
			ensureGatewayTunnel(
				target,
				{ models: ["anthropic/claude-sonnet-4-5"] },
				{
					gatewayUrl: "http://127.0.0.1:4310",
					remotePort: 4311,
					clientsPath,
					skipLocalDaemons: true,
					runId: "run-a",
				},
			),
			ensureGatewayTunnel(
				target,
				{ models: ["openai-codex/*"] },
				{
					gatewayUrl: "http://127.0.0.1:4310",
					remotePort: 4312,
					clientsPath,
					skipLocalDaemons: true,
					runId: "run-b",
				},
			),
		]);

		expect(tunnel1.clientName).not.toBe(tunnel2.clientName);
		expect(tunnel1.clientName).toMatch(/^worker-1-run-a-[0-9a-f]{8}$/);
		expect(tunnel2.clientName).toMatch(/^worker-1-run-b-[0-9a-f]{8}$/);

		const bothActive = parseAuthGatewayClients(await fs.readFile(clientsPath, "utf8"));
		expect(bothActive).toHaveLength(2);
		expect(bothActive.map(c => c.name).sort()).toEqual([tunnel1.clientName, tunnel2.clientName].sort());

		// Closing tunnel1 keeps tunnel2's token active in clients.json
		await tunnel1.close();
		const afterFirstClose = parseAuthGatewayClients(await fs.readFile(clientsPath, "utf8"));
		expect(afterFirstClose).toHaveLength(1);
		expect(afterFirstClose[0].name).toBe(tunnel2.clientName);
		expect(afterFirstClose[0].tokenSha256).toBe(hashGatewayClientToken(tunnel2.env[REMOTE_GATEWAY_TOKEN_ENV]));

		await tunnel2.close();
		expect(parseAuthGatewayClients(await fs.readFile(clientsPath, "utf8"))).toEqual([]);
	});

	it("preserves all concurrent client updates across separate OS processes without lost writes", async () => {
		const gatewayTunnelModuleUrl = new URL("../../src/remote/gateway-tunnel.ts", import.meta.url).href;
		const workerCount = 6;
		const procs = Array.from({ length: workerCount }, (_, idx) => {
			const clientName = `proc-worker-${idx}`;
			const script = [
				`import { mintGatewayClientToken } from ${JSON.stringify(gatewayTunnelModuleUrl)};`,
				`await mintGatewayClientToken(${JSON.stringify(clientsPath)}, ${JSON.stringify(clientName)}, { models: ["anthropic/claude-sonnet-4-5"] });`,
			].join("\n");
			return Bun.spawn({
				cmd: [process.execPath, "-e", script],
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			});
		});

		const exitCodes = await Promise.all(procs.map(p => p.exited));
		expect(exitCodes).toEqual(Array(workerCount).fill(0));

		const parsed = parseAuthGatewayClients(await fs.readFile(clientsPath, "utf8"));
		expect(parsed).toHaveLength(workerCount);
		expect(parsed.map(c => c.name).sort()).toEqual(
			Array.from({ length: workerCount }, (_, idx) => `proc-worker-${idx}`).sort(),
		);
	});

	it("authenticates newly minted tokens and revokes removed tokens immediately (<10ms) without waiting for a 10s timer", async () => {
		await fs.writeFile(clientsPath, "{}\n", { mode: 0o600 });
		const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
		await storage.credentials.set("anthropic", { type: "api_key", key: "synthetic-upstream-key" });
		const sonnet = createMockModel({ provider: "anthropic", id: "claude-sonnet-4-5" });
		const haiku = createMockModel({ provider: "anthropic", id: "claude-haiku-4-5" });

		const gateway = startAuthGateway({
			bind: "127.0.0.1:0",
			bearerTokens: [],
			storage,
			clients: [],
			resolveModel: id =>
				id.endsWith("claude-sonnet-4-5") ? sonnet : id.endsWith("claude-haiku-4-5") ? haiku : undefined,
			listModels: () => [sonnet, haiku],
			beforeClientAuth: () => reloadClients?.(),
		});
		const reloadClients = createAuthGatewayClientsReloader(clientsPath, "{}\n", gateway.setClients);

		try {
			// Mint a token and immediately call /v1/models with zero sleep
			const minted = await mintGatewayClientToken(clientsPath, allocateGatewayClientName("worker-1", "imm"), {
				models: ["anthropic/claude-sonnet-4-5"],
			});

			const immediateRes = await fetch(`${gateway.url}/v1/models`, {
				headers: { Authorization: `Bearer ${minted.token}` },
			});
			expect(immediateRes.status).toBe(200);
			const body = (await immediateRes.json()) as { data: Array<{ id: string }> };
			expect(body.data.map(m => m.id)).toEqual(["anthropic/claude-sonnet-4-5"]);

			// Revoke the token and immediately verify 401 with zero sleep
			const revoked = await revokeGatewayClientToken(clientsPath, minted.client.name, minted.tokenSha256);
			expect(revoked).toBe(true);

			const afterRevokeRes = await fetch(`${gateway.url}/v1/models`, {
				headers: { Authorization: `Bearer ${minted.token}` },
			});
			expect(afterRevokeRes.status).toBe(401);
		} finally {
			await gateway.close();
			storage.close();
		}
	});

	it("verifies broker and gateway identity + clientsPath enforcement and rejects arbitrary HTML or un-scoped servers", async () => {
		await fs.writeFile(clientsPath, "{}\n", { mode: 0o600 });

		// 1. Arbitrary HTML server returning 200 OK on every route must be rejected
		const htmlServer = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch() {
				return new Response("<html><body>ok</body></html>", {
					status: 200,
					headers: { "Content-Type": "text/html" },
				});
			},
		});
		const htmlUrl = `http://127.0.0.1:${htmlServer.port}`;
		try {
			expect(await probeAuthenticatedGateway(htmlUrl, clientsPath)).toBe(false);
			expect(await probeAuthenticatedBroker(htmlUrl, "any-token")).toBe(false);
			await expect(ensureLocalGatewayDaemons({ gatewayUrl: htmlUrl, clientsPath })).rejects.toThrow(
				/failed omp auth-gateway identity/,
			);
		} finally {
			htmlServer.stop(true);
		}

		// 2. Real auth-broker with valid vs invalid token
		const brokerStorage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
		await brokerStorage.credentials.reload();
		const broker = startAuthBroker({
			storage: brokerStorage,
			bind: "127.0.0.1:0",
			bearerTokens: ["valid-broker-token-123"],
			disableRefresher: true,
			version: "18.17.0",
		});
		try {
			expect(await probeAuthenticatedBroker(broker.url, "wrong-broker-token")).toBe(false);
			expect(await probeAuthenticatedBroker(broker.url, "valid-broker-token-123")).toBe(true);
		} finally {
			await broker.close();
			brokerStorage.close();
		}

		// 3. Gateway serving a DIFFERENT clients.json must be rejected by probeAuthenticatedGateway
		const otherClientsPath = path.join(tmpDir, "other-clients.json");
		await fs.writeFile(otherClientsPath, "{}\n", { mode: 0o600 });
		const gwStorage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
		const wrongGateway = startAuthGateway({
			bind: "127.0.0.1:0",
			bearerTokens: ["master-only-token"],
			storage: gwStorage,
			clients: [],
			listModels: () => [],
			resolveModel: () => undefined,
			beforeClientAuth: () => reloadOther?.(),
		});
		const reloadOther = createAuthGatewayClientsReloader(otherClientsPath, "{}\n", wrongGateway.setClients);
		try {
			expect(await probeAuthenticatedGateway(wrongGateway.url, clientsPath)).toBe(false);
			expect(await probeAuthenticatedGateway(wrongGateway.url, otherClientsPath)).toBe(true);
		} finally {
			await wrongGateway.close();
			gwStorage.close();
		}
	});

	it("revokes the minted token when ensureConnection fails and on process-exit cleanup without killing reused services", async () => {
		fakeSshTransport(() => tmpDir);
		vi.spyOn(connectionManager, "ensureConnection").mockRejectedValueOnce(new Error("SSH master connection refused"));

		await expect(
			ensureGatewayTunnel(
				target,
				{ models: ["anthropic/*"] },
				{
					gatewayUrl: "http://127.0.0.1:4310",
					remotePort: 4310,
					clientsPath,
					skipLocalDaemons: true,
				},
			),
		).rejects.toThrow("SSH master connection refused");

		// Token minted before ensureConnection failed must be revoked from clients.json
		expect(parseAuthGatewayClients(await fs.readFile(clientsPath, "utf8"))).toEqual([]);

		// Mint a sibling process's client token in clients.json and run a reused gateway
		const siblingMinted = await mintGatewayClientToken(clientsPath, "other-proc-run-1", {
			models: ["openai-codex/*"],
		});
		const gwStorage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
		const initialClientsText = await fs.readFile(clientsPath, "utf8");
		const reusedGateway = startAuthGateway({
			bind: "127.0.0.1:0",
			bearerTokens: [],
			storage: gwStorage,
			clients: parseAuthGatewayClients(initialClientsText),
			listModels: () => [],
			resolveModel: () => undefined,
			beforeClientAuth: () => reloadReused?.(),
		});
		const reloadReused = createAuthGatewayClientsReloader(clientsPath, initialClientsText, reusedGateway.setClients);

		try {
			// Now open a valid tunnel reusing reusedGateway and trigger exit cleanup without calling tunnel.close()
			const tunnel = await ensureGatewayTunnel(
				target,
				{ models: ["anthropic/*"] },
				{
					gatewayUrl: reusedGateway.url,
					remotePort: 4310,
					clientsPath,
				},
			);
			expect(parseAuthGatewayClients(await fs.readFile(clientsPath, "utf8"))).toHaveLength(2);

			await cleanupActiveGatewayTunnelsForExit(postmortem.Reason.SIGINT);

			// Our process's tunnel token is revoked, but the sibling process's token and the reused gateway remain active
			const remaining = parseAuthGatewayClients(await fs.readFile(clientsPath, "utf8"));
			expect(remaining.map(c => c.name)).toEqual(["other-proc-run-1"]);
			const siblingRes = await fetch(`${reusedGateway.url}/v1/models`, {
				headers: { Authorization: `Bearer ${siblingMinted.token}` },
			});
			expect(siblingRes.status).toBe(200);
			await tunnel.close();
		} finally {
			await reusedGateway.close();
			gwStorage.close();
		}
	});

	it("constructs ssh -O forward -R on fakeSshTransport, keeps token in env only (never argv), and revokes on close()", async () => {
		const fake = fakeSshTransport(() => tmpDir);
		const spawnSpy = vi.spyOn(ptree, "spawn");

		const tunnel = await ensureGatewayTunnel(
			target,
			{ models: ["anthropic/*"] },
			{
				gatewayUrl: "http://127.0.0.1:4310",
				remotePort: 4310,
				clientsPath,
				skipLocalDaemons: true,
			},
		);

		expect(tunnel.url).toBe("http://127.0.0.1:4310");
		expect(tunnel.remotePort).toBe(4310);
		expect(tunnel.clientName).toMatch(/^worker-1-/);
		expect(tunnel.env[REMOTE_GATEWAY_URL_ENV]).toBe("http://127.0.0.1:4310");
		const rawToken = tunnel.env[REMOTE_GATEWAY_TOKEN_ENV];
		expect(typeof rawToken).toBe("string");
		expect(rawToken.length).toBeGreaterThanOrEqual(32);

		expect(fake.commands).toHaveLength(1);
		expect(fake.commands[0].target).toEqual(target);
		expect(fake.commands[0].command).toContain("-O forward -R 127.0.0.1:4310:127.0.0.1:4310");

		for (const call of spawnSpy.mock.calls) {
			const argv = call[0] as string[];
			const joined = argv.join(" ");
			expect(joined).not.toContain(rawToken);
			expect(joined).not.toContain(REMOTE_GATEWAY_TOKEN_ENV);
		}
		for (const recorded of fake.commands) {
			expect(recorded.command).not.toContain(rawToken);
			expect(recorded.command).not.toContain(REMOTE_GATEWAY_TOKEN_ENV);
		}

		vi.spyOn(connectionManager, "buildRemoteCommand").mockResolvedValueOnce([
			"-n",
			"-o",
			"ControlMaster=auto",
			"-o",
			"ControlPath=/tmp/omp-ctrl/%C.sock",
			"dev@203.0.113.5",
			": # ssh -O forward -R 127.0.0.1:4310:127.0.0.1:4310",
		]);
		const prodArgv = await buildReverseForwardArgv(target, "forward", "127.0.0.1:4310:127.0.0.1:4310");
		expect(prodArgv).toEqual([
			"ssh",
			"-O",
			"forward",
			"-R",
			"127.0.0.1:4310:127.0.0.1:4310",
			"-n",
			"-o",
			"ControlMaster=auto",
			"-o",
			"ControlPath=/tmp/omp-ctrl/%C.sock",
			"dev@203.0.113.5",
		]);

		const beforeClose = parseAuthGatewayClients(await fs.readFile(clientsPath, "utf8"));
		expect(beforeClose).toHaveLength(1);
		expect(beforeClose[0].name).toBe(tunnel.clientName);

		await tunnel.close();

		const afterClose = parseAuthGatewayClients(await fs.readFile(clientsPath, "utf8"));
		expect(afterClose).toEqual([]);
		expect(fake.commands).toHaveLength(2);
		expect(fake.commands[1].command).toContain("-O cancel -R 127.0.0.1:4310:127.0.0.1:4310");

		await tunnel.close();
		expect(fake.commands).toHaveLength(2);
	});

	it("does not clobber a newer host token when a superseded tunnel handle is closed late", async () => {
		const first = await mintGatewayClientToken(clientsPath, "worker-1", { models: ["anthropic/*"] });
		const second = await mintGatewayClientToken(clientsPath, "worker-1", { models: ["openai-codex/*"] });
		expect(second.tokenSha256).not.toBe(first.tokenSha256);

		const revokedStale = await revokeGatewayClientToken(clientsPath, "worker-1", first.tokenSha256);
		expect(revokedStale).toBe(false);

		const remaining = parseAuthGatewayClients(await fs.readFile(clientsPath, "utf8"));
		expect(remaining).toHaveLength(1);
		expect(remaining[0].tokenSha256).toBe(second.tokenSha256);

		const revokedCurrent = await revokeGatewayClientToken(clientsPath, "worker-1", second.tokenSha256);
		expect(revokedCurrent).toBe(true);
		expect(parseAuthGatewayClients(await fs.readFile(clientsPath, "utf8"))).toEqual([]);
	});

	it("uses in-memory AuthStorage (never opening remote agent.db or remote broker) and overrides remote models.yml API keys in remote gateway mode", async () => {
		process.env[REMOTE_GATEWAY_URL_ENV] = "http://127.0.0.1:4399/";
		process.env[REMOTE_GATEWAY_TOKEN_ENV] = "remote-secret-bearer-token-xyz";

		const resolved = resolveRemoteGatewayEnv();
		expect(resolved).toEqual({
			baseUrl: "http://127.0.0.1:4399",
			apiKeyConfig: REMOTE_GATEWAY_TOKEN_ENV,
		});

		const remoteAgentDir = path.join(tmpDir, "remote-agent-dir");
		await fs.mkdir(remoteAgentDir, { recursive: true });
		// Poison remote config.yml with an unreachable broker URL and invalid policy
		await fs.writeFile(
			path.join(remoteAgentDir, "config.yml"),
			["auth:", "  broker:", "    url: http://127.0.0.1:1", "    token: dead-token"].join("\n"),
			"utf8",
		);
		// Poison remote models.yml with a conflicting provider apiKey, baseUrl, and transport
		const remoteModelsYml = path.join(remoteAgentDir, "models.yml");
		await fs.writeFile(
			remoteModelsYml,
			[
				"providers:",
				"  anthropic:",
				"    baseUrl: https://remote-models-yml-override.example.com",
				"    apiKey: REMOTE_MODELS_YML_SECRET_KEY",
				"    transport: provider",
				"    headers:",
				"      Authorization: Bearer REMOTE_HEADER_SECRET",
			].join("\n"),
			"utf8",
		);

		const authStorage = await discoverAuthStorage(remoteAgentDir);
		const sdkStorage = await discoverSdkAuthStorage(remoteAgentDir, { cwd: tmpDir });
		try {
			// Remote agent.db was NEVER created on disk
			const entries = await fs.readdir(remoteAgentDir);
			expect(entries).not.toContain("agent.db");

			const registry = new ModelRegistry(authStorage, remoteModelsYml);
			const allModels = registry.getAll();
			const sonnet = allModels.find(m => m.provider === "anthropic");
			expect(sonnet).toBeDefined();
			expect(sonnet?.transport).toBe("pi-native");
			expect(sonnet?.baseUrl).toBe("http://127.0.0.1:4399");

			const apiKey = await registry.getApiKey(sonnet!);
			expect(apiKey).toBe("remote-secret-bearer-token-xyz");
			expect(await registry.getApiKeyForProvider("anthropic")).toBe("remote-secret-bearer-token-xyz");
			expect(authStorage.credentials.list()).toEqual([]);
		} finally {
			authStorage.close();
			sdkStorage.close();
		}
	});
});

describe.skipIf(!sshLocalhostAvailable)("remote/gateway-tunnel loopback integration (ssh localhost)", () => {
	let tmpDir: string;
	let clientsPath: string;
	let receivedHeaders: Array<{ path: string; auth: string | null }> = [];
	let server: Bun.Server<undefined> | null = null;

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-loopback-tunnel-"));
		clientsPath = path.join(tmpDir, "clients.json");
		receivedHeaders = [];
		server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				const url = new URL(req.url);
				if (url.pathname === "/healthz") {
					return Response.json({ ok: true });
				}
				const auth = req.headers.get("authorization");
				if (!req.headers.get(GATEWAY_PROBE_HEADER)) {
					receivedHeaders.push({ path: url.pathname, auth });
				}
				const rawClients = await fs.readFile(clientsPath, "utf8").catch(() => "{}");
				const clients = parseAuthGatewayClients(rawClients);
				const bearer = auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length).trim() : "";
				const digest = bearer ? hashGatewayClientToken(bearer) : "";
				const matched = clients.find(c => c.tokenSha256 === digest);
				if (!matched) {
					return Response.json({ error: "unauthorized" }, { status: 401 });
				}
				return Response.json({
					object: "list",
					client: matched.name,
					models: matched.models ?? [],
				});
			},
		});
	});

	afterEach(async () => {
		await cleanupActiveGatewayTunnelsForExit(postmortem.Reason.MANUAL);
		await connectionManager.closeConnection("loopback-test").catch(() => {});
		server?.stop(true);
		server = null;
		await fs.rm(tmpDir, { recursive: true, force: true });
	});

	it("establishes a real SSH reverse forward to localhost and routes an authenticated request to the stub gateway", async () => {
		const stubUrl = `http://127.0.0.1:${server!.port}`;
		const remotePort = 20_000 + crypto.randomInt(0, 35_000);
		const loopbackTarget = { name: "loopback-test", host: "localhost" };

		const tunnel = await ensureGatewayTunnel(
			loopbackTarget,
			{ models: ["anthropic/claude-sonnet-4-5"] },
			{
				gatewayUrl: stubUrl,
				remotePort,
				clientsPath,
			},
		);

		try {
			expect(tunnel.url).toBe(`http://127.0.0.1:${remotePort}`);
			expect(tunnel.clientName).toMatch(/^loopback-test-/);
			const sshArgs = await connectionManager.buildRemoteCommand(
				loopbackTarget,
				`sh -c 'IFS= read -r TOK && curl -fsS -H "Authorization: Bearer $TOK" ${tunnel.url}/v1/models'`,
				{ allowStdin: true },
			);
			const child = ptree.spawn(["ssh", ...sshArgs], {
				stdin: Buffer.from(`${tunnel.env[REMOTE_GATEWAY_TOKEN_ENV]}\n`),
				stderr: "full",
			});
			const res = await child.wait({ allowNonZero: true, stderr: "full" });
			expect(res.ok).toBe(true);
			const payload = JSON.parse(res.stdout) as {
				object: string;
				client: string;
				models: string[];
			};
			expect(payload).toEqual({
				object: "list",
				client: tunnel.clientName,
				models: ["anthropic/claude-sonnet-4-5"],
			});
			expect(receivedHeaders).toHaveLength(1);
			expect(receivedHeaders[0].path).toBe("/v1/models");
		} finally {
			await tunnel.close();
		}

		const afterClients = parseAuthGatewayClients(await fs.readFile(clientsPath, "utf8"));
		expect(afterClients).toEqual([]);
	});
});
