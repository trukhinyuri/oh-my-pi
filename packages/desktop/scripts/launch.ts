import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { buildDesktopBundle } from "./build";

const desktopDir = path.resolve(import.meta.dir, "..");
const mainMjsPath = path.join(desktopDir, "electron", "main.mjs");
const distJsPath = path.join(desktopDir, "dist", "app.js");
const distCssPath = path.join(desktopDir, "dist", "app.css");

async function fileExists(targetPath: string): Promise<boolean> {
	try {
		await fs.access(targetPath);
		return true;
	} catch {
		return false;
	}
}

async function needsRebuild(forceBuild: boolean): Promise<boolean> {
	if (forceBuild) return true;
	const [hasJs, hasCss] = await Promise.all([fileExists(distJsPath), fileExists(distCssPath)]);
	if (!hasJs || !hasCss) return true;
	try {
		const distStat = await fs.stat(distJsPath);
		const srcDir = path.join(desktopDir, "src");
		const entries = await fs.readdir(srcDir, { withFileTypes: true });
		for (const entry of entries) {
			const full = path.join(srcDir, entry.name);
			const st = await fs.stat(full);
			if (st.mtimeMs > distStat.mtimeMs) return true;
			if (entry.isDirectory()) {
				const subEntries = await fs.readdir(full);
				for (const sub of subEntries) {
					const subStat = await fs.stat(path.join(full, sub));
					if (subStat.mtimeMs > distStat.mtimeMs) return true;
				}
			}
		}
	} catch {
		return true;
	}
	return false;
}

async function resolveElectronBinary(): Promise<string> {
	if (process.env.OMP_ELECTRON_BIN && (await fileExists(process.env.OMP_ELECTRON_BIN))) {
		return process.env.OMP_ELECTRON_BIN;
	}
	const runtimeElectron = path.join(os.homedir(), ".local", "share", "omp-desktop", "runtime", "electron", "electron");
	if (await fileExists(runtimeElectron)) {
		return runtimeElectron;
	}
	const cacheRoot = path.join(os.homedir(), ".cache", "electron");
	if (await fileExists(cacheRoot)) {
		const dirs = await fs.readdir(cacheRoot);
		for (const dir of dirs) {
			const zipCandidate = path.join(cacheRoot, dir, `electron-v44.9.3-linux-${process.arch}.zip`);
			if (await fileExists(zipCandidate)) {
				const targetDir = path.dirname(runtimeElectron);
				await fs.mkdir(targetDir, { recursive: true });
				const { promise: unzipPromise, resolve: resolveUnzip, reject: rejectUnzip } = Promise.withResolvers<void>();
				const unzipProc = spawn("unzip", ["-q", "-o", zipCandidate, "-d", targetDir], { stdio: "inherit" });
				unzipProc.on("exit", code =>
					code === 0 ? resolveUnzip() : rejectUnzip(new Error(`unzip exited with ${code}`)),
				);
				unzipProc.on("error", rejectUnzip);
				await unzipPromise;
				if (await fileExists(runtimeElectron)) {
					return runtimeElectron;
				}
			}
		}
	}
	return "electron";
}

export async function launchDesktopApp(extraArgs: string[] = []): Promise<number> {
	const forceBuild = extraArgs.includes("--build") || extraArgs.includes("-b");
	const filteredArgs = extraArgs.filter(arg => arg !== "--build" && arg !== "-b");

	if (await needsRebuild(forceBuild)) {
		const stats = await buildDesktopBundle();
		console.log(
			`[omp-desktop] Built bundle (${(stats.jsBytes / 1024).toFixed(1)} KB JS, ${(stats.cssBytes / 1024).toFixed(1)} KB CSS) in ${stats.elapsedMs}ms`,
		);
	}

	const electronBin = await resolveElectronBinary();
	const platformFlags: string[] = [];

	const isWayland = Boolean(process.env.WAYLAND_DISPLAY) || process.env.XDG_SESSION_TYPE === "wayland";
	const hasOzoneFlag = filteredArgs.some(
		flag => flag.startsWith("--ozone-platform=") || flag.startsWith("--ozone-platform-hint="),
	);

	if (isWayland && !hasOzoneFlag) {
		platformFlags.push("--ozone-platform=wayland", "--enable-features=WaylandWindowDecorations");
	}

	const spawnArgs = ["--no-sandbox", ...platformFlags, mainMjsPath, ...filteredArgs];

	const { promise, resolve } = Promise.withResolvers<number>();
	const child = spawn(electronBin, spawnArgs, {
		cwd: desktopDir,
		stdio: "inherit",
		env: {
			...process.env,
			OMP_DESKTOP_ROOT: desktopDir,
		},
	});

	child.on("exit", code => {
		resolve(code ?? 0);
	});
	child.on("error", err => {
		console.error("[omp-desktop] Failed to launch Electron:", err);
		resolve(1);
	});

	return promise;
}

if (import.meta.main) {
	const code = await launchDesktopApp(process.argv.slice(2));
	process.exit(code);
}
