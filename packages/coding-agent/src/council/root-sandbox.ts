/**
 * Measurement/trial sandbox for `omp council chat --root <dir>` and the latency bench: a
 * copy-on-write clone of the council root (without keys, token, lock and sockets) and of persona
 * memory (`90 Council/`), plus a Basic Memory config whose only project is the cloned memory. Keys
 * are read from the real key directory, so a revoke still crypto-shreds sandbox copies. Nothing a
 * sandboxed turn writes reaches the real roots.
 */
import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Settings } from "../config/settings";
import type { CouncilPaths } from "./contracts";
import { resolveCouncilPaths } from "./paths";
import { cfgCouncilBmConfigDir, cfgCouncilMemoryRoot } from "./settings";

/** Not cloned: secrets and live-daemon state; `models` (GBs of read-only model files) is linked instead. */
const SKIP_TOP: Record<string, true> = { keys: true, "ipc.token": true, "live.lock": true, models: true };

async function cloneTree(src: string, dst: string, skip: (rel: string, entry: Dirent) => boolean): Promise<void> {
	const walk = async (rel: string): Promise<void> => {
		let entries: Dirent[];
		try {
			entries = await fs.readdir(path.join(src, rel), { withFileTypes: true });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		await fs.mkdir(path.join(dst, rel), { recursive: true, mode: 0o700 });
		for (const entry of entries) {
			const childRel = rel ? `${rel}/${entry.name}` : entry.name;
			if (skip(childRel, entry)) continue;
			if (entry.isDirectory()) await walk(childRel);
			// FICLONE: reflink on btrfs (no extra extents), plain copy elsewhere.
			else if (entry.isFile()) {
				await fs.copyFile(path.join(src, childRel), path.join(dst, childRel), fs.constants.COPYFILE_FICLONE);
			}
		}
	};
	await walk("");
}

export interface CouncilRootSandbox {
	dir: string;
	paths: CouncilPaths;
	bmConfigDir: string;
	/** Runtime env naming the sandbox BM config and project (the runtime starts BM from these, not from settings). */
	env: Record<string, string>;
}

/**
 * Creates `<dir>/{council,memory,bm,run}` from the real roots configured in `settings` on first use
 * and reuses it afterwards (a sandbox keeps its own history across runs).
 */
export async function prepareCouncilRootSandbox(dir: string, settings: Settings): Promise<CouncilRootSandbox> {
	const real = resolveCouncilPaths({ memoryRoot: cfgCouncilMemoryRoot.get(settings) });
	const realBm = cfgCouncilBmConfigDir.get(settings);
	const root = path.resolve(dir);
	const paths: CouncilPaths = {
		root: path.join(root, "council"),
		memoryRoot: path.join(root, "memory"),
		keysDir: real.keysDir,
		runtimeDir: path.join(root, "run"),
	};
	const bmConfigDir = path.join(root, "bm");
	if (paths.root === path.resolve(real.root) || paths.memoryRoot === path.resolve(real.memoryRoot)) {
		throw new Error(`council sandbox ${root} overlaps the real council roots`);
	}
	if (!(await Bun.file(path.join(bmConfigDir, "config.json")).exists())) {
		await cloneTree(
			real.root,
			paths.root,
			(rel, entry) => (!rel.includes("/") && SKIP_TOP[rel] === true) || entry.isSocket() || rel.endsWith(".sock"),
		);
		await fs.symlink(path.join(real.root, "models"), path.join(paths.root, "models")).catch(() => {});
		await cloneTree(real.memoryRoot, paths.memoryRoot, () => false);
		await fs.mkdir(paths.runtimeDir, { recursive: true, mode: 0o700 });
		await fs.mkdir(bmConfigDir, { recursive: true, mode: 0o700 });
		let config: Record<string, unknown> = {};
		try {
			config = JSON.parse(await fs.readFile(path.join(realBm, "config.json"), "utf8")) as Record<string, unknown>;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		config.projects = { council: { path: paths.memoryRoot, mode: "local" } };
		config.default_project = "council";
		config.auto_update = false;
		// The embedding model cache is read-only data; share it instead of downloading it again.
		const cache = path.join(realBm, "fastembed_cache");
		if (await fs.stat(cache).catch(() => undefined)) {
			await fs.symlink(cache, path.join(bmConfigDir, "fastembed_cache")).catch(() => {});
		}
		await Bun.write(path.join(bmConfigDir, "config.json"), `${JSON.stringify(config, null, "\t")}\n`);
	}
	return {
		dir: root,
		paths,
		bmConfigDir,
		env: { BASIC_MEMORY_CONFIG_DIR: bmConfigDir, BASIC_MEMORY_DEFAULT_PROJECT: "council" },
	};
}

/** Points this process's council settings at the sandbox (memory root and Basic Memory config). */
export function applyCouncilRootSandbox(settings: Settings, sandbox: CouncilRootSandbox): void {
	cfgCouncilMemoryRoot.override(settings, sandbox.paths.memoryRoot);
	cfgCouncilBmConfigDir.override(settings, sandbox.bmConfigDir);
}
