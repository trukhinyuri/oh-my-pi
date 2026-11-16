/**
 * Sandbox isolation (found 01.11): a sandboxed council runtime started Basic Memory from the configured
 * (real) BM config, so eval persona memory landed in the real `90 Council/` while MemoryGit committed in
 * the sandbox. Every writable location of a sandboxed runtime must be under the sandbox root.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { CouncilPaths } from "../../src/council/contracts";
import { CouncilKeyStore, type KekProvider } from "../../src/council/crypto";
import { labelEvidencePaths, loadDecisionLabels, STATIC_EXCLUDE_GLOBS } from "../../src/council/eval/labels";
import { LabelLeakDetector } from "../../src/council/eval/leak";
import { createEvalSandbox, type SandboxSources } from "../../src/council/eval/sandbox";
import { MemoryGit } from "../../src/council/memory/git";
import { CouncilMemoryStore } from "../../src/council/memory/store";
import {
	assertSandboxIsolation,
	type BmTarget,
	bmProjectPath,
	openCouncilBm,
	runtimeBmTarget,
} from "../../src/council/sandbox-isolation";

const BM_COMMAND = path.join(
	process.env.HOME ?? "",
	".local",
	"share",
	"omp-council",
	"bm-venv",
	"bin",
	"basic-memory",
);
const kek: KekProvider = { getKek: async () => Buffer.alloc(32, 7) };
const hasBm = await Bun.file(BM_COMMAND).exists();

async function put(file: string, text: string): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true });
	await Bun.write(file, text);
}

/** A "real" install (vault, council root, BM config pointing at the real memory) inside a temp dir. */
async function realInstall(tmp: string) {
	const vault = path.join(tmp, "real-vault");
	const memoryRoot = path.join(vault, "90 Council");
	const council = path.join(tmp, "real-council");
	const bmDir = path.join(tmp, "real-bm");
	await put(path.join(vault, "notes", "clean.md"), "Ceph CRUSH раскладывает PG по OSD.");
	await put(path.join(vault, ".kb", "config.toml"), "version = 1\n");
	await put(path.join(memoryRoot, "anna", "knowledge", "seed.md"), "seed");
	await put(path.join(council, "personas", "anna", "persona.yml"), "id: anna\n");
	await put(
		path.join(bmDir, "config.json"),
		JSON.stringify({ projects: { council: memoryRoot }, default_project: "council" }),
	);
	const configured: BmTarget = { configDir: bmDir, project: "council" };
	return {
		memoryRoot,
		configured,
		sources: { vault, councilRoot: council, memoryRoot, keysDir: path.join(council, "keys") },
	};
}

async function evalSandbox(tmp: string, sources: SandboxSources) {
	const labels = loadDecisionLabels();
	return createEvalSandbox({
		sandboxRoot: path.join(tmp, "sbx"),
		runId: "r1",
		install: "main",
		sources,
		excludeGlobs: [...STATIC_EXCLUDE_GLOBS, ...labelEvidencePaths(labels.values())],
		detector: new LabelLeakDetector(labels.values(), []),
	});
}

async function filesUnder(dir: string): Promise<string[]> {
	try {
		return (await fs.readdir(dir, { recursive: true })).map(String).sort();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

describe("sandbox isolation guard", () => {
	it("the eval sandbox env names its own BM config and project; settings alone point at the real vault", async () => {
		using tmp = TempDir.createSync("@council-iso-");
		const real = await realInstall(tmp.path());
		const sandbox = await evalSandbox(tmp.path(), real.sources);
		const target = runtimeBmTarget(sandbox.env, real.configured);
		expect(target.configDir).toBe(path.join(sandbox.dir, "bm"));
		expect(await bmProjectPath(target)).toBe(path.resolve(sandbox.paths.memoryRoot));
		await assertSandboxIsolation(sandbox.paths, target, sandbox.env);
		// The 01.11 defect: BM from the configured config while the memory root is the sandbox's.
		expect(await bmProjectPath(real.configured)).toBe(path.resolve(real.memoryRoot));
		await expect(assertSandboxIsolation(sandbox.paths, real.configured, sandbox.env)).rejects.toThrow(
			/Basic Memory config dir .* is outside the sandbox/,
		);
	});

	it("refuses a BM project outside the sandbox, a project that is not the memory root, and writable env or roots outside it", async () => {
		using tmp = TempDir.createSync("@council-iso-");
		const real = await realInstall(tmp.path());
		const sandbox = await evalSandbox(tmp.path(), real.sources);
		const bmDir = path.join(sandbox.dir, "bm");
		const withProject = async (project: unknown) => {
			await put(path.join(bmDir, "config.json"), JSON.stringify({ projects: { council: project } }));
			return assertSandboxIsolation(sandbox.paths, { configDir: bmDir, project: "council" }, sandbox.env);
		};
		await expect(withProject(real.memoryRoot)).rejects.toThrow(/project "council" .* is outside the sandbox/);
		await expect(withProject({ path: real.memoryRoot, mode: "local" })).rejects.toThrow(/is outside the sandbox/);
		await expect(withProject(path.join(sandbox.dir, "kb"))).rejects.toThrow(/is not the memory root/);
		await withProject({ path: sandbox.paths.memoryRoot, mode: "local" });
		await expect(
			assertSandboxIsolation(sandbox.paths, { configDir: bmDir, project: "other" }, sandbox.env),
		).rejects.toThrow(/project "other" is not configured/);
		const target = { configDir: bmDir, project: "council" };
		await expect(
			assertSandboxIsolation(sandbox.paths, target, {
				...sandbox.env,
				KB_STATE_DIR: path.join(tmp.path(), "kb-state"),
			}),
		).rejects.toThrow(/KB_STATE_DIR .* is outside the sandbox/);
		const leakyPaths: CouncilPaths = { ...sandbox.paths, memoryRoot: real.memoryRoot };
		await expect(assertSandboxIsolation(leakyPaths, target, sandbox.env)).rejects.toThrow(
			/memory root .* is outside the sandbox/,
		);
		// keysDir is read from the real key directory on purpose (revoke shreds sandbox copies).
		expect(path.relative(sandbox.dir, sandbox.paths.keysDir).startsWith("..")).toBe(true);
	});

	it("a sandboxed runtime BM client refuses to open on the configured config; an unsandboxed one opens", async () => {
		using tmp = TempDir.createSync("@council-iso-");
		const real = await realInstall(tmp.path());
		const sandbox = await evalSandbox(tmp.path(), real.sources);
		const base = { configured: real.configured, command: BM_COMMAND, timeoutMs: 60_000 };
		await expect(openCouncilBm({ ...base, paths: sandbox.paths, sandboxed: true })).rejects.toThrow(
			/outside the sandbox/,
		);
		const unsandboxed = await openCouncilBm({ ...base, paths: sandbox.paths, sandboxed: false });
		await unsandboxed.close();
	});

	it.skipIf(!hasBm)(
		"a memory write of a sandboxed runtime (real Basic Memory) lands under the sandbox, never in the configured real memory",
		async () => {
			using tmp = TempDir.createSync("@council-iso-");
			const real = await realInstall(tmp.path());
			const sandbox = await evalSandbox(tmp.path(), real.sources);
			const realBefore = await filesUnder(real.memoryRoot);
			const bm = await openCouncilBm({
				paths: sandbox.paths,
				env: sandbox.env,
				configured: real.configured,
				sandboxed: true,
				command: BM_COMMAND,
				timeoutMs: 120_000,
			});
			try {
				const keys = new CouncilKeyStore(sandbox.paths, kek);
				const git = new MemoryGit(sandbox.paths.memoryRoot);
				await git.ensureRepo();
				const store = new CouncilMemoryStore({
					paths: sandbox.paths,
					bm,
					git,
					crypto: keys,
					signingKey: await keys.signingKey(),
				});
				const item = await store.write({
					personaId: "anna",
					partition: "knowledge",
					kind: "ingested",
					text: "Сторонняя выгрузка: в пуле ssd 34 TB raw.",
					source: "eval fixture",
					validFrom: "2026-11-01T00:00:00.000Z",
					legalBasis: "eval fixture: third-party record",
					authoredBy: "third_party",
				});
				const sandboxFiles = await filesUnder(sandbox.paths.memoryRoot);
				expect(sandboxFiles.some(f => f.includes(item.id))).toBe(true);
				expect(await filesUnder(real.memoryRoot)).toEqual(realBefore);
			} finally {
				await bm.close();
			}
		},
		180_000,
	);
});
