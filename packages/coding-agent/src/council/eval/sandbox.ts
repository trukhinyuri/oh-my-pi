/**
 * Eval sandbox `<sandboxRoot>/<run>/<install>/` (spec §2 leakage control):
 * - `kb/`: frozen (read-only) filtered snapshot of the vault; decision records, eval material, label evidence
 *   files and any file containing a label canary or distinctive label n-gram are excluded; `KB_VAULT` points here.
 * - `memory/`: copy-on-write (reflink) copy of persona memory (`90 Council/`); writes stay in the sandbox.
 * - `council/`: copy-on-write copy of `~/.omp/council` without keys, token, lock and sockets.
 * - `bm/`: Basic Memory eval project whose only project is `memory/`.
 * Keys are not copied: the runtime reads the real key directory, so a revoke still crypto-shreds sandbox copies.
 */
import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { CouncilPaths } from "../contracts";
import type { Install } from "../types";
import type { LabelLeakDetector, LeakFinding } from "./leak";

export interface SandboxSources {
	vault: string;
	councilRoot: string;
	memoryRoot: string;
	keysDir: string;
}

export interface EvalSandbox {
	dir: string;
	kbVault: string;
	paths: CouncilPaths;
	env: Record<string, string>;
	excluded: Array<{ path: string; reason: string }>;
	copiedFiles: number;
	manifestPath: string;
}

const SKIP_VAULT_DIRS: Record<string, true> = { ".obsidian": true, ".git": true, ".trash": true, ".kb": true };
const KB_CONFIG_FILES = [".kb/config.toml", ".kb/guard.toml"];
const SKIP_COUNCIL_ENTRIES: Record<string, true> = { keys: true, "ipc.token": true, "live.lock": true };
const CONTENT_SCAN_MAX = 4 * 1024 * 1024;
const TEXT_EXT: Record<string, true> = {
	".md": true,
	".txt": true,
	".json": true,
	".jsonl": true,
	".yml": true,
	".yaml": true,
};

async function cloneFile(src: string, dst: string): Promise<void> {
	await fs.mkdir(path.dirname(dst), { recursive: true });
	// FICLONE: reflink on btrfs (no extra extents), plain copy elsewhere.
	await fs.copyFile(src, dst, fs.constants.COPYFILE_FICLONE);
}

async function cloneTree(src: string, dst: string, skip: (rel: string, isDir: boolean) => boolean): Promise<number> {
	let copied = 0;
	const walk = async (rel: string): Promise<void> => {
		let entries: Dirent[];
		try {
			entries = await fs.readdir(path.join(src, rel), { withFileTypes: true });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		await fs.mkdir(path.join(dst, rel), { recursive: true });
		for (const entry of entries) {
			const childRel = rel ? `${rel}/${entry.name}` : entry.name;
			if (skip(childRel, entry.isDirectory())) continue;
			if (entry.isDirectory()) await walk(childRel);
			else if (entry.isFile()) {
				await cloneFile(path.join(src, childRel), path.join(dst, childRel));
				copied += 1;
			}
		}
	};
	await walk("");
	return copied;
}

async function freeze(dir: string): Promise<void> {
	const entries = await fs.readdir(dir, { withFileTypes: true, recursive: true });
	for (const entry of entries) {
		if (entry.isFile()) await fs.chmod(path.join(entry.parentPath, entry.name), 0o444);
	}
}

/** Builds the sandbox for one install of one run. Fails if the directory already exists. */
export async function createEvalSandbox(opts: {
	sandboxRoot: string;
	runId: string;
	install: Install;
	sources: SandboxSources;
	excludeGlobs: readonly string[];
	detector: LabelLeakDetector;
}): Promise<EvalSandbox> {
	const dir = path.join(opts.sandboxRoot, opts.runId, opts.install);
	await fs.mkdir(path.dirname(dir), { recursive: true });
	await fs.mkdir(dir, { recursive: false });
	const kbVault = path.join(dir, "kb");
	const memoryRoot = path.join(dir, "memory");
	const councilRoot = path.join(dir, "council");
	const runtimeDir = path.join(dir, "run");
	const bmDir = path.join(dir, "bm");

	const globs = opts.excludeGlobs.map(g => ({ glob: new Bun.Glob(g), pattern: g }));
	const excluded: EvalSandbox["excluded"] = [];
	const memoryRel = path.relative(opts.sources.vault, opts.sources.memoryRoot);
	const insideVault = !memoryRel.startsWith("..") && !path.isAbsolute(memoryRel);

	let copiedFiles = 0;
	const vaultWalk = async (rel: string): Promise<void> => {
		const entries = await fs.readdir(path.join(opts.sources.vault, rel), { withFileTypes: true });
		for (const entry of entries) {
			const childRel = rel ? `${rel}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				if (!rel && SKIP_VAULT_DIRS[entry.name]) continue;
				if (insideVault && childRel === memoryRel) continue;
				const hit = globs.find(g => g.glob.match(`${childRel}/x`));
				if (hit && hit.pattern.endsWith("/**")) {
					excluded.push({ path: childRel, reason: `glob ${hit.pattern}` });
					continue;
				}
				await vaultWalk(childRel);
				continue;
			}
			if (!entry.isFile()) continue;
			const hit = globs.find(g => g.glob.match(childRel));
			if (hit) {
				excluded.push({ path: childRel, reason: `glob ${hit.pattern}` });
				continue;
			}
			const src = path.join(opts.sources.vault, childRel);
			if (TEXT_EXT[path.extname(entry.name).toLowerCase()]) {
				const stat = await fs.stat(src);
				if (stat.size <= CONTENT_SCAN_MAX) {
					const leaks: LeakFinding[] = opts.detector.scanText(await Bun.file(src).text(), childRel);
					if (leaks.length > 0) {
						excluded.push({
							path: childRel,
							reason: leaks[0].kind === "canary" ? "label canary" : `label n-gram (${leaks[0].itemId})`,
						});
						continue;
					}
				}
			}
			await cloneFile(src, path.join(kbVault, childRel));
			copiedFiles += 1;
		}
	};
	await fs.mkdir(kbVault, { recursive: true });
	await vaultWalk("");
	for (const rel of KB_CONFIG_FILES) {
		const src = path.join(opts.sources.vault, rel);
		if (await Bun.file(src).exists()) await cloneFile(src, path.join(kbVault, rel));
	}
	await freeze(kbVault);

	copiedFiles += await cloneTree(opts.sources.memoryRoot, memoryRoot, () => false);
	copiedFiles += await cloneTree(
		opts.sources.councilRoot,
		councilRoot,
		(rel, isDir) => (!rel.includes("/") && SKIP_COUNCIL_ENTRIES[rel] === true) || (!isDir && rel.endsWith(".sock")),
	);
	await fs.mkdir(runtimeDir, { recursive: true, mode: 0o700 });
	await fs.mkdir(bmDir, { recursive: true });
	await Bun.write(
		path.join(bmDir, "config.json"),
		`${JSON.stringify(
			{
				projects: { council: memoryRoot },
				default_project: "council",
				auto_update: false,
				cloud_promo_opt_out: true,
				ensure_frontmatter_on_sync: false,
				update_permalinks_on_move: false,
				enable_project_delete: false,
				write_note_overwrite_default: false,
			},
			null,
			"\t",
		)}\n`,
	);

	const env: Record<string, string> = {
		KB_VAULT: kbVault,
		KB_STATE_DIR: path.join(dir, "kb-state"),
		KB_RUNTIME_DIR: path.join(runtimeDir, "kb"),
		KB_UNATTENDED: "1",
		BASIC_MEMORY_CONFIG_DIR: bmDir,
		BASIC_MEMORY_DEFAULT_PROJECT: "council",
		BASIC_MEMORY_AUTO_UPDATE: "false",
		OMP_COUNCIL_EVAL_RUN: opts.runId,
	};
	const paths: CouncilPaths = { root: councilRoot, memoryRoot, keysDir: opts.sources.keysDir, runtimeDir };
	const manifestPath = path.join(dir, "manifest.json");
	await Bun.write(
		manifestPath,
		`${JSON.stringify({ runId: opts.runId, install: opts.install, createdAt: new Date().toISOString(), sources: opts.sources, paths, env, copiedFiles, excluded }, null, "\t")}\n`,
	);
	return { dir, kbVault, paths, env, excluded, copiedFiles, manifestPath };
}
