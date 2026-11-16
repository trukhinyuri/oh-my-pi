/**
 * Sandbox isolation for council runtimes created on non-default roots (eval sandbox, `chat --root`, bench): every
 * writer must stay under the sandbox. Persona memory is written through Basic Memory and committed by MemoryGit in
 * `paths.memoryRoot`; a BM config that points its project anywhere else sends sandbox writes into the real vault
 * (found 01.11: 5040 eval memory items in `90 Council/`). The guard refuses to start such a runtime.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { CouncilPaths } from "./contracts";
import { BmStdioClient } from "./memory/bm-client";

export interface BmTarget {
	configDir: string;
	project: string;
}

/**
 * The BM config a runtime starts with: the sandbox's (`BASIC_MEMORY_CONFIG_DIR`, `BASIC_MEMORY_DEFAULT_PROJECT` in
 * the runtime env, as `createEvalSandbox` sets them) over the configured one.
 */
export function runtimeBmTarget(env: Readonly<Record<string, string>> | undefined, configured: BmTarget): BmTarget {
	return {
		configDir: env?.BASIC_MEMORY_CONFIG_DIR ?? configured.configDir,
		project: env?.BASIC_MEMORY_DEFAULT_PROJECT ?? configured.project,
	};
}

/** Where a BM project lives according to `<configDir>/config.json` (`projects[name]` is a path or `{ path }`). */
export async function bmProjectPath(target: BmTarget): Promise<string | undefined> {
	let config: { projects?: Record<string, unknown> };
	try {
		config = JSON.parse(await fs.readFile(path.join(target.configDir, "config.json"), "utf8")) as typeof config;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	const entry = config.projects?.[target.project];
	if (typeof entry === "string") return path.resolve(entry);
	if (entry && typeof entry === "object" && "path" in entry && typeof entry.path === "string") {
		return path.resolve(entry.path);
	}
	return undefined;
}

function inside(root: string, candidate: string): boolean {
	const rel = path.relative(root, path.resolve(candidate));
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Env variables that name a place a tool writes to (kb state and runtime dirs, the kb vault snapshot). */
const WRITABLE_ENV = ["KB_VAULT", "KB_STATE_DIR", "KB_RUNTIME_DIR", "BASIC_MEMORY_CONFIG_DIR"] as const;

/**
 * Throws unless every writable location of a sandboxed runtime is under the sandbox root (the directory holding
 * `paths.root`): memory root, runtime dir, the BM config dir, the BM project path — which must also be the memory
 * root MemoryGit commits in — and every writable path in the runtime env. `keysDir` is exempt: keys are read from
 * the real key directory on purpose, so a revoke still crypto-shreds sandbox copies.
 */
export async function assertSandboxIsolation(
	paths: CouncilPaths,
	bm: BmTarget,
	env: Readonly<Record<string, string>> | undefined,
): Promise<void> {
	const sandboxRoot = path.dirname(path.resolve(paths.root));
	const fail = (what: string, where: string) => {
		throw new Error(`council sandbox ${sandboxRoot}: ${what} ${where} is outside the sandbox`);
	};
	if (!inside(sandboxRoot, paths.memoryRoot)) fail("memory root", paths.memoryRoot);
	if (!inside(sandboxRoot, paths.runtimeDir)) fail("runtime dir", paths.runtimeDir);
	if (!inside(sandboxRoot, bm.configDir)) fail("Basic Memory config dir", bm.configDir);
	const project = await bmProjectPath(bm);
	if (!project)
		throw new Error(
			`council sandbox ${sandboxRoot}: Basic Memory project "${bm.project}" is not configured in ${bm.configDir}`,
		);
	if (!inside(sandboxRoot, project)) fail(`Basic Memory project "${bm.project}"`, project);
	if (project !== path.resolve(paths.memoryRoot)) {
		throw new Error(
			`council sandbox ${sandboxRoot}: Basic Memory project "${bm.project}" (${project}) is not the memory root ${paths.memoryRoot}`,
		);
	}
	for (const name of WRITABLE_ENV) {
		const value = env?.[name];
		if (value !== undefined && !inside(sandboxRoot, value)) fail(name, value);
	}
}

export interface CouncilBmOptions {
	paths: CouncilPaths;
	/** Runtime env; a sandbox names its BM config and project here. */
	env?: Readonly<Record<string, string>>;
	/** The configured (real) BM config and project from settings. */
	configured: BmTarget;
	/** True for a runtime created on a given root: the isolation guard runs before BM starts. */
	sandboxed: boolean;
	command: string;
	timeoutMs: number;
}

/** The persona-memory BM client of a runtime: sandbox config over settings, guarded for sandboxed runtimes. */
export async function openCouncilBm(opts: CouncilBmOptions): Promise<BmStdioClient> {
	const target = runtimeBmTarget(opts.env, opts.configured);
	if (opts.sandboxed) await assertSandboxIsolation(opts.paths, target, opts.env);
	return new BmStdioClient({
		command: opts.command,
		configDir: target.configDir,
		project: target.project,
		timeoutMs: opts.timeoutMs,
	});
}
