/**
 * `90 Council/` is a git repository (A6): the daemon commits every write so the history is
 * append-only and tampering is visible. Commits made by anyone but `omp-council`, and uncommitted
 * edits, mark a note as edited by Yuri in Obsidian (A9).
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";

export const COUNCIL_GIT_AUTHOR = "omp-council";

const INDEX_LOCK_RETRIES = 20;
const INDEX_LOCK_BACKOFF_MS = 100;

async function runGit(root: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
	const proc = Bun.spawn(["git", "-C", root, ...args], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		// Read commands (status, log, diff) must never take index.lock: a concurrent `git add` would fail on it.
		env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { code, stdout, stderr };
}

/**
 * Runs git; when another process (Obsidian's git plugin, Yuri's shell) holds index.lock, waits and retries
 * for up to ~2 s instead of failing the memory write. A lock still held after that is reported as is.
 */
async function git(root: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
	for (let attempt = 0; ; attempt++) {
		const result = await runGit(root, args);
		if (result.code === 0 || !result.stderr.includes("index.lock") || attempt >= INDEX_LOCK_RETRIES) return result;
		await Bun.sleep(INDEX_LOCK_BACKOFF_MS);
	}
}

export class MemoryGit {
	readonly #root: string;
	#ready: Promise<void> | undefined;
	#queue: Promise<unknown> = Promise.resolve();

	constructor(root: string) {
		this.#root = root;
	}

	ensureRepo(): Promise<void> {
		this.#ready ??= (async () => {
			await fs.mkdir(this.#root, { recursive: true });
			try {
				await fs.stat(path.join(this.#root, ".git"));
				return;
			} catch {
				const init = await git(this.#root, ["init", "-q"]);
				if (init.code !== 0) throw new Error(`git init ${this.#root} failed: ${init.stderr.trim()}`);
			}
		})();
		return this.#ready;
	}

	/** Stage and commit exactly `relPaths` (additions, edits and deletions). Serialized per store. */
	commit(relPaths: string[], message: string): Promise<void> {
		const task = this.#queue.then(async () => {
			await this.ensureRepo();
			const add = await git(this.#root, ["add", "-A", "--", ...relPaths]);
			if (add.code !== 0) throw new Error(`git add failed: ${add.stderr.trim()}`);
			const staged = await git(this.#root, ["diff", "--cached", "--quiet", "--", ...relPaths]);
			if (staged.code === 0) return;
			const commit = await git(this.#root, [
				"-c",
				`user.name=${COUNCIL_GIT_AUTHOR}`,
				"-c",
				"user.email=omp-council@localhost",
				"commit",
				"-q",
				"--no-verify",
				"-m",
				message,
				"--",
				...relPaths,
			]);
			if (commit.code !== 0) throw new Error(`git commit failed: ${commit.stderr.trim()}`);
		});
		this.#queue = task.catch(() => {});
		return task;
	}

	/** True when the note was changed outside the council: uncommitted edit or a non-council last commit. */
	async editedOutsideCouncil(relPath: string): Promise<boolean> {
		await this.ensureRepo();
		const status = await git(this.#root, ["status", "--porcelain", "--", relPath]);
		const code = status.stdout.slice(0, 2);
		if (code.includes("M")) return true;
		if (code === "??" || status.stdout.trim().length > 0) return false;
		const author = await git(this.#root, ["log", "-1", "--format=%an", "--", relPath]);
		const name = author.stdout.trim();
		return name.length > 0 && name !== COUNCIL_GIT_AUTHOR;
	}
}
