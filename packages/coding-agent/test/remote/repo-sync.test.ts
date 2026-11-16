import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { ptree } from "@oh-my-pi/pi-utils";
import { resetSettingsForTest, Settings } from "../../src/config/settings";
import {
	buildRemoteGitPushUrl,
	captureRemoteBaseline,
	computeLockfileHash,
	computeRepoKey,
	ensureRemoteDepsCache,
	quoteRemoteWorkRootExpr,
	syncRepoToRemote,
} from "../../src/remote/repo-sync";
import { INLINE_PATCH_MAX_BYTES } from "../../src/remote/run-spec";
import { fakeSshTransport } from "../helpers/fake-ssh-transport";
async function runGit(cwd: string, args: string[]): Promise<string> {
	const result = await ptree.exec(["git", ...args], { cwd, allowNonZero: true, stderr: "full" });
	if (result.exitCode !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
	}
	return result.stdout.trim();
}

describe("repo-sync over fakeSshTransport", () => {
	let tmpDir: string;
	let repoDir: string;
	let remoteHome: string;

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-repo-sync-test-"));
		repoDir = path.join(tmpDir, "repo");
		remoteHome = path.join(tmpDir, "remote-home");
		await fs.mkdir(repoDir, { recursive: true });
		await fs.mkdir(remoteHome, { recursive: true });
		resetSettingsForTest();

		await runGit(repoDir, ["init"]);
		await runGit(repoDir, ["config", "user.name", "Test User"]);
		await runGit(repoDir, ["config", "user.email", "test@example.com"]);
		await Bun.write(path.join(repoDir, "tracked.txt"), "line 1\n");
		await Bun.write(path.join(repoDir, "bun.lock"), "lockfile-v1\n");
		await runGit(repoDir, ["add", "tracked.txt", "bun.lock"]);
		await runGit(repoDir, ["commit", "-m", "initial"]);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		resetSettingsForTest();
		await fs.rm(tmpDir, { recursive: true, force: true });
	});

	test("captures staged, unstaged, and untracked baseline patch and pushes HEAD to bare mirror", async () => {
		fakeSshTransport(() => remoteHome);

		await Bun.write(path.join(repoDir, "staged.txt"), "staged content\n");
		await runGit(repoDir, ["add", "staged.txt"]);
		await Bun.write(path.join(repoDir, "tracked.txt"), "line 1\nline 2 unstaged\n");
		await Bun.write(path.join(repoDir, "untracked.txt"), "untracked file\n");

		const baseline = await captureRemoteBaseline(repoDir);
		expect(baseline.headCommit).toMatch(/^[0-9a-f]{40}$/);
		expect(baseline.baselinePatch).toContain("staged.txt");
		expect(baseline.baselinePatch).toContain("tracked.txt");
		expect(baseline.baselinePatch).toContain("untracked.txt");
		expect(baseline.baselinePatchSha).toMatch(/^[0-9a-f]{64}$/);

		const settings = await Settings.init({
			inMemory: true,
			overrides: {
				"remote.enabled": true,
				"remote.repos": {
					"*": { setup: ["touch .deps-installed"] },
				},
			},
		});

		const syncResult = await syncRepoToRemote({
			repoRoot: repoDir,
			runId: "run-sync-1",
			target: { name: "worker-1", host: "worker-1" },
			settings,
		});

		expect(syncResult.repoKey).toBe(computeRepoKey(repoDir));
		expect(syncResult.baseSha).toBe(baseline.headCommit);
		expect(syncResult.baselinePatch).toBe(baseline.baselinePatch);
		expect(syncResult.lockfileHash).toBe(await computeLockfileHash(repoDir));
		expect(syncResult.setupCommands).toEqual(["touch .deps-installed"]);

		const mirrorDir = path.join(remoteHome, ".omp", "remote-work", "mirrors", `${syncResult.repoKey}.git`);
		const refSha = await runGit(mirrorDir, ["rev-parse", "refs/omp/run/run-sync-1"]);
		expect(refSha).toBe(baseline.headCommit);
	});

	test("caches dependency setup by lockfile hash", async () => {
		const repoKey = computeRepoKey(repoDir);
		const lockHash = (await computeLockfileHash(repoDir))!;
		expect(lockHash).toMatch(/^[0-9a-f]{64}$/);

		const worktreeDir = path.join(remoteHome, "worktree");
		const remoteWorkRoot = path.join(remoteHome, ".omp", "remote-work");
		await fs.mkdir(worktreeDir, { recursive: true });

		// Cold cache runs setup commands and writes marker.
		const first = await ensureRemoteDepsCache({
			repoKey,
			worktreeDir,
			lockfileHash: lockHash,
			setupCommands: ["echo setup-ran > setup-marker.txt"],
			remoteWorkRoot,
		});
		expect(first.cacheHit).toBe(false);
		expect(await Bun.file(path.join(worktreeDir, "setup-marker.txt")).text()).toBe("setup-ran\n");

		// Warm cache skips setup commands.
		await fs.rm(path.join(worktreeDir, "setup-marker.txt"));
		const second = await ensureRemoteDepsCache({
			repoKey,
			worktreeDir,
			lockfileHash: lockHash,
			setupCommands: ["echo setup-ran-again > setup-marker.txt"],
			remoteWorkRoot,
		});
		expect(second.cacheHit).toBe(true);
		expect(await Bun.file(path.join(worktreeDir, "setup-marker.txt")).exists()).toBe(false);
	});

	test("buildRemoteGitPushUrl brackets IPv6 literals and percent-encodes paths with spaces", () => {
		expect(
			buildRemoteGitPushUrl(
				{ name: "v6", host: "::1", username: "user:name", port: 2222 },
				"/tmp/work dir/mirrors/repo.git",
			),
		).toBe("ssh://user%3Aname@[::1]:2222/tmp/work%20dir/mirrors/repo.git");

		expect(
			buildRemoteGitPushUrl(
				{ name: "v6-bracketed", host: "[2001:db8::1]" },
				"/home/user/.omp/remote-work/mirrors/repo.git",
			),
		).toBe("ssh://[2001:db8::1]/home/user/.omp/remote-work/mirrors/repo.git");
	});

	test("quoteRemoteWorkRootExpr safely single-quotes custom OMP_REMOTE_WORK_DIR values with spaces and metacharacters", async () => {
		const dangerousPath = "/tmp/omp work $(touch /tmp/pwned) 'quoted'";
		const expr = quoteRemoteWorkRootExpr(dangerousPath);
		expect(expr).not.toContain('"$');
		const res = await ptree.exec(["sh", "-c", `work_root=${expr}; printf '%s' "$work_root"`]);
		expect(res.stdout).toBe(dangerousPath);
	});

	test("large baseline (> 768 KiB) sends only out-of-band baselinePatchPath + baselinePatchSha without inline duplicate", async () => {
		fakeSshTransport(() => remoteHome);

		const largeLine = `${"x".repeat(1024)}\n`;
		await Bun.write(path.join(repoDir, "large-untracked.txt"), largeLine.repeat(820));

		const captured = await captureRemoteBaseline(repoDir);
		expect(Buffer.byteLength(captured.baselinePatch, "utf-8")).toBeGreaterThan(INLINE_PATCH_MAX_BYTES);

		const synced = await syncRepoToRemote({
			repoRoot: repoDir,
			runId: "run-large-baseline",
			target: { name: "worker-1", host: "worker-1" },
			captured,
		});

		expect(synced.baselinePatchPath).toBeDefined();
		expect(synced.baselinePatchSha).toBe(captured.baselinePatchSha);
		expect(synced.baselinePayload).toBeUndefined();
		expect(synced.baselinePatch).toBeUndefined();
		expect(await Bun.file(synced.baselinePatchPath!).text()).toBe(captured.baselinePatch);
	});
});
