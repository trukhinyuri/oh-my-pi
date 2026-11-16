import { afterEach, describe, expect, it } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { Settings } from "../../src/config/settings";
import { disposeAllVmContexts } from "../../src/eval/js/context-manager";
import { executeJs } from "../../src/eval/js/executor";
import type { JsExecutorOptions } from "../../src/eval/js/executor";
import { resolveJsPackageEnvironment } from "../../src/eval/js/package-installer";
import { JsRuntime, type RuntimeHooks } from "../../src/eval/js/shared/runtime";
import type { ToolSession } from "../../src/tools";
import { beginSettingsTest, restoreSettingsTestState } from "../helpers/settings-test-state";

function makeSession(cwd: string, evalSessionId: string, options?: { autoProvision?: boolean }): ToolSession {
	return {
		cwd,
		hasUI: false,
		settings: Settings.isolated({
			"async.enabled": false,
			"eval.autoProvision": options?.autoProvision ?? true,
			"task.isolation.enabled": false,
			"task.enableLsp": true,
		}),
		taskDepth: 0,
		enableLsp: true,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getActiveModelString: () => "p/active",
		getModelString: () => "p/fallback",
		getArtifactsDir: () => null,
		getSessionId: () => evalSessionId,
		getEvalSessionId: () => evalSessionId,
	};
}

function executorOptions(session: ToolSession, sessionId: string): JsExecutorOptions {
	return { cwd: session.cwd, sessionId, session };
}

function canResolve(specifier: string, fromDir: string): boolean {
	try {
		Bun.resolveSync(specifier, fromDir);
		return true;
	} catch {
		return false;
	}
}

/**
 * Picks a package OMP itself resolves but none of `roots` can. Prefers `@babel/parser`; a stray
 * `node_modules` above a root (e.g. `npm i` run in the Windows profile dir) legitimately puts
 * it in that root's ancestry, so fall back to any other package installed for OMP.
 */
function ompOnlyPackage(...roots: string[]): string {
	const ompDir = path.resolve(import.meta.dir, "../..");
	const repoModules = path.resolve(ompDir, "../../node_modules");
	const candidates = [
		"@babel/parser",
		...fsSync.readdirSync(repoModules).filter(name => !name.startsWith(".") && !name.startsWith("@")),
	];
	const picked = candidates.find(name => canResolve(name, ompDir) && !roots.some(root => canResolve(name, root)));
	if (!picked) throw new Error(`Every OMP dependency is also resolvable from ${roots.join(" or ")}`);
	return picked;
}

describe("persistent JavaScript package environments", () => {
	const managedRoots: string[] = [];

	afterEach(async () => {
		await disposeAllVmContexts();
		await Promise.all(
			managedRoots
				.splice(0)
				.flatMap(root => [
					fs.rm(root, { recursive: true, force: true }),
					fs.rm(`${root}.install.lock`, { force: true }),
				]),
		);
	});

	it("refuses an implicit managed environment bootstrap when auto-provisioning is disabled", async () => {
		using workspace = TempDir.createSync("@omp-js-package-policy-");
		const sessionId = `js-package-policy:${crypto.randomUUID()}`;
		const session = makeSession(workspace.path(), sessionId, { autoProvision: false });
		const environment = resolveJsPackageEnvironment(workspace.path());
		managedRoots.push(environment.root);

		const result = await executeJs("", {
			...executorOptions(session, sessionId),
			packages: ["package-that-must-not-be-fetched"],
		});
		expect(result.exitCode).toBe(1);
		expect(result.output).toContain("eval.autoProvision is disabled");
		await expect(fs.access(path.join(environment.root, "package.json"))).rejects.toBeDefined();
	});

	it("resolves file imports from the filename while preserving cwd and repeat execution", async () => {
		using workspace = TempDir.createSync("@omp-js-file-workspace-");
		using scriptDir = TempDir.createSync("@omp-js-file-script-");
		const filename = path.join(scriptDir.path(), "loaded.ts");
		const source = [
			'import { amount } from "./sibling.ts";',
			"globalThis.fileLoadCount = (globalThis.fileLoadCount ?? 0) + 1;",
			"var fileLoadedValue = fileSeed + amount;",
			"function fileAnswer() { return fileLoadedValue; }",
			"var fileObservedCwd = process.cwd();",
		].join("\n");
		await Bun.write(path.join(scriptDir.path(), "sibling.ts"), "export const amount = 2;\n");
		await Bun.write(filename, source);

		const sessionId = `js-file:${crypto.randomUUID()}`;
		const session = makeSession(workspace.path(), sessionId);
		const options = executorOptions(session, sessionId);
		await executeJs("var fileSeed = 10;", options);
		const first = await executeJs(source, { ...options, filename });
		const second = await executeJs(source, { ...options, filename });
		expect(first.exitCode).toBe(0);
		expect(second.exitCode).toBe(0);
		expect(first.output).not.toContain(source);
		expect(second.output).not.toContain(source);

		const reloadSource = "fileLoadedValue += 1; fileLoadedValue;";
		await Bun.write(filename, reloadSource);
		const reloaded = await executeJs(reloadSource, { ...options, filename });
		expect(reloaded.output.trim()).toBe("13");

		const retained = await executeJs("JSON.stringify([fileAnswer(), fileObservedCwd, fileLoadCount])", options);
		expect(JSON.parse(retained.output.trim())).toEqual([13, await fs.realpath(workspace.path()), 2]);
	});

	it("does not resolve a missing project package from OMP's own dependencies", async () => {
		// Dynamic import is the behavior under test: a static import would be
		// resolved by this test module's own dependency graph.
		using workspace = TempDir.createSync("@omp-js-package-missing-");
		// The eval falls back to the managed environment, which lives under the agent dir (by default in HOME), so a
		// `node_modules` beside HOME would supply the package. Root the agent dir in the workspace instead.
		const settingsState = beginSettingsTest();
		setAgentDir(workspace.join("agent"));
		try {
			const sessionId = `js-package-missing:${crypto.randomUUID()}`;
			const session = makeSession(workspace.path(), sessionId);
			// The package must be missing from both roots the eval resolves from: the project and its fallback.
			const { packageRoot } = resolveJsPackageEnvironment(workspace.path());
			if (packageRoot === undefined) throw new Error("The managed JS package environment has no fallback root");
			const specifier = ompOnlyPackage(workspace.path(), packageRoot);
			const result = await executeJs(
				`await import(${JSON.stringify(specifier)})`,
				executorOptions(session, sessionId),
			);
			expect(result.exitCode).toBe(1);
			expect(result.output).toContain("JS package environment fallback");
		} finally {
			restoreSettingsTestState(settingsState);
		}
	});

	for (const mode of ["project", "managed", "no-fallback"] as const) {
		it(`imports newly installed ${mode} packages after a miss without resetting retained state`, async () => {
			// Exercise runtime-selected imports, not this test file's dependency graph.
			using workspace = TempDir.createSync("@omp-js-resolution-recovery-");
			const cwd = workspace.join("project");
			const managed = workspace.join("managed");
			await fs.mkdir(cwd);
			await fs.mkdir(managed);
			const runtime = new JsRuntime({
				initialCwd: cwd,
				sessionId: `resolution-recovery:${crypto.randomUUID()}`,
				packageRoot: mode === "no-fallback" ? undefined : managed,
			});
			const hooks: RuntimeHooks = { onText: () => {}, onDisplay: () => {}, callTool: async () => undefined };
			const run = (code: string) => runtime.run(code, undefined, hooks);
			try {
				await run("var recoveryState = { value: 73 }; var recoveryAlias = recoveryState");
				await expect(run("await import('@omp-recovery/late')")).rejects.toBeDefined();
				await expect(run("require('@omp-recovery/late')")).rejects.toBeDefined();
				await expect(run("require.resolve('@omp-recovery/late')")).rejects.toBeDefined();
				await fs.writeFile(path.join(cwd, "local.js"), "export { marker } from '@omp-recovery/late';");
				await expect(run("await import('./local.js')")).rejects.toBeDefined();
				const pkg = path.join(mode === "managed" ? managed : cwd, "node_modules", "@omp-recovery", "late");
				await fs.mkdir(pkg, { recursive: true });
				await fs.writeFile(
					path.join(pkg, "package.json"),
					JSON.stringify({
						name: "@omp-recovery/late",
						type: "module",
						exports: { ".": { import: "./esm.js", require: "./cjs.cjs" }, "./blocked": null },
					}),
				);
				await fs.writeFile(path.join(pkg, "esm.js"), "export const marker = 91; export const identity = {};");
				await fs.writeFile(path.join(pkg, "cjs.cjs"), "exports.marker = 92; exports.identity = {};");
				await fs.writeFile(path.join(pkg, "blocked.js"), "throw new Error('blocked target must not execute');");
				expect(await run("(await import('@omp-recovery/late')).marker")).toBe(91);
				expect(await run("require('@omp-recovery/late').marker")).toBe(92);
				expect(await run("require.resolve('@omp-recovery/late')")).toBe(path.join(pkg, "cjs.cjs"));
				expect(await run("(await import('./local.js')).marker")).toBe(91);
				await run(
					"var recoveryImport = await import('@omp-recovery/late'); var recoveryRequire = require('@omp-recovery/late')",
				);
				expect(
					await run(
						"(await import('@omp-recovery/late')) === recoveryImport && require('@omp-recovery/late') === recoveryRequire && recoveryState === recoveryAlias && recoveryState.value === 73",
					),
				).toBe(true);
				await expect(run("await import('@omp-recovery/late/blocked')")).rejects.toBeDefined();
				await expect(run("require('@omp-recovery/late/blocked')")).rejects.toBeDefined();
			} finally {
				runtime.dispose();
			}
		});
	}
});
