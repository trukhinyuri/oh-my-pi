import { spawnSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "bun:test";
import { AuthGatewayClientTable, parseAuthGatewayClients } from "@oh-my-pi/pi-ai/auth-gateway";
import type { AssistantMessage, AssistantMessageEvent } from "@oh-my-pi/pi-ai/types";
import * as piUtils from "@oh-my-pi/pi-utils";
import { isRecord, ptree } from "@oh-my-pi/pi-utils";
import { VERSION } from "@oh-my-pi/pi-utils/dirs";
import { resetSettingsForTest, Settings } from "../../src/config/settings";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { resolveDoctorRepo, runRemoteDoctor } from "../../src/remote/doctor";
import { ensureGatewayTunnel, getDefaultGatewayClientsPath } from "../../src/remote/gateway-tunnel";
import { RemoteHostPool, setRemoteHostPoolForTests } from "../../src/remote/host-pool";
import { runOnRemoteWorker } from "../../src/remote/remote-worker";
import { syncRepoToRemote } from "../../src/remote/repo-sync";
import { buildRemoteRunSpec } from "../../src/remote/run-spec";
import { closeAllConnections } from "../../src/ssh/connection-manager";
import { mergeIsolatedChanges, prepareIsolationContext, runIsolatedSubprocess } from "../../src/task/isolation-runner";
import type { AgentDefinition } from "../../src/task/types";
function probeLoopbackSsh(): { ok: boolean; reason?: string } {
	const res = spawnSync("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "localhost", "true"], {
		stdio: "pipe",
		timeout: 6_000,
	});
	if (res.status === 0) return { ok: true };
	const stderr = res.stderr?.toString("utf-8").trim() || res.error?.message || `exit ${res.status}`;
	return { ok: false, reason: stderr };
}

function encodeSseEvents(events: AssistantMessageEvent[]): Uint8Array {
	const chunks = events.map(ev => `data: ${JSON.stringify(ev)}\n\n`).join("") + "data: [DONE]\n\n";
	return new TextEncoder().encode(chunks);
}

function makeAssistantMessage(overrides: Partial<AssistantMessage>): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 10,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 20,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
		...overrides,
	};
}

const loopbackProbe = probeLoopbackSsh();
const cliEntryPath = path.resolve(import.meta.dir, "../../src/cli.ts");

const loopbackAgent: AgentDefinition = {
	name: "task",
	description: "Loopback remote worker test agent",
	systemPrompt: "You are a remote test worker.",
	source: "bundled",
	model: ["anthropic/claude-sonnet-4-5"],
	tools: ["read", "write", "edit"],
};

describe("SSH loopback remote worker integration", () => {
	let suiteTmpRoot: string;
	let savedEnv: Record<string, string | undefined>;
	let gatewayServer: { port?: number; stop(closeActiveConnections?: boolean): void } | undefined;
	let gatewayUrl = "";
	let onHoldStreamStarted: (() => void) | undefined;
	const clientTable = new AuthGatewayClientTable({ restrict: () => Symbol("lease"), unrestrict() {} }, []);

	async function reloadGatewayClientsFromDisk(): Promise<void> {
		try {
			const raw = await Bun.file(getDefaultGatewayClientsPath()).text();
			clientTable.set(parseAuthGatewayClients(raw));
		} catch {
			clientTable.set([]);
		}
	}

	function extractBearer(req: Request): string | undefined {
		const header = req.headers.get("authorization") ?? "";
		const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
		return match?.[1];
	}
	beforeAll(async () => {
		suiteTmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-loopback-suite-"));
		savedEnv = {
			XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
			XDG_DATA_HOME: process.env.XDG_DATA_HOME,
			XDG_STATE_HOME: process.env.XDG_STATE_HOME,
			XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
			PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
			OMP_REMOTE_WORK_DIR: process.env.OMP_REMOTE_WORK_DIR,
			OMP_AUTH_GATEWAY_URL: process.env.OMP_AUTH_GATEWAY_URL,
		};

		gatewayServer = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async req => {
				const url = new URL(req.url);
				if (req.method === "GET" && url.pathname === "/healthz") {
					return Response.json({ ok: true, status: "ok" });
				}
				if (req.method === "GET" && url.pathname === "/v1/models") {
					await reloadGatewayClientsFromDisk();
					const token = extractBearer(req);
					const scope = token ? clientTable.authenticate(token) : undefined;
					if (!scope) {
						return Response.json({ error: { message: "Unauthorized gateway bearer" } }, { status: 401 });
					}
					return Response.json({ object: "list", data: [] });
				}
				if (req.method === "POST" && url.pathname === "/v1/pi/stream") {
					await reloadGatewayClientsFromDisk();
					const token = extractBearer(req);
					const scope = token ? clientTable.authenticate(token) : undefined;
					if (!scope) {
						return Response.json({ error: { message: "Unauthorized gateway bearer" } }, { status: 401 });
					}

					const raw: unknown = await req.json();
					const modelObj = isRecord(raw) && isRecord(raw.model) ? raw.model : {};
					const provider = typeof modelObj.provider === "string" ? modelObj.provider : "anthropic";
					const modelId = typeof modelObj.id === "string" ? modelObj.id : "claude-sonnet-4-5";
					if (!scope.allows({ provider, id: modelId } as never)) {
						return Response.json(
							{ error: { message: `Model ${provider}/${modelId} is not permitted for client ${scope.name}` } },
							{ status: 403 },
						);
					}

					const context = isRecord(raw) && isRecord(raw.context) ? raw.context : {};
					const messages = Array.isArray(context.messages) ? context.messages : [];
					const fullText = JSON.stringify(messages);

					if (fullText.includes("ABORT_TEST_HOLD")) {
						onHoldStreamStarted?.();
						return new Response(
							new ReadableStream<Uint8Array>({
								start(controller) {
									controller.enqueue(new TextEncoder().encode(": keepalive\n\n"));
								},
							}),
							{ status: 200, headers: { "Content-Type": "text/event-stream" } },
						);
					}

					const toolResultCount = messages.filter(m => isRecord(m) && m.role === "toolResult").length;
					if (toolResultCount === 0) {
						const toolCall = {
							type: "toolCall" as const,
							id: "call_write_loopback_1",
							name: "write",
							arguments: {
								path: "loopback-created.txt",
								content: "created by omp worker over ssh localhost\n",
								i: "Writing loopback-created.txt",
							},
						};
						const msg = makeAssistantMessage({
							stopReason: "toolUse",
							content: [toolCall],
						});
						return new Response(
							encodeSseEvents([
								{ type: "start", partial: { ...msg, content: [] } },
								{ type: "toolcall_start", contentIndex: 0, partial: msg },
								{
									type: "toolcall_delta",
									contentIndex: 0,
									delta: JSON.stringify(toolCall.arguments),
									partial: msg,
								},
								{ type: "toolcall_end", contentIndex: 0, toolCall, partial: msg },
								{ type: "done", reason: "toolUse", message: msg },
							]),
							{ status: 200, headers: { "Content-Type": "text/event-stream" } },
						);
					}

					const textContent = "Created loopback-created.txt on remote worker.";
					const doneMsg = makeAssistantMessage({
						stopReason: "stop",
						content: [{ type: "text", text: textContent }],
					});
					return new Response(
						encodeSseEvents([
							{ type: "start", partial: { ...doneMsg, content: [] } },
							{ type: "text_start", contentIndex: 0, partial: doneMsg },
							{ type: "text_delta", contentIndex: 0, delta: textContent, partial: doneMsg },
							{ type: "text_end", contentIndex: 0, content: textContent, partial: doneMsg },
							{ type: "done", reason: "stop", message: doneMsg },
						]),
						{ status: 200, headers: { "Content-Type": "text/event-stream" } },
					);
				}
				return new Response("Not Found", { status: 404 });
			},
		});
		gatewayUrl = `http://127.0.0.1:${gatewayServer.port}`;
	});

	afterAll(async () => {
		await closeAllConnections();
		gatewayServer?.stop(true);
		for (const [k, v] of Object.entries(savedEnv)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		await fs.rm(suiteTmpRoot, { recursive: true, force: true });
	});

	let testDir: string;
	let repoDir: string;
	let workerEnvDir: string;
	let remoteWorkDir: string;
	let artifactsDir: string;
	let workerCommand: string;

	beforeEach(async () => {
		testDir = await fs.mkdtemp(path.join(suiteTmpRoot, "case-"));
		repoDir = path.join(testDir, "coord-repo");
		workerEnvDir = path.join(testDir, "worker-env");
		remoteWorkDir = path.join(testDir, "remote-work");
		artifactsDir = path.join(testDir, "artifacts");
		await fs.mkdir(repoDir, { recursive: true });
		await fs.mkdir(workerEnvDir, { recursive: true });
		await fs.mkdir(remoteWorkDir, { recursive: true });
		await fs.mkdir(artifactsDir, { recursive: true });

		process.env.XDG_CONFIG_HOME = path.join(testDir, "coord-xdg", "c");
		process.env.XDG_DATA_HOME = path.join(testDir, "coord-xdg", "d");
		process.env.XDG_STATE_HOME = path.join(testDir, "coord-xdg", "s");
		process.env.XDG_CACHE_HOME = path.join(testDir, "coord-xdg", "cache");
		process.env.PI_CODING_AGENT_DIR = path.join(testDir, "coord-xdg", "agent");
		process.env.OMP_REMOTE_WORK_DIR = remoteWorkDir;
		process.env.OMP_AUTH_GATEWAY_URL = gatewayUrl;
		// The gateway clients file lives under the machine-global `~/.omp/remote` root, which
		// neither PI_CODING_AGENT_DIR nor XDG_* (read once at startup) relocate; without this
		// every run minted tokens into the user's real `~/.omp/remote/gateway/clients.json`.
		vi.spyOn(piUtils, "getRemoteDir").mockReturnValue(path.join(testDir, "coord-remote"));

		setRemoteHostPoolForTests(undefined);
		AgentRegistry.resetGlobalForTests();
		resetSettingsForTest();

		await ptree.exec(["git", "init"], { cwd: repoDir });
		await ptree.exec(["git", "config", "user.email", "loopback@example.com"], { cwd: repoDir });
		await ptree.exec(["git", "config", "user.name", "Loopback Test"], { cwd: repoDir });
		await Bun.write(path.join(repoDir, "README.md"), "# Loopback Coordinator Repo\n");
		await ptree.exec(["git", "add", "README.md"], { cwd: repoDir });
		await ptree.exec(["git", "commit", "-m", "initial"], { cwd: repoDir });

		workerCommand = [
			"env",
			`HOME=${workerEnvDir}`,
			`XDG_CONFIG_HOME=${workerEnvDir}/c`,
			`XDG_DATA_HOME=${workerEnvDir}/d`,
			`XDG_STATE_HOME=${workerEnvDir}/s`,
			`XDG_CACHE_HOME=${workerEnvDir}/cache`,
			`PI_CODING_AGENT_DIR=${workerEnvDir}/agent`,
			`OMP_REMOTE_WORK_DIR=${remoteWorkDir}`,
			// A compiled omp binary serves as the Bun runtime only with BUN_BE_BUN=1; ssh does not
			// forward the coordinator's environment, so without it `cli.ts` is ignored and the
			// worker reports the binary's own version (probe: "omp version mismatch").
			...(process.env.BUN_BE_BUN ? [`BUN_BE_BUN=${process.env.BUN_BE_BUN}`] : []),
			process.execPath,
			cliEntryPath,
		].join(" ");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		onHoldStreamStarted = undefined;
		setRemoteHostPoolForTests(undefined);
		AgentRegistry.resetGlobalForTests();
		resetSettingsForTest();
		await closeAllConnections();
		await fs.rm(testDir, { recursive: true, force: true });
	});

	const runTest = loopbackProbe.ok ? test : test.skip;

	runTest(
		"executes an isolated subagent over ssh localhost via omp worker --stdio and merges the returned patch into the coordinator checkout",
		async () => {
			const settings = await Settings.init({
				inMemory: true,
				overrides: {
					"remote.enabled": true,
					"remote.placement": "spread",
					"remote.hosts": [
						{
							name: "localhost",
							ssh: "localhost",
							slots: 2,
							command: workerCommand,
						},
					],
				},
			});

			const pool = new RemoteHostPool({ settings, expectedOmpVersion: VERSION });
			setRemoteHostPoolForTests(pool);

			const context = await prepareIsolationContext(repoDir);
			const result = await runIsolatedSubprocess({
				context,
				agentId: "LoopbackRemote1",
				openWorkspace: async () => {
					throw new Error("local openWorkspace must not be called when placed on ssh localhost");
				},
				mergeMode: "patch",
				artifactsDir,
				buildFailureResult: err => {
					throw err;
				},
				baseOptions: {
					cwd: repoDir,
					agent: loopbackAgent,
					task: "Create loopback-created.txt",
					id: "LoopbackRemote1",
					index: 0,
					host: "localhost",
					modelOverride: "anthropic/claude-sonnet-4-5:high",
					structured: false,
					enableLsp: false,
					enableMCP: false,
					noContextFiles: true,
					artifactsDir,
					settings,
				},
			});

			expect({ exitCode: result.exitCode, error: result.error, stderr: result.stderr }).toEqual({
				exitCode: 0,
				error: undefined,
				stderr: "",
			});
			expect(result.output).toContain("Created loopback-created.txt");
			expect(result.patchPath).toBe(path.join(artifactsDir, "LoopbackRemote1.patch"));
			expect(AgentRegistry.global().get("LoopbackRemote1")?.home).toBe("remote:localhost");

			// Verify the tunnel token was revoked from clients.json upon completion.
			await reloadGatewayClientsFromDisk();
			const remainingClients = JSON.parse(await Bun.file(getDefaultGatewayClientsPath()).text()) as Record<
				string,
				unknown
			>;
			expect(Object.keys(remainingClients)).toHaveLength(0);

			// Verify gateway enforces model scope (403 for ungranted model) and revokes token on close (401).
			const scopedTunnel = await ensureGatewayTunnel(
				{ name: "localhost", host: "localhost" },
				{ models: ["anthropic/claude-sonnet-4-5"] },
			);
			const ungrantedRes = await fetch(`${scopedTunnel.url}/v1/pi/stream`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${scopedTunnel.env.OMP_REMOTE_GATEWAY_TOKEN}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ model: { provider: "openai", id: "gpt-5" }, context: { messages: [] } }),
			});
			expect(ungrantedRes.status).toBe(403);
			await scopedTunnel.close();
			const revokedRes = await fetch(`${gatewayUrl}/v1/models`, {
				headers: {
					Authorization: `Bearer ${scopedTunnel.env.OMP_REMOTE_GATEWAY_TOKEN}`,
				},
			});
			expect(revokedRes.status).toBe(401);
			// Verify worker in remote gateway mode never created a disk agent.db in its personal PI_CODING_AGENT_DIR.
			expect(await Bun.file(path.join(workerEnvDir, "agent", "agent.db")).exists()).toBe(false);

			// Before merge, file does not exist in coordinator checkout.
			expect(await Bun.file(path.join(repoDir, "loopback-created.txt")).exists()).toBe(false);

			// Merge returned patch into coordinator checkout via mergeIsolatedChanges (branch mode fallback).
			const merged = await mergeIsolatedChanges({
				repoRoot: repoDir,
				result,
				mergeMode: "branch",
			});
			expect(merged.changesApplied).toBe(true);
			expect(merged.hadAnyChanges).toBe(true);
			expect(await Bun.file(path.join(repoDir, "loopback-created.txt")).text()).toBe(
				"created by omp worker over ssh localhost\n",
			);
			pool.dispose();

			// `omp remote doctor` reaches the same host over ssh, confirms the worker binary and
			// that the run's sync left the coordinator HEAD in the remote mirror.
			const repo = await resolveDoctorRepo(repoDir);
			const report = await runRemoteDoctor(
				{ name: "localhost", host: "localhost" },
				{
					hostName: "localhost",
					destination: "localhost",
					command: workerCommand,
					configured: true,
					remoteEnabled: true,
					repo,
				},
			);
			const byId = Object.fromEntries(report.checks.map(check => [check.id, check]));
			expect(report.checks.filter(check => check.status === "fail")).toEqual([]);
			expect(byId.omp?.status).toBe("ok");
			expect(byId["repo-sync"]?.detail).toContain("mirror warm");
		},
		60_000,
	);

	runTest(
		"abort path kills the remote worker process group over ssh localhost and leaves no worker process",
		async () => {
			const settings = await Settings.init({
				inMemory: true,
				overrides: {
					"remote.enabled": true,
					"remote.placement": "spread",
				},
			});

			const target = { name: "localhost", host: "localhost" };
			const synced = await syncRepoToRemote({
				target,
				repoRoot: repoDir,
				runId: "LoopbackAbort1",
				settings,
			});

			const spec = buildRemoteRunSpec(
				{
					cwd: repoDir,
					agent: loopbackAgent,
					task: "ABORT_TEST_HOLD: wait for abort",
					id: "LoopbackAbort1",
					index: 0,
					modelOverride: "anthropic/claude-sonnet-4-5",
					structured: false,
					enableLsp: false,
					enableMCP: false,
					noContextFiles: true,
				},
				{
					repoKey: synced.repoKey,
					baseRef: synced.baseRef,
					baseSha: synced.baseSha,
					baselinePatch: synced.baselinePatch,
					baselinePatchSha: synced.baselinePatchSha,
				},
			);

			const tunnel = await ensureGatewayTunnel(target, {
				models: ["anthropic/claude-sonnet-4-5"],
			});

			let workerPgid: number | undefined;
			const ac = new AbortController();
			const { promise: streamStarted, resolve: notifyStarted } = Promise.withResolvers<void>();
			onHoldStreamStarted = notifyStarted;

			const outcomePromise = runOnRemoteWorker({
				target,
				command: workerCommand,
				env: {
					OMP_REMOTE_WORK_DIR: remoteWorkDir,
					...tunnel.env,
				},
				spec,
				artifactsDir,
				signal: ac.signal,
				onReady: info => {
					workerPgid = info.pgid;
				},
			});

			await streamStarted;
			ac.abort(new Error("abort loopback worker"));

			const outcome = await outcomePromise;
			await tunnel.close();
			expect(outcome.result.aborted).toBe(true);
			expect(workerPgid).toBeDefined();

			// Verify no process in workerPgid remains alive on localhost.
			let pgidAlive = true;
			try {
				process.kill(-workerPgid!, 0);
			} catch {
				pgidAlive = false;
			}
			expect(pgidAlive).toBe(false);
		},
		45_000,
	);
});
