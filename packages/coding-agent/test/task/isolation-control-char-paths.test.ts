import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import {
	applyEligibleNestedPatches,
	mergeIsolatedChanges,
	type OpenWorkspace,
	runIsolatedSubprocess,
} from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { $ } from "bun";

const tempDirs: string[] = [];
const CR_NAME = "my notes.txt\r";
const ROOT_CR_NAME = "root notes.txt\r";

afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(tempDirs.splice(0).map(dir => removeWithRetries(dir)));
});

async function git(cwd: string, args: string[]): Promise<string> {
	return (await $`git ${args}`.cwd(cwd).quiet().text()).trim();
}

async function initRepo(dir: string): Promise<void> {
	await fs.mkdir(dir, { recursive: true });
	await git(dir, ["init", "-q", "-b", "main"]);
	for (const [key, value] of [
		["user.email", "t@t"],
		["user.name", "t"],
		["core.autocrlf", "false"],
		["gc.auto", "0"],
		["maintenance.auto", "false"],
	])
		await git(dir, ["config", key, value]);
}

/** A parent repo holding `ROOT_CR_NAME` and an independent nested repo `sub/` holding `CR_NAME`. */
async function makeRepoPair(): Promise<string> {
	const repo = await fs.mkdtemp(path.join(os.tmpdir(), "omp-isolation-cr-"));
	tempDirs.push(repo);
	await initRepo(repo);
	await Bun.write(path.join(repo, ".gitignore"), "sub/\n");
	await Bun.write(path.join(repo, ROOT_CR_NAME), "root v1\n");
	await git(repo, ["add", "--", ".gitignore", ROOT_CR_NAME]);
	await git(repo, ["commit", "-q", "-m", "parent"]);
	const nested = path.join(repo, "sub");
	await initRepo(nested);
	await Bun.write(path.join(nested, CR_NAME), "v1\n");
	await Bun.write(path.join(nested, "my notes.txt"), "unrelated\n");
	await git(nested, ["add", "--", CR_NAME, "my notes.txt"]);
	await git(nested, ["commit", "-q", "-m", "nested"]);
	return repo;
}

/** A workspace that is a plain copy of the repo pair: the capture and merge code under test run unmocked. */
const copyWorkspace: OpenWorkspace = async (repoRoot, agentId) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), `omp-isolation-cr-ws-${agentId}-`));
	tempDirs.push(dir);
	await fs.cp(repoRoot, dir, { recursive: true });
	return { dir, retain: async () => ({ dir, sidecarOk: true }), cleanup: async () => {} };
};

function childResult(id: string): SingleResult {
	return {
		index: 0,
		id,
		agent: "task",
		agentSource: "bundled",
		task: "edit notes",
		exitCode: 0,
		output: "done",
		stderr: "",
		truncated: false,
		durationMs: 1,
		tokens: 0,
		requests: 0,
	};
}

describe.skipIf(process.platform === "win32")("isolated run of a pathname with a control character", () => {
	beforeAll(() => {
		expect(CR_NAME.endsWith("\r")).toBe(true);
	});

	it("captures and commits a nested edit and applies a root edit of a CR-terminated filename", async () => {
		const repo = await makeRepoPair();
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-isolation-cr-artifacts-"));
		tempDirs.push(artifactsDir);
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			// The subagent edits both files inside its isolated workspace.
			await Bun.write(path.join(options.worktree!, "sub", CR_NAME), "v2\n");
			await Bun.write(path.join(options.worktree!, ROOT_CR_NAME), "root v2\n");
			return childResult(options.id);
		});

		const result = await runIsolatedSubprocess({
			baseOptions: {
				cwd: repo,
				agent: { name: "task", description: "Task agent", systemPrompt: "test", source: "bundled" },
				task: "edit notes",
				index: 0,
				id: "CrNotes",
				keepAlive: false,
			},
			context: { repoRoot: repo },
			openWorkspace: copyWorkspace,
			agentId: "CrNotes",
			mergeMode: "patch",
			artifactsDir,
			buildFailureResult: error => ({ ...childResult("CrNotes"), exitCode: 1, error: String(error) }),
		});

		// Before the fix the run-end capture refused this host's own nested diff (patch-capture-failed).
		expect(result.error).toBeUndefined();
		expect(result.nestedPatchPaths).toHaveLength(1);
		expect(result.patchPath).toBeDefined();

		const outcome = await mergeIsolatedChanges({ result, repoRoot: repo, mergeMode: "patch" });
		expect(outcome.summary).not.toContain("Refused");
		expect(outcome.changesApplied).toBe(true);
		expect(outcome.hadAnyChanges).toBe(true);
		const nestedNote = await applyEligibleNestedPatches({
			result,
			repoRoot: repo,
			mergeMode: "patch",
			changesApplied: outcome.changesApplied,
			mergedBranchForNestedPatches: outcome.mergedBranchForNestedPatches,
		});
		expect(nestedNote).toBe("");

		const nested = path.join(repo, "sub");
		expect(await git(nested, ["show", `HEAD:${CR_NAME}`])).toBe("v2");
		expect(await git(nested, ["show", "HEAD:my notes.txt"])).toBe("unrelated");
		expect(await git(nested, ["status", "--porcelain=v1"])).toBe("");
		expect(await Bun.file(path.join(repo, ROOT_CR_NAME)).text()).toBe("root v2\n");
	});
});
