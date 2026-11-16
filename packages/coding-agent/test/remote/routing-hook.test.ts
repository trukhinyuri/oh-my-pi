import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as piUtils from "@oh-my-pi/pi-utils";
import { ptree } from "@oh-my-pi/pi-utils";
import { resetSettingsForTest, Settings } from "../../src/config/settings";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { RemoteHostPool, setRemoteHostPoolForTests } from "../../src/remote/host-pool";
import { sha256Hex } from "../../src/remote/repo-sync";
import { cfgRemoteEnabled } from "../../src/remote/settings";
import { mergeIsolatedChanges, prepareIsolationContext, runIsolatedSubprocess } from "../../src/task/isolation-runner";
import { resolveEffectiveSubagentPolicy } from "../../src/task/structured-subagent";
import { getTaskSchema, type AgentDefinition } from "../../src/task/types";
import { runSubprocessPlaced } from "../../src/thread/executor-routing";
import type { ToolSession } from "../../src/tools";
import { fakeSshTransport } from "../helpers/fake-ssh-transport";

const sampleAgent: AgentDefinition = {
	name: "task",
	description: "Task worker",
	systemPrompt: "Prompt",
	source: "bundled",
	model: ["anthropic/claude-sonnet-4-5"],
	tools: ["read", "grep", "glob", "find", "write", "edit"],
};
describe("remote routing hook & preflight policy", () => {
	let tmpDir: string;
	let repoDir: string;
	let remoteHome: string;
	let artifactsDir: string;

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-routing-hook-test-"));
		repoDir = path.join(tmpDir, "repo");
		remoteHome = path.join(tmpDir, "remote-home");
		artifactsDir = path.join(tmpDir, "artifacts");
		await fs.mkdir(repoDir, { recursive: true });
		await fs.mkdir(remoteHome, { recursive: true });
		await fs.mkdir(artifactsDir, { recursive: true });
		// Keep minted gateway client tokens out of the user's real ~/.omp/remote/gateway/clients.json.
		vi.spyOn(piUtils, "getRemoteDir").mockReturnValue(path.join(tmpDir, "coord-remote"));
		setRemoteHostPoolForTests(undefined);
		AgentRegistry.resetGlobalForTests();
		resetSettingsForTest();

		await ptree.exec(["git", "init"], { cwd: repoDir });
		await ptree.exec(["git", "config", "user.name", "Test"], { cwd: repoDir });
		await ptree.exec(["git", "config", "user.email", "test@example.com"], { cwd: repoDir });
		await Bun.write(path.join(repoDir, "README.md"), "# Repo\n");
		await ptree.exec(["git", "add", "README.md"], { cwd: repoDir });
		await ptree.exec(["git", "commit", "-m", "initial"], { cwd: repoDir });
	});

	afterEach(async () => {
		setRemoteHostPoolForTests(undefined);
		vi.restoreAllMocks();
		AgentRegistry.resetGlobalForTests();
		resetSettingsForTest();
		await fs.rm(tmpDir, { recursive: true, force: true });
	});

	test("runIsolatedSubprocess places on remote host, skips local workspace creation, and mergeIsolatedChanges applies returned patch", async () => {
		fakeSshTransport(() => remoteHome);

		const createdPatch = [
			"diff --git a/from-remote.txt b/from-remote.txt",
			"new file mode 100644",
			"index 0000000..e69de29",
			"--- /dev/null",
			"+++ b/from-remote.txt",
			"@@ -0,0 +1 @@",
			"+hello from remote routing hook",
			"",
		].join("\n");
		const patchSha = sha256Hex(createdPatch);

		const workerScript = path.join(tmpDir, "hook-worker.js");
		await Bun.write(
			workerScript,
			[
				'if (process.argv.includes("--version")) { console.log("18.17.0"); process.exit(0); }',
				'if (process.argv.includes("worker") && process.argv.includes("--help")) { console.log("--stdio"); process.exit(0); }',
				'const readline = require("node:readline");',
				'console.log(JSON.stringify({ type: "ready", pid: process.pid, pgid: process.pid, ompVersion: "18.17.0" }));',
				"const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
				'rl.on("line", line => {',
				"  const msg = JSON.parse(line);",
				'  if (msg.type === "run") {',
				"    console.log(JSON.stringify({",
				'      type: "result",',
				"      singleResult: {",
				"        index: 0,",
				"        id: msg.spec.id,",
				"        agent: 'task',",
				"        agentSource: 'bundled',",
				"        task: msg.spec.task,",
				"        exitCode: 0,",
				"        output: 'created from-remote.txt',",
				"        stderr: '',",
				"        truncated: false,",
				"        durationMs: 15,",
				"        tokens: 12,",
				"      },",
				`      patch: { inline: ${JSON.stringify(createdPatch)}, sha256: ${JSON.stringify(patchSha)}, bytes: ${Buffer.byteLength(createdPatch)} },`,
				"      nestedPatches: [],",
				"    }));",
				"    process.exit(0);",
				"  }",
				"});",
			].join("\n"),
		);

		const settings = await Settings.init({
			inMemory: true,
			overrides: {
				"remote.enabled": true,
				"remote.placement": "spread",
				"remote.hosts": [{ name: "worker-1", ssh: "worker-1", slots: 2, command: `bun ${workerScript}` }],
			},
		});

		const pool = new RemoteHostPool({ settings, expectedOmpVersion: "18.17.0" });
		setRemoteHostPoolForTests(pool);

		const context = await prepareIsolationContext(repoDir);
		const openWorkspace = vi.fn(async () => {
			throw new Error("local openWorkspace must not be called when placed remotely");
		});

		const result = await runIsolatedSubprocess({
			context,
			agentId: "RemoteRouted1",
			openWorkspace,
			mergeMode: "patch",
			artifactsDir,
			buildFailureResult: err => {
				throw err;
			},
			baseOptions: {
				cwd: repoDir,
				agent: sampleAgent,
				task: "Create from-remote.txt",
				id: "RemoteRouted1",
				index: 0,
				host: "worker-1",
				artifactsDir,
				settings,
			},
		});

		expect(openWorkspace).not.toHaveBeenCalled();
		expect(result.exitCode).toBe(0);
		expect(result.patchPath).toBe(path.join(artifactsDir, "RemoteRouted1.patch"));
		expect(AgentRegistry.global().get("RemoteRouted1")?.home).toBe("remote:worker-1");

		// Verify mergeIsolatedChanges applies remote patch in "branch" mergeMode too (when branchName is undefined).
		const merged = await mergeIsolatedChanges({
			repoRoot: repoDir,
			result,
			mergeMode: "branch",
		});
		expect(merged.changesApplied).toBe(true);
		expect(merged.hadAnyChanges).toBe(true);
		expect(await Bun.file(path.join(repoDir, "from-remote.txt")).text()).toBe("hello from remote routing hook\n");

		// Also verify mergeIsolatedChanges applies a patch generated under `git -c diff.mnemonicPrefix=true diff` (i/ and w/ prefixes).
		await Bun.write(path.join(repoDir, "README.md"), "# Repo\nupdated by mnemonic diff\n");
		const mnemonicDiff = (await ptree.exec(["git", "-c", "diff.mnemonicPrefix=true", "diff"], { cwd: repoDir }))
			.stdout;
		expect(mnemonicDiff).toContain("diff --git i/README.md w/README.md");
		await ptree.exec(["git", "checkout", "--", "README.md"], { cwd: repoDir });
		const mnemonicPatchPath = path.join(artifactsDir, "Mnemonic1.patch");
		await Bun.write(mnemonicPatchPath, mnemonicDiff);
		const mnemonicMerged = await mergeIsolatedChanges({
			repoRoot: repoDir,
			result: {
				...result,
				id: "Mnemonic1",
				patchPath: mnemonicPatchPath,
			},
			mergeMode: "patch",
		});
		expect(mnemonicMerged.changesApplied).toBe(true);
		expect(mnemonicMerged.hadAnyChanges).toBe(true);
		expect(await Bun.file(path.join(repoDir, "README.md")).text()).toBe("# Repo\nupdated by mnemonic diff\n");
	});
	test("runSubprocessPlaced rejects remote host when isolated is not enabled", async () => {
		const settings = await Settings.init({
			inMemory: true,
			overrides: { "remote.enabled": true },
		});

		await expect(
			runSubprocessPlaced(
				undefined,
				{
					cwd: repoDir,
					agent: sampleAgent,
					task: "Fail non-isolated",
					id: "NonIso1",
					index: 0,
					host: "worker-1",
					settings,
				},
				async () => {
					throw new Error("should not reach runHere");
				},
			),
		).rejects.toThrow(/requires `isolated: true`|requires isolated: true/);
	});

	test("resolveEffectiveSubagentPolicy rejects host in plan mode, without isolated: true, or without remote.enabled", async () => {
		const settings = await Settings.init({
			inMemory: true,
			overrides: {
				"task.isolation.enabled": true,
			},
		});
		cfgRemoteEnabled.set(settings, false);

		const makeSession = (planMode = false): ToolSession => ({
			cwd: repoDir,
			hasUI: false,
			settings,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getPlanModeState: () => (planMode ? { enabled: true, planFilePath: "/tmp/plan.md" } : undefined),
		});

		// 1. Plan mode rejects host.
		await expect(
			resolveEffectiveSubagentPolicy({
				session: makeSession(true),
				invocationKind: "task",
				assignment: "Plan work",
				host: "worker-1",
			}),
		).rejects.toThrow(/unavailable in plan mode/);

		// 2. Non-isolated rejects host.
		await expect(
			resolveEffectiveSubagentPolicy({
				session: makeSession(false),
				invocationKind: "task",
				assignment: "Work",
				host: "worker-1",
			}),
		).rejects.toThrow(/requires `isolated: true`/);

		// 3. remote.enabled=false rejects host even when isolated=true.
		await expect(
			resolveEffectiveSubagentPolicy({
				session: makeSession(false),
				invocationKind: "task",
				assignment: "Work",
				isolation: { requested: true },
				host: "worker-1",
			}),
		).rejects.toThrow(/requires `remote.enabled: true`/);

		// 4. Enabling remote.enabled allows isolated + host.
		cfgRemoteEnabled.set(settings, true);
		const policy = await resolveEffectiveSubagentPolicy({
			session: makeSession(false),
			invocationKind: "task",
			assignment: "Work",
			isolation: { requested: true },
			host: "auto",
		});
		expect(policy.isIsolated).toBe(true);
		expect(policy.host).toBe("auto");
	});

	test("getTaskSchema exposes host when isolationEnabled is true and omits it when false", () => {
		const withIso = getTaskSchema({
			isolationEnabled: true,
			batchEnabled: false,
			effortEnabled: false,
			structured: false,
			evalToolsEnabled: false,
		}).toJsonSchema() as { properties?: Record<string, unknown> };
		expect(withIso.properties?.host).toBeDefined();

		const withoutIso = getTaskSchema({
			isolationEnabled: false,
			batchEnabled: false,
			effortEnabled: false,
			structured: false,
			evalToolsEnabled: false,
		}).toJsonSchema() as { properties?: Record<string, unknown> };
		expect(withoutIso.properties?.host).toBeUndefined();
	});
});
