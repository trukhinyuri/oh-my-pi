import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { ptree } from "@oh-my-pi/pi-utils";
import { resetSettingsForTest, Settings } from "../../src/config/settings";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { RemoteHostPool } from "../../src/remote/host-pool";
import {
	canonicalizeGitPatchPrefixes,
	executeLeasedRemoteSubprocess,
	resolveRemoteGatewayScope,
	runOnRemoteWorker,
	validateNestedRepoRelativePath,
	validatePatchPaths,
	validateRemotePatchFetchPath,
} from "../../src/remote/remote-worker";
import { sha256Hex } from "../../src/remote/repo-sync";
import { buildRemoteRunSpec } from "../../src/remote/run-spec";
import type { AgentDefinition } from "../../src/task/types";
import { fakeSshTransport } from "../helpers/fake-ssh-transport";

const testAgent: AgentDefinition = {
	name: "task",
	description: "Test task agent",
	systemPrompt: "Test prompt",
	source: "bundled",
	model: ["anthropic/claude-sonnet-4-5"],
	tools: ["read", "grep", "glob", "find", "write", "edit"],
};
describe("remote-worker over fakeSshTransport", () => {
	let tmpDir: string;
	let remoteHome: string;
	let artifactsDir: string;

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-remote-worker-test-"));
		remoteHome = path.join(tmpDir, "remote-home");
		artifactsDir = path.join(tmpDir, "artifacts");
		await fs.mkdir(remoteHome, { recursive: true });
		await fs.mkdir(artifactsDir, { recursive: true });
		AgentRegistry.resetGlobalForTests();
		resetSettingsForTest();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		AgentRegistry.resetGlobalForTests();
		resetSettingsForTest();
		await fs.rm(tmpDir, { recursive: true, force: true });
	});

	function makeSpec(id = "WorkerOne") {
		return buildRemoteRunSpec(
			{
				cwd: tmpDir,
				agent: testAgent,
				task: "Create file",
				id,
				index: 0,
			},
			{
				repoKey: "repo-w",
				baseRef: `refs/omp/run/${id}`,
				baseSha: "0123456789abcdef0123456789abcdef01234567",
			},
		);
	}

	function makeSingleResult(id: string, output: string, exitCode = 0) {
		return {
			index: 0,
			id,
			agent: "task",
			agentSource: "bundled" as const,
			task: "Create file",
			exitCode,
			output,
			stderr: "",
			truncated: false,
			durationMs: 12,
			tokens: 10,
		};
	}

	test("passes env on stdin channel (never in argv), verifies patch sha256, and writes patch artifact", async () => {
		const { commands } = fakeSshTransport(() => remoteHome);
		const validPatch = [
			"diff --git a/hello.txt b/hello.txt",
			"new file mode 100644",
			"index 0000000..ce01362",
			"--- /dev/null",
			"+++ b/hello.txt",
			"@@ -0,0 +1 @@",
			"+hello",
			"",
		].join("\n");
		const patchSha = sha256Hex(validPatch);

		const workerScript = path.join(tmpDir, "fake-worker.js");
		await Bun.write(
			workerScript,
			[
				'const readline = require("node:readline");',
				'console.log(JSON.stringify({ type: "ready", pid: process.pid, pgid: process.pid, ompVersion: "18.17.0" }));',
				"const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
				'rl.on("line", line => {',
				"  const msg = JSON.parse(line);",
				'  if (msg.type === "run") {',
				"    const tok = process.env.OMP_REMOTE_GATEWAY_TOKEN || '';",
				"    console.log(JSON.stringify({",
				'      type: "result",',
				"      singleResult: {",
				"        index: 0,",
				"        id: msg.spec.id,",
				"        agent: 'task',",
				"        agentSource: 'bundled',",
				"        task: msg.spec.task,",
				"        exitCode: tok === 'super-secret-gateway-token' ? 0 : 1,",
				"        output: 'seen:' + (tok ? 'yes' : 'no'),",
				"        stderr: '',",
				"        truncated: false,",
				"        durationMs: 12,",
				"        tokens: 10,",
				"      },",
				`      patch: { inline: ${JSON.stringify(validPatch)}, sha256: ${JSON.stringify(patchSha)}, bytes: ${Buffer.byteLength(validPatch)} },`,
				"      nestedPatches: [],",
				"    }));",
				"    process.exit(0);",
				"  }",
				"});",
			].join("\n"),
		);

		const outcome = await runOnRemoteWorker({
			target: { name: "worker-1", host: "worker-1" },
			command: `bun ${workerScript}`,
			env: {
				OMP_REMOTE_GATEWAY: "http://127.0.0.1:4000",
				OMP_REMOTE_GATEWAY_TOKEN: "super-secret-gateway-token",
			},
			spec: makeSpec("WorkerOne"),
			artifactsDir,
		});

		expect(outcome.lost).toBe(false);
		expect(outcome.result.exitCode).toBe(0);
		expect(outcome.result.output).toBe("seen:yes");
		expect(outcome.result.patchPath).toBe(path.join(artifactsDir, "WorkerOne.patch"));
		expect(await Bun.file(outcome.result.patchPath!).text()).toBe(validPatch);

		// Secret env value must NEVER appear in the SSH command argv string.
		for (const entry of commands) {
			expect(entry.command).not.toContain("super-secret-gateway-token");
		}
	});

	test("marks worker lost after 3 missed heartbeats", async () => {
		fakeSshTransport(() => remoteHome);
		const silentScript = path.join(tmpDir, "silent-worker.js");
		await Bun.write(
			silentScript,
			[
				'console.log(JSON.stringify({ type: "ready", pid: process.pid, pgid: process.pid, ompVersion: "18.17.0" }));',
				"process.stdin.resume();",
			].join("\n"),
		);

		const outcome = await runOnRemoteWorker({
			target: { name: "worker-1", host: "worker-1" },
			command: `bun ${silentScript}`,
			spec: makeSpec("WorkerHeartbeat"),
			artifactsDir,
			heartbeatMs: 25,
		});

		expect(outcome.lost).toBe(true);
		expect(outcome.result.exitCode).toBe(1);
		expect(outcome.result.error).toContain("missed");
	});

	test("abort kills the remote worker process group and leaves no running child", async () => {
		fakeSshTransport(() => remoteHome);
		const pidFile = path.join(tmpDir, "worker.pid");
		const abortScript = path.join(tmpDir, "abort-worker.js");
		await Bun.write(
			abortScript,
			[
				'const fs = require("node:fs");',
				`fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
				'console.log(JSON.stringify({ type: "ready", pid: process.pid, pgid: process.pid, ompVersion: "18.17.0" }));',
				"process.stdin.resume();",
			].join("\n"),
		);

		const ac = new AbortController();
		const outcomePromise = runOnRemoteWorker({
			target: { name: "worker-1", host: "worker-1" },
			command: `bun ${abortScript}`,
			spec: makeSpec("WorkerAbort"),
			artifactsDir,
			signal: ac.signal,
		});

		while (!(await Bun.file(pidFile).exists())) {
			const { promise, resolve } = Promise.withResolvers<void>();
			setImmediate(resolve);
			await promise;
		}
		ac.abort(new Error("user cancelled"));
		const outcome = await outcomePromise;
		expect(outcome.result.aborted).toBe(true);

		const recordedPid = Number.parseInt((await Bun.file(pidFile).text()).trim(), 10);
		expect(Number.isFinite(recordedPid)).toBe(true);
		let alive = true;
		try {
			process.kill(recordedPid, 0);
		} catch {
			alive = false;
		}
		expect(alive).toBe(false);
	});

	test("rejects oversized patches, SHA-256 mismatches, and path traversal patches", async () => {
		fakeSshTransport(() => remoteHome);

		const validPatch = [
			"diff --git a/a.txt b/a.txt",
			"--- a/a.txt",
			"+++ b/a.txt",
			"@@ -1 +1 @@",
			"-old",
			"+new",
			"",
		].join("\n");

		// 1. Oversized patch (> maxPatchBytes)
		const oversizedScript = path.join(tmpDir, "oversized-worker.js");
		await Bun.write(
			oversizedScript,
			[
				'console.log(JSON.stringify({ type: "ready", pid: process.pid, pgid: process.pid, ompVersion: "18.17.0" }));',
				`console.log(JSON.stringify({ type: "result", singleResult: ${JSON.stringify(makeSingleResult("Over1", "ok"))}, patch: { inline: ${JSON.stringify(validPatch)}, sha256: ${JSON.stringify(sha256Hex(validPatch))}, bytes: 4096 }, nestedPatches: [] }));`,
				"process.exit(0);",
			].join("\n"),
		);
		const oversized = await runOnRemoteWorker({
			target: { name: "worker-1", host: "worker-1" },
			command: `bun ${oversizedScript}`,
			spec: makeSpec("Over1"),
			artifactsDir,
			maxPatchBytes: 32,
		});
		expect(oversized.result.exitCode).toBe(1);
		expect(oversized.result.error).toContain("exceeds remote.maxPatchBytes");

		// 2. SHA-256 mismatch
		const badShaScript = path.join(tmpDir, "bad-sha-worker.js");
		await Bun.write(
			badShaScript,
			[
				'console.log(JSON.stringify({ type: "ready", pid: process.pid, pgid: process.pid, ompVersion: "18.17.0" }));',
				`console.log(JSON.stringify({ type: "result", singleResult: ${JSON.stringify(makeSingleResult("BadSha1", "ok"))}, patch: { inline: ${JSON.stringify(validPatch)}, sha256: "0000000000000000000000000000000000000000000000000000000000000000", bytes: ${Buffer.byteLength(validPatch)} }, nestedPatches: [] }));`,
				"process.exit(0);",
			].join("\n"),
		);
		const badSha = await runOnRemoteWorker({
			target: { name: "worker-1", host: "worker-1" },
			command: `bun ${badShaScript}`,
			spec: makeSpec("BadSha1"),
			artifactsDir,
		});
		expect(badSha.result.exitCode).toBe(1);
		expect(badSha.result.error).toContain("SHA-256 mismatch");

		// 3. Path traversal, .git overwrite, C-quoted octal/hex escapes, rename/copy headers, and symlink escapes
		expect(validatePatchPaths("diff --git a/../escape.txt b/../escape.txt\n")).toContain("path traversal");
		expect(validatePatchPaths("+++ /etc/passwd\n")).toContain("absolute path");
		expect(validatePatchPaths("+++ b/.git/config\n")).toContain(".git");
		expect(validatePatchPaths("+++ b/sub/.GIT/hooks/post-checkout\n")).toContain(".git");
		expect(validatePatchPaths('+++ "b/\\141/../../etc/passwd"\n')).toContain("path traversal");
		expect(validatePatchPaths('+++ "b/.\\147it/config"\n')).toContain(".git");
		expect(validatePatchPaths('+++ "b/\\x2e\\x2e/escape.txt"\n')).toContain("path traversal");
		expect(validatePatchPaths("rename to ../../escape.txt\n")).toContain("path traversal");
		expect(validatePatchPaths("copy to .git/hooks/pre-commit\n")).toContain(".git");
		expect(
			validatePatchPaths(
				[
					"diff --git a/link b/link",
					"new file mode 120000",
					"--- /dev/null",
					"+++ b/link",
					"@@ -0,0 +1 @@",
					"+/etc",
					"",
				].join("\n"),
			),
		).toContain("symlink");
		expect(
			validatePatchPaths(
				[
					"diff --git a/sub b/sub",
					"new file mode 100644",
					"--- /dev/null",
					"+++ b/sub",
					"@@ -0,0 +1 @@",
					"+file",
					"diff --git a/sub/child.txt b/sub/child.txt",
					"new file mode 100644",
					"--- /dev/null",
					"+++ b/sub/child.txt",
					"@@ -0,0 +1 @@",
					"+escape",
					"",
				].join("\n"),
			),
		).toContain("both a file and a directory prefix");

		// Existing symlink escape inside repoRoot
		const symRepo = path.join(tmpDir, "sym-repo");
		await fs.mkdir(symRepo, { recursive: true });
		await fs.symlink("/tmp", path.join(symRepo, "existing-link"));
		expect(
			validatePatchPaths(
				[
					"diff --git a/existing-link/pwn.txt b/existing-link/pwn.txt",
					"new file mode 100644",
					"--- /dev/null",
					"+++ b/existing-link/pwn.txt",
					"@@ -0,0 +1 @@",
					"+pwn",
					"",
				].join("\n"),
				symRepo,
			),
		).toContain("symlink");

		// Hunk lines starting with `--- ` or `+++ ` inside a valid hunk must NOT be rejected
		const patchWithTripleDashContent = [
			"diff --git a/doc.md b/doc.md",
			"new file mode 100644",
			"--- /dev/null",
			"+++ b/doc.md",
			"@@ -0,0 +1,2 @@",
			"+-- /etc/passwd",
			"+++ /etc/shadow",
			"",
		].join("\n");
		expect(validatePatchPaths(patchWithTripleDashContent)).toBeUndefined();
		expect(validatePatchPaths(validPatch)).toBeUndefined();

		// Mnemonic prefixes (`diff.mnemonicPrefix=true`: i/, w/, c/, o/) are validated and canonicalized to a/ and b/
		const mnemonicPatch = [
			"diff --git i/a.txt w/a.txt",
			"--- i/a.txt",
			"+++ w/a.txt",
			"@@ -1 +1 @@",
			"-old",
			"+new",
			"",
		].join("\n");
		expect(validatePatchPaths(mnemonicPatch)).toBeUndefined();
		expect(canonicalizeGitPatchPrefixes(mnemonicPatch)).toBe(validPatch);
		expect(validatePatchPaths("diff --git i/../escape.txt w/../escape.txt\n")).toContain("path traversal");
		expect(validatePatchPaths("+++ w/.git/config\n")).toContain(".git");
		// Remote patch fetch location validation
		expect(validateRemotePatchFetchPath("/etc/shadow", "/home/user/.omp/remote-work")).toContain(
			"outside remote staging directory",
		);
		expect(
			validateRemotePatchFetchPath(
				"/home/user/.omp/remote-work/staging/../secrets.patch",
				"/home/user/.omp/remote-work",
			),
		).toContain("traversal");
		expect(
			validateRemotePatchFetchPath(
				"/home/user/.omp/remote-work/staging/repo-run.output.patch",
				"/home/user/.omp/remote-work",
			),
		).toBeUndefined();

		// Nested repo relativePath validation
		expect(validateNestedRepoRelativePath("../outside")).toContain("..");
		expect(validateNestedRepoRelativePath(".git")).toContain(".git");
		expect(validateNestedRepoRelativePath("packages/sub")).toBeUndefined();

		// Cumulative byte cap across root patch + nestedPatches
		const nestedCapScript = path.join(tmpDir, "nested-cap-worker.js");
		await Bun.write(
			nestedCapScript,
			[
				'console.log(JSON.stringify({ type: "ready", pid: process.pid, pgid: process.pid, ompVersion: "18.17.0" }));',
				`console.log(JSON.stringify({ type: "result", singleResult: ${JSON.stringify(makeSingleResult("NestedCap1", "ok"))}, patch: { inline: ${JSON.stringify(validPatch)}, sha256: ${JSON.stringify(sha256Hex(validPatch))}, bytes: ${Buffer.byteLength(validPatch)} }, nestedPatches: [{ relativePath: "sub", patch: ${JSON.stringify(validPatch)} }] }));`,
				"process.exit(0);",
			].join("\n"),
		);
		const nestedCap = await runOnRemoteWorker({
			target: { name: "worker-1", host: "worker-1" },
			command: `bun ${nestedCapScript}`,
			spec: makeSpec("NestedCap1"),
			artifactsDir,
			maxPatchBytes: Buffer.byteLength(validPatch) + 10,
		});
		expect(nestedCap.result.exitCode).toBe(1);
		expect(nestedCap.result.error).toContain("Remote cumulative patch size");
	});

	test("refuses a remote peer's nested patch whose path holds a control character", async () => {
		fakeSshTransport(() => remoteHome);
		// A local capture of this filename now commits (localDiff); a remote peer's copy stays refused on receipt.
		const controlPatch = [
			'diff --git "a/my notes.txt\\r" "b/my notes.txt\\r"',
			'--- "a/my notes.txt\\r"',
			'+++ "b/my notes.txt\\r"',
			"@@ -1 +1 @@",
			"-v1",
			"+v2",
			"",
		].join("\n");
		const script = path.join(tmpDir, "nested-control-worker.js");
		await Bun.write(
			script,
			[
				'console.log(JSON.stringify({ type: "ready", pid: process.pid, pgid: process.pid, ompVersion: "18.17.0" }));',
				`console.log(JSON.stringify({ type: "result", singleResult: ${JSON.stringify(makeSingleResult("NestedCtl1", "ok"))}, patch: { inline: "", sha256: ${JSON.stringify(sha256Hex(""))}, bytes: 0 }, nestedPatches: [{ relativePath: "sub", patch: ${JSON.stringify(controlPatch)} }] }));`,
				"process.exit(0);",
			].join("\n"),
		);
		const refused = await runOnRemoteWorker({
			target: { name: "worker-1", host: "worker-1" },
			command: `bun ${script}`,
			spec: makeSpec("NestedCtl1"),
			artifactsDir,
		});
		expect(refused.result.exitCode).toBe(1);
		expect(refused.result.error).toContain("Nested patch (sub) rejected");
		expect(refused.result.error).toContain("control characters");
		expect(refused.result.nestedPatchPaths).toBeUndefined();
		expect(await fs.readdir(artifactsDir)).toEqual([]);
	});

	test("ignores untrusted ready pgid, requires 3 unanswered pings before timeout, and resolves gateway scopes fail-closed", async () => {
		fakeSshTransport(() => remoteHome);

		// 1. Forged `pgid: 1` in `ready` must never overwrite the session-leader PGID from `spawn`.
		let observedReadyPgid: number | undefined;
		const forgedPgidScript = path.join(tmpDir, "forged-pgid-worker.js");
		await Bun.write(
			forgedPgidScript,
			[
				'console.log(JSON.stringify({ type: "ready", pid: process.pid, pgid: 1, ompVersion: "18.17.0" }));',
				`console.log(JSON.stringify({ type: "result", singleResult: ${JSON.stringify(makeSingleResult("ForgedPgid1", "ok"))}, patch: { inline: "", sha256: ${JSON.stringify(sha256Hex(""))}, bytes: 0 }, nestedPatches: [] }));`,
				"process.exit(0);",
			].join("\n"),
		);
		const forgedOutcome = await runOnRemoteWorker({
			target: { name: "worker-1", host: "worker-1" },
			command: `bun ${forgedPgidScript}`,
			spec: makeSpec("ForgedPgid1"),
			artifactsDir,
			onReady: info => {
				observedReadyPgid = info.pgid;
			},
		});
		expect(forgedOutcome.result.exitCode).toBe(0);
		expect(observedReadyPgid).toBeDefined();
		expect(observedReadyPgid).toBeGreaterThan(1);

		// 2. Resolve gateway scope: strips `:high` and `@upstream`, expands `@smol`, and fails closed on unresolved role.
		const settings = await Settings.init({
			inMemory: true,
			overrides: {
				modelRoles: {
					smol: "anthropic/claude-haiku-4-5:low",
				},
			},
		});
		const resolved1 = resolveRemoteGatewayScope({
			cwd: tmpDir,
			agent: testAgent,
			task: "t",
			id: "Scope1",
			index: 0,
			modelOverride: "anthropic/claude-sonnet-4-5:high",
			settings,
		});
		expect(resolved1.scope.models).toEqual(["anthropic/claude-sonnet-4-5"]);

		const resolvedRole = resolveRemoteGatewayScope({
			cwd: tmpDir,
			agent: { ...testAgent, model: ["@smol"] },
			task: "t",
			id: "Scope2",
			index: 0,
			settings,
		});
		expect(resolvedRole.scope.models).toEqual(["anthropic/claude-haiku-4-5"]);
		expect(resolvedRole.expandedModelPatterns).toEqual(["anthropic/claude-haiku-4-5:low"]);

		expect(() =>
			resolveRemoteGatewayScope({
				cwd: tmpDir,
				agent: { ...testAgent, model: ["@nonexistent_role"] },
				task: "t",
				id: "ScopeBad",
				index: 0,
				settings,
			}),
		).toThrow(/unresolved model role alias/);
	});

	test("re-places a lost isolated idempotent run only when host is auto, toolset is safe, and labels match", async () => {
		const home1 = path.join(tmpDir, "home1");
		const home2 = path.join(tmpDir, "home2");
		await fs.mkdir(home1, { recursive: true });
		await fs.mkdir(home2, { recursive: true });

		const repoDir = path.join(tmpDir, "repo");
		await fs.mkdir(repoDir, { recursive: true });
		await ptree.exec(["git", "init"], { cwd: repoDir });
		await ptree.exec(["git", "config", "user.name", "Test"], { cwd: repoDir });
		await ptree.exec(["git", "config", "user.email", "test@example.com"], { cwd: repoDir });
		await Bun.write(path.join(repoDir, "file.txt"), "base\n");
		await ptree.exec(["git", "add", "file.txt"], { cwd: repoDir });
		await ptree.exec(["git", "commit", "-m", "init"], { cwd: repoDir });

		fakeSshTransport(target => (target.name === "host1" ? home1 : home2));

		const multiHostScript = path.join(tmpDir, "multi-worker.js");
		await Bun.write(
			multiHostScript,
			[
				'if (process.argv.includes("--version")) { console.log("18.17.0"); process.exit(0); }',
				'if (process.argv.includes("worker") && process.argv.includes("--help")) { console.log("--stdio"); process.exit(0); }',
				'if ((process.env.HOME || "").endsWith("home1")) { process.exit(137); }',
				'const readline = require("node:readline");',
				'console.log(JSON.stringify({ type: "ready", pid: process.pid, pgid: process.pid, ompVersion: "18.17.0" }));',
				"const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
				'rl.on("line", line => {',
				"  const msg = JSON.parse(line);",
				'  if (msg.type === "run") {',
				`    console.log(JSON.stringify({ type: "result", singleResult: ${JSON.stringify(makeSingleResult("RecoverAgent", "recovered on host2"))}, patch: { inline: "", sha256: ${JSON.stringify(sha256Hex(""))}, bytes: 0 }, nestedPatches: [] }));`,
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
				"remote.hosts": [
					{ name: "host1", ssh: "host1", slots: 2, labels: ["gpu"], command: `bun ${multiHostScript}` },
					{ name: "host2", ssh: "host2", slots: 2, labels: ["gpu"], command: `bun ${multiHostScript}` },
				],
			},
		});

		const pool = new RemoteHostPool({ settings, expectedOmpVersion: "18.17.0" });
		const lease = await pool.place({ host: "host1", repoKey: "repo-r" });
		expect(lease?.hostName).toBe("host1");

		// 1. When `baseOptions.host` is "auto" (or omitted) and toolset is constrained, re-places onto host2.
		const result = await executeLeasedRemoteSubprocess({
			lease: lease!,
			pool,
			repoRoot: repoDir,
			artifactsDir,
			labels: ["gpu"],
			ensureGatewayTunnel: async () => ({ env: {}, close: async () => {} }),
			baseOptions: {
				cwd: repoDir,
				agent: testAgent,
				task: "Run with recovery",
				id: "RecoverAgent",
				index: 0,
				host: "auto",
				settings,
			},
		});

		expect(result.exitCode).toBe(0);
		expect(result.output).toBe("recovered on host2");
		expect(AgentRegistry.global().get("RecoverAgent")?.home).toBe("remote:host2");

		// 2. When `baseOptions.host` is explicitly pinned ("host1"), it must NOT re-place onto host2.
		const pinnedLease = await pool.place({ host: "host1", repoKey: "repo-r" });
		const pinnedResult = await executeLeasedRemoteSubprocess({
			lease: pinnedLease!,
			pool,
			repoRoot: repoDir,
			artifactsDir,
			ensureGatewayTunnel: async () => ({ env: {}, close: async () => {} }),
			baseOptions: {
				cwd: repoDir,
				agent: testAgent,
				task: "Pinned host must not migrate",
				id: "PinnedAgent",
				index: 0,
				host: "host1",
				settings,
			},
		});
		expect(pinnedResult.exitCode).toBe(1);

		// 3. When agent has `bash` tool (non-idempotent), it must NOT re-place onto host2.
		const bashLease = await pool.place({ host: "host1", repoKey: "repo-r" });
		const bashResult = await executeLeasedRemoteSubprocess({
			lease: bashLease!,
			pool,
			repoRoot: repoDir,
			artifactsDir,
			ensureGatewayTunnel: async () => ({ env: {}, close: async () => {} }),
			baseOptions: {
				cwd: repoDir,
				agent: { ...testAgent, tools: ["read", "bash"] },
				task: "Bash agent must not auto-rerun",
				id: "BashAgent",
				index: 0,
				host: "auto",
				settings,
			},
		});
		expect(bashResult.exitCode).toBe(1);
	});
});
