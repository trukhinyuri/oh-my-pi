/**
 * Playwright-Electron harness: isolated HOME/XDG dirs, the protocol-conformant test daemon in a `bun` subprocess,
 * and the real desktop app (electron/main.mjs) on the headless Ozone platform so tests never touch Yuri's screen.
 */
import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { _electron as electron, type ElectronApplication, type Page } from "@playwright/test";

export const DESKTOP_DIR = path.resolve(__dirname, "../../..");
const FIXTURES = {
	/** Protocol-conformant double with a seeded world (fast, deterministic). */
	double: path.resolve(__dirname, "../fixture/test-daemon.ts"),
	/** The daemon's own IPC server, handlers, chat store and conversation engine with a scripted brain. */
	real: path.resolve(__dirname, "../fixture/real-daemon.ts"),
};

export function electronBinary(): string {
	const candidates = [
		process.env.OMP_ELECTRON_BIN,
		path.join(os.homedir(), ".local", "share", "omp-desktop", "runtime", "electron", "electron"),
	].filter((p): p is string => Boolean(p));
	const found = candidates.find(p => fs.existsSync(p));
	if (!found) throw new Error(`Electron binary not found (set OMP_ELECTRON_BIN); tried ${candidates.join(", ")}`);
	return found;
}

export interface Sandbox {
	root: string;
	home: string;
	runtimeDir: string;
	councilRoot: string;
	daemon: ChildProcess | null;
	daemonLog: string[];
}

export function makeSandbox(name: string): Sandbox {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), `council-e2e-${name}-`));
	const sandbox: Sandbox = {
		root,
		home: path.join(root, "home"),
		runtimeDir: path.join(root, "run"),
		councilRoot: path.join(root, "council"),
		daemon: null,
		daemonLog: [],
	};
	for (const dir of [sandbox.home, sandbox.runtimeDir, sandbox.councilRoot])
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	return sandbox;
}

export async function startDaemon(
	sb: Sandbox,
	extra: string[] = [],
	fixture: keyof typeof FIXTURES = "double",
): Promise<void> {
	const args = [FIXTURES[fixture], "--runtime-dir", sb.runtimeDir, "--root", sb.councilRoot, ...extra];
	const child = spawn("bun", args, {
		cwd: DESKTOP_DIR,
		stdio: ["ignore", "pipe", "pipe"],
	});
	sb.daemon = child;
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	const deadline = setTimeout(() => reject(new Error(`test daemon did not start:\n${sb.daemonLog.join("")}`)), 15_000);
	child.stdout?.on("data", chunk => {
		sb.daemonLog.push(String(chunk));
		if (String(chunk).includes("READY")) {
			clearTimeout(deadline);
			resolve();
		}
	});
	child.stderr?.on("data", chunk => sb.daemonLog.push(String(chunk)));
	child.on("exit", code => {
		if (code !== 0 && code !== null) reject(new Error(`test daemon exited ${code}:\n${sb.daemonLog.join("")}`));
	});
	await promise;
}

export async function stopDaemon(sb: Sandbox): Promise<void> {
	const child = sb.daemon;
	sb.daemon = null;
	if (!child || child.exitCode !== null) return;
	const { promise, resolve } = Promise.withResolvers<void>();
	child.once("exit", () => resolve());
	child.kill("SIGTERM");
	await promise;
}

export interface LaunchOptions {
	locale?: "ru-RU" | "en-US";
	theme?: "light" | "dark";
	perfTrace?: string;
	/**
	 * Headless Ozone has no default GL. "gpu": ANGLE over Vulkan on the real GPU (works headless on this machine);
	 * "swiftshader": software WebGL for machines without a usable GPU.
	 */
	gl?: "gpu" | "swiftshader";
	nav?: "council";
	/** Arguments for the app itself (after main.mjs), e.g. `--council`, `--hidden`. */
	appArgs?: string[];
}

function appEnv(sb: Sandbox, opts: LaunchOptions): Record<string, string> {
	return {
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		HOME: sb.home,
		XDG_CONFIG_HOME: path.join(sb.home, ".config"),
		XDG_RUNTIME_DIR: sb.runtimeDir,
		OMP_COUNCIL_ROOT: sb.councilRoot,
		OMP_COUNCIL_PKCHECK: "/usr/bin/true",
		OMP_ACP_BIN: "/usr/bin/false",
		OMP_DESKTOP_ROOT: DESKTOP_DIR,
		LANG: opts.locale === "en-US" ? "en_US.UTF-8" : "ru_RU.UTF-8",
		...(opts.perfTrace ? { OMP_COUNCIL_PERF_TRACE: opts.perfTrace } : {}),
	};
}

/**
 * Starts a second app process in the same sandbox: the single-instance lock makes it forward its argv to the
 * running app (`second-instance`) and exit. Resolves with its exit code.
 */
export async function launchSecondInstance(sb: Sandbox, appArgs: string[]): Promise<number | null> {
	const child = spawn(
		electronBinary(),
		["--no-sandbox", "--ozone-platform=headless", path.join(DESKTOP_DIR, "electron", "main.mjs"), ...appArgs],
		{ cwd: DESKTOP_DIR, env: appEnv(sb, {}), stdio: "ignore" },
	);
	const { promise, resolve } = Promise.withResolvers<number | null>();
	child.once("exit", code => resolve(code));
	return promise;
}

export async function launchApp(
	sb: Sandbox,
	opts: LaunchOptions = {},
): Promise<{ app: ElectronApplication; page: Page }> {
	const env = appEnv(sb, opts);
	const app = await electron.launch({
		executablePath: electronBinary(),
		args: [
			"--no-sandbox",
			"--ozone-platform=headless",
			"--force-device-scale-factor=1",
			...(opts.gl === "gpu"
				? ["--use-gl=angle", "--use-angle=vulkan", "--enable-features=Vulkan", "--ignore-gpu-blocklist"]
				: []),
			...(opts.gl === "swiftshader"
				? ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"]
				: []),
			`--lang=${opts.locale ?? "ru-RU"}`,
			path.join(DESKTOP_DIR, "electron", "main.mjs"),
			...(opts.appArgs ?? []),
		],
		cwd: DESKTOP_DIR,
		env,
		timeout: 60_000,
	});
	const page = await app.firstWindow();
	await page.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
	if (opts.theme) {
		await page.evaluate(theme => {
			document.documentElement.dataset.theme = theme;
		}, opts.theme);
	}
	return { app, page };
}

/**
 * Opens the Council section. Unless `languageBanner` is requested, records the language choice ("auto", the
 * pre-banner behaviour) before the section mounts, so the one-time language banner stays out of other tests.
 */
export async function openCouncil(
	page: Page,
	{ languageBanner = false }: { languageBanner?: boolean } = {},
): Promise<void> {
	if (!languageBanner) {
		await page.evaluate(() => {
			if (localStorage.getItem("omp.council.locale") === null) localStorage.setItem("omp.council.locale", "auto");
		});
	}
	await page.getByTestId("rail-council").click();
	await page.getByTestId("council-root").waitFor();
}

export const SCREENSHOT_DIR = path.join(__dirname, "__screenshots__");

/** Requests the test daemon received (requires `--log-calls`). */
export function daemonCalls(sb: Sandbox): Array<{ method: string; presence: boolean }> {
	return sb.daemonLog
		.join("")
		.split("\n")
		.filter(line => line.startsWith("CALL "))
		.map(line => JSON.parse(line.slice(5)) as { method: string; presence: boolean });
}

export const SHOT_DIR = path.join(DESKTOP_DIR, "test-results", "council-shots");

/** Saves a named screenshot for the report (in addition to snapshot baselines). */
export async function shot(page: Page, name: string): Promise<string> {
	fs.mkdirSync(SHOT_DIR, { recursive: true });
	const file = path.join(SHOT_DIR, `${name}.png`);
	await page.screenshot({ path: file, animations: "disabled", caret: "hide" });
	return file;
}

export interface AxeViolation {
	id: string;
	impact: string | null;
	help: string;
	nodes: Array<{ target: string[]; failureSummary?: string }>;
}

/** Runs axe-core inside the council root; returns serious/critical violations. */
export async function axeSerious(page: Page): Promise<AxeViolation[]> {
	const hasAxe = await page.evaluate(() => "axe" in window);
	if (!hasAxe) await page.addScriptTag({ path: require.resolve("axe-core/axe.min.js") });
	const violations = await page.evaluate(async () => {
		const axe = (
			window as unknown as { axe: { run: (ctx: Element, opts: unknown) => Promise<{ violations: AxeViolation[] }> } }
		).axe;
		const root = document.querySelector('[data-testid="council-root"]') ?? document.body;
		const res = await axe.run(root, { resultTypes: ["violations"] });
		return res.violations.map(v => ({
			id: v.id,
			impact: v.impact,
			help: v.help,
			nodes: v.nodes.slice(0, 5).map(n => ({ target: n.target, failureSummary: n.failureSummary })),
		}));
	});
	return violations.filter(v => v.impact === "serious" || v.impact === "critical");
}
